// dateTime values mean the same instant on every database: strings are
// parsed (a date-only string is UTC midnight), invalid dates throw, and
// DuckDB reads back a Date.

import { f, model } from '../schema/core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const schema = { ev: model('events', { id: f.id({ type: 'string' }), at: f.dateTime() }) };
const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema as any)],
  ['duckdb', () => openDuckdb(schema as any)],
  ['postgres', () => openPostgres(schema as any)],
  ['mysql', () => openMysql(schema as any)],
  ['mongo', () => openMongo(schema as any)],
  ['indexeddb', () => openIndexedDb(schema as any)],
];

describe.each(engines)('date values on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let db: any;
  const ids = async (where: any) => (await db.ev.findMany({ where, orderBy: { id: 'asc' } })).map((r: any) => r.id).join(',');
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    db = live.db;
    await db.ev.create({ data: { id: 'a', at: new Date('2026-03-01T23:30:00.123Z') } });
    await db.ev.create({ data: { id: 'b', at: '2026-03-02T00:30:00+01:00' } });
    await db.ev.create({ data: { id: 'c', at: new Date('1960-01-01T00:00:00Z') } });
  });
  afterAll(async () => { await live?.close(); });

  it('reads back Dates', async () => {
    if (!live) return;
    const rows = await db.ev.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r: any) => (Object.prototype.toString.call(r.at) === '[object Date]' ? r.at.toISOString() : String(r.at))))
      .toEqual(['2026-03-01T23:30:00.123Z', '2026-03-01T23:30:00.000Z', '1960-01-01T00:00:00.000Z']);
  });

  it('compares instants, whatever the string form', async () => {
    if (!live) return;
    expect(await ids({ at: { gte: '2026-03-01T23:30:00Z' } })).toBe('a,b');
    expect(await ids({ at: { gt: '2026-03-02T00:00:00+01:00' } })).toBe('a,b');
    expect(await ids({ at: { lt: '2026-03-02' } })).toBe('a,b,c');
    expect(await ids({ at: '2026-03-01T23:30:00.123Z' })).toBe('a');
  });

  it('invalid dates throw', async () => {
    if (!live) return;
    await expect(ids({ at: { gt: 'not-a-date' } })).rejects.toThrow(/is not a date/);
    await expect(ids({ at: { gt: new Date('x') } })).rejects.toThrow(/Invalid Date/);
    await expect(db.ev.create({ data: { id: 'z', at: new Date('x') } })).rejects.toThrow(/Invalid Date/);
    await expect(db.ev.create({ data: { id: 'y', at: 0 } })).rejects.toThrow(/takes a Date/);
    await expect(db.ev.update({ where: { id: 'a' }, data: { at: 'nope' } })).rejects.toThrow(/is not a date/);
    expect(await db.ev.count()).toBe(3);
  });
});
