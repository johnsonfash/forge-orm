import type {
  CountNode,
  DeleteNode,
  GroupByNode,
  InsertNode,
  RelationPlan,
  SelectNode,
  UpdateNode,
} from '../../ir/types';
import { groupRowShaper } from '../../ir/group-rows';
import type { ModelDef } from '../../schema/types';
import { schema } from '../../schema';
import {
  compileCount as rawCompileCount,
  compileDelete as rawCompileDelete,
  compileGroupBy as rawCompileGroupBy,
  compileInsert as rawCompileInsert,
  compileSelect as rawCompileSelect,
  compileUpdate as rawCompileUpdate,
  jsonRelationEligible,
  planPgIncludes,
} from './compile-from-ir';
import { shapeCached, worthCaching, worthCachingInline } from '../../ir/compile-cache';
import { JSON_ORD_ALIAS, JSON_REL_ALIAS_PREFIX } from '../../ir/types';
import { withPgErrors } from './errors';
import { joinStatements, MAX_JOINED_PARAMS } from './combine';
import { decodeWideIntegerRows, decodeWideIntegers } from '../shared/wide-int';
import { hydrateManyRelation, hydrateOneRelation, liftRelationCounts, hasRelationTotals, type WindowedPaging } from '../../ir/hydrate-many';
import { refineFallbackGeo } from '../shared/haversine';

// Compiled SQL is reused per query shape; see ir/compile-cache.ts.
const compileCount = shapeCached('postgres:count', rawCompileCount, (n) => worthCaching(n));
const compileDelete = shapeCached('postgres:delete', rawCompileDelete, (n) => worthCaching(n));
const compileGroupBy = shapeCached('postgres:groupby', rawCompileGroupBy, (n) => worthCaching(n));
const compileInsert = shapeCached('postgres:insert', rawCompileInsert, (n) => worthCaching(n));
const compileSelect = shapeCached('postgres:select', rawCompileSelect, worthCachingInline);
const compileUpdate = shapeCached('postgres:update', rawCompileUpdate, (n) => worthCaching(n));

// Postgres IR executor — wires SQLArtifacts to a pg pool.
//
// Hydration is one SELECT per include level, `WHERE fk IN (…)`, paged per
// parent with ROW_NUMBER() when the include has a take or skip.

const WINDOWED: WindowedPaging = { enabled: true };

