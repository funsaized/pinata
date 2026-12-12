// Runtime callers and hooks may share a frozen snapshot, never a mutable projection.
export function immutable<T>(value: T): T {
  return freezeOwned(structuredClone(value));
}

// Use only for private JSON data that no other owner can change.
export function freezeOwned<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const child of Object.values(value)) freezeOwned(child);
  return Object.freeze(value);
}
