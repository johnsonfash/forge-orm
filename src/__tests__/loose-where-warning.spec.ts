// An unknown key in `where` matches nothing. With strict: true it throws;
// without it forge now says so once (outside production) instead of
// returning an empty result in silence — Elevation's review, finding 6.

import { f, model } from '../schema/core';
import { openIndexedDb } from './_live-dbs';

const Row = model('lw_rows', { id: f.id({ type: 'string' }), name: f.string() });

it('warns once per unknown key when not strict, and stays quiet in production', async () => {
  // IndexedDB, like Mongo, has no column list to reject the key with; SQL
  // databases fail the query on their own ("no such column").
  const live = await openIndexedDb({ Row });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await live.db.Row.findMany({ where: { nosuch: 1 } as any })).toEqual([]);
    await live.db.Row.count({ where: { AND: [{ nosuch: 1 }] } as any });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("unknown where key 'nosuch' on 'lw_rows'");
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    await live.db.Row.findMany({ where: { other: 1 } as any });
    process.env.NODE_ENV = env;
    expect(warn).toHaveBeenCalledTimes(1);
    await live.db.Row.findMany({ where: { name: 'x' } });
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
    await live.close();
  }
});
