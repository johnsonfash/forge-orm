// A geoPoint in a projected system (3857 Web Mercator, UTM, national grids).
// Postgres stores it as geometry(Point, srid), but every value and search
// point went through ST_GeogFromText, which PostGIS refuses for a projected
// SRID ("Only lon/lat coordinate systems are supported in geography") — so
// create, near, nearTo and withinPolygon all failed. MySQL measured with
// ST_Distance_Sphere (refused for projected systems) and wrote the point
// lat-first; SQL Server stored it as geography (refused); MongoDB treated the
// metres as degrees.

import { f, model } from '../schema/core';
import { createDb } from '../factory';
import { buildSelect } from '../ir/build';
import { compileSelect as mssqlSelect } from '../adapters/mssql/compile-from-ir';
import { compileSelect as mysqlSelect } from '../adapters/mysql/compile-from-ir';
import { compileSelect as sqliteSelect } from '../adapters/sqlite/compile-from-ir';
import { compileSelect as mongoSelect } from '../adapters/mongo/compile-from-ir';
import { MssqlDialect } from '../adapters/mssql/dialect';
import { openIndexedDb } from './_live-dbs';

const Site = model('gp_sites', {
  id: f.id({ type: 'string' }),
  name: f.string(),
  at: f.geoPoint({ srid: 3857 }),
});
const Spot = model('gp_spots', {
  id: f.id({ type: 'string' }),
  at: f.geoPoint(),
});
const schema = { Site, Spot };

// Web Mercator metres around Lagos.
const A = { lng: 377_000, lat: 721_000 };
const B = { lng: 377_300, lat: 721_400 };   // 500 m from A
const C = { lng: 390_000, lat: 730_000 };   // ~15.8 km from A

async function openPostgis(): Promise<{ db: any; close(): Promise<void> } | null> {
  const { Pool } = require('pg');
  const { pgDriver } = require('../adapters/postgres/driver');
  const { buildSchemaDDL } = require('../adapters/postgres/ddl');
  const { applyMigration } = require('../adapters/postgres/migrate');
  const name = `forge_spec_geo_${process.pid}_${Date.now() % 1e8}`;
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
  return { db, close };
}

describe('Postgres + PostGIS, srid 3857', () => {
  let live: Awaited<ReturnType<typeof openPostgis>> = null;
  beforeAll(async () => {
    live = await openPostgis();
    if (!live) return;
    await live.db.Site.create({ data: { id: 'a', name: 'A', at: A } });
    await live.db.Site.create({ data: { id: 'b', name: 'B', at: B } });
    await live.db.Site.create({ data: { id: 'c', name: 'C', at: C } });
    await live.db.Spot.create({ data: { id: 's1', at: { lng: 3.38, lat: 6.52 } } });
  }, 30_000);
  afterAll(async () => { await live?.close(); });

  it('near measures in the system\'s metres', async () => {
    if (!live) return;
    const rows = await live.db.Site.findMany({ where: { at: { near: { ...A, withinMeters: 600 } } }, orderBy: { id: 'asc' } });
    expect(rows.map((r: { id: string }) => r.id)).toEqual(['a', 'b']);
  });

  it('nearTo sorts by planar distance', async () => {
    if (!live) return;
    const rows = await live.db.Site.findMany({ orderBy: { at: { nearTo: C } } });
    expect(rows.map((r: { id: string }) => r.id)).toEqual(['c', 'b', 'a']);
    expect(Math.round(rows[1]._distanceMeters)).toBe(Math.round(Math.hypot(C.lng - B.lng, C.lat - B.lat)));
  });

  it('withinPolygon', async () => {
    if (!live) return;
    const ring = [{ lng: 376_000, lat: 720_000 }, { lng: 378_000, lat: 720_000 }, { lng: 378_000, lat: 722_000 }, { lng: 376_000, lat: 722_000 }];
    const rows = await live.db.Site.findMany({ where: { at: { withinPolygon: ring } }, orderBy: { id: 'asc' } });
    expect(rows.map((r: { id: string }) => r.id)).toEqual(['a', 'b']);
  });

  it('4326 is unchanged', async () => {
    if (!live) return;
    const rows = await live.db.Spot.findMany({ where: { at: { near: { lng: 3.381, lat: 6.521, withinMeters: 500 } } } });
    expect(rows.map((r: { id: string }) => r.id)).toEqual(['s1']);
  });
});

