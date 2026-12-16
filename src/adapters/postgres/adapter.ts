import type { Adapter, AdapterCapabilities, DoctorReport, ExecOpts, TransactionOptions } from '../types';
import { isolationSql } from '../types';
import * as errorsMod from './errors';
import * as rawSql from '../../raw-sql';
import * as driverMod from './driver';
import * as wideInt from '../shared/wide-int';
import * as compileIr from './compile-from-ir';
import { ForgeEmitter } from '../../events';
import { isDriverInstalled, loadDriver } from '../missing-driver';
import {
  executePgCount,
  executePgDelete,
  executePgGroupBy,
  executePgInsert,
  executePgSelect,
  executePgUpdate,
  executePgUpdateBatch,
  executePgUpdateReturning,
  executePgUpsertMany,
  executePgPipeline,
  executePgSelectWithTotal,
  executePgGroupByElements,
  type ElementGroupSpec,
  type PgPipelineStep,
  type UpsertManyOp,
  type PgExecOpts,
  type PgPoolHandle,
} from './execute';
import { pgDriver, postgresJsDriver, type PostgresDriver, type PgQueryable } from './driver';

function postgresJsInstalled(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require.resolve('postgres');
    return true;
  } catch {
    return false;
  }
}
import { bytesForDriver } from '../../bytes';

// PostgresAdapter — drives a PostgresDriver port (driver.ts). By default it
// opens a node-postgres Pool from the URL; a pre-wrapped driver (postgres.js,
// …) can be injected via createDb({ driver }) instead.

const CAPS: AdapterCapabilities = {
  nativeCascades: true,
  nativeUpsert: true,
  nullsOrdering: true,
  jsonPath: true,
  transactionsRequireReplicaSet: false,
};

export class PostgresAdapter implements Adapter {
  readonly kind = 'postgres' as const;
  readonly capabilities = CAPS;
  readonly emitter = new ForgeEmitter();
  private _driver?: PostgresDriver;
  // The raw node-postgres Pool when we created one (default path) — kept so the
  // migration tooling, which needs pool.connect() for advisory locks, still has
  // a full pg handle via `.pool`. Undefined when a driver is injected.
  private _rawPool?: any;
  private _url?: string;

  constructor(private _injected?: PostgresDriver) {}

