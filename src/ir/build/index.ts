import type { ModelDef } from '../../schema/types';
import type {
  CountNode,
  DeleteNode,
  GroupByNode,
  InsertNode,
  RelationPlan,
  RowLockSpec,
  RowLockStrength,
  SelectNode,
  UpdateNode,
} from '../types';
import { buildCursor } from './cursor';
import { buildOrderBy } from './orderby';
import { buildProjection } from './projection';
import { softDeleteField, withSoftDeleteFilter } from './soft-delete';
import { buildUpdateData } from './data';
import { buildWhereTree, vanishedWhereError, whereVanished, type SchemaContext } from './where';

// High-level entrypoints used by CollectionWrapper (and `compile.*` paths) to
// turn user args into IR nodes. Each builder is pure — no driver imports.
//
// Pass `schema` to enable schema-aware recursion (deep relation where, nested
// relation include with where/orderBy/take). Without schema, builders degrade
// to single-level.

export interface BuildSelectArgs {
  where?: any;
  select?: any;
  include?: any;
  omit?: any;
  orderBy?: any;
  take?: number;
  limit?: number;
  skip?: number;
  offset?: number;
  cursor?: any;
  distinct?: string[];
  lock?: RowLockOption;
}

/**
 * The `lock:` option on findFirst / findUnique / findMany.
 *
 *   lock: 'update'                                  // FOR UPDATE
 *   lock: { mode: 'update', skipLocked: true }      // FOR UPDATE SKIP LOCKED
 *   lock: { mode: 'share', nowait: true }           // FOR SHARE NOWAIT
 */
export type RowLockOption =
  | RowLockStrength
  | { mode: RowLockStrength; nowait?: boolean; skipLocked?: boolean };

const LOCK_STRENGTHS: readonly RowLockStrength[] = ['update', 'noKeyUpdate', 'share', 'keyShare'];

export function normaliseLock(lock: RowLockOption | undefined): RowLockSpec | undefined {
  if (lock == null) return undefined;
  const mode = typeof lock === 'string' ? lock : lock.mode;
  if (!LOCK_STRENGTHS.includes(mode)) {
    throw new Error(
      `[forge] lock: '${String(mode)}' is not a lock mode. Use one of ` +
      `${LOCK_STRENGTHS.map((m) => `'${m}'`).join(', ')}.`,
    );
  }
  if (typeof lock === 'string') return { strength: mode };
  if (lock.nowait && lock.skipLocked) {
    throw new Error(`[forge] lock: nowait and skipLocked cannot both be set — one fails, the other skips.`);
  }
  return {
    strength: mode,
    ...(lock.nowait ? { wait: 'nowait' as const } : lock.skipLocked ? { wait: 'skipLocked' as const } : {}),
  };
}

export function buildSelect(
  modelKey: string,
  model: ModelDef<any>,
  args: BuildSelectArgs | undefined,
  cardinality: 'one' | 'many',
  schema?: SchemaContext,
): SelectNode {
  const a = args ?? {};
  const { projection, hydration } = buildProjection(model, a, schema);
  const where = buildWhereTree(model, a.where, schema);
  if (whereVanished(a.where, where)) {
    throw vanishedWhereError(
      cardinality === 'one' ? 'findFirst/findUnique' : 'findMany',
      model.collection,
      a.where,
    );
  }
  const node: SelectNode = {
    kind: 'select',
    model: modelKey,
    cardinality,
    where,
    projection,
    hydration: hydration ? materialiseHydration(hydration, schema) : undefined,
    orderBy: buildOrderBy(a.orderBy, 'select'),
    limit: a.take ?? a.limit,
    offset: a.skip ?? a.offset,
    cursor: buildCursor(a.cursor),
    distinct: a.distinct?.length ? a.distinct : undefined,
  };
  const lock = normaliseLock(a.lock);
  if (lock) node.lock = lock;
  return node;
}

// Turn each RelationPlan's stashed __rawArgs / __target into a full nested
// SelectNode. This is what makes hydration recursive at the IR level: an
// adapter executing a SelectNode can find a fully-resolved sub-SelectNode for
// each related entity to fetch.
//
// Soft-delete scoping happens here too, against the TARGET model's own
// `.softDeleteAt()` field — a `User` include of `posts` is scoped by `Post`'s
// column. Depth comes for free: a sub-node's own hydration is materialised by
// the recursive buildSelect call below.
function materialiseHydration(
  hydration: RelationPlan[],
  schema?: SchemaContext,
): RelationPlan[] {
  if (!schema) return hydration;
  return hydration.map((rp) => {
    const target = (rp.nested as any)?.__target ?? rp.target;
    const targetModel = schema[target];
    if (!targetModel) return rp;
    const raw = (rp.nested as any)?.__rawArgs;
    // A bare `include: { posts: true }` carries no nested args, so the old
    // `if (!raw) return rp` skipped it — and that is exactly the shape that
    // leaked soft-deleted rows. Build a node for it anyway when the target
    // has a soft-delete column to filter on.
    if (!raw && !softDeleteField(targetModel)) return rp;
    const args = withSoftDeleteFilter(targetModel, raw ?? {});
    const sub = buildSelect(target, targetModel, args, rp.kind === 'one' ? 'one' : 'many', schema);
    // RelationPlan's nested is a SelectNode minus kind/model, plus a cardinality
    // override — strip the former.
    const { kind: _k, model: _m, cardinality, ...rest } = sub;
    return {
      ...rp,
      nested: { ...rest, cardinality },
    };
  });
}

