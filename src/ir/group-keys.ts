// What a groupBy groups on: a column, or a value computed from one.
//
//   by: ['country']                                              a column
//   by: [{ as: 'day',  field: 'createdAt', unit: 'day', timeZone: 'Africa/Lagos' }]
//   by: [{ as: 'area', field: 'pickup.area' }]                   inside a json column
//   by: [{ as: 'lat',  field: 'pickup.lat', bin: 0.01 }]         floor(x / 0.01) * 0.01
//
// The result row carries each key under its `as` name.

import type { GroupByNode } from './types';

export type GroupUnit = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';
export const GROUP_UNITS: readonly GroupUnit[] = ['minute', 'hour', 'day', 'week', 'month', 'year'];

export interface GroupKeySpec {
  as: string;
  /** A column, or `column.path.inside` a json / embed column. */
  field: string;
  /** Truncate a date to the start of this unit (weeks start on Monday). */
  unit?: GroupUnit;
  /** IANA zone or a fixed offset like '+01:00' for `unit`. Default UTC. */
  timeZone?: string;
  /** Bucket a number: floor(value / bin) * bin. */
  bin?: number;
  /** Set by the MySQL executor: the zone its DATETIME values are written in. */
  storedIn?: string;
}

export interface GroupKey {
  as: string;
  /** The column. */
  column: string;
  /** Path inside a json / embed column, when `field` was dotted. */
  path?: string[];
  unit?: GroupUnit;
  timeZone?: string;
  bin?: number;
  storedIn?: string;
}

export type GroupByEntry = string | GroupKeySpec;

export function groupKeys(node: Pick<GroupByNode, 'by'>): GroupKey[] {
  return (node.by as GroupByEntry[]).map((b) => {
    if (typeof b === 'string') return { as: b, column: b };
    const [column, ...path] = b.field.split('.');
    return {
      as: b.as,
      column,
      ...(path.length ? { path } : {}),
      ...(b.unit ? { unit: b.unit, timeZone: b.timeZone ?? 'UTC' } : {}),
      ...(b.bin != null ? { bin: b.bin } : {}),
      ...(b.storedIn ? { storedIn: b.storedIn } : {}),
    };
  });
}

export function isComputedKey(k: GroupKey): boolean {
  return !!(k.path || k.unit || k.bin != null);
}

/** Fixed offset in minutes for 'UTC', 'Z', '+01:00', '-0530'; undefined for a named zone. */
export function fixedOffsetMinutes(tz: string): number | undefined {
  if (/^(utc|gmt|z)$/i.test(tz)) return 0;
  const m = tz.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return undefined;
  const mins = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -mins : mins;
}

// ─── in JavaScript (IndexedDB, and the reference the SQL forms must match) ──

function wallClock(d: Date, tz: string): { y: number; mo: number; d: number; h: number; mi: number; offsetMin: number } {
  const fixed = fixedOffsetMinutes(tz);
  if (fixed !== undefined) {
    const t = new Date(d.getTime() + fixed * 60_000);
    return { y: t.getUTCFullYear(), mo: t.getUTCMonth(), d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes(), offsetMin: fixed };
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  const offsetMin = Math.round((wall - (d.getTime() - d.getUTCSeconds() * 1000 - d.getUTCMilliseconds())) / 60_000);
  return { y: get('year'), mo: get('month') - 1, d: get('day'), h: get('hour'), mi: get('minute'), offsetMin };
}

/** The instant the `unit` containing `d` starts, in zone `tz`. */
export function truncateDate(d: Date, unit: GroupUnit, tz: string): Date {
  const w = wallClock(d, tz);
  let y = w.y, mo = w.mo, day = w.d, h = w.h, mi = w.mi;
  if (unit !== 'minute') mi = 0;
  if (unit !== 'minute' && unit !== 'hour') h = 0;
  if (unit === 'week') {
    const dow = (new Date(Date.UTC(y, mo, day)).getUTCDay() + 6) % 7; // Monday = 0
    const start = new Date(Date.UTC(y, mo, day - dow));
    y = start.getUTCFullYear(); mo = start.getUTCMonth(); day = start.getUTCDate();
  }
  if (unit === 'month' || unit === 'year') day = 1;
  if (unit === 'year') mo = 0;
  const wall = Date.UTC(y, mo, day, h, mi);
  if (fixedOffsetMinutes(tz) !== undefined) return new Date(wall - w.offsetMin * 60_000);
  // The zone's offset at the bucket start can differ from the row's (DST).
  let guess = wall - w.offsetMin * 60_000;
  for (let i = 0; i < 2; i++) {
    const g = wallClock(new Date(guess), tz);
    const back = Date.UTC(g.y, g.mo, g.d, g.h, g.mi);
    if (back === wall) break;
    guess += wall - back;
  }
  return new Date(guess);
}

export function jsKeyReader(k: GroupKey): (row: Record<string, unknown>) => unknown {
  return (row) => {
    let v: unknown = row[k.column];
    for (const p of k.path ?? []) {
      if (v == null) break;
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = undefined; break; } }
      v = (v as Record<string, unknown>)[p];
    }
    if (v == null) return null;
    if (k.unit) {
      const d = v instanceof Date ? v : new Date(v as string | number);
      return Number.isNaN(d.getTime()) ? null : truncateDate(d, k.unit, k.timeZone ?? 'UTC');
    }
    if (k.bin != null) {
      const n = Number(v);
      return Number.isFinite(n) ? Math.floor(n / k.bin) * k.bin : null;
    }
    return v;
  };
}
