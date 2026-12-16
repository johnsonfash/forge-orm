// Sum / average / min / max over a to-many relation, per parent row, in the
// same query: `_avg: { select: { rating: { relation: 'reviews', field:
// 'stars', where?, orderBy?, take? } } }`. With take, only the first N rows by
// orderBy count ("average of the latest 500 ratings").

import { f, model, rel } from '../schema/core';
import { buildSelect } from '../ir/build';
import { compileSelect as mssqlSelect } from '../adapters/mssql/compile-from-ir';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Driver = model('ra_drivers', { id: f.id({ type: 'string' }), name: f.string() }).relate(() => ({
  ratings: rel.many('Rating', { on: 'driverId', refs: 'id' }),
}));
const Rating = model('ra_ratings', {
  id: f.id({ type: 'string' }),
  driverId: f.string(),
  stars: f.int(),
  kind: f.string(),
  createdAt: f.dateTime(),
}).relate(() => ({
  driver: rel.one('Driver', { on: 'driverId', refs: 'id' }),
}));
const schema = { Driver, Rating };

const at = (d: number) => new Date(Date.UTC(2026, 2, d));
const ratings = [
  ['r1', 'ann', 5, 'trip', 1], ['r2', 'ann', 3, 'trip', 2], ['r3', 'ann', 4, 'tip', 3],
  ['r4', 'ann', 1, 'trip', 4], ['r5', 'bob', 2, 'trip', 1],
] as const;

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

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
  ['mongo', () => openMongo(schema)],
  ['postgres', () => openPostgres(schema)],
  ['pglite', () => openPglite()],
  ['mysql', () => openMysql(schema)],
  ['duckdb', () => openDuckdb(schema)],
];

const iso = (d: unknown) => (Object.prototype.toString.call(d) === '[object Date]' ? (d as Date).toISOString() : d);

describe.each(engines)('relation aggregates on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    for (const id of ['ann', 'bob', 'cy']) await live.db.Driver.create({ data: { id, name: id } });
    for (const [id, driverId, stars, kind, d] of ratings) {
      await live.db.Rating.create({ data: { id, driverId, stars, kind, createdAt: at(d) } });
    }
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('avg / sum / min / max, filtered, with an empty parent', async () => {
    if (!live) return;
    const rows = await live.db.Driver.findMany({
      orderBy: { id: 'asc' },
      select: {
        id: true,
        _avg: { select: { ratings: { field: 'stars' } } },
        _sum: { select: { tripStars: { relation: 'ratings', field: 'stars', where: { kind: 'trip' } } } },
        _min: { select: { ratings: { field: 'stars' } } },
        _max: { select: { last: { relation: 'ratings', field: 'createdAt' } } },
        _count: { select: { ratings: true } },
      },
    });
    expect(rows.map((r: any) => [r.id, r._avg.ratings, r._sum.tripStars, r._min.ratings, iso(r._max.last), r._count.ratings])).toEqual([
      ['ann', 13 / 4, 9, 1, at(4).toISOString(), 4],
      ['bob', 2, 2, 2, at(1).toISOString(), 1],
      ['cy', null, null, null, null, 0],
    ]);
  });

  it('average of the latest N', async () => {
    if (!live) return;
    const ann = await live.db.Driver.findFirst({
      where: { id: 'ann' },
      include: { _avg: { select: { recent: { relation: 'ratings', field: 'stars', orderBy: { createdAt: 'desc' }, take: 2 } } } },
    });
    expect(ann.name).toBe('ann');
    expect(ann._avg.recent).toBe((1 + 4) / 2);
  });

  it('inside a nested include', async () => {
    if (!live) return;
    const r = await live.db.Rating.findFirst({
      where: { id: 'r5' },
      include: { driver: { select: { id: true, _avg: { select: { ratings: { field: 'stars' } } } } } },
    });
    expect(r.driver).toEqual({ id: 'bob', _avg: { ratings: 2 } });
  });

  // IndexedDB ignored all of these on an included relation.
  it('a nested include keeps its orderBy, take and select', async () => {
    if (!live) return;
    const d = await live.db.Driver.findFirst({
      where: { id: 'ann' },
      include: { ratings: { orderBy: { createdAt: 'desc' }, take: 2, select: { id: true, stars: true } } },
    });
    expect(d.ratings).toEqual([{ id: 'r4', stars: 1 }, { id: 'r3', stars: 4 }]);
  });
});

describe('shape', () => {
  const sel = (args: unknown) => () => buildSelect('Driver', Driver as never, args as never, 'many', schema as never);
  it.each([
    [{ select: { _avg: { ratings: { field: 'stars' } } } }, /takes \{ select/],
    [{ select: { _avg: { select: { nope: { field: 'stars' } } } } }, /'nope' is not a relation/],
    [{ select: { _avg: { select: { ratings: { field: 'nope' } } } } }, /'nope' is not a column of 'ra_ratings'/],
    [{ select: { _avg: { select: { ratings: { field: 'stars', take: 5 } } } } }, /take needs an orderBy/],
    [{ select: { _avg: { select: { ratings: { field: 'stars', limit: 5 } } } } }, /unknown option 'limit'/],
    [{ select: { _avg: { select: { ratings: true } } } }, /takes \{ field/],
  ])('%j', (args, err) => expect(sel(args)).toThrow(err));

  it('a to-one relation is refused', () => {
    expect(() => buildSelect('Rating', Rating as never, { select: { _avg: { select: { driver: { field: 'name' } } } } } as never, 'many', schema as never))
      .toThrow(/to-one relation/);
  });

  it('SQL Server uses TOP in the derived table', () => {
    const n = buildSelect('Driver', Driver as never, {
      select: { id: true, _avg: { select: { r: { relation: 'ratings', field: 'stars', orderBy: { createdAt: 'desc' }, take: 500 } } } },
    } as never, 'many', schema as never);
    const { sql } = mssqlSelect(n, Driver as never);
    expect(sql).toMatch(/SELECT AVG\(CAST\(\[t\d+\]\.\[v\] AS FLOAT\)\) FROM \(SELECT TOP \(500\) \[c\d+\]\.\[stars\] AS \[v\]/);
    expect(sql).not.toMatch(/LIMIT|FETCH NEXT/);
  });
});
