// The item-level half of two list updates, in one place so every database
// means the same thing by them:
//
//   push: { each: [...], slice: -30 }                 append, keep the last 30
//   updateWhere: { where: { id: { in: ids } }, data: { read: true } }
//                                                     patch the matching items
//
// Mongo compiles both to one native update ($push/$each/$slice, and
// arrayFilters with `$[e]`). Every other database gets them through the
// wrapper's read-modify-write (CollectionWrapper._listEdit), which locks the
// rows first where the database has row locks; that path calls
// `applyListEdits` below. `itemFilter` is the Mongo arrayFilters form of the
// same `where`, built from the same operator table, so the two cannot drift.
//
// Item filters are deliberately small: a field compares to a value, or with
// equals / not / in / notIn / lt / lte / gt / gte / contains / startsWith /
// endsWith, combined with AND / OR / NOT. Data is a plain value per field or
// `{ increment: n }`.

export type ItemWhere = Record<string, any>;
export type ItemData = Record<string, any>;

const OPS = new Set(['equals', 'not', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith']);

function isOpObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
    && Object.keys(v).length > 0 && Object.keys(v).every((k) => OPS.has(k));
}

const norm = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v != null && typeof v === 'object' && typeof (v as any).toHexString === 'function' ? (v as any).toHexString() : v);
const same = (a: unknown, b: unknown) => norm(a) === norm(b);

function test(value: unknown, cond: unknown): boolean {
  if (!isOpObject(cond)) return same(value, cond);
  return Object.entries(cond).every(([op, arg]) => {
    const a = norm(arg) as any;
    const v = norm(value) as any;
    switch (op) {
      case 'equals': return same(value, arg);
      case 'not': return isOpObject(arg) ? !test(value, arg) : !same(value, arg);
      case 'in': return (arg as unknown[]).some((x) => same(value, x));
      case 'notIn': return !(arg as unknown[]).some((x) => same(value, x));
      case 'lt': return v != null && v < a;
      case 'lte': return v != null && v <= a;
      case 'gt': return v != null && v > a;
      case 'gte': return v != null && v >= a;
      case 'contains': return typeof v === 'string' && v.includes(String(arg));
      case 'startsWith': return typeof v === 'string' && v.startsWith(String(arg));
      case 'endsWith': return typeof v === 'string' && v.endsWith(String(arg));
      default: return false;
    }
  });
}

/** Whether one list item matches an item filter. */
export function matchItem(item: unknown, where: ItemWhere | undefined): boolean {
  if (!where) return true;
  if (!item || typeof item !== 'object') return false;
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'AND') return (Array.isArray(cond) ? cond : [cond]).every((w) => matchItem(item, w));
    if (k === 'OR') return (cond as ItemWhere[]).some((w) => matchItem(item, w));
    if (k === 'NOT') return !(Array.isArray(cond) ? cond : [cond]).some((w) => matchItem(item, w));
    return test((item as any)[k], cond);
  });
}

function patchItem(item: Record<string, any>, data: ItemData): Record<string, any> {
  const out = { ...item };
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && 'increment' in v && Object.keys(v).length === 1) {
      out[k] = (Number(out[k]) || 0) + Number(v.increment);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * The new value of each list column in `keys`, from the stored row and the
 * update's list ops: push (with its slice), addToSet, pull and updateWhere,
 * in that order. Used where the database cannot do the op in SQL; the rest
 * of the update goes through the ordinary path.
 */
export function applyListEdits(
  row: Record<string, any>,
  ops: {
    push?: Record<string, any>;
    pushSlice?: Record<string, number>;
    addToSet?: Record<string, any>;
    pull?: Record<string, any>;
    updateWhere?: Record<string, { where: ItemWhere; data: ItemData }>;
  },
  keys: Iterable<string>,
): Record<string, unknown[]> {
  const items = (v: unknown) => (Array.isArray(v) ? v : [v]);
  const out: Record<string, unknown[]> = {};
  for (const k of keys) {
    let list = [...listOf(row[k])];
    if (ops.push && k in ops.push) list.push(...items(ops.push[k]));
    const n = ops.pushSlice?.[k];
    if (n !== undefined) list = n >= 0 ? list.slice(0, n) : list.slice(Math.max(list.length + n, 0));
    if (ops.addToSet && k in ops.addToSet) {
      for (const x of items(ops.addToSet[k])) if (!list.some((y) => sameItem(x, y))) list.push(x);
    }
    if (ops.pull && k in ops.pull) list = list.filter((y) => !sameItem(ops.pull![k], y));
    const uw = ops.updateWhere?.[k];
    if (uw) list = list.map((it) => (matchItem(it, uw.where) ? patchItem(it as any, uw.data) : it));
    out[k] = list;
  }
  return out;
}

// Value equality for list items: scalars by value, objects by their JSON
// (what Mongo's $addToSet / $pull compare for whole embedded documents).
export function sameItem(a: unknown, b: unknown): boolean {
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return same(a, b);
}

function listOf(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } }
  return [];
}

// ─── Mongo: the same filter as arrayFilters ────────────────────────────────

function mongoCond(cond: unknown, coerce: (v: unknown) => unknown): unknown {
  if (!isOpObject(cond)) return coerce(cond);
  const out: Record<string, unknown> = {};
  const esc = (s: unknown) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [op, arg] of Object.entries(cond)) {
    switch (op) {
      case 'equals': out.$eq = coerce(arg); break;
      case 'not': if (isOpObject(arg)) out.$not = mongoCond(arg, coerce); else out.$ne = coerce(arg); break;
      case 'in': out.$in = (arg as unknown[]).map(coerce); break;
      case 'notIn': out.$nin = (arg as unknown[]).map(coerce); break;
      case 'lt': case 'lte': case 'gt': case 'gte': out[`$${op}`] = coerce(arg); break;
      case 'contains': out.$regex = esc(arg); break;
      case 'startsWith': out.$regex = `^${esc(arg)}`; break;
      case 'endsWith': out.$regex = `${esc(arg)}$`; break;
    }
  }
  return out;
}

/**
 * The arrayFilters document for identifier `id`, or null when the filter is
 * empty (every item: `$[]`). `coerce(field, value)` turns app values into
 * stored ones (an id string into an ObjectId on an embed's objectId field).
 */
export function itemFilter(
  id: string,
  where: ItemWhere | undefined,
  coerce: (field: string, v: unknown) => unknown,
): Record<string, unknown> | null {
  if (!where || Object.keys(where).length === 0) return null;
  const build = (w: ItemWhere): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    const and: Record<string, unknown>[] = [];
    for (const [k, cond] of Object.entries(w)) {
      if (k === 'AND') and.push(...(Array.isArray(cond) ? cond : [cond]).map(build));
      else if (k === 'OR') and.push({ $or: (cond as ItemWhere[]).map(build) });
      else if (k === 'NOT') and.push({ $nor: (Array.isArray(cond) ? cond : [cond]).map(build) });
      else out[`${id}.${k}`] = mongoCond(cond, (v) => coerce(k, v));
    }
    return and.length ? { $and: [out, ...and].filter((d) => Object.keys(d).length) } : out;
  };
  return build(where);
}
