import { whereFalse } from '../../ir/sql-not';
import type {
  CountNode,
  CursorSpec,
  DeleteNode,
  GroupByNode,
  InsertNode,
  OrderByEntry,
  ProjectionPlan,
  SelectNode,
  UpdateNode,
  WhereTree,
} from '../../ir/types';
import { PARTITION_ROW_ALIAS } from '../../ir/types';
import type { MongoArtifact } from '../../compile';
import { schema } from '../../schema';
import type { ModelDef } from '../../schema/types';
import { appKeyToDbKey, coerceFieldValue, getFieldDef, joinKeyExpr } from './coerce';
import { assertMongoGeoSrid, toGeoJson } from '../shared/wkt';
import { softDeleteField } from '../../ir/build/soft-delete';
import { unknownTargetError } from '../../ir/build/where';
import { itemFilter } from '../../ir/list-items';
import { aggRef, groupAggs, type AggBucket, type AggEntry } from '../../ir/group-aggs';
import { fixedOffsetMinutes, groupKeys, type GroupKey } from '../../ir/group-keys';

// Mongo IR consumer — takes adapter-agnostic IR nodes and emits the exact
// args object you'd pass to the mongodb driver. The IR builders carry values
// uncoerced; this file does the final id→ObjectId, date, and key remap (`id`
// → `_id`).

const ESCAPE_REGEX = /[.*+?^${}()|[\]\\]/g;
const escapeRegex = (s: string) => String(s).replace(ESCAPE_REGEX, '\\$&');

function modelDef(modelKey: string, override?: ModelDef<any>): ModelDef<any> {
  if (override) return override;
  const m = (schema as any)[modelKey] as ModelDef<any> | undefined;
  if (!m) throw new Error(`[forge] unknown model '${modelKey}' in IR`);
  return m;
}

function compileWhere(model: ModelDef<any>, tree: WhereTree | undefined): Record<string, any> {
  if (!tree) return {};
  return compileWhereNode(model, tree);
}

/**
 * Collects the $lookup stages a relation filter needs. Present only when the
 * caller runs an aggregation (`compileMatchStages`); a plain find has nowhere
 * to put them, so without it a relation filter still throws.
 */
interface LookupCtx {
  stages: Record<string, any>[];
  fields: string[];
  n: { n: number };
}

const LOOKUP_PREFIX = '__forge_rel_';

function compileWhereNode(model: ModelDef<any>, tree: WhereTree, lk?: LookupCtx): Record<string, any> {
  switch (tree.kind) {
    case 'and': {
      const parts = tree.children.map((c) => compileWhereNode(model, c, lk)).filter(nonEmpty);
      if (parts.length === 0) return {};
      if (parts.length === 1) return parts[0];
      return mergeConjunction(parts);
    }
    case 'or':
      // An OR with no alternatives is false (`OR: []`); Mongo refuses `$or: []`.
      if (tree.children.length === 0) return { _id: { $in: [] } };
      return { $or: tree.children.map((c) => compileWhereNode(model, c, lk)) };
    case 'not':
      // SQL's NOT: a row whose compared field is null matches neither the
      // filter nor its NOT. $nor alone kept those rows.
      if (tree.plain) return { $nor: [compileWhereNode(model, tree.child, lk)] };
      return compileWhereNode(model, whereFalse(tree.child), lk);
    case 'relation':
      if (lk) return compileRelationLookup(model, tree, lk);
      // Mongo has no join in a plain find, so a relation filter cannot be
      // compiled here. Until 2.18.0 this returned {} — match-all — which is
      // the most dangerous answer available: the same compiler builds the
      // filter for reads AND for writes, so
      //
      //   deleteMany({ where: { author: { is: { email: 'x' } } } })
      //
      // compiled to `deleteMany({})` and emptied the collection. A read just
      // returned every row instead of the matching ones, with no error.
      throw new Error(
        `[forge:mongo] a relation filter on '${tree.relation}' (${tree.mode}) cannot be ` +
        'compiled for Mongo — a find has no join. Resolve it in two steps:\n' +
        "  const ids = (await db.author.findMany({ where: { email: 'x' }, " +
        'select: { id: true } })).map(a => a.id);\n' +
        '  await db.post.findMany({ where: { author_id: { in: ids } } });\n' +
        'Or use db.<model>.aggregate([{ $lookup: … }]) for a single round trip.',
      );
    case 'leaf':
      return compileLeaf(model, tree);
  }
}

// A relation filter as a $lookup of at most one matching child, then a test
// on whether one came back — the EXISTS / NOT EXISTS the SQL compiler emits:
//
//   some / is      → a child matching the filter exists
//   none / isNot   → no child matching the filter exists
//   every          → no child FAILING the filter exists
//
// The child's soft-delete scope sits inside the lookup, never inside the
// negated filter, for the same reason as on SQL: `every` must not come to mean
// "every child is live and matches". A null join key matches nothing, as a
// NULL does in SQL, rather than every child whose key is also missing.
function compileRelationLookup(
  model: ModelDef<any>,
  tree: Extract<WhereTree, { kind: 'relation' }>,
  lk: LookupCtx,
): Record<string, any> {
  const rel = model.relations()[tree.relation];
  if (!rel) throw new Error(`[forge] '${model.collection}' has no relation '${tree.relation}' to filter on.`);
  const target = (schema as any)[rel.target] as ModelDef<any> | undefined;
  if (!target) throw unknownTargetError(model, tree.relation, rel.target);
  const owning = model.fields[rel.on] != null;
  const localField = appKeyToDbKey(owning ? rel.on : rel.refs);
  const foreignField = appKeyToDbKey(owning ? rel.refs : rel.on);

  const inner: Record<string, any>[] = [{ [foreignField]: { $ne: null } }];
  const sd = tree.withDeleted ? undefined : softDeleteField(target);
  if (sd) inner.push({ [appKeyToDbKey(sd)]: null });

  const sub: LookupCtx = { stages: [], fields: [], n: lk.n };
  const nested = tree.nested ? compileWhereNode(target, tree.nested, sub) : {};
  const negate = tree.mode === 'every' && nonEmpty(nested);
  // `every` = no child for which the filter is FALSE: a child whose field is
  // null fails nothing, as in SQL's NOT EXISTS (… AND NOT (filter)).
  if (nonEmpty(nested)) inner.push(negate ? compileWhereNode(target, whereFalse(tree.nested!), sub) : nested);

  lk.n.n += 1;
  const as = `${LOOKUP_PREFIX}${lk.n.n}`;
  // localField / foreignField compare raw, and a text link never equals an
  // ObjectId key. When the two columns store different types the join goes
  // through joinKeyExpr instead; equal types keep the indexable plain form.
  const k = joinKeyExpr(
    `$${localField}`,
    getFieldDef(model, owning ? rel.on : rel.refs),
    getFieldDef(target, owning ? rel.refs : rel.on),
  );
  const plain = k === `$${localField}`;
  lk.stages.push({
    $lookup: {
      from: target.collection,
      ...(plain ? { localField, foreignField } : { let: { k } }),
      pipeline: [
        ...(plain ? [] : [{ $match: { $expr: { $eq: [`$${foreignField}`, '$$k'] } } }]),
        ...sub.stages,
        { $match: inner.length === 1 ? inner[0] : { $and: inner } },
        { $limit: 1 },
        { $project: { _id: 1 } },
      ],
      as,
    },
  });
  lk.fields.push(as);
  const found = tree.mode === 'some' || tree.mode === 'is' || (tree.mode === 'every' && !negate);
  return { [`${as}.0`]: { $exists: found } };
}

