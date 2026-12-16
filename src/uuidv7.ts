/**
 * UUIDv7 (RFC 9562 §5.7), minted app-side.
 *
 * Layout, 128 bits:
 *
 *   48 bits  unix_ts_ms  milliseconds since the epoch, big-endian
 *    4 bits  version     0b0111
 *   12 bits  rand_a      here: a per-millisecond counter (RFC 9562 §6.2, method 1)
 *    2 bits  variant     0b10
 *   62 bits  rand_b      fresh random every id
 *
 * Why it is a good primary key on SQL:
 *
 *   • It SORTS BY TIME, both as text and as Postgres' native `uuid` (which
 *     compares bytewise). `orderBy: { id: 'desc' }` means newest first, and
 *     btree inserts land on the right-hand edge instead of splitting pages
 *     all over the index the way a random v4 does.
 *   • It is 16 bytes in a native `uuid` column, not ~25 for 24-char text.
 *   • It is minted before the insert, so nested and batched writes know
 *     their ids without a round trip.
 *   • It is not enumerable (unlike a serial), which matters for ids that
 *     end up in public URLs.
 *
 * MONOTONIC WITHIN A PROCESS. Two ids minted in the same millisecond come
 * out in the order they were minted: `rand_a` starts at a random point in
 * its lower half on each new millisecond and counts up. If it runs out
 * (over ~2,048 ids in one millisecond) or the clock steps backwards, the
 * timestamp is advanced by one millisecond rather than going back — the
 * id stays monotonic and the embedded time is off by at most that much.
 *
 * Web Crypto, not `node:crypto`, for the same reason as `object-id.ts`:
 * this module is loaded by the browser (IndexedDB) build too.
 */

function fillRandom(out: Uint8Array): void {
  const webcrypto = (globalThis as { crypto?: Crypto }).crypto;
  if (webcrypto?.getRandomValues) {
    webcrypto.getRandomValues(out);
    return;
  }
  for (let i = 0; i < out.length; i += 1) out[i] = Math.floor(Math.random() * 256);
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

let lastMs = -1;
let seq = 0; // the 12-bit rand_a counter
const rnd = new Uint8Array(10);

function freshSeq(): number {
  const b = new Uint8Array(2);
  fillRandom(b);
  // Lower half of the 12-bit space, so at least 2,048 increments fit
  // before the millisecond has to be borrowed.
  return ((b[0]! << 8) | b[1]!) & 0x7ff;
}

/** A new UUIDv7, lowercase with dashes. `now` is for tests. */
export function uuidv7(now: number = Date.now()): string {
  let ms = Math.floor(now);
  if (ms > lastMs) {
    lastMs = ms;
    seq = freshSeq();
  } else {
    // Same millisecond, or the clock went backwards: keep counting.
    seq += 1;
    if (seq > 0xfff) {
      lastMs += 1;
      seq = freshSeq();
    }
    ms = lastMs;
  }
  fillRandom(rnd);
  const b = new Uint8Array(16);
  // 48-bit timestamp. `ms / 2**8` etc. instead of shifts: JS shifts are 32-bit.
  b[0] = Math.floor(ms / 0x10000000000) & 0xff;
  b[1] = Math.floor(ms / 0x100000000) & 0xff;
  b[2] = (ms >>> 24) & 0xff;
  b[3] = (ms >>> 16) & 0xff;
  b[4] = (ms >>> 8) & 0xff;
  b[5] = ms & 0xff;
  b[6] = 0x70 | ((seq >>> 8) & 0x0f);
  b[7] = seq & 0xff;
  b[8] = 0x80 | (rnd[0]! & 0x3f);
  for (let i = 9; i < 16; i += 1) b[i] = rnd[i - 8]!;
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
    out += HEX[b[i]!];
  }
  return out;
}

/** Any RFC 9562 UUID (any version), with dashes, either case. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID of version 7 specifically. */
export const UUIDV7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The creation time carried in a UUIDv7's first 48 bits, or `null` when
 * `id` is not a v7 UUID. The v7 counterpart of reading an ObjectId's
 * leading four bytes.
 */
export function uuidv7Time(id: string): Date | null {
  if (typeof id !== 'string' || !UUIDV7_PATTERN.test(id)) return null;
  const hex = id.slice(0, 8) + id.slice(9, 13);
  return new Date(parseInt(hex, 16));
}
