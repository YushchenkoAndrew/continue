/**
 * True when the first `length` items of both arrays are the very same objects. Chat history items
 * are immutable (Redux keeps the old object for every message that did not change), so this tells
 * whether everything up to a message is as it was, without looking inside the messages.
 */
export function samePrefix<T>(
  a: readonly T[],
  b: readonly T[],
  length: number,
): boolean {
  if (a === b) return true;
  const n = Math.max(0, length);
  if (a.length < n || b.length < n) return false;
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
