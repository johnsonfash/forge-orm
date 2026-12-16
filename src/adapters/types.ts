// Adapter interface — every per-database adapter implements this.
//
// Drivers (`mongodb`, `pg`, `mysql2`, `better-sqlite3`) are loaded lazily by
// each adapter inside `connect()` — never imported at module top level — so
// that `npm install forge` doesn't force a peer the consumer hasn't chosen.

export type AdapterKind = 'mongo' | 'postgres' | 'mysql' | 'sqlite' | 'duckdb' | 'mssql' | 'indexeddb';

export interface AdapterCapabilities {
  // Whether the dialect can enforce ON DELETE / FK constraints natively.
  // Mongo emulates these in the JS cascade walker; SQL adapters delegate to
  // the DB engine.
  nativeCascades: boolean;
  // Whether the dialect has native upsert (ON CONFLICT / ON DUPLICATE KEY).
  // Mongo: yes, via findOneAndUpdate({upsert:true}). All four return true.
  nativeUpsert: boolean;
  // Whether the dialect supports `nulls: 'first' | 'last'` in ORDER BY.
  nullsOrdering: boolean;
  // Whether the dialect supports native JSON path operators.
  jsonPath: boolean;
  // Whether the dialect requires a replica set for transactions (Mongo).
  transactionsRequireReplicaSet: boolean;
}

export interface DoctorReport {
  kind: AdapterKind;
  driverPackage: string;
  driverInstalled: boolean;
  driverVersion?: string;
  connectionString?: string;
  capabilities: AdapterCapabilities;
  notes: string[];
}

// ─── Live-schema introspection ───────────────────────────────────────────────
// A normalized, dialect-agnostic snapshot of what's actually in the database,
// used by `forge:diff` to compare against the declared forge schema.

export interface IntrospectedColumn {
  name: string;
  // Dialect-native type token, lower-cased and trimmed (e.g. 'text', 'integer',
  // 'numeric(10,2)', 'varchar(255)'). Compared loosely by the diff comparator.
  type: string;
  nullable: boolean;
  // Default expression as the DB reports it (or undefined when none).
  default?: string;
}

export interface IntrospectedIndex {
  name: string;
  columns: string[];
  unique: boolean;
  // Optional 2.2-era introspection. Populated when the adapter can read
  // them back from the live DB; undefined when the adapter can't tell (older
  // DB versions, MySQL pre-8.0 lacking EXPRESSION column, etc.). The diff
  // comparator only flags drift on fields it can actually read.
  /** Index access method — 'btree' / 'gin' / 'gist' / 'brin' / 'hash' (PG),
   *  'BTREE' / 'FULLTEXT' / 'SPATIAL' (MySQL). Always lower-cased for PG. */
  method?: string;
  /** Raw SQL `WHERE` clause as the DB reports it (PG: pg_get_expr(indpred);
   *  SQLite: parsed out of sqlite_master.sql). */
  where?: string;
  /** Postgres covering columns (the tail of pg_index.indkey after indnatts). */
  include?: string[];
  /** Postgres expression body (when ix.indexprs is non-null). Null otherwise. */
  expression?: string;
  /** Mongo TTL — seconds after the indexed date at which a document expires.
   *  `0` is legal and meaningful (expire exactly at the stored date), so
   *  presence is tested with `!== undefined`, never for truthiness. */
  expireAfterSeconds?: number;
  /** Mongo partial filter — same shape as the IndexDef field. */
  partialFilterExpression?: Record<string, unknown>;
  /** Mongo collation (echoed by listIndexes). */
  collation?: Record<string, unknown>;
  /** Mongo wildcard projection. */
  wildcardProjection?: Record<string, unknown>;
  /** Per-key directions / index-type tokens (1 / -1 / 'text' / '2dsphere' /
   *  '2d' / 'hashed'). Mongo populates this; SQL adapters leave it undefined. */
  keySpec?: Record<string, unknown>;
}

export interface IntrospectedForeignKey {
  name: string;
  column: string;
  refTable: string;
  refColumn: string;
}

export interface IntrospectedTable {
  name: string;
  columns: IntrospectedColumn[];
  indexes: IntrospectedIndex[];
  foreignKeys: IntrospectedForeignKey[];
}

export interface IntrospectedView {
  name: string;
  // True for materialised views / table-backed views.
  materialised?: boolean;
}

export interface DbIntrospection {
  kind: AdapterKind;
  tables: IntrospectedTable[];
  views: IntrospectedView[];
}

