// Several compiled statements as ONE: the building blocks behind updateEach
// (F2), $pipeline (F7) and findManyAndCount (F8) on Postgres.
//
// Each statement is compiled on its own, numbering its placeholders from $1.
// Joined into one statement they must not collide, so every statement after
// the first has its placeholders moved up by the number of values before it.

/**
 * Move every `$n` placeholder in `sql` up by `offset`, leaving text inside
 * single-quoted literals and double-quoted identifiers alone.
 */
export function shiftPlaceholders(sql: string, offset: number): string {
  if (offset === 0) return sql;
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      // A doubled quote inside is an escaped quote, not the end.
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) break;
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '$' && sql[i + 1] >= '0' && sql[i + 1] <= '9' && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? '')) {
      let j = i + 1;
      while (j < sql.length && sql[j] >= '0' && sql[j] <= '9') j++;
      out += `$${Number(sql.slice(i + 1, j)) + offset}`;
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Statements to join: each one's SQL renumbered after the ones before it, and every value in order. */
export function joinStatements(parts: ReadonlyArray<{ sql: string; params: unknown[] }>): { sqls: string[]; params: unknown[] } {
  const params: unknown[] = [];
  const sqls: string[] = [];
  for (const p of parts) {
    sqls.push(shiftPlaceholders(p.sql, params.length));
    params.push(...p.params);
  }
  return { sqls, params };
}

/**
 * The most values one joined statement carries. Postgres takes 65,535; the
 * rest of the headroom is for the statements that add their own.
 */
export const MAX_JOINED_PARAMS = 30_000;
