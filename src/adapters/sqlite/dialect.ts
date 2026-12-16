import { isSqlFragment } from '../../raw-sql';
import type { FieldDef } from '../../schema/types';
import type { Dialect } from '../postgres/dialect';
import { isGeographicSrid, toGeoWKT } from '../shared/wkt';
import { jsonPathSpec } from '../json-path-spec';
import { sqliteDefaultSql } from './default-sql';

// SQLite dialect. Mostly Postgres-compatible (double-quoted idents, ON CONFLICT
// upsert, NULLS FIRST/LAST since 3.30), but:
//   • `?` positional placeholders, not `$1, $2, …`.
//   • No native bigserial/uuid (→ TEXT/INTEGER), no bool (→ 0/1 INTEGER),
//     no text[] (→ JSON in TEXT; array ops map to json_each / json_array_length).

export const SqliteDialect: Dialect = {
  name: 'sqlite',

  omittedInsertValue(field) {
    return (field && sqliteDefaultSql(field)) ?? 'NULL';
  },

  quoteIdent(name) {
    if (/["\0]/.test(name)) {
      throw new Error(`[forge:sqlite] invalid identifier: ${JSON.stringify(name)}`);
    }
    return `"${name}"`;
  },

  placeholder(params, value) {
    if (isSqlFragment(value)) {
      throw new Error('[forge:sqlite] a forge.sql fragment as a column value is Postgres-only. Compute the value first and write it.');
    }
    params.push(value);
    return '?';
  },

  trueLiteral: 'TRUE',
  falseLiteral: 'FALSE',

  // SQLite's LIKE is already case-insensitive for ASCII, but not beyond it,
  // and that is configurable per build. LOWER() on both sides is explicit.
  likeEscapeClause: " ESCAPE '\\'",

  caseInsensitiveLike(quotedColumn, patternExpr) {
    return `LOWER(${quotedColumn}) LIKE LOWER(${patternExpr})`;
  },

  // Arrays are a JSON array in a TEXT column, so the filters go through
  // json_each — which is what this file's header has claimed since the
  // adapter was written, without it ever being implemented.
  arrayFilter(op, quotedColumn, values, params) {
    const ph = (v: unknown) => this.placeholder(params, v);
    const each = `SELECT 1 FROM json_each(${quotedColumn}) WHERE value`;
    switch (op) {
      case 'has':      return `EXISTS (${each} = ${ph(values[0])})`;
      case 'hasSome':  return `EXISTS (${each} IN (${values.map(ph).join(', ')}))`;
      // Every candidate must appear: count the DISTINCT matches and require
      // one per candidate. DISTINCT matters because the column may repeat a
      // value, which would otherwise inflate the count.
      case 'hasEvery':
        return `(SELECT COUNT(DISTINCT value) FROM json_each(${quotedColumn}) ` +
               `WHERE value IN (${values.map(ph).join(', ')})) = ${values.length}`;
      case 'isEmpty':  return `COALESCE(json_array_length(${quotedColumn}), 0) = 0`;
    }
  },

  // Arrays are JSON in a TEXT column here. `'$[#]'` is SQLite's append path.
  arrayOp(op, quotedColumn, params, value) {
    const p = () => this.placeholder(params, value);
    switch (op) {
      case 'push':     return `json_insert(${quotedColumn}, '$[#]', ${p()})`;
      // No JSON_CONTAINS and no value→index lookup in core SQLite.
      case 'addToSet': return null;
      case 'pull':     return null;
    }
  },
  columnType(field: FieldDef) {
    switch (field.kind) {
      case 'id':
        // bigserial → INTEGER (rowid-aliased — the ddl builder writes
        // `PRIMARY KEY AUTOINCREMENT` inline on the column rather than as
        // a separate clause, because SQLite only honours autoincrement
        // when the PK is declared on the column itself).
        if (field.idType === 'bigserial') return 'INTEGER';
        return 'TEXT';
      case 'objectId':   return 'TEXT';
      case 'string':     return 'TEXT';
      case 'text':       return 'TEXT';
      case 'int':        return 'INTEGER';
      case 'float':      return 'REAL';
      case 'decimal':    return 'NUMERIC';        // SQLite has dynamic typing; NUMERIC affinity
      case 'uuid':       return 'TEXT';
      case 'bigint':     return 'INTEGER';        // 64-bit; better-sqlite3 returns bigint when safeIntegers
      case 'bool':       return 'INTEGER';       // 0 / 1
      case 'dateTime':   return 'TEXT';           // ISO 8601 string
      case 'json':       return 'TEXT';           // JSON-encoded
      case 'bytes':      return 'BLOB';
      case 'enum':       return 'TEXT';           // + CHECK
      case 'embed':      return 'TEXT';           // JSON
      case 'embedMany':  return 'TEXT';           // JSON array
      case 'stringArray':return 'TEXT';           // JSON array
      case 'intArray':   return 'TEXT';           // JSON array
      case 'geoPoint':
        return field.geo?.fallback ? 'TEXT' : 'BLOB';
      case 'vector':
        // SQLite stores vectors as JSON text in the base table. The
        // sqlite-vec virtual table (created separately) holds the indexed
        // copy. forge-orm doesn't manage the vec0 table here — apps that
        // want ANN search create it via `CREATE VIRTUAL TABLE … USING vec0`.
        return 'TEXT';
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

  searchClause(_quotedColumn, paramExpr, ctx) {
    // Route through the `<base>_fts` FTS5 table (content_rowid=rowid) emitted by
    // .searchable(). If the field wasn't marked .searchable() the table is
    // absent and SQLite's "no such table" is the actionable error.
    const ftsTable = ctx.quoteIdent(`${ctx.baseTable}_fts`);
    const baseTable = ctx.quoteIdent(ctx.baseTable);
    return `${baseTable}.rowid IN (SELECT rowid FROM ${ftsTable} WHERE ${ftsTable} MATCH ${paramExpr})`;
  },

  valueExpr(field, params, value) {
    if (field.kind === 'geoPoint' && !field.geo?.fallback && value && typeof value === 'object') {
      const v = value as { lng: number; lat: number; alt?: number };
      const srid = field.geo?.srid ?? 4326;
      const wkt = field.geo?.dims === 3 && typeof v.alt === 'number'
        ? `POINT Z(${v.lng} ${v.lat} ${v.alt})`
        : `POINT(${v.lng} ${v.lat})`;
      const ph = this.placeholder(params, wkt);
      return `GeomFromText(${ph}, ${srid})`;
    }
    if (field.kind === 'vector' && Array.isArray(value)) {
      // Serialize as JSON; sqlite-vec accepts json arrays via vec_f32().
      return this.placeholder(params, JSON.stringify(value));
    }
    return this.placeholder(params, value);
  },

  geoNearClause(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    const lngP = this.placeholder(params, point.lng);
    const latP = this.placeholder(params, point.lat);
    // SpatiaLite Distance(...) — the trailing 1 selects ellipsoidal math (meters).
    if (point.withinMeters === undefined) return 'TRUE';
    const wm = this.placeholder(params, point.withinMeters);
    return `Distance(${quotedCol}, MakePoint(${lngP}, ${latP}, ${srid})${isGeographicSrid(srid) ? ', 1' : ''}) < ${wm}`;
  },

  geoDistanceExpr(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    const lngP = this.placeholder(params, point.lng);
    const latP = this.placeholder(params, point.lat);
    return `Distance(${quotedCol}, MakePoint(${lngP}, ${latP}, ${srid})${isGeographicSrid(srid) ? ', 1' : ''})`;
  },

  // Vectors are JSON text here and SQLite has no array math, so there is
  // nothing to compile a distance to. This used to return TRUE (and 0 for the
  // sort), so a vector `near` matched every row in no particular order.
  vectorDistanceClause() {
    throw new Error(
      '[forge:sqlite] vector near / nearTo is not supported on SQLite: it cannot compute a distance ' +
      'over a JSON-stored vector. Query a sqlite-vec (vec0) table with $queryRaw, or use Postgres ' +
      '(pgvector), MySQL 9, DuckDB, SQL Server 2025, MongoDB Atlas or IndexedDB.',
    );
  },

  vectorDistanceExpr() {
    return SqliteDialect.vectorDistanceClause!(undefined as never, undefined as never, undefined as never, undefined as never);
  },

  jsonNumberExpr(quotedCol, key) {
    return `CAST(json_extract(${quotedCol}, '$.${key}') AS REAL)`;
  },

  jsonPathExpr(quotedCol, path, _operand, params) {
    return `json_extract(${quotedCol}, ${this.placeholder(params, jsonPathSpec(path))})`;
  },

  jsonTypeExpr(quotedCol, path, params) {
    return `json_type(${quotedCol}, ${this.placeholder(params, jsonPathSpec(path))})`;
  },

  geoWithinPolygonClause(quotedCol, field, multiPolygon, params) {
    const srid = field.geo?.srid ?? 4326;
    const wkt = toGeoWKT(multiPolygon, 'lng-lat');
    const pp = this.placeholder(params, wkt);
    return `Within(${quotedCol}, GeomFromText(${pp}, ${srid}))`;
  },
};
