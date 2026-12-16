import type { ClientSession, Document } from 'mongodb';
import { CollectionWrapper } from './builder/collection';
import { coerceExtendedJSON } from './adapters/mongo/coerce';
import { getDefaultClient } from './client';
import { schema, SchemaMap } from './schema';
import { setActiveSchema, type SchemaShape } from './schema/active';
import { ModelFields, ModelRelations, TypedModel } from './schema/core';
import type { ModelDef } from './schema/types';
import type { Adapter, AdapterKind, TransactionOptions } from './adapters/types';
import { forgeSql, makeFragment, isSqlFragment, type SqlFragment } from './raw-sql';
import type { CompiledArtifact } from './compile';
import {
  explainPrefix,
  formatExplain,
  fragmentFromSql,
  inlineParams,
  type ExplainReport,
  type ExplainedQuery,
} from './explain';
import { detectAdapterKind } from './adapters/detect';
import { ForgeMissingDriverError } from './adapters/missing-driver';
import { MongoAdapter } from './adapters/mongo/adapter';
import { PostgresAdapter } from './adapters/postgres/adapter';
import { MysqlAdapter } from './adapters/mysql/adapter';
import { SqliteAdapter } from './adapters/sqlite/adapter';
import { DuckdbAdapter } from './adapters/duckdb/adapter';
import { MssqlAdapter } from './adapters/mssql/adapter';
import { currentSession, runWithSession } from './session-context';

/** Load a node-only module so browser bundlers do not follow it (see $migrateFiles). */
const loadNodeOnly = <T>(specifier: string): Promise<T> => import(specifier) as Promise<T>;

// createDb() — adapter-agnostic factory. Three call shapes, all returning the
// same Db handle: URL only (adapter inferred), explicit type + URL, or
// structured config (type required, no url). On detection failure or
// driver-not-installed, throws an actionable error with the install command.

export interface CreateDbOptionsUrl {
  url: string;
  type?: AdapterKind;
  // Reject unknown `where` keys at runtime. Off by default (the WhereInput type
  // has a loose `[key: string]: any` escape hatch for composite-unique synthetic
  // keys); strict closes it, catching typos.
  strict?: boolean;
  // Bring-your-own schema — your `model(...)` map. When omitted, forge uses
  // the bundled sample schema. The map is bound to this connection, so several
  // dbs with different schemas can be open at once.
  schema?: SchemaShape;
  /**
   * The shape of an auto-generated primary key on SQL dialects.
   *
   * `f.id()` mints an ObjectId on Mongo and a UUID v4 on SQL, each
   * being the native thing on its own engine. For a schema that has to
   * run on both, that means two shapes — old rows 24-hex, new rows
   * UUID — and everything that knew what an id looks like quietly stops
   * being true. Set `'objectId'` and every engine mints the same thing.
   *
   * Set here rather than per field so a schema with hundreds of models
   * says it once, and so a model added next year cannot get the other
   * shape by omission. A field's own `idType` still wins.
   */
  defaultIdType?: 'auto' | 'objectId';
}

export interface CreateDbOptionsStructured {
  type: AdapterKind;
  host: string;
  port?: number;
  database: string;
  user?: string;
  password?: string;
  ssl?: boolean;
  pool?: { min?: number; max?: number };
  // See CreateDbOptionsUrl.strict.
  strict?: boolean;
  // See CreateDbOptionsUrl.schema.
  schema?: SchemaShape;
}

// Bring-your-own-driver: hand forge a pre-wrapped driver port (expo-sqlite,
// op-sqlite, libsql, wasm-sqlite, …) instead of a URL. The driver's `kind`
// selects the adapter; `url` is optional and only used as a label.
export type ForgeDriver =
  | import('./adapters/sqlite/driver').SqliteDriver
  | import('./adapters/postgres/driver').PostgresDriver
  | import('./adapters/mysql/driver').MysqlDriver
  | import('./adapters/mongo/driver').MongoDriver
  | import('./adapters/duckdb/driver').DuckdbDriver
  | import('./adapters/mssql/driver').MssqlDriver;

export interface CreateDbOptionsDriver {
  driver: ForgeDriver;
  url?: string;
  strict?: boolean;
  schema?: SchemaShape;
}

export type CreateDbOptions = CreateDbOptionsUrl | CreateDbOptionsStructured | CreateDbOptionsDriver;

// CollectionFor resolves a model to its wrapper, threading the whole schema
// map S so nested include/select on this model's relations resolve against the
// SAME schema (the consumer's, or the sample by default).
type CollectionFor<M, S extends SchemaShape> = M extends TypedModel<any, any>
  ? CollectionWrapper<ModelFields<M>, ModelRelations<M>, S>
  : never;

type Collections<S extends SchemaShape> = { [K in keyof S]: CollectionFor<S[K], S> };

// ForgeDb is generic over the schema map S. `createDb({ schema })` infers S from
// the passed map, so `db.<yourModel>` is fully typed; with no schema it defaults
// to the bundled sample's SchemaMap.
export type { TransactionOptions, IsolationLevel } from './adapters/types';

/** One write of a `$pipeline`: the model, the method and its arguments, not yet run. */
export interface PipelineStep {
  readonly __forgePipelineStep: true;
  readonly model: string;
  readonly op: PipelineOp;
  readonly args: any;
}
export type PipelineOp = 'create' | 'createMany' | 'update' | 'updateMany' | 'delete' | 'deleteMany';
type PipelineBuilder<S extends SchemaShape> = {
  [K in keyof S]: { [O in PipelineOp]: (args: any) => PipelineStep };
};

