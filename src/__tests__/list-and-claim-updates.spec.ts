// The update shapes Elevation's review (2026-12-13) asked for, on every
// database forge runs on:
//
//   push of a list              spreads it (it used to nest on Mongo and throw on Postgres)
//   push: { each, slice }       "add to every bell, keep the latest 30" in one call
//   updateWhere                 "mark these bell items read"
//   updateFirst({ orderBy })    "claim the oldest due job", never twice
//   upsert({ withCreated })     "did this add the job, or was it there?"
//
// Mongo / Postgres / MySQL need the local servers (they skip otherwise);
// SQLite, DuckDB and IndexedDB run in-process.

import { embed, f, model } from '../schema/core';
import { openDuckdb, openIndexedDb, openMongo, openMysql, openPostgres, openSqlite, type LiveDb } from './_live-dbs';

type Item = { id: string; text: string; read: boolean; n?: number };
const Note = () => embed('Note', { id: f.string(), text: f.string(), read: f.bool(), n: f.int().optional() });

const Bell = model('lc_bells', {
  id: f.id({ type: 'string' }),
  owner: f.string().unique(),
  tags: f.stringArray(),
  inbox: f.json<Item[]>(),
  notes: f.embedMany(Note),
});
const Job = model('lc_jobs', {
  id: f.id({ type: 'string' }),
  key: f.string().unique(),
  due: f.int(),
  claimedBy: f.string().optional(),
});
const schema = { Bell, Job };

const engines: Array<[string, () => Promise<LiveDb | null>]> = [
  ['mongo', () => openMongo(schema)],
  ['postgres', () => openPostgres(schema)],
  ['mysql', () => openMysql(schema)],
  ['sqlite', () => openSqlite(schema)],
  ['duckdb', () => openDuckdb(schema)],
  ['indexeddb', () => openIndexedDb(schema)],
];

const item = (id: string, read = false): Item => ({ id, text: `t${id}`, read });