function hasRelationFilter(tree: WhereTree | undefined): boolean {
  if (!tree) return false;
  switch (tree.kind) {
    case 'relation': return true;
    case 'and':
    case 'or': return tree.children.some(hasRelationFilter);
    case 'not': return hasRelationFilter(tree.child);
    default: return false;
  }
}

/**
 * The leading stages of an aggregation that filters by `where`, relation
 * filters included. Top-level conditions that need no join go in a first
 * $match, so the lookups only run for rows that survive it. `sort`, when
 * given, goes between that $match and the lookups: the rows then stream in
 * order (off an index where there is one) and a later $limit stops the
 * lookups as soon as the page is full, instead of joining every row first.
 * `internal` lists the fields the lookups add, for the caller to $unset.
 */
export function compileMatchStages(
  model: ModelDef<any>,
  where: WhereTree | undefined,
  extra?: Record<string, any>,
  sort?: Record<string, 1 | -1>,
): { stages: Record<string, any>[]; internal: string[] } {
  const children = !where ? [] : where.kind === 'and' ? where.children : [where];
  const plain = children.filter((c) => !hasRelationFilter(c));
  const joined = children.filter(hasRelationFilter);
  const stages: Record<string, any>[] = [];
  const pre = [compileWhere(model, { kind: 'and', children: plain }), extra ?? {}].filter(nonEmpty);
  if (pre.length) stages.push({ $match: pre.length === 1 ? pre[0] : { $and: pre } });
  if (sort) stages.push({ $sort: sort });
  const lk: LookupCtx = { stages: [], fields: [], n: { n: 0 } };
  if (joined.length) {
    const post = compileWhereNode(model, { kind: 'and', children: joined }, lk);
    stages.push(...lk.stages);
    if (nonEmpty(post)) stages.push({ $match: post });
  }
  return { stages, internal: lk.fields };
}

export { hasRelationFilter };

// Mongo aggregation-expression operator for each field-to-field comparison op.
const EXPR_OPS: Partial<Record<string, string>> = {
  eq: '$eq', ne: '$ne', lt: '$lt', lte: '$lte', gt: '$gt', gte: '$gte',
};

