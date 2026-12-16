// The aggregates a groupBy computes, as one flat list.
//
// A bucket entry is either `true` (the aggregate of the column with that
// name; `_count._all` is the row count) or a spec that the IR builder has
// already normalised:
//
//   _count: { done:   { where: { status: 'done' } } }   COUNT(*) FILTER (WHERE …)
//   _count: { riders: { field: 'passengerId', distinct: true } }
//   _sum:   { paid:   { field: 'amount', where: { … } } }
//
// The key is the output name (`row._count.done`). Every compiler reads this
// list, so SELECT, having and orderBy agree on what an alias means.

import type { GroupByNode, WhereTree } from './types';
import type { ModelDef } from '../schema/types';

export type AggBucket = '_count' | '_avg' | '_sum' | '_min' | '_max';
export const AGG_BUCKETS: readonly AggBucket[] = ['_count', '_avg', '_sum', '_min', '_max'];

export interface AggSpec {
  field?: string;
  where?: WhereTree;
  distinct?: boolean;
}

export interface AggEntry {
  bucket: AggBucket;
  alias: string;
  /** Column name, or `_all` for the row count. */
  field: string;
  where?: WhereTree;
  distinct?: boolean;
}

export function aggEntry(bucket: AggBucket, alias: string, v: true | AggSpec): AggEntry {
  if (v === true) return { bucket, alias, field: alias };
  return {
    bucket,
    alias,
    field: v.field ?? (bucket === '_count' ? '_all' : alias),
    ...(v.where ? { where: v.where } : {}),
    ...(v.distinct ? { distinct: true } : {}),
  };
}

/** Every requested aggregate, in bucket order. */
export function groupAggs(node: Pick<GroupByNode, AggBucket>): AggEntry[] {
  const out: AggEntry[] = [];
  for (const bucket of AGG_BUCKETS) {
    const req = node[bucket] as Record<string, boolean | AggSpec | undefined> | undefined;
    if (!req) continue;
    for (const [alias, v] of Object.entries(req)) {
      if (!v) continue;
      out.push(aggEntry(bucket, alias, v as true | AggSpec));
    }
  }
  return out;
}

/**
 * The entry a having / orderBy reference names: the requested aggregate with
 * that alias, or else the plain aggregate of the column (which may not be in
 * the SELECT; compilers add it where they need a value).
 */
export function aggRef(node: Pick<GroupByNode, AggBucket>, bucket: AggBucket, name: string): AggEntry {
  const req = node[bucket] as Record<string, boolean | AggSpec | undefined> | undefined;
  const v = req?.[name];
  return aggEntry(bucket, name, v ? (v as true | AggSpec) : true);
}

/** Validate a column reference for one aggregate. */
export function checkAggField(model: ModelDef<any>, e: AggEntry): void {
  if (e.field === '_all') {
    if (e.bucket !== '_count') throw new Error(`[forge] groupBy on '${model.collection}': ${e.bucket}.${e.alias} needs a column (field).`);
    if (e.distinct) throw new Error(`[forge] groupBy on '${model.collection}': _count.${e.alias} with distinct needs a column (field).`);
    return;
  }
  if (model.fields[e.field] == null) {
    throw new Error(`[forge] groupBy on '${model.collection}': ${e.bucket}.${e.alias} refers to '${e.field}', which is not a column.`);
  }
}
