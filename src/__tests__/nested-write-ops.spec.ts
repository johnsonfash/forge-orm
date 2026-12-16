// Nested writes either do what they say or throw. Several were dropped
// without a word (set, owning-side delete / upsert, connect by a non-id key,
// connectOrCreate without a where), an owning connect to a missing row wrote
// a dangling link on databases without foreign keys, and a single-row
// nested delete / update with `{ id: undefined }` hit an arbitrary child.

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

describe.each(engines)('nested write ops on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let db: any;
  beforeAll(async () => { live = await open(); db = live?.db; });
  afterAll(async () => { await live?.close(); });
  beforeEach(async () => {
    if (!live) return;
    await db.comment.deleteMany({});
    await db.post.deleteMany({});
    await db.user.deleteMany({});
    await db.user.create({ data: { id: 'u1', email: 'a@x', name: 'A' } });
    await db.user.create({ data: { id: 'u2', email: 'b@x', name: 'B' } });
    for (const [id, a] of [['p1', 'u1'], ['p2', 'u1'], ['p3', 'u2']]) await db.post.create({ data: { id, author_id: a, title: 't' + id } });
    await db.comment.create({ data: { id: 'c1', post_id: 'p1', author_id: 'u1', body: 'x' } });
    await db.comment.create({ data: { id: 'c2', post_id: 'p1', author_id: 'u1', body: 'y' } });
    await db.comment.create({ data: { id: 'c3', post_id: 'p3', author_id: 'u2', body: 'z' } });
  });
  const owners = async (m: string) => (await db[m].findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.id}:${r.author_id}`).join(' ');

  it('owning connect by another unique key', async () => {
    if (!live) return;
    await db.comment.update({ where: { id: 'c1' }, data: { author: { connect: { email: 'b@x' } } } });
    expect((await db.comment.findUnique({ where: { id: 'c1' } })).author_id).toBe('u2');
  });

  it('owning connect to a missing row throws and writes nothing', async () => {
    if (!live) return;
    await expect(db.comment.update({ where: { id: 'c1' }, data: { author: { connect: { id: 'ghost' } } } })).rejects.toThrow(/No users found/);
    await expect(db.comment.create({ data: { id: 'c9', post_id: 'p1', body: 'q', author: { connect: { id: 'ghost' } } } })).rejects.toThrow(/No users found/);
    expect((await db.comment.findUnique({ where: { id: 'c1' } })).author_id).toBe('u1');
    expect(await db.comment.findUnique({ where: { id: 'c9' } })).toBeNull();
  });

  it('inverse connect by a non-id unique key', async () => {
    if (!live) return;
    await db.user.update({ where: { id: 'u2' }, data: { posts: { connect: [{ title: 'tp1' }] } } });
    expect(await owners('post')).toBe('p1:u2 p2:u1 p3:u2');
  });

  it('set replaces the connected children', async () => {
    if (!live) return;
    await db.user.update({ where: { id: 'u1' }, data: { comments: { set: [{ id: 'c3' }] } } });
    expect(await owners('comment')).toBe('c1:null c2:null c3:u1');
    await db.user.update({ where: { id: 'u1' }, data: { comments: { set: [] } } });
    expect(await owners('comment')).toBe('c1:null c2:null c3:null');
  });

  it('set on a required link throws', async () => {
    if (!live) return;
    await expect(db.user.update({ where: { id: 'u1' }, data: { posts: { set: [{ id: 'p3' }] } } })).rejects.toThrow(/'author_id' is required/);
    expect(await owners('post')).toBe('p1:u1 p2:u1 p3:u2');
  });

  it('owning delete removes the target and clears the link', async () => {
    if (!live) return;
    await db.user.create({ data: { id: 'u3', email: 'c@x', name: 'C' } });
    await db.comment.update({ where: { id: 'c3' }, data: { author_id: 'u3' } });
    await db.comment.update({ where: { id: 'c3' }, data: { author: { delete: true } } });
    expect((await db.comment.findUnique({ where: { id: 'c3' } })).author_id).toBeNull();
    expect(await db.user.findUnique({ where: { id: 'u3' } })).toBeNull();
  });

  it('owning upsert updates the target or creates and links one', async () => {
    if (!live) return;
    await db.comment.update({ where: { id: 'c1' }, data: { author: { upsert: { create: { id: 'u9', email: 'n@x', name: 'N' }, update: { name: 'UPD' } } } } });
    expect((await db.user.findUnique({ where: { id: 'u1' } })).name).toBe('UPD');
    await db.comment.update({ where: { id: 'c1' }, data: { author: { disconnect: true } } });
    await db.comment.update({ where: { id: 'c1' }, data: { author: { upsert: { create: { id: 'u9', email: 'n@x', name: 'N' }, update: { name: 'NO' } } } } });
    expect((await db.comment.findUnique({ where: { id: 'c1' } })).author_id).toBe('u9');
  });

  it('a single-row nested write with an undefined key throws', async () => {
    if (!live) return;
    await expect(db.user.update({ where: { id: 'u1' }, data: { posts: { delete: { id: undefined } } } })).rejects.toThrow(/names the row/);
    await expect(db.user.update({ where: { id: 'u1' }, data: { posts: { update: { where: { id: undefined }, data: { title: 'X' } } } } })).rejects.toThrow(/names the row/);
    expect(await owners('post')).toBe('p1:u1 p2:u1 p3:u2');
    expect((await db.post.findMany({ orderBy: { id: 'asc' } })).map((p: any) => p.title).join(',')).toBe('tp1,tp2,tp3');
  });

  it('connectOrCreate without a where, and an unknown op, throw', async () => {
    if (!live) return;
    await expect(db.user.update({ where: { id: 'u2' }, data: { posts: { connectOrCreate: [{ create: { id: 'p9', title: 'n' } }] } } })).rejects.toThrow(/needs a where/);
    await expect(db.user.update({ where: { id: 'u2' }, data: { posts: { conect: [{ id: 'p1' }] } } })).rejects.toThrow(/'conect' is not a nested write/);
    await expect(db.user.create({ data: { id: 'u7', email: 'g@x', name: 'G', posts: { deleteMany: {} } } })).rejects.toThrow(/'deleteMany' is not a nested write/);
    await expect(db.comment.update({ where: { id: 'c1' }, data: { author: { connect: { id: 'u2' }, disconnect: true } } })).rejects.toThrow(/one nested write/);
    expect(await db.post.findUnique({ where: { id: 'p9' } })).toBeNull();
  });
});
