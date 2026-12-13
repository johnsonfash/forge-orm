# forge-orm docs

Every page in this folder, grouped by what you are trying to do. Start with
**[Common jobs](./COMMON-JOBS.md)** if you have a task in mind ("insert if
missing", "claim a job", "push to a list") and want the one-line answer.

The same pages, with a sidebar and search:
**[johnsonfash.github.io/forge-orm](https://johnsonfash.github.io/forge-orm/)**.

## Getting started

| Page | What it covers |
|---|---|
| [Common jobs](./COMMON-JOBS.md) | Task → API, with a short example for each everyday job |
| [Full guide](./GUIDE.md) | The long tour: connecting, schema, reads, writes, transactions, CLI, browser, limits |
| [Model definition](./MODEL.md) | Every field type, id strategies, enums, views, generated columns, worked schemas |
| [Type safety](./TYPES.md) | `Row`, every `Infer*` helper, `ForgeOf`, strict mode, generic helpers |
| [Drivers](./DRIVERS.md) | Bring your own driver, every shipped wrapper, Neon / Turso / D1 / Bun |
| [vs drizzle-kit](./VS-DRIZZLE.md) | An honest feature-by-feature comparison |

## Queries

| Page | What it covers |
|---|---|
| [Queries](./QUERIES.md) | Every `where` operator with per-dialect emit, distinct, cursor pagination |
| [Pagination](./PAGINATION.md) | Cursor, offset, numbered, infinite scroll, total counts |
| [Aggregations](./AGGREGATIONS.md) | count / sum / avg / groupBy / having / distinct |
| [Window functions](./WINDOWS.md) | ROW_NUMBER, RANK, LAG/LEAD, top-N per group |
| [Streaming](./STREAMING.md) | `findManyStream`, memory profile, backpressure |
| [`$explain`](./EXPLAIN.md) | See a query without running it |
| [Raw SQL](./RAW-SQL.md) | `forgeSql`, `$queryRaw`, `$runCommandRaw`, and when you still need them |

## Writes

| Page | What it covers |
|---|---|
| [Mutations](./MUTATIONS.md) | create / update / delete, `updateFirst` / `deleteFirst`, `updateEach`, atomic and list ops |
| [Upsert](./UPSERT.md) | Per-dialect upsert, insert-if-absent, race semantics, `upsertMany` |
| [Batch ops](./BATCH.md) | `createMany` / `updateMany` / `deleteMany`, chunking, bind limits |
| [Idempotency keys](./IDEMPOTENCY.md) | Stripe-style keys on the atomic upsert, webhooks, job ids |
| [Soft delete](./SOFT-DELETE.md) | `softDelete` / `restore`, filtered includes and counts, purges |

## Relations and embedded data

| Page | What it covers |
|---|---|
| [Relations](./RELATIONS.md) | one / many / inverse, `some` / `every` / `none`, `_count`, cascades |
| [Foreign keys](./FOREIGN-KEYS.md) | REFERENCES emit, `onDelete` / `onUpdate`, composite keys |
| [Embeds](./EMBED.md) | `f.embed` / `f.embedMany` / `f.json`, `$elemMatch`, list-item updates |
| [JSON path queries](./JSON-PATH.md) | `path` filters per dialect, indexing, null markers |
| [Preventing N+1](./N-PLUS-ONE.md) | `include` vs DataLoader, detection through events |

## Transactions and concurrency

| Page | What it covers |
|---|---|
| [Transactions](./TRANSACTIONS.md) | The ambient session, savepoints, isolation, deadlock retry, Mongo replica sets |
| [Locking](./LOCKING.md) | `lock:` on reads, SKIP LOCKED queues, claiming on Mongo, advisory locks |
| [Concurrency control](./CONCURRENCY.md) | Optimistic version columns, ETag / If-Match, retries |

## Search, geo and vectors

| Page | What it covers |
|---|---|
| [Full-text search](./FTS.md) | Each dialect's FTS engine, ranking, hybrid BM25 + vector |
| [Geo](./GEO.md) | `geoPoint`, `near` / `withinPolygon`, SRIDs, PostGIS |
| [Vectors and RAG](./VECTOR.md) | `f.vector`, HNSW / IVFFlat, pipelines, evaluation |

## Field types and values

| Page | What it covers |
|---|---|
| [Primary keys](./PRIMARY-KEYS.md) | UUIDv4 vs v7 vs ULID vs Snowflake vs serial |
| [UUID / ULID / Snowflake](./UUID.md) | Bit layouts, generators, sortability, ObjectId |
| [Enums](./ENUMS.md) | `f.enumOf`, per-dialect emit, adding values online |
| [Dates and times](./DATES.md) | `f.dateTime` / `f.date` / `f.time`, time zones, DST |
| [Decimal and money](./DECIMAL.md) | `f.decimal`, integer cents, precision quirks |
| [Binary columns](./BINARY.md) | `f.bytes()`, `maxBytes`, per-dialect storage |
| [Brand types](./BRAND-TYPES.md) | Nominal ids and money/time invariants |
| [Runtime validation](./RUNTIME-VALIDATION.md) | zod at the boundary, OpenAPI, form resolvers |

## Schema and migrations

| Page | What it covers |
|---|---|
| [Indexes](./INDEXES.md) | Every index option, drift, and `$migrate()` on Mongo (§13a) |
| [Migrations](./MIGRATIONS.md) | `forge generate`, `renamedFrom`, `migrate status`, drift, runtime `$migrate` |
| [`forge push`](./PUSH.md) | Push semantics, extensions, dry runs |
| [`forge diff`](./DIFF.md) | Drift rules, drift apply, CI gating |
| [Rollback](./ROLLBACK.md) | Snapshot rollback, forward-only, emergency restore |
| [Schema versioning](./VERSIONING.md) | Additive-only rules, expand / contract |
| [CHECK constraints](./CHECKS.md) | DB-enforced row rules, Mongo `$jsonSchema` |
| [Generated columns](./GENERATED-COLUMNS.md) | STORED vs VIRTUAL, indexable JSON extracts |
| [Views](./VIEWS.md) | `CREATE VIEW`, updatable rules, Mongo views |
| [Materialized views](./MATERIALIZED-VIEWS.md) | Refresh strategies, emulation where missing |
| [Triggers](./TRIGGERS.md) | DB-side code, audit triggers, change-stream alternative |
| [Seeding](./SEED.md) | Idempotent seeds, factories, deterministic random |
| [CLI reference](./CLI.md) | Every `forge` subcommand, flag and exit code |
| [`forge doctor`](./DOCTOR.md) | Live capability probe and fix recipes |

## Per database

| Page | What it covers |
|---|---|
| [PostgreSQL](./POSTGRES.md) | Drivers, JSONB, arrays, extensions, RLS, pgbouncer |
| [MySQL / MariaDB](./MYSQL.md) | 5.7 vs 8.x, charset, FULLTEXT, spatial, online DDL |
| [SQLite (server)](./SQLITE.md) | better-sqlite3 / libsql / bun, PRAGMAs, WAL, ALTER limits |
| [MongoDB](./MONGO.md) | Relational-to-document mapping, indexes, Atlas, change streams |
| [DuckDB](./DUCKDB.md) | Analytics, Parquet / CSV, S3, ATTACH |
| [SQL Server](./MSSQL.md) | `MERGE` upsert, snapshot isolation, geography, Azure SQL |
| [IndexedDB](./INDEXEDDB.md) | Zero-install browser storage, planner, migrations, quotas |
| [SQLCipher](./SQLCIPHER.md) | Encrypted SQLite, key derivation, rekey |

## Browser and mobile

| Page | What it covers |
|---|---|
| [Browser (sqlite-wasm)](./BROWSER.md) | OPFS, worker, bundlers, `$migrate`, browserDoctor, multi-tab |
| [Browser frameworks](./BROWSER-FRAMEWORKS.md) | React, Next.js, Vue, Svelte, Angular, Astro, Tauri recipes |
| [React](./REACT.md) | Hooks, TanStack Query, Suspense, optimistic updates |
| [Mobile](./MOBILE.md) | React Native, Expo, Capacitor, Tauri, sync |

## Servers and operations

| Page | What it covers |
|---|---|
| [Backend](./BACKEND.md) | Fastify, NestJS, Hono, pools, queues, health checks |
| [Deployment](./DEPLOYMENT.md) | Env per stage, zero downtime, serverless vs containers |
| [AWS Lambda](./LAMBDA.md) | Handler-scope pools, RDS Proxy, cold starts |
| [Workers / Edge](./WORKERS.md) | Cloudflare Workers, Vercel Edge, D1, Hyperdrive |
| [Connection pooling](./POOLING.md) | Pool sizing per dialect and runtime |
| [Backup and restore](./BACKUP-RESTORE.md) | Per-dialect tools, PITR, restore drills |
| [Multi-tenant](./MULTI-TENANT.md) | Shared schema vs per-tenant, `scopedDb`, RLS |
| [Sharding](./SHARDING.md) | Shard keys, routing, resharding |
| [Watch / change feeds](./WATCH.md) | Change streams, LISTEN/NOTIFY, binlog |
| [Caching](./CACHING.md) | DataLoader, Redis cache-aside, invalidation |
| [Benchmarks](./BENCHMARKS.md) | `forge:bench`, Prisma / Drizzle compare mode |

## Observability and errors

| Page | What it covers |
|---|---|
| [Events](./EVENTS.md) | `QueryEvent`, `semanticOp`, subscribers |
| [Logging](./LOGGING.md) | Pino / Winston wiring, redaction, correlation |
| [Tracing](./TRACING.md) | OpenTelemetry spans and exporters |
| [Metrics](./METRICS.md) | Prometheus, histograms, dashboards |
| [Errors](./ERRORS.md) | Every error class, per-dialect codes, retry classes |
| [Audit log](./AUDIT-LOG.md) | Three audit shapes, actor capture, hash chains |

## Security

| Page | What it covers |
|---|---|
| [Security](./SECURITY.md) | Parameterised queries, RLS, masking, compliance patterns |
| [Encryption](./ENCRYPTION.md) | At rest, in transit, field level, key rotation |
| [Database auth](./AUTH.md) | Passwords vs IAM vs mTLS, secret rotation |

## Testing

| Page | What it covers |
|---|---|
| [Testing](./TESTING.md) | In-memory SQLite, rollback reset, event assertions |
| [Integration testing](./INTEGRATION-TESTING.md) | testcontainers, Docker Compose, CI matrix |
| [Fixtures and factories](./FIXTURES.md) | Typed factories, seeded random, snapshots |
