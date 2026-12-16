// Update data that used to be misread:
//   * a json value whose keys happen to be operator names ({ min, max },
//     { set, y }, { unset, a }, { push, tag }) was run as the operator;
//   * { set: undefined } wrote NULL and { increment: undefined } NaN / NULL;
//   * 'abc' and 1.7 were accepted as increments of an int column;
//   * a bigint increment went through Number() and rounded past 2^53.

import { f, model } from '../schema/core';
import { buildUpdateData } from '../ir/build/data';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Item = model('udv_items', {
  id: f.id({ type: 'string' }),
  n: f.int().default(0),
  big: f.bigint().optional(),
  label: f.string().optional(),
  meta: f.json<any>().optional(),
  tags: f.stringArray().optional(),
});
const schema = { item: Item };

describe('buildUpdateData', () => {
  it('a json object with operator-named keys is a value', () => {
    for (const v of [{ min: 1, max: 10 }, { set: 'x', y: 1 }, { unset: true, a: 1 }, { push: 1, tag: 'x' }]) {
      expect(buildUpdateData(Item as any, { meta: v })).toEqual({ set: { meta: v } });
    }
  });
  it('a single operator key on a json / list column is still an operator', () => {
    expect(buildUpdateData(Item as any, { tags: { push: 'a' } })).toEqual({ push: { tags: 'a' } });
    expect(buildUpdateData(Item as any, { meta: { set: { a: 1 } } })).toEqual({ set: { meta: { a: 1 } } });
  });
  it('an operator given undefined changes nothing', () => {
    expect(buildUpdateData(Item as any, { label: { set: undefined }, n: { increment: undefined } })).toEqual({});
  });
  it('rejects operands that are not numbers', () => {
    expect(() => buildUpdateData(Item as any, { n: { increment: 'abc' } })).toThrow(/finite number/);
    expect(() => buildUpdateData(Item as any, { n: { increment: NaN } })).toThrow(/finite number/);
    expect(() => buildUpdateData(Item as any, { n: { increment: 1.7 } })).toThrow(/integer/);
    expect(() => buildUpdateData(Item as any, { big: { increment: 1.5 } })).toThrow(/integer/);
    expect(() => buildUpdateData(Item as any, { n: { unset: 'yes' } })).toThrow(/true or false/);
  });
  it('a bigint operand stays a bigint', () => {
    expect(buildUpdateData(Item as any, { big: { increment: 9007199254740993n } })).toEqual({ increment: { big: 9007199254740993n } });
    expect(buildUpdateData(Item as any, { big: { decrement: '9007199254740993' } })).toEqual({ increment: { big: -9007199254740993n } });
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

describe.each(engines)('update data values on %s', (name, open) => {
  let live: LiveDb | null = null;
  const get = () => live!.db.item.findUnique({ where: { id: 'a' } });
  beforeAll(async () => { live = await open(); });
  afterAll(async () => { await live?.close(); });
  beforeEach(async () => {
    if (!live) return;
    await live.db.item.deleteMany({});
    await live.db.item.create({ data: { id: 'a', n: 5, label: 'keep' } });
  });

  it('stores a json value with operator-named keys as given', async () => {
    if (!live) return;
    await live.db.item.update({ where: { id: 'a' }, data: { meta: { min: 1, max: 10 } } });
    expect((await get()).meta).toEqual({ min: 1, max: 10 });
    await live.db.item.update({ where: { id: 'a' }, data: { meta: { unset: true, a: 1 } } });
    expect((await get()).meta).toEqual({ unset: true, a: 1 });
  });

  it('set / increment undefined leave the field alone', async () => {
    if (!live) return;
    await live.db.item.update({ where: { id: 'a' }, data: { label: { set: undefined }, n: { increment: undefined } } });
    const r = await get();
    expect([r.label, r.n]).toEqual(['keep', 5]);
  });

  it('a bigint increment past 2^53 is exact', async () => {
    if (!live || name === 'sqlite') return; // better-sqlite3 returns numbers unless safeIntegers is on
    await live.db.item.update({ where: { id: 'a' }, data: { big: 0n } });
    await live.db.item.update({ where: { id: 'a' }, data: { big: { increment: 9007199254740993n } } });
    expect(String((await get()).big)).toBe('9007199254740993');
  });
});
