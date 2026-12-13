// SQL Server upsert: MERGE holds a range lock (HOLDLOCK), so two upserts
// racing for one absent key cannot both take the INSERT branch, and
// `withCreated` reads MERGE's $action instead of reading the row first.
import { f, model } from '../schema/core';
import { buildUpdate } from '../ir/build';
import { compileUpdate } from '../adapters/mssql/compile-from-ir';
import { CREATED_FLAG } from '../ir/types';

const Job = model('jobs', {
  id: f.id({ type: 'string' }),
  key: f.string().unique(),
  runs: f.int().default(0),
});

const node = (reportCreated: boolean) => {
  const n = buildUpdate('job', Job as any, {
    where: { key: 'a' }, data: { runs: { increment: 1 } }, many: false,
    upsertCreate: { id: 'j1', key: 'a', runs: 0 },
  } as any);
  if (reportCreated) n.reportCreated = true;
  return n;
};

describe('mssql MERGE upsert', () => {
  it('locks the key range so a racing upsert cannot insert twice', () => {
    expect(compileUpdate(node(false), Job as any).sql).toMatch(/^MERGE INTO \[jobs\] WITH \(HOLDLOCK\) AS tgt /);
  });
  it('reports which branch ran when asked', () => {
    const sql = compileUpdate(node(true), Job as any).sql;
    expect(sql).toContain(`OUTPUT INSERTED.*, CASE WHEN $action = 'INSERT' THEN 1 ELSE 0 END AS [${CREATED_FLAG}];`);
  });
  it('adds no flag column otherwise', () => {
    expect(compileUpdate(node(false), Job as any).sql).not.toContain(CREATED_FLAG);
  });
});
