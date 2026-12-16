import { pageArg } from './paging';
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
import { AGG_BUCKETS as BUCKET_LIST, type AggBucket, type AggSpec } from '../group-aggs';
import { GROUP_UNITS, fixedOffsetMinutes, type GroupByEntry, type GroupKeySpec } from '../group-keys';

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

// distinct names columns. An unknown one used to dedupe on undefined (one
// row back) on SQLite, MySQL, MongoDB and IndexedDB, and fail in the
// database elsewhere.
// An unknown orderBy field was dropped on MongoDB and IndexedDB (rows came
// back unsorted) and a database error elsewhere.
function knownOrder(model: ModelDef<any>, order: ReturnType<typeof buildOrderBy>): ReturnType<typeof buildOrderBy> {
  const fields = model.fields ?? {};
  if (!Object.keys(fields).length) return order;
  for (const e of order ?? []) {
    if (!(e.field in fields)) throw new Error(`[forge] orderBy: '${e.field}' is not a field of '${model.collection}'.`);
  }
  return order;
}

function distinctArg(model: ModelDef<any>, d: unknown): string[] | undefined {
  if (d == null) return undefined;
  const list = typeof d === 'string' ? [d] : d;
  if (!Array.isArray(list)) throw new Error(`[forge] distinct on '${model.collection}' takes a field name or a list of them.`);
  for (const f of list) {
    if (typeof f !== 'string' || (Object.keys(model.fields ?? {}).length > 0 && !(f in model.fields))) {
      throw new Error(`[forge] distinct: '${String(f)}' is not a field of '${model.collection}'.`);
    }
  }
  return list.length ? list : undefined;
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
    orderBy: knownOrder(model, buildOrderBy(a.orderBy, 'select')),
    limit: pageArg('take', a.take ?? a.limit),
    offset: pageArg('skip', a.skip ?? a.offset),
    cursor: buildCursor(a.cursor),
    distinct: distinctArg(model, a.distinct),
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
    distinct: distinctArg(model, a.distinct),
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
  by: GroupByEntry[];
  where?: any;
  having?: any;
  _count?: Record<string, boolean | AggSpecInput | undefined>;
  _avg?: Record<string, boolean | AggSpecInput | undefined>;
  _sum?: Record<string, boolean | AggSpecInput | undefined>;
  _min?: Record<string, boolean | AggSpecInput | undefined>;
  _max?: Record<string, boolean | AggSpecInput | undefined>;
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

function normalizeHaving(having: any, model: ModelDef<any>, aliases: Record<string, Record<string, unknown> | undefined> = {}): any {
  if (having == null) return undefined;
  if (typeof having !== 'object') throw havingError(model, `expected an object, got ${JSON.stringify(having)}.`);
  const out: Record<string, any> = {};
  const add = (bucket: string, field: string, opObj: unknown) => {
    const named = typeof aliases[bucket]?.[field] === 'object';
    if (field !== '_all' && !named && model.fields[field] == null) throw havingError(model, `'${field}' is not a column or an aggregate named in ${bucket}.`);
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
  const buckets: Partial<Record<AggBucket, Record<string, true | AggSpec>>> = {};
  for (const bucket of BUCKET_LIST) {
    const req = (args as unknown as Record<string, Record<string, unknown> | undefined>)[bucket];
    if (req) buckets[bucket] = normalizeAggBucket(model, bucket, req, schema);
  }
  return {
    kind: 'groupBy',
    model: modelKey,
    by: normalizeBy(model, args.by),
    where,
    having: normalizeHaving(args.having, model, args as never),
    ...buckets,
    orderBy: buildOrderBy(args.orderBy, 'groupBy'),
    limit: pageArg('take', args.take ?? args.limit),
    offset: pageArg('skip', args.skip ?? args.offset),
  };
}

export { buildWhereTree, buildOrderBy, buildProjection, buildUpdateData, buildCursor };
export { softDeleteField, withSoftDeleteFilter };
export type { SchemaContext };

/** A named aggregate as written: `{ field?, where?, distinct? }`. */
export interface AggSpecInput {
  field?: string;
  where?: any;
  distinct?: boolean;
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NUMERIC_KINDS = new Set(['int', 'float', 'decimal', 'bigint']);
const JSON_KINDS = new Set(['json', 'embed']);

function groupError(model: ModelDef<any>, msg: string): Error {
  return new Error(`[forge] groupBy on '${model.collection}': ${msg}`);
}

function normalizeAggBucket(
  model: ModelDef<any>,
  bucket: AggBucket,
  req: Record<string, unknown>,
  schema?: SchemaContext,
): Record<string, true | AggSpec> {
  const out: Record<string, true | AggSpec> = {};
  for (const [name, v] of Object.entries(req)) {
    if (v === undefined || v === false) continue;
    if (v === true) {
      if (name === '_all' ? bucket !== '_count' : model.fields[name] == null) {
        throw groupError(model, name === '_all'
          ? `_all only works with _count.`
          : `${bucket}.${name}: '${name}' is not a column. To name an aggregate, give it a field: ` +
            `${bucket}: { ${name}: { field: '<column>' } }.`);
      }
      out[name] = true;
      continue;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw groupError(model, `${bucket}.${name} takes true or { field?, where?, distinct? }, got ${JSON.stringify(v)}.`);
    }
    const spec = v as AggSpecInput;
    for (const k of Object.keys(spec)) {
      if (k !== 'field' && k !== 'where' && k !== 'distinct') {
        throw groupError(model, `${bucket}.${name}: unknown option '${k}' (field, where, distinct).`);
      }
    }
    if (!NAME_RE.test(name)) throw groupError(model, `${bucket}.${name}: an aggregate name must be letters, digits and _.`);
    const field = spec.field ?? (bucket === '_count' ? '_all' : name);
    if (field !== '_all' && model.fields[field] == null) {
      throw groupError(model, `${bucket}.${name}: field '${field}' is not a column.`);
    }
    if (field === '_all' && bucket !== '_count') throw groupError(model, `${bucket}.${name} needs a field.`);
    if (spec.distinct !== undefined && typeof spec.distinct !== 'boolean') {
      throw groupError(model, `${bucket}.${name}: distinct takes true or false.`);
    }
    if (spec.distinct && bucket !== '_count') throw groupError(model, `${bucket}.${name}: distinct only works with _count.`);
    if (spec.distinct && field === '_all') throw groupError(model, `_count.${name}: distinct needs a field to count.`);
    const out1: AggSpec = { field };
    if (spec.where !== undefined) {
      const w = buildWhereTree(model, spec.where, schema);
      if (whereVanished(spec.where, w)) throw vanishedWhereError('groupBy', model.collection, spec.where);
      if (w) out1.where = w;
    }
    if (spec.distinct) out1.distinct = true;
    out[name] = out1;
  }
  return out;
}

function normalizeBy(model: ModelDef<any>, by: unknown): Array<string | GroupKeySpec> {
  if (!Array.isArray(by)) throw groupError(model, `by takes an array of columns or keys, got ${JSON.stringify(by)}.`);
  const seen = new Set<string>();
  return by.map((b) => {
    if (typeof b === 'string') {
      if (model.fields[b] == null) throw groupError(model, `by: '${b}' is not a column.`);
      if (seen.has(b)) throw groupError(model, `by: '${b}' is listed twice.`);
      seen.add(b);
      return b;
    }
    if (!b || typeof b !== 'object' || Array.isArray(b)) {
      throw groupError(model, `by takes a column or { as, field, unit?, timeZone?, bin? }, got ${JSON.stringify(b)}.`);
    }
    const k = b as GroupKeySpec;
    for (const key of Object.keys(k)) {
      if (!['as', 'field', 'unit', 'timeZone', 'bin'].includes(key)) {
        throw groupError(model, `by: unknown option '${key}' (as, field, unit, timeZone, bin).`);
      }
    }
    if (typeof k.as !== 'string' || !NAME_RE.test(k.as) || k.as.startsWith('__')) {
      throw groupError(model, `by: 'as' must be a name of letters, digits and _ (got ${JSON.stringify(k.as)}).`);
    }
    if (seen.has(k.as)) throw groupError(model, `by: '${k.as}' is listed twice.`);
    seen.add(k.as);
    if (typeof k.field !== 'string') throw groupError(model, `by '${k.as}': field is required.`);
    const [column, ...path] = k.field.split('.');
    const def = model.fields[column] as { kind?: string; geo?: unknown } | undefined;
    if (!def) throw groupError(model, `by '${k.as}': '${column}' is not a column.`);
    if (path.length) {
      if (!JSON_KINDS.has(def.kind ?? '')) {
        throw groupError(model, `by '${k.as}': '${column}' is a ${def.kind} column; a dotted path needs a json or embed column.`);
      }
      for (const p of path) {
        if (!NAME_RE.test(p) && !/^\d+$/.test(p)) throw groupError(model, `by '${k.as}': path part '${p}' must be letters, digits and _.`);
      }
    }
    if (k.unit !== undefined) {
      if (!GROUP_UNITS.includes(k.unit)) throw groupError(model, `by '${k.as}': unit must be one of ${GROUP_UNITS.join(', ')}.`);
      if (path.length || def.kind !== 'dateTime') throw groupError(model, `by '${k.as}': unit needs a dateTime column.`);
      if (k.bin !== undefined) throw groupError(model, `by '${k.as}': use unit or bin, not both.`);
    }
    if (k.timeZone !== undefined) {
      if (k.unit === undefined) throw groupError(model, `by '${k.as}': timeZone only works with unit.`);
      if (!validTimeZone(k.timeZone)) {
        throw groupError(model, `by '${k.as}': '${k.timeZone}' is not a time zone (an IANA name like 'Africa/Lagos', 'UTC', or an offset like '+01:00').`);
      }
    }
    if (k.bin !== undefined) {
      if (typeof k.bin !== 'number' || !Number.isFinite(k.bin) || k.bin <= 0) {
        throw groupError(model, `by '${k.as}': bin takes a positive number.`);
      }
      if (!path.length && !NUMERIC_KINDS.has(def.kind ?? '')) {
        throw groupError(model, `by '${k.as}': bin needs a number column or a path inside a json column.`);
      }
    }
    const out: GroupKeySpec = { as: k.as, field: k.field };
    if (k.unit) { out.unit = k.unit; out.timeZone = normalizeZone(k.timeZone ?? 'UTC'); }
    if (k.bin !== undefined) out.bin = k.bin;
    return out;
  });
}

function validTimeZone(tz: unknown): boolean {
  if (typeof tz !== 'string' || !/^[A-Za-z0-9_+\-/:]+$/.test(tz)) return false;
  if (fixedOffsetMinutes(tz) !== undefined) return Math.abs(fixedOffsetMinutes(tz)!) < 24 * 60;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// 'utc' / 'Z' / '+0100' → 'UTC' / '+01:00', so every compiler sees one spelling.
function normalizeZone(tz: string): string {
  const off = fixedOffsetMinutes(tz);
  if (off === undefined) return tz;
  if (off === 0) return 'UTC';
  const a = Math.abs(off);
  return `${off < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