// Per-adapter execute opts. `session` is free-form `unknown` so wrappers pass
// through whatever the adapter expects (Mongo's ClientSession, PG's PoolClient,
// …) without the IR layer learning driver types.
export interface ExecOpts {
  session?: unknown;
  /**
   * The driver handle to run against — Mongo's `Db`, and unused elsewhere.
   *
   * Carried here for the same reason `session` is: the executors are free
   * functions, and without it they reach for a module-level singleton, which
   * is how a process with two databases ended up writing both to the first.
   */
  db?: unknown;
  // Executor emits query/error events when present.
  emitter?: import('../events').ForgeEmitter;
  // Schema-level semantic op passed through by the wrapper for soft-delete
  // and restore. When set, executors copy it onto the QueryEvent's
  // `semanticOp` field so listeners can distinguish a softDelete from a
  // regular update at the event level. Optional everywhere else.
  semanticOp?: 'softDelete' | 'softDeleteMany' | 'restore' | 'restoreMany';
}

export interface Adapter {
  readonly kind: AdapterKind;
  readonly capabilities: AdapterCapabilities;
  // Every adapter owns an emitter. Executors call emitter.track(...) around each
  // query so listeners can observe SQL/duration/rowcount/errors.
  readonly emitter: import('../events').ForgeEmitter;

  // Lifecycle. `connect()` lazily requires the underlying driver and opens a
  // connection pool. Throws an actionable error if the driver isn't installed.
  connect(url: string): Promise<void>;
  close(): Promise<void>;

  // Returns a snapshot of what this adapter knows about its environment.
  // Used by the `forge doctor` script.
  doctor(): Promise<DoctorReport>;

  // Executor surface — IR in, results out. Imports of executor free functions
  // (adapters/<kind>/execute.ts) flow through here so CollectionWrapper stays
  // adapter-agnostic at runtime.
  executeSelect(node: any, model: any, opts?: ExecOpts): Promise<any[]>;
  /** False when this adapter's native stream cannot serve this session; the wrapper pages instead. */
  streamsFor?(session: unknown): boolean;
  /**
   * The rows a cascading delete is about to remove, and for each probe
   * whether any child row points at one of them, in one round trip. Optional:
   * the walker then skips the relations with nothing to do, and the whole
   * transaction when none has.
   */
  selectWithChildPresence?(
    node: any, model: any,
    probes: Array<{ collection: string; on: string; refs: string; scope?: string; child?: any }>,
    opts?: ExecOpts,
  ): Promise<{ rows: any[]; present: boolean[] } | null>;
  executeCount(node: any, model: any, opts?: ExecOpts): Promise<number>;
  executeGroupBy(node: any, model: any, opts?: ExecOpts): Promise<any[]>;
  executeInsert(node: any, model: any, opts?: ExecOpts): Promise<{ docs: any[]; count: number }>;
  /** `created` (upserts, where the adapter can tell): true when the row was inserted. */
  executeUpdate(node: any, model: any, opts?: ExecOpts): Promise<{ doc?: any; count: number; created?: boolean }>;
  /**
   * Several `updateMany` nodes on ONE model in one round trip, in order.
   * Optional: an adapter without it gets the wrapper's fallback (the nodes
   * one after another inside one transaction). Mongo sends a single ordered
   * `bulkWrite`. Resolves to the total number of rows the filters matched.
   */
  executeUpdateBatch?(nodes: any[], model: any, opts?: ExecOpts): Promise<{ count: number }>;
  executeDelete(node: any, model: any, opts?: ExecOpts): Promise<{ doc?: any; count: number }>;
  /**
   * Set when executeUpdateBatch runs every node against ONE snapshot (one
   * statement): the wrapper then sends it only items on different rows.
   */
  readonly updateBatchNeedsDisjointRows?: boolean;
  /** UPDATE … RETURNING every row written (updateManyAndReturn). Optional. */
  executeUpdateReturning?(node: any, model: any, opts?: ExecOpts): Promise<any[]>;
  /** Bulk INSERT … ON CONFLICT (on) DO UPDATE (upsertMany). Optional. */
  executeUpsertMany?(node: any, model: any, on: string[], update: Record<string, 'set' | 'increment' | 'max' | 'min'>, opts?: ExecOpts): Promise<{ count: number }>;
  /** Several writes as one statement ($pipeline). Optional. */
  executePipeline?(steps: Array<{ kind: 'insert' | 'update' | 'delete'; node: any; model: any; returns: 'rows' | 'count' }>, opts?: ExecOpts): Promise<Array<any[] | number>>;
  /** Group the elements of a JSON list column in SQL (groupByElements). Optional. */
  executeGroupByElements?(node: any, spec: any, model: any, opts?: ExecOpts): Promise<any[]>;
  /** A page plus the total of every match, one round trip (findManyAndCount). Optional. */
  executeSelectWithTotal?(node: any, countNode: any, model: any, opts?: ExecOpts): Promise<{ rows: any[]; total: number }>;

  // Post-fetch shaping — _count populates + relation hydration. Both adapters
  // implement the same shape; the wrapper calls this for write-then-project
  // (create / update / delete with select/include/omit).
  applyProjectionAndHydration(
    rows: any[], model: any,
    node: { projection?: any; hydration?: any },
    opts?: ExecOpts,
  ): Promise<void>;

