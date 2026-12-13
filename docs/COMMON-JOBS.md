# Common jobs

The everyday tasks, each with the forge call that does it and a link to the
page that explains it in full. If you are about to write a direct driver call
(`collection.updateOne`, `pool.query`), check here first: most of those jobs
already have a typed form that works on every database.

Every example uses the same small schema:

```ts
import { createDb, f, model, rel } from 'forge-orm';

const User = model('users', {
  id:     f.id(),
  email:  f.string().unique(),
  name:   f.string(),
  logins: f.int().default(0),
  nickname: f.string().optional(),
  tags:   f.stringArray(),
}).relate(() => ({
  posts: rel.many('post', { on: 'author_id', refs: 'id' }),
}));

const Post = model('posts', {
  id:        f.id(),
  author_id: f.objectId(),
  title:     f.string(),
  status:    f.string(),
}).relate(() => ({
  author: rel.one('user', { on: 'author_id', refs: 'id', onDelete: 'Cascade' }),
}));

const db = await createDb({ url: process.env.DATABASE_URL!, schema: { user: User, post: Post } });
```

## Contents

| Job | The call | Read more |
|---|---|---|
| [Insert if missing, leave it alone if present](#insert-if-missing) | `upsert({ where, create, update: {} })` | [UPSERT](./UPSERT.md#do-nothing-upsert--insert-if-absent) |
| [Create or update](#create-or-update) | `upsert({ where, create, update })` | [UPSERT](./UPSERT.md) |
| [Did the upsert insert?](#did-the-upsert-insert) | see section | [UPSERT](./UPSERT.md) |
| [Claim a job / lock a row](#claim-a-job--lock-a-row) | `lock: 'update'` in a transaction, or a guarded `updateFirst` | [LOCKING](./LOCKING.md) |
| [Counters](#counters-and-increment) | `{ increment: 1 }` | [MUTATIONS](./MUTATIONS.md) |
| [Remove a field](#unset-a-field) | `{ unset: true }` | [MUTATIONS](./MUTATIONS.md#set-vs-unset) |
| [Add to / remove from a list](#push-addtoset-pull) | `push` / `addToSet` / `pull` | [MUTATIONS](./MUTATIONS.md#list-column-ops--push-addtoset-pull) |
| [Keep the last N in a list](#keep-the-last-n-in-a-list) | `push: { each, slice: -N }` | [MUTATIONS](./MUTATIONS.md) |
| [Update matching items inside a list](#update-matching-items-inside-a-list) | see section | [EMBED](./EMBED.md) |
| [Update or delete one row, `null` if none](#updatefirst--deletefirst) | `updateFirst` / `deleteFirst` | [MUTATIONS](./MUTATIONS.md) |
| [A different update per row, one round trip](#updateeach) | `updateEach([...])` | [MUTATIONS](./MUTATIONS.md) |
| [Filter by related rows](#relation-filters) | `{ posts: { some / none / every } }` | [RELATIONS](./RELATIONS.md) |
| [Load related rows and counts](#include-and-_count) | `include`, `_count` | [RELATIONS](./RELATIONS.md#_count-in-include) |
| [Delete children with the parent](#cascades--ondelete) | `onDelete: 'Cascade'` | [RELATIONS](./RELATIONS.md), [FOREIGN-KEYS](./FOREIGN-KEYS.md) |
| [Catch typos in `where`](#strict-mode) | `createDb({ strict: true })` | [TYPES](./TYPES.md) |
| [Make sure indexes exist](#migrate-and-indexes) | `await db.$migrate()` at start-up | [INDEXES §13a](./INDEXES.md#13a-applying-indexes-at-runtime-mongo) |
| [All-or-nothing writes](#transactions) | `db.$transaction(async (tx) => …)` | [TRANSACTIONS](./TRANSACTIONS.md) |
| [Read a huge table](#streaming) | `for await (… of findManyStream())` | [STREAMING](./STREAMING.md) |
| [Distinct values](#distinct) | `findMany({ distinct })` | [QUERIES](./QUERIES.md) |
| [When you still need raw](#raw-escape-hatches) | `$queryRaw` / `$executeRaw` / `$runCommandRaw` | [RAW-SQL](./RAW-SQL.md) |

---

## Insert if missing

"Create it unless it is already there, and never touch the existing row."
That is `upsert` with an empty `update`:

```ts
await db.user.upsert({
  where:  { email: 'a@x.co' },
  create: { email: 'a@x.co', name: 'Alice' },
  update: {},
});
```

It is one atomic statement on every database (`ON CONFLICT DO NOTHING` on
Postgres / SQLite / DuckDB, `MERGE` without `WHEN MATCHED` on SQL Server,
`$setOnInsert` only on Mongo). Two callers racing get one row. The `where`
must name a unique key (the `id`, a `.unique()` field, or a compound unique).

Do not write `findFirst` then `create`: two requests can both see "missing".

## Create or update

```ts
await db.user.upsert({
  where:  { email: 'a@x.co' },
  create: { email: 'a@x.co', name: 'Alice' },
  update: { name: 'Alice', logins: { increment: 1 } },   // atomic ops work here
});
```

## Did the upsert insert?

<!-- created-flag -->
`upsert` returns the row. To tell an insert from an update without a second
query, compare a value only the create branch sets, such as a
`createdAt`/`updatedAt` pair, or see [UPSERT](./UPSERT.md) for the option that
reports it directly.

## Claim a job / lock a row

These examples assume a `job` model with `status`, `worker` and `created_at`.
On Postgres, MySQL and SQL Server, lock the row as you read it. The lock holds
until the transaction ends:

```ts
await db.$transaction(async (tx) => {
  const job = await tx.job.findFirst({
    where: { status: 'queued' },
    orderBy: { created_at: 'asc' },
    lock: { mode: 'update', skipLocked: true },   // a work queue: skip rows others hold
  });
  if (!job) return;
  await tx.job.update({ where: { id: job.id }, data: { status: 'running' } });
});
```

On **every** database, including MongoDB, SQLite and DuckDB (which have no row
locks), claim with one guarded write. The `where` matches only an unclaimed
row, so only one caller wins:

```ts
const job = await db.job.updateFirst({
  where: { status: 'queued' },
  data:  { status: 'running', worker: workerId },
});
// job is the claimed row, or null when nothing was free
```

<!-- updatefirst-orderby -->

`lock` outside a transaction throws: it would lock nothing.
See [LOCKING](./LOCKING.md) for `nowait`, `share` and advisory locks.

## Counters and increment

```ts
await db.user.update({ where: { id }, data: { logins: { increment: 1 } } });
```

Numeric fields take `increment`, `decrement`, `multiply`, `divide`, `min`,
`max` and `set`. Each is done by the database, so concurrent writers do not
lose counts.

## Unset a field

```ts
await db.user.update({ where: { id }, data: { nickname: { unset: true } } });
```

On Mongo the key is removed from the document (`$unset`). On SQL the column
becomes `NULL`. Passing `null` sets the value to null and, on Mongo, keeps the
key.

## push, addToSet, pull

For list columns (`f.stringArray()`, `f.intArray()`):

```ts
await db.user.update({
  where: { id },
  data: {
    tags: { push: 'urgent' },           // append, even if already there
    // tags: { addToSet: 'news' },      // append only if absent
    // tags: { pull: 'draft' },         // remove every occurrence
  },
});
```

<!-- push-array -->
`push` and `addToSet` also take an array of values.

## Keep the last N in a list

<!-- push-slice -->
Use `push` with `each` and `slice`. A negative `slice` keeps the last N. See
[MUTATIONS](./MUTATIONS.md#list-column-ops--push-addtoset-pull).

## Update matching items inside a list

<!-- update-where -->
For an `f.embedMany()` list, see [EMBED](./EMBED.md) for updating only the
items that match a filter.

## updateFirst / deleteFirst

`update` and `delete` throw when nothing matches. The `First` forms take any
filter (not only a unique key), change one row, and return it or `null`:

```ts
const post = await db.post.updateFirst({ where: { id, author_id: me }, data: { title } });
if (!post) return notFound();

const gone = await db.post.deleteFirst({ where: { id } });   // null if already gone
```

## updateEach

Many updates, each with its own `where` and `data`, as one operation. One
`bulkWrite` on Mongo; one transaction elsewhere:

```ts
const { count } = await db.user.updateEach([
  { where: { id: a }, data: { logins: { increment: 3 } } },
  { where: { id: b }, data: { name: 'Bob' } },
]);
```

Items run in order, so a later item sees an earlier one's write.

## Relation filters

```ts
await db.user.findMany({ where: { posts: { some:  { status: 'PUBLISHED' } } } });
await db.user.findMany({ where: { posts: { none:  { status: 'DRAFT' } } } });
await db.user.findMany({ where: { posts: { every: { status: 'PUBLISHED' } } } });
await db.post.findMany({ where: { author: { is: { email: { endsWith: '@x.co' } } } } });
```

`every` is true for a user with no posts, as in Prisma.

## include and _count

```ts
const users = await db.user.findMany({
  include: {
    posts: { where: { status: 'PUBLISHED' }, orderBy: { id: 'desc' }, take: 5 },
    _count: { select: { posts: true } },
  },
});
// users[0].posts, users[0]._count.posts
```

`include` loads each relation in one batched query, not one per row.

## Cascades / onDelete

Set `onDelete` on the side that holds the foreign key (`rel.one`):
`'Cascade'`, `'SetNull'`, `'Restrict'` or `'NoAction'`.

```ts
author: rel.one('user', { on: 'author_id', refs: 'id', onDelete: 'Cascade' }),
```

On SQL databases `forge push` writes it as a real foreign key. On MongoDB and
IndexedDB forge runs the cascade itself when you call `delete` / `deleteMany`.
<!-- ondelete-mongo -->

## Strict mode

```ts
const db = await createDb({ url, schema, strict: true });
await db.user.findMany({ where: { emial: 'a@x.co' } });   // throws: unknown key 'emial'
```

Without `strict`, an unknown key in `where` is not checked at run time.
<!-- strict-warn -->
Turn `strict` on in development and tests at least.

## $migrate and indexes

**On MongoDB, call `await db.$migrate()` once at start-up.** Until you do (or
run `forge push`), the indexes in your schema do not exist, so `.unique()` is
not enforced and two "unique" rows can be written.

```ts
const db = await createDb({ url: process.env.DATABASE_URL!, schema });
await db.$migrate();          // creates missing indexes; writes nothing when in sync
app.listen(3000);
```

`$migrate()` also runs on Postgres / PGlite, SQLite and IndexedDB, where it
creates missing tables, columns and indexes. MySQL, SQL Server and DuckDB use
`forge push` or `db.$migrateFiles()`. See [INDEXES §13a](./INDEXES.md#13a-applying-indexes-at-runtime-mongo)
and [MIGRATIONS](./MIGRATIONS.md).

## Transactions

```ts
await db.$transaction(async (tx) => {
  const u = await tx.user.create({ data: { email: 'b@x.co', name: 'B' } });
  await tx.post.create({ data: { author_id: u.id, title: 'Hi', status: 'DRAFT' } });
});
```

If the callback throws, nothing is saved. Code that uses the plain `db`
inside the callback joins the transaction too (Node). On MongoDB you need a
replica set (Atlas is one). See [TRANSACTIONS](./TRANSACTIONS.md).

## Streaming

```ts
for await (const user of db.user.findManyStream({ where: { logins: { gt: 0 } }, chunkSize: 500 })) {
  await exportRow(user);
}
```

Rows arrive in batches, so memory stays flat. `include` is not supported on a
stream: load relations per chunk with `findMany`.

## Distinct

```ts
await db.post.findMany({ distinct: ['status'] });   // one row per status
await db.post.count({ distinct: ['author_id'] });   // how many distinct authors
```

## Raw escape hatches

```ts
await db.$queryRaw`SELECT id FROM users WHERE email = ${email}`;   // values are parameters
await db.$executeRaw`UPDATE users SET logins = 0`;
await db.$runCommandRaw({ collMod: 'users', validator: { /* … */ } });   // Mongo
```

Raw calls inside `$transaction` run on the transaction's connection.

You still need raw for:

* Postgres advisory locks, `FOR UPDATE OF`, `LOCK TABLE`.
* Aggregates over `embedMany` contents (summing fields inside a list).
* "One element matches A and another matches B" inside one list.
* Database admin commands (`collMod`, `VACUUM`, `ANALYZE`).
* Anything vendor-specific forge has no typed form for.

Before you reach for raw, check the jobs above: insert-if-absent, claiming,
counters, list ops and per-row bulk updates all have typed forms.
