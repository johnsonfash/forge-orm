import type { ModelDef } from '../../schema/types';
import type { ProjectionPlan, RelationPlan, SelectNode, WhereTree } from '../types';
import { buildWhereTree, unknownTargetError, type SchemaContext } from './where';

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
    for (const key of Object.keys(args.include)) {
      const v = args.include[key];
      if (v === false || v == null) continue;
      if (key === '_count') {
        collectCounts(model, v, counts, countWhere, schema);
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
      projection: counts.length || omitFields?.length
        ? { fields: [], omit: omitFields, counts, exclusive: false, ...withCountWhere(countWhere) }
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
    for (const key of Object.keys(args.select)) {
      const v = args.select[key];
      if (v === false || v == null) continue;
      if (key === '_count') {
        collectCounts(model, v, counts, countWhere, schema);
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
      projection: { fields, counts, exclusive: true, ...withCountWhere(countWhere) },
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

function toRelationPlan(
  name: string,
  rel: ReturnType<ModelDef<any>['relations']>[string],
  nestedArgs: any,
  schema?: SchemaContext,
): RelationPlan {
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
      limit: nestedArgs.take ?? nestedArgs.limit,
      offset: nestedArgs.skip ?? nestedArgs.offset,
      ...({ __rawArgs: nestedArgs, __target: rel.target } as any),
    };
  } else {
    plan.nested = {
      cardinality: rel.kind === 'one' ? 'one' : 'many',
      limit: nestedArgs.take ?? nestedArgs.limit,
      offset: nestedArgs.skip ?? nestedArgs.offset,
      ...({ __rawArgs: nestedArgs } as any),
    };
  }
  return plan;
}
