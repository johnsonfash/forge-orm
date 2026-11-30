import { clearDefaultClient, DatabaseClient, setDefaultClient } from './client';
import * as compileIr from './compile-from-ir';
import type { Adapter, AdapterCapabilities, DoctorReport, ExecOpts } from '../types';
import { ForgeEmitter } from '../../events';
import { isDriverInstalled } from '../missing-driver';
import {
  applyProjectionAndHydration as applyMongoProjectionAndHydration,
  executeCount,
  executeDelete,
  executeGroupBy,
  executeInsert,
  executeSelect,
  executeUpdate,
  executeUpdateBatch,
  executeSelectWithChildPresence,
} from './execute';
import { coerceCreatePayload, decodeRow } from './coerce';
import { applyCascadesForDelete as mongoCascade } from './cascade';
import type { ClientSession } from 'mongodb';

// Concrete Adapter wrapping dbClient + executor free functions + coerce/cascade
// helpers, so CollectionWrapper can dispatch through `this.adapter` uniformly
// across Mongo and Postgres.

const CAPS: AdapterCapabilities = {
  nativeCascades: false,
  nativeUpsert: true,
  nullsOrdering: false,
  jsonPath: true,
  transactionsRequireReplicaSet: true,
};

export class MongoAdapter implements Adapter {
  readonly kind = 'mongo' as const;
  readonly capabilities = CAPS;
  readonly emitter = new ForgeEmitter();
  private _url?: string;
  // This adapter's OWN connection. Sharing one across every createDb() meant
  // a second database silently reused the first one's connection.
  private readonly _client = new DatabaseClient();

  constructor(private _injected?: import('./driver').MongoDriver) {}

  /** The `Db` this adapter is connected to. Throws before connect() resolves. */
  get db(): import('mongodb').Db {
    return this._client.db;
  }

  get mongoClient(): import('mongodb').MongoClient {
    return this._client.client;
  }

  private _canTransact?: Promise<boolean>;

  /** Transactions need a replica set or a mongos; a standalone has none. Asked once. */
  supportsTransactions(): Promise<boolean> {
    return (this._canTransact ??= (async () => {
      try {
        const h: any = await this._client.db.admin().command({ hello: 1 });
        return !!(h?.setName || h?.msg === 'isdbgrid');
      } catch {
        return false;
      }
    })());
  }

  async connect(url: string): Promise<void> {
    this._url = url;
    // The first adapter also becomes the process default, so the exported
    // `dbClient` keeps working for the single-database case.
    setDefaultClient(this._client);
    if (this._injected) {
      await this._client.adopt(this._injected.client, this._injected.dbName);
      return;
    }
    if (!process.env.DATABASE_URL) process.env.DATABASE_URL = url;
    await this._client.connect(url);
  }

  async close(): Promise<void> {
    await this._client.close();
    clearDefaultClient(this._client);
  }

  async doctor(): Promise<DoctorReport> {
    const driver = isDriverInstalled('mongo');
    return {
      kind: 'mongo',
      driverPackage: 'mongodb',
      driverInstalled: driver.installed,
      driverVersion: driver.version,
      connectionString: this._url,
      capabilities: CAPS,
      notes: [
        'Transactions require a replica set or mongos. Single-node instances throw on $transaction.',
        'Cascades enforced by the JS cascade walker, not the DB engine.',
      ],
    };
  }

  // Every executor call goes through here, which is why `db` is threaded in
  // at this one point rather than at nine call sites.
  private mongoOpts(opts?: ExecOpts): { session?: ClientSession; db: import('mongodb').Db } {
    return {
      ...(opts?.session ? { session: opts.session as ClientSession } : {}),
      db: this._client.db,
    };
  }

  private _track<T>(
    op: 'select' | 'count' | 'groupBy' | 'insert' | 'update' | 'delete',
    node: any,
    exec: () => Promise<T>,
    countRows: (r: T) => number,
    semanticOp?: ExecOpts['semanticOp'],
  ): Promise<T> {
    if (!this.emitter.hasListeners()) return exec();
    // Mongo has no SQL — describe the op for the event payload as
    // "<collection>.<op>"; surface the IR node as `params`.
    const collection = (node as any).model ?? '';
    return this.emitter.track(
      { adapter: 'mongo', model: collection, op, sql: `${collection}.${op}`, params: { node }, ...(semanticOp ? { semanticOp } : {}) },
      exec, countRows);
  }