describe('the other databases, srid 3857', () => {
  const near = (args: unknown) => buildSelect('Site', Site as never, args as never, 'many');

  it('MySQL writes x y and measures with ST_Distance', () => {
    const a = mysqlSelect(near({ where: { at: { near: { ...A, withinMeters: 600 } } } }), Site as never);
    expect(a.sql).toContain('ST_Distance(');
    expect(a.sql).not.toContain('ST_Distance_Sphere');
    expect(a.params).toContain(`POINT(${A.lng} ${A.lat})`);
  });

  it('SQL Server stores geometry, not geography', () => {
    expect(MssqlDialect.columnType(Site.fields.at as never)).toBe('GEOMETRY');
    expect(MssqlDialect.columnType(Spot.fields.at as never)).toBe('GEOGRAPHY');
    const a = mssqlSelect(near({ where: { at: { near: { ...A, withinMeters: 600 } } } }), Site as never);
    expect(a.sql).toContain('geometry::STGeomFromText');
  });

  it('SpatiaLite measures planar (no ellipsoid flag)', () => {
    const a = sqliteSelect(near({ where: { at: { near: { ...A, withinMeters: 600 } } } }), Site as never);
    expect(a.sql).toMatch(/Distance\("gp_sites"\."at", MakePoint\(\?, \?, 3857\)\) </);
  });

  it('MongoDB refuses: GeoJSON is WGS84 only', () => {
    expect(() => mongoSelect(near({ where: { at: { near: { ...A, withinMeters: 600 } } } }), Site as never))
      .toThrow(/only work on WGS84/);
  });

  it('the JSON fallback refuses a projected srid at definition', () => {
    expect(() => f.geoPoint({ srid: 3857, fallback: true })).toThrow(/longitude \/ latitude system/);
  });
});

describe('IndexedDB, srid 3857', () => {
  it('measures planar distance', async () => {
    const live = await openIndexedDb(schema);
    try {
      await live.db.Site.create({ data: { id: 'a', name: 'A', at: A } });
      await live.db.Site.create({ data: { id: 'b', name: 'B', at: B } });
      await live.db.Site.create({ data: { id: 'c', name: 'C', at: C } });
      const rows = await live.db.Site.findMany({ where: { at: { near: { ...A, withinMeters: 600 } } } });
      expect(rows.map((r: { id: string }) => r.id).sort()).toEqual(['a', 'b']);
    } finally {
      await live.close();
    }
  });
});

describe('MySQL, srid 3857 (live)', () => {
  it('stores x y and finds by planar distance', async () => {
    const { openMysql } = require('./_live-dbs');
    const live = await openMysql(schema);
    if (!live) return;
    try {
      await live.db.Site.create({ data: { id: 'a', name: 'A', at: A } });
      await live.db.Site.create({ data: { id: 'b', name: 'B', at: B } });
      await live.db.Site.create({ data: { id: 'c', name: 'C', at: C } });
      const rows = await live.db.Site.findMany({ where: { at: { near: { ...A, withinMeters: 600 } } }, orderBy: { id: 'asc' } });
      expect(rows.map((r: { id: string }) => r.id)).toEqual(['a', 'b']);
      const sorted = await live.db.Site.findMany({ orderBy: { at: { nearTo: C } } });
      expect(sorted.map((r: { id: string }) => r.id)).toEqual(['c', 'b', 'a']);
    } finally {
      await live.close();
    }
  });
});
