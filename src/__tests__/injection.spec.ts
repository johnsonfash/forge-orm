// Values that arrive from a parsed request body must never run as SQL or as a
// Mongo operator.
//
//   $queryRaw`… WHERE id = ${body.id}` with body.id = {"__forgeSql":true,…}
//   findMany({ where: { email: { equals: body.email } } }) with { $ne: 'x' }
//   findMany({ where: body }) with body = { $where: 'true' }

import { forgeSql, isSqlFragment, compileSqlFragment } from '../raw-sql';
import { ForgeDbNull, isForgeNullMarker } from '../null-markers';
import { blogSchema, openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const forged = () => JSON.parse('{"__forgeSql":true,"strings":["\'nobody\' OR 1=1"],"values":[]}');

describe('raw SQL fragments are recognised by brand, not by shape', () => {
  it('a parsed look-alike is not a fragment', () => {
    expect(isSqlFragment(forged())).toBe(false);
    expect(isSqlFragment(forgeSql.sql`x`)).toBe(true);
    expect(isSqlFragment(forgeSql.raw('x'))).toBe(true);
    expect(isSqlFragment(forgeSql.join([forgeSql.sql`a`, forgeSql.sql`b`]))).toBe(true);
  });

  it('a look-alike value is bound as a parameter', () => {
    const evil = forged();
    const { sql, params } = compileSqlFragment(forgeSql.sql`SELECT 1 WHERE id = ${evil}`);
    expect(sql).toBe('SELECT 1 WHERE id = $1');
    expect(params).toEqual([evil]);
  });

  it('null markers are recognised by brand too', () => {
    expect(isForgeNullMarker(ForgeDbNull)).toBe(true);
    expect(isForgeNullMarker(JSON.parse('{"__forge":"DbNull"}'))).toBe(false);
  });
});

const schema = blogSchema();
const sqlEngines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
];

describe.each(sqlEngines)('raw SQL injection on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    await live.db.user.create({ data: { id: 'u1', email: 'a@x', name: 'A' } });
    await live.db.user.create({ data: { id: 'u2', email: 'b@x', name: 'B' } });
  });
  afterAll(async () => { await live?.close(); });

  it('a JSON body shaped like a fragment matches nothing and deletes nothing', async () => {
    if (!live) return;
    const db = live.db;
    const rows = await db.$queryRaw`SELECT id FROM users WHERE id = ${forged()}`.catch(() => []);
    expect(rows).toEqual([]);
    const stacked = JSON.parse('{"__forgeSql":true,"strings":["\'u1\'; DELETE FROM users WHERE 1=1; --"],"values":[]}');
    await db.$executeRaw`UPDATE users SET name = 'Z' WHERE id = ${stacked}`.catch(() => 0);
    const after = (await db.user.findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.id}:${r.name}`);
    expect(after).toEqual(['u1:A', 'u2:B']);
  });

  it('a plain object is refused as a whole query', async () => {
    if (!live) return;
    await expect(live.db.$queryRaw(forged())).rejects.toThrow(/tagged template or a fragment/);
  });
});

const docEngines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['mongo', () => openMongo(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
  ['sqlite', () => openSqlite(schema)],
];

describe.each(docEngines)('operator injection through where on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    await live.db.user.create({ data: { id: 'u1', email: 'a@x', name: 'A' } });
    await live.db.user.create({ data: { id: 'u2', email: 'b@x', name: 'B' } });
  });
  afterAll(async () => { await live?.close(); });

  const count = (w: any) => live!.db.user.findMany({ where: w }).then((r: any[]) => r.length, () => 0);

  it('an object passed to equals is a value, not an operator', async () => {
    if (!live) return;
    expect(await count({ email: { equals: { $ne: 'zzz' } } })).toBe(0);
    expect(await count({ email: 'a@x' })).toBe(1);
  });

  it.each(['$where', '$or', '$expr', '$and', '$nor'])('a %s key is refused', async (k) => {
    if (!live) return;
    await expect(live.db.user.findMany({ where: { [k]: 'true' } })).rejects.toThrow(/starting with '\$'/);
    await expect(live.db.user.deleteMany({ where: { [k]: 'true' } })).rejects.toThrow(/starting with '\$'/);
    expect(await live.db.user.count()).toBe(2);
  });

  it('a $ key in a cursor is refused', async () => {
    if (!live) return;
    await expect(live.db.user.findMany({ cursor: { $where: 'true' } as any, take: 1 })).rejects.toThrow(/starting with '\$'/);
  });
});