  executeSelect(node: any, model: any, opts?: ExecOpts) {
    return this._track('select', node,
      () => executeSelect(node, model, this.mongoOpts(opts)),
      (r) => r.length);
  }
  executeCount(node: any, model: any, opts?: ExecOpts) {
    return this._track('count', node,
      () => executeCount(node, model, this.mongoOpts(opts)),
      () => 1);
  }
  executeInsert(node: any, model: any, opts?: ExecOpts) {
    return this._track('insert', node,
      () => executeInsert(node, model, this.mongoOpts(opts)),
      (r) => r.count);
  }
  executeUpdate(node: any, model: any, opts?: ExecOpts) {
    return this._track('update', node,
      () => executeUpdate(node, model, this.mongoOpts(opts)),
      (r) => r.count, opts?.semanticOp);
  }
  executeUpdateBatch(nodes: any[], model: any, opts?: ExecOpts) {
    return this._track('update', { model: nodes[0]?.model, batch: nodes },
      () => executeUpdateBatch(nodes, model, this.mongoOpts(opts)),
      (r) => r.count);
  }
  executeDelete(node: any, model: any, opts?: ExecOpts) {
    return this._track('delete', node,
      () => executeDelete(node, model, this.mongoOpts(opts)),
      (r) => r.count);
  }
  executeGroupBy(node: any, model: any, opts?: ExecOpts) {
    return this._track('groupBy', node,
      () => executeGroupBy(node, model, this.mongoOpts(opts)),
      (r) => r.length);
  }

  selectWithChildPresence(
    node: any, model: any,
    probes: Array<{ collection: string; on: string; refs: string; scope?: string }>,
    opts?: ExecOpts,
  ) {
    return executeSelectWithChildPresence(node, model, probes, this.mongoOpts(opts));
  }

  // Native streaming via Mongo's cursor.stream(): compile the IR SelectNode
  // into a cursor and yield each document, decoded via the row decoder.
  async *streamSelect(node: any, model: any, opts?: ExecOpts): AsyncIterable<any> {
    const { compileSelect } = compileIr;
    const a: any = compileSelect(node, model);
    const coll = this._client.db.collection(model.collection);
    const cursor = coll.find(a.args.filter, {
      ...a.args.options,
      session: this.mongoOpts(opts).session,
    });
    for await (const raw of cursor.stream()) {
      yield decodeRow(model, raw);
    }
  }
  async *streamSelectBatches(node: any, model: any, opts?: ExecOpts & { batchSize?: number }): AsyncIterable<any[]> {
    const { compileSelect } = compileIr;
    const a: any = compileSelect(node, model);
    const cursor = this._client.db.collection(model.collection).find(a.args.filter, {
      ...a.args.options,
      session: this.mongoOpts(opts).session,
      // Without a chunkSize the server's own batching applies (101 documents,
      // then up to 16 MiB per getMore), which is bounded and takes far fewer
      // round trips than a fixed 1000.
      ...(opts?.batchSize ? { batchSize: opts.batchSize } : {}),
    });
    try {
      // hasNext() fetches the next server batch when the buffer is empty;
      // the buffer is then taken whole instead of one awaited doc at a time.
      while (await cursor.hasNext()) {
        const docs = cursor.readBufferedDocuments();
        for (let i = 0; i < docs.length; i++) docs[i] = decodeRow(model, docs[i]);
        yield docs;
      }
    } finally {
      await cursor.close().catch(() => {});
    }
  }

  applyProjectionAndHydration(rows: any[], model: any, node: any, opts?: ExecOpts) {
    return applyMongoProjectionAndHydration(rows, model, node, this.mongoOpts(opts));
  }

  $transaction<T>(fn: (session: unknown) => Promise<T>): Promise<T> {
    // Mongo requires a replica set or mongos for $transaction. Throws there
    // are surfaced verbatim — matches Prisma's behaviour.
    return this._client.transaction(async (session) => fn(session));
  }

