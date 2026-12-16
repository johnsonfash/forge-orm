// `f.id({ type: 'uuidv7' })`: a time-ordered UUID minted app-side, stored as
// native `uuid` on Postgres / DuckDB. Reference columns are `f.uuid()`.

import { f, model } from '../schema/core';
import type { ModelDef } from '../schema/types';
import { buildSchemaDDL } from '../adapters/postgres/ddl';
import { buildSchemaDDL as duckDDL } from '../adapters/duckdb/ddl';
import { buildSchemaDDL as mssqlDDL } from '../adapters/mssql/ddl';
import { MysqlDialect } from '../adapters/mysql/dialect';
import { SqliteDialect } from '../adapters/sqlite/dialect';
import { uuidv7, uuidv7Time, UUIDV7_PATTERN } from '../uuidv7';
import { openDuckdb, openMongo, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

describe('uuidv7()', () => {
  it('is an RFC 9562 version-7 uuid, lowercase', () => {
    const id = uuidv7();
    expect(id).toMatch(UUIDV7_PATTERN);
    expect(id).toBe(id.toLowerCase());
  });

  it('carries the millisecond it was minted in', () => {
    // Ahead of every other id this file mints: the generator never goes back.
    const at = Date.parse('2030-03-04T05:06:07.089Z');
    expect(uuidv7Time(uuidv7(at))?.getTime()).toBe(at);
  });

  it('sorts by time across milliseconds', () => {
    expect(uuidv7(Date.parse('2026-01-01')) < uuidv7(Date.parse('2026-06-01'))).toBe(true);
  });

  it('is monotonic within one millisecond, and when the clock steps back', () => {
    const now = Date.now() + 10_000;
    const ids = Array.from({ length: 5000 }, () => uuidv7(now));
    ids.push(uuidv7(now - 5000));
    for (let i = 1; i < ids.length; i += 1) expect(ids[i - 1]! < ids[i]!).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('uuidv7Time is null for anything that is not a v7 uuid', () => {
    expect(uuidv7Time('aaaaaaaaaaaaaaaaaaaaaaaa')).toBeNull();
    expect(uuidv7Time('3d6f4b4e-1b9a-4c3e-8f00-000000000000')).toBeNull(); // v4
  });
});

const Shop = model('v7_shops', { id: f.id({ type: 'uuidv7' }), name: f.string() });
const Order = model('v7_orders', {
  id: f.id({ type: 'uuidv7', dbDefault: true }),
  shopId: f.uuid(),
  note: f.string().optional(),
});
const schema = { Shop, Order };

describe('DDL', () => {
  it('Postgres: native uuid for the key and the reference, uuidv7() only when asked', () => {
    const sql = buildSchemaDDL(schema as unknown as Record<string, ModelDef<any>>).map((s) => s.sql).join('\n');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "v7_shops" \(\s*"id" uuid NOT NULL,/);
    expect(sql).toMatch(/"id" uuid NOT NULL DEFAULT uuidv7\(\)/);
    expect(sql).toMatch(/"shopId" uuid NOT NULL/);
    expect(sql).toMatch(/"v7_shops" \(\s*"id" uuid NOT NULL,/);
    expect(sql).not.toMatch(/"v7_shops"[^\n]*uuidv7/);
  });

  it('f.uuid({ default: "uuidv7" }) is a Postgres default', () => {
    const M = model('v7_tokens', { id: f.id({ type: 'string' }), token: f.uuid({ default: 'uuidv7' }) });
    const sql = buildSchemaDDL({ M } as never).map((s) => s.sql).join('\n');
    expect(sql).toMatch(/"token" uuid NOT NULL DEFAULT uuidv7\(\)/);
  });

  it('DuckDB and SQL Server never see uuidv7()', () => {
    const duck = duckDDL(schema as never).map((s) => s.sql).join('\n');
    expect(duck).not.toMatch(/uuidv7/);
    expect(duck).toMatch(/"id" UUID NOT NULL/);
    const ms = mssqlDDL(schema as never).map((s) => s.sql).join('\n');
    expect(ms).not.toMatch(/uuidv7/);
    expect(ms).toMatch(/\[id\] CHAR\(36\)/);
  });

  it('MySQL CHAR(36), SQLite TEXT', () => {
    const fd = (Shop as any).fields.id;
    expect(MysqlDialect.columnType(fd)).toBe('CHAR(36)');
    expect(SqliteDialect.columnType(fd)).toBe('TEXT');
  });

  it('dbDefault is refused on other id types', () => {
    expect(() => f.id({ type: 'uuid', dbDefault: true })).toThrow(/only for type 'uuidv7'/);
  });
});

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['postgres', () => openPostgres(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['sqlite', () => openSqlite(schema)],
  ['mongo', () => openMongo(schema)],
];

describe.each(engines)('uuidv7 keys on %s', (name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => { live = await open(); }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('mints a v7 id app-side, and a reference column holds it', async () => {
    if (!live) return;
    const shop = await live.db.Shop.create({ data: { name: 'a' } });
    expect(shop.id).toMatch(UUIDV7_PATTERN);
    const o = await live.db.Order.create({ data: { shopId: shop.id } });
    expect(o.id).toMatch(UUIDV7_PATTERN);
    const back = await live.db.Order.findFirst({ where: { shopId: shop.id } });
    expect(back.id).toBe(o.id);
    expect(back.shopId).toBe(shop.id);
  });

  it('createMany ids are in insert order, so orderBy id is creation order', async () => {
    if (!live) return;
    await live.db.Shop.createMany({ data: ['b', 'c', 'd'].map((n) => ({ name: n })) });
    const rows = await live.db.Shop.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r: any) => r.name)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('a filter value that is not a uuid matches nothing instead of failing', async () => {
    if (!live) return;
    expect(await live.db.Shop.findUnique({ where: { id: 'not-a-uuid' } })).toBeNull();
    expect(await live.db.Shop.findFirst({ where: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } })).toBeNull();
    const all = await live.db.Shop.count();
    expect(await live.db.Shop.count({ where: { id: { not: 'nope' } } })).toBe(all);
    const one = await live.db.Shop.findFirst({ orderBy: { id: 'asc' } });
    const some = await live.db.Shop.findMany({ where: { id: { in: [one.id, 'nope', null] } } });
    expect(some.map((r: any) => r.id)).toEqual([one.id]);
    expect(await live.db.Shop.count({ where: { id: { in: ['nope'] } } })).toBe(0);
    expect(await live.db.Shop.count({ where: { id: { notIn: ['nope'] } } })).toBe(all);
    expect(await live.db.Order.count({ where: { shopId: 'x' } })).toBe(0);
    expect(await live.db.Shop.updateMany({ where: { id: 'nope' }, data: { name: 'z' } })).toEqual({ count: 0 });
  });

  if (name === 'postgres') {
    it('the column really is uuid, and PG 18 fills DEFAULT uuidv7() for a raw insert', async () => {
      if (!live) return;
      const cols = await live.db.$queryRaw`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'v7_orders' ORDER BY column_name`;
      expect(cols).toEqual(expect.arrayContaining([
        expect.objectContaining({ column_name: 'id', data_type: 'uuid' }),
        expect.objectContaining({ column_name: 'shopId', data_type: 'uuid' }),
      ]));
      const shop = await live.db.Shop.findFirst({});
      const [row] = await live.db.$queryRaw`INSERT INTO v7_orders ("shopId") VALUES (${shop.id}::uuid) RETURNING id::text AS id`;
      expect(row.id).toMatch(UUIDV7_PATTERN);
    });
  }
});
