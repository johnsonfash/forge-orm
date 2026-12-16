// createMany with rows of different shapes: a column one row leaves out while
// another row names it gets that row's default, exactly as a single create
// would. It used to be written as NULL, so a NOT NULL column with a default
// (`f.json().default([])`) failed the whole batch.

import { f, model } from '../schema/core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';
import { compileInsert } from '../adapters/postgres/compile-from-ir';
import { compileInsert as compileSqliteInsert } from '../adapters/sqlite/compile-from-ir';
import { compileInsert as compileMssqlInsert } from '../adapters/mssql/compile-from-ir';
import { buildInsert } from '../ir/build';

const Msg = model('cmd_messages', {
  id: f.id({ type: 'string' }),
  body: f.string(),
  attachments: f.json<string[]>().default([]),
  status: f.string().default('sent'),
  stars: f.int().default(0),
  note: f.string().optional(),
});
const schema = { msg: Msg };

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['mongo', () => openMongo(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
];

describe.each(engines)('createMany defaults on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => { live = await open(); });
  afterAll(async () => { await live?.close(); });

  it('a field one row leaves out gets its default, not NULL', async () => {
    if (!live) return;
    const db = live.db;
    await db.msg.deleteMany({});
    const r = await db.msg.createMany({
      data: [
        { id: 'm1', body: 'plain' },
        { id: 'm2', body: 'files', attachments: ['a.png'], status: 'draft', stars: 3, note: 'n' },
        { id: 'm3', body: 'explicit null note', note: null },
      ],
    });
    expect(r.count).toBe(3);
    const rows = await db.msg.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((x: any) => [x.id, x.attachments, x.status, x.stars, x.note ?? null])).toEqual([
      ['m1', [], 'sent', 0, null],
      ['m2', ['a.png'], 'draft', 3, 'n'],
      ['m3', [], 'sent', 0, null],
    ]);
  });
});

describe('createMany omitted-column SQL', () => {
  const rows = [{ id: 'a', body: 'x' }, { id: 'b', body: 'y', attachments: '["f"]' }];
  const node = () => buildInsert('msg', Msg as any, { rows });

  it('Postgres / MySQL / DuckDB / SQL Server write DEFAULT', () => {
    expect(compileInsert(node(), Msg as any).sql).toMatch(/\(\$1, \$2, DEFAULT\), \(\$3, \$4, \$5\)/);
    expect(compileMssqlInsert(node(), Msg as any).sql).toMatch(/DEFAULT\)/);
  });

  it('SQLite (no DEFAULT inside VALUES) writes the declared default', () => {
    expect(compileSqliteInsert(node(), Msg as any).sql).toMatch(/\(\?, \?, '\[\]'\), \(\?, \?, \?\)/);
  });
});
