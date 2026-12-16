import type { OrderByEntry } from '../types';

// Build orderBy IR from a Prisma-shape orderBy arg.
//
// Accepted shapes:
//   • { field: 'asc' | 'desc' }                          — single
//   • [{ a: 'asc' }, { b: 'desc' }]                      — multi-sort
//   • { field: { sort: 'asc', nulls: 'first' | 'last' } } — SQL-style (Mongo ignores nulls)
//   • { _sum: { total: 'desc' } }                         — aggregate order (groupBy only)
//
// Relation-scoped order (`{ profile: { name: 'asc' } }`) is not supported and
// throws. It used to be dropped silently, so the rows came back unsorted.

const AGG_BUCKETS = new Set(['_count', '_avg', '_sum', '_min', '_max'] as const);

function direction(key: string, v: unknown): 'asc' | 'desc' {
  const d = typeof v === 'string' ? v.toLowerCase() : v;
  if (d === 'asc' || d === 'desc') return d;
  throw new Error(`[forge] orderBy.${key}: '${String(v)}' is not a direction. Use 'asc' or 'desc'.`);
}

/**
 * `context: 'select'` (findMany and friends) refuses aggregate entries, which
 * only mean something on a groupBy; they used to be dropped from the SQL.
 */
export function buildOrderBy(orderBy: any, context?: 'select' | 'groupBy'): OrderByEntry[] | undefined {
  if (orderBy == null) return undefined;
  const arr = Array.isArray(orderBy) ? orderBy : [orderBy];
  const out: OrderByEntry[] = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object') continue;
    for (const key of Object.keys(entry)) {
      const v = (entry as any)[key];
      if (v == null) continue;
      if (typeof v === 'string') {
        out.push({ field: key, direction: direction(key, v) });
        continue;
      }
      // Aggregate order on a groupBy: `{ _sum: { total: 'desc' } }`. One
      // entry per field inside the bucket.
      if (AGG_BUCKETS.has(key as never) && typeof v === 'object' && !Array.isArray(v)) {
        if (context === 'select') {
          throw new Error(
            `[forge] orderBy.${key} sorts by an aggregate, which only exists on groupBy. ` +
            `Sorting rows by a related-row count is not supported; it was ignored before.`,
          );
        }
        for (const [field, dir] of Object.entries(v as Record<string, unknown>)) {
          if (dir == null) continue;
          out.push({
            field,
            direction: direction(`${key}.${field}`, dir),
            agg: { bucket: key as never, field },
          });
        }
        continue;
      }
      // Object form: { sort, nulls } — or geo nearTo — or relation order.
      if (typeof v === 'object') {
        // Geo near-to ordering: `{ location: { nearTo: { lng, lat } } }`.
        // Vector near-to ordering: `{ embedding: { nearTo: [0.1, 0.2, ...] } }`.
        // Both produce a synthetic `_distanceMeters` (geo) or `_distance` (vector) field.
        if (v.nearTo) {
          if (Array.isArray(v.nearTo)) {
            // Vector form — store as { vector } so the OrderByEntry stays a
            // single shape; the SELECT compiler resolves by field kind.
            out.push({
              field: key,
              direction: v.direction === 'desc' ? 'desc' : 'asc',
              nearTo: { vector: v.nearTo } as any,
            });
            continue;
          }
          if (typeof v.nearTo === 'object'
              && typeof v.nearTo.lng === 'number' && typeof v.nearTo.lat === 'number') {
            out.push({
              field: key,
              direction: v.direction === 'desc' ? 'desc' : 'asc',
              nearTo: { lng: v.nearTo.lng, lat: v.nearTo.lat },
            });
            continue;
          }
        }
        if (typeof v.sort === 'string') {
          const entry: OrderByEntry = {
            field: key,
            direction: direction(key, v.sort),
          };
          if (v.nulls === 'first' || v.nulls === 'last') entry.nulls = v.nulls;
          out.push(entry);
          continue;
        }
        throw new Error(
          `[forge] orderBy.${key}: ${JSON.stringify(v)} is not a sort. Use 'asc' / 'desc', ` +
          `{ sort, nulls }, or { nearTo }. Sorting by a related row's column is not supported ` +
          `(it was silently ignored before); sort by a column on this model.`,
        );
      }
    }
  }
  return out.length ? out : undefined;
}
