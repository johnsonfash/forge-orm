// Options that were accepted and then ignored, so the query ran without them:
//
//   orderBy on a relation's column          rows came back unsorted
//   orderBy on an aggregate in findMany     dropped from the SQL
//   a where inside _count                   the count was unfiltered
//   an unknown having operator / bucket     the condition vanished, every group came back
//   an unknown include / select key         nothing loaded, no error
//
// Plus, found on the way: IndexedDB ignored `having` altogether and sorted
// groups by aggregate never; MongoDB's `_count: { field: true }` summed the
// values instead of counting them, and a having on an aggregate that was not
// also selected kept no group.

import { f, model, rel } from '../schema/core';
import { buildGroupBy, buildSelect } from '../ir/build';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const User = model('so_users', { id: f.id({ type: 'string' }), name: f.string(), team: f.string() }).relate(() => ({
  posts: rel.many('Post', { on: 'authorId', refs: 'id' }),
}));
const Post = model('so_posts', {
  id: f.id({ type: 'string' }),
  authorId: f.string(),
  status: f.string(),
  views: f.int(),
  tag: f.string().optional(),
}).relate(() => ({
  author: rel.one('User', { on: 'authorId', refs: 'id' }),
}));
const schema = { User, Post };

describe('refused instead of ignored', () => {
  const sel = (args: unknown) => buildSelect('Post', Post as never, args as never, 'many', schema as never);
  const grp = (args: unknown) => buildGroupBy('Post', Post as never, args as never, schema as never);

  it('orderBy on a relation column', () => {
    expect(() => sel({ orderBy: { author: { name: 'asc' } } })).toThrow(/orderBy.author[\s\S]*not a sort/);
  });
  it('orderBy on an aggregate outside groupBy', () => {
    expect(() => sel({ orderBy: { _count: { posts: 'desc' } } })).toThrow(/only exists on groupBy/);
  });
  it('orderBy with a direction that is not asc / desc; upper case is accepted', () => {
    expect(() => sel({ orderBy: { views: 'down' } })).toThrow(/not a direction/);
    expect(sel({ orderBy: { views: 'DESC' } }).orderBy).toEqual([{ field: 'views', direction: 'desc' }]);
  });
  it('unknown include key, and a column under include', () => {
    expect(() => buildSelect('User', User as never, { include: { post: true } } as never, 'many', schema as never)).toThrow(/include.post[\s\S]*no such relation[\s\S]*posts/);
    expect(() => buildSelect('User', User as never, { include: { name: true } } as never, 'many', schema as never)).toThrow(/is a column, not a relation/);
  });
  it('unknown select key', () => {
    expect(() => sel({ select: { titel: true } })).toThrow(/select.titel[\s\S]*no such column or relation/);
  });
  it('bad _count shapes', () => {
    expect(() => buildSelect('User', User as never, { include: { _count: { select: { postz: true } } } } as never, 'many', schema as never)).toThrow(/_count.select.postz/);
    expect(() => buildSelect('User', User as never, { include: { _count: { posts: true } } } as never, 'many', schema as never)).toThrow(/_count on 'so_users' takes/);
    expect(() => buildSelect('User', User as never, { include: { _count: { select: { posts: { take: 2 } } } } } as never, 'many', schema as never)).toThrow(/takes true or \{ where/);
  });
  it('unknown having operator, bucket or column', () => {
    expect(() => grp({ by: ['status'], having: { views: { _sum: { gtt: 5 } } } })).toThrow(/unknown operator 'gtt'/);
    expect(() => grp({ by: ['status'], having: { views: { _total: { gt: 5 } } } })).toThrow(/'_total' under 'views' is not an aggregate bucket/);
    expect(() => grp({ by: ['status'], having: { _sum: { viewz: { gt: 5 } } } })).toThrow(/'viewz' is not a column/);
  });
});

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
  ['mongo', () => openMongo(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['duckdb', () => openDuckdb(schema)],
];

describe.each(engines)('honoured on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    const db = live.db;
    await db.User.create({ data: { id: 'ann', name: 'Ann', team: 'red' } });
    await db.User.create({ data: { id: 'bob', name: 'Bob', team: 'blue' } });
    const posts = [
      ['p1', 'ann', 'live', 10, 'x'], ['p2', 'ann', 'draft', 20, null], ['p3', 'ann', 'live', 30, 'y'],
      ['p4', 'bob', 'draft', 5, null],
    ] as const;
    for (const [id, authorId, status, views, tag] of posts) await db.Post.create({ data: { id, authorId, status, views, tag } });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('a where inside _count filters the count', async () => {
    if (!live) return;
    const users = await live.db.User.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, _count: { select: { posts: { where: { status: 'live' } } } } },
    });
    expect(users.map((u: any) => [u.id, u._count.posts])).toEqual([['ann', 2], ['bob', 0]]);
    const all = await live.db.User.findMany({ orderBy: { id: 'asc' }, include: { _count: true } });
    expect(all.map((u: any) => u._count.posts)).toEqual([3, 1]);
  });

  it('having (incl. in, and on an aggregate that is not selected), ordered by an aggregate', async () => {
    if (!live) return;
    const rows = await live.db.Post.groupBy({
      by: ['authorId'],
      _count: { _all: true },
      having: { views: { _sum: { gte: 30 } } },
      orderBy: { _sum: { views: 'desc' } },
    });
    expect(rows.map((r: any) => [r.authorId, Number(r._count._all)])).toEqual([['ann', 3]]);
    const inList = await live.db.Post.groupBy({ by: ['status'], _count: { _all: true }, having: { _count: { _all: { in: [1, 2] } } }, orderBy: { status: 'asc' } });
    expect(inList.map((r: any) => r.status)).toEqual(['draft', 'live']);
    const sorted = await live.db.Post.groupBy({ by: ['authorId'], _max: { views: true }, orderBy: { _max: { views: 'asc' } } });
    expect(sorted.map((r: any) => r.authorId)).toEqual(['bob', 'ann']);
  });

  it('_count of a column counts the rows where it is set', async () => {
    if (!live) return;
    const rows = await live.db.Post.groupBy({ by: ['authorId'], _count: { tag: true }, orderBy: { authorId: 'asc' } });
    expect(rows.map((r: any) => Number(r._count.tag))).toEqual([2, 0]);
  });
});
