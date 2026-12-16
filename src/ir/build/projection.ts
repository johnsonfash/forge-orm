import { assertKnownArgs, INCLUDE_ARGS, pageArg } from './paging';
import type { ModelDef } from '../../schema/types';
import type { ProjectionPlan, RelationAggregate, RelationPlan, SelectNode, WhereTree } from '../types';
import { buildWhereTree, unknownTargetError, type SchemaContext } from './where';
import { buildOrderBy } from './orderby';

const REL_AGG_BUCKETS = new Set(['_sum', '_avg', '_min', '_max']);

// Build the projection + relation hydration plan from a caller's `select` /
// `include` / `omit` args. Schema-side names; adapters map to columns/keys.
//
// When `schema` is supplied, nested relation args (`include: { posts: { where,
// orderBy, take } }`) get compiled into a fully-formed sub-SelectNode on the
// RelationPlan so adapters can recurse cleanly during hydration. Without schema,
// nested args are stashed as `__rawArgs`.

export interface BuildProjectionResult {
  projection?: ProjectionPlan;
  hydration?: RelationPlan[];
}

export function buildProjection(
  model: ModelDef<any>,
  args: { select?: any; include?: any; omit?: any },
  schema?: SchemaContext,
): BuildProjectionResult {
  const relations = model.relations();

  // omit path (Prisma 5.13+)
  if (args.omit && !args.select && !args.include) {
    const drop: string[] = [];
    for (const k of Object.keys(args.omit)) {
      if (args.omit[k]) drop.push(k);
    }
    if (drop.length === 0) return {};
    return { projection: { fields: [], omit: drop, counts: [], exclusive: false } };
  }

  // include path (all scalars + listed relations)
  if (args.include) {
    const hydration: RelationPlan[] = [];
    const counts: string[] = [];
    const countWhere: Record<string, WhereTree> = {};
    const relAggs: RelationAggregate[] = [];
    for (const key of Object.keys(args.include)) {
      const v = args.include[key];
      if (v === false || v == null) continue;
      if (key === '_count') {
        collectCounts(model, v, counts, countWhere, schema);
        continue;
      }
      if (REL_AGG_BUCKETS.has(key)) {
        collectRelAggs(model, key as RelationAggregate['bucket'], v, relAggs, schema);
        continue;
      }
      const rel = relations[key];
      if (!rel) throw unknownKeyError(model, 'include', key);
      hydration.push(toRelationPlan(key, rel, v === true ? {} : v, schema));
    }
    const omitFields: string[] | undefined = args.omit
      ? Object.keys(args.omit).filter((k) => args.omit[k])
      : undefined;
    return {
      projection: counts.length || omitFields?.length || relAggs.length
        ? { fields: [], omit: omitFields, counts, exclusive: false, ...withCountWhere(countWhere), ...(relAggs.length ? { relAggs } : {}) }
        : undefined,
      hydration: hydration.length ? hydration : undefined,
    };
  }

  // select path (only listed scalars + listed relations)
  if (args.select) {
    const fields: string[] = [];
    const hydration: RelationPlan[] = [];
    const counts: string[] = [];
    const countWhere: Record<string, WhereTree> = {};
    const relAggs: RelationAggregate[] = [];
    for (const key of Object.keys(args.select)) {
      const v = args.select[key];
      if (v === false || v == null) continue;
      if (key === '_count') {
        collectCounts(model, v, counts, countWhere, schema);
        continue;
      }
      if (REL_AGG_BUCKETS.has(key)) {
        collectRelAggs(model, key as RelationAggregate['bucket'], v, relAggs, schema);
        continue;
      }
      const rel = relations[key];
      if (rel) {
        hydration.push(toRelationPlan(key, rel, v === true ? {} : v, schema));
        continue;
      }
      if (model.fields[key] == null) throw unknownKeyError(model, 'select', key);
      fields.push(key);
    }
    return {
      projection: { fields, counts, exclusive: true, ...withCountWhere(countWhere), ...(relAggs.length ? { relAggs } : {}) },
      hydration: hydration.length ? hydration : undefined,
    };
  }

  // No select / include / omit — full scalars, no relations.
  return {};
}

