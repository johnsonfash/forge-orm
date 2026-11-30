// updateEach — many updateMany's, each with its own where/data, as ONE
// operation: one bulkWrite round trip on Mongo, one transaction elsewhere.
// Asked for by Dallio's query-efficiency audit (2026-11-30): import-row
// validation, reconciliation and payroll write a different value per row,
// which was one round trip per row.

import { f, model } from '../schema/core';
import { createDb } from '../factory';
import { openMongo, openSqlite, type LiveDb } from './_live-dbs';

const Acct = model('ue_accounts', {
  id: f.id({ type: 'string' }),
  code: f.string(),
  balance: f.float().default(0),
  note: f.string().optional(),
  tags: f.json<string[]>().optional(),
});
const schema = { Acct };

/** A scratch database on the local Postgres; null (spec skips) when none answers. */
async function openPostgres(): Promise<LiveDb | null> {
  const { Pool } = require('pg');
  const { pgDriver } = require('../adapters/postgres/driver');
  const name = `forge_spec_update_each_${process.pid}`;
  const admin = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:5432/postgres', connectionTimeoutMillis: 1000 });
  try { await admin.query(`CREATE DATABASE ${name}`); } catch { await admin.end().catch(() => {}); return null; }
  const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:5432/${name}` });
  const { buildSchemaDDL } = require('../adapters/postgres/ddl');
  const { applyMigration } = require('../adapters/postgres/migrate');
  await applyMigration(pool, buildSchemaDDL(schema as never));
  const db: any = await createDb({ schema, driver: pgDriver(pool) } as never);
  return {
    db, log: [], transactional: true,
    close: async () => {
      await pool.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

type Opener = () => Promise<LiveDb | null>;
const engines: Array<[string, Opener]> = [
  ['mongo', () => openMongo(schema)],
  ['postgres', openPostgres],
  ['sqlite', () => openSqlite(schema)],
];

describe.each(engines)('updateEach on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => { live = await open(); });
  afterAll(async () => { await live?.close(); });

  const seed = async () => {
    const db = live!.db;
    await db.Acct.deleteMany({});
    for (const code of ['A', 'B', 'C']) await db.Acct.create({ data: { id: `id-${code}`, code, balance: 10 } });
  };
  const state = async () =>
    (await live!.db.Acct.findMany({ orderBy: { code: 'asc' } })).map((r: any) => `${r.code}:${r.balance}:${r.note ?? '-'}`).join(' ');

  it('applies a different value per row and counts the matches', async () => {
    if (!live) return;
    await seed();
    const r = await live.db.Acct.updateEach([
      { where: { code: 'A' }, data: { balance: { increment: 5 } } },
      { where: { code: 'B' }, data: { balance: { increment: -3 }, note: 'b' } },
      { where: { code: 'C' }, data: { note: 'c', tags: ['x', 'y'] } },
      { where: { code: 'nobody' }, data: { note: 'never' } },
    ]);
    expect(r).toEqual({ count: 3 });
    expect(await state()).toBe('A:15:- B:7:b C:10:c');
    const c = await live.db.Acct.findFirst({ where: { code: 'C' } });
    expect(c.tags).toEqual(['x', 'y']);
  });

  it('runs items in order — a later item sees an earlier write', async () => {
    if (!live) return;
    await seed();
    await live.db.Acct.updateEach([
      { where: { code: 'A' }, data: { note: 'first' } },
      { where: { note: 'first' }, data: { balance: 99 } },
    ]);
    expect(await state()).toBe('A:99:first B:10:- C:10:-');
  });

  it('an empty list is a no-op', async () => {
    if (!live) return;
    await seed();
    expect(await live.db.Acct.updateEach([])).toEqual({ count: 0 });
  });

  it('rolls back with the surrounding transaction', async () => {
    if (!live || live.transactional === false) return;
    await seed();
    await live.db.$transaction(async () => {
      await live!.db.Acct.updateEach([
        { where: { code: 'A' }, data: { balance: { increment: 1 } } },
        { where: { code: 'B' }, data: { balance: { increment: 1 } } },
      ]);
      throw new Error('roll back');
    }).catch(() => undefined);
    expect(await state()).toBe('A:10:- B:10:- C:10:-');
  });
});

describe('updateEach on mongo is one round trip', () => {
  it('sends a single bulkWrite (update command) for many items', async () => {
    const live = await openMongo(schema);
    if (!live) return;
    try {
      for (const code of ['A', 'B', 'C', 'D']) await live.db.Acct.create({ data: { id: `id-${code}`, code, balance: 0 } });
      live.log.length = 0;
      await live.db.Acct.updateEach(['A', 'B', 'C', 'D'].map((code, i) => ({ where: { code }, data: { balance: { increment: i } } })));
      expect(live.log).toEqual(['update']);
    } finally {
      await live.close();
    }
  });
});
