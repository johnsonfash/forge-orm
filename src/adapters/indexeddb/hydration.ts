// Relation hydration + relation-count materialisation.
//
// Same pattern the SQL adapters use, but sourced from IDB indexes instead
// of SQL joins. For each RelationPlan on the SelectNode.hydration array we
// collect parent keys once, do a single index scan on the target store, and
// attach results in-place. That's O(1) query per relation, not O(N).
//
// Hydrated shape:
//   * rel.kind === 'many' — child holds the FK; group children by rel.on and
//     attach to `parent[rel.name]` as an array.
//   * rel.kind === 'one'  — parent holds the FK; look up child by primary key
//     and attach to `parent[rel.name]` as a single object (or null).
//
// Relation counts (SelectNode.projection.counts: string[]) are handled by
// a separate pass — for each relation name we count children matching the
// parent's ref key and stamp `_count[relName]` on every parent row.

import type { ModelDef, RelationDef } from '../../schema/types';
import type { RelationPlan } from '../../ir/types';
import type { SchemaShape } from '../../schema/active';
import { primaryKeyField } from './planner';
import { cursorScanIds } from './cursor-scan';
import { softDeleteField } from '../../ir/build/soft-delete';
import { compilePredicate } from './predicate';
import { resolveRelationFilters } from './relation-filter';
import { unknownTargetError } from '../../ir/build/where';
import type { RelationAggregate, WhereTree } from '../../ir/types';

export async function hydrate(
  db: IDBDatabase,
  schema: SchemaShape,
  parentModelKey: string,
  parents: Record<string, unknown>[],
  hydration: RelationPlan[] | undefined,
): Promise<Record<string, unknown>[]> {
  if (!hydration || hydration.length === 0 || parents.length === 0) return parents;
  const parentModel = schema[parentModelKey] as unknown as ModelDef<any>;

  for (const rel of hydration) {
    const targetModel = schema[rel.target] as unknown as ModelDef<any> | undefined;
    if (!targetModel) continue;
    // A nested `where` never reached IndexedDB at all: rows were fetched by
    // index and handed back unfiltered, so `include: { posts: { where: … } }`
    // silently returned everything — and the soft-delete predicate the IR now
    // attaches to a relation sub-select would have been ignored with it.
    // There is no predicate to push down here, so it is evaluated in JS with
    // the same compiler the top-level residual filter uses.
    const keep = compilePredicate(await resolveRelationFilters(db, schema, targetModel, (rel.nested as { where?: WhereTree } | undefined)?.where));

    if (rel.kind === 'many') {
      const parentKeys = uniqueKeys(parents.map((p) => p[rel.refs]));
      const rows = (await getByIndex(db, targetModel.collection, rel.on, parentKeys)).filter(keep);
      const grouped = new Map<string, Record<string, unknown>[]>();
      for (const r of rows) {
        const key = String(r[rel.on]);
        const arr = grouped.get(key) ?? [];
        arr.push(r);
        grouped.set(key, arr);
      }
      // Nested orderBy / skip / take, then the nested include, counts and
      // select. All of these were ignored here: an included relation came
      // back unsorted, untrimmed and with every column.
      for (const [k, group] of grouped) {
        grouped.set(k, await finishNested(db, schema, rel, pageOf(group, rel)));
      }
      for (const p of parents) {
        p[rel.name] = grouped.get(String(p[rel.refs])) ?? [];
      }
    } else {
      const childIds = uniqueKeys(parents.map((p) => p[rel.on]));
      const fetched = (await cursorScanIds(db, targetModel.collection, childIds)).filter(keep);
      const targetPk = primaryKeyField(targetModel);
      const byId = new Map(fetched.map((r) => [String(r[targetPk]), r] as const));
      const finished = await finishNested(db, schema, rel, fetched, true);
      const done = new Map(fetched.map((r, i) => [r, finished[i]] as const));
      for (const p of parents) {
        const key = p[rel.on];
        const r = key == null ? undefined : byId.get(String(key));
        p[rel.name] = r ? (done.get(r) ?? null) : null;
      }
    }
  }

  // Untouched by this pass — _count is handled separately in applyRelationCounts.
  void parentModel;
  return parents;
}

type Nested = {
  orderBy?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  limit?: number;
  offset?: number;
  cursor?: { fields: Record<string, unknown> };
  distinct?: string[];
  hydration?: RelationPlan[];
  projection?: { fields: string[]; omit?: string[]; counts: string[]; countWhere?: Record<string, WhereTree>; relAggs?: RelationAggregate[]; exclusive: boolean };
};

