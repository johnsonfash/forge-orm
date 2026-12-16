// A write outside a transaction is never part of it, and a tx handle cannot
// write once its transaction has finished.
//
//   SQLite / DuckDB: one connection. A plain write issued while another
//   caller's $transaction was open ran inside it and was rolled back with it.
//   Postgres / MySQL: a kept `tx` wrote on its released pooled connection —
//   outside any transaction, or inside the next caller's.

import { blogSchema, openDuckdb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const schema = blogSchema();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['mongo', async () => { const m = await openMongo(schema); return m && m.replicaSet ? m : (await m?.close(), null); }],
];

describe.each(engines)('transaction isolation on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => { live = await open(); });
  afterAll(async () => { await live?.close(); });
  beforeEach(async () => { await live?.db.user.deleteMany({}); });

  it('a plain write during another caller\'s transaction survives its rollback', async () => {
    if (!live) return;
    const db = live.db;
    const t1 = db.$transaction(async (tx: any) => {
      await tx.user.create({ data: { id: 'tx1', email: 't@x', name: 'T' } });
      await sleep(60);
      throw new Error('rollback');
    }).catch(() => {});
    await sleep(10);
    await db.user.create({ data: { id: 'outside', email: 'o@x', name: 'O' } });
    await t1;
    expect((await db.user.findMany({})).map((u: any) => u.id)).toEqual(['outside']);
  });

  it('raw SQL through db inside the callback joins the transaction', async () => {
    if (!live || _name === 'mongo') return;
    const db = live.db;
    await db.$transaction(async () => {
      await db.$executeRaw`INSERT INTO users (id, email, name) VALUES (${'r1'}, ${'r@x'}, ${'R'})`;
      throw new Error('rollback');
    }).catch(() => {});
    expect(await db.user.count()).toBe(0);
  });

  it('a tx handle used after commit throws', async () => {
    if (!live) return;
    const db = live.db;
    let kept: any;
    await db.$transaction(async (tx: any) => { kept = tx; await tx.user.create({ data: { id: 'u0', email: '0@x', name: '0' } }); });
    await expect(Promise.resolve().then(() => kept.user.create({ data: { id: 'late', email: 'l@x', name: 'L' } }))).rejects.toThrow(/Transaction already closed/);
    const users = kept && (() => kept.user);
    expect(users).toThrow(/Transaction already closed/);
    expect((await db.user.findMany({})).map((u: any) => u.id)).toEqual(['u0']);
  });
});
