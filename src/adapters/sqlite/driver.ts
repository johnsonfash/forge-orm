import type { AdapterKind } from '../types';

// SqliteDriver — the normalized, async-capable port the SQLite adapter and
// executor talk to. Every concrete driver (better-sqlite3, expo-sqlite,
// op-sqlite, libsql/Turso) is wrapped to this shape, so the rest of the SQLite
// code path is driver-agnostic. Methods return promises; a synchronous driver
// (better-sqlite3) simply resolves immediately.
export interface SqliteDriver {
  // Tag so createDb({ driver }) can pick the right adapter without a URL.
  readonly kind: Extract<AdapterKind, 'sqlite'>;
  all(sql: string, params: unknown[]): Promise<any[]>;
  get(sql: string, params: unknown[]): Promise<any>;
  run(sql: string, params: unknown[]): Promise<{ changes: number; lastInsertRowid?: number | bigint }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  // Optional native row-at-a-time cursor (better-sqlite3 stmt.iterate()). When
  // absent, the adapter falls back to materialising via all().
  iterate?(sql: string, params: unknown[]): AsyncIterable<any> | Iterable<any>;
}

// ─── better-sqlite3 (synchronous; the default driver) ───────────────────────
// Statements are cached by SQL text: preparing one costs more than running a
// point lookup. A cached statement that is busy (an open iterate()) is never
// reused, and DDL clears the cache, so a statement never outlives the schema
// it was prepared against.
const STMT_CACHE_MAX = 256;

// Every statement reads integers as bigints (safeIntegers), and each one that
// fits a Number is handed back as a Number. Only a value past 2^53 stays a
// bigint: it used to arrive already rounded, so an f.bigint() column could not
// hold one and an int past it was silently wrong.
function narrowRow(row: any): any {
  if (row == null || typeof row !== 'object') return row;
  for (const k in row) {
    const v = row[k];
    if (typeof v === 'bigint') row[k] = narrow(v);
  }
  return row;
}
function narrow(v: bigint): number | bigint {
  return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
}

