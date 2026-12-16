// f.decimal(): read back as a string everywhere, no silent rounding from a
// default column type, and numeric order / comparison / sums (MongoDB
// stored the string, so '10' sorted before '9' and _sum was 0).

import { f, model } from '../schema/core';
import { MysqlDialect } from '../adapters/mysql/dialect';
import { MssqlDialect } from '../adapters/mssql/dialect';
import { DuckdbDialect } from '../adapters/duckdb/dialect';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Item = model('dv_items', {
  id: f.id({ type: 'string' }),
  dec: f.decimal().optional(),
  money: f.decimal({ precision: 20, scale: 2 }).optional(),
});
const schema = { item: Item };

describe('decimal column types', () => {
  it('a scale without a precision throws', () => {
    expect(() => f.decimal({ scale: 2 })).toThrow(/needs a precision/);
  });
  it('the default type keeps fractions', () => {
    const fd = (Item as any).fields.dec;
    expect((MysqlDialect as any).columnType(fd)).toBe('DECIMAL(65,30)');
    expect((MssqlDialect as any).columnType(fd)).toBe('DECIMAL(32,16)');
    expect((DuckdbDialect as any).columnType(fd)).toBe('DECIMAL(38,10)');
  });
});

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['mongo', () => openMongo(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
];

describe.each(engines)('decimal values on %s', (name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    await live.db.item.create({ data: { id: 'a', dec: '1.25', money: '100.10' } });
    await live.db.item.create({ data: { id: 'b', dec: '9', money: '0.10' } });
    await live.db.item.create({ data: { id: 'c', dec: '10', money: '0.20' } });
  });
  afterAll(async () => { await live?.close(); });

  it('reads back strings, fractions kept', async () => {
    if (!live) return;
    const rows = await live.db.item.findMany({ orderBy: { id: 'asc' } });
    for (const r of rows) expect(typeof r.dec).toBe('string');
    expect(Number(rows[0].dec)).toBe(1.25);
    expect(Number(rows[0].money)).toBe(100.1);
  });

  it('orders, compares and sums as numbers (or refuses, on IndexedDB)', async () => {
    if (!live) return;
    const db = live.db;
    if (name === 'indexeddb') {
      await expect(db.item.findMany({ orderBy: { dec: 'asc' } })).rejects.toThrow(/stores a decimal as text/);
      await expect(db.item.findMany({ where: { dec: { gt: '5' } } })).rejects.toThrow(/stores a decimal as text/);
      await expect(db.item.aggregate({ _sum: { money: true } })).rejects.toThrow(/stores a decimal as text/);
      expect((await db.item.findMany({ where: { dec: '9' } })).map((r: any) => r.id)).toEqual(['b']);
      return;
    }
    expect((await db.item.findMany({ orderBy: { dec: 'asc' } })).map((r: any) => r.id)).toEqual(['a', 'b', 'c']);
    expect((await db.item.findMany({ where: { dec: { gt: '5' } }, orderBy: { id: 'asc' } })).map((r: any) => r.id)).toEqual(['b', 'c']);
    const agg = await db.item.aggregate({ _sum: { money: true }, _max: { dec: true }, _count: { money: true } });
    expect(typeof agg._sum.money).toBe('string');
    expect(Number(agg._sum.money)).toBeCloseTo(100.4, 6);
    expect(agg._max.dec).toEqual(expect.any(String));
    expect(Number(agg._max.dec)).toBe(10);
    expect(agg._count.money).toBe(3);
  });

  it('sums and averages wide decimals as exact text', async () => {
    // SQLite stores a decimal as a double (DECIMAL.md), so only the type is checked there.
    if (!live || name === 'indexeddb') return;
    const db = live.db;
    await db.item.create({ data: { id: 'w1', dec: '12345678901234567.89' } });
    await db.item.create({ data: { id: 'w2', dec: '0.01' } });
    try {
      const where = { id: { in: ['w1', 'w2'] } };
      const agg = await db.item.aggregate({ where, _sum: { dec: true }, _avg: { dec: true }, _min: { dec: true } });
      for (const v of [agg._sum.dec, agg._avg.dec, agg._min.dec]) expect(typeof v).toBe('string');
      const groups = await db.item.groupBy({ by: ['id'], where, _sum: { dec: true }, orderBy: { id: 'asc' } });
      expect(typeof groups[0]._sum.dec).toBe('string');
      if (name === 'sqlite') return;
      expect(agg._sum.dec).toMatch(/^12345678901234567\.90*$/);
      expect(Number(agg._min.dec)).toBe(0.01);
      expect(groups[0]._sum.dec).toMatch(/^12345678901234567\.890*$/);
    } finally {
      await db.item.deleteMany({ where: { id: { in: ['w1', 'w2'] } } });
    }
  });

  it('increments exactly', async () => {
    // SQLite has no decimal type: NUMERIC affinity stores a double (DECIMAL.md).
    if (!live || name === 'indexeddb' || name === 'sqlite') return;
    await live.db.item.update({ where: { id: 'b' }, data: { money: { increment: '0.2' } } });
    const r = await live.db.item.findUnique({ where: { id: 'b' } });
    expect(Number(r.money)).toBe(0.3);
  });
});
