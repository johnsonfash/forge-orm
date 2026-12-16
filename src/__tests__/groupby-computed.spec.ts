// Named aggregates (filtered and distinct) and computed group keys, on every
// database:
//
//   _count: { done: { where: { status: 'done' } } }          COUNT(*) FILTER (WHERE …)
//   _count: { riders: { field: 'passengerId', distinct: true } }
//   _sum:   { paid: { field: 'fare', where: { … } } }
//   by: [{ as: 'day', field: 'createdAt', unit: 'day', timeZone: 'Africa/Lagos' }]
//   by: [{ as: 'area', field: 'pickup.area' }]
//   by: [{ as: 'lat', field: 'pickup.lat', bin: 0.1 }]

import { f, model } from '../schema/core';
import { buildGroupBy } from '../ir/build';
import { compileGroupBy as mssqlGroupBy } from '../adapters/mssql/compile-from-ir';
import { compileGroupBy as pgGroupBy } from '../adapters/postgres/compile-from-ir';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Ride = model('gc_rides', {
  id: f.id({ type: 'string' }),
  passengerId: f.string(),
  status: f.string(),
  fare: f.float().optional(),
  createdAt: f.dateTime(),
  pickup: f.json<{ area: string; lat: number }>(),
});
const schema = { Ride };

const rides = [
  { id: 'r1', passengerId: 'p1', status: 'done', fare: 100, createdAt: new Date('2026-03-02T23:30:00Z'), pickup: { area: 'Ikeja', lat: 6.52 } },
  { id: 'r2', passengerId: 'p1', status: 'done', fare: 50, createdAt: new Date('2026-03-03T10:00:00Z'), pickup: { area: 'Ikeja', lat: 6.527 } },
  { id: 'r3', passengerId: 'p2', status: 'cancelled', fare: 0, createdAt: new Date('2026-03-03T12:00:00Z'), pickup: { area: 'Yaba', lat: 6.61 } },
  { id: 'r4', passengerId: 'p3', status: 'done', fare: 70, createdAt: new Date('2026-03-09T08:00:00Z'), pickup: { area: 'Yaba', lat: 6.505 } },
  { id: 'r5', passengerId: 'p2', status: 'requested', fare: null, createdAt: new Date('2026-03-08T22:30:00Z'), pickup: { area: 'Ikeja', lat: 6.63 } },
];

const iso = (d: unknown) => (Object.prototype.toString.call(d) === '[object Date]' ? (d as Date).toISOString() : d);

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
  ['mongo', () => openMongo(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['pglite', () => openPglite()],
];

async function openPglite(): Promise<LiveDb> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { pgliteDriver } = require('../adapters/postgres/pglite-driver');
  const { buildSchemaDDL } = require('../adapters/postgres/ddl');
  const { createDb } = require('../factory');
  const pg = new PGlite();
  const driver = pgliteDriver(pg);
  for (const stmt of buildSchemaDDL(schema as never)) await driver.query(stmt.sql, []);
  const db: any = await createDb({ schema, driver });
  return { db, log: [], transactional: true, close: async () => { await pg.close(); } } as LiveDb;
}