  coerceInbound(model: any, data: any, _opts?: { forCreate?: boolean }) {
    // The Mongo helper applies create defaults (now() / autoId) and does
    // id↔_id remap. Update paths pre-filter to scalar-only data; in either
    // case the helper produces a driver-ready document.
    return coerceCreatePayload(model, data);
  }

  decodeOutbound(model: any, row: any) {
    if (row == null) return row;
    return decodeRow(model, row);
  }

  applyCascadesForDelete(model: any, docs: any[], _opts?: ExecOpts): Promise<void> {
    return mongoCascade(model, docs, undefined, this._client.db);
  }

  // A Mongo "matview" is a normal collection populated by an aggregation
  // pipeline whose final stage is $merge or $out into that collection.
  // refresh() re-runs the pipeline.
  async refreshView(model: any, _opts?: ExecOpts): Promise<void> {
    const view = model?.view;
    const pipeline: any[] = Array.isArray(view?.pipeline) ? view.pipeline : [];
    const source = view?.sourceCollection;
    if (!source) {
      throw new Error(`[forge:mongo] materialised view '${model?.collection}' needs a sourceCollection to refresh`);
    }
    const hasOutStage = pipeline.some((s) => s && (s.$merge || s.$out));
    const full = hasOutStage ? pipeline : [...pipeline, { $out: model.collection }];
    await this._client.db.collection(source).aggregate(full).toArray();
  }

  // Introspection: collections + their indexes. Mongo is schemaless, so there
  // are no columns/FKs to diff — collection + index level only.
  async introspect(): Promise<import('../types').DbIntrospection> {
    const colls = await this._client.db.listCollections().toArray();
    const tables = [] as import('../types').IntrospectedTable[];
    const views = [] as { name: string; materialised?: boolean }[];
    for (const c of colls as any[]) {
      if (c.type === 'view') { views.push({ name: c.name, materialised: false }); continue; }
      const idxs = await this._client.db.collection(c.name).indexes().catch(() => [] as any[]);
      tables.push({
        name: c.name,
        columns: [],
        foreignKeys: [],
        indexes: (idxs as any[]).map((i) => ({
          name: i.name,
          columns: Object.keys(i.key ?? {}),
          unique: i.unique === true,
          // Carry the 2.1/2.2 fields back so the drift comparator can see
          // changes to partial filters, collation, wildcard projections,
          // and the per-key direction tokens (1, -1, 'text', '2dsphere',
          // '2d', 'hashed'). When listIndexes doesn't echo a field back,
          // we leave it undefined and diff treats it as "not declared".
          //
          // TTL joined them in 2.20.5. Before that a declared
          // expireAfterSeconds was pushed but never read back, so a changed
          // retention window — or a TTL that had gone missing entirely —
          // was drift `forge diff` could not see.
          expireAfterSeconds: i.expireAfterSeconds,
          partialFilterExpression: i.partialFilterExpression,
          collation: i.collation,
          wildcardProjection: i.wildcardProjection,
          keySpec: i.key ?? undefined,
        })),
      });
    }
    return { kind: 'mongo', tables, views };
  }

  // Mongo doesn't speak SQL — its raw channel is the aggregation pipeline
  // (db.<model>.aggregate) or $runCommandRaw on the ForgeDb handle. Throwing
  // here matches Prisma's behavior on its Mongo connector.
  $queryRaw(_fragment: import('../../raw-sql').SqlFragment, _opts?: ExecOpts): Promise<any[]> {
    return Promise.reject(new Error(
      '[forge] $queryRaw is SQL-only. For Mongo, use db.<model>.aggregate({ pipeline }) ' +
      'or db.$runCommandRaw(command).',
    ));
  }

  $executeRaw(_fragment: import('../../raw-sql').SqlFragment, _opts?: ExecOpts): Promise<number> {
    return Promise.reject(new Error(
      '[forge] $executeRaw is SQL-only. For Mongo, use db.$runCommandRaw(command).',
    ));
  }
}

// Lazily-built singleton used by CollectionWrapper when no explicit adapter
// is passed.
let _defaultMongoAdapter: MongoAdapter | undefined;
export function getDefaultMongoAdapter(): MongoAdapter {
  if (!_defaultMongoAdapter) _defaultMongoAdapter = new MongoAdapter();
  return _defaultMongoAdapter;
}
