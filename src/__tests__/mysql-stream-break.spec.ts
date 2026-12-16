// A MySQL stream left early (break) returned its connection to the pool with
// rows still in flight; the next query on that connection waited forever.
// With 12 connections, 13 broken streams hung the whole pool.

import { blogSchema, openMysql, type LiveDb } from './_live-dbs';

describe('mysql: leaving findManyStream early', () => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await openMysql(blogSchema());
    if (!live) return;
    const rows = Array.from({ length: 3000 }, (_, i) => ({ id: 'u' + i, email: i + '@x', name: 'N' + i }));
    await live.db.user.createMany({ data: rows });
  });
  afterAll(async () => { await live?.close(); });

  const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out')), ms))]);

  it.each([[undefined], [10]])('does not strand the connection (chunkSize %p)', async (chunkSize) => {
    if (!live) return;
    for (let i = 0; i < 14; i++) {
      let seen = 0;
      await within((async () => {
        for await (const _ of live!.db.user.findManyStream({ chunkSize })) { if (++seen === 3) break; }
      })(), 5000);
    }
    expect(await within(live.db.user.count(), 5000)).toBe(3000);
  }, 60000);
});
