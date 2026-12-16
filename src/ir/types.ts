// Query IR — adapter-agnostic intermediate representation.
//
// Every wrapper method converts user args into one of these nodes; adapters
// then execute, compile, or emit DDL from them. The IR is pure data — no driver
// types leak in, so SQL and Mongo compilers consume the exact same tree.

export type IRNode =
  | SelectNode
  | InsertNode
  | UpdateNode
  | DeleteNode
  | CountNode
  | AggregateNode
  | GroupByNode;

export type RowLockStrength = 'update' | 'noKeyUpdate' | 'share' | 'keyShare';

/** Normalised `lock:` option. `wait` absent = block until the lock is free. */
export interface RowLockSpec {
  strength: RowLockStrength;
  wait?: 'nowait' | 'skipLocked';
}

/** Column a `partitionBy` select adds for the per-parent row number; the loader strips it. */
export const PARTITION_ROW_ALIAS = '__forge_rn';
/** Column an upsert with `reportCreated` returns on Postgres (xmax = 0) and SQL Server (MERGE $action): true / 1 when the row was inserted. */
export const CREATED_FLAG = '__forge_created';

/** SQL alias prefix of a `_count` relation subquery column; the executor folds it into `_count`. */
export const COUNT_ALIAS_PREFIX = '__forge_count_';
/** A relation loaded inside the parent's own SELECT (Postgres) arrives as JSON in this column. */
export const JSON_REL_ALIAS_PREFIX = '__forge_rel_';
export const JSON_ORD_ALIAS = '__forge_ord';

export interface SelectNode {
  kind: 'select';
  model: string;                  // schema key (e.g. 'user'), not collection name
  where?: WhereTree;
  projection?: ProjectionPlan;    // null/undefined = all scalars
  hydration?: RelationPlan[];     // nested include / relation-select
  orderBy?: OrderByEntry[];
  limit?: number;
  offset?: number;
  cursor?: CursorSpec;
  distinct?: string[];
  /**
   * When set, `limit` / `offset` apply per distinct value of this field rather
   * than to the whole result: one query pages every parent of a nested include
   * at once. SQL compiles it to ROW_NUMBER() OVER (PARTITION BY …), Mongo to
   * $setWindowFields. Only the include loader sets it.
   */
  partitionBy?: string;
  // Row lock taken by the SELECT (postgres): FOR UPDATE / FOR SHARE etc.
  lock?: RowLockSpec;
  // Cardinality intent: 'one' for findFirst/findUnique, 'many' for findMany.
  // Drivers may optimise differently (e.g. Mongo `findOne` vs `find().limit(1)`).
  cardinality: 'one' | 'many';
}

export interface InsertNode {
  kind: 'insert';
  model: string;
  // Documents are pre-coerced by the wrapper (id→ObjectId, dates, defaults).
  // Adapters insert verbatim.
  rows: Record<string, any>[];
  skipDuplicates?: boolean;
  returning?: ProjectionPlan;
  hydration?: RelationPlan[];
  /** The caller needs only the count (createMany): an executor may skip
   *  RETURNING or the read-back that would hand the rows over. */
  countOnly?: boolean;
  /** Set by an executor whose driver reports the inserted-row count without
   *  RETURNING (DuckDB's built-in driver). */
  driverReportsCount?: boolean;
}

