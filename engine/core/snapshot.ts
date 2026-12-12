import type { CoreState } from "../contracts/lifecycle.ts";

// Use only for private JSON data that no other owner can change.
export function freezeOwned<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const child of Object.values(value)) freezeOwned(child);
  return Object.freeze(value);
}

// The reducer replaces a row on every edit, including the enclosing
// attempt when a response changes. The private tables themselves can
// change between publications, so never key a snapshot by table identity.
export const snapshotTables = [
  "workers",
  "assignments",
  "inbox",
  "messages",
  "receipts",
  "effects",
  "applications",
  "schedules",
  "attempts",
  "sessions",
  "contextUsage",
  "cancelled",
  "results",
  "outbox",
] as const satisfies readonly (keyof CoreState)[];

const snapshots = new WeakSet<CoreState>();

export function isFrozenSnapshot(state: CoreState): boolean {
  return snapshots.has(state);
}

export class StateSnapshots {
  private readonly rows = new WeakMap<object, object>();

  capture(state: CoreState): CoreState {
    // Clone new rows together to preserve internal aliases without exposing
    // any reference into live state.
    const pending = { ...state };
    for (const name of snapshotTables) {
      const rows: Record<string, object> = Object.create(null);
      const table = state[name];
      for (const key of Object.keys(table)) {
        const row = table[key];
        if (!this.rows.has(row)) rows[key] = row;
      }
      Object.assign(pending, { [name]: rows });
    }
    const snapshot = structuredClone(pending);
    for (const name of snapshotTables) {
      const table: Record<string, object> = { ...state[name] };
      for (const key of Object.keys(table)) {
        const row = table[key];
        let captured = this.rows.get(row);
        if (!captured) {
          captured = freezeOwned(snapshot[name][key]);
          this.rows.set(row, captured);
        }
        table[key] = captured;
      }
      Object.assign(snapshot, { [name]: Object.freeze(table) });
    }
    for (const value of Object.values(snapshot)) {
      if (!Object.isFrozen(value)) freezeOwned(value);
    }
    Object.freeze(snapshot);
    snapshots.add(snapshot);
    return snapshot;
  }
}
