import type { ObjectId } from 'mongodb';
import { mongo } from './bson';
import { FieldDef, ModelDef } from '../../schema/types';
import { bytesForStore, fromDriverBytes, isBytesInput } from '../../bytes';

// Coercion: bridges Prisma's app-side shape with Mongo's wire shape.
//
// Inbound  (app → db):  string ids → ObjectId, ISO/string dates → Date,
//                       `id` → `_id`, embedded subdocs recursed, defaults
//                       applied for create.
// Outbound (db → app):  ObjectId → string, `_id` → `id`, embedded subdocs
//                       recursed.
//
// The schema (per-model FieldDef map) drives every decision — no global
// hardcoded field-name lists.

const idStringToObjectId = (v: any): any => {
  if (v == null) return v;
  if (v instanceof mongo().ObjectId) return v;
  if (typeof v === 'string' && mongo().ObjectId.isValid(v)) return new (mongo().ObjectId)(v);
  return v;
};

const dateInToDate = (v: any): any => {
  if (v == null) return v;
  if (v instanceof Date) return v;
  if (typeof v === 'string' || typeof v === 'number') {
    const d = new Date(v);
    return isNaN(d.getTime()) ? v : d;
  }
  return v;
};

// Walks a value alongside its target FieldDef (when known) and coerces leaf
// scalars. For nested operator objects ($in/$gte/etc.) the same field's
// target type applies to the operator's payload.
export function coerceFieldValue(
  field: FieldDef | undefined,
  value: any,
  ctx?: { model?: string; name?: string },
): any {
  if (value == null || field == null) return value;

  // Binary is handled FIRST, before the operator-object walk below. A Buffer
  // is `typeof 'object'` and not an Array, so it would otherwise fall into
  // that branch and `Object.keys()` it — allocating one string key per byte,
  // i.e. a five-million-entry array for a 5 MB blob.
  if (field.kind === 'bytes') return coerceBytesValue(field, value, ctx);

  // Operator object — walk its payload but keep the same field context.
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof mongo().ObjectId)
  ) {
    const out: any = {};
    let isOp = false;
    for (const k of Object.keys(value)) {
      if (k.startsWith('$')) {
        isOp = true;
        const sub = value[k];
        if (Array.isArray(sub)) out[k] = sub.map((x) => coerceFieldValue(field, x));
        else out[k] = coerceFieldValue(field, sub);
      } else if (isOp) {
        out[k] = value[k];
      }
    }
    if (isOp) return out;
    // Otherwise let it fall through — could be an embed payload.
  }

  if (Array.isArray(value)) {
    return value.map((v) => coerceFieldValue(field, v));
  }

  switch (field.kind) {
    case 'id':
      // An app-supplied key is stored verbatim. Coercing it would turn
      // `"<orgId>:<series>"` into something else, or silently rewrite a
      // 24-hex natural key into an ObjectId and break every lookup.
      if (field.idType === 'string' || field.idType === 'uuidv7') return value;
      return idStringToObjectId(value);
    case 'objectId':
      return idStringToObjectId(value);
    case 'dateTime':
      return dateInToDate(value);
    case 'decimal':
      return toDecimal128(value, ctx);
    case 'embed':
    case 'embedMany': {
      // Recursively coerce embedded fields by their schema.
      const embed = field.embedOf?.();
      if (!embed) return value;
      if (field.kind === 'embedMany' && Array.isArray(value)) {
        return value.map((v) => coerceEmbed(v, embed.fields));
      }
      return coerceEmbed(value, embed.fields);
    }
    default:
      return value;
  }
}

// f.decimal() is stored as BSON Decimal128, so it sorts, compares and sums
// as a number. It used to be stored as the string it was given: orderBy and
// gt / lt compared text ('10' < '9') and _sum / $inc saw no number at all.
function toDecimal128(value: any, ctx?: { model?: string; name?: string }): any {
  if (typeof value === 'object' && value?._bsontype === 'Decimal128') return value;
  const text = typeof value === 'bigint' ? value.toString() : typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(text)) {
    throw new Error(`[forge] ${ctx?.model ?? '?'}.${ctx?.name ?? '?'} is a decimal; ${JSON.stringify(String(value))} is not a number.`);
  }
  return mongo().Decimal128.fromString(text.trim());
}

