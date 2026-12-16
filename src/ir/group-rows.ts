// One reshape for every SQL groupBy (and MongoDB's): flat result columns back
// into `{ <keys>, _count: { … }, _sum: { … }, … }`.
//
// Aggregates come back as `__agg_<bucket>_<name>`. Counts, sums and averages
// are numbers on every database: Postgres and MySQL return NUMERIC / DECIMAL
// as strings and DuckDB returns COUNT as a bigint, which reached the caller
// as-is before.

import type { GroupByNode } from './types';
import type { ModelDef } from '../schema/types';
import { groupAggs } from './group-aggs';
import { groupKeys } from './group-keys';

export interface GroupRowOptions {
  /** To tell a numeric MIN / MAX (made a number) from a text one (kept). */
  model?: ModelDef<any>;
  /** Where the keys are, when not on the row itself (MongoDB's `_id`). */
  keysOf?: (row: any) => Record<string, unknown>;
  /** The database returns a path key as JSON text (DuckDB). */
  jsonText?: boolean;
}

export function groupRowShaper(node: GroupByNode, opts: GroupRowOptions = {}): (row: any) => any {
  const keys = groupKeys(node);
  const kindOf = (f: string) => (opts.model?.fields[f] as { kind?: string } | undefined)?.kind;
  const aggs = groupAggs(node).map((e) => ({ ...e, col: `__agg_${e.bucket.slice(1)}_${e.alias}`, kind: kindOf(e.field) }));
  return (row) => {
    const src = opts.keysOf ? opts.keysOf(row) ?? {} : row;
    const out: any = {};
    for (const k of keys) {
      let v = src[k.as];
      if (v != null && k.unit) v = toDate(v);
      else if (v != null && k.bin != null) v = Number(v);
      else if (typeof v === 'string' && k.path && opts.jsonText) { try { v = JSON.parse(v); } catch { /* text */ } }
      out[k.as] = v === undefined ? null : v;
    }
    for (const e of aggs) {
      (out[e.bucket] ??= {})[e.alias] = aggValue(e.bucket, e.kind, row[e.col]);
    }
    return out;
  };
}

const NUMERIC_KINDS = new Set(['int', 'float', 'decimal']);

/**
 * An aggregate value as the caller should see it: counts, sums and averages
 * (and MIN / MAX of a number column) as numbers, MIN / MAX of a date as a Date.
 */
export function aggValue(bucket: string, kind: string | undefined, v: unknown): unknown {
  if (v === undefined || v === null) return null;
  const minMax = bucket === '_min' || bucket === '_max';
  if (minMax && kind === 'dateTime') return toDate(v);
  if (minMax && !NUMERIC_KINDS.has(kind ?? '')) return v;
  // A decimal column's sum / avg / min / max is its exact text, as its values
  // are read back (Prisma returns a Decimal). A Number would round
  // 12345678901234567.89. Counts stay numbers.
  if (kind === 'decimal' && bucket !== '_count') return decimalText(v);
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(v)) return Number(v);
  // MongoDB's Decimal128 and DuckDB's decimal value (a decimal column).
  if (typeof v === 'object' && ((v as any)._bsontype === 'Decimal128' || 'scale' in (v as object))) return Number(String(v));
  return v;
}

function decimalText(v: unknown): unknown {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  // MongoDB's Decimal128 and DuckDB's decimal value.
  if (typeof v === 'object' && v && ((v as any)._bsontype === 'Decimal128' || 'scale' in (v as object))) return String(v);
  return v;
}

function toDate(v: unknown): unknown {
  if (v instanceof Date) return v;
  if (typeof v === 'string') {
    // SQLite's ISO text, or a zone-less 'YYYY-MM-DD HH:MM:SS' that is UTC.
    const s = /[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v.replace(' ', 'T')}Z`;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? v : d;
  }
  if (typeof v === 'number') return new Date(v);
  // DuckDB's timestamp value: microseconds since the epoch.
  if (v && typeof v === 'object' && typeof (v as { micros?: unknown }).micros === 'bigint') {
    return new Date(Number((v as { micros: bigint }).micros / 1000n));
  }
  if (v && typeof (v as { toString(): string }).toString === 'function') {
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? v : d;
  }
  return v;
}