export interface UpdateNode {
  kind: 'update';
  model: string;
  where: WhereTree;
  set?: Record<string, any>;
  increment?: Record<string, number | bigint>;
  multiply?: Record<string, number | bigint>;
  divide?: Record<string, number | bigint>;
  max?: Record<string, number | bigint | Date>;
  min?: Record<string, number | bigint | Date>;
  push?: Record<string, any>;
  addToSet?: Record<string, any>;
  pull?: Record<string, any>;
  /** `push: { each, slice }`: keep the first (n > 0) or last (n < 0) n after the push. */
  pushSlice?: Record<string, number>;
  /** Patch the list items that match `where` with `data` (positional update). */
  updateWhere?: Record<string, { where: Record<string, any>; data: Record<string, any> }>;
  unset?: string[];
  many: boolean;                  // updateMany when true, updateOne when false
  /** Single update only: which matching row to write when several match (`updateFirst({ orderBy })`). */
  orderBy?: OrderByEntry[];
  // Present when this is an upsert. Adapters do the right thing per dialect
  // (Mongo: $setOnInsert + upsert:true; PG: ON CONFLICT DO UPDATE; etc.).
  upsertCreate?: Record<string, any>;
  /** Upsert only: report whether the row was inserted (`upsert({ withCreated })`). */
  reportCreated?: boolean;
  returning?: ProjectionPlan;
  hydration?: RelationPlan[];
  /**
   * Schema-level intent for the update. Set by the wrapper / compile API
   * when the caller invoked softDelete / restore so replay / audit tools
   * can distinguish a soft-delete from a regular update by inspecting the
   * IR alone, without parsing the `set` payload to look for the soft-delete
   * column. Optional; absent for plain update / upsert calls.
   */
  semantic?: 'softDelete' | 'softDeleteMany' | 'restore' | 'restoreMany';
  /** updateMany on a driver that reports changed rows: no RETURNING. */
  countOnly?: boolean;
  /** A single update / upsert whose caller asked for no row (`select: false`). */
  noReturn?: boolean;
}

export interface DeleteNode {
  kind: 'delete';
  model: string;
  where: WhereTree;
  many: boolean;
  returning?: ProjectionPlan;
  /** deleteMany on a driver that reports changed rows: no RETURNING. */
  countOnly?: boolean;
  /** A single delete whose caller asked for no row (`select: false`). */
  noReturn?: boolean;
}

export interface CountNode {
  kind: 'count';
  model: string;
  where?: WhereTree;
  distinct?: string[];
}

export interface AggregateNode {
  kind: 'aggregate';
  model: string;
  pipeline?: any[];               // Mongo passthrough
}

export interface GroupByNode {
  kind: 'groupBy';
  model: string;
  // A column, or a computed key (see group-keys.ts).
  by: Array<string | import('./group-keys').GroupKeySpec>;
  where?: WhereTree;                       // pre-aggregation filter
  // `_count._all` is a synthetic key meaning COUNT(*) (no specific column).
  // A spec entry is a named, optionally filtered / distinct aggregate (group-aggs.ts).
  _count?: Record<string, boolean | import('./group-aggs').AggSpec | undefined>;
  _avg?: Record<string, boolean | import('./group-aggs').AggSpec | undefined>;
  _sum?: Record<string, boolean | import('./group-aggs').AggSpec | undefined>;
  _min?: Record<string, boolean | import('./group-aggs').AggSpec | undefined>;
  _max?: Record<string, boolean | import('./group-aggs').AggSpec | undefined>;
  // Post-aggregation filter — Prisma `having` takes the aggregation result
  // shape (e.g. `{ _count: { id: { gt: 5 } } }`). Passed through; compiler
  // interprets.
  having?: Record<string, any>;
  orderBy?: OrderByEntry[];                // applied after grouping
  limit?: number;
  offset?: number;
}

export type WhereTree =
  | WhereLeaf
  | WhereAnd
  | WhereOr
  | WhereNot
  | WhereRelation;

export interface WhereLeaf {
  kind: 'leaf';
  field: string;                  // schema-side field name (not column name)
  op: WhereOp;
  value: any;                     // already coerced by the IR builder
  // For string ops; ignored elsewhere.
  caseInsensitive?: boolean;
  // Field-to-field comparison: when set, the leaf compares `field <op> rhsField`
  // (both schema-side field names) instead of `field <op> value`, and `value`
  // is ignored. Produced by `col('rhsField')`. Only the comparison ops
  // (eq/ne/lt/lte/gt/gte) are valid here — enforced at IR-build time.
  rhsField?: string;
  // For `jsonPath`: the dotted/indexed path inside the JSON column, plus the
  // SCALAR sub-op (`eq`, `gte`, etc.) to apply at that path. The IR shape is
  // separated from the outer `op` because the dialect compilers need both
  // the path AND the comparison together to emit native JSON operators.
  jsonPath?: { path: string[]; subOp: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'contains' | 'in' | 'has' };
}

