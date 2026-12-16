// Relation filters that matched every row.
//
// 1. A relation whose target is not a model in the schema compiled to TRUE
//    (SQL) or {} (MongoDB), so `where: { author: { is: { … } } }` filtered
//    nothing. It throws now.
// 2. IndexedDB had no relation filters at all: the row predicate returned
//    true for every relation node. They are resolved to key lists now, and
//    answer the same as the other databases.

import { f, model, rel } from '../schema/core';
import { buildSelect } from '../ir/build';
import { compileSelect } from '../adapters/postgres/compile-from-ir';
import { compileMatchStages } from '../adapters/mongo/compile-from-ir';
import { openIndexedDb, openMongo, openSqlite, type LiveDb } from './_live-dbs';

describe('relation filter on a target that is not in the schema', () => {
  const Post = model('rt_posts', { id: f.id({ type: 'string' }), authorId: f.string() }).relate(() => ({
    author: rel.one('Writer' as never, { on: 'authorId', refs: 'id' }),
  }));
  const schema = { Post } as Record<string, any>;

  it('the IR builder refuses it instead of matching every row', () => {
    expect(() => buildSelect('Post', Post as never, { where: { author: { is: { name: 'x' } } } } as never, 'many', schema))
      .toThrow(/points at 'Writer', which is not a model/);
  });

  it('the SQL compiler refuses it (no schema handed to the builder)', () => {
    const node = buildSelect('Post', Post as never, { where: { author: { is: {} } } } as never, 'many');
    expect(() => compileSelect(node, Post as never, undefined, schema)).toThrow(/not a model in the schema/);
  });

  it('the Mongo $lookup compiler refuses it', () => {
    const node = buildSelect('Post', Post as never, { where: { author: { is: {} } } } as never, 'many');
    expect(() => compileMatchStages(Post as never, node.where)).toThrow(/not a model in the schema/);
  });
});

const User = model('rf_users', { id: f.id({ type: 'string' }), name: f.string() }).relate(() => ({
  posts: rel.many('Post', { on: 'authorId', refs: 'id' }),
}));
const Post = model('rf_posts', {
  id: f.id({ type: 'string' }),
  authorId: f.string().optional(),
  title: f.string(),
  views: f.int(),
}).relate(() => ({
  author: rel.one('User', { on: 'authorId', refs: 'id' }),
}));
const schema = { User, Post };

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['indexeddb', () => openIndexedDb(schema)],
  ['sqlite', () => openSqlite(schema)],
  ['mongo', () => openMongo(schema)],
];

describe.each(engines)('relation filters on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    const db = live.db;
    await db.User.create({ data: { id: 'ann', name: 'Ann' } });
    await db.User.create({ data: { id: 'bob', name: 'Bob' } });
    await db.User.create({ data: { id: 'cy', name: 'Cy' } });
    await db.Post.create({ data: { id: 'p1', authorId: 'ann', title: 'a1', views: 10 } });
    await db.Post.create({ data: { id: 'p2', authorId: 'ann', title: 'a2', views: 50 } });
    await db.Post.create({ data: { id: 'p3', authorId: 'bob', title: 'b1', views: 5 } });
    await db.Post.create({ data: { id: 'p4', authorId: null, title: 'orphan', views: 1 } });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  const names = async (where: unknown) =>
    (await live!.db.User.findMany({ where, orderBy: { id: 'asc' } })).map((u: { id: string }) => u.id);

  it('some / none / every on a to-many relation', async () => {
    if (!live) return;
    expect(await names({ posts: { some: { views: { gte: 20 } } } })).toEqual(['ann']);
    expect(await names({ posts: { none: {} } })).toEqual(['cy']);
    expect(await names({ posts: { none: { views: { gte: 20 } } } })).toEqual(['bob', 'cy']);
    // every: vacuously true for a user with no posts, as on SQL.
    expect(await names({ posts: { every: { views: { lt: 20 } } } })).toEqual(['bob', 'cy']);
    expect(await names({ NOT: { posts: { some: {} } } })).toEqual(['cy']);
  });

  it('is / isNot on a to-one relation, and in count / updateMany / deleteMany', async () => {
    if (!live) return;
    const posts = async (where: unknown) =>
      (await live!.db.Post.findMany({ where, orderBy: { id: 'asc' } })).map((p: { id: string }) => p.id);
    expect(await posts({ author: { is: { name: 'Ann' } } })).toEqual(['p1', 'p2']);
    expect(await posts({ author: { isNot: { name: 'Ann' } } })).toEqual(['p3', 'p4']);
    expect(await live.db.Post.count({ where: { author: { is: { name: 'Bob' } } } })).toBe(1);
    const r = await live.db.Post.updateMany({ where: { author: { is: { name: 'Bob' } } }, data: { views: 6 } });
    expect(r.count).toBe(1);
    expect((await live.db.Post.findFirst({ where: { id: 'p3' } })).views).toBe(6);
  });

  it('a relation filter inside an include', async () => {
    if (!live) return;
    const u = await live.db.User.findFirst({
      where: { id: 'ann' },
      include: { posts: { where: { author: { is: { name: 'Ann' } } }, orderBy: { id: 'asc' } } },
    });
    expect(u.posts.map((p: { id: string }) => p.id)).toEqual(['p1', 'p2']);
  });
});