describe.each(engines)('groupBy on %s', (name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    for (const r of rides) await live.db.Ride.create({ data: r });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('filtered and distinct aggregates in one query', async () => {
    if (!live) return;
    const a = await live.db.Ride.aggregate({
      _count: {
        _all: true,
        done: { where: { status: 'done' } },
        active: { where: { status: { in: ['done', 'requested'] } } },
        noFare: { where: { fare: null } },
        riders: { field: 'passengerId', distinct: true },
        doneRiders: { field: 'passengerId', distinct: true, where: { status: 'done' } },
        fares: { field: 'fare' },
      },
      _sum: { fare: true, doneFare: { field: 'fare', where: { status: 'done' } }, cancelledFare: { field: 'fare', where: { status: 'cancelled' } } },
      _avg: { doneFare: { field: 'fare', where: { status: 'done' } } },
      _max: { lastDone: { field: 'createdAt', where: { status: 'done' } } },
    });
    expect(a._count).toEqual({ _all: 5, done: 3, active: 4, noFare: 1, riders: 3, doneRiders: 2, fares: 4 });
    expect(a._sum).toEqual({ fare: 220, doneFare: 220, cancelledFare: 0 });
    expect(a._avg.doneFare).toBeCloseTo(220 / 3, 6);
    expect(iso(a._max.lastDone)).toBe('2026-03-09T08:00:00.000Z');
  });

  it('a filter with no match: count 0, sum null (0 on MongoDB)', async () => {
    if (!live) return;
    const a = await live.db.Ride.aggregate({
      _count: { lost: { where: { status: 'lost' } } },
      _sum: { lost: { field: 'fare', where: { status: 'lost' } } },
    });
    expect(a._count.lost).toBe(0);
    expect(a._sum.lost).toBe(name === 'mongo' ? 0 : null);
  });

  it('a key inside a json column, with having and orderBy on a named aggregate', async () => {
    if (!live) return;
    const rows = await live.db.Ride.groupBy({
      by: [{ as: 'area', field: 'pickup.area' }],
      _count: { _all: true, done: { where: { status: 'done' } } },
      orderBy: { area: 'asc' },
    });
    expect(rows).toEqual([
      { area: 'Ikeja', _count: { _all: 3, done: 2 } },
      { area: 'Yaba', _count: { _all: 2, done: 1 } },
    ]);
    const busy = await live.db.Ride.groupBy({
      by: [{ as: 'area', field: 'pickup.area' }],
      _count: { done: { where: { status: 'done' } } },
      having: { _count: { done: { gte: 2 } } },
      orderBy: { _count: { done: 'desc' } },
    });
    expect(busy.map((r: any) => r.area)).toEqual(['Ikeja']);
  });

  it('per day / week / month in a time zone', async () => {
    if (!live) return;
    const tz = name === 'sqlite' ? '+01:00' : 'Africa/Lagos';
    if (name === 'mysql') {
      // mysql2 writes DATETIME in the process zone; converting from a named
      // zone needs the server's time zone tables (see the 'Z' test below).
      const probe = live.db.Ride.groupBy({ by: [{ as: 'at', field: 'createdAt', unit: 'day' }], _count: { _all: true } });
      const ok = await probe.then(() => true, (e: Error) => { expect(e.message).toMatch(/no time zone tables/); return false; });
      if (!ok) return;
    }
    const days = async (unit: string, timeZone?: string) =>
      (await live!.db.Ride.groupBy({
        by: [{ as: 'at', field: 'createdAt', unit, ...(timeZone ? { timeZone } : {}) }],
        _count: { _all: true },
        orderBy: { at: 'asc' },
      })).map((r: any) => [iso(r.at), r._count._all]);
    expect(await days('day', tz)).toEqual([
      ['2026-03-02T23:00:00.000Z', 3], ['2026-03-07T23:00:00.000Z', 1], ['2026-03-08T23:00:00.000Z', 1],
    ]);
    expect(await days('day', '+01:00')).toEqual(await days('day', tz));
    expect(await days('day')).toEqual([
      ['2026-03-02T00:00:00.000Z', 1], ['2026-03-03T00:00:00.000Z', 2], ['2026-03-08T00:00:00.000Z', 1], ['2026-03-09T00:00:00.000Z', 1],
    ]);
    expect(await days('week', tz)).toEqual([['2026-03-01T23:00:00.000Z', 4], ['2026-03-08T23:00:00.000Z', 1]]);
    expect(await days('month')).toEqual([['2026-03-01T00:00:00.000Z', 5]]);
    expect(await days('hour')).toEqual([
      ['2026-03-02T23:00:00.000Z', 1], ['2026-03-03T10:00:00.000Z', 1], ['2026-03-03T12:00:00.000Z', 1],
      ['2026-03-08T22:00:00.000Z', 1], ['2026-03-09T08:00:00.000Z', 1],
    ]);
  });

  it('a named zone on SQLite is refused', async () => {
    if (!live || name !== 'sqlite') return;
    await expect(live.db.Ride.groupBy({ by: [{ as: 'd', field: 'createdAt', unit: 'day', timeZone: 'Africa/Lagos' }], _count: { _all: true } }))
      .rejects.toThrow(/no IANA time zone database/);
  });

  it('numeric bins, on a json path and on a column, mixed with a plain key', async () => {
    if (!live) return;
    const lat = await live.db.Ride.groupBy({
      by: [{ as: 'lat', field: 'pickup.lat', bin: 0.1 }],
      _count: { _all: true },
      orderBy: { lat: 'asc' },
    });
    expect(lat.map((r: any) => [Math.round(r.lat * 10) / 10, r._count._all])).toEqual([[6.5, 3], [6.6, 2]]);
    const fare = await live.db.Ride.groupBy({
      by: ['status', { as: 'band', field: 'fare', bin: 50 }],
      _count: { _all: true },
      where: { status: 'done' },
      orderBy: [{ band: 'asc' }],
    });
    expect(fare.map((r: any) => [r.status, r.band, r._count._all])).toEqual([['done', 50, 2], ['done', 100, 1]]);
  });
});

