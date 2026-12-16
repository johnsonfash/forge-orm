// NOT with SQL's three-valued logic, for the databases that have none
// (MongoDB, IndexedDB). On SQL a comparison against a NULL column is
// unknown, not false, so `NOT (status = 'x')` skips rows whose status is
// null, while `NOT (a = 1 AND b = 2)` keeps a row with a null `a` and b = 3,
// because `b = 2` alone makes the AND false.
//
// `whereFalse(tree)` is the filter "tree is definitely false": the AND of a
// false-filter is the OR of its children's, the OR's is the AND, a NOT's is
// its child as written, and a comparison is false only where its field is
// set and the comparison fails.

import type { WhereLeaf, WhereTree } from './types';

export function whereFalse(tree: WhereTree): WhereTree {
  switch (tree.kind) {
    case 'and': return { kind: 'or', children: tree.children.map(whereFalse) };
    case 'or': return { kind: 'and', children: tree.children.map(whereFalse) };
    // Either kind of NOT is false exactly where its child is true.
    case 'not': return tree.child;
    case 'relation': return { kind: 'not', child: tree, plain: true };
    case 'leaf': {
      const negated: WhereTree = { kind: 'not', child: tree, plain: true };
      const guards = nullGuards(tree);
      return guards.length ? { kind: 'and', children: [...guards, negated] } : negated;
    }
  }
}

// The fields that must be set for the leaf to be true or false rather than
// unknown. None for the tests SQL answers for a NULL too: IS NULL, IS NOT
// NULL, emptiness, and IN / NOT IN of an empty list (FALSE / TRUE).
function nullGuards(leaf: WhereLeaf): WhereTree[] {
  const { op, value } = leaf;
  if ((op === 'eq' || op === 'ne') && value == null && leaf.rhsField === undefined) return [];
  if (op === 'isEmpty') return [];
  if ((op === 'in' || op === 'nin') && Array.isArray(value) && value.length === 0) return [];
  if (op === 'jsonPath') {
    if (!leaf.jsonPath) return [];
    if ((leaf.jsonPath.subOp === 'eq' || leaf.jsonPath.subOp === 'ne') && value == null) return [];
    return [{ kind: 'leaf', field: leaf.field, op: 'jsonPath', value: null, jsonPath: { path: leaf.jsonPath.path, subOp: 'ne' } }];
  }
  const guards: WhereTree[] = [{ kind: 'leaf', field: leaf.field, op: 'ne', value: null }];
  if (leaf.rhsField !== undefined) guards.push({ kind: 'leaf', field: leaf.rhsField, op: 'ne', value: null });
  return guards;
}
