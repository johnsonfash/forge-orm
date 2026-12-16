// Type test (checked by tsc -p tsconfig.json, not run by jest): relation
// aggregates in select / include are accepted and typed on the result.
import { f, model, rel } from '../schema/core';
import type { ModelRelations } from '../schema/core';
import type { CollectionWrapper } from '../builder/collection';

const driverFields = { id: f.id({ type: 'string' }), name: f.string() };
const ratingFields = { id: f.id({ type: 'string' }), driverId: f.string(), stars: f.int(), createdAt: f.dateTime() };
export const Driver = model('t_drivers', driverFields).relate(() => ({ ratings: rel.many('Rating', { on: 'driverId', refs: 'id' }) }));
export const Rating = model('t_ratings', ratingFields);
type SM = { Driver: typeof Driver; Rating: typeof Rating };
type DriverRels = ModelRelations<typeof Driver>;
declare const drivers: CollectionWrapper<typeof driverFields, DriverRels, SM>;

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const yes = <T extends true>(_?: T) => undefined;

export async function check() {
  const rows = await drivers.findMany({
    select: {
      id: true,
      _avg: { select: { recent: { relation: 'ratings', field: 'stars', orderBy: { createdAt: 'desc' }, take: 500 } } },
      _max: { select: { ratings: { field: 'createdAt' as const } } },
    },
  });
  const r = rows[0]!;
  yes<Eq<typeof r.id, string>>();
  yes<Eq<typeof r._avg.recent, number | null>>();
  yes<Eq<typeof r._max.ratings, Date | null>>();
  // @ts-expect-error — not a relation
  await drivers.findMany({ include: { _sum: { select: { x: { relation: 'nope', field: 'stars' } } } } });
}