export function buildCount(
  modelKey: string,
  model: ModelDef<any>,
  args: { where?: any; distinct?: string[] } | undefined,
  schema?: SchemaContext,
): CountNode {
  const a = args ?? {};
  const where = buildWhereTree(model, a.where, schema);
  if (whereVanished(a.where, where)) {
    throw vanishedWhereError('count', model.collection, a.where);
  }
  return {
    kind: 'count',
    model: modelKey,
    where,
    distinct: a.distinct?.length ? a.distinct : undefined,
  };
}

export interface BuildInsertArgs {
  rows: Record<string, any>[];    // pre-coerced documents
  skipDuplicates?: boolean;
  returning?: { select?: any; include?: any; omit?: any };
}

export function buildInsert(
  modelKey: string,
  model: ModelDef<any>,
  args: BuildInsertArgs,
  schema?: SchemaContext,
): InsertNode {
  const { projection, hydration } = args.returning
    ? buildProjection(model, args.returning, schema)
    : {};
  return {
    kind: 'insert',
    model: modelKey,
    rows: args.rows,
    skipDuplicates: args.skipDuplicates,
    returning: projection,
    hydration: hydration ? materialiseHydration(hydration, schema) : undefined,
  };
}

export interface BuildUpdateArgs {
  where: any;
  data: any;
  many?: boolean;
  upsertCreate?: Record<string, any>;
  returning?: { select?: any; include?: any; omit?: any };
  /** Schema-level intent set by the wrapper (softDelete / restore call-sites). */
  semantic?: UpdateNode['semantic'];
}

export function buildUpdate(
  modelKey: string,
  model: ModelDef<any>,
  args: BuildUpdateArgs,
  schema?: SchemaContext,
): UpdateNode {
  const frag = buildUpdateData(model, args.data);
  const { projection, hydration } = args.returning
    ? buildProjection(model, args.returning, schema)
    : {};
  const where = buildWhereTree(model, args.where, schema);
  if (whereVanished(args.where, where)) {
    throw vanishedWhereError(args.many ? 'updateMany' : 'update', model.collection, args.where);
  }
  return {
    kind: 'update',
    model: modelKey,
    where: where ?? { kind: 'and', children: [] },
    set: frag.set,
    increment: frag.increment,
    multiply: frag.multiply,
    divide: frag.divide,
    max: frag.max,
    min: frag.min,
    push: frag.push,
    addToSet: frag.addToSet,
    pull: frag.pull,
    pushSlice: frag.pushSlice,
    updateWhere: frag.updateWhere,
    unset: frag.unset,
    many: !!args.many,
    upsertCreate: args.upsertCreate,
    returning: projection,
    hydration: hydration ? materialiseHydration(hydration, schema) : undefined,
    semantic: args.semantic,
  };
}

export interface BuildDeleteArgs {
  where: any;
  many?: boolean;
  returning?: { select?: any; include?: any; omit?: any };
}

export function buildDelete(
  modelKey: string,
  model: ModelDef<any>,
  args: BuildDeleteArgs,
  schema?: SchemaContext,
): DeleteNode {
  const { projection } = args.returning
    ? buildProjection(model, args.returning, schema)
    : {};
  const where = buildWhereTree(model, args.where, schema);
  if (whereVanished(args.where, where)) {
    throw vanishedWhereError(args.many ? 'deleteMany' : 'delete', model.collection, args.where);
  }
  return {
    kind: 'delete',
    model: modelKey,
    where: where ?? { kind: 'and', children: [] },
    many: !!args.many,
    returning: projection,
  };
}

export interface BuildGroupByArgs {
  by: string[];
  where?: any;
  having?: any;
  _count?: { _all?: boolean } & Record<string, boolean | undefined>;
  _avg?: Record<string, boolean>;
  _sum?: Record<string, boolean>;
  _min?: Record<string, boolean>;
  _max?: Record<string, boolean>;
  orderBy?: any;
  take?: number;
  limit?: number;
  skip?: number;
  offset?: number;
}

// Aggregate buckets recognised in a `having` clause.
const AGG_BUCKETS = new Set(['_count', '_avg', '_sum', '_min', '_max']);