// A `bytes` value, or a filter operator carrying one ({ $in: [buf, buf] }).
// Operator payloads are recognised the same way the generic walk does it —
// a `$`-prefixed key — because the generic walk cannot be reached from here.
function coerceBytesValue(
  field: FieldDef,
  value: any,
  ctx?: { model?: string; name?: string },
): any {
  if (isBytesInput(value)) {
    return bytesForStore(ctx?.model ?? '?', ctx?.name ?? '?', field.maxBytes, value);
  }
  if (Array.isArray(value)) {
    return value.map((v) => coerceBytesValue(field, v, ctx));
  }
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value);
    if (keys.some((k) => k.startsWith('$'))) {
      const out: any = {};
      for (const k of keys) out[k] = coerceBytesValue(field, value[k], ctx);
      return out;
    }
  }
  // Not binary and not an operator — hand it to the shared type error so the
  // caller sees the field name instead of a BSON serialiser failure.
  return bytesForStore(ctx?.model ?? '?', ctx?.name ?? '?', field.maxBytes, value);
}

function coerceEmbed(value: any, fields: Record<string, FieldDef>): any {
  if (value == null || typeof value !== 'object') return value;
  const out: any = { ...value };
  for (const k of Object.keys(out)) {
    const f = fields[k];
    if (f) out[k] = coerceFieldValue(f, out[k], { name: k });
  }
  return out;
}

// `id` is the public name of `_id`. We accept `_id` defensively on input but
// always emit `_id` downstream, since that's the Mongo on-disk name.
export function appKeyToDbKey(key: string): string {
  return key === 'id' ? '_id' : key;
}

export function dbKeyToAppKey(key: string): string {
  return key === '_id' ? 'id' : key;
}

export function getFieldDef(
  model: ModelDef<any>,
  appKey: string,
): FieldDef | undefined {
  if (appKey === '_id') return model.fields['id'];
  return model.fields[appKey];
}

/**
 * Whether a column holds an ObjectId on disk: `f.objectId()`, or an `id` not
 * declared `idType: 'string'`.
 */
export function storesObjectId(field: FieldDef | undefined): boolean {
  return field?.kind === 'objectId' || (field?.kind === 'id' && field.idType !== 'string' && field.idType !== 'uuidv7');
}

/**
 * `expr` — an aggregation expression holding a value of column `from` — in
 * the stored type of column `to`, for a join that compares the two. A link
 * kept as text (`f.string()`) beside an ObjectId `id` is common, and a raw
 * `$eq` between them is never true: the cascade probe once read "no
 * children" off exactly that and skipped every onDelete rule, while
 * `include` (which coerces values app-side) worked on the same link. Equal
 * types come back unchanged, so the join can still use the index on `to`.
 */
export function joinKeyExpr(expr: string, from: FieldDef | undefined, to: FieldDef | undefined): unknown {
  const fromOid = storesObjectId(from);
  if (fromOid === storesObjectId(to)) return expr;
  return fromOid
    ? { $toString: expr }
    : { $convert: { input: expr, to: 'objectId', onError: null, onNull: null } };
}

export function applyCreateDefaults(model: ModelDef<any>, data: any): any {
  const out = { ...data };
  const entries = Object.entries(model.fields) as [string, FieldDef][];
  for (const [name, def] of entries) {
    if (out[name] !== undefined) continue;
    if (def.default) {
      if (def.default.kind === 'now') out[name] = new Date();
      else if (def.default.kind === 'autoId') out[name] = new (mongo().ObjectId)();
      else out[name] = def.default.value;
    }
    // else: optional and unset → leave field off the doc (Prisma parity).
  }
  return out;
}

