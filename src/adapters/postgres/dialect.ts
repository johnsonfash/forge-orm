import { isSqlFragment, inlineFragment } from '../../raw-sql';
// Postgres dialect details — quoting, placeholders, type names. Kept in one
// file so the compiler stays dialect-neutral and MySQL / SQLite can fork by
// swapping just this.

import type { FieldDef } from '../../schema/types';
import { isGeographicSrid, toGeoWKT } from '../shared/wkt';

export interface Dialect {
  readonly name: 'postgres' | 'mysql' | 'sqlite' | 'duckdb' | 'mssql';
  // Quote an identifier (table / column / index name). PG uses double-quotes,
  // case-sensitive when quoted. We always quote.
  quoteIdent(name: string): string;
  // Make a placeholder for a parameterised query. Returns the placeholder
  // string and pushes the value onto `params`. Postgres: $1, $2, $3, ...
  placeholder(params: unknown[], value: unknown): string;
  // Map a FieldDef to the column's SQL type for DDL generation.
  columnType(field: FieldDef): string;
  /**
   * Boolean literals. T-SQL has no `TRUE` / `FALSE` keyword, so the compiler
   * cannot write them directly: `where: { id: { in: [] } }` — which is what an
   * empty `.map()` produces — emitted a bare `FALSE` and was a syntax error on
   * MSSQL.
   */
  readonly trueLiteral: string;
  readonly falseLiteral: string;
  /**
   * Case-insensitive LIKE. Only Postgres has `ILIKE`; the shared compiler
   * emitted it for every dialect, so `mode: 'insensitive'` — the most used
   * filter in the Prisma vocabulary — was a syntax error on MySQL, SQLite
   * and MSSQL.
   */
  caseInsensitiveLike(quotedColumn: string, patternExpr: string, invertedIndex?: boolean): string;
  /** Appended to every LIKE. Set where the engine has no default escape
   *  character, so the backslash escapeForLike() writes is honoured. */
  likeEscapeClause?: string;
  /**
   * Read-side filters on a list column (`has` / `hasSome` / `hasEvery` /
   * `isEmpty`).
   *
   * Postgres and DuckDB have real array columns; MySQL, SQLite and MSSQL keep
   * `stringArray` / `intArray` as JSON. The shared compiler emitted the
   * Postgres forms (`= ANY(col)`, `col && ARRAY[…]`, `col @> ARRAY[…]`,
   * `array_length`) for all of them, so a declared field kind was writable
   * and readable but not FILTERABLE on three of the six dialects.
   *
   * `values` is already the caller's list (empty-list cases are handled by the
   * compiler before this is called). Bind through `params`.
   */
  arrayFilter(
    op: 'has' | 'hasSome' | 'hasEvery' | 'isEmpty',
    quotedColumn: string,
    values: unknown[],
    params: unknown[],
    /**
     * True when the column is `json` / `embed` / `embedMany` rather than a
     * real array type — i.e. `jsonb` on Postgres.
     *
     * Only Postgres needs telling. It is the one dialect whose array filters
     * use real array operators (`= ANY`, `&&`, `@>` with an `ARRAY[...]`
     * right-hand side), and none of those exist for `jsonb`: a `has` against
     * a json column came out as `$1 = ANY("tags")` and failed. MySQL, SQLite
     * and MSSQL already keep `stringArray` / `intArray` AS json and emit
     * json functions, so their output is correct for a json column with no
     * change and they ignore this.
     */
    isJson?: boolean,
  ): string;
  /**
   * Emit an array mutation for an UPDATE SET clause.
   *
   * It has to be per-dialect because the array kinds are not stored the same
   * way: Postgres and DuckDB have real array columns, while MySQL, SQLite and
   * MSSQL keep `stringArray` / `intArray` as JSON. Before 2.18.0 the compiler
   * emitted `array_append(...)` for every dialect, so `push` produced a
   * "no such function" error on MySQL and SQLite.
   *
   * `addToSet` and `pull` return null on a dialect that cannot express them,
   * and the compiler turns that into an error naming the dialect.
   */
  arrayOp(
    op: 'push' | 'addToSet' | 'pull',
    quotedColumn: string,
    params: unknown[],
    value: unknown,
  ): string | null;
  /**
   * Whether `(a, b) > (x, y)` — row-value comparison — is valid here.
   * Used by the keyset-cursor compiler, which falls back to the equivalent
   * lexicographic OR expansion when it is not. Defaults to true: standard
   * SQL has it, and only T-SQL among the supported dialects does not.
   */
  readonly rowValueComparison?: boolean;
  // ORDER BY direction with optional NULLS FIRST/LAST.
  orderClause(column: string, direction: 'asc' | 'desc', nulls?: 'first' | 'last'): string;
  // ON CONFLICT helper for upsert. PG: ON CONFLICT (cols) DO UPDATE SET ...
  // MySQL: ON DUPLICATE KEY UPDATE ...
  upsertConflictClause(conflictCols: string[], setAssignments: string): string;
  // Full-text search clause. Per-dialect:
  //   PG:     to_tsvector('simple', col) @@ plainto_tsquery('simple', ?)
  //   MySQL:  MATCH(col) AGAINST (? IN NATURAL LANGUAGE MODE)
  //   SQLite: id IN (SELECT rowid FROM <table>_fts WHERE <table>_fts MATCH ?)
  //          — requires the FTS5 virtual table emitted by .searchable().
  // The third arg gives the dialect the unquoted column name + base table
  // name so SQLite can synthesize its FTS5 lookup. PG/MySQL ignore them.
  searchClause(
    quotedColumn: string,
    paramExpr: string,
    ctx: { rawColumn: string; baseTable: string; quoteIdent: (s: string) => string },
  ): string;
  /**
   * A full-text predicate that binds its own parameters, for a dialect whose
   * search argument is not the raw term (SQL Server's CONTAINS condition) or
   * whose clause depends on an index found at run time. Preferred over
   * `searchClause` when present.
   */
  searchExpr?(
    quotedColumn: string,
    ctx: {
      rawColumn: string; baseTable: string; quoteIdent: (s: string) => string;
      term: string; primaryKey: string; placeholder: (v: unknown) => string;
    },
  ): string;
  /**
   * Per-field value expression for INSERT VALUES / UPDATE SET. Default
   * behaviour is to bind the value as a positional parameter (`placeholder`),
   * but special field kinds (geoPoint) need to wrap the parameter in a
   * dialect-specific function. The default implementation in each dialect
   * delegates to `placeholder` for non-special kinds.
   */
  valueExpr?(field: FieldDef, params: unknown[], value: unknown): string;
  /**
   * What a multi-row INSERT writes for a column one row leaves out while
   * another row names it. Unset: the `DEFAULT` keyword, so the column's own
   * default applies exactly as if the row had been inserted alone. SQLite has
   * no `DEFAULT` inside VALUES, so it writes the column's declared default.
   */
  omittedInsertValue?(field: FieldDef | undefined): string;
  /**
   * An ORDER BY expression for `orderBy: { col: { nearTo } }` that a spatial
   * index can serve (PostGIS `<->`), or null to sort on the selected
   * `_distanceMeters`. Only where the operator's distance sorts like the
   * exact one; the returned `_distanceMeters` is always the exact distance.
   */
  geoKnnOrderExpr?(
    quotedCol: string,
    field: FieldDef,
    point: { lng: number; lat: number },
    params: unknown[],
  ): string | null;
  /**
   * Compile a "near + within radius" filter against a geoPoint column.
   * Returns a SQL boolean expression that's TRUE when the row is within
   * `withinMeters` of the search point. Each dialect implements via its
   * native distance function:
   *   PG     → ST_DWithin(loc, ST_GeogFromText(...), N)
   *   MySQL  → ST_Distance_Sphere(loc, ST_GeomFromText('POINT(lat lng)', 4326)) < N
   *   SQLite → Distance(loc, MakePoint(lng, lat, 4326), 1) < N  (SpatiaLite)
   *   DuckDB → ST_Distance(loc, ST_Point(lng, lat)) < N         (spatial ext)
   *   MSSQL  → loc.STDistance(geography::STGeomFromText(...)) < N
   * When `withinMeters` is undefined the clause becomes `TRUE` and the
   * adapter relies on ordering alone (used by `orderBy: { nearTo: … }`).
   */
  geoNearClause?(
    quotedCol: string,
    field: FieldDef,
    point: { lng: number; lat: number; withinMeters?: number },
    params: unknown[],
  ): string;
  /**
   * Compile a "distance to point" expression. Used as the `_distanceMeters`
   * synthetic column when `orderBy: { col: { nearTo: { … } } }` is set.
   */
  geoDistanceExpr?(
    quotedCol: string,
    field: FieldDef,
    point: { lng: number; lat: number },
    params: unknown[],
  ): string;
  /**
   * Compile a "point inside polygon" filter. Per dialect:
   *   PG     → ST_Within(loc, ST_GeogFromText('SRID=4326;POLYGON((…))'))
   *   MySQL  → ST_Within(loc, ST_GeomFromText('POLYGON((lat lng,…))', 4326))
   *   SQLite → Within(loc, GeomFromText('POLYGON((…))', 4326))
   *   DuckDB → ST_Within(loc, ST_GeomFromText('POLYGON((…))'))
   *   MSSQL  → geography::STGeomFromText('POLYGON((…))', 4326).STContains(loc) = 1
   */
  geoWithinPolygonClause?(
    quotedCol: string,
    field: FieldDef,
    // MultiPolygon shape — Array of polygons, each polygon = Array of rings
    // (outer + 0..N holes), each ring = closed Array<{lng,lat}>. A simple
    // single-ring input arrives as [[[{lng,lat}, …]]].
    multiPolygon: Array<Array<Array<{ lng: number; lat: number }>>>,
    params: unknown[],
  ): string;
  /**
   * Compile a JSON path read into a comparable SQL expression. Per dialect:
   *   PG     → (col->'a'->'b'->>'c')::numeric  (cast by operand type)
   *   MySQL  → JSON_EXTRACT(col, '$.a.b.c')
   *   SQLite → json_extract(col, '$.a.b.c')
   *   DuckDB → json_extract(col, '$.a.b.c')
   *   MSSQL  → JSON_VALUE(col, '$.a.b.c')
   * `operand` is provided so the dialect can choose the right cast on
   * dialects that need typed comparisons (PG mostly).
   */
  jsonPathExpr?(quotedCol: string, path: string[], operand: unknown, params: unknown[], subOp?: string): string;

