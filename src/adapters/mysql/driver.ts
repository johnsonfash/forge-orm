import type { AdapterKind } from '../types';
import { guardMysql2Pool, guardPoolErrors } from '../pool-errors';

// MysqlDriver — normalized port for the MySQL adapter. The executor speaks
// mysql2's tuple shape (`[rows, fields]` from query, `[result, fields]` from
// execute), so every wrapper returns that shape; the default mysql2 driver is
// essentially pass-through. A session and the driver are interchangeable (both
// implement query/execute).

export interface MysqlQueryable {
  query(sql: string, params?: unknown[]): Promise<[any, any]>;
  execute(sql: string, params?: unknown[]): Promise<[any, any]>;
  /**
   * True when the pool was created with `multipleStatements: true`. A single
   * update or upsert then sends the write and its read-back in one round trip
   * (`UPDATE …; SELECT …`) instead of two. forge never turns it on itself.
   */
  multiStatements?: boolean;
  /**
   * How the driver turns DATETIME text into a Date (mysql2's `timezone` and
   * `dateStrings`). forge decodes dates inside a relation loaded as JSON the
   * same way; without this it loads such relations a query per level.
   */
  dates?: { timezone: string; strings: boolean };
}

/** A connection held for the caller alone until `release()`. */
export interface MysqlReservedSession extends MysqlQueryable {
  release(): Promise<void> | void;
}

export interface MysqlDriver extends MysqlQueryable {
  readonly kind: Extract<AdapterKind, 'mysql'>;
  transaction<T>(fn: (session: MysqlQueryable) => Promise<T>): Promise<T>;
  /**
   * Hold one connection outside any transaction. Optional; `forge migrate`
   * needs it, because MySQL's GET_LOCK belongs to the connection that took it.
   */
  reserve?(): Promise<MysqlReservedSession>;
  stream?(sql: string, params: unknown[]): AsyncIterable<any>;
  // The same stream, `size` rows at a time.
  streamBatches?(sql: string, params: unknown[], size: number): AsyncIterable<any[]>;
  close(): Promise<void>;
}

// ─── mysql2 (default) ────────────────────────────────────────────────────────
// `pool` is a mysql2 PROMISE pool (created via createPool(...).promise()).
//
// Every statement asks for `supportBigNumbers`, whatever the pool was built
// with: a BIGINT past 2^53 then arrives as an exact string (smaller ones stay
// numbers), and forge decodes it by field kind. Without it mysql2 rounds the
// value before forge sees it, and a pool the user built themselves could not
// read such a row at all.
const exact = (sql: string, params?: unknown[]) =>
  (params === undefined ? { sql, supportBigNumbers: true } : { sql, values: params, supportBigNumbers: true });

function exactQueryable(target: any): MysqlQueryable {
  const cfg = target?.pool?.config?.connectionConfig ?? target?.config?.connectionConfig
    ?? target?.connection?.config ?? target?.config;
  return {
    query: (sql, params) => target.query(exact(sql, params)),
    execute: (sql, params) => target.execute(exact(sql, params)),
    ...(cfg?.multipleStatements === true ? { multiStatements: true } : {}),
    ...(cfg ? { dates: { timezone: typeof cfg.timezone === 'string' ? cfg.timezone : 'local', strings: !!cfg.dateStrings } } : {}),
  };
}

// A connection whose ROLLBACK failed may still hold the open transaction (and
// its locks) or a dead socket; back in the pool, the next caller would run
// inside it. Both mysql2 and mariadb pool connections can be destroyed, which
// takes them out of the pool.
function releaseOrDestroy(conn: any, broken: boolean): void {
  if (broken && typeof conn.destroy === 'function') { conn.destroy(); return; }
  if (typeof conn.release === 'function') conn.release();
}

