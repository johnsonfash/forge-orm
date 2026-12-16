// take / skip mean the same on every database: take 0 is no rows (MongoDB
// and IndexedDB returned every row), skip without take works (a syntax error
// on SQLite and MySQL), and a value that is not a whole number >= 0 throws
// (negative / NaN / fractional each did something different per database).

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

describe.each(engines)('take / skip on %s', (_name, open) => {
  let live: LiveDb | null = null;
  const ids = (r: any[]) => r.map((x) => x.id).join(',');
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    await live.db.user.create({ data: { id: 'u1', email: 'a@x', name: 'A' } });
    await live.db.user.create({ data: { id: 'u2', email: 'b@x', name: 'B' } });
    // views: p1 1, p2 2, p3 3, p4 4, p5 5. Titles repeat for distinct.
    const titles = ['x', 'x', 'y', 'x', 'y'];
    for (let i = 1; i <= 5; i++) {
      await live.db.post.create({ data: { id: 'p' + i, author_id: i <= 2 ? 'u1' : 'u2', title: titles[i - 1], views: i } });
    }
  });
  afterAll(async () => { await live?.close(); });

  it('take 0 is no rows', async () => {
    if (!live) return;
    expect(await live.db.post.findMany({ take: 0, orderBy: { id: 'asc' } })).toEqual([]);
    expect(await live.db.post.findFirst({ take: 0, orderBy: { id: 'asc' } })).toBeNull();
    const u = await live.db.user.findUnique({ where: { id: 'u2' }, include: { posts: { take: 0 } } });
    expect(u.posts).toEqual([]);
  });

  it('skip without take', async () => {
    if (!live) return;
    expect(ids(await live.db.post.findMany({ skip: 2, orderBy: { id: 'asc' } }))).toBe('p3,p4,p5');
  });

  it.each([[-2], [1.5], [NaN], ['2']])('take %p throws', async (v) => {
    if (!live) return;
    await expect(live.db.post.findMany({ take: v as any, orderBy: { id: 'asc' } })).rejects.toThrow(/take must be a whole number/);
  });

  it('a negative skip throws', async () => {
    if (!live) return;
    await expect(live.db.post.findMany({ skip: -1 })).rejects.toThrow(/skip must be a whole number/);
  });

  it('cursor with an orderBy on another field pages by that order', async () => {
    if (!live) return;
    const rows = await live.db.post.findMany({ cursor: { id: 'p3' }, orderBy: { views: 'desc' }, take: 2 });
    expect(ids(rows)).toBe('p2,p1');
    const up = await live.db.post.findMany({ cursor: { id: 'p2' }, orderBy: { views: 'asc' }, take: 2 });
    expect(ids(up)).toBe('p3,p4');
  });

  it('a cursor on the orderBy key pages by value, even when no row has it', async () => {
    if (!live) return;
    expect(ids(await live.db.post.findMany({ cursor: { id: 'p25' }, orderBy: { id: 'asc' }, take: 2 }))).toBe('p3,p4');
  });

  it('a cursor on another key whose row is gone is an empty page', async () => {
    if (!live) return;
    expect(await live.db.post.findMany({ cursor: { id: 'nope' }, orderBy: { views: 'asc' }, take: 2 })).toEqual([]);
  });

  it('distinct picks one row per key before take / skip', async () => {
    if (!live) return;
    // by id: p1 x, p2 x, p3 y, p4 x, p5 y -> distinct title: p1, p3
    expect(ids(await live.db.post.findMany({ distinct: ['title'], orderBy: { id: 'asc' }, take: 1, skip: 1 }))).toBe('p3');
    // by views desc: p5 y, p4 x -> first per title
    expect(ids(await live.db.post.findMany({ distinct: ['title'], orderBy: { views: 'desc' } }))).toBe('p5,p4');
  });

  it('a nested distinct is per parent', async () => {
    if (!live) return;
    const users = await live.db.user.findMany({ orderBy: { id: 'asc' }, include: { posts: { distinct: ['title'], orderBy: { id: 'asc' } } } });
    expect(users.map((u: any) => `${u.id}:${ids(u.posts)}`).join(' ')).toBe('u1:p1 u2:p3,p4');
  });

  it('a nested cursor applies', async () => {
    if (!live) return;
    const users = await live.db.user.findMany({ orderBy: { id: 'asc' }, include: { posts: { cursor: { id: 'p3' }, orderBy: { id: 'asc' } } } });
    expect(users.map((u: any) => `${u.id}:${ids(u.posts)}`).join(' ')).toBe('u1: u2:p4,p5');
  });

  it('unknown fields and arguments throw', async () => {
    if (!live) return;
    await expect(live.db.post.findMany({ distinct: ['nope'] as any })).rejects.toThrow(/distinct: 'nope'/);
    await expect(live.db.post.count({ distinct: ['nope'] as any })).rejects.toThrow(/distinct: 'nope'/);
    await expect(live.db.post.findMany({ orderBy: { nope: 'asc' } as any })).rejects.toThrow(/orderBy: 'nope'/);
    await expect(live.db.post.findMany({ wehre: { id: 'p1' } } as any)).rejects.toThrow(/unknown argument 'wehre'/);
    await expect(live.db.post.updateMany({ wehre: { id: 'p1' }, data: { title: 'z' } } as any)).rejects.toThrow(/unknown argument 'wehre'/);
    await expect(live.db.post.deleteMany({ where: { title: 'x' }, limit: 1 } as any)).rejects.toThrow(/unknown argument 'limit'/);
    await expect(live.db.user.findMany({ include: { posts: { wherre: {} } } } as any)).rejects.toThrow(/include.posts: unknown argument 'wherre'/);
    expect(await live.db.post.count()).toBe(5);
    expect(await live.db.post.count({ where: { title: 'z' } })).toBe(0);
  });

  it('count honours take / skip / cursor', async () => {
    if (!live) return;
    expect(await live.db.post.count({ take: 2 })).toBe(2);
    expect(await live.db.post.count({ skip: 4 })).toBe(1);
    expect(await live.db.post.count({ cursor: { id: 'p3' }, orderBy: { id: 'asc' } })).toBe(2);
  });
});
