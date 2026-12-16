import { checkFieldValue, toDateValue } from './value-check';
import type { ModelDef } from '../../schema/types';
import type { UpdateNode } from '../types';
import { isBytesInput } from '../../bytes';
import { isSqlFragment } from '../../raw-sql';

// Build the UPDATE half of an UpdateNode IR (set/increment/multiply/push/unset
// fragments) from a Prisma-shape `data` object.
//
// INVARIANT: the wrapper splits nested writes BEFORE the IR is built, so by the
// time we see `data` it contains only scalar fields and owning-side FK
// assignments — relation FK rewrites are NOT done here.

export interface UpdateDataFragment {
  set?: Record<string, any>;
  increment?: Record<string, number | bigint>;
  multiply?: Record<string, number | bigint>;
  divide?: Record<string, number | bigint>;
  /** Clamp upwards: write the value only when it exceeds what is stored. Numbers and dates. */
  max?: Record<string, number | bigint | Date>;
  /** Clamp downwards. Numbers and dates. */
  min?: Record<string, number | bigint | Date>;
  push?: Record<string, any>;
  /** `push: { each, slice }` — keep the first (n > 0) or last (n < 0) n after appending. */
  pushSlice?: Record<string, number>;
  /** Patch the list items that match `where` with `data`. */
  updateWhere?: Record<string, { where: Record<string, any>; data: Record<string, any> }>;
  /** Append only when the value is not already in the array. */
  addToSet?: Record<string, any>;
  /** Remove every occurrence of the value from the array. */
  pull?: Record<string, any>;
  unset?: string[];
}

const UPDATE_OPS = [
  'set', 'increment', 'decrement', 'multiply', 'divide', 'max', 'min',
  'push', 'addToSet', 'pull', 'updateWhere', 'unset',
] as const;
const NUMERIC_OPS = new Set(['increment', 'decrement', 'multiply', 'divide', 'max', 'min']);
// Ops that only mean something on a list column.
const ARRAY_OPS = new Set(['push', 'addToSet', 'pull', 'updateWhere']);
const ARRAY_KINDS = new Set(['stringArray', 'intArray', 'embedMany', 'json']);

// Kinds whose values are never plain objects, so an object in update data
// must be an operator object. json / embed / arrays / geoPoint / vector take
// object (or array) values directly and are exempt.
const SCALAR_KINDS = new Set([
  'id', 'objectId', 'string', 'text', 'int', 'float', 'decimal',
  'uuid', 'bigint', 'bool', 'dateTime', 'enum', 'bytes',
]);
const NUMERIC_KINDS = new Set(['int', 'float', 'decimal', 'bigint']);