export function mysql2Driver(pool: any): MysqlDriver {
  guardMysql2Pool(pool);
  return {
    kind: 'mysql',
    ...exactQueryable(pool),
    transaction: async (fn) => {
      const conn = await pool.getConnection();
      let broken = false;
      try {
        await conn.query('START TRANSACTION');
        const result = await fn(exactQueryable(conn));
        await conn.query('COMMIT');
        return result;
      } catch (err) {
        try { await conn.query('ROLLBACK'); } catch { broken = true; }
        throw err;
      } finally {
        releaseOrDestroy(conn, broken);
      }
    },
    // A stream the caller leaves early (break / return / throw) still has
    // rows in flight on its connection. Released like that, the connection
    // went back to the pool mid-result and the next query on it waited
    // forever — with a pool of one, every later query hung. It is destroyed
    // instead (the pool opens a fresh one); a stream read to the end is
    // released as usual.
    stream: async function* (sql, params) {
      const conn = await pool.getConnection();
      let done = false;
      try {
        const raw = (conn as any).connection ?? conn;
        const s: any = raw.query({ ...exact(sql, params), values: params }).stream({ highWaterMark: 200 });
        for await (const row of s) yield row;
        done = true;
      } finally {
        releaseOrDestroy(conn, !done);
      }
    },
    streamBatches: async function* (sql, params, size) {
      const conn = await pool.getConnection();
      let done = false;
      try {
        const raw = (conn as any).connection ?? conn;
        const s: any = raw.query({ ...exact(sql, params), values: params }).stream({ highWaterMark: size });
        // Collected from 'data' events rather than the stream's own async
        // iterator, which costs a promise per row.
        let buf: any[] = [];
        let ended = false;
        let failed: unknown;
        let wake: (() => void) | undefined;
        const poke = () => { const w = wake; wake = undefined; w?.(); };
        s.on('data', (r: any) => { buf.push(r); if (buf.length >= size) { s.pause(); poke(); } });
        s.on('end', () => { ended = true; poke(); });
        s.on('error', (e: unknown) => { failed = e; poke(); });
        for (;;) {
          if (failed) throw failed;
          if (buf.length >= size || (ended && buf.length)) {
            const out = buf;
            buf = [];
            yield out;
            if (!ended) s.resume();
            continue;
          }
          if (ended) { done = true; return; }
          await new Promise<void>((r) => { wake = r; });
        }
      } finally {
        releaseOrDestroy(conn, !done);
      }
    },
    reserve: async () => {
      const conn = await pool.getConnection();
      return { ...exactQueryable(conn), release: () => conn.release() };
    },
    close: async () => { if (pool.end) await pool.end(); },
  };
}

// ─── mariadb (MariaDB Connector/Node) ───────────────────────────────────────
// mariadb's query returns rows directly (SELECT) or a result object
// ({ affectedRows, insertId }) for writes — normalise to mysql2 tuples.
export function mariadbDriver(pool: any): MysqlDriver {
  guardPoolErrors(pool, 'MariaDB');
  const asTuple = (r: any): [any, any] => [r, (r && r.meta) ?? undefined];
  const writeTuple = (r: any): [any, any] =>
    [{ affectedRows: r?.affectedRows ?? 0, insertId: r?.insertId != null ? Number(r.insertId) : undefined }, undefined];
  const sess = (conn: any): MysqlQueryable => ({
    query: async (sql, params) => asTuple(await conn.query(sql, params)),
    execute: async (sql, params) => writeTuple(await conn.query(sql, params)),
  });
  return {
    kind: 'mysql',
    query: async (sql, params) => asTuple(await pool.query(sql, params)),
    execute: async (sql, params) => writeTuple(await pool.query(sql, params)),
    transaction: async (fn) => {
      const conn = await pool.getConnection();
      let broken = false;
      try {
        await conn.beginTransaction();
        const result = await fn(sess(conn));
        await conn.commit();
        return result;
      } catch (err) {
        try { await conn.rollback(); } catch { broken = true; }
        throw err;
      } finally {
        releaseOrDestroy(conn, broken);
      }
    },
    reserve: async () => {
      const conn = await pool.getConnection();
      return { ...sess(conn), release: () => conn.release() };
    },
    close: async () => { if (pool.end) await pool.end(); },
  };
}

// ─── PlanetScale serverless (@planetscale/database) ─────────────────────────
// HTTP-based; `conn.execute(sql, params)` → { rows, fields, rowsAffected, insertId }.
export function planetscaleDriver(conn: any): MysqlDriver {
  const readTuple = (r: any): [any, any] => [r.rows ?? [], r.fields];
  const writeTuple = (r: any): [any, any] =>
    [{ affectedRows: Number(r.rowsAffected ?? 0), insertId: r.insertId != null ? Number(r.insertId) : undefined }, r.fields];
  const sess = (tx: any): MysqlQueryable => ({
    query: async (sql, params) => readTuple(await tx.execute(sql, params)),
    execute: async (sql, params) => writeTuple(await tx.execute(sql, params)),
  });
  return {
    kind: 'mysql',
    query: async (sql, params) => readTuple(await conn.execute(sql, params)),
    execute: async (sql, params) => writeTuple(await conn.execute(sql, params)),
    transaction: (fn) => conn.transaction((tx: any) => fn(sess(tx))),
    close: async () => { /* stateless HTTP connection — nothing to close */ },
  };
}

export function isMysqlDriver(v: unknown): v is MysqlDriver {
  return !!v && typeof v === 'object' && (v as any).kind === 'mysql' &&
    typeof (v as any).query === 'function' && typeof (v as any).transaction === 'function';
}