function withCountWhere(cw: Record<string, WhereTree>): { countWhere?: Record<string, WhereTree> } {
  return Object.keys(cw).length ? { countWhere: cw } : {};
}

// An include / select key that is neither a relation nor a column used to be
// skipped, so a typo quietly loaded nothing (or, in select, asked the
// database for a column it does not have).
function unknownKeyError(model: ModelDef<any>, where: 'include' | 'select', key: string): Error {
  const rels = Object.keys(model.relations());
  const isField = model.fields[key] != null;
  return new Error(
    `[forge] ${where}.${key} on '${model.collection}': ` +
    (isField
      ? `'${key}' is a column, not a relation. include only takes relations (every column is returned already); use select to pick columns.`
      : `no such ${where === 'include' ? 'relation' : 'column or relation'}.` +
        (rels.length ? ` Relations: ${rels.join(', ')}.` : ' This model declares no relations.')),
  );
}

// `_count: true` (every to-many relation), or `_count: { select: { posts:
// true, comments: { where: { … } } } }`. Anything else used to be dropped, and
// a `where` on a counted relation was ignored, so the count was unfiltered.
function collectCounts(
  model: ModelDef<any>,
  v: unknown,
  counts: string[],
  countWhere: Record<string, WhereTree>,
  schema?: SchemaContext,
): void {
  const relations = model.relations();
  if (v === true) {
    for (const [name, rel] of Object.entries(relations)) if (rel.kind === 'many') counts.push(name);
    return;
  }
  const sel = v && typeof v === 'object' ? (v as { select?: unknown }).select : undefined;
  if (!sel || typeof sel !== 'object' || Object.keys(v as object).some((k) => k !== 'select')) {
    throw new Error(
      `[forge] _count on '${model.collection}' takes true or { select: { <relation>: true | { where } } }, ` +
      `got ${JSON.stringify(v)}.`,
    );
  }
  for (const [name, spec] of Object.entries(sel as Record<string, unknown>)) {
    if (spec === false || spec == null) continue;
    const rel = relations[name];
    if (!rel) {
      throw new Error(
        `[forge] _count.select.${name} on '${model.collection}': no such relation. ` +
        `Relations: ${Object.keys(relations).join(', ') || '(none)'}.`,
      );
    }
    if (spec !== true) {
      const keys = spec && typeof spec === 'object' ? Object.keys(spec) : [];
      if (!keys.length || keys.some((k) => k !== 'where')) {
        throw new Error(
          `[forge] _count.select.${name} on '${model.collection}' takes true or { where: { … } }, got ${JSON.stringify(spec)}.`,
        );
      }
      const target = schema?.[rel.target];
      if (schema && !target) throw unknownTargetError(model, name, rel.target);
      const tree = target ? buildWhereTree(target, (spec as { where: unknown }).where, schema) : undefined;
      if (tree) countWhere[name] = tree;
    }
    counts.push(name);
  }
}