export interface WhereAnd { kind: 'and'; children: WhereTree[] }
export interface WhereOr  { kind: 'or';  children: WhereTree[] }
export interface WhereNot {
  kind: 'not';
  child: WhereTree;
  /**
   * A two-valued negation: true wherever `child` is not true, nulls included.
   * Without it, NOT follows SQL: true only where `child` is false, so a row
   * whose compared field is null matches neither the filter nor its NOT.
   * Only `notFalse` (ir/sql-not.ts) sets it, for databases with no NULL logic.
   */
  plain?: boolean;
}

// Relation filter. `nested` recurses with the target model's where tree.
export interface WhereRelation {
  kind: 'relation';
  relation: string;               // relation name on the parent model
  mode: 'is' | 'isNot' | 'some' | 'every' | 'none';
  nested: WhereTree | null;       // null === "any row exists" / "no row exists"
  /**
   * Set by `_withDeleted: true` inside the relation filter. Without it the
   * compiler scopes the subquery to rows the target model has not
   * soft-deleted, so `{ posts: { some: … } }` cannot match on a deleted post
   * — which would otherwise contradict `include`, where those rows are now
   * filtered out: the parent came back with an empty `posts` array from a
   * filter that said it had some.
   */
  withDeleted?: boolean;
}

export type WhereOp =
  | 'eq' | 'ne'
  | 'in' | 'nin'
  | 'lt' | 'lte' | 'gt' | 'gte'
  | 'contains' | 'startsWith' | 'endsWith'
  | 'has' | 'hasSome' | 'hasEvery' | 'isEmpty'
  | 'jsonPath'                    // reserved (Postgres jsonb)
  | 'search'                      // reserved (full-text)
  // Geo — distance-based filter on a geoPoint field. `value` carries
  // { lng, lat, withinMeters } (also called the "search circle"). Per
  // dialect:
  //   PG     → ST_DWithin(loc, ST_GeogFromText('SRID=4326;POINT(lng lat)'), N)
  //   MySQL  → ST_Distance_Sphere(loc, ST_GeomFromText('POINT(lat lng)', 4326)) < N
  //   SQLite → Distance(loc, MakePoint(lng, lat, 4326), 1) < N  (SpatiaLite)
  //   DuckDB → ST_Distance(loc, ST_Point(lng, lat)) < N         (spatial ext)
  //   MSSQL  → loc.STDistance(geography::STGeomFromText('POINT(lng lat)', 4326)) < N
  //   Mongo  → { $near: { $geometry: …Point…, $maxDistance: N } }
  | 'near'
  // Geo polygon containment.
  //
  // Accepted user-facing input shapes:
  //   • Single ring (legacy):     [{lng,lat}, {lng,lat}, …]
  //   • Polygon with holes:       { type: 'Polygon', rings: [outer, hole1, hole2, …] }
  //   • MultiPolygon:             { type: 'MultiPolygon', polygons: [[outer, …holes], …] }
  //   • GeometryCollection:       { type: 'GeometryCollection', geometries: [Polygon | MultiPolygon, …] }
  //
  // The IR builder normalises ALL of those to a single internal shape on the
  // leaf: `value = { multiPolygon: Array<Array<Array<{lng,lat}>>> }` — an
  // array of polygons, each polygon an array of rings, each ring an array
  // of {lng,lat} points (auto-closed). A single ring becomes a single
  // polygon with a single ring; a GeometryCollection is flattened to its
  // constituent polygons. This way every dialect compiler / fallback path
  // sees the same shape.
  //
  // Per dialect (one MULTIPOLYGON per call, even when the source was a single
  // ring — most SQL geo libs accept MULTIPOLYGON over a single-polygon input):
  //   PG     → ST_Within(loc, ST_GeogFromText('SRID=4326;MULTIPOLYGON(((…)))'))
  //   MySQL  → ST_Within(loc, ST_GeomFromText('MULTIPOLYGON(((lat lng,…)))', 4326))
  //   SQLite → Within(loc, GeomFromText('MULTIPOLYGON(((…)))', 4326))   (SpatiaLite)
  //   DuckDB → ST_Within(loc, ST_GeomFromText('MULTIPOLYGON(((…)))'))
  //   MSSQL  → geography::STGeomFromText('MULTIPOLYGON(((…)))').STContains(loc) = 1
  //   Mongo  → { $geoWithin: { $geometry: { type:'MultiPolygon', coordinates:… } } }
  | 'withinPolygon';

