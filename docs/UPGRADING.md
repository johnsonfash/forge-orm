# Upgrading from 2.x to 3.0.0

This page is the checklist for moving an app from forge 2.x (2.31.0 and
earlier) to 3.0.0. The full list of changes is in
[CHANGELOG.md](../CHANGELOG.md#300--2026-12-16).

## Contents

1. [Why 3.0](#1-why-30)
2. [Security fixes and who was exposed](#2-security-fixes-and-who-was-exposed)
3. [Breaking-change checklist](#3-breaking-change-checklist)
4. [How to upgrade safely](#4-how-to-upgrade-safely)
5. [What you get](#5-what-you-get)

---

## 1. Why 3.0

Forge used to accept bad or ambiguous input without a word and do
*something* with it: an unknown argument was dropped, a misspelt operator
matched every row, `'false'` was stored as TRUE on one database and as a
string on another, an upsert with a loose `where` updated a random row.
3.0 refuses that input instead, with an error that says what is wrong.

It also closes two injection holes (next section). Upgrade even if you
skip everything else on this page.

Most apps need small changes only. The changes cluster around five things:
upsert, null handling in `not` / `notIn` / `NOT`, values that do not fit
their column, paging arguments, and decimals.

---

## 2. Security fixes and who was exposed

### Raw SQL injection through `$queryRaw` look-alike fragments

**Who was exposed:** any SQL app that put a value from a parsed request
body (JSON) into a `$queryRaw` / `$executeRaw` template.

In 2.x a raw SQL fragment was recognised by a plain `__forgeSql: true`
property. JSON can produce that, so this request body:

```json
{ "id": { "__forgeSql": true, "strings": ["'x' OR 1=1"], "values": [] } }
```

turned this query into `WHERE id = 'x' OR 1=1`:

```ts
await db.$queryRaw`SELECT * FROM users WHERE id = ${req.body.id}`;
```

On Postgres and DuckDB a stacked `; DELETE FROM …` ran too.

**In 3.0** fragments carry a hidden brand that JSON cannot produce. A
look-alike object is bound as an ordinary parameter, so it matches nothing.

### MongoDB operator injection through `where`

**Who was exposed:** MongoDB apps that passed request values into `where`
without checking their type.

```ts
// body: { "email": { "$ne": "" } }
await db.user.findFirst({ where: { email: { equals: req.body.email } } });
// 2.x: ran as { email: { $ne: '' } } and matched the first user of all.
```

A request body used as a whole `where` was worse: a top-level `$where`,
`$or` or `$expr` key went to MongoDB as written.

```ts
await db.user.findMany({ where: req.body });   // body: { "$where": "true" }
```

**In 3.0** every equality (`equals`, the shorthand `{ email: x }`, `has`,
json path, composite cursor) is sent as `{ $eq: value }`, so an object
value is compared as a value. A `where` or `cursor` key that starts with
`$` throws, on every database:

```
[forge] where key '$where' on 'users' is not allowed: keys starting with '$' are database operators, not fields. Use AND / OR / NOT and the field operators (equals, in, lt, …), or col() to compare two fields.
```

### What to do

- **Upgrade.** These fixes are not back-ported to 2.x.
- **Validate input anyway.** Forge no longer runs an object as an
  operator, but a request object passed straight into `where` can still
  ask for things you did not mean to allow (another tenant's id, a filter
  on a private column). Check the type and shape of request values (zod,
  valibot, or a plain `typeof` check) before they reach forge, and build
  `where` from named fields, not from the body as a whole.

---

## 3. Breaking-change checklist

Each item: what changed, the error you will see, before / after, and the
fix. Errors with a Prisma code are `DbKnownError` (exported from
`forge-orm`) with that `code`; the rest are plain `Error`s whose message
starts with `[forge]`.

### 3.1 upsert `where` must name a fully unique key

`where` must pin one unique key to a value: the id, a `.unique()` field, a
`uniques: [[…]]` entry, or a plain unique index. **A partial or filtered
unique index (`where:` / `partialFilterExpression:`) does not count**,
because it does not make the columns unique across all rows. Extra
filters beside the key are allowed and honoured.

```
[forge] upsert on 'memberships' needs a where that pins a unique key (id, email) to one value. A where that can match several rows, or none, used to update an arbitrary row.
```

Before (2.x picked an arbitrary row on MongoDB / IndexedDB; on SQL it
could update a row the `where` never matched):

```ts
await db.membership.upsert({
  where: { org_id, user_id },               // no unique key on (org_id, user_id)
  create: { org_id, user_id, role: 'member' },
  update: { role: 'member' },
});
```

Fix A: if the pair really is unique, say so in the model.

```ts
const Membership = model('memberships', {
  id: f.id(), org_id: f.string(), user_id: f.string(), role: f.string(),
}, {
  uniques: [['org_id', 'user_id']],
});

await db.membership.upsert({
  where: { org_id_user_id: { org_id, user_id } },   // or { org_id, user_id }
  create: { org_id, user_id, role: 'member' },
  update: { role: 'member' },
});
```

(The composite selector `{ a_b: { a, b } }` threw "unknown operator" in
2.x; it works in 3.0.)

Fix B: if it is only unique among some rows (a partial unique index, e.g.
"one active membership"), write the two steps yourself and let the index
catch the race:

```ts
const existing = await db.membership.findFirst({ where: { org_id, user_id, deleted_at: null } });
if (existing) {
  await db.membership.update({ where: { id: existing.id }, data: { role: 'member' } });
} else {
  try {
    await db.membership.create({ data: { org_id, user_id, role: 'member' } });
  } catch (e: any) {
    if (e?.code !== 'P2002') throw e;   // someone else created it first
    await db.membership.updateMany({ where: { org_id, user_id, deleted_at: null }, data: { role: 'member' } });
  }
}
```

Also changed:

- When the `create` would collide with a different unique row than the one
  `where` names, forge now throws `P2002` instead of updating that other
  row (MySQL's `ON DUPLICATE KEY UPDATE` used to fire on any unique key).
- On MongoDB, an inserted row gets only `create`'s fields. In 2.x an
  `increment` or a `set` in `update` for a field `create` did not give
  leaked into the new document. Such an upsert now takes two round trips
  when it inserts.

### 3.2 Required fields: `P2011` on null or missing

A `null` for a required field, or a create that leaves out a required
field with no default, throws before the query on every database.
MongoDB and IndexedDB used to store it.

```
P2011  [forge] 'users.name' is required; null is not allowed.
P2011  [forge] create on 'users': 'name' is required and has no default.
```

```ts
// before: stored on MongoDB with no name
await db.user.create({ data: { email: 'a@x' } });
// after: give the value, or make the field .optional() / .default(…)
await db.user.create({ data: { email: 'a@x', name: '' } });
```

Lists (`embedMany`, string / int arrays), ids, `updatedAt` and fields with
a default are not required on create.

### 3.3 Values must fit their column type

Checked before the query on every database:

| Field | Refused | Error |
|---|---|---|
| `f.bool()` | anything but `true` / `false` (e.g. `'false'`, `0`) | `[forge] 'users.active' takes true or false, got "false".` |
| `f.int()` | non-integers (`1.9`, `'12'`), values outside 32-bit range | `… takes a whole number, got 1.9.` / `… is a 32-bit int; 3000000000 is out of range (use f.bigint()).` |
| `f.float()` | non-numbers, `NaN`, `Infinity` | `… takes a finite number, got …` |
| `f.bigint()` | numbers past 2^53 (pass a `bigint`) | `… takes a bigint or a safe whole number, got …` |
| `f.enum()` | a value not in the list | `P2004` `… "archived" is not one of 'draft', 'live'.` |
| `f.dateTime()` | numbers, unparseable strings, Invalid Date | `… takes a Date or an ISO date string, got number 1700000000000.` / `… "soon" is not a date.` |

```ts
// before: 'false' became TRUE on SQLite / MySQL, the string 'false' on MongoDB
await db.user.update({ where: { id }, data: { active: req.body.active } });
// after: convert at the edge
await db.user.update({ where: { id }, data: { active: req.body.active === 'true' } });
```

Dates: a string in a `where` or a write is now parsed into a `Date` first.
A date-only string (`'2026-12-16'`) is UTC midnight on every database
(Postgres, MySQL and DuckDB used the session time zone). Pass
`new Date(ms)` instead of a millisecond number.

Update operands too: `{ increment: 'abc' }` throws, `{ increment: 1.7 }`
on an int column throws, and `{ set: undefined }` / `{ increment: undefined }`
are no change (they wrote NULL or NaN before).

### 3.4 `not`, `notIn` and `NOT` skip null and missing fields

On SQL, `status <> 'x'` is never true for a NULL status. MongoDB and
IndexedDB now give the same answer. This covers `not`, `notIn`, and a
whole-filter `NOT { … }`.

This bites "never run" rows, where the field is unset:

```ts
// jobs whose last run did not fail
await db.job.findMany({ where: { last_status: { not: 'failed' } } });
// 2.x on MongoDB: also returned jobs that never ran (last_status missing)
// 3.0:            those are gone
```

To keep the old result, ask for the nulls:

```ts
await db.job.findMany({
  where: { OR: [{ last_status: { not: 'failed' } }, { last_status: null }] },
});
```

Same for `NOT`: `NOT: { status: 'done' }` no longer returns rows with no
status. `NOT: { status: 'done', runs: 2 }` still keeps a row with no status
and `runs: 3` (the `runs = 2` part alone makes the AND false), as SQL does.
`NOT: { status: null }` means "status is set", as written.

### 3.5 `OR: []` matches nothing

`OR` of an empty list is false, as in Prisma. 2.x dropped it, so the rest
of the `where` decided alone:

```ts
const ids: string[] = [];   // came back empty from somewhere
await db.file.deleteMany({
  where: { tenant_id, OR: ids.map((id) => ({ id })) },
});
// 2.x: deleted EVERY file of the tenant
// 3.0: deletes nothing
```

If you relied on the old meaning ("no extra condition"), leave `OR` out
when the list is empty. `NOT: { OR: [] }` is true. `AND: []` adds nothing.

### 3.6 JSON path filters compare by JSON type

On SQL, `{ meta: { path: 'score', equals: 10 } }` now matches the number
`10` only, not the string `"10"`; `gt: 9` no longer matches `"10"`.
`has` is array membership (`has: 2` no longer matches `[12]`). Path `not`
skips rows where the path is missing or null. An unknown operator, or a
path with no operator, throws (it compiled to `IS NULL`).

Fix: store the type you query with, or query with the type you stored.

### 3.7 Relation null filters fixed

| Filter | 2.x | 3.0 |
|---|---|---|
| `{ author: { is: null } }` | rows that HAVE an author | rows with no author |
| `{ author: { isNot: null } }` | rows with no author | rows that have one |
| `{ author: null }` | SQL error; every row on MongoDB / IndexedDB | rows with no author |
| `{ posts: { every: {} } }` | dropped parents with no posts | every parent |
| `{ posts: null }` (to-many) | — | throws; use `{ posts: { none: {} } }` |

If you had flipped `is` / `isNot` to work around the bug, flip them back.

Also: a relation whose target is not a model (a typo in `rel.one('Writer', …)`)
throws instead of filtering nothing, and every relation filter on
IndexedDB (`some`, `every`, `none`, `is`, `isNot`) used to match every row.

### 3.8 `take` / `skip` must be whole numbers 0 or more; `count` honours them

```
[forge] take must be a whole number, 0 or more; got -10. A negative take (paging backwards) is not supported: reverse the orderBy and the result instead.
```

- `take: 0` returns no rows (it returned every row on MongoDB / IndexedDB).
- `take: -n`, a fraction, `NaN` or a string throws. Parse query strings
  first: `take: Number.parseInt(req.query.limit, 10) || 20`.
- `skip` without `take` works everywhere.
- `count({ where, take, skip, cursor })` now applies them. If you passed
  the same args object to `findMany` and `count` to get a total, drop
  `take` / `skip` / `cursor` from the `count` call.

### 3.9 Unknown arguments, include keys, orderBy and distinct fields throw

```ts
await db.post.updateMany({ wehre: { id }, data });   // 2.x: updated every row
await db.post.deleteMany({ where, limit: 1 });       // 2.x: deleted every match
```

```
[forge] updateMany: unknown argument 'wehre'. Allowed: where, data, …
```

Also throws now: an unknown `include` / `select` key, a column under
`include`, an unknown `orderBy` or `distinct` field, an `orderBy` on a
relation's column (`{ author: { name: 'asc' } }`, which was dropped), an
aggregate `orderBy` outside `groupBy`, a direction other than `asc` /
`desc` (upper case is fine), a `having` with an unknown operator or
column, an unknown nested write (`{ conect: … }`), `near` without
`withinMeters` / `withinDistance`, and a `by` entry that is not a column.

Fix: remove the leftover keys. These were never doing anything.

### 3.10 Cursor and distinct paging

- A cursor on a different key than the `orderBy`
  (`cursor: { id }, orderBy: { views: 'desc' }`) now pages after the
  cursor row's position in `views` order. 2.x compared ids and returned
  the wrong page.
- **A cursor whose row was deleted gives an empty page**, as in Prisma.
  If rows can disappear between pages, page by a value
  (`where: { created_at: { lt: last.created_at } }`) instead of by cursor.
- `distinct` picks the first row per key in `orderBy` order *before*
  `take` / `skip` cut the page. In 2.x on SQLite / MySQL, `distinct` +
  `take: 10` could return fewer than 10 rows. Inside an `include`,
  distinct is now per parent.

### 3.11 Decimals

- **MongoDB stores `f.decimal()` as `Decimal128`.** Sorting, `gt` / `lt`,
  `_sum` / `_max` and `increment` are numeric now (as strings, `'10'`
  sorted before `'9'` and `_sum` was 0). Documents written by 2.x hold
  strings and **no longer match numeric filters** until rewritten. Migrate
  once per decimal field (MongoDB 4.2+):

  ```js
  db.orders.updateMany(
    { total: { $type: 'string' } },
    [{ $set: { total: { $toDecimal: '$total' } } }],
  );
  ```

- **Default column types changed** for a bare `f.decimal()` (Prisma's
  defaults). Tables created by 2.x show a column-type change in the next
  `$diff` / migration:

  | Database | 2.x | 3.0 |
  |---|---|---|
  | MySQL | `DECIMAL` = `(10,0)`, rounded `1.25` to `1` | `DECIMAL(65,30)` |
  | SQL Server | `DECIMAL` = `(18,0)` | `DECIMAL(32,16)` |
  | DuckDB | `DECIMAL` = `(18,3)` | `DECIMAL(38,10)` |

  On SQL Server the new type has 16 digits before the point, not 18; check
  your largest value before letting the migration alter the column. To
  keep the old column, write the type out: `f.decimal({ precision: 18, scale: 0 })`.

- `f.decimal({ scale })` without a precision throws:
  `[forge] f.decimal({ scale }) needs a precision too: f.decimal({ precision, scale }).`
- Decimal values read back as **strings** on every database (SQLite gave a
  number, DuckDB a `{ width, scale, value }` object). `_sum` / `_avg` /
  `_min` / `_max` of a decimal column are exact strings too; counts are
  numbers. Wrap with `Number(…)` or a decimal library where you do math.
- IndexedDB has no decimal type: ordering, ranges, sums and arithmetic on
  a decimal column throw there instead of comparing text. Equality still
  works.

Other aggregates are JavaScript numbers on every database now (MySQL gave
strings for sums / averages, DuckDB a bigint for `COUNT`).

### 3.12 Transactions

- A `tx` handle used after its `$transaction` finished throws
  `[forge] Transaction already closed: …`. In 2.x on Postgres / MySQL it
  wrote on a released pooled connection, outside any transaction or inside
  someone else's. Do not keep `tx` past the callback (watch for
  un-awaited promises and `setTimeout` inside it).
- SQLite and DuckDB run on one connection. A plain `db.x.create()` made
  while another caller's `$transaction` was open ran inside it and was
  rolled back with it. On Node it now waits for that transaction to
  finish (calls made from inside the callback, through `tx` or the ambient
  `db`, still join it). In a browser there is no async context to tell the
  two apart, so keep one writer at a time there.
- Work still running after the callback returned (an unawaited promise)
  no longer joins the finished transaction; it runs on its own.
- `db.$queryRaw` / `db.$executeRaw` inside a callback join the
  transaction, like model calls (they ran outside it on Postgres / MySQL).

### 3.13 Hand-built raw SQL fragments are rejected

```ts
// before
await db.$queryRaw({ __forgeSql: true, strings: ['SELECT 1'], values: [] });
// after
import { forgeSql } from 'forge-orm';
await db.$queryRaw(forgeSql.sql`SELECT 1`);
await db.$queryRaw(forgeSql.raw('SELECT 1'));
```

`$queryRaw(obj)` with a look-alike object rejects with
`[forge] raw query expects a tagged template or a fragment built with forge.sql / forge.raw / forge.join`,
and a look-alike inside a template is bound as a value. The same goes for
null markers: use `ForgeDbNull` / `ForgeJsonNull`, not `{ __forge: 'DbNull' }`.

### 3.14 `$`-prefixed `where` and `cursor` keys throw

```ts
// before (MongoDB)
await db.post.findMany({ where: { $expr: { $gt: ['$likes', '$views'] } } });
// after
import { col } from 'forge-orm';
await db.post.findMany({ where: { likes: { gt: col('views') } } });
```

Use `AND` / `OR` / `NOT`, the field operators, or `col()`. For anything
else, use `$runCommandRaw` on MongoDB.

### 3.15 Nested writes run or throw

In 2.x these did nothing without an error. In 3.0 they run, or throw:

- `set` on a to-many relation runs.
- An owning-side `delete` / `upsert` runs.
- `connect` by any unique key (`{ email }`), not only the id, runs.
- `connect` to a row that does not exist throws `P2025`
  (`No users found matching the given criteria`) on every database. 2.x
  wrote a dangling link on DuckDB, MongoDB and IndexedDB. An owning
  `connect` reads the target first (one more round trip).
- `connectOrCreate` without a `where` throws.
- A nested `update` / `delete` with `{ id: undefined }` throws instead of
  hitting an arbitrary child.
- An unknown nested op (`{ conect: … }`) throws.

If something "worked" only because the nested write was skipped, it will
now write or throw. Run your tests.

### 3.16 `$migrate({ dryRun: true })` throws on SQL

`dryRun` is MongoDB-only. On SQL it was ignored, so "show me what would
change" created and altered tables.

```
[forge] $migrate({ dryRun: true }) is MongoDB-only; on postgres it would have applied the changes. Use db.$diff() to see what $migrate() would do.
```

```ts
// before (SQL)
await db.$migrate({ dryRun: true });
// after
console.log(await db.$diff());
```

### 3.17 Smaller changes

- **JSON values with operator-like keys are values.** On a json, embed or
  list column, `{ min: 1, max: 10 }` is stored as that object (2.x ran a
  clamp and stored `10`). An object is an operator only when it is exactly
  one operator key. To store a one-key object named like an operator,
  wrap it: `{ set: { min: 1 } }`.
- **Bigint operands stay bigints** (`Number()` used to round them past 2^53).
- **SQLite `f.bigint()`** reads back as a `bigint` past 2^53, and as a
  number when it fits. Code that assumed `typeof v === 'number'` for those
  columns may see a `bigint` for very large values.
- **IndexedDB unique clashes are `P2002`** on every write path, and
  `createMany({ skipDuplicates: true })` skips the row instead of
  overwriting it.
- **DuckDB** returns `Date`s for date columns (it returned `{ micros }`
  objects) and uuid columns as text.
- **MySQL `findManyStream`:** a `break` out of the loop destroys the
  connection instead of returning it to the pool mid-result. 2.x hung the
  pool after enough early exits. No code change needed.
- **`_count` with a `where`** inside `select` / `include` now filters (it
  counted every child). `include: { _count: true }` counts every to-many
  relation; any other `_count` shape throws.
- **MongoDB `groupBy({ _count: { email: true } })`** counts rows where
  `email` is set (it summed the values).
- **Geo on a projected SRID** (e.g. 3857) works on Postgres, MySQL, SQL
  Server, SpatiaLite, DuckDB and IndexedDB with planar distance; MongoDB
  and `f.geoPoint({ fallback: true })` refuse it.
- **`contains` / `startsWith` / `endsWith` on a uuid column** work on
  Postgres and DuckDB.
- **A text link holding a value its uuid / integer target can't hold**
  (e.g. `'u-77'`) matches nothing instead of failing the query.
- **A failed ROLLBACK** destroys the connection instead of returning it to
  the pool.
- **Types:** in `groupBy` / `aggregate`, a bucket entry set to `true` must
  name a column (or `_all`). `_count: { not_a_field: true }` is a type error.

---

## 4. How to upgrade safely

1. **Bump.** `npm install forge-orm@^3.0.0`.
2. **Type-check and run your tests.** Most breaks show up as a thrown
   `[forge] …` error with the fix in the message.
3. **Grep for the risky patterns** and read each hit against section 3:

   ```sh
   grep -rnE "\.upsert\(" src/
   grep -rnE "not:|notIn:|NOT:" src/
   grep -rnE "OR: *[a-zA-Z_.]+\.map\(|OR: *\[\]" src/
   grep -rnE "take: *(req|query|params|body|Number|parseInt|\+)|skip: *(req|query|params|body)" src/
   grep -rnE "f\.decimal\(" src/
   grep -rnE "dryRun" src/
   grep -rnE '__forgeSql|__forge:|\$where|\$expr|\$or|\$ne' src/
   grep -rnE "is: *null|isNot: *null" src/
   grep -rnE "\.count\(\{[^}]*(take|skip|cursor)" src/
   ```

4. **Scan existing data before deploying** (MongoDB and IndexedDB mostly;
   SQL constraints already refused most of this). A document that breaks
   the new rules reads fine, but the next update that writes the bad field
   back throws. A small script per model:

   ```ts
   import { MongoClient } from 'mongodb';
   import * as models from './models';     // your model() definitions

   const BSON: Record<string, string[]> = {
     bool: ['bool'], int: ['int'], float: ['double', 'int', 'long', 'decimal'],
     bigint: ['long', 'int'], dateTime: ['date'], decimal: ['decimal'],
     string: ['string'], text: ['string'],
   };

   const client = await MongoClient.connect(process.env.DATABASE_URL!);
   const mdb = client.db();
   // Only the model() definitions: a barrel can export other things too.
   for (const m of Object.values(models).filter((x: any) => x?.collection && x?.fields) as any[]) {
     const coll = mdb.collection(m.collection);
     for (const [name, fd] of Object.entries<any>(m.fields)) {
       if (fd.kind === 'id') continue;
       const checks: Array<[string, object]> = [];
       if (!fd.optional) checks.push(['null or missing', { [name]: null }]);
       if (BSON[fd.kind]) checks.push(['wrong type', { [name]: { $exists: true, $ne: null, $not: { $type: BSON[fd.kind] } } }]);
       if (fd.kind === 'enum' && fd.enumValues) checks.push(['not in enum', { [name]: { $exists: true, $ne: null, $nin: fd.enumValues } }]);
       for (const [what, filter] of checks) {
         const n = await coll.countDocuments(filter);
         if (n) console.log(`${m.collection}.${name}: ${n} docs ${what}`);
       }
     }
   }
   await client.close();
   ```

   Required fields with a default still show up under "null or missing"
   if old documents lack them; backfill those too. Fix what it finds with
   `updateMany` (including the `$toDecimal` rewrite for decimals) before
   the new code goes live. On SQL, look for `SELECT … WHERE col <> '…'`
   style logic in reports that relied on MongoDB's old null behaviour.

5. **Check migrations.** Run `db.$diff()` against a copy of production.
   Expect decimal column-type changes on MySQL / SQL Server / DuckDB
   (section 3.11) and nothing else new.
6. **Roll out.** Deploy to staging, watch logs for `[forge]` errors, then
   production. Keep 2.31.0 pinned on any service you have not checked yet.

---

## 5. What you get

**Filtered and distinct aggregates**, named on the result, usable in
`having` and `orderBy`:

```ts
await db.ride.groupBy({
  by: ['driverId'],
  _count: { done: { where: { status: 'done' } }, riders: { field: 'passengerId', distinct: true } },
  _sum: { paid: { field: 'fare', where: { status: 'paid' } } },
});
```

**Computed group keys:** date buckets in a time zone, json paths, numeric bins:

```ts
await db.ride.groupBy({
  by: [
    { as: 'day',  field: 'createdAt', unit: 'day', timeZone: 'Africa/Lagos' },
    { as: 'area', field: 'pickup.area' },
    { as: 'lat',  field: 'pickup.lat', bin: 0.01 },
  ],
  _count: { _all: true },
});
```

**Sum / average / min / max over a relation**, including the latest N rows:

```ts
await db.product.findMany({
  include: {
    _avg: { select: { rating: { relation: 'ratings', field: 'stars', orderBy: { createdAt: 'desc' }, take: 500 } } },
  },
});
// row._avg.rating, null when there are no ratings
```

**Typed `groupBy` / `aggregate` results.** They returned `any`; now the
type follows the request (`by` keys with their column types, exactly the
buckets you asked for).

**Relations without a foreign key**, for polymorphic or loose links:

```ts
thread: rel.one('Thread', { on: 'subject_id', refs: 'id', foreignKey: false }),
```

Forge joins on it (include, filters, `_count`, aggregates) but creates no
constraint. See [RELATIONS.md](./RELATIONS.md).

**Row locks without raw SQL.** [LOCKING.md](./LOCKING.md) now uses `lock:`
on Postgres, MySQL and SQL Server:

```ts
await tx.account.findUniqueOrThrow({ where: { id }, lock: 'update' });
await tx.job.findFirst({ where: { status: 'queued' }, lock: { mode: 'update', skipLocked: true } });
```

Plus: IndexedDB applies an included relation's `orderBy` / `skip` /
`take` / `select`, and the same query now returns the same rows on every
database.