export type ForgeDb<S extends SchemaShape = SchemaMap> = Collections<S> & {
  readonly adapter: Adapter;
  /**
   * Several writes as ONE statement on Postgres (data-modifying CTEs), or one
   * transaction elsewhere. Every step runs against the same snapshot: no step
   * sees another step's write, so use it for writes that do not depend on
   * each other (an entry and its lines, a stock row and its movement), and
   * never write the same row in two steps (Postgres applies only one of the
   * two). The statement is atomic on its own.
   *
   *   const [order, { count }] = await db.$pipeline((p) => [
   *     p.order.create({ data: { ... } }),
   *     p.item.updateMany({ where: { id: 'x' }, data: { stock: { decrement: 1 } } }),
   *   ]);
   *
   * Results follow the method: create / update / delete give the row (update
   * and delete give null for no match instead of throwing), the *Many forms
   * `{ count }`. A step that cannot go into one statement (nested writes,
   * soft-delete, a write forge has to read for) sends the whole pipeline down
   * the transaction path.
   */
  $pipeline(build: (p: PipelineBuilder<S>) => PipelineStep[]): Promise<any[]>;
  $transaction: {
    /**
     * `isolationLevel` opens the transaction at that level in the same
     * statement as BEGIN (Postgres, MySQL). Inside an open transaction the
     * call joins it and the level of the outer one stands.
     */
    <T>(fn: (tx: ForgeDb<S>) => Promise<T>, opts?: TransactionOptions): Promise<T>;
    /**
     * The array form takes THUNKS, not promises — a query starts the moment it
     * is written, so an array of promises cannot be made atomic and is refused
     * at runtime.
     *
     * The result type unwraps each thunk's return, so `r[0].balance` is typed.
     * It used to be `Awaited<T[P]>` over the array elements, which typed the
     * results as the FUNCTIONS when given thunks, so every property access on
     * a result was an error.
     */
    <T extends readonly ((tx: ForgeDb<S>) => unknown)[] | []>(
      thunks: T,
    ): Promise<{ -readonly [P in keyof T]: Awaited<ReturnType<Extract<T[P], (...a: never) => unknown>>> }>;
  };
  $runCommandRaw(command: Document): Promise<any>;
  // Accepts BOTH call styles:
  //   db.$queryRaw`SELECT * FROM users WHERE id = ${id}`   — tagged template
  //   db.$queryRaw(forgeSql.sql`SELECT ...`)               — pre-built fragment
  $queryRaw: {
    <T = any>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
    <T = any>(fragment: SqlFragment): Promise<T[]>;
  };
  $executeRaw: {
    (strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
    (fragment: SqlFragment): Promise<number>;
  };
  /**
   * Is the database answering?
   *
   * Every engine can be asked, and none of them agree on how: Mongo
   * takes `{ ping: 1 }` on the command channel, SQL takes `SELECT 1`.
   * Without this, a health endpoint has to know which engine it is
   * talking to — which is the one place an application should not have
   * to, because a healthcheck is the thing that runs before anyone has
   * worked out what is wrong.
   *
   * Resolves on success and REJECTS on failure, so a caller can time it
   * and report the error rather than inspecting a boolean.
   */
  $ping(): Promise<void>;
  $disconnect(): Promise<void>;
  // Runtime schema apply — the in-process replacement for `forge push`. Reads
  // the active schema, emits dialect DDL, applies what's missing inside a
  // transaction. Idempotent — already-existing tables/indexes are skipped.
  // sqlite, indexeddb and postgres (2.15+, which covers PGlite — an
  // in-process database has no server for the CLI to reach). Since 2.5.1 also runs
  // a drift-apply pass: missing columns that can be safely added (nullable, or
  // have a constant default) get `ALTER TABLE … ADD COLUMN` emitted; destructive
  // drift (column drops, type changes, extra tables) is surfaced under `pending`.
  // Returns: { applied, skipped, failures, alteredColumns, pending }.
  //
  // Mongo since 2.20.5. A collection needs no DDL, so there `$migrate()` is
  // the INDEX set: the same listIndexes-diff-then-createIndex pass `forge
  // push` runs, against this db's own connection. Safe on every boot —
  // nothing is written when the live indexes already match. `applied` and
  // `skipped` hold index names; `pending` holds live indexes the schema does
  // not declare (reported, never dropped, unless `prune: true`).
  //
  //   await db.$migrate();                 // ensure declared indexes exist
  //   await db.$migrate({ dryRun: true }); // report only, write nothing
  //
  // `alter` is SQL-only; `dryRun` and `prune` are Mongo-only. `dryRun`
  // throws elsewhere (it used to be ignored, and applied the changes); use
  // `$diff()` there. The others are ignored where they do not apply.
  $migrate(opts?: {
    logger?: (line: string) => void;
    alter?: boolean;
    dryRun?: boolean;
    prune?: boolean;
  }): Promise<import('./wasm/migrate').RuntimeApplyReport>;
  // Apply the hand-written / generated `.sql` files in a migrations folder,
  // in order — the in-process `forge migrate`. Postgres, SQLite, SQL Server
  // and DuckDB run each file in its own transaction with the ledger row that
  // records it; MySQL commits DDL as it runs, so there a file is applied
  // statement by statement and recorded after its last one. Checksums catch
  // a file edited after it ran; a lock lets every instance call this at boot
  // and still apply each file exactly once. MongoDB refuses: it has no SQL.
  //
  //   await db.$migrateFiles({ dir: 'migrations' });
  $migrateFiles(
    opts?: import('./adapters/postgres/migrate-files').MigrateFilesOptions,
  ): Promise<import('./adapters/postgres/migrate-files').MigrateFilesReport>;
  // Runtime capability probe — the browser/wasm replacement for `forge doctor`.
  // On sqlite adapters (including the wasm one) returns the rich
  // BrowserDoctorReport (environment + sqlite + capabilities + notes); on
  // other adapters returns the plain adapter DoctorReport. Useful in-app for
  // rendering "what works on this device" panels.
  $doctor(): Promise<import('./adapters/types').DoctorReport | import('./wasm/browser-doctor').BrowserDoctorReport>;
  // Drift detection — the browser/wasm replacement for `forge diff`. Reads
  // the current DB shape via adapter.introspect(), diffs against the active
  // schema, returns a structured DriftReport. Works on every adapter.
  $diff(opts?: { ignore?: import('./scripts/diff-core').IgnoreSpec }): Promise<import('./scripts/diff-core').DriftReport>;
  // Query lifecycle pub/sub. Subscribe before queries run; the returned
  // function unsubscribes. Listener errors never break queries.
  $on: {
    (event: 'query', cb: (e: import('./events').QueryEvent) => void | Promise<void>): () => void;
    (event: 'error', cb: (e: import('./events').ErrorEvent) => void | Promise<void>): () => void;
  };
  $off: {
    (event: 'query', cb: (e: import('./events').QueryEvent) => void): void;
    (event: 'error', cb: (e: import('./events').ErrorEvent) => void): void;
  };
  // See a query WITHOUT running it — SQL + parameters, and with
  // `{ analyze: true }` the database's own plan.
  //
  //   await db.$explain((q) => q.user.findMany({ where: { age: { gt: 30 } } }))
  //
  // The callback may take the capturing db (preferred — it cannot execute
  // anything, so an async callback is safe), or take nothing and close
  // over the real db, which works only while the query is issued
  // synchronously. Never emits EXPLAIN ANALYZE: that runs the statement.
  $explain(
    fn: (q: ForgeDb<S>) => unknown,
    opts?: { analyze?: boolean },
  ): Promise<import('./explain').ExplainReport>;
  // Names of every model this db exposes, sorted. Reading an unregistered
  // model THROWS (see unknownModel), which is deliberate — a typo should be
  // loud. But that left no way to ask whether a model exists, so callers
  // wrapping optional models had to use try/catch. Prefer `'X' in db`, or
  // this when you need the whole list.
  readonly $models: string[];
};

const PROXY_PASSTHROUGH = new Set<PropertyKey>([
  'then', 'toJSON', 'toString', 'valueOf', 'inspect', 'constructor',
  'asymmetricMatch', '$$typeof', 'nodeType',
]);

// Everything the db proxy answers besides the registered models. `has` must
// report these too, or `'$transaction' in db` would be false on a db that
// plainly has one. The tx proxy serves a strict subset — $migrate/$doctor/
// $diff are not available mid-transaction — so it gets its own set rather
// than claiming keys whose access would throw.
const DB_HELPER_KEYS = new Set<string>([
  'adapter', '$models', '$transaction', '$runCommandRaw', '$queryRaw',
  '$executeRaw', '$ping', '$disconnect', '$migrate', '$migrateFiles', '$doctor', '$diff', '$explain',
  '$on', '$off', '$pipeline',
]);
const TX_HELPER_KEYS = new Set<string>([
  'adapter', '$models', '$transaction', '$runCommandRaw', '$queryRaw',
  '$executeRaw', '$ping', '$disconnect', '$on', '$off',
]);

// `models` may be the live global schema proxy, so neither the lookup nor the
// key listing is guaranteed side-effect free. Both are defensive: a probe for
// "does this exist" must never be the thing that throws.
function modelExists(models: Record<string, unknown>, key: string): boolean {
  try {
    return models[key] != null;
  } catch {
    return false;
  }
}

function modelNames(models: Record<string, unknown>): string[] {
  try {
    return Object.keys(models).sort();
  } catch {
    return [];
  }
}

// A missing model used to resolve to `undefined`, so the first symptom was
// `Cannot read properties of undefined (reading 'findMany')` several frames away
// from the cause. Naming the key and listing what IS active points straight at
// the real problem — usually a typo or a schema that never reached createDb.
function unknownModel(key: string, models: Record<string, unknown>): Error {
  let available = '<none>';
  try {
    available = Object.keys(models).sort().join(', ') || '<none>';
  } catch {
    available = '<no active schema>';
  }
  return new Error(
    `[forge] unknown model "${key}". Active schema exposes: ${available}. ` +
    'Pass your model map as createDb({ schema }) and check the key spelling.',
  );
}

/**
 * The Mongo `Db` a given adapter is connected to.
 *
 * The raw-command paths used to go through the module-level `dbClient`, which
 * was one connection for the whole process — so `$runCommandRaw` on a second
 * `createDb()` ran against the first one's database.
 */
function mongoDbOf(adapter: Adapter): import('mongodb').Db {
  const own = (adapter as { db?: unknown }).db as import('mongodb').Db | undefined;
  return own ?? getDefaultClient().db;
}

export async function createDb<S extends SchemaShape = SchemaMap>(
  opts: CreateDbOptions & { schema?: S },
): Promise<ForgeDb<S>> {
  // Bring-your-own-schema: activate the consumer's model map (if given) before
  // anything reads the schema. Defaults to the bundled sample otherwise.
  if (opts.schema) setActiveSchema(opts.schema);
  const { adapter, url } = await pickAndConnect(opts);
  return makeDb(adapter, url, {
    strict: opts.strict === true,
    models: opts.schema,
    ...((opts as { defaultIdType?: 'auto' | 'objectId' }).defaultIdType
      ? { defaultIdType: (opts as { defaultIdType?: 'auto' | 'objectId' }).defaultIdType }
      : {}),
  }) as unknown as ForgeDb<S>;
}

async function pickAndConnect(opts: CreateDbOptions): Promise<{ adapter: Adapter; url: string }> {
  // Injected driver path — kind comes from the driver, no URL detection.
  if ('driver' in opts && opts.driver) {
    const kind = opts.driver.kind;
    const label = opts.url ?? `${kind}:injected`;
    const adapter = instantiateAdapter(kind, opts.driver);
    await adapter.connect(label);
    return { adapter, url: label };
  }
  const url = 'url' in opts && opts.url ? opts.url : buildUrlFromStructured(opts as CreateDbOptionsStructured);
  const kind = ('type' in opts && opts.type) || detectAdapterKind(url);
  if (!kind) {
    throw new Error(
      `[forge] Could not infer adapter from URL '${redactForLog(url)}'.\n` +
      `  Pass an explicit type: createDb({ type: 'mongo' | 'postgres' | 'mysql' | 'sqlite', url })`,
    );
  }
  if ('type' in opts && opts.type && 'url' in opts && opts.url) {
    const detected = detectAdapterKind(opts.url);
    if (detected && detected !== opts.type) {
      throw new Error(
        `[forge] type='${opts.type}' but URL prefix indicates '${detected}'. ` +
        `Fix one of them before continuing.`,
      );
    }
  }
  // `pglite:` resolves to the postgres adapter, but there is no server to
  // dial — the database is a WASM module in this process. Build its driver
  // here so the URL works on its own, the way every other scheme does.
  if (/^pglite:/i.test(url)) {
    const { pgliteDriverFromUrl } = await import('./adapters/postgres/pglite-driver');
    const driver = await pgliteDriverFromUrl(url);
    const adapter = instantiateAdapter('postgres', driver);
    await adapter.connect(url);
    return { adapter, url };
  }
  const adapter = instantiateAdapter(kind);
  await adapter.connect(url);
  return { adapter, url };
}

function instantiateAdapter(kind: AdapterKind, driver?: ForgeDriver): Adapter {
  switch (kind) {
    case 'mongo':
      return new MongoAdapter(driver as import('./adapters/mongo/driver').MongoDriver | undefined);
    case 'postgres':
      return new PostgresAdapter(driver as import('./adapters/postgres/driver').PostgresDriver | undefined);
    case 'mysql':
      return new MysqlAdapter(driver as import('./adapters/mysql/driver').MysqlDriver | undefined);
    case 'sqlite':
      return new SqliteAdapter(driver as import('./adapters/sqlite/driver').SqliteDriver | undefined);
    case 'duckdb':
      return new DuckdbAdapter(driver as import('./adapters/duckdb/driver').DuckdbDriver | undefined);
    case 'mssql':
      return new MssqlAdapter(driver as import('./adapters/mssql/driver').MssqlDriver | undefined);
    case 'indexeddb': {
      // Lazy-import so server bundles that never touch IDB don't pay for the
      // adapter's browser-only globals at eval time.
      const { IndexeddbAdapter } = require('./adapters/indexeddb/adapter') as typeof import('./adapters/indexeddb/adapter');
      return new IndexeddbAdapter(driver as import('./adapters/indexeddb/driver').IdbDriver | undefined);
    }
  }
}

function buildUrlFromStructured(o: CreateDbOptionsStructured): string {
  const scheme =
    o.type === 'postgres' ? 'postgres' :
    o.type === 'mysql'    ? 'mysql'    :
    o.type === 'sqlite'   ? 'sqlite'   :
    'mongodb';
  if (o.type === 'sqlite') return `sqlite:${o.database}`;
  const auth = o.user ? `${encodeURIComponent(o.user)}${o.password ? `:${encodeURIComponent(o.password)}` : ''}@` : '';
  const port = o.port ? `:${o.port}` : '';
  const ssl = o.ssl ? '?sslmode=require' : '';
  return `${scheme}://${auth}${o.host}${port}/${o.database}${ssl}`;
}

function redactForLog(url: string): string {
  return url.replace(/(:\/\/[^:@/]+):([^@/]+)@/, '$1:****@');
}

// ─── Db handle construction ─────────────────────────────────────────────────

// Wraps an adapter method so it accepts BOTH tagged-template syntax and a
// pre-built SqlFragment.
function makeRawCaller<R>(run: (frag: SqlFragment) => Promise<R>) {
  return function (first: any, ...values: unknown[]): Promise<R> {
    // Tagged-template signature: first arg is a TemplateStringsArray, which
    // exposes a `.raw` array of strings. SqlFragments don't.
    if (Array.isArray(first) && (first as any).raw && Array.isArray((first as any).raw)) {
      return run(makeFragment(first as readonly string[], values));
    }
    if (!isSqlFragment(first)) {
      return Promise.reject(new TypeError('[forge] raw query expects a tagged template or a fragment built with forge.sql / forge.raw / forge.join'));
    }
    return run(first);
  };
}

// The subset of a pg Pool the runtime migrator needs. `connect` is absent
// on injected single-session drivers (PGlite, Neon over HTTP).
interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number }>;
  connect?(): Promise<unknown>;
}