export interface PgPoolHandle {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface PgExecOpts {
  // A pg.PoolClient (when inside a $transaction) — overrides the pool for the
  // duration of the call so all queries land on the same connection / txn.
  client?: PgPoolHandle;
}

export async function executePgSelect(
  pool: PgPoolHandle,
  node: SelectNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<any[]> {
  const exec = opts.client ?? pool;
  node = planPgIncludes(node, model);
  const artifact = compileSelect(node, model);
  const { rows } = await withPgErrors(() => exec.query(artifact.sql, artifact.params));
  return finishSelect(exec, rows, node, model);
}

/** Decode and complete the rows of a compiled select (shared with findManyAndCount). */
async function finishSelect(exec: PgPoolHandle, rows: any[], node: SelectNode, model: ModelDef<any>): Promise<any[]> {
  let out = decodeWideIntegerRows(model, rows);
  // DISTINCT ON already returns one row per key; nothing to dedupe here.

  // Fallback geoPoint post-processing — when a `near` filter or `nearTo`
  // orderBy references a fallback-mode geo column, the SQL emitted a bbox
  // prefilter only (over-inclusive). Refine to the exact circle + annotate
  // _distanceMeters in app.
  out = refineFallbackGeo(out, node, model);

  if (hasRelationTotals(node.projection)) {
    liftRelationCounts(out, node.projection);
  }
  if (node.hydration?.length) {
    const rest = liftJsonRelations(out, model, node.hydration);
    if (rest.length) await hydrate(exec, out, model, rest);
  }
  return out;
}

// The relations compileSelect loaded as JSON columns: decode them onto each
// row and hand back the ones still to load per level.
function liftJsonRelations(rows: any[], model: ModelDef<any>, hydration: RelationPlan[]): RelationPlan[] {
  const rest: RelationPlan[] = [];
  for (const rel of hydration) {
    if (!jsonRelationEligible(model, rel)) { rest.push(rel); continue; }
    const key = JSON_REL_ALIAS_PREFIX + rel.name;
    const target = (schema as any)[rel.target] as ModelDef<any>;
    for (const r of rows) {
      let v = r[key];
      delete r[key];
      if (typeof v === 'string') v = JSON.parse(v);
      if (rel.kind === 'one') r[rel.name] = v == null ? null : decodeJsonRow(target, rel, v);
      else {
        const list = v ?? [];
        for (let i = 0; i < list.length; i++) list[i] = decodeJsonRow(target, rel, list[i]);
        r[rel.name] = list;
      }
    }
  }
  return rest;
}

const JSON_FLOATS: Record<string, number> = { NaN: NaN, Infinity: Infinity, '-Infinity': -Infinity };
const jsonDecodePlans = new WeakMap<object, Array<[string, (v: any) => any]>>();

function jsonDecodePlan(model: ModelDef<any>): Array<[string, (v: any) => any]> {
  let plan = jsonDecodePlans.get(model);
  if (plan) return plan;
  plan = [];
  for (const [name, f] of Object.entries(model.fields)) {
    const kind = (f as { kind: string }).kind;
    if (kind === 'dateTime') {
      plan.push([name, (v) => (typeof v !== 'string' ? v
        : v === 'infinity' ? Infinity : v === '-infinity' ? -Infinity : new Date(v))]);
    } else if (kind === 'float') {
      plan.push([name, (v) => (typeof v === 'string' && v in JSON_FLOATS ? JSON_FLOATS[v] : v)]);
    }
  }
  jsonDecodePlans.set(model, plan);
  return plan;
}

function decodeJsonRow(model: ModelDef<any>, rel: RelationPlan, row: any): any {
  const plan = jsonDecodePlan(model);
  for (let i = 0; i < plan.length; i++) {
    const [k, c] = plan[i];
    const v = row[k];
    if (v != null) row[k] = c(v);
  }
  if (JSON_ORD_ALIAS in row) delete row[JSON_ORD_ALIAS];
  row = decodeWideIntegers(model, row);
  const n = rel.nested;
  if (hasRelationTotals(n?.projection)) liftRelationCounts([row], n!.projection);
  if (n?.hydration?.length) liftJsonRelations([row], model, n.hydration);
  return row;
}



export async function executePgGroupBy(
  pool: PgPoolHandle,
  node: GroupByNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<any[]> {
  const exec = opts.client ?? pool;
  const artifact = compileGroupBy(node, model);
  const { rows } = await withPgErrors(() => exec.query(artifact.sql, artifact.params));
  return rows.map(groupRowShaper(node, { model }));
}

export async function executePgCount(
  pool: PgPoolHandle,
  node: CountNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<number> {
  const exec = opts.client ?? pool;
  const artifact = compileCount(node, model);
  const { rows } = await withPgErrors(() => exec.query(artifact.sql, artifact.params));
  // PG returns COUNT(*) as a string (bigint) — coerce to number. Safe up to
  // 2^53; for billion-row counts add a guard upstream.
  return Number(rows[0]?.count ?? 0);
}

export async function executePgInsert(
  pool: PgPoolHandle,
  node: InsertNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<{ docs: any[]; count: number }> {
  const exec = opts.client ?? pool;
  const artifact = compileInsert(node, model);
  const { rows, rowCount } = await withPgErrors(() => exec.query(artifact.sql, artifact.params));
  return { docs: decodeWideIntegerRows(model, rows), count: rowCount ?? rows.length };
}

export async function executePgUpdate(
  pool: PgPoolHandle,
  node: UpdateNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<{ doc?: any; count: number }> {
  const exec = opts.client ?? pool;
  const artifact = compileUpdate(node, model);
  const { rows, rowCount } = await withPgErrors(() => exec.query(artifact.sql, artifact.params));
  if (node.many || node.noReturn) return { count: rowCount ?? rows.length };
  return { doc: decodeWideIntegers(model, rows[0]), count: rows.length };
}

export async function executePgDelete(
  pool: PgPoolHandle,
  node: DeleteNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<{ doc?: any; count: number }> {
  const exec = opts.client ?? pool;
  // DELETE … RETURNING * gives us the removed row; cascade behaviour is
  // delegated to the DB engine via ON DELETE clauses set in DDL.
  const artifact = compileDelete(node, model);
  const { rows, rowCount } = await withPgErrors(() => exec.query(artifact.sql, artifact.params));
  if (node.many || node.noReturn) return { count: rowCount ?? rows.length };
  return { doc: decodeWideIntegers(model, rows[0]), count: rows.length };
}

async function hydrate(
  exec: PgPoolHandle,
  rows: any[],
  parentModel: ModelDef<any>,
  hydration: RelationPlan[],
): Promise<void> {
  if (rows.length === 0) return;
  for (const rel of hydration) {
    const targetModel = (schema as any)[rel.target] as ModelDef<any> | undefined;
    if (!targetModel) continue;
    const isOwningOne = rel.kind === 'one' && parentModel.fields[rel.on] != null;
    if (isOwningOne) await hydrateOwningOne(exec, rows, rel, targetModel);
    else if (rel.kind === 'one') await hydrateInverseOne(exec, rows, rel, targetModel);
    else await hydrateMany(exec, rows, rel, targetModel);
  }
}

async function hydrateOwningOne(
  exec: PgPoolHandle,
  rows: any[],
  rel: RelationPlan,
  targetModel: ModelDef<any>,
): Promise<void> {
  await hydrateOneRelation({
    rows, rel, parentField: rel.on, targetField: rel.refs, keyOf: stringKey,
    runSelect: (node) => executePgSelect(exec, node, targetModel),
  });
}

async function hydrateInverseOne(
  exec: PgPoolHandle,
  rows: any[],
  rel: RelationPlan,
  targetModel: ModelDef<any>,
): Promise<void> {
  await hydrateOneRelation({
    rows, rel, parentField: rel.refs, targetField: rel.on, keyOf: stringKey,
    runSelect: (node) => executePgSelect(exec, node, targetModel),
  });
}

async function hydrateMany(
  exec: PgPoolHandle,
  rows: any[],
  rel: RelationPlan,
  targetModel: ModelDef<any>,
): Promise<void> {
  await hydrateManyRelation({
    rows, rel, keyOf: stringKey,
    runSelect: (node) => executePgSelect(exec, node, targetModel),
    windowed: WINDOWED,
  });
}

function stringKey(v: any): string {
  if (v == null) return '\x00';
  return String(v);
}


// ─── One-statement shapes (query audit F2, F3, F5, F7, F8) ──────────────────

/**
 * Several `updateMany` nodes as ONE statement, each a data-modifying CTE.
 * They all run against the same snapshot, so the wrapper only sends items
 * that touch different rows (see CollectionWrapper.updateEach).
 */
export async function executePgUpdateBatch(
  pool: PgPoolHandle,
  nodes: UpdateNode[],
  model: ModelDef<any>,
  opts: PgExecOpts = {},
  /** Runs `fn` in a transaction: used when the items need several statements and none is open. */
  atomic?: <T>(fn: (exec: PgPoolHandle) => Promise<T>) => Promise<T>,
): Promise<{ count: number }> {
  const chunks = chunkByParams(nodes.map((n) => compileUpdate(n, model)));
  const run = async (exec: PgPoolHandle) => {
    let count = 0;
    for (const chunk of chunks) {
      const { sqls, params } = joinStatements(chunk);
      const ctes = sqls.map((s, i) => `u${i} AS (${s} RETURNING 1)`);
      const total = sqls.map((_, i) => `(SELECT count(*) FROM u${i})`).join(' + ');
      const { rows } = await withPgErrors(() => exec.query(`WITH ${ctes.join(', ')} SELECT ${total} AS n`, params));
      count += Number(rows[0]?.n ?? 0);
    }
    return { count };
  };
  if (chunks.length > 1 && !opts.client && atomic) return atomic(run);
  return run(opts.client ?? pool);
}

function chunkByParams<T extends { params: unknown[] }>(parts: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let n = 0;
  for (const p of parts) {
    if (cur.length && (n + p.params.length > MAX_JOINED_PARAMS || cur.length >= 500)) {
      out.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(p);
    n += p.params.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** `updateManyAndReturn`: the UPDATE hands back every row it wrote (F3). */
export async function executePgUpdateReturning(
  pool: PgPoolHandle,
  node: UpdateNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<any[]> {
  const exec = opts.client ?? pool;
  const a = compileUpdate(node, model);
  // A many-row update compiles without RETURNING (it reports a count).
  const sql = /\sRETURNING\s/i.test(a.sql.slice(-200)) ? a.sql : `${a.sql} RETURNING *`;
  const { rows } = await withPgErrors(() => exec.query(sql, a.params));
  return decodeWideIntegerRows(model, rows);
}

/** What `upsertMany` does with a column when the row is already there. */
export type UpsertManyOp = 'set' | 'increment' | 'max' | 'min';

/**
 * `upsertMany`: one `INSERT … ON CONFLICT (keys) DO UPDATE` for every row
 * (F5). `node` is the insert of all rows with skipDuplicates; its `ON
 * CONFLICT DO NOTHING` becomes the update.
 */
export async function executePgUpsertMany(
  pool: PgPoolHandle,
  node: InsertNode,
  model: ModelDef<any>,
  on: string[],
  update: Record<string, UpsertManyOp>,
  opts: PgExecOpts = {},
): Promise<{ count: number }> {
  const exec = opts.client ?? pool;
  const a = compileInsert(node, model);
  const q = (c: string) => `"${c.replace(/"/g, '""')}"`;
  const t = q(model.collection);
  const sets = Object.entries(update).map(([c, op]) => {
    const col = `${t}.${q(c)}`;
    const ex = `EXCLUDED.${q(c)}`;
    if (op === 'increment') return `${q(c)} = coalesce(${col}, 0) + ${ex}`;
    if (op === 'max') return `${q(c)} = CASE WHEN ${col} IS NULL OR ${col} < ${ex} THEN ${ex} ELSE ${col} END`;
    if (op === 'min') return `${q(c)} = CASE WHEN ${col} IS NULL OR ${col} > ${ex} THEN ${ex} ELSE ${col} END`;
    return `${q(c)} = ${ex}`;
  });
  for (const [name, fd] of Object.entries(model.fields)) {
    if ((fd as any).updatedAt && !(name in update)) sets.push(`${q(name)} = now()`);
  }
  if (!sets.length) {
    const pk = Object.keys(model.fields).find((k) => (model.fields[k] as any).kind === 'id') ?? on[0];
    sets.push(`${q(pk)} = ${t}.${q(pk)}`);
  }
  const marker = ' ON CONFLICT DO NOTHING';
  const at = a.sql.lastIndexOf(marker);
  if (at < 0) throw new Error('[forge:postgres] upsertMany: could not place ON CONFLICT (internal).');
  const sql = `${a.sql.slice(0, at)} ON CONFLICT (${on.map(q).join(', ')}) DO UPDATE SET ${sets.join(', ')}${a.sql.slice(at + marker.length)}`;
  const { rows, rowCount } = await withPgErrors(() => exec.query(sql, a.params));
  return { count: rowCount ?? rows.length };
}

/** One step of `$pipeline`, compiled by its wrapper. */
export interface PgPipelineStep {
  kind: 'insert' | 'update' | 'delete';
  node: any;
  model: ModelDef<any>;
  /** 'rows': the rows it wrote, decoded; 'count': how many. */
  returns: 'rows' | 'count';
}

/**
 * `$pipeline` (F7): several writes, any models, as ONE statement of
 * data-modifying CTEs. Every step sees the same snapshot - no step sees
 * another's write - and the whole statement is atomic on its own.
 */
export async function executePgPipeline(
  pool: PgPoolHandle,
  steps: PgPipelineStep[],
  opts: PgExecOpts = {},
): Promise<Array<any[] | number>> {
  const exec = opts.client ?? pool;
  const compiled = steps.map((s) =>
    s.kind === 'insert' ? compileInsert(s.node, s.model)
      : s.kind === 'update' ? compileUpdate(s.node, s.model)
        : compileDelete(s.node, s.model));
  const { sqls, params } = joinStatements(compiled);
  const ctes = sqls.map((s, i) => `s${i} AS (${s}${steps[i].returns === 'count' ? ' RETURNING 1' : ''})`);
  const outs = steps.map((s, i) => (s.returns === 'count'
    ? `(SELECT count(*) FROM s${i})`
    : `(SELECT coalesce(json_agg(s${i}), '[]'::json) FROM s${i})`));
  const { rows } = await withPgErrors(() =>
    exec.query(`WITH ${ctes.join(', ')} SELECT json_build_array(${outs.join(', ')}) AS r`, params));
  const r: any[] = rows[0]?.r ?? [];
  return steps.map((s, i) => (s.returns === 'count'
    ? Number(r[i] ?? 0)
    : (r[i] as any[]).map((row) => decodeJsonRow(s.model, {} as RelationPlan, row))));
}

/**
 * `findManyAndCount` (F8): the page and the total of every match in one
 * round trip. The count statement is the left side of a LATERAL join, so an
 * empty page still brings the total back (one row whose page side is null).
 */
export async function executePgSelectWithTotal(
  pool: PgPoolHandle,
  node: SelectNode,
  countNode: CountNode,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<{ rows: any[]; total: number }> {
  const exec = opts.client ?? pool;
  node = planPgIncludes(node, model);
  const c = compileCount(countNode, model);
  const s = compileSelect(node, model);
  const { sqls, params } = joinStatements([c, s]);
  const sql =
    `SELECT c."__forge_total", p.* FROM (SELECT cc.count AS "__forge_total" FROM (${sqls[0]}) cc) c ` +
    `LEFT JOIN LATERAL (SELECT row_number() OVER () AS "__forge_rn", s.* FROM (${sqls[1]}) s) p ON true ` +
    `ORDER BY p."__forge_rn"`;
  const { rows } = await withPgErrors(() => exec.query(sql, params));
  const total = Number(rows[0]?.__forge_total ?? 0);
  const page = rows.filter((r) => r.__forge_rn != null);
  for (const r of page) {
    delete r.__forge_total;
    delete r.__forge_rn;
  }
  return { rows: await finishSelect(exec, page, node, model), total };
}

/** What `groupByElements` asks for: keys and aggregates read from each list element. */
export interface ElementGroupSpec {
  array: string;
  by: string[];
  count: boolean;
  sum: string[];
  avg: string[];
  min: string[];
  max: string[];
  /** Sort by one aggregate or key; null = by the keys. */
  order: { agg: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'key'; field?: string; dir: 'asc' | 'desc' } | null;
  take?: number;
}

/**
 * `groupByElements` (F9): group the ELEMENTS of a JSON list column across
 * the matching rows, in SQL - `jsonb_array_elements` under a LATERAL join -
 * instead of loading every row to add the lists up in JavaScript.
 * `node` selects the list column of the matching rows.
 */
export async function executePgGroupByElements(
  pool: PgPoolHandle,
  node: SelectNode,
  spec: ElementGroupSpec,
  model: ModelDef<any>,
  opts: PgExecOpts = {},
): Promise<any[]> {
  const exec = opts.client ?? pool;
  const base = compileSelect(node, model);
  const params = [...base.params];
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const col = `t."${spec.array.replace(/"/g, '""')}"`;
  const cols: string[] = [];
  spec.by.forEach((k, i) => cols.push(`e.value->>${p(k)} AS "k${i}"`));
  if (spec.count) cols.push('count(*) AS "c"');
  const num = (k: string) => `(e.value->>${p(k)})::float8`;
  for (const fn of ['sum', 'avg', 'min', 'max'] as const) {
    spec[fn].forEach((k, i) => cols.push(`${fn}(${num(k)}) AS "${fn}${i}"`));
  }
  const group = spec.by.length ? ` GROUP BY ${spec.by.map((_, i) => i + 1).join(', ')}` : '';
  let order = '';
  if (spec.order) {
    const d = spec.order.dir === 'desc' ? 'DESC' : 'ASC';
    const o = spec.order;
    const ref = o.agg === 'count' ? '"c"'
      : o.agg === 'key' ? `"k${spec.by.indexOf(o.field!)}"`
        : `"${o.agg}${spec[o.agg].indexOf(o.field!)}"`;
    order = ` ORDER BY ${ref} ${d} NULLS LAST`;
  } else if (spec.by.length) {
    order = ` ORDER BY ${spec.by.map((_, i) => i + 1).join(', ')}`;
  }
  const limit = spec.take != null ? ` LIMIT ${p(spec.take)}` : '';
  const sql =
    `SELECT ${cols.join(', ')} FROM (${base.sql}) t ` +
    `CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END) e` +
    `${group}${order}${limit}`;
  const { rows } = await withPgErrors(() => exec.query(sql, params));
  return rows.map((r) => shapeElementGroup(spec, (k, i) => r[`k${i}`], (fn, i) => r[`${fn}${i}`], r.c));
}

export function shapeElementGroup(
  spec: ElementGroupSpec,
  key: (k: string, i: number) => unknown,
  agg: (fn: 'sum' | 'avg' | 'min' | 'max', i: number) => unknown,
  count: unknown,
): any {
  const out: any = {};
  spec.by.forEach((k, i) => { out[k] = key(k, i) ?? null; });
  if (spec.count) out._count = Number(count ?? 0);
  for (const fn of ['sum', 'avg', 'min', 'max'] as const) {
    if (!spec[fn].length) continue;
    const b: any = {};
    spec[fn].forEach((k, i) => { const v = agg(fn, i); b[k] = v == null ? null : Number(v); });
    out[`_${fn}`] = b;
  }
  return out;
}