export function betterSqlite3Driver(db: any): SqliteDriver {
  const cache = new Map<string, any>();
  const fresh = (sql: string): any => {
    const st = db.prepare(sql);
    if (typeof st.safeIntegers === 'function') st.safeIntegers(true);
    return st;
  };
  const prepare = (sql: string): any => {
    let st = cache.get(sql);
    if (st !== undefined) {
      if (!st.busy) return st;
      return fresh(sql);
    }
    st = fresh(sql);
    if (cache.size >= STMT_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(sql, st);
    return st;
  };
  return {
    kind: 'sqlite',
    all: async (sql, params) => {
      const rows = prepare(sql).all(...params);
      for (let i = 0; i < rows.length; i++) narrowRow(rows[i]);
      return rows;
    },
    get: async (sql, params) => narrowRow(prepare(sql).get(...params)),
    run: async (sql, params) => {
      const r = prepare(sql).run(...params);
      const id = r.lastInsertRowid;
      return { changes: Number(r.changes), lastInsertRowid: typeof id === 'bigint' ? narrow(id) : id };
    },
    exec: async (sql) => { cache.clear(); db.exec(sql); },
    close: async () => { cache.clear(); db.close?.(); },
    iterate: function* (sql, params) {
      for (const row of fresh(sql).iterate(...params)) yield narrowRow(row);
    },
  };
}

// ─── expo-sqlite (async; Expo / React Native) ──────────────────────────────
// Wrap an opened `SQLiteDatabase` from `expo-sqlite` (SDK 51+ async API).
export function expoSqliteDriver(db: any): SqliteDriver {
  return {
    kind: 'sqlite',
    all: async (sql, params) => db.getAllAsync(sql, params as any[]),
    get: async (sql, params) => db.getFirstAsync(sql, params as any[]),
    run: async (sql, params) => {
      const r = await db.runAsync(sql, params as any[]);
      return { changes: r?.changes ?? 0, lastInsertRowid: r?.lastInsertRowId };
    },
    exec: async (sql) => { await db.execAsync(sql); },
    close: async () => { await db.closeAsync?.(); },
  };
}

// ─── op-sqlite (async; bare React Native, @op-engineering/op-sqlite) ────────
export function opSqliteDriver(db: any): SqliteDriver {
  const exec = async (sql: string, params: unknown[]) => {
    const r = await db.execute(sql, params as any[]);
    // op-sqlite returns { rows: { _array } | rows, rowsAffected, insertId }.
    const rows = r?.rows?._array ?? r?.rows ?? [];
    return { rows, rowsAffected: r?.rowsAffected ?? 0, insertId: r?.insertId };
  };
  return {
    kind: 'sqlite',
    all: async (sql, params) => (await exec(sql, params)).rows,
    get: async (sql, params) => (await exec(sql, params)).rows[0],
    run: async (sql, params) => {
      const r = await exec(sql, params);
      return { changes: r.rowsAffected, lastInsertRowid: r.insertId };
    },
    exec: async (sql) => { await db.execute(sql, []); },
    close: async () => { db.close?.(); },
  };
}

// ─── libsql / Turso (async; @libsql/client — runs in Node + edge) ───────────
// Rebuild each row as a plain { column: value } object: a libsql Row also
// carries numeric indices, which would otherwise leak through decodeRow's
// Object.keys() walk.
function fromColumns(columns: string[], row: any): any {
  if (!columns) return row;
  const out: any = {};
  for (let i = 0; i < columns.length; i++) out[columns[i]] = row[i];
  return out;
}
export function libsqlDriver(client: any): SqliteDriver {
  const run = (sql: string, params: unknown[]) =>
    client.execute(params.length ? { sql, args: params as any[] } : sql);
  return {
    kind: 'sqlite',
    all: async (sql, params) => {
      const r = await run(sql, params);
      return r.rows.map((row: any) => fromColumns(r.columns, row));
    },
    get: async (sql, params) => {
      const r = await run(sql, params);
      return r.rows[0] ? fromColumns(r.columns, r.rows[0]) : undefined;
    },
    run: async (sql, params) => {
      const r = await run(sql, params);
      return { changes: Number(r.rowsAffected ?? 0), lastInsertRowid: r.lastInsertRowid };
    },
    exec: async (sql) => { await client.execute(sql); },
    close: async () => { client.close?.(); },
  };
}

// ─── @tauri-apps/plugin-sql (async; Tauri 2 desktop + mobile) ──────────────
// Wraps a `Database` opened via `Database.load('sqlite:app.db')`. The plugin
// bridges JS to sqlx on the Rust side; execute() and select() are the only
// two calls the port needs.
//
// - `all` / `get` route through `select`; both flavours accept `?` positional
//   parameters, which is what the SQLite IR compiler emits.
// - `run` returns the plugin's own {rowsAffected, lastInsertId} shape — the
//   port normalises to {changes, lastInsertRowid}.
// - `exec` splits multi-statement DDL that the migrator emits into single
//   statements because tauri-plugin-sql's execute() runs one at a time.
export function tauriSqlDriver(db: any): SqliteDriver {
  return {
    kind: 'sqlite',
    all: async (sql, params) =>
      (await db.select(sql, params as unknown[])) as any[],
    get: async (sql, params) => {
      const rows = (await db.select(sql, params as unknown[])) as any[];
      return rows[0];
    },
    run: async (sql, params) => {
      const r = await db.execute(sql, params as unknown[]);
      return { changes: r.rowsAffected ?? 0, lastInsertRowid: r.lastInsertId };
    },
    // Tauri's execute is one statement per call; the migrator emits batches
    // separated by `;`. Split defensively and drop empty tail segments so a
    // trailing newline / semicolon doesn't fire an empty `execute`.
    exec: async (sql) => {
      for (const stmt of sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter(Boolean)) {
        await db.execute(stmt);
      }
    },
    close: async () => { await db.close?.(); },
  };
}

export function isSqliteDriver(v: unknown): v is SqliteDriver {
  return !!v && typeof v === 'object' && (v as any).kind === 'sqlite' &&
    typeof (v as any).all === 'function' && typeof (v as any).run === 'function';
}
