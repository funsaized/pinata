import { transitionSchema, type CoreState, type Transition } from "../contracts/lifecycle.ts";

// Use only for private JSON data that no other owner can change.
export function freezeOwned<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const child of Object.values(value)) freezeOwned(child);
  return Object.freeze(value);
}

// Only the exact detached JSON value checked here can cross both the
// projection and journal boundaries without another parse or copy.
const validated = new WeakSet<object>();

export function validatedTransition(input: unknown): Transition {
  const transition = freezeOwned(transitionSchema.parse(input));
  validated.add(transition);
  return transition;
}

export function isValidatedTransition(value: unknown): value is Transition {
  return value !== null && typeof value === "object" && validated.has(value);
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
const tables = new Set<string>(snapshotTables);

export function isFrozenSnapshot(state: CoreState): boolean {
  return snapshots.has(state);
}

// Reducer values are JSON records and arrays. Detach and freeze them in
// one pass. A response table can change in place, so only remember nested
// objects within a single capture, even when their parent row is reusable.
function copyFrozen(value: object, copies: WeakMap<object, object>): object {
  const previous = copies.get(value);
  if (previous) return previous;
  const copy: object = Array.isArray(value) ? value.slice() : { ...value };
  copies.set(value, copy);
  for (const key of Object.keys(copy)) {
    const child: unknown = Reflect.get(copy, key);
    if (child && typeof child === "object") Reflect.set(copy, key, copyFrozen(child, copies));
  }
  return Object.freeze(copy);
}

export class StateSnapshots {
  private readonly rows = new WeakMap<object, object>();

  private captureRow<T extends object>(row: T, copies?: WeakMap<object, object>): T {
    let captured = this.rows.get(row);
    if (!captured) {
      captured = copyFrozen(row, copies ?? new WeakMap());
      this.rows.set(row, captured);
    }
    // Keys are exact reducer rows. A detached copy has the same JSON shape.
    return captured as T;
  }

  receipt(row: CoreState["receipts"][string]): typeof row.receipt {
    return this.captureRow(row).receipt;
  }

  capture(state: CoreState): CoreState {
    const copies = new WeakMap<object, object>();
    const snapshot = { ...state };
    for (const [name, value] of Object.entries(state)) {
      if (!tables.has(name) && value && typeof value === "object")
        Object.assign(snapshot, { [name]: copyFrozen(value, copies) });
    }
    for (const name of snapshotTables) {
      const table: Record<string, object> = { ...state[name] };
      for (const key of Object.keys(table)) table[key] = this.captureRow(table[key], copies);
      Object.assign(snapshot, { [name]: Object.freeze(table) });
    }
    Object.freeze(snapshot);
    snapshots.add(snapshot);
    return snapshot;
  }
}