function compileLeaf(
  model: ModelDef<any>,
  leaf: Extract<WhereTree, { kind: 'leaf' }>,
): Record<string, any> {
  const dbKey = appKeyToDbKey(leaf.field);

  // Field-to-field comparison (`col('rhsField')`) → $expr. No value coercion:
  // both operands are column paths, not literals.
  if (leaf.rhsField !== undefined) {
    const exprOp = EXPR_OPS[leaf.op];
    if (!exprOp) {
      throw new Error(`[forge] col() comparison not supported for op '${leaf.op}'`);
    }
    return {
      $expr: { [exprOp]: ['$' + dbKey, '$' + appKeyToDbKey(leaf.rhsField)] },
    };
  }

  const def = getFieldDef(model, leaf.field);
  const coerce = (v: any) => (def ? coerceFieldValue(def, v) : v);
  const out: Record<string, any> = {};
  switch (leaf.op) {
    case 'eq':
      // `mode: 'insensitive'` on equals was ignored on Mongo.
      // Always wrapped in $eq: a bare value that is an object such as
      // { $ne: 'x' } (a parsed request body) would otherwise run as an operator.
      out[dbKey] = leaf.caseInsensitive && typeof leaf.value === 'string'
        ? { $regex: '^' + escapeRegex(leaf.value) + '$', $options: 'i' }
        : { $eq: coerce(leaf.value) };
      return out;
    // not / notIn skip rows where the field is null or missing, as SQL
    // (and Prisma on SQL) does: NULL <> 'x' is not true. MongoDB's $ne / $nin
    // matched them, so the same filter returned more rows here.
    case 'ne':
      if (leaf.value == null) { out[dbKey] = { $ne: null }; return out; }
      out[dbKey] = leaf.caseInsensitive && typeof leaf.value === 'string'
        ? { $not: { $regex: '^' + escapeRegex(leaf.value) + '$', $options: 'i' }, $ne: null }
        : { $nin: [coerce(leaf.value), null] };
      return out;
    case 'in':
      out[dbKey] = leaf.caseInsensitive && (leaf.value as any[]).every((v) => typeof v === 'string')
        ? { $in: (leaf.value as string[]).map((v) => new RegExp('^' + escapeRegex(v) + '$', 'i')) }
        : { $in: (leaf.value as any[]).map(coerce) };
      return out;
    case 'nin':      out[dbKey] = { $nin: [...(leaf.value as any[]).map(coerce), null] }; return out;
    case 'lt':       out[dbKey] = { $lt: coerce(leaf.value) }; return out;
    case 'lte':      out[dbKey] = { $lte: coerce(leaf.value) }; return out;
    case 'gt':       out[dbKey] = { $gt: coerce(leaf.value) }; return out;
    case 'gte':      out[dbKey] = { $gte: coerce(leaf.value) }; return out;
    case 'contains': out[dbKey] = leaf.caseInsensitive
      ? { $regex: escapeRegex(leaf.value), $options: 'i' }
      : { $regex: escapeRegex(leaf.value) };
      return out;
    case 'startsWith': out[dbKey] = leaf.caseInsensitive
      ? { $regex: '^' + escapeRegex(leaf.value), $options: 'i' }
      : { $regex: '^' + escapeRegex(leaf.value) };
      return out;
    case 'endsWith':   out[dbKey] = leaf.caseInsensitive
      ? { $regex: escapeRegex(leaf.value) + '$', $options: 'i' }
      : { $regex: escapeRegex(leaf.value) + '$' };
      return out;
    case 'has':       out[dbKey] = { $eq: coerce(leaf.value) }; return out;
    case 'hasSome':   out[dbKey] = { $in: (leaf.value as any[]).map(coerce) }; return out;
    case 'hasEvery':  out[dbKey] = { $all: (leaf.value as any[]).map(coerce) }; return out;
    case 'isEmpty':   out[dbKey] = leaf.value ? { $size: 0 } : { $not: { $size: 0 } }; return out;
    case 'search': {
      // Mongo's $text is collection-scoped (not field-scoped). We expose it
      // via field-level `{ col: { search: 'q' } }` for API parity with the SQL
      // dialects, but the query fires across every text-indexed field. Requires
      // `collection.createIndex({ col: 'text' })` beforehand.
      out.$text = { $search: String(leaf.value) };
      return out;
    }
    case 'jsonPath': {
      // For Mongo, jsonPath is just dot-notation against the column. The IR
      // already separates path + subOp; emit the dotted key with the matching
      // Mongo operator.
      if (!leaf.jsonPath) return out;
      const dotted = [dbKey, ...leaf.jsonPath.path].join('.');
      const op = leaf.jsonPath.subOp;
      const v = leaf.value;
      // `mode: 'insensitive'` reaches a path too: a nested
      // `{ customer: { name: { contains: 'ada', mode: 'insensitive' } } }`
      // used to match only exact case on Mongo while every SQL dialect
      // already ignored case.
      const ci = !!leaf.caseInsensitive && typeof v === 'string';
      if (op === 'eq') out[dotted] = ci ? { $regex: '^' + escapeRegex(String(v)) + '$', $options: 'i' } : { $eq: v };
      // As a column's `not`: a null or missing value is not a match.
      else if (op === 'ne')  out[dotted] = v == null ? { $ne: null } : ci ? { $not: { $regex: '^' + escapeRegex(String(v)) + '$', $options: 'i' }, $ne: null } : { $nin: [v, null] };
      else if (op === 'lt')  out[dotted] = { $lt:  v };
      else if (op === 'lte') out[dotted] = { $lte: v };
      else if (op === 'gt')  out[dotted] = { $gt:  v };
      else if (op === 'gte') out[dotted] = { $gte: v };
      else if (op === 'in')  out[dotted] = leaf.caseInsensitive && (v as unknown[]).every((x) => typeof x === 'string')
        ? { $in: (v as string[]).map((x) => new RegExp('^' + escapeRegex(x) + '$', 'i')) }
        : { $in: v as unknown[] };
      else if (op === 'contains') out[dotted] = ci ? { $regex: escapeRegex(String(v)), $options: 'i' } : { $regex: escapeRegex(String(v)) };
      else if (op === 'has') out[dotted] = { $eq: v };   // array element equality
      return out;
    }
    case 'near': {
      assertMongoGeoSrid(getFieldDef(model, leaf.field) as never, `where.${leaf.field}.near`);
      const point = leaf.value as { lng: number; lat: number; withinMeters?: number };
      // Mongo's $near requires a 2dsphere index on the field; the schema
      // declares it via `indexes: [{ keys: { col: 1 }, method: 'spatial' }]`
      // which forge translates to 2dsphere at push.
      const nearQuery: Record<string, any> = {
        $geometry: { type: 'Point', coordinates: [point.lng, point.lat] },
      };
      if (point.withinMeters !== undefined) {
        nearQuery.$maxDistance = point.withinMeters;
      }
      out[dbKey] = { $near: nearQuery };
      return out;
    }
    case 'withinPolygon': {
      assertMongoGeoSrid(getFieldDef(model, leaf.field) as never, `where.${leaf.field}.withinPolygon`);
      // IR-normalised: { multiPolygon: Polygon[] }. Legacy { polygon } also
      // accepted for forward-compat with hand-built IR nodes.
      const v = leaf.value as { multiPolygon?: Array<Array<Array<{ lng: number; lat: number }>>>; polygon?: Array<{ lng: number; lat: number }> };
      const multiPolygon = v.multiPolygon ?? (v.polygon ? [[v.polygon]] : []);
      out[dbKey] = {
        $geoWithin: {
          $geometry: toGeoJson(multiPolygon),
        },
      };
      return out;
    }
  }
}

function nonEmpty(o: Record<string, any>): boolean {
  return Object.keys(o).length > 0;
}

function compileProjection(plan: ProjectionPlan | undefined): Record<string, 0 | 1> | undefined {
  if (!plan) return undefined;
  // Omit form: { field: 0, ... } excludes; Mongo can mix 0s with `_id: 0` only.
  if (plan.omit?.length && plan.fields.length === 0) {
    const out: Record<string, 0 | 1> = {};
    for (const f of plan.omit) out[appKeyToDbKey(f)] = 0;
    return out;
  }
  // Select form: only listed scalars (+ _id for round-tripping).
  if (plan.exclusive && plan.fields.length) {
    const out: Record<string, 0 | 1> = {};
    for (const f of plan.fields) out[appKeyToDbKey(f)] = 1;
    out._id = 1;
    return out;
  }
  return undefined;
}

