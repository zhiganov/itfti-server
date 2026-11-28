import { recordsEqual } from '../rules/profile.js';

// Field-level changes between two records. updatedAt is bookkeeping, not a change.
export function diffRecords(before, after) {
  const names = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  names.delete('updatedAt');
  const diff = [];
  for (const field of [...names].sort()) {
    const b = before?.[field] ?? null;
    const a = after?.[field] ?? null;
    if (!recordsEqual(b, a)) diff.push({ field, before: b, after: a });
  }
  return diff;
}
