// take / skip must be whole numbers, zero or more. Anything else used to
// differ by database: take 0 returned every row on MongoDB and IndexedDB,
// a negative take was "no limit" on SQLite and a batch size on MongoDB, NaN
// was no limit, and skip without take was a syntax error on SQLite / MySQL.

export function pageArg(what: 'take' | 'skip', v: unknown, where = ''): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    const hint = what === 'take' && typeof v === 'number' && v < 0
      ? ' A negative take (paging backwards) is not supported: reverse the orderBy and the result instead.'
      : '';
    throw new Error(`[forge] ${where}${what} must be a whole number, 0 or more; got ${typeof v === 'string' ? JSON.stringify(v) : String(v)}.${hint}`);
  }
  return v;
}

/**
 * Unknown keys in a call's arguments throw. A typo used to be dropped
 * without a word: `updateMany({ wehre, data })` updated every row, and
 * `deleteMany({ where, limit: 1 })` deleted every match.
 */
export function assertKnownArgs(what: string, args: unknown, allowed: readonly string[]): void {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  for (const k of Object.keys(args)) {
    if ((args as Record<string, unknown>)[k] === undefined) continue;
    if (!allowed.includes(k)) {
      throw new Error(`[forge] ${what}: unknown argument '${k}'. Allowed: ${allowed.join(', ')}.`);
    }
  }
}

export const FIND_ARGS = ['where', 'select', 'include', 'omit', 'orderBy', 'take', 'limit', 'skip', 'offset', 'cursor', 'distinct', 'lock'] as const;
export const INCLUDE_ARGS = ['where', 'select', 'include', 'omit', 'orderBy', 'take', 'limit', 'skip', 'offset', 'cursor', 'distinct'] as const;
