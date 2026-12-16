// A relation forge joins on but the database does not enforce:
// `rel.one('Thread', { on: 'subject_id', refs: 'id', foreignKey: false })`.
//
// Every rel.one created a FOREIGN KEY, so a link that cannot be one (an audit
// row's subject_id that points at a ticket or a user, a text column holding a
// uuid, a row that outlives its target) could not be declared at all, and its
// joins were written by hand in raw SQL.

import { f, model, rel } from '../schema/core';
import { buildSchemaDDL as pgDDL } from '../adapters/postgres/ddl';
import { buildSchemaDDL as mysqlDDL } from '../adapters/mysql/ddl';
import { buildSchemaDDL as sqliteDDL } from '../adapters/sqlite/ddl';
import { buildSchemaDDL as mssqlDDL } from '../adapters/mssql/ddl';
import { buildSchemaDDL as duckdbDDL } from '../adapters/duckdb/ddl';
import { projectSchema } from '../scripts/snapshot';
import { expectedFromSchema } from '../scripts/diff-core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

const Thread = model('nf_threads', { id: f.id({ type: 'uuid' }), title: f.string() }).relate(() => ({
  audits: rel.many('Audit', { on: 'subject_id', refs: 'id' }),
}));
const Audit = model('nf_audit', {
  id: f.id({ type: 'string' }),
  action: f.string(),
  subject_type: f.string(),
  subject_id: f.string().optional(),
  at: f.dateTime(),
}).relate(() => ({
  thread: rel.one('Thread', { on: 'subject_id', refs: 'id', foreignKey: false }),
}));
const schema = { Thread, Audit };

describe('no constraint is created or expected', () => {
  it.each([
    ['postgres', () => pgDDL(schema as never)],
    ['mysql', () => mysqlDDL(schema as never)],
    ['sqlite', () => sqliteDDL(schema as never)],
    ['mssql', () => mssqlDDL(schema as never)],
    ['duckdb', () => duckdbDDL(schema as never)],
  ])('%s DDL', (_n, ddl) => {
    const sql = ddl().map((s: { sql: string }) => s.sql).join('\n');
    expect(sql).toContain('nf_audit');
    expect(sql).not.toMatch(/FOREIGN KEY/i);
  });

  it('the migration snapshot and the drift check agree', () => {
    const snap = projectSchema(schema, 'postgres');
    expect(snap.tables.find((t) => t.name === 'nf_audit')!.foreignKeys ?? []).toEqual([]);
    expect(expectedFromSchema(schema).tables.get('nf_audit')!.fks).toEqual([]);
  });

  it('a delete rule needs a foreign key', () => {
    expect(() => rel.one('Thread', { on: 'subject_id', refs: 'id', foreignKey: false, onDelete: 'Cascade' }))
      .toThrow(/needs a foreign key/);
  });
});

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['sqlite', () => openSqlite(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
  ['mongo', () => openMongo(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['duckdb', () => openDuckdb(schema)],
];

describe.each(engines)('a link without a foreign key on %s', (_name, open) => {
  let live: LiveDb | null = null;
  let t1 = '';
  beforeAll(async () => {
    live = await open();
    if (!live) return;
    t1 = (await live.db.Thread.create({ data: { title: 'refund' } })).id;
    const t2 = (await live.db.Thread.create({ data: { title: 'login' } })).id;
    const day = (d: number) => new Date(Date.UTC(2026, 2, d));
    await live.db.Audit.create({ data: { id: 'a1', action: 'ticket.opened', subject_type: 'ticket', subject_id: t1, at: day(1) } });
    await live.db.Audit.create({ data: { id: 'a2', action: 'ticket.closed', subject_type: 'ticket', subject_id: t1, at: day(3) } });
    await live.db.Audit.create({ data: { id: 'a3', action: 'ticket.opened', subject_type: 'ticket', subject_id: t2, at: day(2) } });
    // Points at something that is not a thread: allowed, there is no constraint.
    await live.db.Audit.create({ data: { id: 'a4', action: 'user.banned', subject_type: 'user', subject_id: 'u-77', at: day(4) } });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('include, relation filters and relation totals both ways', async () => {
    if (!live) return;
    const a = await live.db.Audit.findMany({ orderBy: { id: 'asc' }, include: { thread: { select: { title: true } } } });
    expect(a.map((r: any) => [r.id, r.thread?.title ?? null])).toEqual([['a1', 'refund'], ['a2', 'refund'], ['a3', 'login'], ['a4', null]]);
    const closed = await live.db.Thread.findMany({
      where: { audits: { some: { action: 'ticket.closed' } } },
      select: {
        title: true,
        _count: { select: { audits: true } },
        _max: { select: { closedAt: { relation: 'audits', field: 'at', where: { action: 'ticket.closed' } } } },
      },
    });
    expect(closed.map((t: any) => [t.title, t._count.audits, t._max.closedAt?.toISOString()])).toEqual([['refund', 2, '2026-03-03T00:00:00.000Z']]);
    const onRefund = await live.db.Audit.count({ where: { thread: { is: { title: 'refund' } } } });
    expect(onRefund).toBe(2);
  });

  it('deleting the target leaves the rows that point at it', async () => {
    if (!live) return;
    await live.db.Thread.delete({ where: { id: t1 } });
    expect(await live.db.Audit.count({ where: { subject_id: t1 } })).toBe(2);
  });
});
