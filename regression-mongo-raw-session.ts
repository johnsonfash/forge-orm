/**
 * $runCommandRaw on the AMBIENT db inside $transaction joins the transaction.
 * Before 2.29.3 only the tx handle passed the session, so a raw `update` with
 * many `$inc` statements ran outside it and survived a rollback.
 *
 *   MONGO_URL=mongodb://127.0.0.1:27017/forge_raw_session_test npx tsx regression-mongo-raw-session.ts
 * Needs a replica set (transactions). Drops its database at the end.
 */
import { createDb } from './src';
import { f, model } from './src/schema/core';

const Acct = model('raw_session_accounts', { id: f.id(), code: f.string(), balance: f.float().default(0) });
const url = process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/forge_raw_session_test';
let fails = 0;
const check = (name: string, ok: boolean, got?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — got ${JSON.stringify(got)}`}`); if (!ok) fails++; };

async function main() {
  const db = (await createDb({ url, schema: { Acct } as never, defaultIdType: 'objectId' })) as any;
  await db.$runCommandRaw({ dropDatabase: 1 });
  const a = await db.Acct.create({ data: { code: 'A', balance: 0 } });
  const b = await db.Acct.create({ data: { code: 'B', balance: 0 } });
  const bal = async () => (await db.Acct.findMany({ orderBy: { code: 'asc' } })).map((r: any) => r.balance).join('/');
  const batch = (d: number) => ({ update: 'raw_session_accounts', updates: [
    { q: { _id: { $oid: a.id } }, u: { $inc: { balance: d } } },
    { q: { _id: { $oid: b.id } }, u: { $inc: { balance: -d } } },
  ] });
  await db.$transaction(async () => { await db.$runCommandRaw(batch(10)); });
  check('a raw batched update inside a transaction commits', (await bal()) === '10/-10', await bal());
  await db.$transaction(async () => { await db.$runCommandRaw(batch(5)); throw new Error('roll back'); }).catch(() => undefined);
  check('and rolls back with it (ambient db, not the tx handle)', (await bal()) === '10/-10', await bal());
  await db.$transaction(async (tx: any) => { await tx.$runCommandRaw(batch(2)); });
  check('the tx HANDLE decodes { $oid } markers too', (await bal()) === '12/-12', await bal());
  await db.$runCommandRaw(batch(1));
  check('outside a transaction it still runs', (await bal()) === '13/-13', await bal());
  await db.$runCommandRaw({ dropDatabase: 1 });
  await db.$disconnect();
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
