// Type test (checked by tsc -p tsconfig.json, not run by jest): groupBy and
// aggregate results are typed from the request instead of `any`.
import { f, model } from '../schema/core';
import type { CollectionWrapper } from '../builder/collection';

const fields = {
  id: f.id({ type: 'string' }),
  status: f.string(),
  fare: f.float().optional(),
  createdAt: f.dateTime(),
  pickup: f.json<{ area: string; lat: number }>(),
};
export const Ride = model('t_rides', fields);
declare const rides: CollectionWrapper<typeof fields>;

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const yes = <T extends true>(_?: T) => undefined;

export async function check() {
  const rows = await rides.groupBy({
    by: ['status', { as: 'day', field: 'createdAt', unit: 'day', timeZone: 'Africa/Lagos' }, { as: 'lat', field: 'pickup.lat', bin: 0.1 }],
    _count: { _all: true, done: { where: { status: 'done' } } },
    _sum: { fare: true },
    _max: { createdAt: true, lastDone: { field: 'createdAt', where: { status: 'done' } } },
  });
  const r = rows[0]!;
  yes<Eq<typeof r.status, string>>();
  yes<Eq<typeof r.day, Date | null>>();
  yes<Eq<typeof r.lat, number | null>>();
  yes<Eq<typeof r._count, { _all: number; done: number }>>();
  yes<Eq<typeof r._sum, { fare: number | null }>>();
  yes<Eq<typeof r._max.lastDone, Date | null>>();
  // @ts-expect-error — not requested
  void r._avg;

  const a = await rides.aggregate({ _count: { _all: true }, _avg: { fare: true } });
  yes<Eq<typeof a, { _count: { _all: number }; _avg: { fare: number | null } }>>();

  // @ts-expect-error — not a column
  await rides.groupBy({ by: ['nope'] });
  // @ts-expect-error — field must be a column
  await rides.aggregate({ _sum: { x: { field: 'nope' } } });

  const raw = await rides.aggregate({ pipeline: [{ $match: {} }] });
  yes<Eq<typeof raw, any[]>>();
}
