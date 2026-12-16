// Values that do not fit their column are refused before the query, on
// every database (they were stored, rounded or flipped differently by each).

import { f, model } from '../schema/core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const schema = { t: model('things', {
  id: f.id({ type: 'string' }),
  status: f.enumOf(['open', 'closed'] as const),
  n: f.int(),
  ok: f.bool().optional(),
}) };
const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema as any)],
  ['duckdb', () => openDuckdb(schema as any)],
  ['postgres', () => openPostgres(schema as any)],
  ['mysql', () => openMysql(schema as any)],
  ['mongo', () => openMongo(schema as any)],
  ['indexeddb', () => openIndexedDb(schema as any)],
];

describe.each(engines)('write value checks on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let db: any;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    db = live.db;
    await db.t.create({ data: { id: 'a', status: 'open', n: 1, ok: false } });
  });
  afterAll(async () => { await live?.close(); });

  it.each([
    [{ status: 'bogus', n: 1 }, /not one of 'open', 'closed'/],
    [{ status: 'open', n: '12abc' }, /takes a whole number/],
    [{ status: 'open', n: 1.9 }, /takes a whole number/],
    [{ status: 'open', n: 2 ** 31 }, /out of range/],
    [{ status: 'open', n: 1, ok: 'false' }, /takes true or false/],
    [{ status: 'open' }, /'n' is required/],
    [{ status: null, n: 1 }, /is required; null/],
  ])('create %p throws', async (data, msg) => {
    if (!live) return;
    await expect(db.t.create({ data: { id: 'x', ...data } })).rejects.toThrow(msg);
    await expect(db.t.createMany({ data: [{ id: 'y', ...data }] })).rejects.toThrow(msg);
    expect(await db.t.count()).toBe(1);
  });

  it('update and where check too', async () => {
    if (!live) return;
    await expect(db.t.update({ where: { id: 'a' }, data: { status: 'nope' } })).rejects.toThrow(/not one of/);
    await expect(db.t.update({ where: { id: 'a' }, data: { ok: 'true' } })).rejects.toThrow(/true or false/);
    await expect(db.t.findMany({ where: { ok: 'false' } })).rejects.toThrow(/is a boolean/);
    expect((await db.t.findUnique({ where: { id: 'a' } })).status).toBe('open');
  });
});