  /**
   * The JSON type of the value at `path`, as this database names it, and the
   * names that count as number / string / boolean (see JSON_TYPE_NAMES in
   * compile-from-ir). A path comparison checks it first, so `10` does not
   * equal `"10"` and a range on numbers skips strings.
   */
  jsonTypeExpr?(quotedCol: string, path: string[], params: unknown[]): string;

  /** A numeric member of a JSON object column, for the fallback geo bbox. */
  jsonNumberExpr?(quotedCol: string, key: string): string;
  /**
   * Compile a "vector near + optional withinDistance" filter. Per dialect:
   *   PG     → ($col <=> $vec) < $d   (cosine via pgvector — also <-> for L2, <#> for dot)
   *   MySQL  → DISTANCE($col, $vec, 'COSINE') < $d
   *   SQLite → $col MATCH vec_f32($vec) — via sqlite-vec virtual table
   *   DuckDB → array_cosine_distance($col, $vec) < $d
   *   MSSQL  → VECTOR_DISTANCE('cosine', $col, $vec) < $d
   *   Mongo  → routed to $vectorSearch aggregate stage (not via where)
   * When withinDistance is undefined the clause becomes TRUE; the
   * orderBy: { col: { nearTo: vec } } drives the ranking.
   */
  vectorDistanceClause?(
    quotedCol: string,
    field: FieldDef,
    query: { vector: number[]; withinDistance?: number },
    params: unknown[],
  ): string;
  /**
   * Compile a "distance to vector" expression. Used as the `_distance`
   * synthetic column for vector orderBy `nearTo`.
   */
  vectorDistanceExpr?(
    quotedCol: string,
    field: FieldDef,
    vector: number[],
    params: unknown[],
  ): string;
}