describe('MySQL dates stored in the driver zone', () => {
  it('a day key with the driver set to UTC', async () => {
    const mysql = require('mysql2/promise');
    let root: any;
    try { root = await mysql.createConnection({ uri: 'mysql://root@127.0.0.1:3306', connectTimeout: 1000 }); } catch { return; }
    const dbName = `forge_spec_tz_${process.pid}_${Date.now() % 1e7}`;
    await root.query(`CREATE DATABASE ${dbName}`);
    const pool = mysql.createPool({ uri: `mysql://root@127.0.0.1:3306/${dbName}`, timezone: 'Z' });
    try {
      const { mysql2Driver } = require('../adapters/mysql/driver');
      const { buildSchemaDDL } = require('../adapters/mysql/ddl');
      const { applyMigration } = require('../adapters/mysql/migrate');
      const { createDb } = require('../factory');
      await applyMigration(pool, buildSchemaDDL(schema as never));
      const db: any = await createDb({ schema, driver: mysql2Driver(pool) });
      for (const r of rides) await db.Ride.create({ data: r });
      const rows = await db.Ride.groupBy({ by: [{ as: 'd', field: 'createdAt', unit: 'day', timeZone: '+01:00' }], _count: { _all: true }, orderBy: { d: 'asc' } });
      expect(rows.map((r: any) => [iso(r.d), r._count._all])).toEqual([
        ['2026-03-02T23:00:00.000Z', 3], ['2026-03-07T23:00:00.000Z', 1], ['2026-03-08T23:00:00.000Z', 1],
      ]);
      const weeks = await db.Ride.groupBy({ by: [{ as: 'w', field: 'createdAt', unit: 'week', timeZone: '+01:00' }], _count: { _all: true }, orderBy: { w: 'asc' } });
      expect(weeks.map((r: any) => [iso(r.w), r._count._all])).toEqual([['2026-03-01T23:00:00.000Z', 4], ['2026-03-08T23:00:00.000Z', 1]]);
      const hours = await db.Ride.groupBy({ by: [{ as: 'h', field: 'createdAt', unit: 'hour' }], _count: { _all: true }, orderBy: { h: 'asc' } });
      expect(iso(hours[0].h)).toBe('2026-03-02T23:00:00.000Z');
    } finally {
      await pool.end();
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });
});

describe('the SQL text', () => {
  const g = (args: unknown) => buildGroupBy('Ride', Ride as never, args as never);

  it('uses CASE inside the aggregate (portable FILTER) and COUNT(DISTINCT …)', () => {
    const { sql } = pgGroupBy(g({ by: [], _count: { done: { where: { status: 'done' } }, riders: { field: 'passengerId', distinct: true } } }), Ride as never);
    expect(sql).toContain('COUNT(CASE WHEN "gc_rides"."status" = $1 THEN 1 END) AS "__agg_count_done"');
    expect(sql).toContain('COUNT(DISTINCT "gc_rides"."passengerId") AS "__agg_count_riders"');
  });

  it('SQL Server: fixed offsets with SWITCHOFFSET, IANA refused', () => {
    const { sql } = mssqlGroupBy(g({ by: [{ as: 'd', field: 'createdAt', unit: 'week', timeZone: '+01:00' }], _count: { _all: true }, orderBy: { d: 'asc' } }), Ride as never);
    expect(sql).toContain("TODATETIMEOFFSET(DATEADD(week, DATEDIFF(week, 0, DATEADD(day, -1, CAST(SWITCHOFFSET([gc_rides].[createdAt], '+01:00') AS DATETIME2))), 0), '+01:00')");
    expect(() => mssqlGroupBy(g({ by: [{ as: 'd', field: 'createdAt', unit: 'day', timeZone: 'Africa/Lagos' }] }), Ride as never))
      .toThrow(/SQL Server has no IANA time zone database/);
  });

  it('Postgres: a numeric zone is added, not passed to AT TIME ZONE (POSIX sign)', () => {
    const { sql } = pgGroupBy(g({ by: [{ as: 'd', field: 'createdAt', unit: 'day', timeZone: '+01:00' }] }), Ride as never);
    expect(sql).toContain(`((date_trunc('day', ("gc_rides"."createdAt" AT TIME ZONE 'UTC') + INTERVAL '60 minutes') - INTERVAL '60 minutes') AT TIME ZONE 'UTC') AS "d"`);
  });
});

describe('refused shapes', () => {
  const g = (args: unknown) => () => buildGroupBy('Ride', Ride as never, args as never);
  it.each([
    [{ by: ['nope'] }, /'nope' is not a column/],
    [{ by: [{ as: 'd', field: 'status', unit: 'day' }] }, /unit needs a dateTime column/],
    [{ by: [{ as: 'd', field: 'createdAt', unit: 'fortnight' }] }, /unit must be one of/],
    [{ by: [{ as: 'd', field: 'createdAt', unit: 'day', timeZone: 'Mars/Base' }] }, /not a time zone/],
    [{ by: [{ as: 'd', field: 'createdAt', unit: 'day', timeZone: "UTC'; drop" }] }, /not a time zone/],
    [{ by: [{ as: 'x', field: 'fare', bin: -1 }] }, /bin takes a positive number/],
    [{ by: [{ as: 'x', field: 'status', bin: 5 }] }, /bin needs a number column/],
    [{ by: [{ as: 'x', field: 'status.a' }] }, /needs a json or embed column/],
    [{ by: [{ as: 'x', field: "pickup.a'b" }] }, /path part/],
    [{ by: [{ as: 'bad name', field: 'status' }] }, /'as' must be a name/],
    [{ by: [], _sum: { x: { field: 'fare', distinct: true } } }, /distinct only works with _count/],
    [{ by: [], _sum: { x: { where: { status: 'done' } } } }, /field 'x' is not a column/],
    [{ by: [], _count: { x: { field: 'nope' } } }, /field 'nope' is not a column/],
    [{ by: [], _count: { x: { filter: {} } } }, /unknown option 'filter'/],
    [{ by: [], _count: { done: { where: { status: 'done' } } }, having: { _count: { other: { gt: 1 } } } }, /'other' is not a column or an aggregate named/],
  ])('%j', (args, err) => {
    expect(g(args)).toThrow(err);
  });
});