function compileOrderBy(orderBy: OrderByEntry[] | undefined): Array<[string, 1 | -1]> | undefined {
  if (!orderBy?.length) return undefined;
  return orderBy.map((e) => [appKeyToDbKey(e.field), e.direction === 'desc' ? -1 : 1]);
}

// Two defects lived here before 2.18.0, and both returned a wrong page
// rather than an error:
//
//   1. `$gt` regardless of sort direction — so `orderBy: { createdAt: 'desc' }`
//      paged backwards into rows it had already served.
//   2. A composite cursor became `{ $and: [ {a: {$gt: x}}, {b: {$gt: y}} ] }`,
//      which is not a tuple comparison. Given rows sorted by (a, b), the row
//      after (5, 9) is (5, 10) — but that row has b=10 > 9 AND a=5, which is
//      NOT > 5, so the $and rejected it. Every row sharing the cursor's
//      leading value was skipped.
function compileCursor(
  model: ModelDef<any>,
  cursor: CursorSpec | undefined,
  orderBy: OrderByEntry[] | undefined,
): Record<string, any> | undefined {
  if (!cursor?.fields) return undefined;
  const keys = Object.keys(cursor.fields);
  if (keys.length === 0) return undefined;

  const op = (k: string) =>
    orderBy?.find((e) => e.field === k)?.direction === 'desc' ? '$lt' : '$gt';
  const val = (k: string) => {
    const def = getFieldDef(model, k);
    return def ? coerceFieldValue(def, cursor.fields[k], { model: model.collection, name: k }) : cursor.fields[k];
  };
  const key = (k: string) => appKeyToDbKey(k);

  if (keys.length === 1) {
    return { [key(keys[0])]: { [op(keys[0])]: val(keys[0]) } };
  }

  // Lexicographic expansion — the same shape the SQL side uses, and correct
  // for mixed sort directions as well as uniform ones.
  const terms = keys.map((k, i) => {
    const clauses: Record<string, any>[] = keys
      .slice(0, i)
      .map((prev) => ({ [key(prev)]: { $eq: val(prev) } }));
    clauses.push({ [key(k)]: { [op(k)]: val(k) } });
    return clauses.length === 1 ? clauses[0] : { $and: clauses };
  });
  return { $or: terms };
}

export function compileSelect(node: SelectNode, modelOverride?: ModelDef<any>): MongoArtifact {
  const m = modelDef(node.model, modelOverride);
  const filter = compileWhere(m, node.where);
  const cursorFilter = compileCursor(m, node.cursor, node.orderBy);
  const combined = cursorFilter
    ? Object.keys(filter).length ? { $and: [filter, cursorFilter] } : cursorFilter
    : filter;
  const projection = compileProjection(node.projection);
  const sort = compileOrderBy(node.orderBy);
  const op = node.cardinality === 'one' ? 'findOne' : 'find';
  return {
    kind: 'mongo',
    collection: m.collection,
    op,
    args: {
      filter: combined,
      options: {
        projection,
        sort,
        limit: node.cardinality === 'many' ? node.limit : undefined,
        skip: node.offset,
      },
    },
    hydration: node.hydration?.map((r) => ({
      relation: r.name, via: r.kind, target: r.target, on: r.on, refs: r.refs,
    })),
  };
}

/**
 * A select as one aggregation, for the two shapes a find cannot express: a
 * relation filter (it needs $lookup) and a per-parent page (`partitionBy`,
 * numbered with $setWindowFields). Rows come back in the same shape a find
 * returns.
 */
const DISTINCT_DOC = '__forge_doc';
const ROOT_VAR = '$' + '$ROOT';

// `{ a: 1 }, { b: 2 }` is one filter document, not `$and` of two: the same
// match, and the shape the planner and every hand-written query use. Only
// plain field keys that do not repeat are merged; anything else keeps $and.
function mergeConjunction(parts: Record<string, any>[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const p of parts) {
    for (const k of Object.keys(p)) {
      if (k.startsWith('$') || k in out) return { $and: parts };
      out[k] = p[k];
    }
  }
  return out;
}

export function compileSelectPipeline(node: SelectNode, modelOverride?: ModelDef<any>): Record<string, any>[] {
  const m = modelDef(node.model, modelOverride);
  const sort = compileOrderBy(node.orderBy);
  const sortObj = sort?.length ? Object.fromEntries(sort) : undefined;
  const partitioned = !!node.partitionBy && (node.limit != null || node.offset != null);
  // A distinct whose order only names its own keys picks the same document
  // per key whatever order the group sees, so the sort waits until after it.
  const sortAfterGroup = !!node.distinct?.length
    && (node.orderBy ?? []).every((e) => node.distinct!.includes(e.field));
  const { stages, internal } = compileMatchStages(
    m, node.where, compileCursor(m, node.cursor, node.orderBy),
    partitioned || sortAfterGroup ? undefined : sortObj,
  );
  if (partitioned) {
    const fk = appKeyToDbKey(node.partitionBy!);
    stages.push({
      $setWindowFields: {
        partitionBy: `$${fk}`,
        sortBy: sortObj ?? { _id: 1 },
        // A running count, not $documentNumber: that one takes a single sort key.
        output: { [PARTITION_ROW_ALIAS]: { $sum: 1, window: { documents: ['unbounded', 'current'] } } },
      },
    });
    const skip = Math.max(0, Math.trunc(Number(node.offset ?? 0)));
    const bounds: Record<string, number> = {};
    if (skip > 0) bounds.$gt = skip;
    if (node.limit != null) bounds.$lte = skip + Math.max(0, Math.trunc(Number(node.limit)));
    if (Object.keys(bounds).length) stages.push({ $match: { [PARTITION_ROW_ALIAS]: bounds } });
    stages.push({ $sort: { [fk]: 1, [PARTITION_ROW_ALIAS]: 1 } });
    internal.push(PARTITION_ROW_ALIAS);
  } else {
    if (node.distinct?.length) {
      // DISTINCT ON: the first document per key in the requested order, then
      // that order again ($group does not keep it), then the page. Paging
      // before the dedupe would return fewer rows than `take`.
      const key: Record<string, string> = {};
      for (const f of node.distinct) key[f] = `$${appKeyToDbKey(f)}`;
      const p = node.projection;
      if (p?.exclusive && p.fields.length && !internal.length) {
        const keep: Record<string, 1> = { _id: 1 };
        for (const f of [...p.fields, ...node.distinct, ...(node.orderBy ?? []).map((e) => e.field)]) keep[appKeyToDbKey(f)] = 1;
        stages.push({ $project: keep });
      }
      stages.push({ $group: { _id: key, [DISTINCT_DOC]: { $first: ROOT_VAR } } });
      stages.push({ $replaceRoot: { newRoot: `$${DISTINCT_DOC}` } });
      if (sortObj) stages.push({ $sort: sortObj });
    }
    if (node.offset) stages.push({ $skip: node.offset });
    const limit = node.cardinality === 'one' ? 1 : node.limit;
    if (limit != null) stages.push({ $limit: limit });
  }
  if (internal.length) stages.push({ $unset: internal });
  const projection = compileProjection(node.projection);
  if (projection) stages.push({ $project: projection });
  return stages;
}

