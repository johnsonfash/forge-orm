// A json path filter gives the same rows on every database. On SQL the path
// was read as text: `equals: 10` matched "10", ranges matched numeric
// strings, MySQL never matched a boolean, `has` emitted `::text` (an error on
// SQLite / MySQL), and an unknown or missing operator compiled to IS NULL.
// Whole-json equality never matched on MySQL or IndexedDB.

import { f, model } from '../schema/core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const schema = { doc: model('docs', { id: f.id({ type: 'string' }), meta: f.json<any>().optional(), tags: f.stringArray().optional() }) };
const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema as any)],
  ['duckdb', () => openDuckdb(schema as any)],
  ['postgres', () => openPostgres(schema as any)],
  ['mysql', () => openMysql(schema as any)],
  ['mongo', () => openMongo(schema as any)],
  ['indexeddb', () => openIndexedDb(schema as any)],
];

describe.each(engines)('json path filters on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let db: any;
  const q = async (where: any) => (await db.doc.findMany({ where, orderBy: { id: 'asc' } })).map((r: any) => r.id).join(',');
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    db = live.db;
    const rows: Array<[string, any, any]> = [
      ['a', { score: 10, lang: 'EN', nested: { x: 1 }, flag: true, arr: [1, 2] }, ['A', 'b']],
      ['b', { score: 9, lang: 'en', nested: { x: '1' }, flag: false, arr: [12] }, ['a']],
      ['c', { score: '10', lang: null }, []],
      ['d', { score: 2 }, null],
      ['e', { score: 100 }, ['x']],
    ];
    for (const [id, meta, tags] of rows) await db.doc.create({ data: { id, meta, tags } });
  });
  afterAll(async () => { await live?.close(); });

  it('compares by JSON type', async () => {
    if (!live) return;
    expect(await q({ meta: { path: 'score', gt: 9 } })).toBe('a,e');
    expect(await q({ meta: { path: 'score', equals: 10 } })).toBe('a');
    expect(await q({ meta: { path: 'score', equals: '10' } })).toBe('c');
    expect(await q({ meta: { path: 'score', in: [10, 2] } })).toBe('a,d');
    expect(await q({ 'meta.nested.x': 1 })).toBe('a');
    expect(await q({ meta: { path: 'flag', equals: true } })).toBe('a');
    expect(await q({ meta: { path: 'flag', equals: false } })).toBe('b');
  });

  it('null and not', async () => {
    if (!live) return;
    expect(await q({ meta: { path: 'lang', equals: null } })).toBe('c,d,e');
    expect(await q({ meta: { path: 'lang', not: null } })).toBe('a,b');
    expect(await q({ meta: { path: 'lang', not: 'EN' } })).toBe('b');
  });

  it('has is array membership', async () => {
    if (!live) return;
    expect(await q({ meta: { path: 'arr', has: 2 } })).toBe('a');
    expect(await q({ meta: { path: 'arr', has: 12 } })).toBe('b');
    expect(await q({ meta: { path: 'arr', has: 3 } })).toBe('');
  });

  it('whole-value equality', async () => {
    if (!live) return;
    expect(await q({ meta: { equals: { score: 2 } } })).toBe('d');
    expect(await q({ tags: { equals: ['a'] } })).toBe('b');
  });

  it('an unknown or missing path operator throws', async () => {
    if (!live) return;
    await expect(q({ meta: { path: 'lang', startsWith: 'e' } })).rejects.toThrow(/unsupported operator 'startsWith'/);
    await expect(q({ meta: { path: 'lang' } })).rejects.toThrow(/needs an operator/);
  });
});
