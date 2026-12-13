---
title: "Performance"
---

## Performance

What forge does on every query:

* **Statements are cached.** On SQLite (`better-sqlite3`) each SQL text is
  prepared once; Postgres through `postgres.js` uses prepared statements.
* **An include is one query per level, or one query in total on Postgres**,
  where each level is a JSON subquery in the parent's `SELECT`. A nested
  `take` / `skip` is still one query per level (a window function pages
  each parent).
* **Counts need no rows.** `updateMany`, `deleteMany` and `createMany` take
  the driver's count instead of `RETURNING *`, and `select: false` does the
  same for a single write.
* **Cascades on Mongo and DuckDB skip empty relations**, and with none the
  delete is one statement.

How it compares: `bench/compare/deep/` runs about fifty scenarios per
dialect, reads and writes, against the raw driver, Prisma, Drizzle, Kysely
and Knex, and checks that every engine returns the same rows. See
[bench/compare/README.md](../bench/compare/README.md):

```sh
BENCH_SEED=1000 BENCH_ITER=10 npm run forge:bench:deep -- --dialect=sqlite
```

On most scenarios forge is level with or faster than the fastest of Kysely
and Knex, and faster than Prisma 7 on almost all of them:

| dialect | forge faster | level (within 5%) | forge slower |
|---|---|---|---|
| SQLite | 38 | 9 | 2 |
| Postgres | 17 | 29 | 2 |
| MySQL | 9 | 33 | 7 |

Against the faster of Kysely and Knex (2.29.0, interleaved runs). The tables
side by side with Prisma, Drizzle, Kysely, Knex and the raw driver, and a
run with 1 ms of simulated network latency, are in
[docs/BENCHMARKS.md](/reference/benchmarks#results-2290). Where it is slower, and why:

* **It returns more.** `update` and `upsert` hand back the whole row, decoded;
  the Kysely and Knex versions return three columns or nothing. Use
  `select: false` when you do not need it. On MySQL, which has no
  `RETURNING`, the row costs a second statement.
* **It decodes values.** A `findMany` of 10 000 rows on SQLite turns every
  date and JSON column back into a `Date` or object; Knex returns the stored
  text. That is most of the gap on large reads and streams.
* **MySQL nested paged includes.** forge chooses per query between one JSON
  query and one query per level (Postgres too). For nested paged includes on
  MySQL the per-level plan is kept: Kysely's single JSON query is sometimes
  faster there, and about fifty times slower for an unpaged nested one.
* **Small MySQL writes** are 7–14% behind; forge's own JavaScript per call
  is a few microseconds, and `update` reads the row back (no `RETURNING`).
* **Mongo includes** take one round trip per level where a hand-written
  `$lookup` takes one; on the bench forge is still faster in time.

These are measured on localhost, where a round trip costs a fraction of a
millisecond. Across a network, the round trips forge saves matter more than
the microseconds it spends.

See more — **[docs/BENCHMARKS.md](/reference/benchmarks)** for the bench methodology, every shipped scenario, Prisma/Drizzle compare mode, profiling with clinic.js/0x, microbench traps (JIT warmup, GC pauses), and CI regression gating. **[docs/POOLING.md](/reference/pooling)** for connection-pool sizing per dialect and the per-runtime constraints (Lambda, Workers, Bun, pgbouncer). **[docs/CACHING.md](/reference/caching)** for DataLoader / Redis cache-aside / CDN patterns. **[docs/N-PLUS-ONE.md](/reference/n-plus-one)** for `include` vs DataLoader and how to detect query explosions via the event hook.

---