export function compileCount(node: CountNode, modelOverride?: ModelDef<any>): MongoArtifact {
  const m = modelDef(node.model, modelOverride);
  return {
    kind: 'mongo',
    collection: m.collection,
    op: 'countDocuments',
    args: { filter: compileWhere(m, node.where) },
  };
}

export function compileInsert(node: InsertNode, modelOverride?: ModelDef<any>): MongoArtifact {
  const m = modelDef(node.model, modelOverride);
  // Documents are expected to be pre-coerced (with defaults applied) by the
  // caller — coerceCreatePayload in the wrapper handles this. Compiling
  // defaults here would double-apply and generate duplicate ObjectIds.
  const documents = node.rows;
  if (documents.length === 1) {
    return {
      kind: 'mongo',
      collection: m.collection,
      op: 'insertOne',
      args: { document: documents[0] },
    };
  }
  return {
    kind: 'mongo',
    collection: m.collection,
    op: 'insertMany',
    args: { documents, options: { ordered: !node.skipDuplicates } },
  };
}

// Mongo has no `$div` update operator, so an exact division cannot be
// expressed as an update document at all. Before 2.18.0 the IR quietly
// rewrote `divide: 3` into `$mul: 0.3333333333333333`, which drifts on a
// money column and turns an int field into a double. An aggregation-pipeline
// update (Mongo 4.2+) has a real `$divide`, so that is what a divide compiles
// to — every other op is translated into the equivalent pipeline expression
// so the whole update stays one atomic statement.
//
// Literals go through `$literal`: inside a pipeline a bare string beginning
// with `$` is a field reference, so `{ $set: { note: '$5 off' } }` would
// store the value of a field named `5 off` instead of the text.
function compileUpdateAsPipeline(
  m: ModelDef<any>,
  node: UpdateNode,
): Record<string, any>[] {
  const setStage: Record<string, any> = {};
  const ref = (k: string) => `$${appKeyToDbKey(k)}`;

  for (const [k, v] of Object.entries(remapAndCoerce(m, node.set ?? {}))) {
    setStage[k] = { $literal: v };
  }
  for (const [k, v0] of Object.entries(node.increment ?? {})) {
    const v = numOperand(m, k, v0);
    setStage[appKeyToDbKey(k)] = { $add: [{ $ifNull: [ref(k), 0] }, v] };
  }
  for (const [k, v0] of Object.entries(node.multiply ?? {})) {
    const v = numOperand(m, k, v0);
    setStage[appKeyToDbKey(k)] = { $multiply: [{ $ifNull: [ref(k), 0] }, v] };
  }
  for (const [k, v0] of Object.entries(node.divide ?? {})) {
    const v = numOperand(m, k, v0);
    setStage[appKeyToDbKey(k)] = { $divide: [{ $ifNull: [ref(k), 0] }, v] };
  }
  for (const [k, v0] of Object.entries(node.max ?? {})) {
    const v = numOperand(m, k, v0);
    setStage[appKeyToDbKey(k)] = { $max: [{ $ifNull: [ref(k), v] }, v] };
  }
  for (const [k, v0] of Object.entries(node.min ?? {})) {
    const v = numOperand(m, k, v0);
    setStage[appKeyToDbKey(k)] = { $min: [{ $ifNull: [ref(k), v] }, v] };
  }
  for (const [k, v] of Object.entries(node.push ?? {})) {
    const joined = { $concatArrays: [{ $ifNull: [ref(k), []] }, Array.isArray(v) ? v : [v]] };
    const slice = node.pushSlice?.[k];
    setStage[appKeyToDbKey(k)] = slice === undefined ? joined : { $slice: [joined, slice] };
  }
  for (const [k, v] of Object.entries(node.addToSet ?? {})) {
    setStage[appKeyToDbKey(k)] = {
      $setUnion: [{ $ifNull: [ref(k), []] }, Array.isArray(v) ? v : [v]],
    };
  }
  for (const [k, v] of Object.entries(node.pull ?? {})) {
    setStage[appKeyToDbKey(k)] = {
      $filter: {
        input: { $ifNull: [ref(k), []] },
        cond: { $ne: ['$$this', v] },
      },
    };
  }

  const stages: Record<string, any>[] = [];
  if (Object.keys(setStage).length) stages.push({ $set: setStage });
  if (node.unset?.length) stages.push({ $unset: node.unset.map(appKeyToDbKey) });
  return stages;
}