  async connect(url: string): Promise<void> {
    this._url = url;
    if (this._injected) {
      this._driver = this._injected;
    } else if (!isDriverInstalled('postgres').installed && postgresJsInstalled()) {
      // A project that uses postgres.js and never installed `pg` (the CLI opens
      // its own connection from the URL, so `forge migrate` used to fail there
      // with a missing-driver error). Use the driver the project already has.
      // Inside try so a browser bundler leaves it for run time (see the
      // optional-driver convention); `postgresJsInstalled()` already checked.
      let mod: any;
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        mod = require('postgres');
      } catch (err) {
        throw err;
      }
      const postgres = typeof mod === 'function' ? mod : mod.default;
      this._driver = postgresJsDriver(postgres(url, { max: 10, onnotice: () => {} }));
    } else {
      const pg = loadDriver('postgres', url);
      const pool = new pg.Pool({
        connectionString: url,
        max: 50,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 10_000,
      });
      // pgDriver attaches the 'error' listener that keeps an idle connection
      // dying from exiting the process.
      this._rawPool = pool;
      this._driver = pgDriver(pool);
    }
    // Probe now so auth/host errors surface at connect(), not first query.
    await this._driver.query('SELECT 1', []);
  }

  async close(): Promise<void> {
    if (!this._driver) return;
    await this._driver.close();
    this._driver = undefined;
  }

  async doctor(): Promise<DoctorReport> {
    const injected = !!this._injected;
    const driver = injected ? { installed: true, version: undefined } : isDriverInstalled('postgres');
    return {
      kind: 'postgres',
      driverPackage: injected ? '(injected driver)' : 'pg',
      driverInstalled: driver.installed,
      driverVersion: driver.version,
      connectionString: this._url,
      capabilities: CAPS,
      notes: [
        injected
          ? 'Custom driver injected via createDb({ driver }) — e.g. postgres.js.'
          : 'Driver: node-postgres (pg). Transactions native; cascades enforced by FK clauses.',
        'Queries route through a normalized driver port, so any Postgres client can back the adapter.',
      ],
    };
  }

  get driver(): PostgresDriver {
    if (!this._driver) throw new Error('[forge:postgres] driver accessed before connect() resolved');
    return this._driver;
  }

  // The full node-postgres Pool (with .connect()) when forge created one — used
  // by the migration tooling. Falls back to the queryable port for injected
  // drivers (which don't expose a pool/connect).
  get pool(): PgPoolHandle {
    return this._rawPool ?? (this.driver as unknown as PgPoolHandle);
  }

  private pgOpts(opts?: ExecOpts): PgExecOpts {
    return opts?.session ? { client: opts.session as PgPoolHandle } : {};
  }

  private async _track<T>(
    op: 'select' | 'count' | 'groupBy' | 'insert' | 'update' | 'delete',
    node: any,
    model: any,
    exec: () => Promise<T>,
    countRows: (r: T) => number,
    semanticOp?: ExecOpts['semanticOp'],
  ): Promise<T> {
    if (!this.emitter.hasListeners()) return exec();
    const { compileSelect, compileCount, compileGroupBy, compileInsert, compileUpdate, compileDelete } =
      compileIr;
    const artifact =
      op === 'select'  ? compileSelect(node, model)  :
      op === 'count'   ? compileCount(node, model)   :
      op === 'groupBy' ? compileGroupBy(node, model) :
      op === 'insert'  ? compileInsert(node, model)  :
      op === 'update'  ? compileUpdate(node, model)  :
                         compileDelete(node, model);
    return this.emitter.track(
      { adapter: 'postgres', model: node.model ?? '', op, sql: artifact.sql, params: artifact.params, ...(semanticOp ? { semanticOp } : {}) },
      exec, countRows,
    );
  }

  executeSelect(node: any, model: any, opts?: ExecOpts) {
    // Plan the includes before the statement is logged, so the SQL an event
    // reports is the SQL that runs.
    node = compileIr.planPgIncludes(node, model);
    return this._track('select', node, model,
      () => executePgSelect(this.handle(opts), node, model, this.pgOpts(opts)),
      (r) => r.length);
  }
  executeCount(node: any, model: any, opts?: ExecOpts) {
    return this._track('count', node, model,
      () => executePgCount(this.handle(opts), node, model, this.pgOpts(opts)),
      () => 1);
  }
  executeInsert(node: any, model: any, opts?: ExecOpts) {
    return this._track('insert', node, model,
      () => executePgInsert(this.handle(opts), node, model, this.pgOpts(opts)),
      (r) => r.count);
  }
  executeUpdate(node: any, model: any, opts?: ExecOpts) {
    return this._track('update', node, model,
      () => executePgUpdate(this.handle(opts), node, model, this.pgOpts(opts)),
      (r) => r.count, opts?.semanticOp);
  }
  // ── One-statement shapes (query audit F2, F3, F5, F7, F8) ──────────
  /** The wrapper sends updateEach here only for items on different rows (one snapshot). */
  readonly updateBatchNeedsDisjointRows = true;
  executeUpdateBatch(nodes: any[], model: any, opts?: ExecOpts) {
    return this._trackJoined('update', nodes[0]?.model ?? '', `(${nodes.length} updates, one statement)`,
      () => executePgUpdateBatch(this.handle(opts), nodes, model, this.pgOpts(opts),
        (fn) => this.$transaction((session) => fn(session as PgPoolHandle))), (r) => r.count);
  }
  executeUpdateReturning(node: any, model: any, opts?: ExecOpts) {
    return this._track('update', node, model,
      () => executePgUpdateReturning(this.handle(opts), node, model, this.pgOpts(opts)), (r) => r.length);
  }
  executeUpsertMany(node: any, model: any, on: string[], update: Record<string, UpsertManyOp>, opts?: ExecOpts) {
    return this._track('insert', node, model,
      () => executePgUpsertMany(this.handle(opts), node, model, on, update, this.pgOpts(opts)), (r) => r.count);
  }
  executePipeline(steps: PgPipelineStep[], opts?: ExecOpts) {
    return this._trackJoined('update', steps.map((s) => s.node?.model).join('+'), `(${steps.length} writes, one statement)`,
      () => executePgPipeline(this.handle(opts), steps, this.pgOpts(opts)), (r) => r.length);
  }
  executeSelectWithTotal(node: any, countNode: any, model: any, opts?: ExecOpts) {
    return this._track('select', node, model,
      () => executePgSelectWithTotal(this.handle(opts), node, countNode, model, this.pgOpts(opts)), (r) => r.rows.length);
  }
  executeGroupByElements(node: any, spec: ElementGroupSpec, model: any, opts?: ExecOpts) {
    return this._track('select', node, model,
      () => executePgGroupByElements(this.handle(opts), node, spec, model, this.pgOpts(opts)), (r) => r.length);
  }
  private _trackJoined<T>(op: 'update', model: string, sql: string, exec: () => Promise<T>, countRows: (r: T) => number): Promise<T> {
    if (!this.emitter.hasListeners()) return exec();
    return this.emitter.track({ adapter: 'postgres', model, op, sql, params: [] }, exec, countRows);
  }

  executeDelete(node: any, model: any, opts?: ExecOpts) {
    return this._track('delete', node, model,
      () => executePgDelete(this.handle(opts), node, model, this.pgOpts(opts)),
      (r) => r.count);
  }
  executeGroupBy(node: any, model: any, opts?: ExecOpts) {
    return this._track('groupBy', node, model,
      () => executePgGroupBy(this.handle(opts), node, model, this.pgOpts(opts)),
      (r) => r.length);
  }

  // The queryable the executor should use: the txn session if present, else the
  // driver itself (both implement `query`).
  private handle(opts?: ExecOpts): PgPoolHandle {
    return (opts?.session as PgPoolHandle | undefined) ?? (this.driver as unknown as PgPoolHandle);
  }

  async *streamSelect(node: any, model: any, _opts?: ExecOpts): AsyncIterable<any> {
    const { compileSelect } = compileIr;
    const a = compileSelect(node, model);
    const { decodeWideIntegers } = wideInt;
    if (this.driver.stream) {
      for await (const r of this.driver.stream(a.sql, a.params)) yield decodeWideIntegers(model, r);
    } else {
      const { rows } = await this.driver.query(a.sql, a.params);
      for (const r of rows) yield decodeWideIntegers(model, r);
    }
  }

  async *streamSelectBatches(node: any, model: any, opts?: ExecOpts & { batchSize?: number }): AsyncIterable<any[]> {
    const { compileSelect } = compileIr;
    const { decodeWideIntegerRows } = wideInt;
    const a = compileSelect(node, model);
    const size = opts?.batchSize ?? 1000;
    const session = opts?.session as { query?: (s: string, p?: unknown[]) => Promise<{ rows: any[] }> } | undefined;
    if (session?.query) {
      const { cursorBatches } = driverMod;
      for await (const rows of cursorBatches(session as any, a.sql, a.params, size)) yield decodeWideIntegerRows(model, rows);
      return;
    }
    if (this.driver.streamBatches) {
      for await (const rows of this.driver.streamBatches(a.sql, a.params, size)) yield decodeWideIntegerRows(model, rows);
      return;
    }
    if (this.driver.stream) {
      let buf: any[] = [];
      for await (const r of this.driver.stream(a.sql, a.params)) {
        buf.push(r);
        if (buf.length >= size) { yield decodeWideIntegerRows(model, buf); buf = []; }
      }
      if (buf.length) yield decodeWideIntegerRows(model, buf);
      return;
    }
    const { rows } = await this.driver.query(a.sql, a.params);
    for (let i = 0; i < rows.length; i += size) yield decodeWideIntegerRows(model, rows.slice(i, i + size));
  }

  async applyProjectionAndHydration(): Promise<void> {
    // No-op: executePgSelect applies projection/hydration inline.
  }

  // jsonb / embed / json columns: pg expects a string for parameterised inserts.
  coerceInbound(model: any, data: any, _opts?: { forCreate?: boolean }) {
    if (!data || typeof data !== 'object') return data;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      const field = model?.fields?.[k];
      if (field?.kind === 'bytes' && v != null) {
        out[k] = bytesForDriver(model?.collection ?? '?', k, field.maxBytes, v);
      } else if (field && (field.kind === 'json' || field.kind === 'embed' || field.kind === 'embedMany')
          && v != null && typeof v === 'object' && !rawSql.isSqlFragment(v)) {
        // postgres.js serialises json/jsonb parameters itself; see PostgresDriver.jsonParams.
        out[k] = this._driver?.jsonParams === 'value' ? v : JSON.stringify(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  decodeOutbound(_model: any, row: any) {
    // pg's type parsers already give proper JS types. Note: numeric returns as string.
    return row;
  }

  // CONCURRENTLY needs a unique index on the matview, so it's opt-in.
  async refreshView(model: any, opts?: ExecOpts & { concurrently?: boolean }): Promise<void> {
    const q = `"${String(model.collection).replace(/"/g, '""')}"`;
    const concurrently = opts?.concurrently ? 'CONCURRENTLY ' : '';
    await this.handle(opts).query(`REFRESH MATERIALIZED VIEW ${concurrently}${q}`, []);
  }

  async introspect(): Promise<import('../types').DbIntrospection> {
    const { introspectPg } = await import('./introspect');
    return introspectPg(this.driver as unknown as PgPoolHandle);
  }

  async $queryRaw(fragment: import('../../raw-sql').SqlFragment, opts?: ExecOpts): Promise<any[]> {
    const { compileSqlFragment } = rawSql;
    const { sql, params } = compileSqlFragment(fragment, 'postgres');
    const { withPgErrors } = errorsMod;
    const { rows } = await withPgErrors(() => this.handle(opts).query(sql, params));
    return rows;
  }

  async $executeRaw(fragment: import('../../raw-sql').SqlFragment, opts?: ExecOpts): Promise<number> {
    const { compileSqlFragment } = rawSql;
    const { sql, params } = compileSqlFragment(fragment, 'postgres');
    const { withPgErrors } = errorsMod;
    const { rowCount } = await withPgErrors(() => this.handle(opts).query(sql, params));
    return rowCount ?? 0;
  }

  // Driver owns the transaction model (pg PoolClient / postgres.js sql.begin);
  // the session it yields is threaded back via ExecOpts.session.
  async $transaction<T>(fn: (session: unknown) => Promise<T>, opts?: TransactionOptions): Promise<T> {
    const level = isolationSql(opts);
    return this.driver.transaction((session: PgQueryable) => fn(session), level ? `ISOLATION LEVEL ${level}` : undefined);
  }
}
