// A connection whose ROLLBACK failed went back into the pool. It could still
// be inside the aborted transaction (the next caller gets "current
// transaction is aborted", or runs inside it) or have a dead socket. It is
// destroyed now. A Postgres stream that the caller stopped early also handed
// its connection back mid-transaction.

import { pgDriver } from '../adapters/postgres/driver';
import { mysql2Driver, mariadbDriver } from '../adapters/mysql/driver';

function pgPool(failRollback: boolean) {
  const released: unknown[] = [];
  const client = {
    query: jest.fn(async (sql: string) => {
      if (sql === 'ROLLBACK' && failRollback) throw new Error('Connection terminated');
      return { rows: [], rowCount: 0 };
    }),
    release: (err?: unknown) => { released.push(err); },
  };
  const pool = { connect: async () => client, query: client.query, on() {}, listenerCount: () => 1 };
  return { pool, client, released };
}

describe('node-postgres', () => {
  it('destroys the client when ROLLBACK fails', async () => {
    const { pool, released } = pgPool(true);
    const d = pgDriver(pool);
    await expect(d.transaction(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
  });

  it('releases normally after a clean rollback or commit', async () => {
    const { pool, released } = pgPool(false);
    const d = pgDriver(pool);
    await expect(d.transaction(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await d.transaction(async () => 1);
    expect(released).toEqual([undefined, undefined]);
  });

  it('a stream stopped early ends its transaction before the client goes back', async () => {
    const { pool, client, released } = pgPool(false);
    client.query.mockImplementation(async (sql: string) => (sql.startsWith('FETCH') ? { rows: [{ a: 1 }, { a: 2 }], rowCount: 2 } : { rows: [], rowCount: 0 }));
    const d = pgDriver(pool);
    for await (const _ of d.stream!('SELECT 1', [])) break;
    const sent = client.query.mock.calls.map((c) => c[0]);
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
    expect(released).toEqual([undefined]);
  });
});

describe('mysql2 and mariadb', () => {
  const conn = (failRollback: boolean) => {
    const c = {
      released: 0, destroyed: 0,
      query: async (q: any) => {
        const sql = typeof q === 'string' ? q : q.sql;
        if (sql === 'ROLLBACK' && failRollback) throw new Error('PROTOCOL_CONNECTION_LOST');
        return [[], []];
      },
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => { if (failRollback) throw new Error('socket closed'); },
      release() { c.released++; },
      destroy() { c.destroyed++; },
    };
    return c;
  };

  it('mysql2 destroys the connection when ROLLBACK fails', async () => {
    const c = conn(true);
    const d = mysql2Driver({ getConnection: async () => c, query: c.query, execute: c.query, on() {}, pool: { config: { connectionConfig: {} } } });
    await expect(d.transaction(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect([c.destroyed, c.released]).toEqual([1, 0]);
  });

  it('mariadb destroys the connection when rollback fails', async () => {
    const c = conn(true);
    const d = mariadbDriver({ getConnection: async () => c, query: c.query, on() {} });
    await expect(d.transaction(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect([c.destroyed, c.released]).toEqual([1, 0]);
  });

  it('a clean rollback still releases', async () => {
    const c = conn(false);
    const d = mysql2Driver({ getConnection: async () => c, query: c.query, execute: c.query, on() {}, pool: { config: { connectionConfig: {} } } });
    await expect(d.transaction(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect([c.destroyed, c.released]).toEqual([0, 1]);
  });
});