export function compileUpdate(node: UpdateNode, modelOverride?: ModelDef<any>): MongoArtifact {
  const m = modelDef(node.model, modelOverride);
  const dividing = !!node.divide && Object.keys(node.divide).length > 0;
  if (dividing) {
    if (node.updateWhere) {
      throw new Error(
        '[forge:mongo] an update cannot combine `divide` with `updateWhere` — the divide needs a ' +
        'pipeline update, which has no arrayFilters. Split it into two updates.',
      );
    }
    if (node.upsertCreate) {
      // A pipeline update has no insert-only branch ($setOnInsert is an
      // update-document operator), so "divide on conflict, seed on insert"
      // cannot be one statement. Say so instead of silently dropping one half.
      throw new Error(
        '[forge:mongo] upsert cannot combine `create` with a `divide` update. ' +
        'Mongo needs an aggregation-pipeline update for an exact divide, and a ' +
        'pipeline has no $setOnInsert. Split it: upsert the row first, then ' +
        'update with the divide.',
      );
    }
    const pipeline = compileUpdateAsPipeline(m, node);
    const filter = compileWhere(m, node.where);
    return node.many
      ? { kind: 'mongo', collection: m.collection, op: 'updateMany', args: { filter, update: pipeline } }
      : {
          kind: 'mongo',
          collection: m.collection,
          op: 'findOneAndUpdate',
          args: { filter, update: pipeline, options: { returnDocument: 'after' } },
        };
  }
  const update: Record<string, any> = {};
  if (node.set && Object.keys(node.set).length) {
    update.$set = remapAndCoerce(m, node.set);
  }
  if (node.increment && Object.keys(node.increment).length) {
    update.$inc = remapKeys(m, node.increment);
  }
  if (node.multiply && Object.keys(node.multiply).length) {
    update.$mul = remapKeys(m, node.multiply);
  }
  if (node.max && Object.keys(node.max).length) {
    update.$max = remapKeys(m, node.max);
  }
  if (node.min && Object.keys(node.min).length) {
    update.$min = remapKeys(m, node.min);
  }
  if (node.push && Object.keys(node.push).length) {
    // Coerced too: pushing an id string onto an array of objectId would
    // otherwise store a String next to ObjectIds in the same array.
    // A list is spread with $each — bare, Mongo pushes the list itself as one
    // nested element. `$slice` keeps the first (n > 0) or last (n < 0) n.
    const push = remapAndCoerce(m, node.push);
    for (const [k, v] of Object.entries(node.push)) {
      const slice = node.pushSlice?.[k];
      const key = appKeyToDbKey(k);
      if (Array.isArray(v) || slice !== undefined) {
        push[key] = { $each: Array.isArray(push[key]) ? push[key] : [push[key]], ...(slice !== undefined ? { $slice: slice } : {}) };
      }
    }
    update.$push = push;
  }
  if (node.addToSet && Object.keys(node.addToSet).length) {
    const add = remapAndCoerce(m, node.addToSet);
    for (const [k, v] of Object.entries(add)) if (Array.isArray(v)) add[k] = { $each: v };
    update.$addToSet = add;
  }
  if (node.pull && Object.keys(node.pull).length) {
    update.$pull = remapAndCoerce(m, node.pull);
  }
  if (node.unset?.length) {
    update.$unset = Object.fromEntries(node.unset.map((k) => [appKeyToDbKey(k), '']));
  }
  const arrayFilters = compileUpdateWhere(m, node, update);
  if (node.upsertCreate) {
    // upsertCreate is pre-coerced (defaults included) by the wrapper's
    // upsert() before being passed via the IR.
    //
    // Mongo rejects the same path appearing in $setOnInsert and another update
    // operator ("Updating the path 'x' would create a conflict at 'x'"), and it
    // treats a path that prefixes another (`a` vs `a.b`) as a conflict too. Any
    // field the update already writes is therefore dropped from $setOnInsert —
    // on insert the update operator ($set/$inc/$mul/$push/$unset) sets it anyway,
    // so create/update overlap (e.g. `create:{ seq:1 }, update:{ seq:{increment:1} }`)
    // and "set the same fields whether inserting or updating" both just work.
    const writtenPaths = [
      ...Object.keys(update.$set || {}),
      ...Object.keys(update.$inc || {}),
      ...Object.keys(update.$mul || {}),
      ...Object.keys(update.$max || {}),
      ...Object.keys(update.$min || {}),
      ...Object.keys(update.$push || {}),
      ...Object.keys(update.$addToSet || {}),
      ...Object.keys(update.$pull || {}),
      ...Object.keys(update.$unset || {}),
    ];
    const conflicts = (a: string, b: string): boolean =>
      a === b || a.startsWith(b + '.') || b.startsWith(a + '.');
    const setOnInsert: Record<string, any> = {};
    for (const [k, v] of Object.entries(node.upsertCreate)) {
      if (!writtenPaths.some((w) => conflicts(k, w))) setOnInsert[k] = v;
    }
    if (Object.keys(setOnInsert).length) update.$setOnInsert = setOnInsert;
  }
  const filter = compileWhere(m, node.where);
  if (node.upsertCreate) {
    return {
      kind: 'mongo',
      collection: m.collection,
      op: 'findOneAndUpdate',
      args: { filter, update, options: { upsert: true, returnDocument: 'after', ...arrayFilters } },
    };
  }
  if (node.many) {
    return { kind: 'mongo', collection: m.collection, op: 'updateMany', args: { filter, update, ...(arrayFilters.arrayFilters ? { options: arrayFilters } : {}) } };
  }
  return {
    kind: 'mongo',
    collection: m.collection,
    op: 'findOneAndUpdate',
    args: { filter, update, options: { returnDocument: 'after', ...arrayFilters, ...(node.orderBy?.length ? { sort: compileOrderBy(node.orderBy) } : {}) } },
  };
}

