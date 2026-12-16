<div align="center">

# forge-orm

**One Prisma-shaped query API. Six databases. No codegen.**

[![npm version](https://img.shields.io/npm/v/forge-orm?color=cb3837&label=npm&logo=npm)](https://www.npmjs.com/package/forge-orm)
[![downloads](https://img.shields.io/npm/dm/forge-orm?color=cb3837&label=downloads)](https://www.npmjs.com/package/forge-orm)
[![stars](https://img.shields.io/github/stars/johnsonfash/forge-orm?style=flat&color=f5a623&logo=github)](https://github.com/johnsonfash/forge-orm/stargazers)
[![ci](https://github.com/johnsonfash/forge-orm/actions/workflows/ci.yml/badge.svg)](https://github.com/johnsonfash/forge-orm/actions/workflows/ci.yml)
[![examples](https://github.com/johnsonfash/forge-orm/actions/workflows/examples.yml/badge.svg)](https://github.com/johnsonfash/forge-orm/actions/workflows/examples.yml)
[![license](https://img.shields.io/npm/l/forge-orm?color=blue)](https://github.com/johnsonfash/forge-orm/blob/main/LICENSE)
[![types](https://img.shields.io/npm/types/forge-orm?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**[Documentation site](https://johnsonfash.github.io/forge-orm/)** ·
[Common jobs](https://github.com/johnsonfash/forge-orm/blob/main/docs/COMMON-JOBS.md) ·
[All docs](https://github.com/johnsonfash/forge-orm/blob/main/docs/README.md) ·
[Examples](https://github.com/johnsonfash/forge-orm/tree/main/examples) ·
[Changelog](https://github.com/johnsonfash/forge-orm/blob/main/CHANGELOG.md)

</div>

> **Upgrading from 2.x?** 3.0.0 has breaking changes and security fixes (SQL and MongoDB injection through request values). Read **[docs/UPGRADING.md](https://github.com/johnsonfash/forge-orm/blob/main/docs/UPGRADING.md)** before you bump.

---

A small, Prisma-shaped data layer for **MongoDB, PostgreSQL, MySQL, SQLite,
DuckDB and SQL Server**, plus PGlite and the browser (sqlite-wasm and
IndexedDB). You write your models once in plain TypeScript and the same query
code runs on any of them. No code generation, no query engine, no framework:
readable TypeScript over the official drivers.

```sh
npm install forge-orm
npm install pg          # plus the driver for your database (see Install)
```

```ts
import { createDb, f, model } from 'forge-orm';

const User = model('users', {
  id:    f.id(),
  email: f.string().unique(),
  name:  f.string(),
});

const db = await createDb({ url: process.env.DATABASE_URL!, schema: { user: User } });

await db.user.create({ data: { email: 'a@x.co', name: 'Alice' } });          // id is filled in
await db.user.findMany({ where: { name: { contains: 'Ali' } }, take: 10 });
```

The same code works whether `DATABASE_URL` is a Postgres, MySQL, SQLite,
DuckDB, SQL Server or Mongo connection string.

## Contents

* [Common jobs](#common-jobs)
* [Install](#install)
* [Quickstart by database](#quickstart-by-database) —
  [PostgreSQL](#postgresql) · [MySQL / MariaDB](#mysql--mariadb) · [SQLite](#sqlite) ·
  [MongoDB](#mongodb) · [DuckDB](#duckdb) · [SQL Server](#sql-server) · [Browser](#browser)
* [What you get](#what-you-get)
* [Where to read next](#where-to-read-next)
* [What forge is, and is not](#what-forge-is-and-is-not)
* [Contributing](#contributing)

## Common jobs

The everyday tasks and the call that does each one. The
[Common jobs](https://github.com/johnsonfash/forge-orm/blob/main/docs/COMMON-JOBS.md)
page has a short example for each. Check it before writing a direct driver call.

| Job | Call | Docs |
|---|---|---|
| Insert if missing, otherwise leave it | `upsert({ where, create, update: {} })` | [UPSERT](https://github.com/johnsonfash/forge-orm/blob/main/docs/UPSERT.md#do-nothing-upsert--insert-if-absent) |
| Create or update | `upsert({ where, create, update })` | [UPSERT](https://github.com/johnsonfash/forge-orm/blob/main/docs/UPSERT.md) |
| Did the upsert insert? | `upsert({ …, withCreated: true })` → `{ row, created }` | [UPSERT](https://github.com/johnsonfash/forge-orm/blob/main/docs/UPSERT.md#did-it-insert--withcreated) |
| Claim the next job (any database, Mongo too) | `updateFirst({ where: { status: 'queued' }, orderBy: { runAt: 'asc' }, data: { status: 'running' } })` | [LOCKING](https://github.com/johnsonfash/forge-orm/blob/main/docs/LOCKING.md#claiming-work-on-any-database--updatefirst--orderby) |
| Lock a row (PG / MySQL / MSSQL) | `tx.job.findFirst({ where, lock: 'update' })` | [LOCKING](https://github.com/johnsonfash/forge-orm/blob/main/docs/LOCKING.md) |
| Counter | `data: { n: { increment: 1 } }` | [MUTATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/MUTATIONS.md) |
| Remove a field | `data: { f: { unset: true } }` | [MUTATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/MUTATIONS.md#set-vs-unset) |
| Add to / remove from a list | `push` / `addToSet` (one value or an array) / `pull` | [MUTATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/MUTATIONS.md#list-column-ops--push-addtoset-pull-updatewhere) |
| Keep the last N in a list | `push: { each: [...], slice: -N }` | [COMMON-JOBS](https://github.com/johnsonfash/forge-orm/blob/main/docs/COMMON-JOBS.md#keep-the-last-n-in-a-list) |
| Update matching items in a list | `{ updateWhere: { where: { id: { in: ids } }, data: { read: true } } }` | [COMMON-JOBS](https://github.com/johnsonfash/forge-orm/blob/main/docs/COMMON-JOBS.md#update-matching-items-inside-a-list) |
| Update / delete one row, `null` if none | `updateFirst` / `deleteFirst` | [MUTATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/MUTATIONS.md) |
| A different update per row, one trip | `updateEach([{ where, data }, …])` | [MUTATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/MUTATIONS.md) |
| Filter by related rows | `where: { posts: { some: { … } } }` | [RELATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/RELATIONS.md) |
| Load relations and counts | `include: { posts: true, _count: { select: { posts: true } } }` | [RELATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/RELATIONS.md#_count-in-include) |
| Delete children with the parent | `rel.one(…, { onDelete: 'Cascade' })` | [RELATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/RELATIONS.md) |
| Catch typos in `where` | `createDb({ …, strict: true })` | [TYPES](https://github.com/johnsonfash/forge-orm/blob/main/docs/TYPES.md) |
| Make indexes exist (Mongo!) | `await db.$migrate()` at start-up | [INDEXES §13a](https://github.com/johnsonfash/forge-orm/blob/main/docs/INDEXES.md#13a-applying-indexes-at-runtime-mongo) |
| All-or-nothing writes | `db.$transaction(async (tx) => …)` | [TRANSACTIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/TRANSACTIONS.md) |
| Read a huge table | `for await (const r of db.x.findManyStream())` | [STREAMING](https://github.com/johnsonfash/forge-orm/blob/main/docs/STREAMING.md) |
| Distinct values | `findMany({ distinct: ['status'] })` | [QUERIES](https://github.com/johnsonfash/forge-orm/blob/main/docs/QUERIES.md) |
| Raw, when you really need it | `$queryRaw` / `$executeRaw` / `$runCommandRaw` | [RAW-SQL](https://github.com/johnsonfash/forge-orm/blob/main/docs/RAW-SQL.md) |

## Install

forge ships no driver of its own. Install only the one you use; each is an
optional peer dependency and loads the first time you query.

| Database | URL starts with | Install |
|---|---|---|
| PostgreSQL | `postgres://`, `postgresql://` | `npm install pg` |
| PGlite (embedded Postgres) | `pglite:` | `npm install @electric-sql/pglite` |
| MySQL / MariaDB | `mysql://` | `npm install mysql2` |
| SQLite | `sqlite:`, `file:` | `npm install better-sqlite3` |
| MongoDB | `mongodb://`, `mongodb+srv://` | `npm install mongodb` |
| DuckDB | `duckdb:` | `npm install @duckdb/node-api` |
| SQL Server | `mssql:`, `sqlserver:` | `npm install mssql` |
| Browser (SQLite) | `opfs:`, `opfs-sahpool:`, `:memory:` | `npm install @sqlite.org/sqlite-wasm` |
| Browser (IndexedDB) | `idb:`, `indexeddb:` | nothing |

Bundling for Lambda, Next.js or Vite SSR? Import from the per-database entry
(`forge-orm/postgres`, `forge-orm/mysql`, `forge-orm/sqlite`, `forge-orm/pglite`,
`forge-orm/mongo`, `forge-orm/duckdb`, `forge-orm/mssql`) so the bundler sees
the driver. On Workers / Edge, pass your own HTTP client with `driver`. See
[Connecting](https://github.com/johnsonfash/forge-orm/blob/main/docs/GUIDE.md#connecting)
and [DRIVERS](https://github.com/johnsonfash/forge-orm/blob/main/docs/DRIVERS.md).

## Quickstart by database

Each quickstart uses this schema:

```ts
// schema.ts
import { f, model, rel } from 'forge-orm';

export const User = model('users', {
  id:    f.id(),
  email: f.string().unique(),
  name:  f.string(),
}).relate(() => ({ posts: rel.many('post', { on: 'author_id', refs: 'id' }) }));

export const Post = model('posts', {
  id:        f.id(),
  author_id: f.objectId(),     // a reference: ObjectId on Mongo, a string key on SQL
  title:     f.string(),
}).relate(() => ({ author: rel.one('user', { on: 'author_id', refs: 'id', onDelete: 'Cascade' }) }));

export const schema = { user: User, post: Post };
```

### PostgreSQL

```ts
import { createDb } from 'forge-orm';
import { schema } from './schema';

const db = await createDb({ url: 'postgres://user:pass@localhost:5432/app', schema });
await db.$migrate();   // creates missing tables, columns and indexes (or run `npx forge push`)
```

PGlite is the same with `url: 'pglite:./data'`.
Deep dive: [POSTGRES](https://github.com/johnsonfash/forge-orm/blob/main/docs/POSTGRES.md).

### MySQL / MariaDB

```ts
const db = await createDb({ url: 'mysql://user:pass@localhost:3306/app', schema });
```

Create the tables with `npx forge push` (or `db.$migrateFiles()` for SQL files).
Deep dive: [MYSQL](https://github.com/johnsonfash/forge-orm/blob/main/docs/MYSQL.md).

### SQLite

```ts
const db = await createDb({ url: 'sqlite:./app.db', schema });
await db.$migrate();
```

Deep dive: [SQLITE](https://github.com/johnsonfash/forge-orm/blob/main/docs/SQLITE.md).

### MongoDB

```ts
const db = await createDb({ url: process.env.MONGO_URL!, schema });
await db.$migrate();   // REQUIRED, see below
```

> [!IMPORTANT]
> **Call `await db.$migrate()` at start-up on MongoDB.** Mongo creates
> collections on first write, but it does **not** create your indexes. Until
> `$migrate()` (or `npx forge push`) runs, `.unique()` is not enforced and
> duplicate "unique" rows can be written. `$migrate()` is safe on every boot:
> it writes nothing when the indexes already match.
> See [INDEXES §13a](https://github.com/johnsonfash/forge-orm/blob/main/docs/INDEXES.md#13a-applying-indexes-at-runtime-mongo).

Transactions need a replica set (Atlas is one). Mongo has no row locks: claim
work with a guarded `updateFirst`
([Common jobs](https://github.com/johnsonfash/forge-orm/blob/main/docs/COMMON-JOBS.md#claim-a-job--lock-a-row)).
Deep dive: [MONGO](https://github.com/johnsonfash/forge-orm/blob/main/docs/MONGO.md).

### DuckDB

```ts
const db = await createDb({ url: 'duckdb:./analytics.duckdb', schema });
```

Create the tables with `npx forge push`.
Deep dive: [DUCKDB](https://github.com/johnsonfash/forge-orm/blob/main/docs/DUCKDB.md).

### SQL Server

```ts
const db = await createDb({ url: 'mssql://sa:Pass@localhost:1433/app', schema });
```

Create the tables with `npx forge push`.
Deep dive: [MSSQL](https://github.com/johnsonfash/forge-orm/blob/main/docs/MSSQL.md).

### Browser

```ts
const db = await createDb({ url: 'idb:myapp', schema });    // IndexedDB, zero install
await db.$migrate();
```

For real SQL in the browser, use sqlite-wasm on OPFS. It needs a worker file
and a bundler step:
[BROWSER](https://github.com/johnsonfash/forge-orm/blob/main/docs/BROWSER.md) ·
[INDEXEDDB](https://github.com/johnsonfash/forge-orm/blob/main/docs/INDEXEDDB.md) ·
[BROWSER-FRAMEWORKS](https://github.com/johnsonfash/forge-orm/blob/main/docs/BROWSER-FRAMEWORKS.md) ·
[MOBILE](https://github.com/johnsonfash/forge-orm/blob/main/docs/MOBILE.md).

## What you get

* **The Prisma call shape**: `findMany`, `findUnique`, `create`, `update`,
  `upsert`, `delete`, `count`, `aggregate`, `groupBy`, nested `include`,
  relation filters, nested writes, `$transaction`.
* **Typed results with no codegen.** Types are inferred from your `model()`
  objects. [TYPES](https://github.com/johnsonfash/forge-orm/blob/main/docs/TYPES.md)
* **Atomic and list ops** on every database: `increment`, `min` / `max`,
  `push` (with `each` / `slice`), `addToSet`, `pull`, `updateWhere`, `unset`.
* **Geo** (`f.geoPoint()`, `near`, `withinPolygon`, `nearTo` sorted by the
  spatial index on Postgres), **vectors**
  (`f.vector(1536)`, `near`), **JSON paths** (`{ meta: { path: 'a.b', gte: 1 } }`)
  and **full-text search** (`.searchable()` + `search`), each compiled to the
  database's own feature.
  [GEO](https://github.com/johnsonfash/forge-orm/blob/main/docs/GEO.md) ·
  [VECTOR](https://github.com/johnsonfash/forge-orm/blob/main/docs/VECTOR.md) ·
  [JSON-PATH](https://github.com/johnsonfash/forge-orm/blob/main/docs/JSON-PATH.md) ·
  [FTS](https://github.com/johnsonfash/forge-orm/blob/main/docs/FTS.md)
* **Row locks** (`lock: 'update'`, `skipLocked`, `nowait`) on Postgres, MySQL
  and SQL Server.
* **Migrations**: `forge push`, `forge generate`, `forge migrate`, `forge diff`,
  `forge doctor`, and `db.$migrate()` at runtime.
  [MIGRATIONS](https://github.com/johnsonfash/forge-orm/blob/main/docs/MIGRATIONS.md) ·
  [CLI](https://github.com/johnsonfash/forge-orm/blob/main/docs/CLI.md)
* **Soft delete, views, events, `$explain`, streaming and raw SQL** when you
  need them.

## Where to read next

* **[Common jobs](https://github.com/johnsonfash/forge-orm/blob/main/docs/COMMON-JOBS.md)**: task → API, with examples.
* **[Docs index](https://github.com/johnsonfash/forge-orm/blob/main/docs/README.md)**: every page, grouped by topic.
* **[Full guide](https://github.com/johnsonfash/forge-orm/blob/main/docs/GUIDE.md)**: the long tour of schema, reads, writes, transactions, CLI, browser, performance and limits.
* **[Documentation site](https://johnsonfash.github.io/forge-orm/)**: the same pages with a sidebar and search.
* **[Examples](https://github.com/johnsonfash/forge-orm/tree/main/examples)**: 18 runnable apps, most one click away on StackBlitz.
* **[Changelog](https://github.com/johnsonfash/forge-orm/blob/main/CHANGELOG.md)**.

## What forge is, and is not

forge is a thin wrapper. It turns a Prisma-style call into the right query for
your database and runs it through the official driver (`pg`, `mysql2`,
`better-sqlite3`, `mongodb`, `@duckdb/node-api`, `mssql`).

Use it when you want one query API across more than one database, a dependency
small enough to read, and full autocomplete with no generated client.

It is **not** as mature as Prisma or Drizzle: fewer features, a smaller
ecosystem, no GUI, and one main author. Test your own queries before you trust
it with data that matters. The
[limitations](https://github.com/johnsonfash/forge-orm/blob/main/docs/GUIDE.md#limitations-and-honest-notes)
are listed plainly.

## Contributing

Issues and pull requests are welcome at
[github.com/johnsonfash/forge-orm](https://github.com/johnsonfash/forge-orm).
Clone, `npm install`, then `npm run forge:all` to run the full suite. Code is
organised one adapter per database under `src/adapters/`, with a shared query
layer in `src/ir/`. MIT licensed.
