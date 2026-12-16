// Argument and result types for groupBy and aggregate. The result follows the
// request: every `by` key with its column's type (a Date for a unit key, a
// number for a bin), and each bucket with exactly the names asked for.

import type { Field, WhereInput } from '../schema/core';
import type { GroupUnit } from '../ir/group-keys';

type Cols<F> = keyof F & string;
type Val<X> = X extends Field<infer T, any> ? T : never;

/** A named aggregate: `{ field?, where?, distinct? }`. */
export interface AggSpecArg<F extends Record<string, Field<any, any>>> {
  field?: Cols<F>;
  where?: WhereInput<F>;
  /** `_count` only: count distinct values of `field`. */
  distinct?: boolean;
}

/** A computed group key. */
export interface GroupKeyArg {
  as: string;
  /** A column, or `column.path` inside a json / embed column. */
  field: string;
  unit?: GroupUnit;
  /** IANA zone or a fixed offset like '+01:00'. Default 'UTC'. */
  timeZone?: string;
  bin?: number;
}

export type AggBucketArg<F extends Record<string, Field<any, any>>> =
  & { [K in Cols<F>]?: boolean | AggSpecArg<F> }
  & { [name: string]: boolean | AggSpecArg<F> | undefined };

type AggOrder = { [name: string]: 'asc' | 'desc' };
export type GroupOrderBy<F extends Record<string, Field<any, any>>> =
  | { [K in Cols<F>]?: 'asc' | 'desc' }
  | { [key: string]: 'asc' | 'desc' }
  | { _count?: AggOrder; _sum?: AggOrder; _avg?: AggOrder; _min?: AggOrder; _max?: AggOrder };

type HavingOps = { equals?: number | null; not?: number | null; gt?: number; gte?: number; lt?: number; lte?: number; in?: number[]; notIn?: number[] };

export interface AggregateArgs<F extends Record<string, Field<any, any>>> {
  where?: WhereInput<F>;
  _count?: AggBucketArg<F> & { _all?: boolean };
  _avg?: AggBucketArg<F>;
  _sum?: AggBucketArg<F>;
  _min?: AggBucketArg<F>;
  _max?: AggBucketArg<F>;
}

export interface GroupByArgs<F extends Record<string, Field<any, any>>> extends AggregateArgs<F> {
  by: ReadonlyArray<Cols<F> | GroupKeyArg>;
  having?: Record<string, any> & { [B in '_count' | '_sum' | '_avg' | '_min' | '_max']?: { [name: string]: HavingOps } };
  orderBy?: GroupOrderBy<F> | ReadonlyArray<GroupOrderBy<F>>;
  take?: number; limit?: number;
  skip?: number; offset?: number;
}

// A bucket entry set to true names a column (or `_all`); any other name
// must be a named aggregate object. The index signature above lets any
// name through, so `_count: { not_a_field: true }` type-checked.
type CheckBucket<F, Bk> = { [K in keyof Bk]: K extends Cols<F> | '_all' ? Bk[K] : Bk[K] extends boolean ? never : Bk[K] };
export type CheckAggs<F, A> = {
  [B in '_count' | '_sum' | '_avg' | '_min' | '_max' as B extends keyof A ? B : never]: B extends keyof A ? CheckBucket<F, A[B]> : never
};

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
type Simplify<T> = { -readonly [K in keyof T]: T[K] } & {};

type KeyOut<F, B> =
  B extends Cols<F> ? { [P in B]: Val<F[P]> } :
  B extends { as: infer A extends string } ? { [P in A]: B extends { unit: GroupUnit } ? Date | null : B extends { bin: number } ? number | null : unknown } :
  never;

type FieldOf<F, K, S> = S extends { field: infer X } ? X : K;
type MinMaxOut<F, K, S> = FieldOf<F, K, S> extends Cols<F> ? Val<F[FieldOf<F, K, S>]> | null : unknown;

// A decimal column's sum / average is its exact text (Prisma: Decimal).
type SumOut<F, K, S> = FieldOf<F, K, S> extends Cols<F>
  ? (F[FieldOf<F, K, S>] extends Field<any, 'decimal'> ? string : number) | null
  : number | null;

type BucketOut<F, A, B extends string> =
  A extends { [P in B]: infer Req }
    ? Req extends object
      ? { [P in B]: Simplify<{
          -readonly [K in keyof Req as Req[K] extends false | undefined ? never : K]:
            B extends '_count' ? number :
            B extends '_sum' | '_avg' ? SumOut<F, K, Req[K]> :
            MinMaxOut<F, K, Req[K]>
        }> }
      : {}
    : {};

/** The aggregates of one group, as requested. */
export type AggregateResult<F, A> = Simplify<
  & BucketOut<F, A, '_count'> & BucketOut<F, A, '_sum'> & BucketOut<F, A, '_avg'>
  & BucketOut<F, A, '_min'> & BucketOut<F, A, '_max'>
>;

/** One groupBy row: the keys, then the aggregates. */
export type GroupByResult<F, A> = A extends { by: infer By extends ReadonlyArray<unknown> }
  ? Simplify<UnionToIntersection<KeyOut<F, By[number]>> & AggregateResult<F, A>>
  : AggregateResult<F, A>;
