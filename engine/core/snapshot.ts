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
  return freezeValidated(transitionSchema.parse(input));
}

function freezeValidated(transition: Transition): Transition {
  freezeOwned(transition);
  validated.add(transition);
  return transition;
}

// Parse the complete input before yielding. Only a private, frozen
// transition may be registered for reuse by the writer and reducer.
export function* validateInSteps(input: unknown): Generator<void, Transition> {
  const transition = transitionSchema.parse(input);
  yield;
  return freezeValidated(transition);
}

export function isValidatedTransition(value: unknown): value is Transition {
  return value !== null && typeof value === "object" && validated.has(value);
}

export function isLargeAcceptance(transition: Transition): boolean {
  // Validating a worker also checks its frozen definition and grants.
  // A control receipt can refer to many more existing assignments.
  // This hint runs before validation too. Leave malformed inputs to the schema.
  if (transition?.kind !== "accepted" && transition?.kind !== "control_accepted") return false;
  return (
    (transition.kind === "accepted" && transition.workers?.length >= 64) ||
    transition.receipt?.resolved?.length >= 256
  );
}

// The reducer replaces a row on every edit, including the enclosing
// attempt when a response changes. The writer can edit tables in place.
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

export function isRowTable(name: string): name is (typeof snapshotTables)[number] {
  return tables.has(name);
}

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

// Fill each table once without inherited setters for opaque IDs like
// "__proto__". Readers still see ordinary frozen records.
function freezeTable(table: Record<string, object>): object {
  Object.setPrototypeOf(table, Object.prototype);
  return Object.freeze(table);
}

export class StateSnapshots {
  // A table name means the key itself was parsed by that table's row
  // schema and frozen. Other keys map to their detached snapshot copies.
  private readonly rows = new WeakMap<object, object | (typeof snapshotTables)[number]>();
  private readonly tableCopies = new WeakMap<object, object>();
  private publication?: CoreState;
  private needsInitialView: boolean;
  private preparing?: Generator<void, void>;

  constructor(owned?: CoreState) {
    this.publication = owned;
    this.needsInitialView = Boolean(owned?.revision);
  }

  // Only the first public view of a recovered runtime has a backlog of
  // private rows. The runtime holds the same revision until capture ends.
  prepareRecovered(state: CoreState): Generator<void, void> | undefined {
    if (this.needsInitialView && state === this.publication)
      return (this.preparing ??= this.retainRows(state));
  }

  // The writer may already have staged changes to any table, including
  // the responses inside an attempt. Detach those maps. The other rows
  // are replaced on every edit and can go straight to readers once frozen.
  private *retainRows(state: CoreState): Generator<void, void> {
    let count = 0;
    for (const name of snapshotTables) {
      const source = state[name];
      const table: Record<string, object> = Object.create(null);
      for (const key of Object.keys(source)) {
        const row = source[key];
        if (this.rows.has(row)) table[key] = this.captureRow(row);
        else {
          const attempt = name === "attempts" ? state.attempts[key] : undefined;
          const value = attempt ? { ...attempt, responses: { ...attempt.responses } } : row;
          table[key] = freezeOwned(value);
          this.rows.set(row, table[key]);
        }
        if (++count % 64 === 0) yield;
      }
      this.tableCopies.set(source, freezeTable(table));
    }
    this.needsInitialView = false;
    this.preparing = undefined;
  }

  changed(table: object): void {
    this.tableCopies.delete(table);
  }

  current(state: CoreState): boolean {
    return this.publication === state;
  }

  validated(row: object, table: (typeof snapshotTables)[number]): boolean {
    return this.rows.get(row) === table;
  }

  published(state: CoreState, transition: Transition): void {
    this.publication = state;
    // The reducer retains these exact, detached rows. Do not extend this
    // shortcut to replayed input or to an arbitrary frozen object.
    if (!isValidatedTransition(transition)) return;
    if ("requestId" in transition && "receipt" in transition) {
      const row = state.receipts[transition.requestId];
      if (row?.receipt === transition.receipt) {
        const copy = Object.freeze({ ...row });
        this.rows.set(row, copy);
        const keys = Object.keys(copy);
        if (
          (transition.kind === "accepted" || transition.kind === "control_accepted") &&
          copy.receipt === transition.receipt &&
          copy.payloadDigest === transition.payloadDigest &&
          keys.length === 2 &&
          keys[0] === "payloadDigest" &&
          keys[1] === "receipt"
        )
          this.rows.set(copy, "receipts");
      }
    }
    if (transition.kind !== "accepted") return;
    for (const worker of transition.workers) this.rows.set(worker, "workers");
    for (const assignment of transition.assignments) this.rows.set(assignment, "assignments");
    for (const message of transition.messages) this.rows.set(message, "inbox");
  }

  validatedReceipt(row: CoreState["receipts"][string]): typeof row | undefined {
    const copy = this.rows.get(row);
    // Only published() can mark a detached wrapper with the exact schema.
    if (typeof copy === "object" && this.validated(copy, "receipts")) return copy as typeof row;
  }

  private captureRow<T extends object>(row: T, copies?: WeakMap<object, object>): T {
    let captured = this.rows.get(row);
    if (typeof captured === "string") return row;
    if (!captured) {
      captured = copyFrozen(row, copies ?? new WeakMap());
      this.rows.set(row, captured);
    }
    // Keys are exact reducer rows. A detached copy has the same JSON shape.
    return captured as T;
  }

  result(row: CoreState["results"][string]): typeof row {
    // The runtime owns the entire result row. No table in it changes
    // when a later assignment settles or a notification is acknowledged.
    if (!this.rows.has(row)) this.rows.set(row, freezeOwned(row));
    return this.captureRow(row);
  }

  receipt(row: CoreState["receipts"][string]): typeof row.receipt {
    return this.captureRow(row).receipt;
  }

  capture(state: CoreState): CoreState {
    // A synchronous subscription can arrive between two query slices.
    // Finish the same capture before exposing any of it.
    const steps = this.prepareRecovered(state);
    if (steps) {
      let next = steps.next();
      while (!next.done) next = steps.next();
    }
    // Only this writer's current projection reports every in-place edit.
    const reusable = state === this.publication ? this.tableCopies : undefined;
    const copies = new WeakMap<object, object>();
    const snapshot = { ...state };
    for (const [name, value] of Object.entries(state)) {
      if (!value || typeof value !== "object") continue;
      let captured = reusable?.get(value);
      if (!captured) {
        if (isRowTable(name)) {
          const source = state[name];
          const keys = Object.keys(source);
          // Readers frequently enumerate small tables. Building them from
          // pairs keeps iteration cheap, but large histories pay for every
          // temporary pair on each new revision.
          if (keys.length < 1024) {
            captured = Object.freeze(
              Object.fromEntries(keys.map((key) => [key, this.captureRow(source[key], copies)])),
            );
          } else {
            const table: Record<string, object> = Object.create(null);
            for (const key of keys) table[key] = this.captureRow(source[key], copies);
            captured = freezeTable(table);
          }
        } else captured = copyFrozen(value, copies);
        reusable?.set(value, captured);
      }
      Object.assign(snapshot, { [name]: captured });
    }
    Object.freeze(snapshot);
    snapshots.add(snapshot);
    return snapshot;
  }
}
