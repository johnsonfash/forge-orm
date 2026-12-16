// The SQL for a computed groupBy key, per dialect. Every value written into
// the text here was validated by the IR builder (unit from a fixed list, a
// zone matching /^[A-Za-z0-9_+\-/:]+$/ that Intl accepts, path parts of
// letters / digits / _, bin a finite number), so nothing is a parameter: the
// same expression has to appear in SELECT, GROUP BY and ORDER BY, and
// Postgres only matches them when the text is identical.

import type { Dialect } from '../postgres/dialect';
import { fixedOffsetMinutes, isComputedKey, type GroupKey, type GroupUnit } from '../../ir/group-keys';

export function groupKeySql(d: Dialect, col: string, k: GroupKey): string {
  if (!isComputedKey(k)) return col;
  if (k.unit) return truncSql(d, col, k.unit, k.timeZone ?? 'UTC', k.storedIn);
  const numeric = k.bin != null;
  const v = k.path ? jsonSql(d, col, k.path, numeric) : numeric ? asNumber(d, col) : col;
  return numeric ? binSql(d, v, k.bin!) : v;
}

function jsonPath(path: string[]): string {
  return '$' + path.map((p) => (/^\d+$/.test(p) ? `[${p}]` : `.${p}`)).join('');
}

function jsonSql(d: Dialect, col: string, path: string[], numeric: boolean): string {
  switch (d.name) {
    case 'postgres': return numeric ? `((${col} #>> '{${path.join(',')}}')::double precision)` : `(${col} #> '{${path.join(',')}}')`;
    case 'mysql':    return numeric ? `(JSON_EXTRACT(${col}, '${jsonPath(path)}') + 0)` : `JSON_EXTRACT(${col}, '${jsonPath(path)}')`;
    case 'sqlite':   return numeric ? `CAST(json_extract(${col}, '${jsonPath(path)}') AS REAL)` : `json_extract(${col}, '${jsonPath(path)}')`;
    case 'duckdb':   return numeric ? `CAST(json_extract_string(${col}, '${jsonPath(path)}') AS DOUBLE)` : `json_extract(${col}, '${jsonPath(path)}')`;
    case 'mssql':    return numeric ? `CAST(JSON_VALUE(${col}, '${jsonPath(path)}') AS FLOAT)` : `JSON_VALUE(${col}, '${jsonPath(path)}')`;
  }
}

function asNumber(d: Dialect, col: string): string {
  switch (d.name) {
    case 'postgres': return `(${col})::double precision`;
    case 'mysql':    return `(${col} + 0)`;
    case 'sqlite':   return `CAST(${col} AS REAL)`;
    case 'duckdb':   return `CAST(${col} AS DOUBLE)`;
    case 'mssql':    return `CAST(${col} AS FLOAT)`;
  }
}

function binSql(d: Dialect, v: string, bin: number): string {
  const b = String(bin);
  // Not every SQLite build has FLOOR(); this is floor for doubles.
  if (d.name === 'sqlite') return `((CAST(${v} / ${b} AS INTEGER) - (${v} / ${b} < CAST(${v} / ${b} AS INTEGER))) * ${b})`;
  return `(FLOOR(${v} / ${b}) * ${b})`;
}