describe.each(engines)('list and claim updates on %s', (name, open) => {
  let live: LiveDb | null = null;
  beforeAll(async () => {
    live = await open();
    // Mongo builds the declared unique indexes only when asked.
    if (live && name === 'mongo') await live.db.$migrate();
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  const seedBells = async () => {
    const db = live!.db;
    await db.Bell.deleteMany({});
    for (const owner of ['a', 'b']) {
      await db.Bell.create({ data: { id: `bell-${owner}`, owner, tags: ['x'], inbox: [item('1'), item('2')], notes: [item('1'), item('2')] } });
    }
  };
  const bell = (owner: string) => live!.db.Bell.findFirst({ where: { owner } });

  it('push of a list spreads it; addToSet of a list skips what is there', async () => {
    if (!live) return;
    await seedBells();
    await live.db.Bell.update({ where: { owner: 'a' }, data: { tags: { push: ['y', 'z'] } } });
    expect((await bell('a')).tags).toEqual(['x', 'y', 'z']);
    await live.db.Bell.update({ where: { owner: 'a' }, data: { tags: { addToSet: ['z', 'w', 'w'] } } });
    expect((await bell('a')).tags).toEqual(['x', 'y', 'z', 'w']);
    await live.db.Bell.update({ where: { owner: 'a' }, data: { inbox: { push: [item('3'), item('4')] } } });
    expect((await bell('a')).inbox.map((i: Item) => i.id)).toEqual(['1', '2', '3', '4']);
    await live.db.Bell.update({ where: { owner: 'a' }, data: { tags: { pull: 'y' } } });
    expect((await bell('a')).tags).toEqual(['x', 'z', 'w']);
  });

  it('push { each, slice } keeps the last n, on every matching row', async () => {
    if (!live) return;
    await seedBells();
    const r = await live.db.Bell.updateMany({
      where: { owner: { in: ['a', 'b'] } },
      data: { inbox: { push: { each: [item('3'), item('4')], slice: -3 } }, notes: { push: { each: [item('3')], slice: -2 } } },
    });
    expect(r.count).toBe(2);
    for (const o of ['a', 'b']) {
      const b = await bell(o);
      expect(b.inbox.map((i: Item) => i.id)).toEqual(['2', '3', '4']);
      expect(b.notes.map((i: Item) => i.id)).toEqual(['2', '3']);
    }
    await live.db.Bell.update({ where: { owner: 'a' }, data: { tags: { push: { each: ['p', 'q'], slice: 2 } } } });
    expect((await bell('a')).tags).toEqual(['x', 'p']);
  });

  it('updateWhere patches only the matching items', async () => {
    if (!live) return;
    await seedBells();
    await live.db.Bell.update({ where: { owner: 'a' }, data: { inbox: { push: item('3') } } });
    await live.db.Bell.update({
      where: { owner: 'a' },
      data: { inbox: { updateWhere: { where: { id: { in: ['1', '3'] } }, data: { read: true } } } },
    });
    expect((await bell('a')).inbox.map((i: Item) => `${i.id}:${i.read}`)).toEqual(['1:true', '2:false', '3:true']);
    // Embedded documents, an OR filter and an increment.
    await live.db.Bell.updateMany({
      where: {},
      data: { notes: { updateWhere: { where: { OR: [{ id: '2' }, { text: 't9' }] }, data: { read: true, n: { increment: 2 } } } } },
    });
    for (const o of ['a', 'b']) {
      expect((await bell(o)).notes.map((i: Item) => `${i.id}:${i.read}:${i.n ?? 0}`)).toEqual(['1:false:0', '2:true:2']);
    }
    // No filter: every item.
    await live.db.Bell.update({ where: { owner: 'b' }, data: { inbox: { updateWhere: { where: {}, data: { read: true } } } } });
    expect((await bell('b')).inbox.every((i: Item) => i.read)).toBe(true);
  });

  it('updateFirst with orderBy writes the first row in that order', async () => {
    if (!live) return;
    const db = live.db;
    await db.Job.deleteMany({});
    for (const [key, due] of [['k3', 3], ['k1', 1], ['k2', 2]] as const) await db.Job.create({ data: { id: key, key, due } });
    const first = await db.Job.updateFirst({ where: { claimedBy: null }, orderBy: { due: 'asc' }, data: { claimedBy: 'w' } });
    expect(first.key).toBe('k1');
    const last = await db.Job.updateFirst({ where: { claimedBy: null }, orderBy: { due: 'desc' }, data: { claimedBy: 'w' } });
    expect(last.key).toBe('k3');
    expect(await db.Job.updateFirst({ where: { key: 'none' }, orderBy: { due: 'asc' }, data: { claimedBy: 'w' } })).toBeNull();
  });

  it('concurrent claimers never claim the same job', async () => {
    if (!live) return;
    const db = live.db;
    await db.Job.deleteMany({});
    for (let i = 0; i < 30; i++) await db.Job.create({ data: { id: `j${i}`, key: `j${i}`, due: i } });
    const claimed: string[] = [];
    await Promise.all(Array.from({ length: 10 }, async (_, w) => {
      for (;;) {
        const job = await db.Job.updateFirst({ where: { claimedBy: null }, orderBy: { due: 'asc' }, data: { claimedBy: `w${w}` } });
        if (!job) {
          if ((await db.Job.count({ where: { claimedBy: null } })) === 0) return;
          continue; // a claim skipped rows held by another claimer; look again
        }
        claimed.push(job.key);
      }
    }));
    expect(claimed.length).toBe(30);
    expect(new Set(claimed).size).toBe(30);
  }, 60_000);

  it('upsert withCreated says whether it inserted', async () => {
    if (!live) return;
    const db = live.db;
    await db.Job.deleteMany({});
    const a = await db.Job.upsert({ where: { key: 'once' }, create: { id: 'once', key: 'once', due: 1 }, update: {}, withCreated: true });
    expect(a.created).toBe(true);
    expect(a.row.key).toBe('once');
    const b = await db.Job.upsert({ where: { key: 'once' }, create: { id: 'once2', key: 'once', due: 9 }, update: {}, withCreated: true });
    expect(b).toMatchObject({ created: false, row: { key: 'once', due: 1 } });
    // Without the option the row itself comes back, as before.
    expect((await db.Job.upsert({ where: { key: 'once' }, create: { id: 'x', key: 'once', due: 1 }, update: { due: 2 } })).due).toBe(2);
  });

  it('concurrent upserts of one key make one row and one "created"', async () => {
    if (!live || name === 'indexeddb') return;
    const db = live.db;
    await db.Job.deleteMany({});
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      db.Job.upsert({ where: { key: 'race' }, create: { id: `race${i}`, key: 'race', due: i }, update: {}, withCreated: true })));
    expect(await db.Job.count({ where: { key: 'race' } })).toBe(1);
    expect(rs.filter((r: any) => r.created).length).toBe(1);
  }, 30_000);
});