export const PostgresDialect: Dialect = {
  name: 'postgres',

  quoteIdent(name) {
    // Reject identifiers containing double-quotes or null bytes to prevent
    // injection through schema names; this should never happen with our
    // schema DSL but defence-in-depth costs nothing.
    if (/["\0]/.test(name)) {
      throw new Error(`[forge:postgres] invalid identifier: ${JSON.stringify(name)}`);
    }
    return `"${name}"`;
  },

  placeholder(params, value) {
    // A forge.sql fragment as a VALUE is computed by the database in the
    // same statement (a balance from the row before it, a number from a
    // counter) instead of being read first and sent back (F10).
    if (isSqlFragment(value)) return `(${inlineFragment(value, params)})`;
    params.push(value);
    return `$${params.length}`;
  },

  columnType(field) {
    switch (field.kind) {
      case 'id':
        // idType drives the underlying PG type. `bigserial` carries its own
        // sequence + default + NOT NULL — the column-builder must NOT add a
        // separate default/null clause when it sees this.
        if (field.idType === 'bigserial') return 'bigserial';
        if (field.idType === 'uuid' || field.idType === 'uuidv7') return 'uuid';
        return 'text';
      case 'objectId':   return 'text'; // FK to a Mongo-style id is text; pure-PG schemas would use uuid
      case 'string':     return 'text';
      case 'text':       return 'text';
      case 'int':        return 'integer';
      case 'float':      return 'double precision';
      case 'decimal':    return field.precision != null
                           ? `numeric(${field.precision}${field.scale != null ? `,${field.scale}` : ''})`
                           : 'numeric';
      case 'uuid':       return 'uuid';
      case 'bigint':     return 'bigint';
      case 'bool':       return 'boolean';
      case 'dateTime':   return 'timestamptz';
      case 'json':       return 'jsonb';
      case 'bytes':      return 'bytea';
      case 'enum':       return 'text'; // + CHECK constraint applied at DDL time
      case 'embed':      return 'jsonb';
      case 'embedMany':  return 'jsonb';
      case 'stringArray':return 'text[]';
      case 'intArray':   return 'integer[]';
      case 'geoPoint': {
        if (field.geo?.fallback) return 'jsonb';
        const srid = field.geo?.srid ?? 4326;
        const pointType = field.geo?.dims === 3 ? 'PointZ' : 'Point';
        // Non-WGS84 SRIDs can't ride on the geography type (which is
        // 4326-only) — fall back to geometry(Point, srid) so user-declared
        // SRIDs like 3857 (Web Mercator) or 27700 (OSGB) work end-to-end.
        if (srid !== 4326) return `geometry(${pointType}, ${srid})`;
        return `geography(${pointType}, ${srid})`;
      }
      case 'vector': {
        // pgvector. The dims must match the embedding model's output (1536
        // for OpenAI text-embedding-3-small, 1024 for Cohere embed-english,
        // etc.). The extension is installed via `CREATE EXTENSION vector;`.
        const dims = field.vector?.dims;
        if (!dims) throw new Error(`[forge:pg] vector field requires { dims }`);
        return `vector(${dims})`;
      }
    }
  },

  trueLiteral: 'TRUE',
  falseLiteral: 'FALSE',

  // In a multibyte database (UTF8) Postgres runs ILIKE as lower() of both
  // sides followed by LIKE, but lowers the pattern again for every row; with
  // lower() written out the pattern is lowered once at plan time (about 30 us
  // over 1 000 rows). A GIN / GiST index on the column (pg_trgm) serves only
  // ILIKE, so a column with one keeps it.
  caseInsensitiveLike(quotedColumn, patternExpr, invertedIndex) {
    return invertedIndex
      ? `${quotedColumn} ILIKE ${patternExpr}`
      : `lower(${quotedColumn}) LIKE lower(${patternExpr})`;
  },

  arrayFilter(op, quotedColumn, values, params, isJson) {
    const ph = (v: unknown) => this.placeholder(params, v);
    if (isJson) {
      // `jsonb` containment. `@>` reads "the left value contains the right
      // one", and with an array on both sides that is exactly membership —
      // and it is the form a GIN index on the column can answer.
      const jb = (v: unknown) =>
        `${this.placeholder(params, JSON.stringify(v))}::text::jsonb`;
      switch (op) {
        case 'has':      return `${quotedColumn} @> ${jb([values[0]])}`;
        // One containment test per candidate, OR'd. `?|` would be shorter but
        // only works for strings, and these columns hold numbers too.
        case 'hasSome':
          return `(${values.map((v) => `${quotedColumn} @> ${jb([v])}`).join(' OR ')})`;
        case 'hasEvery': return `${quotedColumn} @> ${jb(values)}`;
        // `jsonb_array_length` raises on a value that is not an array, and a
        // json column is free to hold an object or a scalar — so anything
        // that is not an array counts as empty rather than as an error.
        case 'isEmpty':
          return `coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(${quotedColumn}) = 'array' ` +
                 `THEN ${quotedColumn} ELSE '[]'::jsonb END), 0) = 0`;
      }
    }
    switch (op) {
      case 'has':      return `${ph(values[0])} = ANY(${quotedColumn})`;
      case 'hasSome':  return `${quotedColumn} && ARRAY[${values.map(ph).join(', ')}]`;
      case 'hasEvery': return `${quotedColumn} @> ARRAY[${values.map(ph).join(', ')}]`;
      case 'isEmpty':  return `coalesce(array_length(${quotedColumn}, 1), 0) = 0`;
    }
  },

  arrayOp(op, quotedColumn, params, value) {
    const p = () => this.placeholder(params, value);
    switch (op) {
      case 'push':     return `array_append(${quotedColumn}, ${p()})`;
      // array_append only when it is not already there, so the column stays a set.
      case 'addToSet': {
        const a = p(), b = p();
        return `CASE WHEN ${quotedColumn} @> ARRAY[${a}] THEN ${quotedColumn} ELSE array_append(${quotedColumn}, ${b}) END`;
      }
      case 'pull':     return `array_remove(${quotedColumn}, ${p()})`;
    }
  },

  orderClause(column, direction, nulls) {
    const dir = direction === 'desc' ? 'DESC' : 'ASC';
    const nullsClause = nulls ? ` NULLS ${nulls.toUpperCase()}` : '';
    return `${column} ${dir}${nullsClause}`;
  },

  upsertConflictClause(conflictCols, setAssignments) {
    const cols = conflictCols.join(', ');
    return `ON CONFLICT (${cols}) DO UPDATE SET ${setAssignments}`;
  },

  searchClause(quotedColumn, paramExpr, _ctx) {
    return `to_tsvector('simple', ${quotedColumn}) @@ plainto_tsquery('simple', ${paramExpr})`;
  },

  valueExpr(field, params, value) {
    if (field.kind === 'geoPoint' && !field.geo?.fallback && value && typeof value === 'object') {
      const v = value as { lng: number; lat: number; alt?: number };
      const srid = field.geo?.srid ?? 4326;
      // dims=3 → emit POINT Z(lng lat alt). PG `geography(PointZ, 4326)` is
      // the natural backing type; PostGIS auto-promotes from the WKT.
      const wkt = field.geo?.dims === 3 && typeof v.alt === 'number'
        ? `SRID=${srid};POINT Z(${v.lng} ${v.lat} ${v.alt})`
        : `SRID=${srid};POINT(${v.lng} ${v.lat})`;
      return pgGeoLiteral(field, this.placeholder(params, wkt));
    }
    if (field.kind === 'vector' && Array.isArray(value)) {
      // pgvector accepts the bracketed text form `[0.1, 0.2, …]`.
      const ph = this.placeholder(params, `[${(value as number[]).join(',')}]`);
      return `${ph}::vector`;
    }
    return this.placeholder(params, value);
  },

  geoNearClause(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    const ewkt = `SRID=${srid};POINT(${point.lng} ${point.lat})`;
    const [a, b] = pgGeoPair(field, quotedCol, this.placeholder(params, ewkt));
    if (point.withinMeters === undefined) return 'TRUE';
    const wm = this.placeholder(params, point.withinMeters);
    return `ST_DWithin(${a}, ${b}, ${wm})`;
  },

  geoDistanceExpr(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    const ewkt = `SRID=${srid};POINT(${point.lng} ${point.lat})`;
    const [a, b] = pgGeoPair(field, quotedCol, this.placeholder(params, ewkt));
    return `ST_Distance(${a}, ${b})`;
  },

  // `<->` is the operator a GiST index answers nearest-first, stopping after
  // LIMIT rows; ORDER BY ST_Distance(...) computed the distance of every
  // matching row and sorted them all (61,930 rows: 49 ms vs 0.4 ms). On a
  // geography column `<->` is the great-circle distance, which orders like
  // the spheroid ST_Distance up to ~0.5% (only near-ties can swap); on a
  // projected geometry it is the planar distance itself. A non-4326
  // lon/lat column is cast to geography for metres, and no index serves a
  // cast, so that case keeps sorting on the exact distance.
  geoKnnOrderExpr(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    if (srid !== 4326 && isGeographicSrid(srid)) return null;
    const ewkt = `SRID=${srid};POINT(${point.lng} ${point.lat})`;
    return `${quotedCol} <-> ${pgGeoLiteral(field, this.placeholder(params, ewkt))}`;
  },

  vectorDistanceClause(quotedCol, field, query, params) {
    const metric = field.vector?.metric ?? 'cosine';
    const op = metric === 'cosine' ? '<=>' : metric === 'l2' ? '<->' : '<#>';
    const ph = this.placeholder(params, `[${query.vector.join(',')}]`);
    if (query.withinDistance === undefined) return 'TRUE';
    const wd = this.placeholder(params, query.withinDistance);
    return `(${quotedCol} ${op} ${ph}::vector) < ${wd}`;
  },

  vectorDistanceExpr(quotedCol, field, vector, params) {
    const metric = field.vector?.metric ?? 'cosine';
    const op = metric === 'cosine' ? '<=>' : metric === 'l2' ? '<->' : '<#>';
    const ph = this.placeholder(params, `[${vector.join(',')}]`);
    return `(${quotedCol} ${op} ${ph}::vector)`;
  },

  geoWithinPolygonClause(quotedCol, field, multiPolygon, params) {
    const srid = field.geo?.srid ?? 4326;
    const wkt = toGeoWKT(multiPolygon, 'lng-lat');
    const ewkt = `SRID=${srid};${wkt}`;
    const pp = this.placeholder(params, ewkt);
    if ((field.geo?.srid ?? 4326) !== 4326) return `ST_Within(${quotedCol}, ST_GeomFromEWKT(${pp}))`;
    // ST_Within works on the geography type for cast-friendly comparison.
    return `ST_Within(${quotedCol}::geometry, ST_GeogFromText(${pp})::geometry)`;
  },
};

// A geoPoint column is `geography` only for SRID 4326; any other SRID is
// `geometry(Point, srid)` (see columnType). Every value and search point used
// to go through ST_GeogFromText, which PostGIS refuses for a projected SRID
// ("Only lon/lat coordinate systems are supported in geography") and which
// cannot be stored in a geometry column at all.
function pgGeoLiteral(field: FieldDef, ph: string): string {
  return (field.geo?.srid ?? 4326) === 4326 ? `ST_GeogFromText(${ph})` : `ST_GeomFromEWKT(${ph})`;
}

// Both sides of a distance: metres on the spheroid for lon/lat systems
// (casting a geometry column in, say, NAD83 to geography), planar in the
// system's own units (metres for 3857 / UTM / national grids) otherwise.
function pgGeoPair(field: FieldDef, col: string, ph: string): [string, string] {
  const srid = field.geo?.srid ?? 4326;
  if (srid === 4326) return [col, `ST_GeogFromText(${ph})`];
  if (isGeographicSrid(srid)) return [`${col}::geography`, `ST_GeomFromEWKT(${ph})::geography`];
  return [col, `ST_GeomFromEWKT(${ph})`];
}
