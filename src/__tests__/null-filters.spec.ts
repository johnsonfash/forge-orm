// Null and empty filters give Prisma's answer on every database:
//   { rel: null } / { rel: { is: null } }  -> no related row (it was inverted)
//   { rel: { isNot: null } }               -> has one (inverted)
//   { list: { every: {} } }                -> every parent (it dropped childless ones)
//   OR: []                                 -> false (it was dropped)
//   not / notIn on a nullable column       -> skips nulls (MongoDB / IndexedDB matched them)

import { blogSchema, openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const schema = blogSchema();
const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['mongo', () => openMongo(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
];

describe.each(engines)('null and empty filters on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let db: any;
  const ids = async (m: string, where: any) => (await db[m].findMany({ where, orderBy: { id: 'asc' } })).map((r: any) => r.id).join(',');
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    db = live.db;
    await db.user.create({ data: { id: 'u1', email: 'a@x', name: 'A' } });
    await db.user.create({ data: { id: 'u2', email: 'b@x', name: 'B' } });
    await db.post.create({ data: { id: 'p1', author_id: 'u1', title: 'x' } });
    await db.comment.create({ data: { id: 'c1', post_id: 'p1', body: 'n' } });                 // no author
    await db.comment.create({ data: { id: 'c2', post_id: 'p1', author_id: 'u1', body: 'm' } });
    await db.comment.create({ data: { id: 'c3', post_id: 'p1', author_id: 'u2', body: 'k' } });
  });
  afterAll(async () => { await live?.close(); });

  it('to-one null filters', async () => {
    if (!live) return;
    expect(await ids('comment', { author: null })).toBe('c1');
    expect(await ids('comment', { author: { is: null } })).toBe('c1');
    expect(await ids('comment', { author: { isNot: null } })).toBe('c2,c3');
    // undefined is no filter (it used to mean "has an author"), and a where
    // with nothing left is refused as usual.
    expect(await ids('comment', { body: 'm', author: { is: undefined } })).toBe('c2');
    await expect(ids('comment', { author: { is: undefined } })).rejects.toThrow(/every value is undefined/);
  });

  it('every {} holds for every parent', async () => {
    if (!live) return;
    expect(await ids('user', { posts: { every: {} } })).toBe('u1,u2');
    expect(await ids('user', { posts: { some: {} } })).toBe('u1');
    expect(await ids('user', { posts: { none: {} } })).toBe('u2');
  });

  it('OR: [] is false', async () => {
    if (!live) return;
    expect(await ids('comment', { OR: [] })).toBe('');
    expect(await ids('comment', { post_id: 'p1', OR: [] })).toBe('');
    expect(await ids('comment', { NOT: { OR: [] } })).toBe('c1,c2,c3');
    expect((await db.comment.deleteMany({ where: { post_id: 'p1', OR: [] } })).count).toBe(0);
    expect(await db.comment.count()).toBe(3);
  });

  it('not / notIn skip null columns', async () => {
    if (!live) return;
    expect(await ids('comment', { author_id: { not: 'u1' } })).toBe('c3');
    expect(await ids('comment', { author_id: { notIn: ['u1'] } })).toBe('c3');
    expect(await ids('comment', { author_id: { not: null } })).toBe('c2,c3');
  });

  it('a list relation takes no null', async () => {
    if (!live) return;
    await expect(db.user.findMany({ where: { posts: null } })).rejects.toThrow(/list relation/);
  });
});