export function applyUpdateTimestamps(model: ModelDef<any>, data: any): any {
  const out = { ...data };
  const entries = Object.entries(model.fields) as [string, FieldDef][];
  for (const [name, def] of entries) {
    if (def.updatedAt && out[name] === undefined) {
      out[name] = new Date();
    }
  }
  return out;
}

// Coerces every recognised field to its db-side type and renames `id` → `_id`.
export function coerceCreatePayload(model: ModelDef<any>, data: any): any {
  const withDefaults = applyCreateDefaults(model, data);
  const out: any = {};
  for (const k of Object.keys(withDefaults)) {
    const dbKey = appKeyToDbKey(k);
    const def = getFieldDef(model, k);
    out[dbKey] = coerceFieldValue(def, withDefaults[k], { model: model.collection, name: k });
  }
  return out;
}

export function decodeRow(model: ModelDef<any>, doc: any): any {
  if (doc == null) return doc;
  const out: any = {};
  for (const k of Object.keys(doc)) {
    const appKey = dbKeyToAppKey(k);
    const def = getFieldDef(model, appKey);
    out[appKey] = decodeValue(def, doc[k]);
  }
  return out;
}

function decodeValue(field: FieldDef | undefined, value: any): any {
  if (value == null) return value;
  // Before the ObjectId/array checks: BSON hands back a `Binary` wrapper,
  // which is neither, and which the app cannot use as a typed array.
  if (field?.kind === 'bytes') return fromDriverBytes(value);
  if (value instanceof mongo().ObjectId) return value.toString();
  if (field?.kind === 'decimal' && typeof value === 'object' && value._bsontype === 'Decimal128') return value.toString();
  if (Array.isArray(value)) return value.map((v) => decodeValue(field, v));
  if (field?.kind === 'embed' || field?.kind === 'embedMany') {
    const embed = field.embedOf?.();
    if (!embed) return value;
    if (Array.isArray(value)) {
      return value.map((v) => decodeEmbed(v, embed.fields));
    }
    return decodeEmbed(value, embed.fields);
  }
  return value;
}

function decodeEmbed(value: any, fields: Record<string, FieldDef>): any {
  if (value == null || typeof value !== 'object') return value;
  const out: any = {};
  for (const k of Object.keys(value)) {
    const def = fields[k];
    out[k] = decodeValue(def, value[k]);
  }
  return out;
}

// Extended-JSON coercion for aggregation pipelines + raw commands.
//
// Prisma's `aggregateRaw` and `$runCommandRaw` auto-converted MongoDB
// extended-JSON markers in the call payload — `{ $oid: '...' }` → ObjectId,
// `{ $date: '...' }` → Date. The native MongoDB driver doesn't, so any
// pipeline still using those markers needs a pre-pass.
//
// Walks the value recursively. ObjectIds and Dates are returned untouched.
// Marker objects (single-key `$oid` / `$date` with a string/number value)
// become native types. Mongo aggregation operators (`$match`, `$expr`,
// `$eq`, etc.) start with `$` too but have non-string values and multiple
// nested keys — they're not single-key strings, so they pass through.

export function coerceExtendedJSON<T>(value: T): T {
  if (value == null) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (
    typeof value === 'object' &&
    (value as any)._bsontype === 'ObjectId'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(coerceExtendedJSON) as unknown as T;
  }
  const obj: any = value;
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    const k = keys[0];
    if (k === '$oid' && typeof obj.$oid === 'string') {
      // ObjectId is loaded lazily via mongo() so SQL-only installs never need
      // the mongodb driver just to import forge.
      if (mongo().ObjectId.isValid(obj.$oid)) {
        return new (mongo().ObjectId)(obj.$oid) as unknown as T;
      }
    }
    if (k === '$date') {
      const v = obj.$date;
      const d = typeof v === 'string' || typeof v === 'number' ? new Date(v) : v;
      if (d instanceof Date && !isNaN(d.getTime())) return d as unknown as T;
    }
  }
  const out: any = {};
  for (const k of keys) out[k] = coerceExtendedJSON(obj[k]);
  return out;
}
