// JSON-null markers — same role as Prisma's `Prisma.DbNull` / `JsonNull` / `AnyNull`.
//
// Background: SQL JSON columns distinguish between "the column itself is SQL
// NULL" and "the JSON value stored in the column is the JSON `null` literal."
// These markers let callers be explicit about which one they mean.
//
//   db.user.update({ where, data: { settings: ForgeDbNull   } })  → settings = NULL
//   db.user.update({ where, data: { settings: ForgeJsonNull } })  → settings = 'null'::jsonb
//
// For Mongo, `JsonNull` and `DbNull` collapse to `null` (no distinction). The
// markers still serialise correctly, so call sites stay portable across
// adapters.

// Branded by a symbol key so a parsed request body like {"__forge":"DbNull"}
// is never mistaken for a marker.
const MARK = Symbol.for('forge.null.marker');
function marker<K extends string>(kind: K): { readonly __forge: K } {
  const m = { __forge: kind };
  Object.defineProperty(m, MARK, { value: true });
  return Object.freeze(m);
}

export const ForgeDbNull   = marker('DbNull');
export const ForgeJsonNull = marker('JsonNull');
export const ForgeAnyNull  = marker('AnyNull');

export type ForgeDbNull   = typeof ForgeDbNull;
export type ForgeJsonNull = typeof ForgeJsonNull;
export type ForgeAnyNull  = typeof ForgeAnyNull;

export function isForgeNullMarker(v: unknown): v is ForgeDbNull | ForgeJsonNull | ForgeAnyNull {
  return !!v && typeof v === 'object' && (v as any)[MARK] === true;
}