  // Open a transaction and run `fn` inside it. The callback receives an
  // opaque session handle (Mongo's ClientSession, PG's PoolClient) that the
  // caller threads through ExecOpts.session to keep every executor call on
  // the same connection / txn. Adapters auto-commit on resolve and roll back
  // on throw.
  $transaction<T>(fn: (session: unknown) => Promise<T>, opts?: TransactionOptions): Promise<T>;

  // Whether $transaction gives real atomicity on this connection. Absent
  // means yes. Mongo answers false on a standalone server; IndexedDB has no
  // interactive transaction to offer.
  supportsTransactions?(): Promise<boolean>;

  // Inbound coercion — app-shape data → wire-shape. Mongo remaps `id` to
  // `_id`, converts string ids to ObjectId, ISO dates to Date, applies create
  // defaults. PG is mostly identity (lets pg's type coercion do the work), but
  // stringifies jsonb columns when the caller passed an object.
  coerceInbound(model: any, data: any, opts?: { forCreate?: boolean }): any;

  // Outbound decoding — wire-shape row → app-shape. Mongo remaps `_id` back
  // to `id`, stringifies ObjectIds, converts BSON. PG is identity (pg's type
  // parsers already give us proper JS types).
  decodeOutbound(model: any, row: any): any;

  // onDelete is not an adapter method: SQL engines enforce it from their FK
  // DDL, and for the rest (nativeCascades: false) the wrapper's walker in
  // builder/cascade.ts runs it through the ordinary select/update/delete calls.

  // Raw escape hatches. Postgres / MySQL / SQLite take a SqlFragment built
  // by forge.sql`…` (tagged template — values become placeholders, never
  // interpolated). Mongo throws — use $runCommandRaw or aggregate() for raw
  // Mongo. $queryRaw returns rows; $executeRaw returns affected row count.
  $queryRaw(fragment: import('../raw-sql').SqlFragment, opts?: ExecOpts): Promise<any[]>;
  $executeRaw(fragment: import('../raw-sql').SqlFragment, opts?: ExecOpts): Promise<number>;

  // Optional native cursor streaming (PG pg-cursor, MySQL stream, SQLite
  // stmt.iterate(), Mongo cursor.stream()). Adapters that don't implement it
  // return undefined → wrapper falls back to OFFSET/LIMIT chunking in
  // CollectionWrapper.findManyStream.
  streamSelect?(node: any, model: any, opts?: ExecOpts): AsyncIterable<any>;

  // The same stream, a batch of decoded rows at a time. Preferred by the
  // wrapper when present: one async step per batch instead of one per row
  // through every layer, which is most of what a row-by-row stream costs.
  streamSelectBatches?(node: any, model: any, opts?: ExecOpts & { batchSize?: number }): AsyncIterable<any[]>;

  // Introspect the live database schema for drift detection.
  introspect?(): Promise<DbIntrospection>;

  // Recompute a materialised view from its source definition.
  refreshView?(model: any, opts?: ExecOpts & { concurrently?: boolean }): Promise<void>;
}

/** SQL isolation levels, named as Prisma names them. */
export type IsolationLevel = 'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable';

export interface TransactionOptions {
  /**
   * Postgres: sent as part of BEGIN, so it costs no round trip of its own
   * (a separate `SET TRANSACTION ISOLATION LEVEL` is one more trip per
   * transaction). SQLite and DuckDB are serializable already and accept
   * only 'Serializable'. The other adapters refuse the option rather than
   * ignore it.
   */
  isolationLevel?: IsolationLevel;
}

const ISOLATION_SQL: Record<IsolationLevel, string> = {
  ReadUncommitted: 'READ UNCOMMITTED',
  ReadCommitted: 'READ COMMITTED',
  RepeatableRead: 'REPEATABLE READ',
  Serializable: 'SERIALIZABLE',
};

/** The SQL words for a level, or undefined when none was asked for. Throws on an unknown level. */
export function isolationSql(opts: TransactionOptions | undefined): string | undefined {
  const lvl = opts?.isolationLevel;
  if (lvl === undefined) return undefined;
  const sql = ISOLATION_SQL[lvl];
  if (!sql) {
    throw new Error(`[forge] Unknown isolationLevel '${String(lvl)}': use one of ${Object.keys(ISOLATION_SQL).join(', ')}.`);
  }
  return sql;
}

/** For adapters whose engine has one isolation level and no knob to turn. */
export function refuseIsolation(engine: string, opts: TransactionOptions | undefined, accepted?: IsolationLevel): void {
  const lvl = opts?.isolationLevel;
  if (lvl === undefined || lvl === accepted) return;
  throw new Error(`[forge] ${engine} transactions cannot be opened at isolationLevel '${lvl}'` +
    (accepted ? ` (they are always ${accepted}).` : '.'));
}
