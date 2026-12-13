// Type test (checked by tsc -p tsconfig.json, not run by jest): the list
// update inputs — push { each, slice } and updateWhere — accept what they
// should and reject updateWhere on a scalar list or an unknown item field.
import { embed, f, model } from '../schema/core';
import type { UpdateInput } from '../schema/core';
type Item = { id: string; read: boolean; n?: number };
const Note = () => embed('Note', { id: f.string(), read: f.bool() });
const fields = { id: f.id(), tags: f.stringArray(), inbox: f.json<Item[]>(), notes: f.embedMany(Note) };
export const B = model('b', fields);
type U = UpdateInput<typeof fields, {}>;
const ok: U[] = [
  { tags: { push: ['a'] } }, { tags: { push: { each: ['a'], slice: -3 } } },
  { inbox: { updateWhere: { where: { id: { in: ['1'] } }, data: { read: true, n: { increment: 1 } } } } },
  { notes: { updateWhere: { where: { OR: [{ id: '1' }] }, data: { read: true } } } },
];
// @ts-expect-error — no updateWhere on a list of strings
const bad: U = { tags: { updateWhere: { where: {}, data: {} } } };
// @ts-expect-error — unknown item field
const bad2: U = { inbox: { updateWhere: { where: { nope: 1 }, data: {} } } };
export { ok, bad, bad2 };
