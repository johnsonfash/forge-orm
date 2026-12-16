// Postgres `orderBy: { col: { nearTo } }` sorts with PostGIS `<->`, which a
// GiST index answers nearest-first and stops after LIMIT rows. It used to sort
// on the selected ST_Distance, which no index can serve: every matching row
// was measured and sorted (2-3x slower than raw `<->` on 62k places, ~100x
// with no radius). `_distanceMeters` stays the exact ST_Distance.

import { f, model } from '../schema/core';
import type { ModelDef } from '../schema/types';
import { createDb } from '../factory';
import { buildPostgresCompileApi } from '../adapters/postgres/compile';

const P = { lng: 3.3792, lat: 6.5244 };

describe('nearTo ORDER BY on Postgres', () => {
  const at = (geo?: { srid?: number }) => model('kp_places', { id: f.id(), at: f.geoPoint(geo as any) }) as unknown as ModelDef<any>;

  it('geography (4326): <-> on the column, exact distance still selected', () => {
    const a = buildPostgresCompileApi(at()).findMany({ orderBy: { at: { nearTo: P } }, take: 5 });
    expect(a.sql).toMatch(/ST_Distance\("kp_places"\."at", ST_GeogFromText\(\$1\)\) AS "_distanceMeters"/);
    expect(a.sql).toMatch(/ORDER BY "kp_places"\."at" <-> ST_GeogFromText\(\$2\) ASC LIMIT 5/);
    expect(a.params).toEqual([`SRID=4326;POINT(${P.lng} ${P.lat})`, `SRID=4326;POINT(${P.lng} ${P.lat})`]);
  });

  it('projected geometry (3857): <-> is the planar distance itself', () => {
    const a = buildPostgresCompileApi(at({ srid: 3857 })).findMany({ orderBy: { at: { nearTo: { lng: 377000, lat: 721000 } } } });
    expect(a.sql).toMatch(/ORDER BY "kp_places"\."at" <-> ST_GeomFromEWKT\(\$2\) ASC/);
  });

  it('a non-4326 lon/lat system is cast to geography, so it keeps sorting on the exact distance', () => {
    const a = buildPostgresCompileApi(at({ srid: 4269 })).findMany({ orderBy: { at: { nearTo: P } } });
    expect(a.sql).toMatch(/ORDER BY "_distanceMeters" ASC/);
    expect(a.sql).not.toMatch(/<->/);
  });
});

async function openPostgis(schema: Record<string, unknown>): Promise<{ db: any; pool: any; close(): Promise<void> } | null> {
  const { Pool } = require('pg');
  const { pgDriver } = require('../adapters/postgres/driver');
  const { buildSchemaDDL } = require('../adapters/postgres/ddl');
  const { applyMigration } = require('../adapters/postgres/migrate');
  const name = `forge_spec_knn_${process.pid}_${Date.now() % 1e8}`;
  const admin = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:5432/postgres', connectionTimeoutMillis: 1000 });
  try { await admin.query(`CREATE DATABASE ${name}`); } catch { await admin.end().catch(() => {}); return null; }
  const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:5432/${name}`, max: 4 });
  const close = async () => {
    await pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await admin.end().catch(() => {});
  };
  try { await pool.query('CREATE EXTENSION postgis'); } catch { await close(); return null; }
  await applyMigration(pool, buildSchemaDDL(schema as never));
  const db: any = await createDb({ schema, driver: pgDriver(pool) } as never);
  return { db, pool, close };
}

describe('Postgres + PostGIS: nearTo uses the GiST index', () => {
  const Place = model('kp_live', {
    id: f.id({ type: 'string' }),
    at: f.geoPoint(),
  }, { indexes: [{ keys: { at: 1 }, method: 'spatial' }] });
  const schema = { place: Place };
  let live: Awaited<ReturnType<typeof openPostgis>> = null;

  beforeAll(async () => {
    live = await openPostgis(schema);
    if (!live) return;
    await live.pool.query(`INSERT INTO kp_live (id, at)
      SELECT 'p' || g, ST_SetSRID(ST_MakePoint(3.10 + ((g::bigint * 7919) % 100000) / 100000.0 * 0.55,
                                               6.35 + ((g::bigint * 104729) % 100000) / 100000.0 * 0.55), 4326)::geography
      FROM generate_series(1, 20000) g`);
    await live.pool.query('ANALYZE kp_live');
  }, 60_000);
  afterAll(async () => { await live?.close(); });

  it('EXPLAIN shows an index-ordered scan, with and without a radius; rows match raw <->', async () => {
    if (!live) return;
    const ewkt = `SRID=4326;POINT(${P.lng} ${P.lat})`;
    for (const where of [{}, { at: { near: { ...P, withinMeters: 25_000 } } }]) {
      const args = { where, orderBy: { at: { nearTo: P } }, take: 10 };
      const art = live.db.place.compile.findMany(args);
      const plan = (await live.pool.query(`EXPLAIN (COSTS OFF) ${art.sql}`, art.params)).rows.map((r: any) => r['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/Index Scan using \S+ on kp_live/);
      expect(plan).toMatch(/Order By: \(at <->/);
      expect(plan).not.toMatch(/Sort Key/);

      const rows = await live.db.place.findMany(args);
      const raw = (await live.pool.query(
        `SELECT id, ST_Distance(at, $1::geography) AS m FROM kp_live ORDER BY at <-> $1::geography LIMIT 10`, [ewkt],
      )).rows;
      expect(rows.map((r: any) => r.id)).toEqual(raw.map((r: any) => r.id));
      rows.forEach((r: any, i: number) => expect(r._distanceMeters).toBeCloseTo(Number(raw[i].m), 6));
    }
  });
});
