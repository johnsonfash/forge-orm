// A text link to a uuid key — `recipeId: f.string()` pointing at
// `id: f.id({ type: 'uuid' })`. Postgres and DuckDB refuse `text = uuid`, so
// since 2.29.0 (includes compiled to one correlated statement) every include
// on such a link threw "operator does not exist: text = uuid", as did
// `_count` and relation filters. The examples CI job (10-recipe-bom) had been
// red on it ever since. Every engine must answer the same.

import { f, model, rel } from '../schema/core';
import { openDuckdb, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Recipe = model('ul_recipes', { id: f.id({ type: 'uuid' }), name: f.string() }).relate(() => ({
  lines: rel.many('Line', { on: 'recipeId', refs: 'id' }),
}));
const Line = model('ul_lines', { id: f.id({ type: 'string' }), recipeId: f.string(), qty: f.int() }).relate(() => ({
  recipe: rel.one('Recipe', { on: 'recipeId', refs: 'id' }),
}));
const schema = { Recipe, Line };

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['postgres', () => openPostgres(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['mysql', () => openMysql(schema)],
  ['sqlite', () => openSqlite(schema)],
];

describe.each(engines)('text link to a uuid key on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let rid = '';
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    const r = await live.db.Recipe.create({ data: { name: 'loaf' } });
    rid = r.id;
    await live.db.Recipe.create({ data: { name: 'empty' } });
    await live.db.Line.create({ data: { id: 'l1', recipeId: rid, qty: 2 } });
    await live.db.Line.create({ data: { id: 'l2', recipeId: rid, qty: 3 } });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('include, both directions', async () => {
    if (!live) return;
    const r = await live.db.Recipe.findUnique({ where: { id: rid }, include: { lines: { orderBy: { id: 'asc' } } } });
    expect(r.lines.map((l: any) => l.id)).toEqual(['l1', 'l2']);
    const l = await live.db.Line.findUnique({ where: { id: 'l1' }, include: { recipe: true } });
    expect(l.recipe.name).toBe('loaf');
  });

  it('_count', async () => {
    if (!live) return;
    const r = await live.db.Recipe.findUnique({ where: { id: rid }, include: { _count: { select: { lines: true } } } });
    expect(r._count.lines).toBe(2);
  });

  it('relation filters', async () => {
    if (!live) return;
    const some = await live.db.Recipe.findMany({ where: { lines: { some: { qty: { gt: 2 } } } } });
    expect(some.map((x: any) => x.name)).toEqual(['loaf']);
    const none = await live.db.Recipe.findMany({ where: { lines: { none: {} } } });
    expect(none.map((x: any) => x.name)).toEqual(['empty']);
    const viaChild = await live.db.Line.findMany({ where: { recipe: { is: { name: 'loaf' } } }, orderBy: { id: 'asc' } });
    expect(viaChild.map((x: any) => x.id)).toEqual(['l1', 'l2']);
  });
});
