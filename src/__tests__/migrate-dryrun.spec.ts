// `$migrate({ dryRun: true })` on SQL applied the changes; it throws now.

import { createDb } from '../factory';
import { f, model } from '../schema/core';

describe('$migrate dryRun on SQL', () => {
  it('throws and creates nothing on SQLite', async () => {
    const Database = require('better-sqlite3');
    const { betterSqlite3Driver } = require('../adapters/sqlite/driver');
    const h = new Database(':memory:');
    const schema = { widget: model('widgets', { id: f.id({ type: 'string' }), name: f.string() }) };
    const db: any = await createDb({ schema, driver: betterSqlite3Driver(h) } as never);
    await expect(db.$migrate({ dryRun: true })).rejects.toThrow(/MongoDB-only/);
    expect(h.prepare(`SELECT name FROM sqlite_master WHERE name='widgets'`).get()).toBeUndefined();
    await db.$migrate();
    expect(h.prepare(`SELECT name FROM sqlite_master WHERE name='widgets'`).get()).toBeDefined();
    h.close();
  });
});