export function buildUpdateData(model: ModelDef<any>, data: any): UpdateDataFragment {
  const out: UpdateDataFragment = {};
  if (!data || typeof data !== 'object') return out;
  for (const key of Object.keys(data)) {
    const v = data[key];
    if (v === undefined) continue;

    // Atomic op forms: { x: { set | increment | decrement | multiply | divide | push | unset } }
    if (
      v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) &&
      // A typed array is an object, and `Uint8Array.prototype.set` EXISTS —
      // so `'set' in v` was true for every `f.bytes()` value and the IR took
      // the operator branch, storing the `set` METHOD as the column value.
      // The driver then rejected it ("can only bind numbers, strings,
      // bigints, buffers, and null"), so a plain bytes assignment through
      // `update` could not work at all.
      !isBytesInput(v) && !isSqlFragment(v) &&
      (v as any)._bsontype === undefined && (v as any).__forge === undefined
    ) {
      const kind = (model.fields?.[key] as any)?.kind;
      const scalar = kind !== undefined && SCALAR_KINDS.has(kind);
      const opKeys = UPDATE_OPS.filter((op) => op in v);
      // On a column that takes object values (json, embed, lists) an object
      // is an operator only when it is exactly one operator key; anything
      // else is the value itself. `{ min: 1, max: 10 }` stored into a json
      // column used to run as a clamp and write 10.
      if (!scalar && !(opKeys.length === 1 && Object.keys(v).length === 1)) {
        (out.set ??= {})[key] = v;
        continue;
      }
      // Prisma: an operator given `undefined` is no change at all. `{ set:
      // undefined }` used to write NULL, `{ increment: undefined }` NaN.
      if (opKeys.length === 1 && Object.keys(v).length === 1 && v[opKeys[0]] === undefined) continue;

      if (scalar) {
        // On a scalar column an object value can only mean an operator, so
        // hold it to that. The old behaviour wrote unrecognised objects
        // straight through $set — a typo like { incrment: 5 } replaced an
        // int with the object `{ incrment: 5 }`. Silent data corruption.
        const strayKeys = Object.keys(v).filter((k) => !(UPDATE_OPS as readonly string[]).includes(k));
        if (opKeys.length === 0 || strayKeys.length > 0) {
          throw new Error(
            `[forge] invalid update for '${model.collection}.${key}': object ` +
            `{ ${Object.keys(v).join(', ')} } is not a valid operator form for a ` +
            `${kind} column. Use one of: ${UPDATE_OPS.join(', ')} — or assign the value directly.`,
          );
        }
        if (opKeys.length > 1) {
          throw new Error(
            `[forge] ambiguous update for '${model.collection}.${key}': ` +
            `{ ${opKeys.join(', ')} } — use exactly one operator per field.`,
          );
        }
        const op = opKeys[0];
        // max / min also clamp a date: `lastReadAt: { max: at }` moves a
        // watermark forward and never back, in the write itself (F6).
        if (NUMERIC_OPS.has(op) && !NUMERIC_KINDS.has(kind) && !(kind === 'dateTime' && (op === 'max' || op === 'min'))) {
          throw new Error(
            `[forge] '${op}' is only valid on numeric columns — ` +
            `'${model.collection}.${key}' is ${kind}.`,
          );
        }
      }

      // An array op on a scalar column is always a mistake, and the scalar
      // guard above cannot catch it (push/addToSet/pull ARE valid operators,
      // just not for this column).
      const arrayOpUsed = (Array.from(ARRAY_OPS) as string[]).find((op) => op in v);
      if (arrayOpUsed && kind !== undefined && !ARRAY_KINDS.has(kind)) {
        throw new Error(
          `[forge] '${arrayOpUsed}' is only valid on list columns — ` +
          `'${model.collection}.${key}' is ${kind}.`,
        );
      }

      if ('set' in v) {
        (out.set ??= {})[key] = v.set;
        continue;
      }
      if ('increment' in v) {
        (out.increment ??= {})[key] = numOperand(model, key, kind, 'increment', v.increment);
        continue;
      }
      if ('decrement' in v) {
        const d = numOperand(model, key, kind, 'decrement', v.decrement);
        (out.increment ??= {})[key] = -d;
        continue;
      }
      if ('multiply' in v) {
        (out.multiply ??= {})[key] = numOperand(model, key, kind, 'multiply', v.multiply);
        continue;
      }
      if ('divide' in v) {
        // Carried as its own op. Folding it into `multiply: 1/x` here — as
        // this did before 2.18.0 — threw the division away before any
        // adapter could see it: `divide: 3` became `* 0.3333333333333333`,
        // so an exact `decimal` money column drifted on every update and an
        // `int` column rounded. Every SQL dialect divides natively; Mongo
        // gets a real $divide via a pipeline update.
        const by = numOperand(model, key, kind, 'divide', v.divide);
        if (by === 0 || by === BigInt(0)) {
          throw new Error(`[forge] update.${key}.divide: cannot divide by zero`);
        }
        (out.divide ??= {})[key] = by;
        continue;
      }
      if ('max' in v) {
        (out.max ??= {})[key] = kind === 'dateTime' ? dateOperand(model, key, 'max', v.max) : numOperand(model, key, kind, 'max', v.max);
        continue;
      }
      if ('min' in v) {
        (out.min ??= {})[key] = kind === 'dateTime' ? dateOperand(model, key, 'min', v.min) : numOperand(model, key, kind, 'min', v.min);
        continue;
      }
      if ('push' in v) {
        const p = v.push;
        // `{ each: [...], slice?: n }` — several items, and optionally keep
        // only the first / last n. A bare list means its items too.
        if (isEachForm(p)) {
          (out.push ??= {})[key] = p.each;
          if (p.slice !== undefined) {
            if (!Number.isInteger(p.slice)) {
              throw new Error(`[forge] update.${key}.push.slice must be an integer, got ${String(p.slice)}`);
            }
            (out.pushSlice ??= {})[key] = p.slice;
          }
        } else {
          (out.push ??= {})[key] = p;
        }
        continue;
      }
      if ('updateWhere' in v) {
        const u = v.updateWhere;
        if (!u || typeof u !== 'object' || !u.data || typeof u.data !== 'object') {
          throw new Error(`[forge] update.${key}.updateWhere needs { where, data }`);
        }
        (out.updateWhere ??= {})[key] = { where: u.where ?? {}, data: u.data };
        continue;
      }
      if ('addToSet' in v) {
        (out.addToSet ??= {})[key] = v.addToSet;
        continue;
      }
      if ('pull' in v) {
        (out.pull ??= {})[key] = v.pull;
        continue;
      }
      if ('unset' in v) {
        if (v.unset === true) (out.unset ??= []).push(key);
        else if (v.unset !== false) throw new Error(`[forge] update.${key}.unset must be true or false.`);
        continue;
      }
    }

    // Bare assignment (covers value === null too, used to clear an FK).
    (out.set ??= {})[key] = v;
  }
  for (const [k, v] of Object.entries(out.set ?? {})) {
    checkFieldValue(model, k, v);
    out.set![k] = toDateValue(model, k, v);
  }
  return out;
}

