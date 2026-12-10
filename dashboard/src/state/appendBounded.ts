/** Append items and keep at most `cap` newest entries. Returns a new array. */
export function appendBounded<T>(arr: readonly T[], items: readonly T[], cap: number): T[] {
  if (cap <= 0) return [];
  const next = arr.concat(items);
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Prepend items (given oldest first) so the result is newest first, keeping at most `cap`. */
export function prependBounded<T>(arr: readonly T[], itemsOldestFirst: readonly T[], cap: number): T[] {
  if (cap <= 0) return [];
  const next = [...itemsOldestFirst].reverse().concat(arr);
  return next.length > cap ? next.slice(0, cap) : next;
}
