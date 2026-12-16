// `default('now')` is stamped in JavaScript on SQL, so a row's timestamp
// reads back EQUAL to what is stored.
//
// Left to the column's `DEFAULT now()`, Postgres stores microseconds and a
// JS Date reads back milliseconds; a compare-and-set written the natural
// way (read the row, then update where updatedAt equals what was read)
// matched nothing, every time. Found porting an app from MongoDB, where the
// value was already stamped in JS.

import { createDb, f, model } from '../index';

const schema = {
  Doc: model('docs', {
    id: f.id(),
    name: f.string(),
    createdAt: f.dateTime().default('now'),
    updatedAt: f.dateTime().default('now').updatedAt(),
  }),
};

describe("default('now') on SQL", () => {
  it('is filled in JS on create, so a where on the read value matches the row', async () => {
    const db = await createDb({ url: 'sqlite::memory:', schema });
    await db.$migrate();
    const row = (await db.Doc.create({ data: { name: 'a' } as never })) as { id: string; updatedAt: Date };
    expect(row.updatedAt).toBeInstanceOf(Date);
    const hit = await db.Doc.updateMany({ where: { id: row.id, updatedAt: row.updatedAt }, data: { name: 'b' } as never });
    expect(hit.count).toBe(1);
    await db.$disconnect();
  });

  it('createMany stamps every row, and a supplied value still wins', async () => {
    const db = await createDb({ url: 'sqlite::memory:', schema });
    await db.$migrate();
    const fixed = new Date('2020-01-02T03:04:05.006Z');
    await db.Doc.createMany({ data: [{ name: 'x' }, { name: 'y', createdAt: fixed }] as never });
    const rows = (await db.Doc.findMany({ orderBy: { name: 'asc' } })) as Array<{ name: string; createdAt: Date }>;
    expect(rows[0]!.createdAt).toBeInstanceOf(Date);
    expect(rows[1]!.createdAt.toISOString()).toBe(fixed.toISOString());
    await db.$disconnect();
  });
});
