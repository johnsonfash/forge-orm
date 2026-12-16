// A whole-filter NOT follows SQL on every database: a row whose compared
// field is null or missing matches neither the filter nor its NOT. MongoDB
// and IndexedDB negated plainly and kept those rows.

import { f, model, rel } from '../schema/core';
import { openIndexedDb, openMongo, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Job = model('nn_jobs', {
  id: f.id({ type: 'string' }),
  status: f.string().optional(),
  runs: f.int().optional(),
  meta: f.json<{ tier?: string }>().optional(),
}).relate(() => ({ steps: rel.many('step', { on: 'job_id', refs: 'id' }) }));
const Step = model('nn_steps', {
  id: f.id({ type: 'string' }),
  job_id: f.string(),
  state: f.string().optional(),
}).relate(() => ({ job: rel.one('job', { on: 'job_id', refs: 'id' }) }));
const schema = { job: Job, step: Step };

// [where, ids SQL returns]
const cases: Array<[string, any, string[]]> = [
  ['NOT eq', { NOT: { status: 'done' } }, ['b']],
  ['NOT of an AND, one side decides', { NOT: { status: 'done', runs: 2 } }, ['a', 'b', 'c']],
  ['NOT of an OR', { NOT: { OR: [{ status: 'done' }, { runs: 2 }] } }, ['b']],
  ['NOT NOT', { NOT: { NOT: { status: 'done' } } }, ['a', 'c']],
  ['NOT gt', { NOT: { runs: { gt: 1 } } }, ['a', 'b']],
  ['NOT in', { NOT: { status: { in: ['done'] } } }, ['b']],
  ['NOT equals null is IS NOT NULL', { NOT: { status: null } }, ['a', 'b', 'c']],
  ['not with a nested filter', { status: { not: { in: ['done'] } } }, ['b']],
  ['NOT of a json path', { NOT: { meta: { path: ['tier'], equals: 'gold' } } }, ['b']],
  ['NOT of none-relation', { NOT: { steps: { none: {} } } }, ['a', 'b', 'c']],
  ['every: a null child field fails nothing', { steps: { every: { state: 'ok' } } }, ['a', 'c', 'd', 'e']],
];

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mongo', () => openMongo(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
];

describe.each(engines)('whole-filter NOT on %s', (_name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    const db = live.db;
    await db.job.create({ data: { id: 'a', status: 'done', runs: 1, meta: { tier: 'gold' } } });
    await db.job.create({ data: { id: 'b', status: 'new', runs: 1, meta: { tier: 'free' } } });
    await db.job.create({ data: { id: 'c', status: 'done', runs: 3 } });
    await db.job.create({ data: { id: 'd', runs: 2 } });
    await db.job.create({ data: { id: 'e', status: null } });
    await db.step.create({ data: { id: 's1', job_id: 'a', state: 'ok' } });
    await db.step.create({ data: { id: 's2', job_id: 'b', state: 'bad' } });
    await db.step.create({ data: { id: 's3', job_id: 'b', state: 'ok' } });
    await db.step.create({ data: { id: 's4', job_id: 'c', state: null } });
  });
  afterAll(async () => { await live?.close(); });

  it.each(cases)('%s', async (_label, where, ids) => {
    if (!live) return;
    const rows = await live.db.job.findMany({ where, orderBy: { id: 'asc' } });
    expect(rows.map((r: any) => r.id)).toEqual(ids);
    expect(await live.db.job.count({ where })).toBe(ids.length);
  });
});
