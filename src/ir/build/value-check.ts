// A written value must fit its column, on every database. Each one used to
// decide for itself: `ok: 'false'` was stored as TRUE on SQLite and MySQL
// (a non-empty string), as the string 'false' on MongoDB and IndexedDB, and
// as FALSE on Postgres; `n: '12abc'` was stored as text on SQLite, MongoDB
// and IndexedDB; `n: 1.9` became 2 on MySQL / DuckDB and stayed 1.9 on
// MongoDB; an unknown enum value and a missing required field were refused
// by the SQL databases' constraints and stored by MongoDB and IndexedDB.
// Prisma refuses all of these before the query; so does forge now.

import type { FieldDef, ModelDef } from '../../schema/types';
import { DbKnownError } from '../../adapters/mongo/errors';
import { isSqlFragment } from '../../raw-sql';

const INT32 = 2 ** 31;
const LIST_KINDS = new Set(['embedMany', 'stringArray', 'intArray']);

export function checkFieldValue(model: ModelDef<any>, key: string, v: unknown): void {
  const fd = model.fields?.[key] as FieldDef | undefined;
  if (!fd || v === undefined || isSqlFragment(v)) return;
  const where = `'${model.collection}.${key}'`;
  if (v === null) {
    // Codes as the SQL constraints gave them, so a catch on them still works.
    if (!fd.optional && fd.kind !== 'id') throw new DbKnownError('P2011', `[forge] ${where} is required; null is not allowed.`, { field: key });
    return;
  }
  switch (fd.kind) {
    case 'bool':
      if (typeof v !== 'boolean') throw new Error(`[forge] ${where} takes true or false, got ${JSON.stringify(v)}.`);
      return;
    case 'int':
      if (typeof v === 'bigint') v = Number(v);
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`[forge] ${where} takes a whole number, got ${JSON.stringify(v)}.`);
      if ((v as number) < -INT32 || (v as number) >= INT32) throw new Error(`[forge] ${where} is a 32-bit int; ${String(v)} is out of range (use f.bigint()).`);
      return;
    case 'float':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`[forge] ${where} takes a finite number, got ${JSON.stringify(v)}.`);
      return;
    case 'bigint':
      if (typeof v === 'bigint') return;
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new Error(`[forge] ${where} takes a bigint or a safe whole number, got ${String(v)}.`);
      return;
    case 'enum':
      if (fd.enumValues && !fd.enumValues.includes(v as string)) {
        throw new DbKnownError('P2004', `[forge] ${where}: ${JSON.stringify(v)} is not one of ${fd.enumValues.map((e) => `'${e}'`).join(', ')}.`, { field: key });
      }
      return;
  }
}

/** A row to insert: every value fits, and every required field is there. */
export function checkCreateRow(model: ModelDef<any>, row: Record<string, unknown>): void {
  for (const k of Object.keys(row)) checkFieldValue(model, k, row[k]);
  for (const [k, fd] of Object.entries(model.fields ?? {}) as Array<[string, FieldDef]>) {
    // Lists start empty when not given, as in Prisma.
    if (fd.optional || fd.default || fd.updatedAt || fd.kind === 'id' || LIST_KINDS.has(fd.kind)) continue;
    if (row[k] === undefined) {
      throw new DbKnownError('P2011', `[forge] create on '${model.collection}': '${k}' is required and has no default.`, { field: k });
    }
  }
}

/**
 * A dateTime value as a Date. A string is parsed (an ISO date-only string is
 * UTC midnight, as JavaScript reads it); an Invalid Date, an unparseable
 * string or a number throws. Each database used to take the raw value its
 * own way: SQLite compared the text (`'…00Z'` sorted before `'…00.123Z'`),
 * Postgres / MySQL / DuckDB read a date-only string in the session time
 * zone, and MongoDB stored an Invalid Date (or the number 0) as 1970.
 */
export function toDateValue(model: ModelDef<any>, key: string, v: unknown): unknown {
  const fd = model.fields?.[key] as FieldDef | undefined;
  if (fd?.kind !== 'dateTime' || v == null) return v;
  const where = `'${model.collection}.${key}'`;
  if (Object.prototype.toString.call(v) === '[object Date]') {
    if (Number.isNaN((v as Date).getTime())) throw new Error(`[forge] ${where}: Invalid Date.`);
    return v;
  }
  if (typeof v === 'string') {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error(`[forge] ${where}: ${JSON.stringify(v)} is not a date.`);
    return d;
  }
  if (typeof v === 'object') return v; // an operator / marker object; checked elsewhere
  throw new Error(`[forge] ${where} takes a Date or an ISO date string, got ${typeof v} ${String(v)}.`);
}

/** The same for every dateTime value of a row; returns a new row. */
export function withDateValues(model: ModelDef<any>, row: Record<string, unknown>): Record<string, unknown> {
  let out = row;
  for (const k of Object.keys(row)) {
    const v = toDateValue(model, k, row[k]);
    if (v !== row[k]) { if (out === row) out = { ...row }; out[k] = v; }
  }
  return out;
}
