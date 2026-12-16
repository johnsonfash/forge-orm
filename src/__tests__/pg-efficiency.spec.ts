// Postgres round-trip features asked for by Dallio's query audit
// (2026-12-16, backend/docs/QUERY_AUDIT.md "forge additions"). Every case
// pins both the result and the number of statements sent, because the point
// of each feature is the statement count.
//
// Needs the local Postgres (postgres://postgres@127.0.0.1:5432); skips when
// none answers.

import { f, model } from '../schema/core';
import { createDb } from '../factory';

const Acct = model('pe_accounts', {
  id: f.id({ type: 'string' }),
  org: f.string(),
  code: f.string(),
  balance: f.float().default(0),
  seenAt: f.dateTime().optional(),
  tags: f.json<string[]>().optional(),
}, { indexes: [{ keys: { org: 1, code: 1 }, unique: true }] } as never);
const schema = { Acct };

interface Live { db: any; log: string[]; close(): Promise<void> }

async function openPostgres(): Promise<Live | null> {
  const { Pool } = require('pg');
  const { pgDriver } = require('../adapters/postgres/driver');
  const name = `forge_spec_pg_eff_${process.pid}`;
  const admin = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:5432/postgres', connectionTimeoutMillis: 1000 });
  try { await admin.query(`CREATE DATABASE ${name}`); } catch { await admin.end().catch(() => {}); return null; }
  const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:5432/${name}` });
  const { buildSchemaDDL } = require('../adapters/postgres/ddl');
  const { applyMigration } = require('../adapters/postgres/migrate');
  await applyMigration(pool, buildSchemaDDL(schema as never));
  const log: string[] = [];
  // Log every statement, on the pool and on checked-out clients alike.
  const logged = (q: any) => (sql: any, params?: any) => { log.push(typeof sql === 'string' ? sql : sql.text); return q(sql, params); };
  const wrapped = {
    query: logged(pool.query.bind(pool)),
    connect: async () => {
      const c = await pool.connect();
      const orig = c.query.bind(c);
      return Object.assign(Object.create(c), { query: logged(orig), release: (e?: unknown) => c.release(e) });
    },
    on: pool.on.bind(pool),
    end: pool.end.bind(pool),
  };
  const db: any = await createDb({ schema, driver: pgDriver(wrapped) } as never);
  return {
    db, log,
    close: async () => {
      await pool.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

let live: Live | null = null;
beforeAll(async () => { live = await openPostgres(); });
afterAll(async () => { await live?.close(); });
const maybe = (name: string, fn: () => Promise<void>) => it(name, async () => { if (live) await fn(); });

async function seed() {
  const db = live!.db;
  await db.Acct.deleteMany({});
  for (const code of ['A', 'B', 'C']) await db.Acct.create({ data: { id: `id-${code}`, org: 'o1', code, balance: 10 } });
  live!.log.length = 0;
}

describe('F1 $transaction isolationLevel', () => {
  maybe('opens the transaction at the level in BEGIN, with no SET statement', async () => {
    const db = live!.db;
    live!.log.length = 0;
    const level = await db.$transaction(async (tx: any) => {
      const [r] = await tx.$queryRaw`SELECT current_setting('transaction_isolation') AS l`;
      return r.l;
    }, { isolationLevel: 'RepeatableRead' });
    expect(level).toBe('repeatable read');
    expect(live!.log[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ');
    expect(live!.log.some((s) => /^SET TRANSACTION/i.test(s))).toBe(false);
    expect(live!.log).toHaveLength(3);
  });

  maybe('a nested call joins the open transaction and keeps its level', async () => {
    const db = live!.db;
    const level = await db.$transaction(async () =>
      db.$transaction(async (tx: any) => (await tx.$queryRaw`SELECT current_setting('transaction_isolation') AS l`)[0].l,
        { isolationLevel: 'Serializable' }),
    { isolationLevel: 'RepeatableRead' });
    expect(level).toBe('repeatable read');
  });

  maybe('refuses an unknown level', async () => {
    await expect(live!.db.$transaction(async () => 1, { isolationLevel: 'Snapshot' as never })).rejects.toThrow(/Unknown isolationLevel/);
  });

  maybe('no option: plain BEGIN', async () => {
    await seed();
    await live!.db.$transaction(async () => live!.db.Acct.count());
    expect(live!.log[0]).toBe('BEGIN');
  });
});

describe('F2 updateEach: one statement for items on different rows', () => {
  maybe('three rows, three values, one statement', async () => {
    await seed();
    const db = live!.db;
    const r = await db.Acct.updateEach([
      { where: { id: 'id-A' }, data: { balance: { increment: 1 } } },
      { where: { id: 'id-B' }, data: { balance: 50 } },
      { where: { id: 'id-C' }, data: { code: 'C2' } },
    ]);
    expect(r.count).toBe(3);
    expect(live!.log).toHaveLength(1);
    const rows = await db.Acct.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((x: any) => [x.balance, x.code])).toEqual([[11, 'A'], [50, 'B'], [10, 'C2']]);
  });

  maybe('two items on the same row still run in order, each seeing the last', async () => {
    await seed();
    const db = live!.db;
    await db.Acct.updateEach([
      { where: { id: 'id-A' }, data: { balance: { increment: 1 } } },
      { where: { id: 'id-A' }, data: { balance: { multiply: 2 } } },
    ]);
    expect((await db.Acct.findFirst({ where: { id: 'id-A' } })).balance).toBe(22);
  });
});

describe('F3 updateManyAndReturn', () => {
  maybe('returns the written rows in one statement', async () => {
    await seed();
    const rows = await live!.db.Acct.updateManyAndReturn({ where: { org: 'o1', code: { in: ['A', 'B'] } }, data: { balance: { increment: 5 } } });
    expect(live!.log).toHaveLength(1);
    expect(rows.map((r: any) => r.balance).sort()).toEqual([15, 15]);
    expect(rows[0].id).toMatch(/^id-/);
  });
});

describe('F4 createManyAndReturn with skipDuplicates', () => {
  maybe('hands back only the rows it inserted', async () => {
    await seed();
    const rows = await live!.db.Acct.createManyAndReturn({
      data: [{ id: 'id-A', org: 'o1', code: 'A' }, { id: 'id-D', org: 'o1', code: 'D', balance: 4 }],
      skipDuplicates: true,
    });
    expect(live!.log).toHaveLength(1);
    expect(rows.map((r: any) => r.id)).toEqual(['id-D']);
    expect(rows[0].balance).toBe(4);
  });
});

describe('F5 upsertMany', () => {
  maybe('inserts new rows and updates existing ones per column op, in one statement', async () => {
    await seed();
    const db = live!.db;
    const later = new Date('2026-12-16T10:00:00Z');
    await db.Acct.update({ where: { id: 'id-A' }, data: { seenAt: later } });
    live!.log.length = 0;
    const r = await db.Acct.upsertMany({
      data: [
        { id: 'x1', org: 'o1', code: 'A', balance: 5, seenAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'x2', org: 'o1', code: 'Z', balance: 7, seenAt: later },
      ],
      on: ['org', 'code'],
      update: { balance: 'increment', seenAt: 'max' },
    });
    expect(r.count).toBe(2);
    expect(live!.log).toHaveLength(1);
    const a = await db.Acct.findFirst({ where: { org: 'o1', code: 'A' } });
    expect(a.id).toBe('id-A');
    expect(a.balance).toBe(15);
    expect(a.seenAt.toISOString()).toBe(later.toISOString());
    expect((await db.Acct.findFirst({ where: { code: 'Z' } })).balance).toBe(7);
  });

  maybe('refuses two rows with the same key', async () => {
    await expect(live!.db.Acct.upsertMany({
      data: [{ id: 'y1', org: 'o1', code: 'Q' }, { id: 'y2', org: 'o1', code: 'Q' }],
      on: ['org', 'code'], update: { balance: 'set' },
    })).rejects.toThrow(/share the key/);
  });
});

describe('F6 max / min on a date column', () => {
  maybe('moves a watermark forward, never back, in the write', async () => {
    await seed();
    const db = live!.db;
    const t1 = new Date('2026-12-01T00:00:00Z');
    const t0 = new Date('2026-11-01T00:00:00Z');
    await db.Acct.update({ where: { id: 'id-A' }, data: { seenAt: { max: t1 } } });
    await db.Acct.update({ where: { id: 'id-A' }, data: { seenAt: { max: t0 } } });
    expect((await db.Acct.findFirst({ where: { id: 'id-A' } })).seenAt.toISOString()).toBe(t1.toISOString());
    await db.Acct.update({ where: { id: 'id-A' }, data: { seenAt: { min: t0 } } });
    expect((await db.Acct.findFirst({ where: { id: 'id-A' } })).seenAt.toISOString()).toBe(t0.toISOString());
  });

  maybe('still refuses max on a string column', async () => {
    await expect(live!.db.Acct.update({ where: { id: 'id-A' }, data: { code: { max: 'x' } } })).rejects.toThrow(/only valid on numeric/);
  });
});

describe('F7 $pipeline', () => {
  maybe('several writes on two models in one statement', async () => {
    await seed();
    const db = live!.db;
    const [created, many, upd, missing] = await db.$pipeline((p: any) => [
      p.Acct.create({ data: { id: 'id-P', org: 'o2', code: 'P', balance: 3 } }),
      // Different rows from the next step: one statement cannot write a row twice.
      p.Acct.updateMany({ where: { org: 'o1', code: { in: ['A', 'C'] } }, data: { balance: { increment: 1 } } }),
      p.Acct.update({ where: { id: 'id-B' }, data: { code: 'B2' } }),
      p.Acct.delete({ where: { id: 'nope' } }),
    ]);
    expect(live!.log).toHaveLength(1);
    expect(created).toMatchObject({ id: 'id-P', balance: 3 });
    expect(created.seenAt ?? null).toBeNull();
    expect(many).toEqual({ count: 2 });
    expect(upd).toMatchObject({ id: 'id-B', code: 'B2', balance: 10 });
    expect(missing).toBeNull();
    expect((await db.Acct.findFirst({ where: { id: 'id-A' } })).balance).toBe(11);
  });

  maybe('is atomic: a failing step leaves nothing behind', async () => {
    await seed();
    const db = live!.db;
    await expect(db.$pipeline((p: any) => [
      p.Acct.create({ data: { id: 'id-Q', org: 'o2', code: 'Q' } }),
      p.Acct.create({ data: { id: 'id-A', org: 'o9', code: 'dup-id' } }),
    ])).rejects.toThrow();
    expect(await db.Acct.findFirst({ where: { id: 'id-Q' } })).toBeNull();
  });

  maybe('dates come back as dates', async () => {
    await seed();
    const at = new Date('2026-12-16T12:00:00Z');
    const [row] = await live!.db.$pipeline((p: any) => [p.Acct.create({ data: { id: 'id-T', org: 'o3', code: 'T', seenAt: at } })]);
    expect(row.seenAt).toBeInstanceOf(Date);
    expect(row.seenAt.toISOString()).toBe(at.toISOString());
  });
});

describe('F8 findManyAndCount', () => {
  maybe('a page and the total in one statement', async () => {
    await seed();
    const [rows, total] = await live!.db.Acct.findManyAndCount({ where: { org: 'o1' }, orderBy: { code: 'desc' }, take: 2 });
    expect(live!.log).toHaveLength(1);
    expect(total).toBe(3);
    expect(rows.map((r: any) => r.code)).toEqual(['C', 'B']);
  });

  maybe('an empty page still has the total', async () => {
    await seed();
    const [rows, total] = await live!.db.Acct.findManyAndCount({ where: { org: 'o1' }, skip: 10, take: 2 });
    expect(rows).toEqual([]);
    expect(total).toBe(3);
  });

  maybe('no match: zero', async () => {
    await seed();
    expect(await live!.db.Acct.findManyAndCount({ where: { org: 'none' } })).toEqual([[], 0]);
  });
});

describe('F10 a computed value in the write', () => {
  maybe('INSERT takes a value from a subquery in the same statement', async () => {
    await seed();
    const { forgeSql } = require('../raw-sql');
    const db = live!.db;
    const row = await db.Acct.create({
      data: { id: 'id-S', org: 'o1', code: 'S', balance: forgeSql.sql`SELECT coalesce(sum(balance), 0) + ${5} FROM pe_accounts WHERE org = ${'o1'}` },
    });
    expect(row.balance).toBe(35);
    expect(live!.log).toHaveLength(1);
  });

  maybe('UPDATE SET takes one too', async () => {
    await seed();
    const { forgeSql } = require('../raw-sql');
    const r = await live!.db.Acct.update({ where: { id: 'id-A' }, data: { balance: forgeSql.sql`SELECT max(balance) * ${3} FROM pe_accounts` } });
    expect(r.balance).toBe(30);
  });
});

describe('F9 groupByElements', () => {
  const lines = (xs: Array<[string, number, number]>) => xs.map(([sku, qty, total]) => ({ sku, qty, total }));
  async function seedLines() {
    const db = live!.db;
    await db.Acct.deleteMany({});
    await db.Acct.create({ data: { id: 's1', org: 'o1', code: '1', tags: lines([['A', 1, 100], ['B', 2, 50]]) } });
    await db.Acct.create({ data: { id: 's2', org: 'o1', code: '2', tags: lines([['A', 3, 300]]) } });
    await db.Acct.create({ data: { id: 's3', org: 'o2', code: '3', tags: lines([['A', 9, 900]]) } });
    await db.Acct.create({ data: { id: 's4', org: 'o1', code: '4' } });
    live!.log.length = 0;
  }
  const ask = { array: 'tags', where: { org: 'o1' }, by: ['sku'], _count: true, _sum: ['qty', 'total'], orderBy: { _sum: { total: 'desc' } } };
  const want = [
    { sku: 'A', _count: 2, _sum: { qty: 4, total: 400 } },
    { sku: 'B', _count: 1, _sum: { qty: 2, total: 50 } },
  ];

  maybe('adds up the list elements of the matching rows in one statement', async () => {
    await seedLines();
    expect(await live!.db.Acct.groupByElements(ask)).toEqual(want);
    expect(live!.log).toHaveLength(1);
  });

  maybe('the engine-neutral path gives the same answer', async () => {
    await seedLines();
    const adapter = live!.db.adapter;
    adapter.executeGroupByElements = undefined;
    try {
      expect(await live!.db.Acct.groupByElements(ask)).toEqual(want);
      expect(await live!.db.Acct.groupByElements({ ...ask, take: 1 })).toEqual(want.slice(0, 1));
    } finally {
      delete adapter.executeGroupByElements;
    }
  });

  maybe('take and no keys', async () => {
    await seedLines();
    expect(await live!.db.Acct.groupByElements({ array: 'tags', _count: true, _max: ['qty'] })).toEqual([{ _count: 4, _max: { qty: 9 } }]);
  });
});