function makeDb(
  adapter: Adapter,
  _url: string,
  runtime: { strict: boolean; models?: SchemaShape; defaultIdType?: 'auto' | 'objectId' } = { strict: false },
): ForgeDb<any> {
  const cache: Partial<Record<keyof SchemaMap, CollectionWrapper<any>>> = {};

  // Bound to THIS db rather than read from the global registry, so a process can
  // hold several connections with different schemas at once — opening a second
  // db used to move the global pointer and strand every model on the first.
  // Falls back to the live global proxy when no schema was passed to createDb.
  const models: any = runtime.models ?? schema;

  // Raw SQL on the root handle inside a $transaction callback joins it, like
  // the model calls do.
  const rawOpts = () => {
    const session = currentSession(adapter);
    return session === undefined ? undefined : { session };
  };
  const root: any = new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) return undefined;
      const key = String(prop);
      if (key === 'adapter') return adapter;
      if (key === '$transaction') return $transaction;
      if (key === '$pipeline') return $pipeline;
      if (key === '$runCommandRaw') return $runCommandRaw;
      if (key === '$queryRaw') return makeRawCaller((frag) => adapter.$queryRaw(frag, rawOpts()));
      if (key === '$executeRaw') return makeRawCaller((frag) => adapter.$executeRaw(frag, rawOpts()));
      if (key === '$ping') return $ping;
      if (key === '$disconnect') return () => adapter.close();
      if (key === '$migrate') return $migrate;
      if (key === '$migrateFiles') return $migrateFiles;
      if (key === '$doctor') return $doctor;
      if (key === '$diff') return $diff;
      if (key === '$explain') return $explain;
      if (key === '$on') return (event: any, cb: any) => adapter.emitter.on(event, cb);
      if (key === '$off') return (event: any, cb: any) => adapter.emitter.off(event, cb);
      if (key === '$models') return modelNames(models);
      const model = models[key] as ModelDef<any> | undefined;
      if (!model) throw unknownModel(key, models);
      if (!cache[key as keyof SchemaMap]) {
        // Wrapper takes the active adapter so every execute / coerce / decode /
        // cascade call dispatches through the right dialect — otherwise every
        // wrapper would silently fall back to the Mongo singleton.
        cache[key as keyof SchemaMap] = new CollectionWrapper(model, undefined, adapter, runtime.strict, runtime.defaultIdType);
      }
      // Inside a synchronous $explain() window, hand back the capturing
      // shim instead of the live wrapper, so `db.user.findMany(...)` in
      // the callback compiles rather than executes.
      if (capture) return captureWrapper(key, cache[key as keyof SchemaMap]!, capture);
      return cache[key as keyof SchemaMap];
    },
    // Without this, `'User' in db` was FALSE for a registered model — the
    // trap was never defined, so `in` fell through to the empty target. That
    // is worse than unhelpful: reading an unknown model throws, so `in` was
    // the natural way to check first, and it lied. Now it answers honestly
    // and gives callers a probe that cannot throw.
    has: (_t, prop) => {
      if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) return false;
      const key = String(prop);
      return DB_HELPER_KEYS.has(key) || modelExists(models, key);
    },
  });

  // ── $pipeline (F7) ──────────────────────────────────────────────────
  const PIPELINE_OPS = new Set(['create', 'createMany', 'update', 'updateMany', 'delete', 'deleteMany']);
  const stepBuilder: any = new Proxy({}, {
    get: (_t, model) => {
      if (typeof model === 'symbol') return undefined;
      if (!models[String(model)]) throw unknownModel(String(model), models);
      return new Proxy({}, {
        get: (_u, op) => {
          if (typeof op === 'symbol' || !PIPELINE_OPS.has(String(op))) {
            throw new Error(`[forge] $pipeline: '${String(op)}' is not a pipeline write. Use one of ${[...PIPELINE_OPS].join(', ')}.`);
          }
          return (args: any) => ({ __forgePipelineStep: true, model: String(model), op: String(op), args });
        },
      });
    },
  });
  async function $pipeline(build: (p: any) => PipelineStep[]): Promise<any[]> {
    const steps = build(stepBuilder);
    if (!Array.isArray(steps) || steps.some((st) => !st || (st as any).__forgePipelineStep !== true)) {
      throw new Error('[forge] $pipeline takes a function returning steps built from its argument: (p) => [p.order.create({...}), ...].');
    }
    if (steps.length === 0) return [];
    const wrappers = steps.map((st) => root[st.model] as CollectionWrapper<any>);
    const compiled = adapter.executePipeline && steps.length <= 100
      ? steps.map((st, i) => (wrappers[i] as any)._pipelineStep(st.op, st.args) as Parameters<NonNullable<Adapter["executePipeline"]>>[0][number] | null)
      : null;
    if (compiled && compiled.every((c: unknown) => c !== null)) {
      const raw = await adapter.executePipeline!(compiled as NonNullable<(typeof compiled)[number]>[], rawOpts());
      const out: any[] = [];
      for (let i = 0; i < steps.length; i++) {
        out.push(await (wrappers[i] as any)._pipelineResult(steps[i].op, steps[i].args, raw[i]));
      }
      return out;
    }
    // One transaction, the steps in order. update / delete answer null for no
    // match here too, as they do in the one-statement form.
    return $transaction(async () => {
      const out: any[] = [];
      for (let i = 0; i < steps.length; i++) {
        const w: any = wrappers[i];
        const { op, args } = steps[i];
        out.push(op === 'update' ? await w.updateFirst(args) : op === 'delete' ? await w.deleteFirst(args) : await w[op](args));
      }
      return out;
    });
  }

  // ── $explain ────────────────────────────────────────────────────────
  //
  // Set only for the synchronous window of a zero-arg $explain callback.
  // Single-threaded JS means nothing else can run in that window, so this
  // cannot leak into a concurrent query — but it also means the window
  // closes at the first `await`, which is why the callback that takes `q`
  // is the one to reach for.
  let capture: ExplainedQuery[] | null = null;

  // Wrapper ops whose SQL is identical to another op's. `…OrThrow` differs
  // only in what it does with an empty result, which is after the query.
  const OP_ALIAS: Record<string, string> = {
    findFirstOrThrow: 'findFirst',
    findUniqueOrThrow: 'findUnique',
  };
  // Ops with no compile equivalent. Naming them individually beats a
  // generic "not supported" — the caller learns which of the two it is.
  const NO_COMPILE: Record<string, string> = {
    groupBy: 'groupBy builds its shape across several statements',
    aggregate: 'aggregate is executed by the adapter, not compiled',
    findManyStream: 'findManyStream is a cursor, not a single statement',
    refresh: 'refresh is DDL, not a query',
    scheduleRefresh: 'scheduleRefresh is a timer, not a query',
  };

  function captureWrapper(
    modelKey: string,
    wrapper: CollectionWrapper<any>,
    sink: ExplainedQuery[],
  ): any {
    return new Proxy({}, {
      get: (_t, prop) => {
        if (typeof prop === 'symbol') return undefined;
        const op = String(prop);
        if (NO_COMPILE[op]) {
          return () => {
            throw new Error(
              `[forge] $explain() cannot compile ${modelKey}.${op}() — ` +
              `${NO_COMPILE[op]}.\n` +
              `  → explain the read it is built on, or run it and read the ` +
              `SQL from db.$on('query', …).`,
            );
          };
        }
        const compileOp = OP_ALIAS[op] ?? op;
        const api = wrapper.compile as unknown as Record<string, (a: any) => CompiledArtifact>;
        if (typeof api[compileOp] !== 'function') {
          return () => {
            throw new Error(
              `[forge] $explain(): '${op}' is not a query on ${modelKey}. ` +
              `Explainable ops: ${Object.keys(api).sort().join(', ')}.`,
            );
          };
        }
        return (args?: any) => {
          const artifact = api[compileOp]!(args ?? {});
          sink.push({
            model: modelKey,
            table: (wrapper as any).model?.collection ?? modelKey,
            op,
            artifact,
            readable:
              artifact.kind === 'sql'
                ? inlineParams(artifact.sql, artifact.params, artifact.dialect)
                : undefined,
          });
          // A resolved empty result, never a rejection: the callback's
          // return value is discarded, and a rejected promise nobody
          // awaits is an unhandled-rejection warning for doing nothing
          // wrong.
          return Promise.resolve([]);
        };
      },
      has: () => true,
    });
  }

  // A db whose models can only compile. Handed to callbacks that take an
  // argument — it holds no session and reaches no driver, so there is no
  // window during which anything could execute.
  function makeCaptureDb(sink: ExplainedQuery[]): any {
    return new Proxy({}, {
      get: (_t, prop) => {
        if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) return undefined;
        const key = String(prop);
        if (key === 'adapter') return adapter;
        if (key === '$models') return modelNames(models);
        if (key.startsWith('$')) {
          throw new Error(
            `[forge] ${key}() is not available inside $explain() — the ` +
            `capturing db compiles queries and never reaches the driver.`,
          );
        }
        const model = models[key] as ModelDef<any> | undefined;
        if (!model) throw unknownModel(key, models);
        if (!cache[key as keyof SchemaMap]) {
          cache[key as keyof SchemaMap] = new CollectionWrapper(model, undefined, adapter, runtime.strict, runtime.defaultIdType);
        }
        return captureWrapper(key, cache[key as keyof SchemaMap]!, sink);
      },
      has: (_t, prop) => {
        if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) return false;
        return modelExists(models, String(prop));
      },
    });
  }

  async function $explain(
    fn: (q: any) => unknown,
    opts?: { analyze?: boolean },
  ): Promise<ExplainReport> {
    if (typeof fn !== 'function') {
      throw new Error(
        `[forge] $explain() takes a callback: db.$explain((q) => q.user.findMany({ … })).`,
      );
    }
    const sink: ExplainedQuery[] = [];

    if (fn.length >= 1) {
      // The callback asked for the capturing db. Nothing it holds can
      // execute, so awaiting it is safe.
      await fn(makeCaptureDb(sink));
    } else {
      if (capture) {
        throw new Error('[forge] $explain() cannot be nested.');
      }
      capture = sink;
      let returned: unknown;
      try {
        // Zero-arity by definition here — the branch is chosen on fn.length.
        returned = (fn as () => unknown)();
      } finally {
        // Synchronously, before any microtask — so the window cannot
        // stay open across an await in the caller's code.
        capture = null;
      }
      if (sink.length === 0) {
        const awaited = !!returned && typeof (returned as any).then === 'function';
        throw new Error(
          `[forge] $explain() captured no query.\n` +
          (awaited
            ? `  The callback returned a promise and issued nothing synchronously. ` +
              `A zero-argument callback is only intercepted for as long as it runs ` +
              `synchronously, so any query after an 'await' RAN FOR REAL.\n`
            : `  The callback issued no query at all.\n`) +
          `  → take the capturing db instead — it cannot execute anything:\n` +
          `      db.$explain((q) => q.user.findMany({ … }))`,
        );
      }
    }

    const dialect: any = adapter.kind === 'mongo' ? 'mongo' : adapter.kind;
    const report: ExplainReport = {
      dialect,
      queries: sink,
      analyzed: false,
      toString() { return formatExplain(this); },
    };
    if (!opts?.analyze) return report;

    for (const q of sink) {
      q.plan = await fetchPlan(q);
    }
    report.analyzed = true;
    return report;
  }

  // The database's own plan. EXPLAIN only — never EXPLAIN ANALYZE, which
  // would execute the statement, and on a deleteMany that means deleting
  // the rows.
  async function fetchPlan(q: ExplainedQuery): Promise<unknown> {
    if (q.artifact.kind === 'sql') {
      const { sql, params, dialect } = q.artifact;
      const frag = fragmentFromSql(sql, params, dialect, explainPrefix(dialect));
      const rows = await adapter.$queryRaw(frag);
      // Postgres and MySQL each return one row wrapping the whole plan;
      // SQLite returns a row per step. Unwrap the first shape, keep the
      // second — a caller reading `plan` should not have to know which.
      if (rows.length === 1) {
        const only = rows[0] as Record<string, unknown>;
        const keys = Object.keys(only ?? {});
        if (keys.length === 1) {
          const v = only[keys[0]!];
          if (typeof v === 'string') {
            try { return JSON.parse(v); } catch { return v; }
          }
          return v;
        }
      }
      return rows;
    }
    // Mongo: the explain command wraps the operation it would have run.
    const a = q.artifact;
    const coll = q.table;
    let cmd: Record<string, unknown>;
    if (a.op === 'find' || a.op === 'findOne') {
      const o = (a.args.options ?? {}) as Record<string, unknown>;
      cmd = { find: coll, filter: a.args.filter ?? {} };
      for (const k of ['sort', 'limit', 'skip', 'projection'] as const) {
        if (o[k] !== undefined) cmd[k] = o[k];
      }
      if (a.op === 'findOne') cmd.limit = 1;
    } else if (a.op === 'countDocuments') {
      cmd = { count: coll, query: a.args.filter ?? {} };
    } else if (a.op === 'aggregate') {
      cmd = { aggregate: coll, pipeline: a.args.pipeline ?? [], cursor: {} };
    } else {
      throw new Error(
        `[forge] $explain({ analyze: true }) covers reads on Mongo — ` +
        `find, findOne, count and aggregate. '${a.op}' is a write, and ` +
        `explaining one means asking the server to plan a change to your ` +
        `data.\n` +
        `  → drop 'analyze' to see the command itself, which is what you ` +
        `would hand to mongosh.`,
      );
    }
    return $runCommandRaw({ explain: cmd, verbosity: 'queryPlanner' } as any);
  }

  /**
   * The array form of `$transaction`.
   *
   * It used to be `Promise.all(arg)`, which gives no atomicity whatsoever —
   * and cannot. By the time the array reaches here every element is an
   * already-running promise: `db.a.create(...)` dispatched the moment it was
   * evaluated, before `$transaction` was even called. `Promise.all` then just
   * waits for writes that already happened, independently, in no transaction.
   * A money transfer written in that shape lost atomicity silently, which is
   * the worst way to lose it.
   *
   * So the array now holds THUNKS, which have not run yet:
   *
   *   await db.$transaction([
   *     () => db.account.update({ where: { id: from }, data: { bal: { decrement: n } } }),
   *     () => db.account.update({ where: { id: to },   data: { bal: { increment: n } } }),
   *   ]);
   *
   * They run in order inside one real transaction. Note the thunks use the
   * plain `db`, not a `tx` handle: the ambient session makes that join the
   * transaction, so a thunk may equally call a repository function that knows
   * nothing about transactions. The `tx` handle is passed as an argument too,
   * for code that prefers to be explicit.
   *
   * Sequential rather than concurrent on purpose: a Mongo ClientSession
   * rejects overlapping operations, and a PG connection serialises them
   * anyway.
   */
  function runBatch(items: any[], existingTx?: ForgeDb<any>): Promise<any[]> {
    if (items.length === 0) return Promise.resolve([]);

    const notThunks = items.filter((i) => typeof i !== 'function').length;
    if (notThunks > 0) {
      return Promise.reject(new Error(
        `[forge] $transaction([...]) takes functions, not promises — ` +
        `${notThunks} of ${items.length} ` +
        `${items.length === 1 ? 'item' : 'items'} ` +
        `${notThunks === 1 ? 'was' : 'were'} already running.\n` +
        '  A query starts the moment you write it, so by the time the array ' +
        'gets here the writes have already gone to the database, each on its ' +
        'own. Nothing can wrap them afterwards — this used to be a ' +
        'Promise.all, which looked atomic and was not.\n' +
        '  Wrap each one in an arrow:\n' +
        '    await db.$transaction([\n' +
        '      () => db.a.create({ ... }),\n' +
        '      () => db.b.update({ ... }),\n' +
        '    ]);\n' +
        '  Or use the callback form, which is equivalent:\n' +
        '    await db.$transaction(async () => { ... });',
      ));
    }

    const runAll = async (tx: ForgeDb<any>) => {
      const out: any[] = [];
      for (const thunk of items) out.push(await thunk(tx));
      return out;
    };

    // Already inside a transaction — join it rather than opening a second,
    // which both Mongo and PG refuse.
    if (existingTx) return runAll(existingTx);

    return adapter.$transaction(async (session) => {
      const state = { closed: false };
      try {
        return await runWithSession(adapter, session, () => runAll(makeTx(session, state)), state);
      } finally {
        state.closed = true;
      }
    });
  }

  // Dispatches through the adapter — works for both Mongo (replica-set
  // ClientSession) and Postgres (pg PoolClient).
  //
  // The callback runs inside `runWithSession`, so anything awaited beneath it
  // — including a repository layer that never sees `tx` — joins the
  // transaction. Before that, discarding the `tx` argument meant the callback
  // body ran outside the transaction entirely while reading as though it did
  // not, and nothing rolled back.
  function $transaction(arg: any, opts?: TransactionOptions): any {
    // Already inside one. This is the common case rather than the exotic one:
    // a repository holds the ambient `db`, not a `tx` handle, so a repository
    // that opens a transaction defensively calls THIS function from inside
    // its caller's. Opening a second is refused by Postgres and by Mongo, and
    // on a driver that allows it the inner commit would publish half the
    // outer's work. So join it.
    const open = currentSession(adapter);
    if (open !== undefined) {
      const tx = makeTx(open);
      return Array.isArray(arg) ? runBatch(arg, tx) : arg(tx);
    }
    if (Array.isArray(arg)) return runBatch(arg);
    return adapter.$transaction(async (session) => {
      const state = { closed: false };
      try {
        return await runWithSession(adapter, session, () => arg(makeTx(session, state)), state);
      } finally {
        state.closed = true;
      }
    }, opts);
  }

  // Runtime DDL apply for the wasm path. Lazy-imports the migrator so the
  // mongo/pg/mysql bundles never pull in the sqlite DDL emitter.
  async function $migrate(opts?: {
    logger?: (line: string) => void;
    alter?: boolean;
    dryRun?: boolean;
    prune?: boolean;
  }) {
    // Mongo has no tables to create — a collection springs into existence on
    // first write — so "migrate" here is the index set, which is exactly what
    // `forge push` does. Until 2.20.5 this threw and pointed at the CLI, which
    // is no use to a server that wants its indexes guaranteed present before
    // it serves a request: the CLI needs a shell, its own connection, and
    // somebody to remember to run it. Applications hand-rolled a boot-time
    // createIndex loop instead, and a hand-rolled loop skips the listIndexes
    // diff, so it re-issues every index on every boot.
    if (adapter.kind === 'mongo') {
      const { applyIndexes } = await import('./adapters/mongo/apply-indexes');
      const r = await applyIndexes(mongoDbOf(adapter), {
        schema: models as Record<string, unknown>,
        logger: opts?.logger,
        dryRun: opts?.dryRun,
        prune: opts?.prune,
      });
      return {
        // An index that had to be dropped and recreated was still applied.
        applied: [...r.created, ...r.rebuilt],
        skipped: r.skipped,
        failures: r.failures,
        alteredColumns: [],
        // Live indexes the schema does not declare. Reported, never dropped,
        // unless `prune: true` — same contract as the destructive SQL drift
        // this field already carries.
        pending: r.extra.map((e) => ({
          kind: 'index' as const,
          direction: 'extra' as const,
          table: e.collection,
          detail: `index '${e.name}' in DB but not in schema`,
        })),
      };
    }
    // `dryRun` is MongoDB-only. Elsewhere it used to be ignored, so
    // `$migrate({ dryRun: true })` — "show me, change nothing" — created and
    // altered tables. It throws; `$diff()` is the read-only report there.
    if (opts?.dryRun) {
      throw new Error(
        `[forge] $migrate({ dryRun: true }) is MongoDB-only; on ${adapter.kind} it would have applied the changes. ` +
        `Use db.$diff() to see what $migrate() would do.`,
      );
    }
    if (adapter.kind === 'sqlite') {
      const { runMigrate } = await import('./wasm/migrate');
      // adapter.db is the SqliteDriver after connect; the sqlite adapter exposes
      // it as a getter so an injected wasm driver works the same as a default
      // better-sqlite3 driver.
      const driver = (adapter as unknown as { db: import('./adapters/sqlite/driver').SqliteDriver }).db;
      return runMigrate(driver, opts);
    }
    if (adapter.kind === 'indexeddb') {
      // IDB opens are idempotent when the fingerprint matches (same version
      // → no upgrade cycle at all). So the second-open pattern used here
      // is essentially a metadata check + report — cheap.
      const { runMigrate } = await import('./adapters/indexeddb/migrate');
      const url = _url ?? 'forge';
      const name = url.startsWith('idb:') ? (url.slice(4) || 'forge')
                 : url.startsWith('indexeddb:') ? (url.slice(10) || 'forge')
                 : (url || 'forge');
      return runMigrate({ name, schema: models, logger: opts?.logger }) as unknown as import('./wasm/migrate').RuntimeApplyReport;
    }
    if (adapter.kind === 'postgres') {
      // Postgres reached here only to be told to use the CLI — which is no
      // help at all when the database is PGlite: an in-process WASM
      // Postgres with no server to point `forge push` at, running in
      // StackBlitz or a browser or a serverless function where there is no
      // shell either. That is the same situation sqlite-wasm is in, and it
      // has had a runtime path since 2.4.
      //
      // No new migration logic: this is the plan/apply the CLI already
      // uses, driven from in-process instead of from a pool.
      const { buildSchemaDDL } = await import('./adapters/postgres/ddl');
      const { applyMigration } = await import('./adapters/postgres/migrate');
      const pool = (adapter as unknown as { pool: PgPoolLike }).pool;
      // A pg.Pool hands out a client per connect(). An injected driver —
      // PGlite, Neon over HTTP, anything single-session — has no connect()
      // and IS the session, so the client is the pool itself.
      const handle =
        typeof pool.connect === 'function'
          ? pool
          : {
              query: (sql: string, params?: unknown[]) => pool.query(sql, params),
              connect: async () => ({
                query: (sql: string, params?: unknown[]) => pool.query(sql, params),
              }),
            };
      const report = await applyMigration(
        handle as never,
        buildSchemaDDL(models as SchemaMap),
        opts?.logger ? { logger: opts.logger } : {},
      );
      return { ...report, alteredColumns: [], pending: [] };
    }
    throw new Error(
      `[forge] $migrate() is only supported on mongo, sqlite, postgres and ` +
      `indexeddb adapters today. For ${adapter.kind} use the CLI: 'npx forge push'.`,
    );
  }

  async function $migrateFiles(
    opts?: import('./adapters/postgres/migrate-files').MigrateFilesOptions,
  ) {
    const a = adapter as unknown as { driver?: unknown; db?: unknown };
    // The migration runners read files with node:fs / node:crypto. Loaded
    // through a path in a variable so a browser bundler (forge also runs in
    // browsers, via IndexedDB / wasm) cannot follow it: compiled to
    // CommonJS, a literal `await import('./x')` is a plain require() that
    // esbuild and Rollup chase into node built-ins and fail on.
    switch (adapter.kind) {
      case 'postgres': {
        const { applyMigrationFiles } = await loadNodeOnly<typeof import('./adapters/postgres/migrate-files')>('./adapters/postgres/migrate-files');
        return applyMigrationFiles(a.driver as import('./adapters/postgres/driver').PostgresDriver, opts);
      }
      case 'mysql': {
        const { applyMysqlMigrationFiles } = await loadNodeOnly<typeof import('./adapters/mysql/migrate-files')>('./adapters/mysql/migrate-files');
        return applyMysqlMigrationFiles(a.driver as import('./adapters/mysql/driver').MysqlDriver, opts);
      }
      case 'sqlite': {
        const { applySqliteMigrationFiles } = await loadNodeOnly<typeof import('./adapters/sqlite/migrate-files')>('./adapters/sqlite/migrate-files');
        return applySqliteMigrationFiles(a.db as import('./adapters/sqlite/driver').SqliteDriver, opts);
      }
      case 'mssql': {
        const { applyMssqlMigrationFiles } = await loadNodeOnly<typeof import('./adapters/mssql/migrate-files')>('./adapters/mssql/migrate-files');
        return applyMssqlMigrationFiles(a.driver as import('./adapters/mssql/driver').MssqlDriver, opts);
      }
      case 'duckdb': {
        const { applyDuckdbMigrationFiles } = await loadNodeOnly<typeof import('./adapters/duckdb/migrate-files')>('./adapters/duckdb/migrate-files');
        return applyDuckdbMigrationFiles(a.driver as import('./adapters/duckdb/driver').DuckdbDriver, opts);
      }
      default:
        throw new Error(
          `[forge] $migrateFiles() runs .sql migration files, and ${adapter.kind} has no SQL. ` +
          `Use $migrate() (or \`forge push\`) to sync its indexes from the schema.`,
        );
    }
  }

  // Runtime capability probe. sqlite adapter routes through the rich
  // browserDoctor (environment + extension presence + remediation notes);
  // every other adapter falls back to its own adapter.doctor() report.
  async function $doctor() {
    if (adapter.kind === 'sqlite') {
      const { browserDoctor } = await import('./wasm/browser-doctor');
      const driver = (adapter as unknown as { db: import('./adapters/sqlite/driver').SqliteDriver }).db;
      return browserDoctor(driver);
    }
    return adapter.doctor();
  }

  // Runtime drift detection — reads live DB shape, diffs against the active
  // schema. Mirrors the `forge diff` CLI; works on every adapter.
  async function $diff(opts?: { ignore?: import('./scripts/diff-core').IgnoreSpec }) {
    const { diffIntrospection } = await import('./scripts/diff-core');
    if (typeof adapter.introspect !== 'function') {
      throw new Error(
        `[forge] $diff(): adapter '${adapter.kind}' does not support introspection.`,
      );
    }
    const introspection = await adapter.introspect();
    return diffIntrospection(models as Record<string, any>, introspection, opts?.ignore ?? []);
  }

  /**
   * The cheapest "are you there" each engine offers.
   *
   * Mongo answers the `ping` admin command; every SQL dialect answers
   * `SELECT 1`. IndexedDB has no server to be unreachable, so a
   * resolved promise is the honest answer there.
   *
   * Rejects rather than returning false: the caller wants the error to
   * log, and a boolean throws it away.
   */
  async function $ping(): Promise<void> {
    if (adapter.kind === 'mongo') {
      await mongoDbOf(adapter).command({ ping: 1 });
      return;
    }
    if (adapter.kind === 'indexeddb') return;
    await adapter.$queryRaw(forgeSql.raw('SELECT 1'));
  }

  // Mongo-only — it's the BSON command channel. SQL consumers reach for
  // $queryRaw / $executeRaw instead.
  function $runCommandRaw(command: Document) {
    if (adapter.kind !== 'mongo') {
      throw new Error('[forge] $runCommandRaw is Mongo-only. Use $queryRaw on SQL adapters.');
    }
    // Join the ambient transaction like every model call does. A raw
    // command issued through the ambient `db` inside $transaction used to
    // run OUTSIDE it (only the tx handle passed the session), so a batched
    // `update` with many `$inc` statements could not be used to cut round
    // trips without silently losing atomicity (Dallio load test 2026-11-30).
    const open = currentSession(adapter);
    return mongoDbOf(adapter).command(
      coerceExtendedJSON(command),
      open !== undefined ? ({ session: open } as any) : undefined,
    );
  }

  // `state.closed`: the transaction has finished. Its connection is back in
  // the pool (or in the next transaction), so a write through a kept `tx`
  // landed outside any transaction, or inside someone else's and rolled back
  // with it. Prisma throws "Transaction already closed"; so does this.
  function makeTx(session: unknown, state?: { closed: boolean }): ForgeDb<any> {
    const txCache: Record<string, CollectionWrapper<any>> = {};
    const assertOpen = () => {
      if (state?.closed) {
        throw new Error('[forge] Transaction already closed: this tx handle was used after its $transaction committed or rolled back. Use db outside the callback.');
      }
    };
    return new Proxy({} as any, {
      get: (_t, prop) => {
        if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) return undefined;
        assertOpen();
        const key = String(prop);
        if (key === 'adapter') return adapter;
        if (key === '$transaction') {
          // Already inside one. Mongo and PG both refuse a nested
          // transaction, so this joins the open one rather than opening a
          // second — which is what a repository calling $transaction
          // defensively wants to happen.
          return (a: any, _opts?: TransactionOptions) => Array.isArray(a)
            ? runWithSession(adapter, session, () => runBatch(a, makeTx(session, state)), state)
            : runWithSession(adapter, session, () => a(makeTx(session, state)), state);
        }
        if (key === '$queryRaw')   return makeRawCaller((frag) => { assertOpen(); return adapter.$queryRaw(frag, { session }); });
        if (key === '$executeRaw') return makeRawCaller((frag) => { assertOpen(); return adapter.$executeRaw(frag, { session }); });
        if (key === '$runCommandRaw') {
          if (adapter.kind !== 'mongo') {
            return () => Promise.reject(new Error('[forge] $runCommandRaw is Mongo-only.'));
          }
          // Same extended-JSON pre-pass as the ambient path: { $oid } / { $date }
          // markers used to reach the server literally inside a transaction
          // (Dallio 2026-11-30: a batched $inc matched nothing and retried).
          return (c: any) => mongoDbOf(adapter).command(coerceExtendedJSON(c), { session: session as ClientSession });
        }
        if (key === '$ping') return $ping;
        if (key === '$disconnect') return () => adapter.close();
        if (key === '$on') return (event: any, cb: any) => adapter.emitter.on(event, cb);
        if (key === '$off') return (event: any, cb: any) => adapter.emitter.off(event, cb);
        if (key === '$models') return modelNames(models);
        const model = models[key] as ModelDef<any> | undefined;
        if (!model) throw unknownModel(key, models);
        if (!txCache[key]) {
          // Tx wrapper: same adapter, plus the opaque session from
          // adapter.$transaction (ClientSession / PoolClient / ...).
          const w = new CollectionWrapper(model, session, adapter, runtime.strict, runtime.defaultIdType);
          txCache[key] = state
            ? new Proxy(w, { get: (t, p, r) => { assertOpen(); return Reflect.get(t, p, r); } })
            : w;
        }
        return txCache[key];
      },
      has: (_t, prop) => {
        if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) return false;
        const key = String(prop);
        return TX_HELPER_KEYS.has(key) || modelExists(models, key);
      },
    });
  }

  return root as ForgeDb<any>;
}
