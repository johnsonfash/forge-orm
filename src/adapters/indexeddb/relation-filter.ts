// Relation filters (`some` / `every` / `none` / `is` / `isNot`) on IndexedDB.
//
// There is no join, so each relation node is answered by scanning the target
// store for the matching children and replaced by an `in` / `notIn` leaf on
// the parent's key. Before this the predicate compiler treated a relation
// node as "always true", so every relation filter matched every row.

import type { WhereTree } from '../../ir/types';
import type { ModelDef } from '../../schema/types';
import type { SchemaShape } from '../../schema/active';
import { softDeleteField } from '../../ir/build/soft-delete';
import { unknownTargetError } from '../../ir/build/where';
import { planSelect } from './planner';
import { cursorScan } from './cursor-scan';

export function hasRelationNode(t: WhereTree | undefined | null): boolean {
  if (!t) return false;
  switch (t.kind) {
    case 'relation': return true;
    case 'and': case 'or': return t.children.some(hasRelationNode);
    case 'not': return hasRelationNode(t.child);
    default: return false;
  }
}

export async function resolveRelationFilters(
  db: IDBDatabase,
  schema: SchemaShape,
  model: ModelDef<any>,
  tree: WhereTree | undefined,
): Promise<WhereTree | undefined> {
  if (!tree || !hasRelationNode(tree)) return tree;
  switch (tree.kind) {
    case 'and':
    case 'or':
      return { kind: tree.kind, children: await Promise.all(tree.children.map((c) => resolveRelationFilters(db, schema, model, c) as Promise<WhereTree>)) };
    case 'not':
      return { ...tree, child: (await resolveRelationFilters(db, schema, model, tree.child))! };
    case 'leaf':
      return tree;
  }
  const rel = model.relations()[tree.relation];
  if (!rel) throw new Error(`[forge] '${model.collection}' has no relation '${tree.relation}' to filter on.`);
  const target = schema[rel.target] as unknown as ModelDef<any> | undefined;
  if (!target) throw unknownTargetError(model, tree.relation, rel.target);
  const owning = model.fields[rel.on] != null;
  const parentField = owning ? rel.on : rel.refs;
  const childKey = owning ? rel.refs : rel.on;

  const nested = await resolveRelationFilters(db, schema, target, tree.nested ?? undefined);
  const negate = tree.mode === 'every' && nested != null;
  const parts: WhereTree[] = [{ kind: 'leaf', field: childKey, op: 'ne', value: null }];
  const sd = tree.withDeleted ? undefined : softDeleteField(target);
  if (sd) parts.push({ kind: 'leaf', field: sd, op: 'eq', value: null });
  if (nested) parts.push(negate ? { kind: 'not', child: nested } : nested);
  const rows = await cursorScan(db, { storeName: target.collection, plan: planSelect(target, { kind: 'and', children: parts }) });
  const keys = [...new Set(rows.map((r) => r[childKey]))];
  const found = tree.mode === 'some' || tree.mode === 'is' || (tree.mode === 'every' && !negate);
  // "No matching related row" includes rows with no link at all: a NOT
  // around IN keeps them (notIn now skips nulls, as on SQL).
  const leaf: WhereTree = { kind: 'leaf', field: parentField, op: 'in', value: keys };
  return found ? leaf : { kind: 'not', child: leaf, plain: true };
}
