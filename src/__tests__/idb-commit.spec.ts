// IndexedDB writes resolve on COMMIT, not on request success (2.30.2).
//
// Browsers raise some write failures when the transaction commits, after
// every request already succeeded - Chrome reports QuotaExceededError as an
// abort at that point. forge used to resolve create/update/delete as soon as
// the last request succeeded, so the caller got a row that was never stored
// (Dallio, 2026-12-04: an offline sale "queued", then gone).
//
// fake-indexeddb never runs out of space, so the commit-time failure is
// staged: right after a write request succeeds, the transaction is aborted
// with its `error` reading QuotaExceededError - exactly what Chrome does.

import { model, f } from '../index';
import { openIndexedDb, type LiveDb } from './_live-dbs';

function schema() {
  const Note = model('notes', {
    id: f.id({ type: 'string' }),
    body: f.string(),
    n: f.int().default(0),
  });
  return { note: Note };
}

/** Arm: the NEXT readwrite transaction aborts at "commit" with a quota error. */
function armCommitFailure(): () => void {
  const proto = (globalThis as any).IDBDatabase.prototype;
  const original = proto.transaction;
  let armed = true;
  proto.transaction = function (this: IDBDatabase, ...args: any[]) {
    const tx: IDBTransaction = original.apply(this, args);
    if (!armed || args[1] !== 'readwrite') return tx;
    armed = false;
    const quota = new Error('The quota has been exceeded.');
    quota.name = 'QuotaExceededError';
    const storeOf = tx.objectStore.bind(tx);
    (tx as any).objectStore = (name: string) => {
      const store = storeOf(name);
      for (const m of ['add', 'put', 'delete'] as const) {
        const fn = (store as any)[m].bind(store);
        (store as any)[m] = (...a: any[]) => {
          const req: IDBRequest = fn(...a);
          req.addEventListener('success', () => {
            Object.defineProperty(tx, 'error', { get: () => quota, configurable: true });
            try { tx.abort(); } catch { /* already done */ }
          });
          return req;
        };
      }
      return store;
    };
    return tx;
  };
  return () => { proto.transaction = original; };
}

describe('indexeddb writes wait for the commit', () => {
  let live: LiveDb;
  let db: any;
  beforeEach(async () => {
    live = (await openIndexedDb(schema()))!;
    db = live.db;
  });
  afterEach(async () => { await live?.close(); });

  it('a normal create / update / delete still resolves and persists', async () => {
    const row = await db.note.create({ data: { id: 'a', body: 'zz' } });
    expect(row.id).toBe('a');
    await db.note.update({ where: { id: 'a' }, data: { n: { increment: 2 } } });
    expect((await db.note.findFirst({ where: { id: 'a' } })).n).toBe(2);
    await db.note.delete({ where: { id: 'a' } });
    expect(await db.note.count()).toBe(0);
  });

  it('create REJECTS when the transaction aborts at commit, with the real error', async () => {
    const restore = armCommitFailure();
    try {
      await expect(db.note.create({ data: { id: 'q', body: 'lost' } })).rejects.toMatchObject({
        code: 'P2028',
        meta: { originalName: 'QuotaExceededError' },
      });
    } finally { restore(); }
    expect(await db.note.findFirst({ where: { id: 'q' } })).toBeNull();
  });

  it('createMany rejects as a whole - no row from the aborted batch survives', async () => {
    const restore = armCommitFailure();
    try {
      await expect(db.note.createMany({ data: [{ id: 'm1', body: 'x' }, { id: 'm2', body: 'y' }] }))
        .rejects.toMatchObject({ code: 'P2028' });
    } finally { restore(); }
    expect(await db.note.count()).toBe(0);
  });

  it('update rejects on a commit-time abort and the old value stays', async () => {
    await db.note.create({ data: { id: 'u', body: 'before' } });
    const restore = armCommitFailure();
    try {
      await expect(db.note.update({ where: { id: 'u' }, data: { body: 'after' } }))
        .rejects.toMatchObject({ code: 'P2028' });
    } finally { restore(); }
    expect((await db.note.findFirst({ where: { id: 'u' } })).body).toBe('before');
  });

  it('upsert (create branch) rejects on a commit-time abort', async () => {
    const restore = armCommitFailure();
    try {
      await expect(db.note.upsert({ where: { id: 'up' }, create: { id: 'up', body: 'x' }, update: { body: 'y' } }))
        .rejects.toMatchObject({ code: 'P2028' });
    } finally { restore(); }
    expect(await db.note.findFirst({ where: { id: 'up' } })).toBeNull();
  });

  it('delete rejects on a commit-time abort and the row is still there', async () => {
    await db.note.create({ data: { id: 'd', body: 'keep' } });
    const restore = armCommitFailure();
    try {
      await expect(db.note.delete({ where: { id: 'd' } })).rejects.toMatchObject({ code: 'P2028' });
    } finally { restore(); }
    expect(await db.note.findFirst({ where: { id: 'd' } })).not.toBeNull();
  });

  it('a manual abort with no error still rejects (AbortError -> P2034)', async () => {
    const proto = (globalThis as any).IDBDatabase.prototype;
    const original = proto.transaction;
    proto.transaction = function (this: IDBDatabase, ...args: any[]) {
      const tx: IDBTransaction = original.apply(this, args);
      if (args[1] === 'readwrite') {
        const storeOf = tx.objectStore.bind(tx);
        (tx as any).objectStore = (n: string) => {
          const s = storeOf(n);
          const add = s.add.bind(s);
          (s as any).add = (...a: any[]) => { const r = (add as any)(...a); r.addEventListener('success', () => tx.abort()); return r; };
          return s;
        };
      }
      return tx;
    };
    try {
      await expect(db.note.create({ data: { id: 'x', body: 'x' } })).rejects.toMatchObject({ code: 'P2034' });
    } finally { proto.transaction = original; }
  });

  it('createMany skipDuplicates keeps the batch: a skipped duplicate does not abort it', async () => {
    await db.note.create({ data: { id: 's1', body: 'first' } });
    const r = await db.note.createMany({
      data: [{ id: 's0', body: 'new' }, { id: 's1', body: 'dup' }, { id: 's2', body: 'new' }],
      skipDuplicates: true,
    });
    expect(r.count).toBeGreaterThanOrEqual(2);
    expect(await db.note.count()).toBe(3);
  });
});
