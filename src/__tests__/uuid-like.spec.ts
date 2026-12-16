// contains / startsWith / endsWith (and mode: 'insensitive') on a uuid column
// compiled to `"id" LIKE $1`, which Postgres and DuckDB refuse:
// "operator does not exist: uuid ~~ unknown". The column's text is matched now.

import { f, model } from '../schema/core';
import { openDuckdb, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Ticket = model('ul2_tickets', {
  id: f.id({ type: 'uuid' }),
  ref: f.uuid(),
  title: f.string(),
});
const schema = { Ticket };
const REF = '6f1c2d3e-4b5a-4c7d-8e9f-a0b1c2d3e4f5';

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['postgres', () => openPostgres(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['mysql', () => openMysql(schema)],
  ['sqlite', () => openSqlite(schema)],
];

describe.each(engines)('text search on a uuid column on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let id = '';
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    id = (await live.db.Ticket.create({ data: { ref: REF, title: 'one' } })).id;
    await live.db.Ticket.create({ data: { ref: '00000000-0000-4000-8000-000000000000', title: 'two' } });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('startsWith / contains / endsWith', async () => {
    if (!live) return;
    const titles = async (where: unknown) => (await live!.db.Ticket.findMany({ where })).map((t: { title: string }) => t.title);
    expect(await titles({ ref: { startsWith: '6f1c' } })).toEqual(['one']);
    expect(await titles({ ref: { contains: '4b5a' } })).toEqual(['one']);
    expect(await titles({ ref: { endsWith: 'e4f5' } })).toEqual(['one']);
    expect(await titles({ id: { startsWith: id.slice(0, 8) } })).toEqual(['one']);
  });

  it('mode: insensitive', async () => {
    if (!live) return;
    const rows = await live.db.Ticket.findMany({ where: { ref: { startsWith: '6F1C', mode: 'insensitive' } } });
    expect(rows.map((t: { title: string }) => t.title)).toEqual(['one']);
    const eq = await live.db.Ticket.findMany({ where: { ref: { equals: REF.toUpperCase(), mode: 'insensitive' } } });
    expect(eq.map((t: { title: string }) => t.title)).toEqual(['one']);
  });
});
