import { isSqlFragment } from '../../raw-sql';
import type { FieldDef } from '../../schema/types';
import type { Dialect } from '../postgres/dialect';
import { isGeographicSrid, toGeoWKT } from '../shared/wkt';
import { jsonPathSpec } from '../json-path-spec';

// MySQL dialect. Diverges from PG/SQLite:
//   • Backtick identifier quoting; `?` positional placeholders.
//   • Upsert is `ON DUPLICATE KEY UPDATE`, not `ON CONFLICT (col) DO UPDATE`.
//   • No `text[]` (use JSON); no `NULLS FIRST/LAST` (follows collation).
//   • Bools stored as TINYINT(1).

export const MysqlDialect: Dialect = {
  name: 'mysql',

  quoteIdent(name) {
    if (/[`\0]/.test(name)) {
      throw new Error(`[forge:mysql] invalid identifier: ${JSON.stringify(name)}`);
    }
    return '`' + name + '`';
  },

  placeholder(params, value) {
    if (isSqlFragment(value)) {
      throw new Error('[forge:mysql] a forge.sql fragment as a column value is Postgres-only. Compute the value first and write it.');
    }
    params.push(value);
    return '?';
  },

  trueLiteral: 'TRUE',
  falseLiteral: 'FALSE',

  // No ILIKE. A `_ci` collation makes plain LIKE case-insensitive already on
  // most MySQL installs, but that is a property of the column, not of the
  // query — LOWER() on both sides is insensitive whatever the collation is.
  caseInsensitiveLike(quotedColumn, patternExpr) {
    return `LOWER(${quotedColumn}) LIKE LOWER(${patternExpr})`;
  },

  // Arrays are JSON here, so the Postgres array operators do not exist. The
  // candidate is bound as JSON TEXT, which is what JSON_CONTAINS/JSON_OVERLAPS
  // accept, and it works for numbers and strings alike without a per-type cast.
  arrayFilter(op, quotedColumn, values, params) {
    const json = (v: unknown) => this.placeholder(params, JSON.stringify(v));
    switch (op) {
      case 'has':      return `JSON_CONTAINS(${quotedColumn}, ${json(values[0])}, '$')`;
      case 'hasSome':  return `JSON_OVERLAPS(${quotedColumn}, ${json(values)})`;
      // A JSON array candidate means "every element is present".
      case 'hasEvery': return `JSON_CONTAINS(${quotedColumn}, ${json(values)}, '$')`;
      case 'isEmpty':  return `COALESCE(JSON_LENGTH(${quotedColumn}), 0) = 0`;
    }
  },

  // stringArray / intArray are JSON columns on MySQL, so `array_append` (which
  // the shared compiler used to emit for every dialect) does not exist here.
  arrayOp(op, quotedColumn, params, value) {
    const p = () => this.placeholder(params, value);
    switch (op) {
      case 'push':     return `JSON_ARRAY_APPEND(${quotedColumn}, '$', ${p()})`;
      case 'addToSet': {
        const a = p(), b = p();
        return `IF(JSON_CONTAINS(${quotedColumn}, JSON_QUOTE(${a}), '$'), ${quotedColumn}, JSON_ARRAY_APPEND(${quotedColumn}, '$', ${b}))`;
      }
      // Removing by VALUE needs the element's index first, and JSON_SEARCH
      // returns a path only for strings. Rather than emit something that
      // quietly works for text arrays and not numeric ones, refuse.
      case 'pull':     return null;
    }
  },
  columnType(field: FieldDef) {
    switch (field.kind) {
      case 'id':
        // bigserial → BIGINT AUTO_INCREMENT (NOT NULL appended by renderColumn).
        // uuid → CHAR(36) (with `DEFAULT (UUID())` via renderDefault).
        // auto → string column, app-side gen handles the value.
        if (field.idType === 'bigserial') return 'BIGINT';
        if (field.idType === 'uuid' || field.idType === 'uuidv7') return 'CHAR(36)';
        // An app-supplied key is arbitrary text — a natural key like
        // `"<orgId>:<series>"` runs past 64 easily. Generated ids stay at
        // 64, which is ample for an ObjectId hex or a ULID.
        if (field.idType === 'string')    return 'VARCHAR(255)';
        return 'VARCHAR(64)';
      case 'objectId':   return 'VARCHAR(64)';
      case 'string':     return 'VARCHAR(255)';   // can be UNIQUE / indexed without a key-length prefix
      case 'text':       return 'TEXT';            // unbounded; can't be UNIQUE without a (n) prefix
      case 'int':        return 'INT';
      case 'float':      return 'DOUBLE PRECISION';
      case 'decimal':    return field.precision != null
                           ? `DECIMAL(${field.precision}${field.scale != null ? `,${field.scale}` : ''})`
                           : 'DECIMAL(65,30)';   // Prisma's default; bare DECIMAL is (10,0) and rounds to whole numbers
      case 'uuid':       return 'CHAR(36)';
      case 'bigint':     return 'BIGINT';
      case 'bool':       return 'TINYINT(1)';
      case 'dateTime':   return 'DATETIME(3)';   // millisecond precision
      case 'json':       return 'JSON';
      // Size classes matter here in a way they don't on Postgres: a row's
      // inline portion is capped at 65,535 bytes, so declaring every blob
      // LONGBLOB costs an off-page pointer read on columns that never
      // needed one. `maxBytes` picks the smallest class that fits.
      case 'bytes': {
        const max = field.maxBytes;
        if (max == null) return 'LONGBLOB';
        if (max <= 255) return 'TINYBLOB';
        if (max <= 65_535) return 'BLOB';
        if (max <= 16_777_215) return 'MEDIUMBLOB';
        return 'LONGBLOB';
      }
      case 'enum':       return 'VARCHAR(64)';   // + CHECK
      case 'embed':      return 'JSON';
      case 'embedMany':  return 'JSON';
      case 'stringArray':return 'JSON';
      case 'intArray':   return 'JSON';
      case 'geoPoint': {
        if (field.geo?.fallback) return 'JSON';
        const srid = field.geo?.srid ?? 4326;
        return `POINT NOT NULL SRID ${srid}`;
      }
      case 'vector': {
        // MySQL 9.0+ native VECTOR type. Community edition supports brute-
        // force search; HeatWave Vector Store adds HNSW/IVF.
        const dims = field.vector?.dims;
        if (!dims) throw new Error(`[forge:mysql] vector field requires { dims }`);
        return `VECTOR(${dims})`;
      }
    }
  },

  orderClause(column, direction, _nulls) {
    // MySQL doesn't support NULLS FIRST/LAST — silently ignored.
    return `${column} ${direction === 'desc' ? 'DESC' : 'ASC'}`;
  },

  upsertConflictClause(_conflictCols, setAssignments) {
    // MySQL ignores conflictCols — the upsert fires on ANY unique-key
    // conflict. The compiler still passes them for parity / future MariaDB.
    return `ON DUPLICATE KEY UPDATE ${setAssignments}`;
  },

  searchClause(quotedColumn, paramExpr, _ctx) {
    // Requires a FULLTEXT index on the column — emitted automatically when
    // the field is declared `.searchable()`. Without it, MySQL throws.
    return `MATCH(${quotedColumn}) AGAINST (${paramExpr} IN NATURAL LANGUAGE MODE)`;
  },

  valueExpr(field, params, value) {
    if (field.kind === 'geoPoint' && !field.geo?.fallback && value && typeof value === 'object') {
      const v = value as { lng: number; lat: number; alt?: number };
      const srid = field.geo?.srid ?? 4326;
      // MySQL SRID 4326 uses lat-first axis order. POINT Z is unsupported in
      // 8.x — when dims=3 we drop altitude at storage but document round-trip
      // happens via the `alt` scalar (raw read returns ground point only).
      // Projected systems are x y, so lng first. Altitude is dropped (see
      // the jsdoc on f.geoPoint dims=3).
      const wkt = isGeographicSrid(srid) ? `POINT(${v.lat} ${v.lng})` : `POINT(${v.lng} ${v.lat})`;
      const ph = this.placeholder(params, wkt);
      return `ST_GeomFromText(${ph}, ${srid})`;
    }
    if (field.kind === 'vector' && Array.isArray(value)) {
      // MySQL's STRING_TO_VECTOR parses a JSON array string into VECTOR.
      const ph = this.placeholder(params, `[${(value as number[]).join(',')}]`);
      return `STRING_TO_VECTOR(${ph})`;
    }
    return this.placeholder(params, value);
  },

  geoNearClause(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    // Axis-order quirk: lat-first for geographic SRIDs.
    const geographic = isGeographicSrid(srid);
    const wkt = geographic ? `POINT(${point.lat} ${point.lng})` : `POINT(${point.lng} ${point.lat})`;
    const pp = this.placeholder(params, wkt);
    const ref = `ST_GeomFromText(${pp}, ${srid})`;
    if (point.withinMeters === undefined) return 'TRUE';
    const wm = this.placeholder(params, point.withinMeters);
    // ST_Distance_Sphere refuses a projected system; there ST_Distance is
    // planar, in the system's units.
    return `${geographic ? 'ST_Distance_Sphere' : 'ST_Distance'}(${quotedCol}, ${ref}) < ${wm}`;
  },

  geoDistanceExpr(quotedCol, field, point, params) {
    const srid = field.geo?.srid ?? 4326;
    const geographic = isGeographicSrid(srid);
    const wkt = geographic ? `POINT(${point.lat} ${point.lng})` : `POINT(${point.lng} ${point.lat})`;
    const pp = this.placeholder(params, wkt);
    return `${geographic ? 'ST_Distance_Sphere' : 'ST_Distance'}(${quotedCol}, ST_GeomFromText(${pp}, ${srid}))`;
  },

  vectorDistanceClause(quotedCol, field, query, params) {
    const metric = (field.vector?.metric ?? 'cosine').toUpperCase();
    const ph = this.placeholder(params, `[${query.vector.join(',')}]`);
    if (query.withinDistance === undefined) return 'TRUE';
    const wd = this.placeholder(params, query.withinDistance);
    return `DISTANCE(${quotedCol}, STRING_TO_VECTOR(${ph}), '${metric}') < ${wd}`;
  },

  vectorDistanceExpr(quotedCol, field, vector, params) {
    const metric = (field.vector?.metric ?? 'cosine').toUpperCase();
    const ph = this.placeholder(params, `[${vector.join(',')}]`);
    return `DISTANCE(${quotedCol}, STRING_TO_VECTOR(${ph}), '${metric}')`;
  },

  jsonNumberExpr(quotedCol, key) {
    return `(JSON_EXTRACT(${quotedCol}, '$.${key}') + 0)`;
  },

  jsonTypeExpr(quotedCol, path, params) {
    return `JSON_TYPE(JSON_EXTRACT(${quotedCol}, ${this.placeholder(params, jsonPathSpec(path))}))`;
  },

  jsonPathExpr(quotedCol, path, _operand, params) {
    // MySQL JSON_EXTRACT returns JSON-encoded values; for strings that means
    // a wrapping `"…"`. Wrap with JSON_UNQUOTE so equality against a plain
    // string param works.
    //
    // The path is BOUND, not interpolated. It used to be escaped by hand and
    // the two escapes ran in the wrong order: `'` became `\'` and then the
    // second pass turned that into `\''`. MySQL reads `\'` as an escaped
    // quote, so the next `'` CLOSED the string and the rest of the path was
    // executed as SQL — a `where: { meta: { path: [...], eq: 1 } }` with a
    // user-supplied key was a full injection. A bound parameter cannot be
    // mis-escaped.
    return `JSON_UNQUOTE(JSON_EXTRACT(${quotedCol}, ${this.placeholder(params, jsonPathSpec(path))}))`;
  },

  geoWithinPolygonClause(quotedCol, field, multiPolygon, params) {
    const srid = field.geo?.srid ?? 4326;
    // MySQL geographic SRIDs use lat-first axis order — toGeoWKT handles it.
    const wkt = toGeoWKT(multiPolygon, isGeographicSrid(srid) ? 'lat-lng' : 'lng-lat');
    const pp = this.placeholder(params, wkt);
    return `ST_Within(${quotedCol}, ST_GeomFromText(${pp}, ${srid}))`;
  },
};