/**
 * The operand of a numeric update op. A bigint column keeps it a bigint (a
 * Number() conversion rounded past 2^53); an int column takes integers only,
 * as in Prisma; anything that is not a finite number throws instead of
 * writing NaN / NULL.
 */
function numOperand(model: ModelDef<any>, key: string, kind: string | undefined, op: string, raw: unknown): number | bigint {
  const where = `'${model.collection}.${key}'`;
  if (kind === 'bigint') {
    if (typeof raw === 'bigint') return raw;
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) return BigInt(raw);
    if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return BigInt(raw.trim());
    throw new Error(`[forge] update ${where}.${op} needs an integer (number, bigint or digit string), got ${String(raw)}.`);
  }
  const n = typeof raw === 'number' ? raw
    : typeof raw === 'bigint' ? Number(raw)
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw)
    : NaN;
  if (!Number.isFinite(n)) {
    throw new Error(`[forge] update ${where}.${op} needs a finite number, got ${typeof raw === 'string' ? JSON.stringify(raw) : String(raw)}.`);
  }
  if (kind === 'int' && !Number.isInteger(n)) {
    throw new Error(`[forge] update ${where}.${op} needs an integer for an int column, got ${n}.`);
  }
  return n;
}

/** The operand of max / min on a dateTime column: a Date or an ISO string. */
function dateOperand(model: ModelDef<any>, key: string, op: string, raw: unknown): Date {
  const d = toDateValue(model, key, raw);
  if (!(d instanceof Date)) {
    throw new Error(`[forge] update '${model.collection}.${key}'.${op} needs a date, got ${String(raw)}.`);
  }
  return d;
}

/** `push: { each: [...], slice? }` — an object holding only those keys, `each` a list. */
function isEachForm(p: unknown): p is { each: unknown[]; slice?: number } {
  if (!p || typeof p !== 'object' || Array.isArray(p) || !Array.isArray((p as any).each)) return false;
  return Object.keys(p).every((k) => k === 'each' || k === 'slice');
}
