// A unique-key clash on IndexedDB (ConstraintError) is P2002 on every write
// path, as on the other databases.

import { f, model, rel } from '../schema/core';
import { openIndexedDb, type LiveDb } from './_live-dbs';

const User = model('iue_users', {
  id: f.id({ type: 'string' }),
  email: f.string().unique(),
  name: f.string().optional(),
}).relate(() => ({ posts: rel.many('post', { on: 'author_id', refs: 'id' }) }));
const Post = model('iue_posts', {
  id: f.id({ type: 'string' }),
  author_id: f.string(),
  slug: f.string().unique(),
}).relate(() => ({ author: rel.one('user', { on: 'author_id', refs: 'id' }) }));
const schema = { user: User, post: Post };

describe('IndexedDB unique clash is P2002', () => {
  let live: LiveDb;
  beforeAll(async () => {
    live = await openIndexedDb(schema);
    await live.db.user.create({ data: { id: 'u1', email: 'a@x' } });
    await live.db.user.create({ data: { id: 'u2', email: 'b@x' } });
    await live.db.post.create({ data: { id: 'p1', author_id: 'u1', slug: 's1' } });
  });
  afterAll(async () => { await live.close(); });

  const p2002 = expect.objectContaining({ code: 'P2002' });

  it('create on a unique column', async () => {
    await expect(live.db.user.create({ data: { id: 'u3', email: 'a@x' } })).rejects.toEqual(p2002);
  });
  it('create on the primary key', async () => {
    await expect(live.db.user.create({ data: { id: 'u1', email: 'z@x' } })).rejects.toEqual(p2002);
  });
  it('createMany', async () => {
    await expect(live.db.user.createMany({ data: [{ id: 'u4', email: 'c@x' }, { id: 'u5', email: 'c@x' }] })).rejects.toEqual(p2002);
  });
  it('createMany with skipDuplicates skips a clash and keeps the stored row', async () => {
    const r = await live.db.user.createMany({ data: [{ id: 'u1', email: 'other@x', name: 'new' }, { id: 'u6', email: 'a@x' }, { id: 'u7s', email: 'ok@x' }], skipDuplicates: true });
    expect(r.count).toBe(1);
    const u1 = await live.db.user.findUnique({ where: { id: 'u1' } });
    expect(u1.email).toBe('a@x');
    expect(u1.name ?? null).toBeNull();
  });
  it('update', async () => {
    await expect(live.db.user.update({ where: { id: 'u2' }, data: { email: 'a@x' } })).rejects.toEqual(p2002);
  });
  it('updateMany', async () => {
    await expect(live.db.user.updateMany({ where: { id: 'u2' }, data: { email: 'a@x' } })).rejects.toEqual(p2002);
  });
  it('upsert, create branch', async () => {
    await expect(live.db.user.upsert({ where: { id: 'u9' }, create: { id: 'u9', email: 'a@x' }, update: {} })).rejects.toEqual(p2002);
  });
  it('upsert, update branch', async () => {
    await expect(live.db.user.upsert({ where: { id: 'u2' }, create: { id: 'u2', email: 'q@x' }, update: { email: 'a@x' } })).rejects.toEqual(p2002);
  });
  it('nested create', async () => {
    await expect(live.db.user.create({ data: { id: 'u7', email: 'n@x', posts: { create: [{ id: 'p7', slug: 's1' }] } } })).rejects.toEqual(p2002);
  });
  it('nested update create', async () => {
    await expect(live.db.user.update({ where: { id: 'u2' }, data: { posts: { create: [{ id: 'p8', slug: 's1' }] } } })).rejects.toEqual(p2002);
  });
  it('updateEach', async () => {
    await expect(live.db.user.updateEach([{ where: { id: 'u2' }, data: { email: 'a@x' } }])).rejects.toEqual(p2002);
  });
  it('inside $transaction', async () => {
    await expect(live.db.$transaction(async (tx: any) => tx.user.create({ data: { id: 'u8', email: 'a@x' } }))).rejects.toEqual(p2002);
  });
  it('the error carries the target', async () => {
    const e: any = await live.db.user.create({ data: { id: 'u10', email: 'a@x' } }).catch((x: unknown) => x);
    expect(e.code).toBe('P2002');
    expect(e.meta).toBeDefined();
  });
});