// Normalise `having` to the canonical bucket-first shape the compilers expect
// (`{ _sum: { total: { gte: 1 } } }`). Prisma's real surface is field-first
// (`{ total: { _sum: { gte: 1 } } }`), so we accept BOTH and flip field-first
// into bucket-first here — one place, both the Mongo and SQL compilers benefit.
const HAVING_OPS = new Set(['equals', 'not', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn']);

// Anything the compilers do not understand used to be skipped, so a typo'd
// operator or bucket dropped the condition and every group came back.
function havingError(model: ModelDef<any>, msg: string): Error {
  return new Error(
    `[forge] groupBy having on '${model.collection}': ${msg}\n` +
    `  Shape: { _sum: { total: { gte: 100 } } } or { total: { _sum: { gte: 100 } } }; ` +
    `buckets ${[...AGG_BUCKETS].join(', ')}; operators ${[...HAVING_OPS].join(', ')}.`,
  );
}

function normalizeHaving(having: any, model: ModelDef<any>): any {
  if (having == null) return undefined;
  if (typeof having !== 'object') throw havingError(model, `expected an object, got ${JSON.stringify(having)}.`);
  const out: Record<string, any> = {};
  const add = (bucket: string, field: string, opObj: unknown) => {
    if (field !== '_all' && model.fields[field] == null) throw havingError(model, `'${field}' is not a column.`);
    if (field === '_all' && bucket !== '_count') throw havingError(model, `_all only works with _count.`);
    if (opObj === undefined) return;
    if (!opObj || typeof opObj !== 'object' || Array.isArray(opObj)) {
      throw havingError(model, `${bucket}.${field} takes an operator object, got ${JSON.stringify(opObj)}.`);
    }
    for (const [op, v] of Object.entries(opObj as Record<string, unknown>)) {
      if (!HAVING_OPS.has(op)) throw havingError(model, `unknown operator '${op}' on ${bucket}.${field}.`);
      if ((op === 'in' || op === 'notIn') && !Array.isArray(v)) throw havingError(model, `${op} takes an array.`);
    }
    out[bucket] = { ...(out[bucket] ?? {}), [field]: { ...(out[bucket]?.[field] ?? {}), ...(opObj as object) } };
  };
  for (const [key, val] of Object.entries(having)) {
    if (val === undefined) continue;
    if (!val || typeof val !== 'object') throw havingError(model, `${key} takes an object, got ${JSON.stringify(val)}.`);
    if (AGG_BUCKETS.has(key)) {
      for (const [field, opObj] of Object.entries(val as Record<string, any>)) add(key, field, opObj);
    } else {
      // Field-first `{ field: { _sum: {op} } }` → `{ _sum: { field: {op} } }`.
      for (const [bucket, opObj] of Object.entries(val as Record<string, any>)) {
        if (!AGG_BUCKETS.has(bucket)) throw havingError(model, `'${bucket}' under '${key}' is not an aggregate bucket.`);
        add(bucket, key, opObj);
      }
    }
  }
  return out;
}

export function buildGroupBy(
  modelKey: string,
  model: ModelDef<any>,
  args: BuildGroupByArgs,
  schema?: SchemaContext,
): GroupByNode {
  const where = buildWhereTree(model, args.where, schema);
  if (whereVanished(args.where, where)) {
    throw vanishedWhereError('groupBy', model.collection, args.where);
  }
  // Each bucket is a field→boolean map, not a bare boolean. `_count: true`
  // contributes no SELECT column, so it was silently dropped when another
  // bucket was present and produced `SELECT  FROM …` — a syntax error — when
  // it was the only one. Say what the shape is instead.
  for (const bucket of ['_count', '_avg', '_sum', '_min', '_max'] as const) {
    const v = (args as unknown as Record<string, unknown>)[bucket];
    if (v === undefined || (typeof v === 'object' && v !== null)) continue;
    throw new Error(
      `[forge] groupBy on '${model.collection}': ${bucket} takes a map of fields, ` +
      `not ${JSON.stringify(v)}. Use ` +
      (bucket === '_count'
        ? '`_count: { _all: true }` for the row count, or `_count: { <field>: true }`.'
        : `\`${bucket}: { <field>: true }\`.`),
    );
  }
  return {
    kind: 'groupBy',
    model: modelKey,
    by: args.by,
    where,
    having: normalizeHaving(args.having, model),
    _count: args._count,
    _avg: args._avg,
    _sum: args._sum,
    _min: args._min,
    _max: args._max,
    orderBy: buildOrderBy(args.orderBy, 'groupBy'),
    limit: args.take ?? args.limit,
    offset: args.skip ?? args.offset,
  };
}

export { buildWhereTree, buildOrderBy, buildProjection, buildUpdateData, buildCursor };
export { softDeleteField, withSoftDeleteFilter };
export type { SchemaContext };