function pageOf(rows: Record<string, unknown>[], rel: RelationPlan): Record<string, unknown>[] {
  const n = rel.nested as Nested | undefined;
  if (!n) return rows;
  let out = rows;
  if (n.orderBy?.length) {
    out = [...out].sort((x, y) => {
      for (const o of n.orderBy!) {
        const c = cmp(x[o.field], y[o.field]);
        if (c !== 0) return o.direction === 'desc' ? -c : c;
      }
      return 0;
    });
  }
  // cursor and distinct were ignored here (the whole relation came back).
  const cur = n.cursor?.fields;
  if (cur && Object.keys(cur).length) {
    const dir = (k: string) => (n.orderBy?.find((o) => o.field === k)?.direction === 'desc' ? -1 : 1);
    out = out.filter((r) => {
      for (const k of Object.keys(cur)) {
        const c = cmp(r[k], cur[k]) * dir(k);
        if (c !== 0) return c > 0;
      }
      return false;
    });
  }
  if (n.distinct?.length) {
    const seen = new Set<string>();
    out = out.filter((r) => {
      const key = JSON.stringify(n.distinct!.map((f) => r[f] ?? null));
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (n.offset) out = out.slice(n.offset);
  if (n.limit != null) out = out.slice(0, n.limit);
  return out;
}

// The rows keep their order and count (one in, one out).
async function finishNested(
  db: IDBDatabase,
  schema: SchemaShape,
  rel: RelationPlan,
  rows: Record<string, unknown>[],
  copy = false,
): Promise<Record<string, unknown>[]> {
  const n = rel.nested as Nested | undefined;
  if (!n || rows.length === 0) return rows;
  if (copy) rows = rows.map((r) => ({ ...r }));
  if (n.hydration?.length) rows = await hydrate(db, schema, rel.target, rows, n.hydration);
  const p = n.projection;
  if (!p) return rows;
  if (p.counts?.length) await applyRelationCounts(db, schema, rel.target, rows, p.counts, p.countWhere);
  if (p.relAggs?.length) await applyRelationAggs(db, schema, rel.target, rows, p.relAggs);
  if (p.exclusive && p.fields.length + (n.hydration?.length ?? 0) + p.counts.length + (p.relAggs?.length ?? 0) > 0) {
    return rows.map((r) => {
      const out: Record<string, unknown> = {};
      for (const f of p.fields) out[f] = r[f];
      for (const h of n.hydration ?? []) out[h.name] = r[h.name];
      if (p.counts.length) out._count = r._count;
      for (const a of p.relAggs ?? []) out[a.bucket] = r[a.bucket];
      return out;
    });
  }
  if (p.omit?.length) {
    return rows.map((r) => {
      const out = { ...r };
      for (const f of p.omit!) delete out[f];
      return out;
    });
  }
  return rows;
}

export async function applyRelationCounts(
  db: IDBDatabase,
  schema: SchemaShape,
  parentModelKey: string,
  parents: Record<string, unknown>[],
  counts: string[] | undefined,
  countWhere?: Record<string, WhereTree>,
): Promise<void> {
  if (!counts || counts.length === 0 || parents.length === 0) return;
  const parentModel = schema[parentModelKey] as unknown as ModelDef<any>;
  const rels = (parentModel.relations?.() ?? {}) as Record<string, RelationDef>;

  for (const p of parents) {
    if (typeof p._count !== 'object' || p._count === null) p._count = {};
  }

  for (const relName of counts) {
    const rel = rels[relName];
    if (!rel) throw new Error(`[forge] _count: '${parentModel.collection}' has no relation '${relName}'.`);
    const targetModel = schema[rel.target] as unknown as ModelDef<any> | undefined;
    if (!targetModel) throw unknownTargetError(parentModel, relName, rel.target);
    const parentKeys = uniqueKeys(parents.map((p) => p[rel.refs]));
    const fetched = await getByIndex(db, targetModel.collection, rel.on, parentKeys);
    // Soft-deleted children are excluded so `_count` agrees with the rows
    // `include` hands back. IDB has no predicate to push down, so the filter
    // is applied here on the fetched rows.
    const sd = softDeleteField(targetModel);
    const keep = compilePredicate(await resolveRelationFilters(db, schema, targetModel, countWhere?.[relName]));
    const rows = fetched.filter((r) => (!sd || (r as Record<string, unknown>)[sd] == null) && keep(r));
    const byFk = new Map<string, number>();
    for (const r of rows) {
      const k = String(r[rel.on]);
      byFk.set(k, (byFk.get(k) ?? 0) + 1);
    }
    for (const p of parents) {
      (p._count as Record<string, number>)[relName] = byFk.get(String(p[rel.refs])) ?? 0;
    }
  }
}

async function getByIndex(
  db: IDBDatabase,
  storeName: string,
  keyPath: string,
  keys: IDBValidKey[],
): Promise<Record<string, unknown>[]> {
  if (keys.length === 0) return [];
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const idx = tryIndex(store, keyPath);
  const results: Record<string, unknown>[] = [];
  await Promise.all(keys.map((k) => new Promise<void>((resolve, reject) => {
    const req = idx ? idx.openCursor(IDBKeyRange.only(k)) : store.openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      const row = cur.value as Record<string, unknown>;
      if (!idx) {
        if (row[keyPath] === k) results.push(row);
      } else {
        results.push(row);
      }
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  })));
  return results;
}

function tryIndex(store: IDBObjectStore, keyPath: string): IDBIndex | null {
  for (const n of Array.from(store.indexNames)) {
    const i = store.index(n);
    if (typeof i.keyPath === 'string' && i.keyPath === keyPath) return i;
  }
  return null;
}

function uniqueKeys(vs: unknown[]): IDBValidKey[] {
  const seen = new Set<string>();
  const out: IDBValidKey[] = [];
  for (const v of vs) {
    if (v === null || v === undefined) continue;
    const k = String(v);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v as IDBValidKey);
  }
  return out;
}

// `_avg: { select: { rating: { relation, field, where, orderBy, take } } }`:
// fetch the children, filter, keep the first `take` per parent by orderBy,
// then aggregate. Over no rows the value is null, as on SQL.
export async function applyRelationAggs(
  db: IDBDatabase,
  schema: SchemaShape,
  parentModelKey: string,
  parents: Record<string, unknown>[],
  aggs: RelationAggregate[] | undefined,
): Promise<void> {
  if (!aggs?.length || parents.length === 0) return;
  const parentModel = schema[parentModelKey] as unknown as ModelDef<any>;
  const rels = (parentModel.relations?.() ?? {}) as Record<string, RelationDef>;
  for (const a of aggs) {
    const rel = rels[a.relation];
    if (!rel) throw new Error(`[forge] ${a.bucket}: '${parentModel.collection}' has no relation '${a.relation}'.`);
    const targetModel = schema[rel.target] as unknown as ModelDef<any> | undefined;
    if (!targetModel) throw unknownTargetError(parentModel, a.relation, rel.target);
    const fetched = await getByIndex(db, targetModel.collection, rel.on, uniqueKeys(parents.map((p) => p[rel.refs])));
    const sd = softDeleteField(targetModel);
    const keep = compilePredicate(await resolveRelationFilters(db, schema, targetModel, a.where));
    const byFk = new Map<string, Record<string, unknown>[]>();
    for (const r of fetched) {
      if ((sd && r[sd] != null) || !keep(r)) continue;
      const k = String(r[rel.on]);
      (byFk.get(k) ?? byFk.set(k, []).get(k)!).push(r);
    }
    for (const p of parents) {
      let rows = byFk.get(String(p[rel.refs])) ?? [];
      if (a.orderBy?.length) {
        rows = [...rows].sort((x, y) => {
          for (const o of a.orderBy!) {
            const c = cmp(x[o.field], y[o.field]);
            if (c !== 0) return o.direction === 'desc' ? -c : c;
          }
          return 0;
        });
      }
      if (a.take != null) rows = rows.slice(0, a.take);
      const vals = rows.map((r) => r[a.field]).filter((v) => v != null);
      let out: unknown = null;
      if (vals.length && (a.bucket === '_min' || a.bucket === '_max')) {
        out = vals.reduce((m, v) => (cmp(v, m) * (a.bucket === '_min' ? -1 : 1) > 0 ? v : m));
      } else if (vals.length) {
        const nums = vals.map(Number);
        const sum = nums.reduce((s, n) => s + n, 0);
        out = a.bucket === '_sum' ? sum : sum / nums.length;
      }
      ((p[a.bucket] ??= {}) as Record<string, unknown>)[a.name] = out;
    }
  }
}

function cmp(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  const isDate = (v: unknown): v is Date => Object.prototype.toString.call(v) === '[object Date]';
  if (isDate(a) && isDate(b)) return a.getTime() - b.getTime();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}
