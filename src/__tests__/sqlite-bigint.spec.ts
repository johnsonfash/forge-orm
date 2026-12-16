// SQLite (better-sqlite3): an f.bigint() column reads back as a bigint, exact
// past 2^53, on every read path. Int columns stay numbers.

import { f, model, rel } from '../schema/core';
import { openSqlite, type LiveDb } from './_live-dbs';

const BIG = 9007199254740993n; // 2^53 + 1: a Number rounds it
const Acct = model('sb_accts', {
  id: f.id({ type: 'string' }),
  bal: f.bigint().optional(),
  n: f.int().optional(),
  ok: f.bool().optional(),
}).relate(() => ({ moves: rel.many('move', { on: 'acct_id', refs: 'id' }) }));
const Move = model('sb_moves', {
  id: f.id({ type: 'string' }),
  acct_id: f.string(),
  amt: f.bigint(),
}).relate(() => ({ acct: rel.one('acct', { on: 'acct_id', refs: 'id' }) }));
const schema = { acct: Acct, move: Move };

describe('sqlite bigint columns', () => {
  let live: LiveDb;
  beforeAll(async () => {
    live = await openSqlite(schema);
    await live.db.acct.create({ data: { id: 'a', bal: BIG, n: 3, ok: true } });
    await live.db.acct.create({ data: { id: 'b', bal: 5n, n: 4, ok: false } });
    await live.db.move.create({ data: { id: 'm1', acct_id: 'a', amt: BIG } });
  });
  afterAll(async () => { await live.close(); });

  it('findMany / findUnique read bigints exactly, ints and bools unchanged', async () => {
    const rows = await live.db.acct.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r: any) => r.bal)).toEqual([BIG, 5n]);
    expect(rows.map((r: any) => r.n)).toEqual([3, 4]);
    expect(rows.map((r: any) => r.ok)).toEqual([true, false]);
    expect((await live.db.acct.findUnique({ where: { id: 'a' } })).bal).toBe(BIG);
  });

  it('filters on a value past 2^53 match exactly', async () => {
    const rows = await live.db.acct.findMany({ where: { bal: BIG + 1n } });
    expect(rows).toEqual([]);
    expect((await live.db.acct.findMany({ where: { bal: BIG } })).map((r: any) => r.id)).toEqual(['a']);
  });

  it('create / update return bigints', async () => {
    const c = await live.db.acct.create({ data: { id: 'c', bal: BIG } });
    expect(c.bal).toBe(BIG);
    const u = await live.db.acct.update({ where: { id: 'c' }, data: { bal: { increment: 2n } } });
    expect(u.bal).toBe(BIG + 2n);
    await live.db.acct.delete({ where: { id: 'c' } });
  });

  it('select and include', async () => {
    const r = await live.db.acct.findUnique({ where: { id: 'a' }, select: { bal: true, moves: true } });
    expect(r.bal).toBe(BIG);
    expect(r.moves[0].amt).toBe(BIG);
    const m = await live.db.move.findUnique({ where: { id: 'm1' }, include: { acct: true } });
    expect(m.amt).toBe(BIG);
    expect(m.acct.bal).toBe(BIG);
  });

  it('count is a number', async () => {
    expect(await live.db.acct.count()).toBe(2);
  });
});