// `updateWhere` on a list column: each data field becomes a positional path
// (`inbox.$[fw0].read`) and the item filter an arrayFilters entry, so the
// matching items change in place in the same single update. No filter means
// every item (`$[]`). Values are coerced by the embed's own fields.
function compileUpdateWhere(m: ModelDef<any>, node: UpdateNode, update: Record<string, any>): { arrayFilters?: Record<string, unknown>[] } {
  if (!node.updateWhere) return {};
  const filters: Record<string, unknown>[] = [];
  let n = 0;
  for (const [k, { where, data }] of Object.entries(node.updateWhere)) {
    const def = getFieldDef(m, k);
    const itemFields: Record<string, any> = (def as any)?.embedOf?.()?.fields ?? {};
    const coerce = (f: string, v: unknown) => (itemFields[f] ? coerceFieldValue(itemFields[f], v) : v);
    const id = `fw${n++}`;
    const filter = itemFilter(id, where, coerce);
    const slot = `${appKeyToDbKey(k)}.${filter ? `$[${id}]` : '$[]'}`;
    if (filter) filters.push(filter);
    for (const [f, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && 'increment' in v && Object.keys(v).length === 1) {
        (update.$inc ??= {})[`${slot}.${f}`] = Number((v as any).increment);
      } else {
        (update.$set ??= {})[`${slot}.${f}`] = coerce(f, v);
      }
    }
  }
  return filters.length ? { arrayFilters: filters } : {};
}

export function compileDelete(node: DeleteNode, modelOverride?: ModelDef<any>): MongoArtifact {
  const m = modelDef(node.model, modelOverride);
  const filter = compileWhere(m, node.where);
  if (node.many) {
    return { kind: 'mongo', collection: m.collection, op: 'deleteMany', args: { filter } };
  }
  return { kind: 'mongo', collection: m.collection, op: 'findOneAndDelete', args: { filter } };
}

// Numeric-op operands. A decimal column is stored as Decimal128, and its
// operand goes as one too so the arithmetic stays decimal.
function remapKeys(m: ModelDef<any>, obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of Object.keys(obj)) out[appKeyToDbKey(k)] = numOperand(m, k, obj[k]);
  return out;
}

function numOperand(m: ModelDef<any>, k: string, v: any): any {
  const def = getFieldDef(m, k);
  return def?.kind === 'decimal' ? coerceFieldValue(def, v) : v;
}

/**
 * Rename keys AND coerce values to their BSON types.
 *
 * `remapKeys` alone was what the update path used before 2.18.0, and it
 * renamed without coercing. Create coerced (via coerceCreatePayload) and
 * `where` coerced (via compileLeaf) — only update did not. So the same field
 * written two ways ended up with two different BSON types in the same
 * collection:
 *
 *   create({ data: { location_id: '652f…' } })   → ObjectId('652f…')
 *   update({ data: { location_id: '652f…' } })   → "652f…"   (a String!)
 *
 * and because `where` DOES coerce, `findMany({ where: { location_id: id } })`
 * searched for the ObjectId and silently never matched the string rows. The
 * damage is permanent and invisible until something counts the rows — it needs
 * a repair script to undo, which is how this was found.
 *
 * The same applied to dates: an ISO string handed to `update` stayed a string,
 * so range queries on it stopped working.
 */
function remapAndCoerce(m: ModelDef<any>, obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of Object.keys(obj)) {
    const def = getFieldDef(m, k);
    out[appKeyToDbKey(k)] = def ? coerceFieldValue(def, obj[k], { model: m.collection, name: k }) : obj[k];
  }
  return out;
}

// Same logical op as the PG compiler: pre-filter $match, aggregate $group,
// post-filter $match on aggregate aliases (having), sort/limit/skip. The
// wrapper reshapes the result into Prisma's nested `{ <by-cols>, _count, ... }`.
export function compileGroupBy(node: GroupByNode, modelOverride?: ModelDef<any>): MongoArtifact {
  const m = modelDef(node.model, modelOverride);
  const pipeline: any[] = [];

  if (node.where) {
    const f = compileWhere(m, node.where);
    if (Object.keys(f).length) pipeline.push({ $match: f });
  }

  const keys = groupKeys(node);
  const groupId: Record<string, any> = {};
  for (const k of keys) groupId[k.as] = mongoKeyExpr(k);
  const groupStage: Record<string, any> = { _id: groupId };
  const sized: string[] = [];

  // Flat aliases. A filtered aggregate is the same accumulator over
  // `$cond: [condition, value, null]` (null is skipped by all of them); a
  // distinct count collects a set and takes its size after the $group.
  const aliasOf = (e: AggEntry) => `__agg_${e.bucket.slice(1)}_${e.alias}`;
  const addAgg = (e: AggEntry) => {
    const alias = aliasOf(e);
    if (alias in groupStage) return alias;
    const val = e.field === '_all' ? 1 : `$${appKeyToDbKey(e.field)}`;
    const conds: any[] = [];
    if (e.where) conds.push(mongoExprFromWhere(m, e.where));
    // `_count: { email: true }` counts the rows where it is set, as SQL's
    // COUNT(col) does. It was `$sum: '$email'`, which adds the values up.
    if (e.bucket === '_count' && e.field !== '_all') conds.push({ $gt: [val, null] });
    const cond = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : { $and: conds };
    if (e.bucket === '_count' && e.distinct) {
      groupStage[alias] = { $addToSet: { $cond: [cond, val, '$$REMOVE'] } };
      sized.push(alias);
    } else if (e.bucket === '_count') {
      groupStage[alias] = { $sum: cond ? { $cond: [cond, 1, 0] } : 1 };
    } else {
      const op = ({ _avg: '$avg', _sum: '$sum', _min: '$min', _max: '$max' } as Record<string, string>)[e.bucket];
      groupStage[alias] = { [op]: cond ? { $cond: [cond, val, null] } : val };
    }
    return alias;
  };
  for (const e of groupAggs(node)) addAgg(e);

  // A having / orderBy on an aggregate the caller did not ask for still needs
  // the accumulator (matching on a missing field kept no group); it is
  // computed, used and dropped.
  const hidden: string[] = [];
  const refAlias = (bucket: string, name: string) => {
    const e = aggRef(node, bucket as AggBucket, name);
    const alias = aliasOf(e);
    if (!(alias in groupStage)) { addAgg(e); hidden.push(alias); }
    return alias;
  };
  const havingMatch: Record<string, any> = {};
  for (const [bucket, inner] of Object.entries(node.having ?? {})) {
    for (const [field, opObj] of Object.entries(inner as any)) {
      const alias = refAlias(bucket, field);
      const cmp: Record<string, any> = {};
      for (const [op, val] of Object.entries(opObj as Record<string, any>)) {
        const mongoOp = (({ gt: '$gt', gte: '$gte', lt: '$lt', lte: '$lte', equals: '$eq', not: '$ne', in: '$in', notIn: '$nin' }) as Record<string, string>)[op];
        if (!mongoOp) throw new Error(`[forge] having: unknown operator '${op}'.`);
        cmp[mongoOp] = val;
      }
      if (Object.keys(cmp).length) havingMatch[alias] = cmp;
    }
  }
  const sort: Record<string, 1 | -1> = {};
  for (const e of node.orderBy ?? []) {
    const path = e.agg
      ? refAlias(e.agg.bucket, e.agg.field)
      : keys.some((k) => k.as === e.field) ? `_id.${e.field}` : appKeyToDbKey(e.field);
    sort[path] = e.direction === 'desc' ? -1 : 1;
  }

  pipeline.push({ $group: groupStage });
  if (sized.length) pipeline.push({ $set: Object.fromEntries(sized.map((a) => [a, { $size: `$${a}` }])) });
  if (Object.keys(havingMatch).length) pipeline.push({ $match: havingMatch });
  if (Object.keys(sort).length) pipeline.push({ $sort: sort });
  if (hidden.length) pipeline.push({ $unset: hidden });
  if (node.offset != null) pipeline.push({ $skip: node.offset });
  if (node.limit  != null) pipeline.push({ $limit: node.limit });

  return {
    kind: 'mongo',
    collection: m.collection,
    op: 'aggregate',
    args: { pipeline },
  };
}

