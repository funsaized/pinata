import { freezeOwned } from "../core/snapshot.ts";

export { freezeOwned };

// Runtime callers and hooks may share a frozen snapshot, never a mutable projection.
export function immutable<T>(value: T): T {
  return freezeOwned(structuredClone(value));
}
