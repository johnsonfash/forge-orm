// upsert follows Prisma: `where` must pin a unique key; the row it matches is
// updated, otherwise `create` is inserted. It never updates a row the where
// did not match, and the insert applies `create` only.

import { f, model } from '../schema/core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const User = model('uw_users', {
  id: f.id({ type: 'string' }),
  email: f.string().unique(),
  name: f.string(),
});
const Counter = model('uw_counters', {
  id: f.id({ type: 'string' }),
  provider: f.string(),
  event_id: f.string(),
  n: f.int().default(0),
  note: f.string().optional(),
}, { uniques: [['provider', 'event_id']] });
const schema = { user: User, counter: Counter };

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['mongo', () => openMongo(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
];

describe.each(engines)('upsert where on %s', (name, open) => {
  let live: LiveDb | null = null;
  const all = async () => (await live!.db.user.findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.id}:${r.email}:${r.name}`);
  beforeAll(async () => { live = await open(); });
  afterAll(async () => { await live?.close(); });
  beforeEach(async () => {
    if (!live) return;
    await live.db.user.deleteMany({});
    await live.db.counter.deleteMany({});
    await live.db.user.create({ data: { id: 'u1', email: 'a@x', name: 'A' } });
    await live.db.user.create({ data: { id: 'u2', email: 'b@x', name: 'B' } });
  });

  it('never updates a row the where did not match', async () => {
    if (!live) return;
    const db = live.db;
    // id u3 does not exist; create's email collides with u1 (SQL rejects it).
    await db.user.upsert({ where: { id: 'u3' }, create: { id: 'u3', email: 'a@x', name: 'C' }, update: { name: 'HIJACK' } }).catch(() => {});
    await db.user.upsert({ where: { email: 'nope@x' }, create: { id: 'u7', email: 'b@x', name: 'X' }, update: { name: 'Y' } }).catch(() => {});
    const rows = await all();
    expect(rows).toEqual(expect.arrayContaining(['u1:a@x:A', 'u2:b@x:B']));
    expect(rows.join(' ')).not.toMatch(/HIJACK|:Y/);
  });

  it('a unique key plus a filter that fails creates instead of updating', async () => {
    if (!live) return;
    const r = await live.db.user.upsert({ where: { email: 'a@x', name: 'Nope' }, create: { id: 'u4', email: 'z@x', name: 'New' }, update: { name: 'WRONG' } });
    expect(r.id).toBe('u4');
    expect(await all()).toEqual(['u1:a@x:A', 'u2:b@x:B', 'u4:z@x:New']);
  });

  it('a where without a unique key throws', async () => {
    if (!live) return;
    await expect(live.db.user.upsert({ where: { name: 'B' }, create: { id: 'u5', email: 'q@x', name: 'B' }, update: { name: 'B2' } })).rejects.toThrow(/pins a unique key/);
    await expect(live.db.user.upsert({ where: {}, create: { id: 'u6', email: 'w@x', name: 'W' }, update: { name: 'ALL' } })).rejects.toThrow(/pins a unique key/);
    expect(await all()).toEqual(['u1:a@x:A', 'u2:b@x:B']);
  });

  it('a composite unique selector works, and the insert applies create only', async () => {
    if (!live) return;
    const up = (note: string) => live!.db.counter.upsert({
      where: { provider_event_id: { provider: 's', event_id: 'e1' } },
      create: { id: 'c1', provider: 's', event_id: 'e1' },
      update: { n: { increment: 1 }, note },
    });
    const first = await up('first');
    expect([first.n, first.note ?? null]).toEqual([0, null]);
    const second = await up('second');
    expect([second.n, second.note]).toEqual([1, 'second']);
    expect(await live.db.counter.count()).toBe(1);
  });

  it('an existing row is updated', async () => {
    if (!live) return;
    const r = await live.db.user.upsert({ where: { email: 'a@x' }, create: { id: 'u9', email: 'a@x', name: 'N' }, update: { name: 'A2' } });
    expect([r.id, r.name]).toEqual(['u1', 'A2']);
    void name;
  });
});