export interface ProjectionPlan {
  // Scalar field names (schema-side). Empty array + exclusive=true means
  // "return only relations / counts, no scalars."
  fields: string[];
  // Inverted-set view: when omit is used, this is the list of fields to drop.
  // Adapters pick whichever is more efficient.
  omit?: string[];
  // Relation names to count without fetching rows (`_count: { posts: true }`).
  counts: string[];
  // `_count: { select: { posts: { where } } }`: the filter for a counted
  // relation, applied on top of its soft-delete scope.
  countWhere?: Record<string, WhereTree>;
  // `_avg: { select: { rating: { relation: 'reviews', field: 'stars', … } } }`:
  // one aggregate over a to-many relation per entry, as `row._avg.rating`.
  relAggs?: RelationAggregate[];
  // True if caller used `select` (only listed fields). False if caller used
  // `include` (all scalars + listed relations) or neither (all scalars).
  exclusive: boolean;
}

export interface RelationAggregate {
  bucket: '_sum' | '_avg' | '_min' | '_max';
  name: string;                   // key on the result bucket
  relation: string;               // to-many relation on the parent
  field: string;                  // column of the related model
  kind?: string;                  // its field kind, to decode MIN / MAX
  where?: WhereTree;              // on the related model
  orderBy?: OrderByEntry[];       // with take: which rows count
  take?: number;                  // only the first `take` rows by orderBy
}

/** The SELECT alias a relation aggregate travels under. */
export const REL_AGG_ALIAS_PREFIX = '__forge_agg_';

export interface RelationPlan {
  name: string;                   // relation key on parent (e.g. 'profile')
  kind: 'one' | 'many';
  target: string;                 // schema key of target model
  on: string;                     // FK field on the holding side
  refs: string;                   // referenced field on the other side
  // Nested args carried down: select/include/where/orderBy/limit/offset.
  nested?: Omit<SelectNode, 'kind' | 'model' | 'cardinality'> & {
    cardinality?: 'one' | 'many';
  };
}

export interface OrderByEntry {
  field: string;
  direction: 'asc' | 'desc';
  // SQL-only; ignored by Mongo. 'first' = NULLS FIRST.
  nulls?: 'first' | 'last';
  // Geo or vector — when `field` is a geoPoint, rows are ordered by distance
  // to {lng, lat} with a synthetic `_distanceMeters` column. When `field` is
  // a vector, rows are ordered by vector distance to {vector} with a
  // synthetic `_distance` column. On Mongo, geo uses $geoNear (first stage),
  // vector uses $vectorSearch (first stage); the executor routes either.
  nearTo?: { lng: number; lat: number } | { vector: number[] };
  /**
   * Set when the entry orders on an AGGREGATE rather than a column —
   * `orderBy: { _sum: { total: 'desc' } }` on a groupBy.
   *
   * Before 2.18.0 `buildOrderBy` had no branch for this shape, so the entry
   * was silently dropped. A "top 10 customers by lifetime value" query kept
   * its secondary column sort and lost the one that mattered, returning an
   * arbitrary ten rows — an order, just not the one asked for, which is why
   * it went unnoticed.
   */
  agg?: { bucket: '_count' | '_avg' | '_sum' | '_min' | '_max'; field: string };
}

export interface CursorSpec {
  // Single-field: { id: 'x' } or composite: { user_id_video_id: { user_id, video_id } }.
  // The IR carries them flat: a map of schema field name → value.
  fields: Record<string, any>;
}
