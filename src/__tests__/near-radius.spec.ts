// `near` without a radius matched every row: the SQL dialects compiled it to
// TRUE and IndexedDB kept every row; MongoDB turned it into an unbounded
// distance sort. And a vector `near` on SQLite was always TRUE (its distance
// expression was the constant 0). Both refuse now, with the fix in the message.

import { f, model } from '../schema/core';
import { buildSelect } from '../ir/build';
import { compileSelect } from '../adapters/sqlite/compile-from-ir';
import { openIndexedDb, openSqlite } from './_live-dbs';

const Place = model('nr_places', {
  id: f.id({ type: 'string' }),
  loc: f.geoPoint({ fallback: true }),
  emb: f.vector(3),
});
const schema = { Place };

describe('near needs a radius', () => {
  it('geo near without withinMeters throws and points at nearTo', () => {
    expect(() => buildSelect('Place', Place as never, { where: { loc: { near: { lng: 3.4, lat: 6.5 } } } } as never, 'many'))
      .toThrow(/needs withinMeters[\s\S]*orderBy: \{ loc: \{ nearTo/);
  });

  it('a non-number radius throws too', () => {
    expect(() => buildSelect('Place', Place as never, { where: { loc: { near: { lng: 3.4, lat: 6.5, withinMeters: '5' } } } } as never, 'many'))
      .toThrow(/withinMeters/);
  });

  it('vector near without withinDistance throws', () => {
    expect(() => buildSelect('Place', Place as never, { where: { emb: { near: { vector: [1, 0, 0] } } } } as never, 'many'))
      .toThrow(/needs withinDistance/);
  });

  it('with a radius it still builds', () => {
    const n = buildSelect('Place', Place as never, { where: { loc: { near: { lng: 3.4, lat: 6.5, withinMeters: 500 } } } } as never, 'many');
    expect(n.where).toMatchObject({ op: 'near' });
  });

  it('SQLite refuses a vector near instead of compiling it to TRUE', () => {
    const n = buildSelect('Place', Place as never, { where: { emb: { near: { vector: [1, 0, 0], withinDistance: 0.2 } } } } as never, 'many');
    expect(() => compileSelect(n, Place as never)).toThrow(/vector near \/ nearTo is not supported on SQLite/);
  });
});

describe.each([
  ['sqlite', () => openSqlite(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
])('near on %s', (_name, open) => {
  it('a radius-less near is refused before it reaches the database', async () => {
    const live = await open();
    try {
      await live.db.Place.create({ data: { id: 'a', loc: { lng: 3.4, lat: 6.5 }, emb: [1, 0, 0] } });
      await live.db.Place.create({ data: { id: 'b', loc: { lng: 30, lat: 10 }, emb: [0, 1, 0] } });
      await expect(live.db.Place.findMany({ where: { loc: { near: { lng: 3.4, lat: 6.5 } } } })).rejects.toThrow(/withinMeters/);
      const near = await live.db.Place.findMany({ where: { loc: { near: { lng: 3.4, lat: 6.5, withinMeters: 1000 } } } });
      expect(near.map((p: { id: string }) => p.id)).toEqual(['a']);
    } finally {
      await live.close();
    }
  });
});