function offsetText(mins: number): string {
  const a = Math.abs(mins);
  return `${mins < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

function noZoneDatabase(d: string, tz: string): Error {
  return new Error(
    `[forge:${d}] groupBy with timeZone '${tz}': ${d === 'sqlite' ? 'SQLite' : 'SQL Server'} has no IANA time zone database. ` +
    `Use 'UTC' or a fixed offset like '+01:00'.`,
  );
}

function truncSql(d: Dialect, col: string, unit: GroupUnit, tz: string, storedIn?: string): string {
  const off = fixedOffsetMinutes(tz);
  switch (d.name) {
    case 'postgres': {
      if (off === undefined) return `(date_trunc('${unit}', ${col} AT TIME ZONE '${tz}') AT TIME ZONE '${tz}')`;
      // A numeric zone in AT TIME ZONE is POSIX (east is negative); add the offset instead.
      const shift = off ? ` + INTERVAL '${off} minutes'` : '';
      const back = off ? ` - INTERVAL '${off} minutes'` : '';
      return `((date_trunc('${unit}', (${col} AT TIME ZONE 'UTC')${shift})${back}) AT TIME ZONE 'UTC')`;
    }
    case 'duckdb': {
      if (off === undefined) return `timezone('${tz}', date_trunc('${unit}', timezone('${tz}', ${col})))`;
      const shift = off ? ` + INTERVAL ${off} MINUTE` : '';
      const back = off ? ` - INTERVAL ${off} MINUTE` : '';
      return `timezone('UTC', date_trunc('${unit}', timezone('UTC', ${col})${shift})${back})`;
    }
    case 'mysql': {
      const stored = storedIn ?? 'UTC';
      const local = mysqlShift(col, stored, tz);
      return mysqlShift(mysqlTrunc(local, unit), tz, stored);
    }
    case 'sqlite': {
      if (off === undefined) throw noZoneDatabase('sqlite', tz);
      const mod = off ? `, '${off > 0 ? '+' : '-'}${Math.abs(off)} minutes'` : '';
      const back = off ? `, '${off > 0 ? '-' : '+'}${Math.abs(off)} minutes'` : '';
      const t = {
        minute: `strftime('%Y-%m-%d %H:%M:00', ${col}${mod})`,
        hour:   `strftime('%Y-%m-%d %H:00:00', ${col}${mod})`,
        day:    `date(${col}${mod})`,
        week:   `date(${col}${mod}, 'weekday 0', '-6 days')`,
        month:  `date(${col}${mod}, 'start of month')`,
        year:   `date(${col}${mod}, 'start of year')`,
      }[unit];
      return `strftime('%Y-%m-%dT%H:%M:%fZ', ${t}${back})`;
    }
    case 'mssql': {
      if (off === undefined) throw noZoneDatabase('mssql', tz);
      const o = offsetText(off);
      const x = `CAST(SWITCHOFFSET(${col}, '${o}') AS DATETIME2)`;
      const t = unit === 'week'
        ? `DATEADD(week, DATEDIFF(week, 0, DATEADD(day, -1, ${x})), 0)`
        : `DATEADD(${unit}, DATEDIFF(${unit}, 0, ${x}), 0)`;
      return `TODATETIMEOFFSET(${t}, '${o}')`;
    }
  }
}

function mysqlZone(tz: string): string {
  const off = fixedOffsetMinutes(tz);
  return off === undefined ? tz : offsetText(off);
}

function mysqlShift(x: string, from: string, to: string): string {
  const a = fixedOffsetMinutes(from), b = fixedOffsetMinutes(to);
  if (a !== undefined && b !== undefined) return a === b ? x : `DATE_ADD(${x}, INTERVAL ${b - a} MINUTE)`;
  return `CONVERT_TZ(${x}, '${mysqlZone(from)}', '${mysqlZone(to)}')`;
}

function mysqlTrunc(x: string, unit: GroupUnit): string {
  switch (unit) {
    case 'minute': return `CAST(DATE_FORMAT(${x}, '%Y-%m-%d %H:%i:00') AS DATETIME)`;
    case 'hour':   return `CAST(DATE_FORMAT(${x}, '%Y-%m-%d %H:00:00') AS DATETIME)`;
    case 'day':    return `CAST(DATE(${x}) AS DATETIME)`;
    case 'week':   return `CAST(DATE_SUB(DATE(${x}), INTERVAL WEEKDAY(${x}) DAY) AS DATETIME)`;
    case 'month':  return `CAST(DATE_FORMAT(${x}, '%Y-%m-01') AS DATETIME)`;
    case 'year':   return `CAST(DATE_FORMAT(${x}, '%Y-01-01') AS DATETIME)`;
  }
}
