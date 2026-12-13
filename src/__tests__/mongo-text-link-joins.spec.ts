// A link stored as text (`f.string()`) that points at an ObjectId `id` — the
// shape most Mongo apps that grew up without an ORM have. `include` always
// worked on it (it coerces values app-side), but the server-side joins
// compared the two raw, and a string never equals an ObjectId:
//
//   - the cascade probe read "no children" and the delete skipped every
//     onDelete rule — Cascade left the children, SetNull left the link,
//     Restrict let the parent go (Elevation's review, 2026-12-13);
//   - a relation filter too large to inline as $in fell back to a $lookup
//     that matched nothing.
//
// Live: needs a local mongod (skips otherwise).

import { f, model, rel } from '../schema/core';
import { buildSelect } from '../ir/build';
import { compileSelectPipeline } from '../adapters/mongo/compile-from-ir';
import { openMongo, type LiveDb } from './_live-dbs';

const Person = model('tl_people', { id: f.id(), name: f.string() }).relate(() => ({
  checkins: rel.many('checkin', { on: 'personId', refs: 'id' }),
  phones: rel.many('phone', { on: 'personId', refs: 'id' }),
  guards: rel.many('guard', { on: 'personId', refs: 'id' }),
}));
const Checkin = model('tl_checkins', { id: f.id(), personId: f.string(), at: f.int() }).relate(() => ({
  person: rel.one('person', { on: 'personId', refs: 'id', onDelete: 'Cascade' }),
}));
const Phone = model('tl_phones', { id: f.id(), personId: f.string().optional(), number: f.string() }).relate(() => ({
  person: rel.one('person', { on: 'personId', refs: 'id', onDelete: 'SetNull' }),
}));
const Guard = model('tl_guards', { id: f.id(), personId: f.string() }).relate(() => ({
  person: rel.one('person', { on: 'personId', refs: 'id', onDelete: 'Restrict' }),
}));
// The other direction: an ObjectId link to a parent whose key is text.
const Code = model('tl_codes', { id: f.id({ type: 'string' }), label: f.string() }).relate(() => ({
  uses: rel.many('use', { on: 'codeId', refs: 'id' }),
}));
const Use = model('tl_uses', { id: f.id(), codeId: f.objectId() }).relate(() => ({
  code: rel.one('code', { on: 'codeId', refs: 'id', onDelete: 'Cascade' }),
}));

const schema = { person: Person, checkin: Checkin, phone: Phone, guard: Guard, code: Code, use: Use };

describe('Mongo joins across a text link and an ObjectId key', () => {
  let live: (LiveDb & { replicaSet: boolean }) | null = null;
  beforeAll(async () => { live = await openMongo(schema); });
  afterAll(async () => { await live?.close(); });

  const fresh = async () => {
    const db = live!.db;
    for (const m of ['checkin', 'phone', 'guard', 'person', 'use', 'code']) await db[m].deleteMany({});
    const p = await db.person.create({ data: { name: 'Ada' } });
    await db.checkin.create({ data: { personId: p.id, at: 1 } });
    await db.checkin.create({ data: { personId: p.id, at: 2 } });
    await db.phone.create({ data: { personId: p.id, number: '1' } });
    return p;
  };

  it('Cascade deletes the children and SetNull clears the link', async () => {
    if (!live) return;
    const db = live.db;
    const p = await fresh();
    await db.person.delete({ where: { id: p.id } });
    expect(await db.checkin.count({ where: { personId: p.id } })).toBe(0);
    const phone = await db.phone.findFirst({ where: { number: '1' } });
    expect(phone.personId ?? null).toBeNull();
  });

  it('deleteMany walks the same rules', async () => {
    if (!live) return;
    const db = live.db;
    const p = await fresh();
    await db.person.deleteMany({ where: { name: 'Ada' } });
    expect(await db.checkin.count({ where: { personId: p.id } })).toBe(0);
  });

  it('Restrict refuses the delete and leaves everything in place', async () => {
    if (!live) return;
    const db = live.db;
    const p = await fresh();
    await db.guard.create({ data: { personId: p.id } });
    await expect(db.person.delete({ where: { id: p.id } })).rejects.toMatchObject({ code: 'P2003' });
    expect(await db.person.count({ where: { id: p.id } })).toBe(1);
    expect(await db.checkin.count({ where: { personId: p.id } })).toBe(2);
  });

  it('an ObjectId link to a text key cascades too', async () => {
    if (!live) return;
    const db = live.db;
    await fresh();
    const hex = '65a1b2c3d4e5f60718293a4b';
    await db.code.create({ data: { id: hex, label: 'x' } });
    await db.use.create({ data: { codeId: hex } });
    await db.code.delete({ where: { id: hex } });
    expect(await db.use.count({})).toBe(0);
  });

  it('the $lookup form of a relation filter matches across the types', async () => {
    if (!live) return;
    const db = live.db;
    const p = await fresh();
    await db.person.create({ data: { name: 'Bo' } });
    // Compiled directly: executeSelect inlines small key sets as $in, and only
    // a set above 10,000 keys reaches this $lookup.
    const run = async (where: any) => {
      const node = buildSelect('person', Person, { where }, 'many', schema as never);
      const pipeline = compileSelectPipeline(node, Person as never);
      const docs = await live!.db.$runCommandRaw({ aggregate: 'tl_people', pipeline, cursor: {} });
      return docs.cursor.firstBatch.map((d: any) => d.name).sort();
    };
    expect(await run({ checkins: { some: { at: 2 } } })).toEqual(['Ada']);
    expect(await run({ checkins: { none: {} } })).toEqual(['Bo']);
    // The join key is converted only when the types differ.
    const node = buildSelect('person', Person, { where: { checkins: { some: {} } } }, 'many', schema as never);
    expect(JSON.stringify(compileSelectPipeline(node, Person as never))).toContain('$toString');
    expect(p.id).toEqual(expect.any(String));
  });
});
