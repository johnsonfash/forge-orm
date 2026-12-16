// JS-side predicate compiler.
//
// The planner picks one leaf to become the IDB range; everything else — the
// residual tree — is compiled here into a `(row) => boolean` function that
// runs per-row as we walk the cursor. This is where AND/OR/NOT logic lives,
// where non-indexable ops (`contains`, `endsWith`, `has*`, `jsonPath`, etc.)
// are evaluated, and where we honour case-insensitive string comparison.
//
// Every operator here has a matching semantic in the Prisma-shape query
// vocabulary. The one gap: `search` and `near` / `withinPolygon` are wired
// into separate fallback paths (fts.ts / geo.ts / vector.ts) — the executor
// applies them AFTER cursor scanning, not through this function. Relation
// filters are resolved to key lists before they get here (relation-filter.ts).

import { whereFalse } from '../../ir/sql-not';
import type { WhereLeaf, WhereTree } from '../../ir/types';

export type RowPredicate = (row: Record<string, unknown>) => boolean;

export const ALWAYS_TRUE: RowPredicate = () => true;

export function compilePredicate(tree: WhereTree | undefined): RowPredicate {
  if (!tree) return ALWAYS_TRUE;
  switch (tree.kind) {
    case 'leaf': return compileLeaf(tree);
    case 'and': {
      const parts = tree.children.map(compilePredicate);
      return (r) => parts.every((p) => p(r));
    }
    case 'or': {
      const parts = tree.children.map(compilePredicate);
      return (r) => parts.some((p) => p(r));
    }
    case 'not': {
      // SQL's NOT: a row whose compared field is null matches neither the
      // filter nor its NOT (ir/sql-not.ts).
      if (!tree.plain) return compilePredicate(whereFalse(tree.child));
      const p = compilePredicate(tree.child);
      return (r) => !p(r);
    }
    case 'relation':
      // The executor turns relation filters into key lists first
      // (relation-filter.ts). Matching every row here is what it used to do.
      throw new Error('[forge:indexeddb] relation filter reached the row predicate unresolved.');
  }
}

function compileLeaf(leaf: WhereLeaf): RowPredicate {
  const { field, op, value, caseInsensitive } = leaf;
  const get = getter(field);

  switch (op) {
    case 'eq':  return (r) => eqValue(get(r), value, caseInsensitive);
    // not / notIn skip null fields, as SQL does (NULL <> 'x' is not true).
    case 'ne':  return value == null ? (r) => get(r) != null : (r) => get(r) != null && !eqValue(get(r), value, caseInsensitive);
    case 'lt':  return (r) => cmp(get(r), value) <  0;
    case 'lte': return (r) => cmp(get(r), value) <= 0;
    case 'gt':  return (r) => cmp(get(r), value) >  0;
    case 'gte': return (r) => cmp(get(r), value) >= 0;

    case 'in':  return (r) => Array.isArray(value) && value.some((v) => eqValue(get(r), v, caseInsensitive));
    case 'nin': return (r) => Array.isArray(value) && get(r) != null && !value.some((v) => eqValue(get(r), v, caseInsensitive));

    case 'contains':   return (r) => stringOp(get(r), value, caseInsensitive, (a, b) => a.includes(b));
    case 'startsWith': return (r) => stringOp(get(r), value, caseInsensitive, (a, b) => a.startsWith(b));
    case 'endsWith':   return (r) => stringOp(get(r), value, caseInsensitive, (a, b) => a.endsWith(b));

    case 'has':      return (r) => Array.isArray(get(r)) && (get(r) as unknown[]).some((x) => eqValue(x, value, caseInsensitive));
    case 'hasSome':  return (r) => Array.isArray(get(r)) && Array.isArray(value) && value.some((v) => (get(r) as unknown[]).some((x) => eqValue(x, v, caseInsensitive)));
    case 'hasEvery': return (r) => Array.isArray(get(r)) && Array.isArray(value) && value.every((v) => (get(r) as unknown[]).some((x) => eqValue(x, v, caseInsensitive)));
    case 'isEmpty':  return (r) => {
      const v = get(r);
      const wantEmpty = !!value;
      const isEmpty = v == null || (Array.isArray(v) && v.length === 0);
      return wantEmpty ? isEmpty : !isEmpty;
    };

    case 'jsonPath': {
      if (!leaf.jsonPath) return () => false;
      const { path, subOp } = leaf.jsonPath;
      const nestedGet = (r: Record<string, unknown>) => walkPath(get(r), path);
      return (r) => {
        const at = nestedGet(r);
        switch (subOp) {
          case 'eq':  return eqValue(at, value, caseInsensitive);
          case 'ne':  return value == null ? at != null : at != null && !eqValue(at, value, caseInsensitive);
          case 'lt':  return cmp(at, value) <  0;
          case 'lte': return cmp(at, value) <= 0;
          case 'gt':  return cmp(at, value) >  0;
          case 'gte': return cmp(at, value) >= 0;
          case 'contains': return stringOp(at, value, caseInsensitive, (a, b) => a.includes(b));
          case 'in':  return Array.isArray(value) && value.some((v) => eqValue(at, v, caseInsensitive));
          case 'has': return Array.isArray(at) && (at as unknown[]).some((x) => eqValue(x, value));
          default: return false;
        }
      };
    }

    // Handled by fallback paths, not this compiler:
    case 'search':
    case 'near':
    case 'withinPolygon':
      return ALWAYS_TRUE;
  }
}

function getter(field: string): (r: Record<string, unknown>) => unknown {
  if (!field.includes('.')) return (r) => r[field];
  const parts = field.split('.');
  return (r) => walkPath(r, parts);
}

function walkPath(root: unknown, parts: string[]): unknown {
  let cur: any = root;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

// Realm-safe: a Date read back through structured clone may come from
// another realm, where `instanceof Date` is false.
function isDateV(v: unknown): v is Date {
  return Object.prototype.toString.call(v) === '[object Date]';
}

function eqValue(a: unknown, b: unknown, ci?: boolean): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == b;
  if (isDateV(a) && isDateV(b)) return a.getTime() === b.getTime();
  if (isDateV(a) && typeof b === 'string') return a.getTime() === Date.parse(b);
  if (typeof a === 'string' && typeof b === 'string' && ci) return a.toLowerCase() === b.toLowerCase();
  // A whole json / list value: equal when the structure is (it compared
  // object identity, so it never matched).
  if (typeof a === 'object' && typeof b === 'object') {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => eqValue(x, (b as unknown[])[i]));
    const ka = Object.keys(a as object), kb = Object.keys(b as object);
    return ka.length === kb.length && ka.every((k) => eqValue((a as any)[k], (b as any)[k]));
  }
  return false;
}

function cmp(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (isDateV(a) && isDateV(b)) return a.getTime() - b.getTime();
  if (isDateV(a) && typeof b === 'string') return a.getTime() - Date.parse(b);
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return 0;
}

function stringOp(av: unknown, bv: unknown, ci: boolean | undefined, fn: (a: string, b: string) => boolean): boolean {
  if (typeof av !== 'string' || typeof bv !== 'string') return false;
  return ci ? fn(av.toLowerCase(), bv.toLowerCase()) : fn(av, bv);
}
