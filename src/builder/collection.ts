import { refuseSqlValues } from '../raw-sql';
import type { ClientSession, Collection, Document } from 'mongodb';
import { assertKnownArgs, FIND_ARGS } from '../ir/build/paging';
import { checkCreateRow, withDateValues } from '../ir/build/value-check';
import { objectIdHex } from '../object-id';
import { uuidv7 } from '../uuidv7';
// Use the WebCrypto global — present in browsers, Node 16+, Deno, Bun, Workers.
// Falls back to a Math.random v4 layout only if WebCrypto is missing entirely
// (which is exotic — older Node without --experimental-global-webcrypto). The
// fallback is NOT cryptographically secure; in those environments install a
// polyfill or upgrade to Node 16+.
const randomUUID = (): string => {
  const c: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined =
    (globalThis as { crypto?: typeof globalThis.crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  let s = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else if (i === 19) s += ((Math.random() * 4) | 0 | 8).toString(16);
    else s += ((Math.random() * 16) | 0).toString(16);
  }
  return s;
};
import { getDefaultClient } from '../adapters/mongo/client';
import {
  CreateInput,
  CursorInput,
  Field,
  IncludeInputFor,
  NoBothSelectInclude,
  OrderByInput,
  RelationInfo,
  Resolve,
  SelectInputFor,
  TypedModel,
  UpdateInput,
  WhereInput,
} from '../schema/core';
import { schema, SchemaMap } from '../schema';
import { ModelDef, RelationDef } from '../schema/types';
import { coerceExtendedJSON } from '../adapters/mongo/coerce';
import { DbKnownError, notFoundError } from '../adapters/mongo/errors';
import { buildMongoCompileApi } from '../adapters/mongo/compile';
import { buildPostgresCompileApi } from '../adapters/postgres/compile';
import { buildMysqlCompileApi } from '../adapters/mysql/compile';
import { buildSqliteCompileApi } from '../adapters/sqlite/compile';
import { buildDuckdbCompileApi } from '../adapters/duckdb/compile';
import { buildMssqlCompileApi } from '../adapters/mssql/compile';
import type { CompileApi, MongoCompileApi, SQLCompileApi } from '../compile';
import { buildCount, buildDelete, buildGroupBy, buildInsert, buildProjection, buildSelect, buildUpdate, buildUpdateData, type RowLockOption } from '../ir/build';
import { CREATED_FLAG, type RowLockSpec, type UpdateNode } from '../ir/types';
import { rowLockSql, rowLockUnsupported } from '../adapters/row-lock';
import { applyListEdits } from '../ir/list-items';
import { buildOrderBy } from '../ir/build/orderby';
import { compositeUnique, declaredUniqueSets } from '../ir/build/where';
import type { UpdateDataFragment } from '../ir/build/data';
import { stripKeys, withJoinKeys } from '../ir/hydrate-many';
import type { Adapter } from '../adapters/types';
import { getDefaultMongoAdapter } from '../adapters/mongo/adapter';
import { currentSession } from '../session-context';
import { getActiveSchema } from '../schema/active';
import { applyCascades, cascadeKeyFields, cascadeProbes, hasCascadeWork } from './cascade';
import { runAtomic } from './atomic';
import type { AggregateArgs, AggregateResult, CheckAggs, GroupByArgs, GroupByResult } from './group-types';

type ResolvedRow<F extends Record<string, Field<any, any>>> = {
  [K in keyof F]: F[K] extends Field<infer T, any> ? T : never;
};

// CollectionWrapper — Prisma-shape API over a Mongo collection.
interface NestedSpec {
  rel: RelationDef;
  op:
    | 'create' | 'createMany' | 'connect' | 'connectOrCreate'
    | 'disconnect' | 'set' | 'delete' | 'deleteMany'
    | 'update' | 'updateMany' | 'upsert';
  data: any;
}

// Threading the schema-map type `SM` lets include/select resolve relation
// TARGETS against whichever schema this wrapper belongs to, so a custom consumer
// schema gets full nested typing.
type Find1<
  F extends Record<string, Field<any, any>>,
  R extends Record<string, RelationInfo>,
  Args,
  SM extends Record<string, TypedModel<any, any>>,
> = Resolve<F, R, Args, SM>;
type ICreate<F extends Record<string, Field<any, any>>, R extends Record<string, RelationInfo>> = CreateInput<F, R>;
type IUpdate<F extends Record<string, Field<any, any>>, R extends Record<string, RelationInfo>> = UpdateInput<F, R>;
type ISelect<
  F extends Record<string, Field<any, any>>,
  R extends Record<string, RelationInfo>,
  SM extends Record<string, TypedModel<any, any>>,
> = SelectInputFor<F, R, SM>;
type IInclude<
  R extends Record<string, RelationInfo>,
  SM extends Record<string, TypedModel<any, any>>,
> = IncludeInputFor<R, SM>;

export class CollectionWrapper<
  F extends Record<string, Field<any, any>> = any,
  R extends Record<string, RelationInfo> = Record<string, RelationInfo>,
  SM extends Record<string, TypedModel<any, any>> = SchemaMap,
> {
  private _collection?: Collection<Document>;
  private _compileApi?: CompileApi;
  // Defaults to the lazily-built Mongo singleton so the default Mongo path works
  // without surgery. createDb() injects the active adapter explicitly for
  // Postgres / MySQL / SQLite.
  constructor(
    public model: ModelDef<any>,
    private _session?: unknown,
    private _adapter?: Adapter,
    private _strict: boolean = false,
    /*
     * The shape to mint for an auto id when the FIELD does not say.
     *
     * Set once on `createDb({ defaultIdType: 'objectId' })` so a schema
     * with hundreds of models does not have to repeat it on every
     * `f.id()` — and, more to the point, so a model added later cannot
     * quietly get the other shape. A field's own `idType` still wins.
     */
    private _defaultIdType?: 'auto' | 'objectId',
  ) {}

  protected get adapter(): Adapter {
    return this._adapter ?? getDefaultMongoAdapter();
  }

  // Strict mode rejects any `where` key that isn't a real field, a known
  // synthetic composite-unique key, a relation name, or a recognised
  // logical/structural operator — closing the `[key: string]: any` escape hatch
  // on WhereInput so typos surface instead of silently matching nothing.
  private static readonly _whereOps = new Set([
    'AND', 'OR', 'NOT', '_withDeleted',
  ]);
  // Synthetic composite-unique keys mirror Prisma: ['a','b'] → 'a_b'.
  // Cached per ModelDef (static WeakMap) so relation-target lookups share it.
  private _allowedWhereKeys(): Set<string> {
    return CollectionWrapper._allowedKeysFor(this.model);
  }
  private _assertStrictWhere(where: any): void {
    if (!where || typeof where !== 'object') return;
    if (this._strict) {
      this._assertStrictWhereOn(this.model, where, this._allowedWhereKeys());
      return;
    }
    // Not strict: an unknown key still matches nothing, silently. Outside
    // production say so once per mistake, so a cast or a dynamic filter that
    // slipped past the types does not cost an afternoon. strict: true throws.
    if (CollectionWrapper._warnsLooseKeys()) {
      try {
        this._assertStrictWhereOn(this.model, where, this._allowedWhereKeys());
      } catch (e: any) {
        const msg = String(e?.message ?? e).split('\n')[0].replace('[forge:strict]', '[forge]');
        if (!CollectionWrapper._warned.has(msg)) {
          CollectionWrapper._warned.add(msg);
          console.warn(`${msg} — it matches no row. Pass createDb({ strict: true }) to make this an error.`);
        }
      }
    }
  }

  private static readonly _warned = new Set<string>();
  private static _warnsLooseKeys(): boolean {
    const env = typeof process !== 'undefined' ? process.env?.NODE_ENV : undefined;
    return env !== 'production';
  }

  // Recursive strict check. The old version only looked at the top level, so
  // `{ AND: [{ bogusField: 1 }] }` sailed through and silently matched
  // nothing — the same typo one level down that strict mode exists to catch.
  private _assertStrictWhereOn(model: ModelDef<any>, where: any, allowed: Set<string>): void {
    const relations = model.relations();
    for (const key of Object.keys(where)) {
      const value = where[key];
      if (key === 'AND' || key === 'OR' || key === 'NOT') {
        const arr = Array.isArray(value) ? value : [value];
        for (const w of arr) {
          if (w && typeof w === 'object') this._assertStrictWhereOn(model, w, allowed);
        }
        continue;
      }
      if (allowed.has(key)) {
        // Relation filter — recurse into its modes against the TARGET model,
        // so `{ author: { is: { bogus: 1 } } }` is caught too.
        const rel = relations[key];
        if (rel && value && typeof value === 'object') {
          const target: any = (schema as any)?.[rel.target];
          if (target?.fields) {
            const targetAllowed = CollectionWrapper._allowedKeysFor(target);
            for (const mode of ['is', 'isNot', 'some', 'every', 'none'] as const) {
              const nested = (value as any)[mode];
              if (nested && typeof nested === 'object') {
                this._assertStrictWhereOn(target, nested, targetAllowed);
              }
            }
          }
        }
        continue;
      }
      // Dotted path into a container column — `address.city`, `meta.stats.views`.
      // Runtime supports these (compiled as a jsonPath leaf), so strict mode
      // must not reject them. For embeds the first segment is validated
      // against the embed's declared fields; json columns accept any path.
      if (key.includes('.')) {
        const head = key.slice(0, key.indexOf('.'));
        const fdef: any = model.fields?.[head];
        const kind = fdef?.kind;
        if (kind === 'json' || kind === 'stringArray' || kind === 'intArray') continue;
        if (kind === 'embed' || kind === 'embedMany') {
          const sub = key.slice(key.indexOf('.') + 1).split('.')[0].replace(/\[\d+\]/g, '');
          const embedFields = fdef.embedOf?.()?.fields;
          if (embedFields && !(sub in embedFields)) {
            throw new Error(
              `[forge:strict] unknown embed field '${sub}' in where key '${key}' on ` +
              `'${model.collection}'. Fields of '${head}': ${Object.keys(embedFields).join(', ')}.`,
            );
          }
          continue;
        }
      }
      throw new Error(
        `[forge:strict] unknown where key '${key}' on '${model.collection}'.\n` +
        `  Known fields: ${Object.keys(model.fields).join(', ')}.\n` +
        `  (strict mode is on — disable with createDb({ strict: false }) to allow loose keys.)`,
      );
    }
  }

  private static readonly _allowedKeysCache = new WeakMap<object, Set<string>>();
  private static _allowedKeysFor(model: ModelDef<any>): Set<string> {
    const hit = CollectionWrapper._allowedKeysCache.get(model as object);
    if (hit) return hit;
    const keys = new Set<string>(CollectionWrapper._whereOps);
    for (const fieldName of Object.keys(model.fields)) keys.add(fieldName);
    for (const rel of Object.keys(model.relations())) keys.add(rel);
    for (const cols of declaredUniqueSets(model)) keys.add(cols.join('_'));
    CollectionWrapper._allowedKeysCache.set(model as object, keys);
    return keys;
  }

  // Returns a session-bound wrapper for use inside $transaction(callback). The
  // adapter's session type (Mongo: ClientSession, PG: PoolClient) flows through
  // opaquely via _session.
  withSession(session: unknown): CollectionWrapper<F, R, SM> {
    return new CollectionWrapper<F, R, SM>(this.model, session, this._adapter, this._strict, this._defaultIdType);
  }

  private _bound(session: unknown): CollectionWrapper<F, R, SM> {
    return session === undefined || session === this._session ? this : this.withSession(session);
  }

  // A wrapper for a related model on the same connection, session and id
  // policy as this one.
  private _wrapperFor(target: ModelDef<any>): CollectionWrapper<any> {
    return new CollectionWrapper(target, this._session, this._adapter, this._strict, this._defaultIdType);
  }

  // Compile namespace — same arg shape as the execute methods, but returns a
  // typed artifact instead of executing (for forwarding to a manually managed
  // driver, generating migration/seed scripts, debugging, replay/audit). Per-
  // adapter dispatch: Mongo returns MongoArtifact, SQL dialects return
  // SQLArtifact with the matching `dialect` field. Each adapter's IR-stage
  // emitter handles its own placeholder syntax + quoting.
  get compile(): CompileApi {
    if (!this._compileApi) {
      const kind = this._adapter?.kind;
      switch (kind) {
        case 'postgres': this._compileApi = buildPostgresCompileApi(this.model); break;
        case 'mysql':    this._compileApi = buildMysqlCompileApi(this.model);    break;
        case 'sqlite':   this._compileApi = buildSqliteCompileApi(this.model);   break;
        case 'duckdb':   this._compileApi = buildDuckdbCompileApi(this.model);   break;
        case 'mssql':    this._compileApi = buildMssqlCompileApi(this.model);    break;
        case 'indexeddb':
          throw new Error(
            '[forge] .compile is not implemented for the IndexedDB adapter yet ' +
            '(no SQL or aggregation pipeline shape — IDB is native). Use the ' +
            'model methods (findMany, create, …) directly.',
          );
        case 'mongo':
        default:         this._compileApi = buildMongoCompileApi(this.model);    break;
      }
    }
    return this._compileApi;
  }
  /**
   * Narrowed compile API for Mongo callers — same getter as `compile`, just
   * statically typed. Throws at access if the resolved adapter isn't Mongo
   * so the mismatched dialect surfaces loudly instead of silently returning
   * the wrong artifact shape. When no adapter has been injected the
   * resolved kind is Mongo (the default singleton), so the getter returns
   * the Mongo compile API.
   */
  get compileMongo(): MongoCompileApi {
    const kind = this.adapter.kind;
    if (kind !== 'mongo') {
      throw new Error(
        `[forge] .compileMongo is only available on a Mongo adapter ` +
        `(current adapter: ${kind}). Use .compile or .compileSql instead.`,
      );
    }
    return this.compile as MongoCompileApi;
  }
  /**
   * Narrowed compile API for SQL callers — returns SQLArtifact with the
   * correct dialect. Throws at access if the resolved adapter is Mongo
   * (including the default singleton when no adapter was injected).
   */
  get compileSql(): SQLCompileApi {
    const kind = this.adapter.kind;
    if (kind === 'mongo') {
      throw new Error(
        `[forge] .compileSql is not available on a Mongo adapter. Use .compile ` +
        `or .compileMongo instead.`,
      );
    }
    return this.compile as SQLCompileApi;
  }

  private get collection(): Collection<Document> {
    if (!this._collection) {
      // From the adapter that owns the connection, so a wrapper built by a
      // second createDb() does not reach into the first one's database. The
      // fallback keeps an adapter that predates the `db` accessor working.
      const own = (this.adapter as { db?: unknown }).db as import('mongodb').Db | undefined;
      this._collection = (own ?? getDefaultClient().db).collection(this.model.collection);
    }
    return this._collection;
  }

  /**
   * The session this call runs under: the one handed to this wrapper by
   * `$transaction`, or the ambient one if we are inside a transaction
   * callback that did not pass its `tx` down.
   *
   * Without the fallback, a repository called from inside a
   * `$transaction(...)` callback ran OUTSIDE the transaction — the code read
   * as atomic and was not, and nothing rolled back. See session-context.ts.
   */
  private get session(): unknown {
    return this._session ?? currentSession(this._adapter);
  }

  private get sessOpt() {
    const s = this.session;
    return s ? { session: s } : {};
  }

  async findFirst<A extends {
    where?: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    take?: number;
    limit?: number;
    skip?: number;
    offset?: number;
    cursor?: CursorInput;
    distinct?: Array<keyof F & string>;
    /** Row lock (postgres, inside a transaction): 'update' | 'share' | …, or
     *  `{ mode, nowait }` / `{ mode, skipLocked }`. */
    lock?: RowLockOption;
  }>(args: A & NoBothSelectInclude<A> = {} as any): Promise<Find1<F, R, A, SM> | null> {
    assertKnownArgs('findFirst', args, FIND_ARGS);
    const result = await this._find(args, 1);
    return (result[0] as Find1<F, R, A, SM>) ?? null;
  }

  async findUnique<A extends {
    where: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    lock?: RowLockOption;
  }>(args: A & NoBothSelectInclude<A>): Promise<Find1<F, R, A, SM> | null> {
    assertKnownArgs('findUnique', args, ['where', 'select', 'include', 'omit', 'lock']);
    // A filter that pins a unique column to one value matches one row at
    // most, so the statement needs no LIMIT (which the server would plan).
    const result = await this._find(args, 1, this._pinsUniqueRow((args as any)?.where));
    return (result[0] as Find1<F, R, A, SM>) ?? null;
  }

  private _pinsUniqueRow(where: any): boolean {
    if (!where || typeof where !== 'object') return false;
    for (const k in where) {
      const fd: any = this.model.fields[k];
      if (!fd || !(fd.kind === 'id' || fd.unique)) continue;
      const v = where[k];
      if (v != null && (typeof v !== 'object' || v instanceof Date)) return true;
    }
    return false;
  }

  async findFirstOrThrow<A extends {
    where?: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    take?: number;
    limit?: number;
    skip?: number;
    offset?: number;
    cursor?: CursorInput;
    distinct?: Array<keyof F & string>;
    /** Row lock (postgres, inside a transaction): 'update' | 'share' | …, or
     *  `{ mode, nowait }` / `{ mode, skipLocked }`. */
    lock?: RowLockOption;
  }>(args: A & NoBothSelectInclude<A> = {} as any): Promise<Find1<F, R, A, SM>> {
    const r = await this.findFirst(args);
    if (!r) throw notFoundError(this.model.collection, args.where);
    return r;
  }

  async findUniqueOrThrow<A extends {
    where: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    lock?: RowLockOption;
  }>(args: A & NoBothSelectInclude<A>): Promise<Find1<F, R, A, SM>> {
    const r = await this.findUnique(args);
    if (!r) throw notFoundError(this.model.collection, args.where);
    return r;
  }

  async findMany<A extends {
    where?: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    take?: number;
    limit?: number;
    skip?: number;
    offset?: number;
    cursor?: CursorInput;
    distinct?: Array<keyof F & string>;
    /** Row lock (postgres, inside a transaction): 'update' | 'share' | …, or
     *  `{ mode, nowait }` / `{ mode, skipLocked }`. */
    lock?: RowLockOption;
  }>(args: A & NoBothSelectInclude<A> = {} as any): Promise<Find1<F, R, A, SM>[]> {
    assertKnownArgs('findMany', args, FIND_ARGS);
    return this._find(args, undefined) as Promise<Find1<F, R, A, SM>[]>;
  }

  // Streaming reads. Yields rows one-by-one (or in driver-sized batches) without
  // buffering the full result set — for large exports/batch jobs.
  //
  // WARNING: only leaf rows are streamed; relation hydration is NOT batched
  // across the stream. If you need include, materialise the chunk first
  // (findMany on each chunk).
  async *findManyStream<A extends {
    where?: WhereInput<F>;
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    chunkSize?: number;
  }>(args: A = {} as A): AsyncIterable<ResolvedRow<F>> {
    assertKnownArgs('findManyStream', args, ['where', 'orderBy', 'chunkSize', 'take', 'limit', 'skip', 'offset', 'select', 'omit']);
    const a = args as A & { take?: number; limit?: number; skip?: number; offset?: number };
    this._assertStrictWhere(args?.where);
    const chunkSize = args.chunkSize ?? 1000;
    // Adapter-native streaming first, a batch at a time where it can.
    const adapter = this.adapter as Adapter;
    if ((adapter.streamSelectBatches || adapter.streamSelect) && (adapter.streamsFor?.(this.session) ?? true)) {
      const mk = this._modelKey();
      const filtered = this._withSoftDeleteFilter({ ...args, chunkSize: undefined });
      const node = buildSelect(mk, this.model, filtered ?? {}, 'many', schema as any);
      if (adapter.streamSelectBatches) {
        for await (const batch of adapter.streamSelectBatches(node, this.model, { session: this.session, batchSize: args.chunkSize })) {
          for (const row of batch) yield row as ResolvedRow<F>;
        }
        return;
      }
      for await (const row of adapter.streamSelect!(node, this.model, { session: this.session })) yield row as ResolvedRow<F>;
      return;
    }
    // Otherwise page through it. By key where the order allows (each page
    // starts after the last row's sort key, so page k costs what page 1
    // does); by OFFSET where it does not.
    let remaining = a.take ?? a.limit ?? Infinity;
    let skip = a.skip ?? a.offset;
    const keys = this._keysetOrder(args.orderBy);
    if (keys) {
      const orderBy = keys.map((k) => ({ [k.field]: k.dir }));
      let after: any;
      for (;;) {
        const page = Math.min(chunkSize, remaining);
        if (page <= 0) return;
        const where = after ? (args.where ? { AND: [args.where, after] } : after) : args.where;
        const batch = await this._find({ where, orderBy, take: page, skip }, undefined);
        skip = undefined;
        for (const row of batch) yield row as ResolvedRow<F>;
        if (batch.length < page) return;
        remaining -= batch.length;
        after = keysetAfter(keys, batch[batch.length - 1]);
      }
    }
    let offset = skip ?? 0;
    while (true) {
      const page = Math.min(chunkSize, remaining);
      if (page <= 0) return;
      const batch = await this._find({ where: args.where, orderBy: args.orderBy, take: page, skip: offset }, undefined);
      if (!Array.isArray(batch) || batch.length === 0) return;
      for (const row of batch) yield row as ResolvedRow<F>;
      if (batch.length < page) return;
      remaining -= batch.length;
      offset += batch.length;
    }
  }

  // The sort a keyset page can resume from: plain ascending/descending
  // columns that are never null, with the primary key appended so the order
  // is total. Null when the order has anything else in it.
  private _keysetOrder(orderBy: any): Array<{ field: string; dir: 'asc' | 'desc' }> | null {
    const entries = orderBy == null ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
    const out: Array<{ field: string; dir: 'asc' | 'desc' }> = [];
    for (const e of entries) {
      if (!e || typeof e !== 'object') return null;
      for (const [field, dir] of Object.entries(e)) {
        const fd: any = this.model.fields[field];
        if (!fd || fd.optional || (dir !== 'asc' && dir !== 'desc')) return null;
        if (['json', 'embed', 'embedMany', 'geoPoint', 'vector', 'bytes', 'stringArray', 'intArray'].includes(fd.kind)) return null;
        out.push({ field, dir });
      }
    }
    const pk = Object.entries(this.model.fields).find(([, fd]) => (fd as any).kind === 'id')?.[0];
    if (!pk) return null;
    if (!out.some((k) => k.field === pk)) out.push({ field: pk, dir: 'asc' });
    return out;
  }

  async count(args: {
    where?: WhereInput<F>;
    distinct?: Array<keyof F & string>;
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    take?: number;
    skip?: number;
    cursor?: CursorInput;
  } = {}): Promise<number> {
    assertKnownArgs('count', args, ['where', 'distinct', 'take', 'skip', 'cursor', 'orderBy']);
    const paged = args as { take?: unknown; skip?: unknown; cursor?: unknown; orderBy?: unknown };
    if (paged.take !== undefined || paged.skip !== undefined || paged.cursor !== undefined) {
      // Counting a page ("is there a 21st row?"). take / skip / cursor were
      // ignored here, so the count was of every match.
      const pk = Object.keys(this.model.fields).find((k) => (this.model.fields[k] as any).kind === 'id') ?? 'id';
      const rows = await this._find({ ...args, select: { [pk]: true } }, undefined);
      return rows.length;
    }
    this._assertStrictWhere(args?.where);
    const mk = this._modelKey();
    args = this._withSoftDeleteFilter(args);
    const node = buildCount(mk, this.model, args, schema as any);
    return this.adapter.executeCount(node, this.model, { session: this.session });
  }

  // groupBy — typed aggregation. Each row of the result is shaped as
  //   `{ <by-col>: value, _count?: {...}, _avg?: {...}, _sum?: {...}, _min?: {...}, _max?: {...} }`
  // `_count._all` is the synthetic COUNT(*) bucket; per-column counts go in
  // `_count.<colName>`. `having` mirrors Prisma's post-aggregate filter shape.
  async groupBy<const A extends GroupByArgs<F>>(args: A & CheckAggs<F, A>): Promise<Array<GroupByResult<F, A>>> {
    // `_find`, `findManyStream` and `count` all do these two; groupBy did
    // neither. So a soft-deleted row was counted and summed — and because
    // `aggregate({ _sum: … })` routes through here, a revenue total silently
    // included deleted orders. A typo'd `where` key was not caught either,
    // which under strict mode means the filter matched nothing and the
    // aggregate came back as if the rows did not exist.
    this._assertStrictWhere((args as { where?: unknown }).where);
    const scoped = this._withSoftDeleteFilter(args);
    const mk = this._modelKey();
    const node = buildGroupBy(mk, this.model, scoped as any, schema as any);
    return this.adapter.executeGroupBy(node, this.model, { session: this.session });
  }

  // Lazily resolve the schema-side key for this model — IR builders and the
  // executor want a portable string key, not a collection name.
  private _modelKey(): string {
    if (this._cachedKey) return this._cachedKey;
    for (const key of Object.keys(schema as any)) {
      if ((schema as any)[key] === this.model) {
        this._cachedKey = key;
        return key;
      }
    }
    // Fall back to collection name for ad-hoc models (used by IR tests).
    this._cachedKey = this.model.collection;
    return this._cachedKey;
  }
  private _cachedKey?: string;

  // Block writes on read-only view models.
  private _assertWritable(op: string): void {
    if ((this.model as any).view) {
      throw new Error(
        `[forge] ${op} is not allowed on '${this.model.collection}' — it's a read-only view.\n` +
        `  Use the underlying source model for writes, or drop .asView() from the schema.`,
      );
    }
  }

  /*
   * Auto-generate the primary key when the caller didn't supply one.
   * Mongo mints an ObjectId in coerceInbound; SQL dialects have no
   * server default for forge's string id, so it is generated here.
   * Only fills when the id field has an autoId default and no value was
   * provided.
   *
   * WHICH SHAPE depends on the field's `idType`:
   *
   *   'auto'     — a UUID v4. The native thing on SQL, and the default.
   *   'objectId' — the same 24-hex ObjectId layout Mongo would mint, on
   *                every dialect. For a schema that has to move between
   *                engines without every id changing underneath it, and
   *                for anything relying on ids sorting by time — see
   *                the header of `src/object-id.ts`.
   */
  private _autoIdName?: string | null;
  private _autoIdKind?: 'uuid' | 'objectId' | 'uuidv7';
  private _fillAutoId(data: any): any {
    if (!data || typeof data !== 'object') return data;
    if (this.adapter.kind === 'mongo') {
      // Mongo mints an ObjectId in coerceInbound — except for a uuidv7 key,
      // which is the same string on every engine.
      this._resolveAutoId();
      if (this._autoIdKind !== 'uuidv7' || !this._autoIdName || data[this._autoIdName] != null) return data;
      return { ...data, [this._autoIdName]: uuidv7() };
    }
    this._resolveAutoId();
    if (this._autoIdName && data[this._autoIdName] == null) {
      const id =
        this._autoIdKind === 'objectId' ? objectIdHex()
          : this._autoIdKind === 'uuidv7' ? uuidv7()
            : randomUUID();
      data = { ...data, [this._autoIdName]: id };
    }
    return this._fillNowDefaults(data);
  }

  private _resolveAutoId(): void {
    if (this._autoIdName === undefined) {
      this._autoIdName = null;
      for (const [name, fd] of Object.entries(this.model.fields)) {
        if ((fd as any).kind === 'id' && (fd as any).default?.kind === 'autoId') {
          this._autoIdName = name;
          const declared = (fd as any).idType;
          // A field that asks for a shape gets it; otherwise the
          // connection's default; otherwise the native SQL shape.
          this._autoIdKind =
            declared === 'uuidv7' ? 'uuidv7'
              : declared === 'objectId' || (declared === 'auto' && this._defaultIdType === 'objectId')
                ? 'objectId'
                : 'uuid';
          break;
        }
      }
    }
  }

  /*
   * `default('now')` is filled HERE, in JavaScript, on SQL — not left to the
   * column's `DEFAULT now()`.
   *
   * The server clock is microsecond-precise; a JS Date holds milliseconds.
   * A row stamped by `now()` therefore reads back as a Date that is NOT
   * equal to what is stored, and every compare-and-set written the natural
   * way — read the row, then `updateMany({ where: { id, updatedAt:
   * row.updatedAt } })` — matches nothing, for ever. Mongo stores
   * milliseconds and forge's Mongo path already filled the value in JS
   * (`applyCreateDefaults`), so this is the same rule on every adapter.
   * The DDL keeps `DEFAULT now()` for rows written by hand.
   */
  private _nowFields?: string[];
  private _fillNowDefaults(data: any): any {
    if (this._nowFields === undefined) {
      this._nowFields = Object.entries(this.model.fields)
        .filter(([, fd]) => (fd as any).default?.kind === 'now')
        .map(([name]) => name);
    }
    if (this._nowFields.length === 0) return data;
    let out = data;
    let now: Date | undefined;
    for (const name of this._nowFields) {
      if (out[name] !== undefined) continue;
      if (out === data) out = { ...data };
      out[name] = now ??= new Date();
    }
    return out;
  }

  // Auto-bump `.updatedAt()` fields on every update, on all databases. Sets the
  // field to the current time when the caller didn't set it explicitly. (Mongo
  // also handles this in coerce; setting it here makes it uniform across SQL too.)
  private _updatedAtFields?: string[];

  /**
   * Run the adapter's inbound coercion over an update's plain assignments.
   *
   * `create`, `createMany` and `upsert`'s create block all did this; `update`
   * and `updateMany` never did. On the SQL adapters that meant an update
   * skipped every value conversion AND every value CHECK, so a `f.bytes()`
   * column would accept a base64 string and store it as text — the exact
   * corruption that field kind exists to prevent — and `maxBytes` was not
   * enforced on the one path most likely to grow a row.
   *
   * Mongo is excluded because its coerceInbound is `coerceCreatePayload`,
   * which also stamps create-time DEFAULTS; running it on an update would
   * write default values over columns the caller never mentioned. Mongo's
   * update path coerces inside its own compiler instead (`remapAndCoerce`).
   *
   * Only `set` is coerced. `increment`/`multiply`/`divide`/`max`/`min` are
   * numbers, not column values, and `push`/`addToSet`/`pull` carry array
   * ELEMENTS, which are not the column's own type.
   */
  private _coerceUpdateSet(node: UpdateNode): UpdateNode {
    if (this.adapter.kind === 'mongo') {
      refuseSqlValues('mongo', node.set);
      return node;
    }
    // A date clamp (max / min) goes in the column's stored form, like a set.
    if (node.max) node.max = this.adapter.coerceInbound(this.model, node.max);
    if (node.min) node.min = this.adapter.coerceInbound(this.model, node.min);
    if (!node.set || Object.keys(node.set).length === 0) return node;
    node.set = this.adapter.coerceInbound(this.model, node.set);
    return node;
  }
  private _applyUpdatedAt(data: any): any {
    if (!data || typeof data !== 'object') return data;
    if (this._updatedAtFields === undefined) {
      this._updatedAtFields = Object.entries(this.model.fields)
        .filter(([, fd]) => (fd as any).updatedAt)
        .map(([name]) => name);
    }
    if (this._updatedAtFields.length === 0) return data;
    const out = { ...data };
    for (const name of this._updatedAtFields) {
      if (out[name] === undefined) out[name] = new Date();
    }
    return out;
  }

  async create<A extends {
    data: ICreate<F, R>;
    /** `false`: write without reading the row back; resolves to null. */
    select?: ISelect<F, R, SM> | false;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A & NoBothSelectInclude<A>): Promise<A extends { select: false } ? null : Find1<F, R, A, SM>> {
    assertKnownArgs('create', args, ['data', 'select', 'include', 'omit']);
    this._assertWritable('create');
    const split = this._splitNestedWrites(args.data, /*forCreate*/ true);
    if (split.nested.length === 0) {
      if ((args as any).select === false) {
        await this._insertRows([split], this.session, false);
        return null as any;
      }
      const [doc] = await this._insertRows([split], this.session);
      return this._returnOne(doc, args as any);
    }
    // A create with nested writes is several statements; it commits or rolls
    // back as one wherever the database has transactions.
    return runAtomic(this.adapter, this.session, async (s) => {
      const w = this._bound(s);
      const noRow = (args as any).select === false;
      const [doc] = await w._insertRows([split], s ?? w.session, !noRow);
      return noRow ? null : w._returnOne(doc, args as any);
    }) as any;
  }

  /**
   * Insert rows that may carry nested writes, in as few statements as the
   * shape allows: owning-side connectOrCreate / create are resolved for all
   * rows together, the rows go in as one INSERT, then each row's inverse-side
   * nested writes run against its own inserted document.
   */
  private async _insertRows(
    splits: Array<{ scalar: any; nested: NestedSpec[] }>,
    session: unknown,
    needDocs = true,
  ): Promise<any[]> {
    const mk = this._modelKey();
    await this._resolveOwning(splits);
    const rows = splits.map((sp) => {
      const row = withDateValues(this.model, this._fillAutoId(sp.scalar));
      checkCreateRow(this.model, row);
      return this.adapter.coerceInbound(this.model, row);
    });
    const node = buildInsert(mk, this.model, { rows }, schema as any);
    // Nested writes below need each row's join keys. When the rows already
    // carry them (ids supplied or generated here), nothing has to come back.
    const keysKnown = !needDocs && splits.every((sp, i) => sp.nested.every((n) => {
      const k = n.rel.refs === 'id' ? this._pkField() : n.rel.refs;
      return rows[i]?.[k] != null || rows[i]?._id != null && k === this._pkField();
    }));
    if (keysKnown) node.countOnly = true;
    const { docs } = await this.adapter.executeInsert(node, this.model, { session });
    const ordered = keysKnown ? rows.map((r) => ({ ...r })) : this._alignDocs(rows, docs);
    for (let i = 0; i < splits.length; i++) {
      if (splits[i].nested.length > 0) await this._applyNestedWrites(ordered[i], splits[i].nested);
    }
    return ordered;
  }

  // executeInsert's docs are not guaranteed to follow the input order (MySQL
  // reads them back by id). Match on the primary key when every row has one.
  private _alignDocs(rows: any[], docs: any[]): any[] {
    if (docs.length !== rows.length || rows.length < 2) return docs;
    const pk = Object.entries(this.model.fields).find(([, fd]) => (fd as any).kind === 'id')?.[0];
    if (!pk) return docs;
    const keyOf = (d: any) => {
      const v = d?.[pk] ?? d?._id;
      return v == null ? undefined : String(v);
    };
    const byKey = new Map<string, any>();
    for (const d of docs) {
      const k = keyOf(d);
      if (k === undefined) return docs;
      byKey.set(k, d);
    }
    const out = rows.map((r) => byKey.get(keyOf(r) ?? '\u0000'));
    return out.every((d) => d !== undefined) ? out : docs;
  }

  // Owning-side relations resolved before the INSERT, because the FK lives on
  // the row being inserted: `connectOrCreate` finds or makes the target, and
  // `create` makes it. Done per relation across every row at once, so ten
  // rows that each connectOrCreate a tag cost one lookup and one insert, not
  // twenty statements. Processed specs are removed from each row's `nested`.
  private async _resolveOwning(splits: Array<{ scalar: any; nested: NestedSpec[] }>): Promise<void> {
    // Keyed by target + FK column: relations() builds fresh objects per call,
    // so two rows' specs for the same relation are not the same object.
    for (const split of splits) await this._resolveOwningConnects(split);
    const groups = new Map<string, Array<{ split: { scalar: any; nested: NestedSpec[] }; spec: NestedSpec }>>();
    for (const split of splits) {
      for (let i = split.nested.length - 1; i >= 0; i--) {
        const spec = split.nested[i];
        if (spec.rel.inverse || spec.rel.kind !== 'one') continue;
        if (spec.op !== 'connectOrCreate' && spec.op !== 'create') continue;
        const key = `${spec.rel.target}\u0000${spec.rel.on}`;
        const list = groups.get(key) ?? [];
        list.unshift({ split, spec });
        groups.set(key, list);
        split.nested.splice(i, 1);
      }
    }
    for (const entries of groups.values()) {
      const rel = entries[0].spec.rel;
      const target = (schema as any)[rel.target] as ModelDef<any> | undefined;
      if (!target) continue;
      const w = this._wrapperFor(target);
      const refOf = (row: any) => row?.[rel.refs] ?? row?.id ?? row?._id;

      const creates = entries.filter((e) => e.spec.op === 'create');
      if (creates.length) {
        const made = await w._insertRows(
          creates.map((e) => w._splitNestedWrites(Array.isArray(e.spec.data) ? e.spec.data[0] : e.spec.data, true)),
          w.session,
        );
        creates.forEach((e, i) => { e.split.scalar[rel.on] = refOf(w.adapter.decodeOutbound(target, made[i])); });
      }

      const cocs = entries
        .filter((e) => e.spec.op === 'connectOrCreate')
        .map((e) => ({ e, it: Array.isArray(e.spec.data) ? e.spec.data[0] : e.spec.data }))
        .filter((x) => x.it?.where);
      if (cocs.length === 0) continue;

      const plain = cocs.every((x) => isPlainEqWhere(target, x.it.where));
      if (!plain || cocs.length === 1) {
        for (const { e, it } of cocs) {
          let existing: any = await w.findFirst({ where: it.where });
          if (!existing) existing = await w.create({ data: it.create ?? {} });
          e.split.scalar[rel.on] = refOf(existing);
        }
        continue;
      }
      const found = await w.findMany({ where: lookupWhere(dedupeWheres(cocs.map((x) => x.it.where))) } as any);
      const missing: typeof cocs = [];
      const seen = new Set<string>();
      for (const x of cocs) {
        const hit = (found as any[]).find((r) => matchesPlainWhere(r, x.it.where));
        if (hit) { x.e.split.scalar[rel.on] = refOf(hit); continue; }
        const k = whereKey(x.it.where);
        if (!seen.has(k)) { seen.add(k); missing.push(x); }
      }
      if (missing.length) {
        const made = (await w._insertRows(missing.map((x) => w._splitNestedWrites(x.it.create ?? {}, true)), w.session))
          .map((d) => w.adapter.decodeOutbound(target, d));
        const byWhere = new Map<string, any>();
        missing.forEach((x, i) => byWhere.set(whereKey(x.it.where), made.find((r) => matchesPlainWhere(r, x.it.where)) ?? made[i]));
        for (const x of cocs) {
          if (x.e.split.scalar[rel.on] !== undefined) continue;
          x.e.split.scalar[rel.on] = refOf(byWhere.get(whereKey(x.it.where)));
        }
      }
    }
  }

  // Owning-side `connect`: find the target by any unique key and point this
  // row at it. It used to take the id from the connect object (another
  // unique key was ignored) and, on databases without foreign keys, wrote a
  // link to a row that did not exist.
  private async _resolveOwningConnects(split: { scalar: any; nested: NestedSpec[] }): Promise<void> {
    for (let i = split.nested.length - 1; i >= 0; i--) {
      const spec = split.nested[i];
      if (spec.op !== 'connect' || spec.rel.inverse || spec.rel.kind !== 'one') continue;
      const target = (schema as any)[spec.rel.target] as ModelDef<any> | undefined;
      if (!target) continue;
      const where = namedRow(target, spec.data, `connect to ${target.collection}`);
      const w = this._wrapperFor(target);
      const found: any = await w.findFirst({ where });
      if (!found) throw notFoundError(target.collection, where);
      split.scalar[spec.rel.on] = found[spec.rel.refs] ?? found.id ?? found._id;
      split.nested.splice(i, 1);
    }
  }

  async createMany(args: {
    data: ICreate<F, R>[];
    skipDuplicates?: boolean;
  }): Promise<{ count: number }> {
    assertKnownArgs('createMany', args, ['data', 'skipDuplicates']);
    this._assertWritable('createMany');
    if (!Array.isArray(args.data) || args.data.length === 0) return { count: 0 };
    const mk = this._modelKey();
    const rows = args.data.map((d) => {
      const row = withDateValues(this.model, this._fillAutoId(d));
      checkCreateRow(this.model, row);
      return this.adapter.coerceInbound(this.model, row);
    });
    const node = buildInsert(
      mk, this.model,
      { rows, skipDuplicates: args.skipDuplicates },
      schema as any,
    );
    node.countOnly = true;
    const { count } = await this.adapter.executeInsert(node, this.model, { session: this.session });
    return { count };
  }

  async update<A extends {
    where: WhereInput<F>;
    data: IUpdate<F, R>;
    /** `false`: write without reading the row back; resolves to null. */
    select?: ISelect<F, R, SM> | false;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(
    args: A & NoBothSelectInclude<A>,
    // Internal hint set by softDelete()/restore() so the executor can tag
    // the emitted QueryEvent with `semanticOp`. Not part of the public API
    // (the `_` prefix is the convention); users should call softDelete()
    // / restore() directly rather than passing this themselves.
    _internal?: { semanticOp?: 'softDelete' | 'restore'; tolerateMissing?: boolean },
  ): Promise<A extends { select: false } ? null : Find1<F, R, A, SM>> {
    assertKnownArgs(_internal?.tolerateMissing ? 'updateFirst' : 'update', args, _internal?.tolerateMissing ? ['where', 'data', 'orderBy', 'select', 'include', 'omit'] : ['where', 'data', 'select', 'include', 'omit']);
    this._assertWritable('update');
    this._assertStrictWhere(args.where);
    const orderBy = (args as any).orderBy;
    if (this._needsRead(args.data, orderBy) || this._rereadMisses(args)) return this._updateViaRead(args, _internal) as any;
    const mk = this._modelKey();
    const { scalar, nested } = this._splitNestedWrites(args.data, /*forCreate*/ false);
    await this._resolveOwningConnects({ scalar, nested });
    const node = this._coerceUpdateSet(buildUpdate(
      mk, this.model,
      {
        where: args.where,
        data: this._applyUpdatedAt(scalar),
        many: false,
        // Mirror the wrapper-level hint onto the IR so consumers can detect
        // soft-deletes from the compiled artifact alone.
        semantic: _internal?.semanticOp,
        ...(nested.length === 0 ? this._scalarReturning(args) : {}),
      },
      schema as any,
    ));
    if (orderBy != null) node.orderBy = buildOrderBy(orderBy);
    // `select: false` reads nothing back. Nested writes need the parent's key
    // values, which the filter itself supplies when it names them by value
    // and every nested write hangs off this row's own key (inverse side).
    const known = (args as any).select === false && nested.length > 0 ? this._keysFromWhere(args.where, nested) : null;
    const noReturn = (args as any).select === false && (nested.length === 0 || known !== null);
    if (noReturn) node.noReturn = true;
    const run = async (w: CollectionWrapper<F, R, SM>) => {
      const { doc, count } = await w.adapter.executeUpdate(node, w.model, {
        session: w.session,
        semanticOp: _internal?.semanticOp,
      });
      if (noReturn) {
        if (count > 0) {
          if (known) await w._applyNestedWrites(known, nested);
          return null as never;
        }
        if (_internal?.tolerateMissing) return null as never;
        throw notFoundError(w.model.collection, args.where);
      }
      if (!doc) {
        if (_internal?.tolerateMissing) return null as never;
        throw notFoundError(w.model.collection, args.where);
      }
      if (nested.length > 0) await w._applyNestedWrites(doc, nested);
      return (args as any).select === false ? null as never : w._returnOne(doc, args as any);
    };
    if (nested.length === 0) return run(this);
    return runAtomic(this.adapter, this.session, (s) => run(this._bound(s)));
  }

  /**
   * Update ONE row by a filter that need not be unique, and hand back the
   * row — or `null` when nothing matched.
   *
   * The difference from `update()` is only the miss: `update()` throws. That
   * one difference is why a whole class of repository code was written as
   *
   *     await db.thing.updateMany({ where: { id }, data });
   *     const fresh = await db.thing.findFirst({ where: { id } });
   *     return fresh;
   *
   * which is TWO round trips, on essentially every write path, because a
   * repository wants "update it and give it back, or tell me it is not there"
   * and `update()` would 500 on the last part. This is that, in one.
   *
   * Like `update()` and unlike a read, it does NOT add the soft-delete
   * filter — so it can update an already-soft-deleted row, and it returns the
   * row even when the patch is what soft-deleted it. That last part matters:
   * the re-read pattern above returns null in exactly that case (the read IS
   * filtered), so callers had to take a third round trip to read the row
   * BEFORE the write and reconstruct the result by hand.
   */
  async updateFirst<A extends {
    where: WhereInput<F>;
    data: IUpdate<F, R>;
    /**
     * Which row to write when several match — `{ createdAt: 'asc' }` takes
     * the oldest. The claim-a-job shape: Mongo does it in one
     * findOneAndUpdate; SQL reads the row with FOR UPDATE SKIP LOCKED (rows
     * another transaction is claiming are passed over) and writes it in one
     * transaction, so two workers never get the same row.
     */
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A & NoBothSelectInclude<A>): Promise<Find1<F, R, A, SM> | null> {
    assertKnownArgs('updateFirst', args, ['where', 'data', 'orderBy', 'select', 'include', 'omit']);
    // A flag rather than a try/catch around update(): update() runs nested
    // writes after the row itself, and one of those can raise the same
    // not-found code. Catching it here would return null for a row that HAD
    // been updated.
    return this.update(args, { tolerateMissing: true }) as Promise<Find1<F, R, A, SM> | null>;
  }

  /**
   * Delete ONE row by a filter that need not be unique, and hand back the
   * deleted row — or `null` when nothing matched, where `delete()` throws.
   *
   * The idempotent shape: deleting something already gone is not an error.
   */
  async deleteFirst<A extends {
    where: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A & NoBothSelectInclude<A>): Promise<Find1<F, R, A, SM> | null> {
    assertKnownArgs('deleteFirst', args, ['where', 'select', 'include', 'omit']);
    return this.delete(args, { tolerateMissing: true }) as Promise<Find1<F, R, A, SM> | null>;
  }

  async updateMany(
    args: {
      where?: WhereInput<F>;
      data: IUpdate<F, R>;
    },
    _internal?: { semanticOp?: 'softDeleteMany' | 'restoreMany' },
  ): Promise<{ count: number }> {
    assertKnownArgs('updateMany', args, ['where', 'data']);
    this._assertWritable('updateMany');
    this._assertStrictWhere(args.where);
    if (this._needsRead(args.data)) return this._updateManyViaRead(args);
    const mk = this._modelKey();
    const node = this._coerceUpdateSet(buildUpdate(
      mk, this.model,
      {
        where: args.where,
        data: this._applyUpdatedAt(args.data),
        many: true,
        semantic: _internal?.semanticOp,
      },
      schema as any,
    ));
    const r = await this.adapter.executeUpdate(node, this.model, {
      session: this.session,
      semanticOp: _internal?.semanticOp,
    });
    return { count: r.count };
  }

  /**
   * Many `updateMany`s on this model — each with its OWN `where` and `data` —
   * as one operation. Resolves to the total rows the filters matched.
   *
   * The shape every "write back a computed value per row" loop wants:
   * marking import rows with their own validation errors, reconciling bank
   * lines, settling payroll lines, `$inc`-ing several balances by different
   * amounts. Written as a loop of `updateMany`/`update` that is one round trip
   * per row; through this it is ONE on Mongo (a single ordered `bulkWrite`,
   * on the ambient or passed session). Adapters without a native batch run the
   * items in order inside one transaction (joining an open one), so the batch
   * is all-or-nothing wherever transactions exist.
   *
   * Every item is compiled exactly as `updateMany` compiles it: strict-where
   * checks, `updatedAt` stamping, atomic operators (`increment`, …), JSON
   * coercion. Items run in array order, so a later item sees an earlier one's
   * write.
   */
  async updateEach(
    items: ReadonlyArray<{ where?: WhereInput<F>; data: IUpdate<F, R> }>,
  ): Promise<{ count: number }> {
    this._assertWritable('updateEach');
    if (items.length === 0) return { count: 0 };
    if (items.some((it) => this._needsRead(it.data))) {
      // A list edit the database cannot do in SQL: every item through
      // updateMany (which reads the rows it edits), still one transaction.
      return runAtomic(this.adapter, this.session, async (s) => {
        const w = this._bound(s);
        let count = 0;
        for (const it of items) count += (await w.updateMany(it)).count;
        return { count };
      });
    }
    const mk = this._modelKey();
    const nodes = items.map((it) => {
      this._assertStrictWhere(it.where);
      return this._coerceUpdateSet(buildUpdate(
        mk, this.model,
        { where: it.where, data: this._applyUpdatedAt(it.data), many: true },
        schema as any,
      ));
    });
    const batch = this.adapter.executeUpdateBatch?.bind(this.adapter);
    // Postgres runs the whole batch as ONE statement (F2), where every item
    // sees the same snapshot: fine when each item names a different row by
    // its key (the common shape: one row, one computed value), wrong when
    // a later item must see an earlier one's write. Those run in order.
    if (batch && (!this.adapter.updateBatchNeedsDisjointRows || (nodes.length > 1 && this._disjointByKey(items)))) {
      return batch(nodes, this.model, { session: this.session });
    }
    return runAtomic(this.adapter, this.session, async (s) => {
      let count = 0;
      for (const node of nodes) {
        count += (await this.adapter.executeUpdate(node, this.model, { session: s })).count;
      }
      return { count };
    });
  }

  /** True when every item names its row by primary key and no two name the same row. */
  private _disjointByKey(items: ReadonlyArray<{ where?: any }>): boolean {
    const pk = this._pkField();
    const seen = new Set<string>();
    for (const it of items) {
      const v = it.where?.[pk];
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'bigint') return false;
      const k = String(v);
      if (seen.has(k)) return false;
      seen.add(k);
    }
    return true;
  }

  /**
   * `updateMany` that hands back the rows it wrote (Prisma's
   * `updateManyAndReturn`). One `UPDATE ... RETURNING` on Postgres (F3);
   * elsewhere the matching keys are read, the update runs, and the rows are
   * read back, inside one transaction.
   */
  async updateManyAndReturn<A extends {
    where?: WhereInput<F>;
    data: IUpdate<F, R>;
    select?: ISelect<F, R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A): Promise<Find1<F, R, A, SM>[]> {
    assertKnownArgs('updateManyAndReturn', args, ['where', 'data', 'select', 'omit']);
    this._assertWritable('updateManyAndReturn');
    this._assertStrictWhere(args.where);
    const ret = this.adapter.executeUpdateReturning?.bind(this.adapter);
    if (ret && !this._needsRead(args.data)) {
      const node = this._coerceUpdateSet(buildUpdate(
        this._modelKey(), this.model,
        { where: args.where, data: this._applyUpdatedAt(args.data), many: true },
        schema as any,
      ));
      const rows = await ret(node, this.model, { session: this.session });
      const out: any[] = [];
      for (const r of rows) out.push(await this._returnOne(r, args as any));
      return out;
    }
    return runAtomic(this.adapter, this.session, async (s) => {
      const w = this._bound(s);
      const pk = this._pkField();
      const all = this._softDeleteField() ? { _withDeleted: true } : {};
      const hit = await w._find({ where: { ...(args.where as any), ...all }, select: { [pk]: true } }, undefined);
      if (hit.length === 0) return [];
      const keys = hit.map((r: any) => r[pk]);
      await w.updateMany({ where: { [pk]: { in: keys } } as any, data: args.data });
      return w._find({ where: { [pk]: { in: keys }, ...all }, select: args.select, omit: args.omit }, undefined);
    }) as Promise<Find1<F, R, A, SM>[]>;
  }

  /**
   * `createMany` that hands back the rows it inserted (Prisma's
   * `createManyAndReturn`). With `skipDuplicates`, only the rows that were
   * actually written come back, so a caller can tell new from already-there
   * without reading first (F4). Postgres, SQLite and DuckDB (RETURNING);
   * other engines take it without skipDuplicates.
   */
  async createManyAndReturn<A extends {
    data: ICreate<F, R>[];
    skipDuplicates?: boolean;
    select?: ISelect<F, R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A): Promise<Find1<F, R, A, SM>[]> {
    assertKnownArgs('createManyAndReturn', args, ['data', 'skipDuplicates', 'select', 'omit']);
    this._assertWritable('createManyAndReturn');
    if (!Array.isArray(args.data) || args.data.length === 0) return [];
    const returning = ['postgres', 'sqlite', 'duckdb'].includes(this.adapter.kind);
    if (args.skipDuplicates && !returning) {
      throw new Error(
        `[forge:${this.adapter.kind}] createManyAndReturn with skipDuplicates needs INSERT ... RETURNING ` +
        '(Postgres, SQLite, DuckDB). Use createMany, then read the rows.',
      );
    }
    const rows = args.data.map((d) => {
      const row = withDateValues(this.model, this._fillAutoId(d));
      checkCreateRow(this.model, row);
      return this.adapter.coerceInbound(this.model, row);
    });
    const node = buildInsert(this._modelKey(), this.model, { rows, skipDuplicates: args.skipDuplicates }, schema as any);
    const { docs } = await this.adapter.executeInsert(node, this.model, { session: this.session });
    const out: any[] = [];
    for (const d of docs) out.push(await this._returnOne(d, args as any));
    return out;
  }

  /**
   * Insert every row, or update the one already there with the same `on`
   * key: one `INSERT ... ON CONFLICT (on) DO UPDATE` on Postgres (F5), the
   * rows one `upsert` at a time in one transaction elsewhere.
   *
   * `update` says what happens to each column of an existing row, with the
   * value from the incoming row: 'set' (take it), 'increment' (add it),
   * 'max' / 'min' (keep the larger / smaller; numbers and dates). Columns not
   * named keep their stored value. `on` must be a unique key; two rows in
   * one call with the same key are refused (Postgres cannot update a row
   * twice in one statement).
   */
  async upsertMany(args: {
    data: ICreate<F, R>[];
    on: Array<keyof F & string>;
    update: { [K in keyof F]?: 'set' | 'increment' | 'max' | 'min' };
  }): Promise<{ count: number }> {
    assertKnownArgs('upsertMany', args, ['data', 'on', 'update']);
    this._assertWritable('upsertMany');
    if (!Array.isArray(args.data) || args.data.length === 0) return { count: 0 };
    if (!Array.isArray(args.on) || args.on.length === 0) throw new Error('[forge] upsertMany needs `on`: the unique key columns.');
    const update = (args.update ?? {}) as Record<string, 'set' | 'increment' | 'max' | 'min'>;
    for (const [k, op] of Object.entries(update)) {
      if (!(k in this.model.fields)) throw new Error(`[forge] upsertMany: '${k}' is not a field of '${this.model.collection}'.`);
      if (!['set', 'increment', 'max', 'min'].includes(op)) throw new Error(`[forge] upsertMany: unknown op '${String(op)}' for '${k}'.`);
    }
    const seen = new Set<string>();
    for (const d of args.data as any[]) {
      const key = JSON.stringify(args.on.map((c) => (d[c] instanceof Date ? d[c].toISOString() : d[c] ?? null)));
      if (seen.has(key)) throw new Error(`[forge] upsertMany: two rows share the key ${key} on (${args.on.join(', ')}).`);
      seen.add(key);
    }
    const native = this.adapter.executeUpsertMany?.bind(this.adapter);
    if (native) {
      const rows = args.data.map((d) => {
        const row = withDateValues(this.model, this._fillAutoId(d));
        checkCreateRow(this.model, row);
        return this.adapter.coerceInbound(this.model, row);
      });
      const node = buildInsert(this._modelKey(), this.model, { rows, skipDuplicates: true }, schema as any);
      node.countOnly = true;
      return native(node, this.model, args.on, update, { session: this.session });
    }
    return runAtomic(this.adapter, this.session, async (s) => {
      const w = this._bound(s);
      for (const d of args.data as any[]) {
        const where: any = {};
        for (const c of args.on) where[c] = d[c];
        const data: any = {};
        for (const [k, op] of Object.entries(update)) {
          if (d[k] === undefined) continue;
          data[k] = op === 'set' ? d[k] : { [op]: d[k] };
        }
        await w.upsert({ where, create: d, update: data, select: false } as any);
      }
      return { count: args.data.length };
    });
  }

  /**
   * One step of `db.$pipeline` compiled to IR, or null when this write
   * cannot go into one statement (nested writes, a write the database
   * cannot do in SQL, soft-delete, cascades forge runs itself).
   */
  _pipelineStep(op: string, args: any): { kind: 'insert' | 'update' | 'delete'; node: any; model: any; returns: 'rows' | 'count' } | null {
    const mk = this._modelKey();
    if (op === 'create' || op === 'createMany') {
      this._assertWritable(op);
      const list = op === 'create' ? [args.data] : args.data;
      if (!Array.isArray(list) || list.length === 0) return null;
      for (const d of list) {
        if (this._splitNestedWrites(d, true).nested.length > 0) return null;
      }
      const rows = list.map((d: any) => {
        const row = withDateValues(this.model, this._fillAutoId(d));
        checkCreateRow(this.model, row);
        return this.adapter.coerceInbound(this.model, row);
      });
      const node = buildInsert(mk, this.model, { rows, skipDuplicates: op === 'createMany' ? args.skipDuplicates : undefined }, schema as any);
      if (op === 'createMany') node.countOnly = true;
      return { kind: 'insert', node, model: this.model, returns: op === 'create' ? 'rows' : 'count' };
    }
    if (op === 'update' || op === 'updateMany') {
      this._assertWritable(op);
      this._assertStrictWhere(args.where);
      if (this._needsRead(args.data)) return null;
      const { scalar, nested } = this._splitNestedWrites(args.data, false);
      if (nested.length > 0) return null;
      const node = this._coerceUpdateSet(buildUpdate(
        mk, this.model,
        { where: args.where, data: this._applyUpdatedAt(scalar), many: op === 'updateMany' },
        schema as any,
      ));
      return { kind: 'update', node, model: this.model, returns: op === 'update' ? 'rows' : 'count' };
    }
    if (op === 'delete' || op === 'deleteMany') {
      this._assertWritable(op);
      this._assertStrictWhere(args.where);
      if (this._softDeleteField() || !this.adapter.capabilities?.nativeCascades) return null;
      const node = buildDelete(mk, this.model, { where: args.where, many: op === 'deleteMany' }, schema as any);
      return { kind: 'delete', node, model: this.model, returns: op === 'delete' ? 'rows' : 'count' };
    }
    return null;
  }

  /**
   * Group the ELEMENTS of a JSON list column (sale lines, order items)
   * across every matching row: `by` keys and aggregated numbers are read
   * from each element. On Postgres it is one SQL statement over
   * `jsonb_array_elements` (F9); elsewhere the list column is read and
   * added up here, with the same answer.
   *
   *   await db.sale.groupByElements({
   *     array: 'lines', where: { orgId }, by: ['sku'],
   *     _count: true, _sum: ['qty', 'total'],
   *     orderBy: { _sum: { total: 'desc' } }, take: 10,
   *   });
   *   // [{ sku: 'A1', _count: 4, _sum: { qty: 9, total: 4500 } }, ...]
   *
   * Keys come back as text (JSON values read as text), aggregates as numbers.
   */
  async groupByElements(args: {
    array: keyof F & string;
    where?: WhereInput<F>;
    by?: string[];
    _count?: boolean;
    _sum?: string[];
    _avg?: string[];
    _min?: string[];
    _max?: string[];
    orderBy?: { _count?: 'asc' | 'desc' } | { [K in '_sum' | '_avg' | '_min' | '_max']?: Record<string, 'asc' | 'desc'> } | Record<string, 'asc' | 'desc'>;
    take?: number;
  }): Promise<any[]> {
    assertKnownArgs('groupByElements', args, ['array', 'where', 'by', '_count', '_sum', '_avg', '_min', '_max', 'orderBy', 'take']);
    const fd = (this.model.fields as any)[args.array];
    if (!fd || !['json', 'embedMany'].includes(fd.kind)) {
      throw new Error(`[forge] groupByElements: '${String(args.array)}' must be a json or embedMany list column of '${this.model.collection}'.`);
    }
    const spec = {
      array: args.array, by: args.by ?? [], count: !!args._count,
      sum: args._sum ?? [], avg: args._avg ?? [], min: args._min ?? [], max: args._max ?? [],
      order: null as any, take: args.take,
    };
    const ob: any = args.orderBy;
    if (ob) {
      const [k, v] = Object.entries(ob)[0] ?? [];
      if (k === '_count') spec.order = { agg: 'count', dir: v };
      else if (k && ['_sum', '_avg', '_min', '_max'].includes(k)) {
        const [field, dir] = Object.entries(v as any)[0] as [string, any];
        const agg = k.slice(1) as 'sum';
        if (!spec[agg].includes(field)) throw new Error(`[forge] groupByElements: orderBy ${k}.${field} needs ${field} in ${k}.`);
        spec.order = { agg, field, dir };
      } else if (k) {
        if (!spec.by.includes(k)) throw new Error(`[forge] groupByElements: orderBy '${k}' is not in by.`);
        spec.order = { agg: 'key', field: k, dir: v };
      }
    }
    this._assertStrictWhere(args.where);
    const scoped = this._withSoftDeleteFilter({ where: args.where, select: { [args.array]: true } } as any);
    const native = this.adapter.executeGroupByElements?.bind(this.adapter);
    if (native) {
      const node = buildSelect(this._modelKey(), this.model, scoped ?? {}, 'many', schema as any);
      return native(node, spec, this.model, { session: this.session });
    }
    const rows = await this._find(scoped, undefined);
    const groups = new Map<string, { keys: unknown[]; n: number; acc: Record<string, number[]> }>();
    for (const r of rows) {
      const list = Array.isArray(r[args.array]) ? r[args.array] : [];
      for (const e of list) {
        if (!e || typeof e !== 'object') continue;
        const keys = spec.by.map((k) => (e[k] == null ? null : typeof e[k] === 'object' ? JSON.stringify(e[k]) : String(e[k])));
        const id = JSON.stringify(keys);
        let g = groups.get(id);
        if (!g) { g = { keys, n: 0, acc: {} }; groups.set(id, g); }
        g.n++;
        for (const k of new Set([...spec.sum, ...spec.avg, ...spec.min, ...spec.max])) {
          const v = e[k] == null ? NaN : Number(e[k]);
          if (!Number.isNaN(v)) (g.acc[k] ??= []).push(v);
        }
      }
    }
    const fns: Record<string, (xs: number[]) => number | null> = {
      sum: (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) : null),
      avg: (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null),
      min: (xs) => (xs.length ? Math.min(...xs) : null),
      max: (xs) => (xs.length ? Math.max(...xs) : null),
    };
    let out = [...groups.values()].map((g) => {
      const o: any = {};
      spec.by.forEach((k, i) => { o[k] = g.keys[i]; });
      if (spec.count) o._count = g.n;
      for (const fn of ['sum', 'avg', 'min', 'max'] as const) {
        if (!spec[fn].length) continue;
        o[`_${fn}`] = Object.fromEntries(spec[fn].map((k: string) => [k, fns[fn](g.acc[k] ?? [])]));
      }
      return o;
    });
    const o = spec.order as any;
    const val = (x: any) => (!o ? null : o.agg === 'count' ? x._count : o.agg === 'key' ? x[o.field] : x[`_${o.agg}`][o.field]);
    out.sort((a, b) => {
      if (!o) return JSON.stringify(spec.by.map((k) => a[k])) < JSON.stringify(spec.by.map((k) => b[k])) ? -1 : 1;
      const va = val(a), vb = val(b);
      if (va == null) return 1;
      if (vb == null) return -1;
      const c = va < vb ? -1 : va > vb ? 1 : 0;
      return o.dir === 'desc' ? -c : c;
    });
    if (spec.take != null) out = out.slice(0, spec.take);
    return out;
  }

  /** The result of a `$pipeline` row step, shaped like the method's own answer. */
  async _pipelineResult(op: string, args: any, raw: any[] | number): Promise<any> {
    if (typeof raw === 'number') return { count: raw };
    const row = raw[0];
    if (!row) return null;
    return this._returnOne(row, args);
  }

  /**
   * One page of rows AND the number of rows matching the filter, as
   * `[rows, total]`. On Postgres that is one round trip (F8); elsewhere the
   * page and a count.
   */
  async findManyAndCount<A extends {
    where?: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    orderBy?: OrderByInput<F> | OrderByInput<F>[];
    take?: number;
    limit?: number;
    skip?: number;
    offset?: number;
  }>(args: A & NoBothSelectInclude<A> = {} as any): Promise<[Find1<F, R, A, SM>[], number]> {
    assertKnownArgs('findManyAndCount', args, ['where', 'select', 'include', 'omit', 'orderBy', 'take', 'limit', 'skip', 'offset']);
    const run = this.adapter.executeSelectWithTotal?.bind(this.adapter);
    if (run) {
      this._assertStrictWhere((args as any).where);
      const mk = this._modelKey();
      const scoped = this._withSoftDeleteFilter(args as any);
      const node = buildSelect(mk, this.model, scoped ?? {}, 'many', schema as any);
      const countNode = buildCount(mk, this.model, { where: (scoped as any)?.where }, schema as any);
      const keyed = withJoinKeys(node);
      const { rows, total } = await run(keyed.node, countNode, this.model, { session: this.session });
      stripKeys(rows, keyed.added);
      return [rows as any, total];
    }
    const rows = await this.findMany(args as any);
    const total = await this.count({ where: (args as any).where });
    return [rows as any, total];
  }

  async upsert<A extends {
    where: WhereInput<F>;
    create: ICreate<F, R>;
    update: IUpdate<F, R>;
    /** `false`: write without reading the row back; resolves to null. */
    select?: ISelect<F, R, SM> | false;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
    /**
     * `true`: resolve to `{ row, created }` — `created` is true when the row
     * was inserted, false when an existing row was updated. The
     * "add this job only once per key" answer without a timestamp trick.
     */
    withCreated?: boolean;
  }>(args: A & NoBothSelectInclude<A>): Promise<A extends { withCreated: true }
    ? { row: A extends { select: false } ? null : Find1<F, R, A, SM>; created: boolean }
    : A extends { select: false } ? null : Find1<F, R, A, SM>> {
    assertKnownArgs('upsert', args, ['where', 'create', 'update', 'select', 'include', 'omit', 'withCreated']);
    this._assertWritable('upsert');
    this._assertStrictWhere(args.where);
    const sel = this._uniqueSelector(args.where);
    if (!sel) {
      throw new Error(
        `[forge] upsert on '${this.model.collection}' needs a where that pins a unique key ` +
        `(${this._uniqueSets().map((c) => c.join(' + ')).join(', ')}) to one value. ` +
        `A where that can match several rows, or none, used to update an arbitrary row.`,
      );
    }
    const mk = this._modelKey();
    const withCreated = (args as any).withCreated === true;
    const out = (row: any, created: boolean): any => (withCreated ? { row, created } : row);
    const pass = { select: (args as any).select, include: (args as any).include, omit: (args as any).omit };

    // A field that `create` seeds AND `update` hits with an atomic op
    // (increment / multiply / push / unset) cannot be expressed in one Mongo
    // upsert: the op path conflicts with $setOnInsert, and dropping the
    // create value (the old behaviour) meant a counter upserted with
    // `create: { seq: 100 }, update: { seq: { increment: 1 } }` came back 1,
    // not 100 — the seed silently vanished. For that case fall back to
    // update-then-create with a duplicate-key retry, which gives Prisma
    // semantics exactly: insert applies create only, update applies update
    // only. Plain `$set` overlap keeps the single atomic op — writing the
    // same field either way is well-defined and documented. An updateWhere
    // goes the same way: positional paths cannot apply to an inserted row.
    const frag = buildUpdateData(this.model, args.update ?? {});
    const atomicPaths = [
      ...Object.keys(frag.increment ?? {}),
      ...Object.keys(frag.multiply ?? {}),
      ...Object.keys(frag.divide ?? {}),
      ...Object.keys(frag.max ?? {}),
      ...Object.keys(frag.min ?? {}),
      ...Object.keys(frag.push ?? {}),
      ...Object.keys(frag.addToSet ?? {}),
      ...Object.keys(frag.pull ?? {}),
      ...(frag.unset ?? []),
    ];
    const createKeys = new Set(Object.keys((args.create as object) ?? {}));
    const native = this._nativeUpsertOk(sel, args.create);

    // Elsewhere than Mongo: an update holding a list edit the database cannot
    // run in SQL, or a `created` answer the statement cannot give (Postgres
    // can — xmax — and SQL Server can — MERGE's $action — so those stay one
    // statement), reads the row first inside one transaction.
    const createdInOne = this.adapter.kind === 'postgres' || this.adapter.kind === 'mssql';
    if (this.adapter.kind !== 'mongo' && (!native || this._listEditKeys(frag).size > 0 || (withCreated && !createdInOne))) {
      return this._upsertViaRead(args, frag, out, pass, native);
    }

    // Mongo-only: SQL upserts (INSERT … ON CONFLICT) and IndexedDB
    // (select-then-insert) already apply create on insert and update on
    // conflict, so the overlap is well-defined there.
    // A Mongo upsert that inserts also applies the update operators to the
    // new document, so `update` leaked into the inserted row unless every
    // path it writes is a plain set to the value `create` already gives.
    const create = (args.create ?? {}) as Record<string, unknown>;
    const updateTouchesInsert = atomicPaths.length > 0 || !!frag.updateWhere || !!frag.pushSlice
      || Object.entries(frag.set ?? {}).some(([k, v]) => !createKeys.has(k) || !sameValue(create[k], v));
    const destructiveOverlap = this.adapter.kind === 'mongo' && (!native || updateTouchesInsert);

    if (destructiveOverlap) {
      const node = this._coerceUpdateSet(buildUpdate(
        mk, this.model,
        { where: args.where, data: this._applyUpdatedAt(args.update), many: false },
        schema as any,
      ));
      let { doc } = await this.adapter.executeUpdate(node, this.model, { session: this.session });
      if (!doc) {
        try {
          return out(await this.create({ data: args.create, ...pass } as any), true);
        } catch (err: any) {
          // Raced with a concurrent insert — the row exists now, so the
          // update leg must succeed. Anything else is a real error.
          if (!(err instanceof DbKnownError) || err.code !== 'P2002') throw err;
          ({ doc } = await this.adapter.executeUpdate(node, this.model, { session: this.session }));
          if (!doc) throw err;
        }
      }
      return out((args as any).select === false ? null : await this._returnOne(doc, args as any), false);
    }

    // Build a coerced create payload for $setOnInsert. The compile-from-ir
    // layer applies defaults; we only need to pre-coerce here so user-supplied
    // ids/dates become BSON types before going through Mongo's BSON.
    const createRow = withDateValues(this.model, this._fillAutoId(args.create));
    checkCreateRow(this.model, createRow);
    const createCoerced = this.adapter.coerceInbound(this.model, createRow);
    const node = this._coerceUpdateSet(buildUpdate(
      mk, this.model,
      { where: args.where, data: this._applyUpdatedAt(args.update), many: false, upsertCreate: createCoerced, ...this._scalarReturning(args) },
      schema as any,
    ));
    if (withCreated) node.reportCreated = true;
    if ((args as any).select === false && !withCreated) {
      node.noReturn = true;
      await this.adapter.executeUpdate(node, this.model, { session: this.session });
      return null as any;
    }
    const { doc, created } = await this.adapter.executeUpdate(node, this.model, { session: this.session });
    let inserted = created;
    if (doc && CREATED_FLAG in doc) {
      const f = doc[CREATED_FLAG];
      inserted = f === true || f === 't' || f === 1;
      delete doc[CREATED_FLAG];
    }
    const row = (args as any).select === false ? null : await this._returnOne(doc, args as any);
    return out(row, inserted === true);
  }

  /** Every column set that is unique on this model: the key, `.unique()` fields, composite and unique indexes. */
  private _uniqueSets(): string[][] {
    const sets: string[][] = [];
    for (const [n, fd] of Object.entries(this.model.fields) as Array<[string, any]>) {
      if (fd.kind === 'id' || fd.unique) sets.push([n]);
    }
    sets.push(...declaredUniqueSets(this.model));
    return sets;
  }

  /**
   * The unique column set `where` pins to one value each (Prisma's
   * WhereUniqueInput), or null. `only`: the where has nothing else.
   */
  private _uniqueSelector(where: any): { cols: string[]; only: boolean; values: Record<string, unknown> } | null {
    if (!where || typeof where !== 'object') return null;
    const flat: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      if (compositeUnique(this.model, k) && v && typeof v === 'object') Object.assign(flat, v);
      else flat[k] = v;
    }
    const values: Record<string, unknown> = {};
    for (const [k, raw] of Object.entries(flat)) {
      const v = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 1 && 'equals' in (raw as object)
        ? (raw as any).equals : raw;
      if (v != null && (typeof v !== 'object' || v instanceof Date || (v as any)._bsontype !== undefined)) values[k] = v;
    }
    for (const cols of this._uniqueSets()) {
      if (cols.every((c) => c in values)) {
        return { cols, only: Object.keys(flat).every((k) => cols.includes(k)), values };
      }
    }
    return null;
  }

  /**
   * Whether the database's own upsert gives Prisma's answer: the where is the
   * unique key alone, `create` writes the same key, and (MySQL) no other
   * unique could catch the insert — ON DUPLICATE KEY fires on any of them.
   */
  private _nativeUpsertOk(sel: { cols: string[]; only: boolean; values: Record<string, unknown> }, create: any): boolean {
    if (!sel.only || !create) return false;
    if (!sel.cols.every((c) => c in create && sameValue(create[c], sel.values[c]))) return false;
    return this.adapter.kind !== 'mysql' || this._uniqueSets().length === 1;
  }

  // upsert, read-first: the row is looked up (locked where the database has
  // row locks) inside one transaction, then updated by key or created. The
  // plain upsert still does the insert, so a row inserted by someone else
  // between the read and the write is updated, not duplicated.
  private async _upsertViaRead(
    args: any, frag: UpdateDataFragment, out: (row: any, created: boolean) => any, pass: Record<string, unknown>,
    native: boolean,
  ): Promise<any> {
    // Two of these racing for one absent key can deadlock on MySQL (each
    // holds the gap lock its read took and wants the other's to insert).
    // When this call owns the transaction it retries; inside the caller's
    // transaction the error is theirs to retry, as for any write.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._upsertViaReadOnce(args, frag, out, pass, native);
      } catch (err: any) {
        // P2002: a row inserted between the read and the create; read again
        // once, and it is updated. A second P2002 is a real collision.
        const retry = err instanceof DbKnownError && (err.code === 'P2034' || (err.code === 'P2002' && attempt < 2));
        if (this.session !== undefined || attempt >= 5 || !retry) throw err;
      }
    }
  }

  private async _upsertViaReadOnce(
    args: any, frag: UpdateDataFragment, out: (row: any, created: boolean) => any, pass: Record<string, unknown>,
    native: boolean,
  ): Promise<any> {
    return runAtomic(this.adapter, this.session, async (s) => {
      const w = this._bound(s);
      const pk = this._pkField();
      const lock = w._readLock(false);
      const [found] = await w._find({ where: this._everyRow(args.where), ...(lock ? { lock } : {}) }, 1);
      if (found) {
        const row = await w.update({ where: { [pk]: found[pk] }, data: args.update, ...pass } as any);
        return out(row, false);
      }
      if (!native || this._listEditKeys(frag).size > 0) return out(await w.create({ data: args.create, ...pass } as any), true);
      const { withCreated: _w, ...plain } = args;
      return out(await w.upsert(plain), true);
    });
  }

  // ─── updates that read the row first ──────────────────────────────────────
  //
  // Mongo runs every list op and `updateFirst({ orderBy })` as one native
  // update. Elsewhere some cannot be one SQL statement on every database —
  // a slice after a push, patching the list items that match a filter,
  // addToSet / pull on a list stored as JSON, "the oldest matching row" —
  // so those updates read the rows inside one transaction (locked where the
  // database has row locks; SQLite and DuckDB are single-writer), compute
  // the new lists with the same item semantics Mongo uses (ir/list-items),
  // and write them back by key through the ordinary update. Everything else
  // about the update (updatedAt, coercion, select / include) is unchanged.

  private static readonly _NATIVE_ARRAY = new Set(['stringArray', 'intArray']);

  /** The list columns of an update the database cannot change in SQL. */
  private _listEditKeys(frag: UpdateDataFragment): Set<string> {
    const keys = new Set<string>([...Object.keys(frag.pushSlice ?? {}), ...Object.keys(frag.updateWhere ?? {})]);
    const kind = this.adapter.kind;
    if (kind === 'mongo') return new Set();
    if (kind === 'indexeddb') return keys; // push / addToSet / pull run in JS there already
    for (const op of ['push', 'addToSet', 'pull'] as const) {
      for (const k of Object.keys(frag[op] ?? {})) {
        const native = CollectionWrapper._NATIVE_ARRAY.has((this.model.fields[k] as any)?.kind)
          && (kind === 'postgres' || kind === 'duckdb' || op === 'push');
        if (!native) keys.add(k);
      }
    }
    return keys;
  }

  private _needsRead(data: unknown, orderBy?: unknown): boolean {
    if (this.adapter.kind === 'mongo') return false;
    if (orderBy != null) return true;
    let frag: UpdateDataFragment;
    try { frag = buildUpdateData(this.model, data ?? {}); } catch { return false; }
    return this._listEditKeys(frag).size > 0;
  }

  /** `data` with each list edit replaced by the column's new value for `row`. */
  private _listEditData(row: Record<string, any>, data: any): any {
    const frag = buildUpdateData(this.model, data ?? {});
    const keys = this._listEditKeys(frag);
    const rest = { ...data };
    for (const k of keys) delete rest[k];
    return { ...rest, ...applyListEdits(row, frag, keys) };
  }

  /** The row lock a read-first update takes, when the database has one. */
  private _readLock(skipLocked: boolean): RowLockOption | undefined {
    if (this.session === undefined || rowLockUnsupported(this.adapter.kind)) return undefined;
    return skipLocked ? { mode: 'update', skipLocked: true } : 'update';
  }

  private async _updateViaRead(args: any, internal?: { semanticOp?: 'softDelete' | 'restore'; tolerateMissing?: boolean }): Promise<any> {
    const pk = this._pkField();
    const { orderBy, ...rest } = args;
    for (;;) {
      const done = await runAtomic(this.adapter, this.session, async (s) => {
        const w = this._bound(s);
        // With an orderBy this is a claim: a row another transaction holds is
        // passed over rather than waited for, so concurrent claimers each get
        // a different row instead of the second one getting nothing.
        const lock = w._readLock(orderBy != null);
        const [row] = await w._find(
          { where: this._everyRow(args.where), ...(orderBy ? { orderBy } : {}), ...(lock ? { lock } : {}) }, 1,
        );
        if (!row) {
          if (internal?.tolerateMissing) return { row: null };
          throw notFoundError(this.model.collection, args.where);
        }
        // A locked row is written by key alone (the data may change the very
        // columns the filter read). Without row locks the filter stays on as
        // a guard: if another writer got there first, nothing matches and
        // the read runs again.
        const where = lock ? { [pk]: row[pk] } : { AND: [args.where, { [pk]: row[pk] }] };
        const written = await w.update({ ...rest, where, data: w._listEditData(row, args.data) }, { ...internal, tolerateMissing: !lock })
          // IndexedDB reports the miss as P2025 even when told to tolerate it.
          .catch((e: any) => { if (!lock && e?.code === 'P2025') return null; throw e; });
        return written === null && !lock ? undefined : { row: written };
      });
      if (done) return done.row;
    }
  }

  private async _updateManyViaRead(args: { where?: any; data: any }): Promise<{ count: number }> {
    return runAtomic(this.adapter, this.session, async (s) => {
      const w = this._bound(s);
      const pk = this._pkField();
      const lock = w._readLock(false);
      const rows = await w._find({ where: this._everyRow(args.where), ...(lock ? { lock } : {}) }, undefined);
      let count = 0;
      for (const row of rows) {
        count += (await w.updateMany({ where: { AND: [args.where ?? {}, { [pk]: row[pk] }] }, data: w._listEditData(row, args.data) } as any)).count;
      }
      return { count };
    });
  }

  // MySQL has no RETURNING: a single update reads its row back by the
  // update's own filter, which finds nothing once the data has changed a
  // column the filter read — `updateFirst({ where: { claimedBy: null },
  // data: { claimedBy: me } })` claimed the row and returned null. Those
  // updates read the row's key first instead.
  private _rereadMisses(args: { where?: any; data?: any }): boolean {
    if (this.adapter.kind !== 'mysql' || !args.data || typeof args.data !== 'object') return false;
    const read = new Set<string>();
    const walk = (w: any) => {
      if (!w || typeof w !== 'object') return;
      for (const [k, v] of Object.entries(w)) {
        if (k === 'AND' || k === 'OR' || k === 'NOT') (Array.isArray(v) ? v : [v]).forEach(walk);
        else if (k in this.model.fields) read.add(k);
      }
    };
    walk(args.where);
    return Object.keys(args.data).some((k) => read.has(k));
  }

  // A write's own filter, read as a write sees it: soft-deleted rows included.
  private _everyRow(where: any): any {
    return this._softDeleteField() ? { AND: [where ?? {}], _withDeleted: true } : (where ?? {});
  }

  async delete<A extends {
    where: WhereInput<F>;
    /** `false`: write without reading the row back; resolves to null. */
    select?: ISelect<F, R, SM> | false;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(
    args: A & NoBothSelectInclude<A>,
    _internal?: { tolerateMissing?: boolean },
  ): Promise<A extends { select: false } ? null : Find1<F, R, A, SM>> {
    assertKnownArgs('delete', args, ['where', 'select', 'include', 'omit']);
    this._assertWritable('delete');
    this._assertStrictWhere(args.where);
    const mk = this._modelKey();
    // Relations of a deleted row are read before it goes (Prisma does the
    // same): afterwards the row, and with a cascade its children, are gone.
    const noReturn = (args as any).select === false;
    const before = !noReturn && this._readsRelationsBack(args as any)
      ? await this.findFirst({ where: args.where, select: args.select, include: args.include, omit: args.omit } as any)
      : undefined;
    // v2: delete() is ALWAYS a hard delete (Prisma parity) — no schema magic.
    // For the recoverable path on models that declare a `.softDeleteAt()`
    // field, use softDelete() / softDeleteMany() and restore() / restoreMany().
    const delNode = buildDelete(mk, this.model, { where: args.where, many: false }, schema as any);
    if (noReturn) delNode.noReturn = true;
    const { doc, count } = this._walksCascades(mk)
      ? await this._deleteWithCascades(mk, args.where, false)
      : await this.adapter.executeDelete(delNode, this.model, { session: this.session });
    if (noReturn) {
      if (count > 0) return null as any;
      if (_internal?.tolerateMissing) return null as never;
      throw notFoundError(this.model.collection, args.where);
    }
    if (!doc) {
      if (_internal?.tolerateMissing) return null as never;
      throw notFoundError(this.model.collection, args.where);
    }
    if (before !== undefined) return (before ? this._pruneToSelect(before, args) : this.adapter.decodeOutbound(this.model, doc)) as any;
    return this._returnOne(doc, args);
  }

  async deleteMany(args: { where?: WhereInput<F> } = {}): Promise<{ count: number }> {
    assertKnownArgs('deleteMany', args, ['where']);
    this._assertWritable('deleteMany');
    this._assertStrictWhere(args?.where);
    const mk = this._modelKey();
    // v2: hard delete always. See softDeleteMany() for the recoverable path.
    if (this._walksCascades(mk)) return { count: (await this._deleteWithCascades(mk, args.where, true)).count };
    const node = buildDelete(
      mk, this.model,
      { where: args.where, many: true },
      schema as any,
    );
    const r = await this.adapter.executeDelete(node, this.model, { session: this.session });
    return { count: r.count };
  }

  // onDelete in the wrapper, for a database that cannot do it itself (Mongo,
  // DuckDB, IndexedDB). SQL dialects with real foreign keys never get here.
  private _walksCascades(mk: string): boolean {
    if (this.adapter.capabilities?.nativeCascades !== false) return false;
    return hasCascadeWork(getActiveSchema() as any, mk);
  }

  private async _deleteWithCascades(mk: string, where: any, many: boolean): Promise<{ doc?: any; count: number }> {
    const models = getActiveSchema() as any;
    const probed = await this._probeCascade(mk, models, where, many);
    if (probed) return probed;
    return runAtomic(this.adapter, this.session, async (s) => {
      const opts = { session: s ?? this.session };
      const fields = cascadeKeyFields(models, mk, this.model);
      const select = Object.fromEntries(fields.map((f) => [f, true]));
      const targets = await this.adapter.executeSelect(
        buildSelect(mk, this.model, { where, select, ...(many ? {} : { take: 1 }) }, many ? 'many' : 'one', schema as any),
        this.model, opts,
      );
      if (targets.length === 0) return { count: 0 };
      await applyCascades(this.adapter, opts.session, models, mk, this.model, targets);
      const delWhere = this._cascadeDeleteWhere(where, many, fields[0], targets);
      return this.adapter.executeDelete(buildDelete(mk, this.model, { where: delWhere, many }, schema as any), this.model, opts);
    });
  }

  // A single delete removes exactly the row whose children were walked. A
  // many-delete keeps its own filter, unless that filter reads a relation:
  // the walk has just deleted or re-pointed those children, so the filter no
  // longer matches the rows it matched a moment ago. Those go by key.
  private _cascadeDeleteWhere(where: any, many: boolean, pk: string, targets: any[]): any {
    if (!many) return { AND: [where ?? {}, { [pk]: targets[0][pk] }] };
    return whereReadsRelation(this.model, where) ? { [pk]: { in: targets.map((t) => t[pk]) } } : where;
  }

  // Outside a transaction, on an adapter that can say in the same round trip
  // which child relations hold rows: when none does, the delete is a single
  // statement and needs no transaction. Otherwise the walk runs in one as
  // usual, skipping the relations that were empty. Returns undefined to fall
  // through to the full walk.
  private async _probeCascade(mk: string, models: any, where: any, many: boolean): Promise<{ doc?: any; count: number } | undefined> {
    const adapter = this.adapter;
    if (!adapter.selectWithChildPresence || this.session !== undefined) return undefined;
    const fields = cascadeKeyFields(models, mk, this.model);
    const select = Object.fromEntries(fields.map((f) => [f, true]));
    const probed = await adapter.selectWithChildPresence(
      buildSelect(mk, this.model, { where, select, ...(many ? {} : { take: 1 }) }, many ? 'many' : 'one', schema as any),
      this.model, cascadeProbes(models, mk), {},
    );
    if (!probed) return undefined;
    const { rows: targets, present } = probed;
    if (targets.length === 0) return { count: 0 };
    const delWhere = this._cascadeDeleteWhere(where, many, fields[0], targets);
    const del = (opts: { session?: unknown }) =>
      adapter.executeDelete(buildDelete(mk, this.model, { where: delWhere, many }, schema as any), this.model, opts);
    if (!present.some(Boolean)) return del({});
    return runAtomic(adapter, undefined, async (s) => {
      await applyCascades(adapter, s, models, mk, this.model, targets, present);
      return del({ session: s });
    });
  }

  /**
   * Soft delete — set the model's `.softDeleteAt()` field to now() so the row
   * is hidden from reads (find/count auto-filter it) yet recoverable via
   * restore(). Returns the updated row, honouring the same select/include/omit
   * options as delete(). Throws if the model has no `.softDeleteAt()` field —
   * use delete() for a hard delete.
   */
  async softDelete<A extends {
    where: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A & NoBothSelectInclude<A>): Promise<Find1<F, R, A, SM>> {
    assertKnownArgs('softDelete', args, ['where', 'select', 'include', 'omit']);
    this._assertWritable('softDelete');
    const sd = this._requireSoftDeleteField('softDelete');
    return this.update(
      { ...args, data: { [sd]: new Date() } as any } as any,
      { semanticOp: 'softDelete' },
    ) as any;
  }

  /** Bulk soft delete — sets `.softDeleteAt()` on every matching row. */
  async softDeleteMany(args: { where?: WhereInput<F> } = {}): Promise<{ count: number }> {
    assertKnownArgs('softDeleteMany', args, ['where']);
    this._assertWritable('softDeleteMany');
    const sd = this._requireSoftDeleteField('softDeleteMany');
    return this.updateMany(
      { where: args.where, data: { [sd]: new Date() } as any },
      { semanticOp: 'softDeleteMany' },
    );
  }

  /**
   * Restore a soft-deleted row — clears the `.softDeleteAt()` field so the row
   * is active (visible to reads) again. Reaches soft-deleted rows directly:
   * update() does not apply the soft-delete read filter. Throws if the model
   * has no `.softDeleteAt()` field.
   */
  async restore<A extends {
    where: WhereInput<F>;
    select?: ISelect<F, R, SM>;
    include?: IInclude<R, SM>;
    omit?: { [K in keyof F]?: boolean };
  }>(args: A & NoBothSelectInclude<A>): Promise<Find1<F, R, A, SM>> {
    assertKnownArgs('restore', args, ['where', 'select', 'include', 'omit']);
    this._assertWritable('restore');
    const sd = this._requireSoftDeleteField('restore');
    return this.update(
      { ...args, data: { [sd]: null } as any } as any,
      { semanticOp: 'restore' },
    ) as any;
  }

  /** Bulk restore — clears `.softDeleteAt()` on every matching row. */
  async restoreMany(args: { where?: WhereInput<F> } = {}): Promise<{ count: number }> {
    assertKnownArgs('restoreMany', args, ['where']);
    this._assertWritable('restoreMany');
    const sd = this._requireSoftDeleteField('restoreMany');
    return this.updateMany(
      { where: args.where, data: { [sd]: null } as any },
      { semanticOp: 'restoreMany' },
    );
  }

  /**
   * Whole-table aggregates — `{ _count, _sum, _avg, _min, _max }` over every
   * row the `where` matches, with no grouping key.
   *
   *   const { _sum, _count } = await db.order.aggregate({
   *     where: { status: 'paid' },
   *     _sum: { total: true },
   *     _count: { _all: true },
   *   });
   *
   * It is `groupBy` with an empty `by`, unwrapped from the one-element array
   * that returns. Before 2.18.0 only the Mongo-pipeline form below existed,
   * so this shape threw "aggregate() needs a pipeline" — while being the form
   * the documentation used throughout.
   *
   * An all-zero-row table still returns an object: the counts are 0 and every
   * sum/avg/min/max is null, rather than `undefined` from an empty array.
   */
  async aggregate<const A extends AggregateArgs<F>>(args: A & CheckAggs<F, A>): Promise<AggregateResult<F, A>>;
  // Replaces Prisma's aggregateRaw — same signature, returns plain documents
  // with stringified ObjectIds for ergonomic parity.
  async aggregate(args: { pipeline: any[]; options?: any } | any[]): Promise<any[]>;
  async aggregate(args: any): Promise<any> {
    const AGGS = ['_count', '_avg', '_sum', '_min', '_max'] as const;
    if (
      args && !Array.isArray(args) && !Array.isArray(args.pipeline) &&
      AGGS.some((k) => args[k] !== undefined)
    ) {
      const rows = await this.groupBy({ ...args, by: [] } as any);
      if (rows.length > 0) return rows[0];
      // Zero rows grouped means zero rows matched. Hand back the shape the
      // caller asked for with empty values, so destructuring cannot explode.
      const empty: Record<string, any> = {};
      for (const bucket of AGGS) {
        const req = args[bucket];
        if (!req) continue;
        const out: Record<string, any> = {};
        for (const field of Object.keys(req)) {
          if (!req[field]) continue;
          out[field] = bucket === '_count' ? 0 : null;
        }
        empty[bucket] = out;
      }
      return empty;
    }
    return this._aggregatePipeline(args);
  }

  private async _aggregatePipeline(args: { pipeline: any[]; options?: any } | any[]): Promise<any[]> {
    // Accept both `aggregate({ pipeline })` and the bare-array form
    // `aggregate([...])`. The bare form used to fall through to an EMPTY
    // pipeline — a silent full-collection scan — because `args.pipeline` was
    // undefined. Anything that isn't a pipeline in either shape now throws.
    const raw = Array.isArray(args)
      ? args
      : Array.isArray(args?.pipeline)
        ? args.pipeline
        : undefined;
    if (!raw) {
      throw new Error(
        `[forge] aggregate() needs a pipeline: aggregate({ pipeline: [...] }) ` +
        `or aggregate([...]). Got ${args === null ? 'null' : typeof args}.`,
      );
    }
    // Coerce MongoDB extended-JSON markers in the pipeline ({$oid, $date})
    // to native ObjectId/Date — Prisma's aggregateRaw did this transparently.
    const pipeline = coerceExtendedJSON(raw);
    const options = Array.isArray(args) ? undefined : args.options;
    const docs = await this.collection
      .aggregate(pipeline, { ...options, ...this.sessOpt })
      .toArray();
    return docs.map(stringifyObjectIds);
  }

  // Recompute a materialised view's contents from its source definition.
  //   PG     → REFRESH MATERIALIZED VIEW [CONCURRENTLY]
  //   MySQL  → TRUNCATE + INSERT … SELECT from the view's `sql`
  //   SQLite → DELETE + INSERT … SELECT from the view's `sql`
  //   Mongo  → re-run the $merge/$out pipeline
  // No-ops (with a thrown error) on non-materialised models.
  async refresh(opts: { concurrently?: boolean } = {}): Promise<void> {
    const view = (this.model as any).view;
    if (!view?.materialised) {
      throw new Error(
        `[forge] refresh() is only valid on a materialised view. ` +
        `'${this.model.collection}' is ${view ? 'a plain view' : 'a table'}. ` +
        `Declare it with .asView({ materialised: true, ... }).`,
      );
    }
    if (typeof (this.adapter as any).refreshView !== 'function') {
      throw new Error(`[forge] adapter '${this.adapter.kind}' does not implement materialised-view refresh.`);
    }
    await (this.adapter as any).refreshView(this.model, { ...opts, session: this.session });
  }

  // Auto-refresh on an interval. Returns a stop() that clears the timer — the
  // caller owns the lifecycle (no hidden leaked timers). Uses the model's
  // declared `.asView({ refreshEvery })` value, or pass one explicitly.
  scheduleRefresh(every?: string): () => void {
    const spec = every ?? (this.model as any).view?.refreshEvery;
    const ms = parseDuration(spec);
    if (!ms) throw new Error(`[forge] scheduleRefresh needs a duration like '30s' / '5m' / '1h' (got ${JSON.stringify(spec)})`);
    const timer = setInterval(() => { void this.refresh().catch(() => { /* swallow — surfaced via $on('error') */ }); }, ms);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();  // don't keep the process alive
    return () => clearInterval(timer);
  }

  // Return the soft-delete field name if the model has one.
  private _softDeleteField(): string | undefined {
    for (const [name, f] of Object.entries(this.model.fields)) {
      if ((f as any).softDeleteAt) return name;
    }
    return undefined;
  }

  // Resolve the soft-delete field or throw a clear error. Used by
  // softDelete/softDeleteMany/restore/restoreMany — operations that are
  // meaningless without a `.softDeleteAt()` field.
  private _requireSoftDeleteField(op: string): string {
    const sd = this._softDeleteField();
    if (!sd) {
      throw new Error(
        `[forge] ${op}() requires a field declared with .softDeleteAt() on ` +
        `'${this.model.collection}'. Either add one, or use delete() for a hard delete.`,
      );
    }
    return sd;
  }

  // Augment a `where` object to exclude soft-deleted rows. Opt out by passing
  // `where: { ..., _withDeleted: true }` (deleted via the strip step before
  // building IR).
  private _withSoftDeleteFilter(args: any): any {
    const sd = this._softDeleteField();
    if (!sd || !args) return args;
    const where = args.where ?? {};
    if (where._withDeleted) {
      const { _withDeleted: _, ...rest } = where;
      return { ...args, where: rest };
    }
    if (Object.prototype.hasOwnProperty.call(where, sd)) return args;  // user filtered explicitly
    return { ...args, where: { ...where, [sd]: null } };
  }

  private async _find(args: any, hardLimit: number | undefined, uniqueRow = false): Promise<any[]> {
    // Build an IR SelectNode and hand it to the executor — the
    // adapter-agnostic boundary; SQL adapters consume the same node shape.
    this._assertStrictWhere(args?.where);
    const mk = this._modelKey();
    args = this._withSoftDeleteFilter(args);
    const cardinality: 'one' | 'many' = hardLimit === 1 ? 'one' : 'many';
    const node = buildSelect(mk, this.model, args ?? {}, cardinality, schema as any);
    if (node.lock) this._assertCanLock(node.lock);
    if (node.cursor && !(await this._positionCursor(node))) return [];
    // If a hardLimit was specified (findFirst path), honour it even when the
    // user passed no take/limit.
    if (hardLimit != null && !uniqueRow && (node.limit == null || node.limit > hardLimit)) {
      node.limit = hardLimit;
    }
    const keyed = withJoinKeys(node);
    const rows = await this.adapter.executeSelect(keyed.node, this.model, { session: this.session });
    stripKeys(rows, keyed.added);
    return rows;
  }

  /**
   * A cursor names a row; the page is the rows after it in the orderBy
   * order. The keyset comparison can use the cursor values directly only
   * when the cursor fields ARE the orderBy. Otherwise (the Prisma idiom
   * `cursor: { id }, orderBy: { views: 'desc' }`) it compared ids, and the
   * page was wrong without an error. The cursor row is read for its orderBy
   * values, and the cursor fields become the tie-breaker. False: no such row.
   */
  private async _positionCursor(node: any): Promise<boolean> {
    const order: Array<{ field: string; direction: 'asc' | 'desc'; nearTo?: unknown; agg?: unknown }> = node.orderBy ?? [];
    const keys = Object.keys(node.cursor.fields);
    for (const k of keys) {
      if (!(k in this.model.fields)) throw new Error(`[forge] cursor field '${k}' is not a field of '${this.model.collection}'.`);
    }
    if (order.length === 0 || (order.length === keys.length && order.every((e, i) => e.field === keys[i] && !e.nearTo))) return true;
    if (order.some((e) => e.nearTo || e.agg || !(e.field in this.model.fields))) {
      throw new Error(`[forge] cursor on '${this.model.collection}' with this orderBy is not supported: the cursor needs plain column sorts.`);
    }
    const need = [...new Set([...order.map((e) => e.field), ...keys])];
    const [row] = await this._find({ where: { ...node.cursor.fields }, select: Object.fromEntries(need.map((f) => [f, true])) }, 1);
    if (!row) return false;
    const fields: Record<string, unknown> = {};
    for (const e of order) {
      if (row[e.field] == null) {
        throw new Error(
          `[forge] the cursor row's '${e.field}' is null; paging after it by orderBy '${e.field}' is not supported. ` +
          `Order by a non-null column, or add a filter that excludes nulls.`,
        );
      }
      fields[e.field] = row[e.field];
    }
    const orderBy = [...order];
    for (const k of keys) {
      if (k in fields) continue;
      fields[k] = row[k];
      orderBy.push({ field: k, direction: 'asc' });
    }
    node.cursor = { fields };
    node.orderBy = orderBy;
    return true;
  }

  // A row lock lives until the transaction ends. Outside one, Postgres runs
  // the SELECT in its own implicit transaction and drops the lock the moment
  // the rows come back — the call would read as "locked" and lock nothing.
  private _assertCanLock(lock: RowLockSpec): void {
    // Throws for a dialect with no row locks, or a mode it cannot take.
    rowLockSql(this.adapter.kind, lock);
    if (!this.session) {
      throw new Error(
        `[forge] lock: on '${this.model.collection}' outside a transaction locks nothing — ` +
        `the lock is released as soon as the SELECT returns. Call it on the tx inside ` +
        `db.$transaction(async (tx) => …).`,
      );
    }
  }

  private async _returnOne(
    rawDoc: any,
    args: { select?: any; include?: any; omit?: any },
  ): Promise<any> {
    if (!rawDoc) return rawDoc;
    const decoded = this.adapter.decodeOutbound(this.model, rawDoc);
    if (this._readsRelationsBack(args)) {
      // The SQL adapters hydrate inside their select executor and nowhere
      // else, so a write with `include` came back without its relations
      // (and Mongo's ignored a nested `select`). Read the written row once
      // more through that executor.
      const pk = this._pkField();
      const [row] = await this._find(
        { where: { [pk]: decoded[pk], ...(this._softDeleteField() ? { _withDeleted: true } : {}) },
          select: args.select, include: args.include, omit: args.omit }, 1);
      return row ? this._pruneToSelect(row, args) : decoded;
    }
    const rows = [decoded];
    // Reuse the IR's projection plan + the executor's hydration helper so writes
    // get the exact same select/include/omit semantics as reads.
    const { projection, hydration } = buildProjection(this.model, args, schema as any);
    await this.adapter.applyProjectionAndHydration(
      rows, this.model, { projection, hydration }, { session: this.session },
    );
    // When `select` is exclusive, prune the row to just the requested scalar
    // keys (plus already-hydrated relations). The executor's projection only
    // controls what Mongo returns; for writes we already hold a full doc.
    if (projection?.exclusive && projection.fields.length) {
      const kept = new Set(projection.fields);
      if (hydration) for (const h of hydration) kept.add(h.name);
      if (projection.counts.length) kept.add('_count');
      for (const a of projection.relAggs ?? []) kept.add(a.bucket);
      const pruned: any = {};
      for (const k of Object.keys(rows[0])) if (kept.has(k)) pruned[k] = rows[0][k];
      return pruned;
    }
    // When `omit` is in play, drop the listed scalars from the doc.
    if (projection?.omit?.length) {
      const drop = new Set(projection.omit);
      const out: any = {};
      for (const k of Object.keys(rows[0])) if (!drop.has(k)) out[k] = rows[0][k];
      return out;
    }
    return rows[0];
  }

  // A `select` of plain columns narrows what the write hands back (RETURNING,
  // or MySQL's read-back), so only those columns are sent and decoded.
  private _scalarReturning(args: { select?: any }): { returning?: { select: Record<string, true> } } {
    const sel = args.select;
    if (!sel || typeof sel !== 'object') return {};
    const keys = Object.keys(sel).filter((k) => sel[k]);
    if (!keys.length || !keys.every((k) => sel[k] === true && this.model.fields[k] != null)) return {};
    return { returning: { select: Object.fromEntries(keys.map((k) => [k, true as const])) } };
  }

  // A read may carry keys an exclusive `select` did not ask for (Mongo's
  // `_id`); a write hands back exactly the selection.
  private _pruneToSelect(row: any, args: { select?: any; include?: any; omit?: any }): any {
    const { projection, hydration } = buildProjection(this.model, args, schema as any);
    if (!projection?.exclusive || !projection.fields.length) return row;
    const kept = new Set([
      ...projection.fields, ...(hydration ?? []).map((h) => h.name),
      ...(projection.counts.length ? ['_count'] : []), ...(projection.relAggs ?? []).map((a) => a.bucket),
    ]);
    const pruned: any = {};
    for (const k of Object.keys(row)) if (kept.has(k)) pruned[k] = row[k];
    return pruned;
  }

  // The parent-side key values nested inverse writes join on, when `where`
  // pins them by plain equality (`{ id: 'u1' }`); null otherwise.
  private _keysFromWhere(where: any, nested: NestedSpec[]): Record<string, unknown> | null {
    if (!where || typeof where !== 'object') return null;
    const out: Record<string, unknown> = {};
    for (const sp of nested) {
      if (sp.rel.kind === 'one' && !sp.rel.inverse) return null;
      const v = where[sp.rel.refs];
      if (v == null || typeof v === 'object') return null;
      out[sp.rel.refs] = v;
    }
    return out;
  }

  private _readsRelationsBack(args: { select?: any; include?: any }): boolean {
    // IndexedDB hydrates the written row itself; every other adapter only
    // does it right inside its select (Mongo applied no nested `select`).
    if (this.adapter.kind === 'indexeddb') return false;
    const wants = (o: any) => !!o && typeof o === 'object' && Object.keys(o).some((key) => {
      if (!o[key]) return false;
      return key === '_count' || this.model.relations()[key] != null;
    });
    return wants(args.include) || wants(args.select);
  }

  private _pkField(): string {
    return Object.entries(this.model.fields).find(([, fd]) => (fd as any).kind === 'id')?.[0] ?? 'id';
  }

  // Prisma lets you write `parent.create({ data: { ..., rel: { create: {...} } } })`.
  // We split this into a scalar payload (passed to insertOne/updateOne) and a
  // list of nested operations to apply post-write. Inverse-side many relations
  // get FK-injected child writes; owning one-side `connect` rewrites the FK on
  // the parent's scalar payload.
  private _splitNestedWrites(data: any, forCreate: boolean): {
    scalar: any;
    nested: NestedSpec[];
  } {
    const scalar: any = {};
    const nested: NestedSpec[] = [];
    if (!data || typeof data !== 'object') return { scalar: data ?? {}, nested };

    const rels = this.model.relations();

    for (const key of Object.keys(data)) {
      const rel = rels[key];
      const value = data[key];

      if (!rel) {
        scalar[key] = value;
        continue;
      }

      // Pure null/undefined on a relation key — ignore (matches Prisma).
      if (value == null) continue;

      if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[forge] ${this.model.collection}.${key}: a relation takes an object of nested writes ({ connect }, { create }, …).`);
      }
      // An op this relation cannot run throws. Unknown ops, a second op
      // on a to-one, set, owning-side delete / upsert and connect by a
      // non-id key were dropped without a word.
      const ops = Object.keys(value).filter((k) => value[k] !== undefined);
      const allowed = nestedOpsFor(rel, forCreate);
      for (const k of ops) {
        if (!allowed.includes(k)) {
          throw new Error(
            `[forge] ${this.model.collection}.${key}: '${k}' is not a nested write here. ` +
            `Allowed${forCreate ? ' in a create' : ''}: ${allowed.join(', ')}.`,
          );
        }
      }

      // Owning one-side relation (parent holds FK).
      if (rel.kind === 'one' && !rel.inverse) {
        if (ops.length > 1) {
          throw new Error(`[forge] ${this.model.collection}.${key}: give one nested write for a to-one relation, got ${ops.join(', ')}.`);
        }
        const op = ops[0];
        if (op === 'disconnect') {
          if (value.disconnect !== true && value.disconnect !== false) {
            throw new Error(`[forge] ${this.model.collection}.${key}.disconnect takes true.`);
          }
          if (value.disconnect) scalar[rel.on] = null;
        } else if (op) {
          // connect is looked up before the write (a missing target throws,
          // and any unique key works); the rest run around it.
          nested.push({ rel, op: op as NestedSpec['op'], data: value[op] });
        }
        continue;
      }

      // Inverse-side relations — collect for post-write.
      if (value.create) nested.push({ rel, op: 'create', data: value.create });
      if (value.createMany?.data)
        nested.push({ rel, op: 'createMany', data: value.createMany.data });
      if (value.connect)
        nested.push({ rel, op: 'connect', data: value.connect });
      if (value.connectOrCreate)
        nested.push({ rel, op: 'connectOrCreate', data: value.connectOrCreate });
      if (value.disconnect)
        nested.push({ rel, op: 'disconnect', data: value.disconnect });
      if (value.set !== undefined) nested.push({ rel, op: 'set', data: value.set });
      // Updates before deletes, as Prisma runs them: a `deleteMany` filter
      // sees the rows as the `update` / `upsert` in the same call left them.
      if (!forCreate) {
        if (value.update) nested.push({ rel, op: 'update', data: value.update });
        if (value.updateMany) nested.push({ rel, op: 'updateMany', data: value.updateMany });
        if (value.upsert) nested.push({ rel, op: 'upsert', data: value.upsert });
      }
      if (value.delete) nested.push({ rel, op: 'delete', data: value.delete });
      if (value.deleteMany)
        nested.push({ rel, op: 'deleteMany', data: value.deleteMany });
    }

    return { scalar, nested };
  }

  private async _applyNestedWrites(parentDoc: any, nested: NestedSpec[]) {
    for (const spec of nested) {
      const { rel, op } = spec;
      const target = (schema as any)[rel.target] as ModelDef<any>;
      if (!target) {
        throw new Error(
          `[Database] nested write target '${rel.target}' is not in the schema map`,
        );
      }
      // CRITICAL: pass _adapter and _strict so nested writes against the
      // target hit the same dialect. Dropping them silently falls through
      // to the default Mongo singleton, which would write to Mongo (or
      // fail to connect) when the outer wrapper is Postgres / MySQL /
      // SQLite.
      const targetWrapper = this._wrapperFor(target);

      // Parent ref value — used as the child's FK target.
      const parentRef =
        rel.refs === 'id'
          ? parentDoc._id ?? parentDoc.id
          : parentDoc[rel.refs];
      const fkValue =
        parentRef && typeof parentRef === 'object' && 'toString' in parentRef
          ? parentRef.toString()
          : parentRef;

      const childFkField = rel.on;

      if (op === 'create' && !rel.inverse && rel.kind === 'one') {
        // Owning side on an update: the target is made first, then this row
        // points at it.
        const d = Array.isArray(spec.data) ? spec.data[0] : spec.data;
        const made = await targetWrapper.create({ data: d });
        const tId = (made as any)?.[rel.refs] ?? (made as any)?.id;
        await this.update({ where: { id: parentDoc._id ?? parentDoc.id } as any, data: { [rel.on]: tId } as any });
        parentDoc[rel.on] = tId;
        continue;
      }
      if (op === 'create') {
        const items = (Array.isArray(spec.data) ? spec.data : [spec.data])
          .map((d: any) => targetWrapper._splitNestedWrites({ ...d, [childFkField]: fkValue }, true));
        await targetWrapper._insertRows(items, targetWrapper.session, false);
        continue;
      }
      if (op === 'createMany') {
        const items = (spec.data as any[]).map((d) => ({
          ...d,
          [childFkField]: fkValue,
        }));
        await targetWrapper.createMany({ data: items });
        continue;
      }
      // A nested write reaches this parent's children only. Without the FK
      // in the filter, `posts: { deleteMany: {} }` emptied the whole table
      // and `posts: { delete: { id } }` removed another user's post.
      const own = (where: any) => {
        const fk = { [childFkField]: fkValue };
        const w = definedKeys(where);
        return w && Object.keys(w).length ? { AND: [w, fk] } : fk;
      };
      // A write to one child must name it. `delete: { id: undefined }` had
      // no filter left but the FK, and removed an arbitrary child.
      const ownOne = (where: any) => own(namedRow(target, where, `${op} on ${target.collection}`));
      if (op === 'connect') {
        // Any unique key names the row (connect by a non-id key was skipped).
        const targets = Array.isArray(spec.data) ? spec.data : [spec.data];
        for (const t of targets) {
          await targetWrapper.update({
            where: namedRow(target, t, `connect to ${target.collection}`),
            data: { [childFkField]: fkValue },
            select: false,
          } as any);
        }
        continue;
      }
      if (op === 'disconnect') {
        if (rel.kind === 'one') {
          if (spec.data !== true) throw new Error(`[forge] disconnect of a to-one relation takes true.`);
          await targetWrapper.updateMany({ where: own({}), data: { [childFkField]: null } as any });
          continue;
        }
        const targets = Array.isArray(spec.data) ? spec.data : [spec.data];
        for (const t of targets) {
          await targetWrapper.updateMany({ where: ownOne(t), data: { [childFkField]: null } as any });
        }
        continue;
      }
      if (op === 'set') {
        // Replace the connected set: unlink the children not listed, link
        // the listed ones. It was skipped without a word.
        const list: any[] = (Array.isArray(spec.data) ? spec.data : [spec.data])
          .map((t) => namedRow(target, t, `set on ${target.collection}`));
        if (!(target.fields[childFkField] as any)?.optional) {
          throw new Error(
            `[forge] set on ${target.collection}: '${childFkField}' is required, so the children it drops cannot be unlinked. ` +
            `Delete them (deleteMany) and connect the rest instead.`,
          );
        }
        const keep = list.length ? { NOT: { OR: list } } : undefined;
        await targetWrapper.updateMany({ where: keep ? { AND: [keep, { [childFkField]: fkValue }] } : { [childFkField]: fkValue }, data: { [childFkField]: null } as any });
        for (const t of list) {
          await targetWrapper.update({ where: t, data: { [childFkField]: fkValue }, select: false } as any);
        }
        continue;
      }
      if (op === 'delete' && !rel.inverse && rel.kind === 'one') {
        // Owning to-one: the row this one points at. The FK is cleared
        // first, so the link never names a deleted row.
        const ref = parentDoc[rel.on];
        if (ref == null) throw notFoundError(target.collection, { [rel.refs]: ref });
        if (!(this.model.fields[rel.on] as any)?.optional) {
          throw new Error(
            `[forge] delete of ${target.collection} from ${this.model.collection}: '${rel.on}' is required, ` +
            `so this row cannot lose it. Delete the ${target.collection} row directly.`,
          );
        }
        const extra = spec.data === true ? {} : definedKeys(spec.data);
        await this.update({ where: { id: parentDoc._id ?? parentDoc.id } as any, data: { [rel.on]: null } as any, select: false } as any);
        parentDoc[rel.on] = null;
        await targetWrapper.delete({ where: Object.keys(extra).length ? { AND: [extra, { [rel.refs]: ref }] } : { [rel.refs]: ref }, select: false } as any);
        continue;
      }
      if (op === 'upsert' && !rel.inverse && rel.kind === 'one') {
        // Owning to-one: update the row this one points at, or create one
        // and point at it. It was dropped without a word.
        const it = spec.data ?? {};
        const ref = parentDoc[rel.on];
        const existing = ref != null ? await targetWrapper.findFirst({ where: { [rel.refs]: ref } as any }) : null;
        if (existing) {
          await targetWrapper.update({ where: { [rel.refs]: ref } as any, data: it.update ?? {}, select: false } as any);
        } else {
          const made: any = await targetWrapper.create({ data: it.create ?? {} });
          const tId = made?.[rel.refs] ?? made?.id;
          await this.update({ where: { id: parentDoc._id ?? parentDoc.id } as any, data: { [rel.on]: tId } as any, select: false } as any);
          parentDoc[rel.on] = tId;
        }
        continue;
      }
      if (op === 'update' && !rel.inverse && rel.kind === 'one') {
        // Owning to-one: the row this parent points at.
        const d = wrapsData(target, spec.data) ? spec.data.data : spec.data;
        const ref = parentDoc[rel.on];
        if (ref == null) throw notFoundError(target.collection, { [rel.refs]: ref });
        await targetWrapper.update({ where: { [rel.refs]: ref } as any, data: d, select: false } as any);
        continue;
      }
      if (op === 'update') {
        // To-many: `{ where, data }` (or a list of them). To-one: the data
        // itself, or `{ data }`.
        const items: any[] = rel.kind === 'many'
          ? (Array.isArray(spec.data) ? spec.data : [spec.data])
          : [wrapsData(target, spec.data) ? { where: spec.data.where, data: spec.data.data } : { data: spec.data }];
        for (const it of items) {
          await targetWrapper.update({ where: rel.kind === 'many' ? ownOne(it.where) : own(it.where), data: it.data, select: false } as any);
        }
        continue;
      }
      if (op === 'updateMany') {
        const items: any[] = Array.isArray(spec.data) ? spec.data : [spec.data];
        for (const it of items) await targetWrapper.updateMany({ where: own(it.where), data: it.data });
        continue;
      }
      if (op === 'upsert') {
        const items: any[] = Array.isArray(spec.data) ? spec.data : [spec.data];
        for (const it of items) {
          await targetWrapper.upsert({
            where: rel.kind === 'many' ? it.where : (it.where ?? { [childFkField]: fkValue }),
            create: { ...(it.create ?? {}), [childFkField]: fkValue },
            update: it.update ?? {},
            select: false,
          } as any);
        }
        continue;
      }
      if (op === 'delete') {
        const targets = rel.kind === 'one' && spec.data === true ? [{}] : (Array.isArray(spec.data) ? spec.data : [spec.data]);
        for (const t of targets) {
          await targetWrapper.delete({ where: rel.kind === 'many' ? ownOne(t) : own(t), select: false } as any);
        }
        continue;
      }
      if (op === 'deleteMany') {
        const items: any[] = Array.isArray(spec.data) ? spec.data : [spec.data];
        for (const w of items) await targetWrapper.deleteMany({ where: own(w) });
        continue;
      }
      if (op === 'connectOrCreate') {
        // Prisma shape: { where: WhereUniqueInput, create: CreateInput }
        // either array (inverse-many) or single (owning-one).
        const items: any[] = Array.isArray(spec.data) ? spec.data : [spec.data];
        for (const it of items) {
          if (!it?.where) throw new Error(`[forge] connectOrCreate on ${target.collection} needs a where (and a create); it was skipped without one.`);
          let existing: any = await targetWrapper.findFirst({ where: it.where });
          if (!existing) {
            // For inverse-many side, attach FK pointing back at parent.
            const createData = rel.inverse
              ? { ...(it.create ?? {}), [childFkField]: fkValue }
              : (it.create ?? {});
            existing = await targetWrapper.create({ data: createData });
          } else if (rel.inverse) {
            // Already exists — make sure FK points at this parent.
            const tId = existing[rel.refs] ?? existing.id ?? existing._id;
            if (existing[childFkField] !== fkValue) {
              await targetWrapper.update({
                where: { id: tId } as any,
                data: { [childFkField]: fkValue } as any,
              });
            }
          } else {
            // Owning-one side: set parent's FK to the resolved target's refs.
            const tId = existing[rel.refs] ?? existing.id ?? existing._id;
            parentDoc[rel.on] = tId;
          }
        }
        // Persist the FK mutated for owning-one connectOrCreate. Use the
        // wrapper's own update so it flows through the adapter.
        if (!rel.inverse && parentDoc._id && parentDoc[rel.on] != null) {
          await this.update({
            where: { id: parentDoc._id ?? parentDoc.id } as any,
            data: { [rel.on]: parentDoc[rel.on] } as any,
          });
        }
        continue;
      }
    }
  }
}

// The nested writes each relation side takes (Prisma's set).
function nestedOpsFor(rel: RelationDef, forCreate: boolean): string[] {
  if (rel.kind === 'one' && !rel.inverse) {
    return forCreate ? ['connect', 'connectOrCreate', 'create'] : ['connect', 'connectOrCreate', 'create', 'disconnect', 'update', 'upsert', 'delete'];
  }
  if (forCreate) return ['create', 'createMany', 'connect', 'connectOrCreate'];
  return rel.kind === 'one'
    ? ['create', 'connect', 'connectOrCreate', 'disconnect', 'update', 'upsert', 'delete']
    : ['create', 'createMany', 'connect', 'connectOrCreate', 'disconnect', 'set', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany'];
}

function definedKeys(where: any): any {
  if (!where || typeof where !== 'object') return where;
  return Object.fromEntries(Object.entries(where).filter(([, v]) => v !== undefined));
}

// A where that names one row: some key with a value. `{ id: undefined }`
// is no filter at all, and a write meant for one row would hit any.
function namedRow(target: ModelDef<any>, where: any, what: string): any {
  const w = definedKeys(where);
  if (!w || typeof w !== 'object' || Object.keys(w).length === 0) {
    throw new Error(`[forge] ${what} needs a where that names the row; got ${JSON.stringify(where ?? null)}.`);
  }
  void target;
  return w;
}

function whereReadsRelation(model: ModelDef<any>, where: any): boolean {
  if (!where || typeof where !== 'object') return false;
  const rels = model.relations();
  for (const k of Object.keys(where)) {
    const v = where[k];
    if (k === 'AND' || k === 'OR' || k === 'NOT') {
      if ((Array.isArray(v) ? v : [v]).some((w) => whereReadsRelation(model, w))) return true;
    } else if (rels[k]) return true;
  }
  return false;
}

// A to-one nested `update` is either the data itself or `{ where?, data }`
// (Prisma accepts both). A model with a real `data` column is the first.
function wrapsData(target: ModelDef<any>, v: any): boolean {
  return !!v && typeof v === 'object' && 'data' in v && !('data' in target.fields)
    && Object.keys(v).every((k) => k === 'data' || k === 'where');
}

// A connectOrCreate `where` the wrapper can match in memory: scalar fields of
// the target compared by plain equality. Anything else (an operator object, a
// composite-unique key, a relation) is looked up row by row instead.
function isPlainEqWhere(target: ModelDef<any>, where: any): boolean {
  if (!where || typeof where !== 'object') return false;
  const keys = Object.keys(where);
  if (keys.length === 0) return false;
  for (const k of keys) {
    if (!(k in target.fields)) return false;
    const v = where[k];
    const t = typeof v;
    if (t !== 'string' && t !== 'number' && t !== 'boolean' && t !== 'bigint') return false;
  }
  return true;
}

function matchesPlainWhere(row: any, where: any): boolean {
  if (!row) return false;
  for (const k of Object.keys(where)) {
    const rv = row[k] ?? (k === 'id' ? row._id : undefined);
    if (rv == null || String(rv) !== String(where[k])) return false;
  }
  return true;
}

function whereKey(where: any): string {
  return JSON.stringify(Object.keys(where).sort().map((k) => [k, String(where[k])]));
}

// One key shared by every where (the usual unique `name` / `slug`) is an IN.
function lookupWhere(wheres: any[]): any {
  const keys = Object.keys(wheres[0]);
  if (keys.length === 1 && wheres.every((w) => Object.keys(w).length === 1 && keys[0] in w)) {
    return { [keys[0]]: { in: wheres.map((w) => w[keys[0]]) } };
  }
  return { OR: wheres };
}

function dedupeWheres(wheres: any[]): any[] {
  const seen = new Set<string>();
  return wheres.filter((w) => {
    const k = whereKey(w);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// Rows strictly after `last` in the order `keys`:
//   (k1 > v1) OR (k1 = v1 AND k2 > v2) OR ...
function keysetAfter(keys: Array<{ field: string; dir: 'asc' | 'desc' }>, last: any): any {
  const ors: any[] = [];
  for (let i = 0; i < keys.length; i++) {
    const and: any[] = [];
    for (let j = 0; j < i; j++) and.push({ [keys[j].field]: last[keys[j].field] });
    and.push({ [keys[i].field]: { [keys[i].dir === 'asc' ? 'gt' : 'lt']: last[keys[i].field] } });
    ors.push(and.length === 1 ? and[0] : { AND: and });
  }
  return ors.length === 1 ? ors[0] : { OR: ors };
}

// Parse a simple duration string ('30s', '5m', '1h', '2d') to ms. Returns
// undefined for unparseable input so callers can give a clear error.
export function parseDuration(spec: string | undefined): number | undefined {
  if (!spec || typeof spec !== 'string') return undefined;
  const m = /^(\d+)\s*(ms|s|m|h|d)$/.exec(spec.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2];
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return n * mult;
}

// Internal: stringify ObjectId leaks in aggregation output.
// Dates and other BSON scalar types (Decimal128, Binary, …) pass through
// untouched — recursing into them would flatten them to `{}` since they
// have no enumerable keys.
function stringifyObjectIds(doc: any): any {
  if (doc == null || typeof doc !== 'object') return doc;
  if (doc instanceof Date) return doc;
  if (doc._bsontype === 'ObjectId') return doc.toString();
  if (doc._bsontype) return doc;
  const out: any = Array.isArray(doc) ? [] : {};
  for (const k of Object.keys(doc)) {
    const v = (doc as any)[k];
    const key = k === '_id' ? 'id' : k;
    if (v && typeof v === 'object' && v._bsontype === 'ObjectId') {
      out[key] = v.toString();
    } else if (v instanceof Date) {
      out[key] = v;
    } else if (v && typeof v === 'object' && v._bsontype) {
      out[key] = v;
    } else if (v && typeof v === 'object') {
      out[key] = stringifyObjectIds(v);
    } else {
      out[key] = v;
    }
  }
  return out;
}

export { DbKnownError };

// Exported for unit tests only — not part of the public API.
export { stringifyObjectIds as __stringifyObjectIds };

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    return new Date(a as any).getTime() === new Date(b as any).getTime();
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return String(a) === String(b) && JSON.stringify(a) === JSON.stringify(b);
  }
  return String(a) === String(b) && typeof a === typeof b;
}