// `_avg: { select: { rating: { relation?: 'reviews', field: 'stars', where?,
// orderBy?, take? } } }`. The name is the relation unless `relation` says
// otherwise, so one relation can feed several aggregates.
function collectRelAggs(
  model: ModelDef<any>,
  bucket: RelationAggregate['bucket'],
  v: unknown,
  out: RelationAggregate[],
  schema?: SchemaContext,
): void {
  const err = (msg: string) => new Error(
    `[forge] ${bucket} on '${model.collection}': ${msg}\n` +
    `  Shape: ${bucket}: { select: { <name>: { relation?, field, where?, orderBy?, take? } } }`,
  );
  const sel = v && typeof v === 'object' ? (v as { select?: unknown }).select : undefined;
  if (!sel || typeof sel !== 'object' || Object.keys(v as object).some((k) => k !== 'select')) {
    throw err(`takes { select: { … } }, got ${JSON.stringify(v)}.`);
  }
  const relations = model.relations();
  for (const [name, spec] of Object.entries(sel as Record<string, unknown>)) {
    if (spec === false || spec == null) continue;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw err(`${name} takes { field, … }, got ${JSON.stringify(spec)}.`);
    const s = spec as { relation?: unknown; field?: unknown; where?: unknown; orderBy?: unknown; take?: unknown };
    for (const k of Object.keys(s)) {
      if (!['relation', 'field', 'where', 'orderBy', 'take'].includes(k)) throw err(`${name}: unknown option '${k}'.`);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw err(`'${name}' must be letters, digits and _.`);
    const relName = typeof s.relation === 'string' ? s.relation : name;
    const rel = relations[relName];
    if (!rel) throw err(`${name}: '${relName}' is not a relation. Relations: ${Object.keys(relations).join(', ') || '(none)'}.`);
    if (rel.kind !== 'many') throw err(`${name}: '${relName}' is a to-one relation; aggregates run over a to-many relation.`);
    const target = schema?.[rel.target];
    if (schema && !target) throw unknownTargetError(model, relName, rel.target);
    if (typeof s.field !== 'string') throw err(`${name} needs a field of '${rel.target}'.`);
    if (target && target.fields[s.field] == null) throw err(`${name}: '${s.field}' is not a column of '${target.collection}'.`);
    if (s.take !== undefined && (!Number.isInteger(s.take) || (s.take as number) < 1)) throw err(`${name}: take must be a positive integer.`);
    if (s.take !== undefined && s.orderBy === undefined) throw err(`${name}: take needs an orderBy, or which rows count is up to the database.`);
    const orderBy = s.orderBy === undefined ? undefined : buildOrderBy(s.orderBy, 'select');
    for (const o of orderBy ?? []) {
      if (target && target.fields[o.field] == null) throw err(`${name}: orderBy '${o.field}' is not a column of '${target.collection}'.`);
    }
    const agg: RelationAggregate = { bucket, name, relation: relName, field: s.field };
    const kind = (target?.fields[s.field] as { kind?: string } | undefined)?.kind;
    if (kind) agg.kind = kind;
    if (s.where !== undefined && target) {
      const w = buildWhereTree(target, s.where, schema);
      if (w) agg.where = w;
    }
    if (orderBy?.length) agg.orderBy = orderBy;
    if (s.take !== undefined) agg.take = s.take as number;
    out.push(agg);
  }
}

function toRelationPlan(
  name: string,
  rel: ReturnType<ModelDef<any>['relations']>[string],
  nestedArgs: any,
  schema?: SchemaContext,
): RelationPlan {
  assertKnownArgs(`include.${name}`, nestedArgs, INCLUDE_ARGS);
  const plan: RelationPlan = {
    name,
    kind: rel.kind,
    target: rel.target,
    on: rel.on,
    refs: rel.refs,
  };
  if (!nestedArgs) return plan;
  const hasNested =
    nestedArgs.select || nestedArgs.include || nestedArgs.omit
    || nestedArgs.where || nestedArgs.orderBy
    || nestedArgs.take !== undefined || nestedArgs.skip !== undefined
    || nestedArgs.limit !== undefined || nestedArgs.offset !== undefined
    || nestedArgs.distinct;
  if (!hasNested) return plan;

  const targetModel = schema?.[rel.target];
  if (targetModel) {
    // We can't import buildSelect here without circular deps, so build/index.ts
    // handles the recursion — stash args verbatim and the orchestrator builds
    // the full node.
    plan.nested = {
      cardinality: rel.kind === 'one' ? 'one' : 'many',
      limit: pageArg('take', nestedArgs.take ?? nestedArgs.limit, `include.${name}.`),
      offset: pageArg('skip', nestedArgs.skip ?? nestedArgs.offset, `include.${name}.`),
      ...({ __rawArgs: nestedArgs, __target: rel.target } as any),
    };
  } else {
    plan.nested = {
      cardinality: rel.kind === 'one' ? 'one' : 'many',
      limit: pageArg('take', nestedArgs.take ?? nestedArgs.limit, `include.${name}.`),
      offset: pageArg('skip', nestedArgs.skip ?? nestedArgs.offset, `include.${name}.`),
      ...({ __rawArgs: nestedArgs } as any),
    };
  }
  return plan;
}
