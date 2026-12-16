import type { FieldDef } from '../../schema/types';

/** The SQL a column's DEFAULT clause holds on SQLite, or null when it has none. */
export function sqliteDefaultSql(field: FieldDef): string | null {
  if (!field.default) {
    if (field.kind === 'embedMany' && !field.optional) return `'[]'`;
    return null;
  }
  switch (field.default.kind) {
    case 'now':     return 'CURRENT_TIMESTAMP';
    case 'autoId':  return null; // user-supplied
    case 'literal': {
      const v = field.default.value;
      if (v === null) return 'NULL';
      if (typeof v === 'boolean') return v ? '1' : '0';
      if (typeof v === 'number')  return String(v);
      if (typeof v === 'string')  return sqliteString(v);
      return sqliteString(JSON.stringify(v));
    }
  }
  return null;
}

export function sqliteString(v: string): string {
  return `'${String(v).replace(/'/g, "''")}'`;
}