// A computed groupBy key as an aggregation expression.
function mongoKeyExpr(k: GroupKey): any {
  let v: any = `$${appKeyToDbKey(k.column)}${k.path ? '.' + k.path.join('.') : ''}`;
  if (k.unit) {
    const tz = k.timeZone ?? 'UTC';
    return { $dateTrunc: { date: v, unit: k.unit, timezone: fixedOffsetMinutes(tz) === 0 ? 'UTC' : tz, ...(k.unit === 'week' ? { startOfWeek: 'monday' } : {}) } };
  }
  if (k.bin != null) {
    v = { $convert: { input: v, to: 'double', onError: null, onNull: null } };
    return { $multiply: [{ $floor: { $divide: [v, k.bin] } }, k.bin] };
  }
  return v;
}

// The condition of a filtered aggregate, as an aggregation expression. The
// where is compiled to a query filter first (so values are coerced exactly as
// a find coerces them) and the filter is then translated. Query semantics are
// kept where expressions differ: a missing field equals null, a comparison
// never matches null, a regex only matches strings.
export function mongoExprFromWhere(model: ModelDef<any>, tree: WhereTree): any {
  return filterToExpr(compileWhere(model, tree));
}

function filterToExpr(f: Record<string, any>): any {
  const parts: any[] = [];
  for (const [k, v] of Object.entries(f)) {
    if (k === '$and' || k === '$or' || k === '$nor') {
      const xs = (v as any[]).map(filterToExpr);
      parts.push(k === '$nor' ? { $not: [{ $or: xs }] } : { [k]: xs });
    } else if (k === '$expr') {
      parts.push(v);
    } else if (k.startsWith('$')) {
      throw new Error(`[forge:mongo] a filtered aggregate cannot use '${k}' on MongoDB. Use plain comparisons on this model's columns.`);
    } else {
      parts.push(fieldToExpr(`$${k}`, v));
    }
  }
  return parts.length === 0 ? true : parts.length === 1 ? parts[0] : { $and: parts };
}

function isOperatorDoc(v: unknown): v is Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || v instanceof Date || v instanceof RegExp) return false;
  const ks = Object.keys(v);
  return ks.length > 0 && ks.every((k) => k.startsWith('$'));
}

function fieldToExpr(path: string, v: unknown): any {
  if (!isOperatorDoc(v)) return eqExpr(path, v);
  const parts: any[] = [];
  const doc = v as Record<string, any>;
  for (const [op, x] of Object.entries(doc)) {
    switch (op) {
      case '$eq': parts.push(eqExpr(path, x)); break;
      case '$ne': parts.push({ $not: [eqExpr(path, x)] }); break;
      case '$gt': case '$gte': case '$lt': case '$lte':
        parts.push({ $and: [{ $gt: [path, null] }, { [op]: [path, x] }] });
        break;
      case '$in': parts.push({ $in: [{ $ifNull: [path, null] }, x] }); break;
      case '$nin': parts.push({ $not: [{ $in: [{ $ifNull: [path, null] }, x] }] }); break;
      case '$exists': parts.push(x ? { $ne: [{ $type: path }, 'missing'] } : { $eq: [{ $type: path }, 'missing'] }); break;
      case '$regex': {
        const re = x instanceof RegExp ? x.source : String(x);
        const options = (x instanceof RegExp ? x.flags.replace(/[gyu]/g, '') : '') + (doc.$options ?? '');
        parts.push({ $cond: [{ $eq: [{ $type: path }, 'string'] }, { $regexMatch: { input: path, regex: re, ...(options ? { options } : {}) } }, false] });
        break;
      }
      case '$options': break;
      case '$not': parts.push({ $not: [fieldToExpr(path, x)] }); break;
      default:
        throw new Error(`[forge:mongo] a filtered aggregate cannot use '${op}' on MongoDB. Use plain comparisons on this model's columns.`);
    }
  }
  return parts.length === 1 ? parts[0] : { $and: parts };
}

function eqExpr(path: string, x: unknown): any {
  if (x === null) return { $lte: [path, null] };
  if (x instanceof RegExp) return fieldToExpr(path, { $regex: x });
  return { $eq: [path, x] };
}
