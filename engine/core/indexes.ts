import {
  assignmentKey,
  type Assignment,
  type AttemptState,
  type CoreState,
  type InboxMessage,
  type EffectState,
  type Transition,
} from "../contracts/index.ts";
import { type Keys, pageSize, makeKeys, membership, keyArray, inFirst } from "./key-pages.ts";
import { freezeOwned, type StateSnapshots } from "./snapshot.ts";

export type ReadinessReason =
  | "ready"
  | "dependency"
  | "capacity"
  | "cancelled"
  | "active"
  | "cleanup_unconfirmed"
  | "effect_unconfirmed"
  | "ended";

type List = "dependencies" | "dependents" | "attempts" | "effects" | "inbox";
type Counts = { blocked: number; unresolved: number };
type IdPage = {
  readonly ids: readonly string[];
  readonly count: number;
  readonly previous?: IdPage;
};
type Entry = Readonly<
  Counts & Record<List, readonly string[]> & { inputPrefix?: IdPage; earlierDependents?: IdPage }
>;
type Draft = Counts & Partial<Record<List, string[]>>;

type Indexes = {
  readonly entries: Entries;
  readonly nested: readonly string[];
  readonly ordered: Keys;
  readonly ready: Keys;
  readonly queued: Keys;
  readonly occupied: Keys;
  readonly cancelled: Keys;
};
const derived = Symbol("assignment indexes");
const published = new WeakMap<CoreState, Indexes>();
type IndexedState = CoreState & {
  [derived]?: {
    nextSequence: number;
    workers: CoreState["workers"];
    latest: CoreState["latest"];
    assignments: CoreState["assignments"];
    attempts: CoreState["attempts"];
    effects: CoreState["effects"];
    inbox: CoreState["inbox"];
    cancelled: CoreState["cancelled"];
    indexes: Indexes;
  };
};
const empty: Entry = Object.freeze({
  dependencies: Object.freeze([]),
  dependents: Object.freeze([]),
  attempts: Object.freeze([]),
  effects: Object.freeze([]),
  inbox: Object.freeze([]),
  blocked: 0,
  unresolved: 0,
});

function sealEntry(entry: Entry | Draft): Entry {
  return Object.freeze({
    dependencies: Object.freeze(entry.dependencies ?? empty.dependencies),
    dependents: Object.freeze(entry.dependents ?? empty.dependents),
    attempts: Object.freeze(entry.attempts ?? empty.attempts),
    effects: Object.freeze(entry.effects ?? empty.effects),
    inbox: Object.freeze(entry.inbox ?? empty.inbox),
    inputPrefix: "inputPrefix" in entry ? entry.inputPrefix : undefined,
    earlierDependents: "earlierDependents" in entry ? entry.earlierDependents : undefined,
    blocked: entry.blocked,
    unresolved: entry.unresolved,
  });
}

type EntryPage = readonly Entry[];
type Entries =
  | { readonly pages: readonly EntryPage[] }
  | { readonly byKey: Readonly<Record<string, Entry>> };

function entryAt(entries: Entries, state: CoreState, key: string): Entry {
  if ("byKey" in entries) return Object.hasOwn(entries.byKey, key) ? entries.byKey[key] : empty;
  if (!Object.hasOwn(state.assignments, key)) return empty;
  const index = state.assignments[key].sequence - 1;
  return entries.pages[Math.floor(index / pageSize)]?.[index % pageSize] ?? empty;
}

// Replay checks each new sequence against the next exact position.
// Copy the directory and only the affected pages. An imported link can
// name an absent assignment, in which case keep the complete keys.
function updatePages(
  previous: readonly EntryPage[],
  state: CoreState,
  changes: ReadonlyMap<string, Entry | Draft>,
): Entries | undefined {
  const pages = [...previous];
  const copied = new Map<number, Entry[]>();
  for (const [key, entry] of changes) {
    const row = state.assignments[key];
    if (
      !row ||
      !Number.isSafeInteger(row.sequence) ||
      row.sequence < 1 ||
      row.sequence >= state.nextSequence
    )
      return;
    const index = row.sequence - 1;
    const number = Math.floor(index / pageSize);
    let page = copied.get(number);
    if (!page) {
      page = previous[number] ? [...previous[number]] : [];
      copied.set(number, page);
      pages[number] = page;
    }
    page[index % pageSize] = sealEntry(entry);
  }
  for (const page of copied.values()) Object.freeze(page);
  return Object.freeze({ pages: Object.freeze(pages) });
}

function restoreEntries(
  state: CoreState,
  ordered: readonly string[],
  entries: ReadonlyMap<string, Draft>,
): Entries {
  if (
    state.nextSequence === ordered.length + 1 &&
    ordered.every((key, index) => state.assignments[key].sequence === index + 1)
  ) {
    const byPosition = updatePages([], state, entries);
    if (byPosition) return byPosition;
  }
  // Never allocate by a sparse sequence or alias two imported rows.
  const byKey: Record<string, Entry> = Object.create(null);
  for (const [key, row] of entries) byKey[key] = sealEntry(row);
  return Object.freeze({ byKey: Object.freeze(byKey) });
}

function completed(assignment: Assignment | undefined): boolean {
  return assignment?.execution.phase === "ended" && assignment.execution.cleanup === "confirmed";
}

function occupied(assignment: Assignment): boolean {
  return assignment.execution.phase !== "queued" && !completed(assignment);
}

function condition(state: CoreState, key: string, entry: Counts): ReadinessReason {
  const assignment = state.assignments[key];
  if (assignment.execution.phase === "ended")
    return completed(assignment) ? "ended" : "cleanup_unconfirmed";
  if (Object.hasOwn(state.cancelled, key)) return "cancelled";
  if (assignment.execution.phase !== "queued") return "active";
  if (entry.unresolved) return "effect_unconfirmed";
  if (entry.blocked) return "dependency";
  return "ready";
}

// Accumulate an entire batch before copying any existing adjacency list.
// A single predecessor can release thousands of assignments at once.
function linkDependents(entries: Map<string, Entry>, read: (key: string) => Entry): void {
  const additions = new Map<string, string[]>();
  for (const [key, entry] of entries) {
    for (const dependency of entry.dependencies) {
      const children = additions.get(dependency);
      if (children) children.push(key);
      else additions.set(dependency, [key]);
    }
  }
  for (const [key, children] of additions) {
    const parent = read(key);
    const updated = appendIds(parent.dependents, parent.earlierDependents, children);
    entries.set(key, { ...parent, dependents: updated.ids, earlierDependents: updated.previous });
  }
}

// Many children can follow the same root. Many completion notices can
// reach the same inbox. Seal a full tail and retain only its IDs.
function appendIds(ids: readonly string[], previous: IdPage | undefined, added: string[]) {
  if (ids.length < pageSize) return { ids: ids.length ? [...ids, ...added] : added, previous };
  const page = Object.freeze({ ids, count: (previous?.count ?? 0) + ids.length, previous });
  return { ids: added, previous: page };
}

function fromPages<T>(
  tail: readonly string[],
  prefix: IdPage | undefined,
  read: (id: string) => T,
): T[] {
  let ids = tail;
  let previous = prefix;
  if (!previous) return ids.map(read);
  const rows: T[] = [];
  rows.length = previous.count + ids.length;
  let offset = rows.length;
  for (;;) {
    offset -= ids.length;
    for (let i = 0; i < ids.length; i++) rows[offset + i] = read(ids[i]);
    if (!previous) return rows;
    ids = previous.ids;
    previous = previous.previous;
  }
}

function childrenOf(entry: Entry): readonly string[] {
  return entry.earlierDependents
    ? fromPages(entry.dependents, entry.earlierDependents, (id) => id)
    : entry.dependents;
}

function isArrayIndex(id: string): boolean {
  const value = Number(id);
  return Number.isInteger(value) && value >= 0 && value < 2 ** 32 - 1 && String(value) === id;
}

function addInputs(
  entries: Map<string, Entry>,
  read: (key: string) => Entry,
  messages: InboxMessage[],
): void {
  const additions = new Map<string, string[]>();
  for (const message of messages) {
    const key = assignmentKey(message.target);
    const ids = additions.get(key);
    if (ids) ids.push(message.id);
    else additions.set(key, [message.id]);
  }
  for (const [key, ids] of additions) {
    const entry = read(key);
    let { ids: inbox, previous: inputPrefix } = appendIds(entry.inbox, entry.inputPrefix, ids);
    if (ids.some(isArrayIndex)) {
      // Array indices precede other keys in Object.values(inbox).
      const all = fromPages(inbox, inputPrefix, (id) => id);
      inbox = Object.keys(Object.fromEntries(all.map((id) => [id, true])));
      inputPrefix = undefined;
    }
    entries.set(key, { ...entry, inbox, inputPrefix });
  }
}

function rebuild(state: CoreState): Indexes {
  // This pass has no readers. Build each list once in record order, even
  // when one assignment has most of the attempts or effects. Rows without
  // links or evidence already have the correct default in entryAt.
  const entries = new Map<string, Draft>();
  function append(key: string, list: List, id: string): Draft {
    let row = entries.get(key);
    if (!row) {
      row = { blocked: 0, unresolved: 0 };
      entries.set(key, row);
    }
    const ids = row[list];
    if (ids) ids.push(id);
    else row[list] = [id];
    return row;
  }
  const ordered = Object.keys(state.assignments).sort(
    (left, right) => state.assignments[left].sequence - state.assignments[right].sequence,
  );
  for (const key of ordered) {
    for (const ref of state.assignments[key].after) {
      const parent = assignmentKey(ref);
      const row = append(key, "dependencies", parent);
      if (!completed(state.assignments[parent])) row.blocked++;
      append(parent, "dependents", key);
    }
  }
  for (const message of Object.values(state.inbox))
    append(assignmentKey(message.target), "inbox", message.id);
  for (const id of Object.keys(state.attempts))
    append(assignmentKey(state.attempts[id].attempt.ref), "attempts", id);
  for (const { attempts } of entries.values()) {
    if (attempts && attempts.length > 1)
      attempts.sort(
        (left, right) =>
          state.attempts[left].attempt.ordinal - state.attempts[right].attempt.ordinal,
      );
  }
  for (const id of Object.keys(state.effects)) {
    const { effect, status } = state.effects[id];
    const row = append(assignmentKey(effect.ref), "effects", id);
    if (status === "intent" || status === "uncertain") row.unresolved++;
  }
  const ready: string[] = [];
  const queued: string[] = [];
  const active: string[] = [];
  const cancelled: string[] = [];
  for (const key of ordered) {
    const assignment = state.assignments[key];
    if (assignment.execution.phase !== "queued") {
      if (occupied(assignment)) active.push(key);
      continue;
    }
    queued.push(key);
    const status = condition(state, key, entries.get(key) ?? empty);
    if (status === "ready") ready.push(key);
    if (status === "cancelled") cancelled.push(key);
  }
  return Object.freeze({
    entries: restoreEntries(state, ordered, entries),
    nested: Object.freeze(nestedWorkerIds(state)),
    ordered: makeKeys(state, ordered),
    ready: makeKeys(state, ready),
    queued: makeKeys(state, queued),
    occupied: makeKeys(state, active),
    cancelled: makeKeys(state, cancelled),
  });
}

function attached(state: IndexedState): Indexes | undefined {
  const saved = state[derived];
  if (
    saved &&
    saved.nextSequence === state.nextSequence &&
    saved.workers === state.workers &&
    saved.latest === state.latest &&
    saved.assignments === state.assignments &&
    saved.attempts === state.attempts &&
    saved.effects === state.effects &&
    saved.inbox === state.inbox &&
    saved.cancelled === state.cancelled
  )
    return saved.indexes;
  return undefined;
}

function indexes(state: CoreState): Indexes {
  return attached(state) ?? published.get(state) ?? rebuild(state);
}

// Derived data is local to each immutable projection. It is deliberately omitted
// by JSON and structuredClone. Deserialized projections rebuild it from state.
export function indexTransition(
  state: CoreState,
  input: Transition,
  apply: () => CoreState,
): CoreState {
  const previous = indexes(state);
  let ordered = previous.ordered;
  let nested = previous.nested;
  const transition = input.kind === "schedule_occurrence" ? input.acceptance : input;
  // Capture dependency state before the reducer edits a private replay table.
  const changed =
    transition?.kind === "assignment_state"
      ? assignmentKey(transition.ref)
      : transition?.kind === "settled"
        ? assignmentKey(transition.result.ref)
        : transition?.kind === "cleanup_observed" &&
            Object.hasOwn(state.attempts, transition.attemptId)
          ? assignmentKey(state.attempts[transition.attemptId].attempt.ref)
          : undefined;
  const wasComplete = changed !== undefined && completed(state.assignments[changed]);
  const next = apply();
  // Only external snapshots can lack a dense, unique sequence. Keep
  // their stable record order for ties, including during later edits.
  if ("byKey" in previous.entries) return indexedProjection(next, rebuild(next));
  const changes = new Map<string, Entry>();
  const affected = new Set<string>();
  const read = (key: string) => changes.get(key) ?? entryAt(previous.entries, next, key);
  if (transition?.kind === "accepted") {
    const children = transition.workers.filter((worker) => worker.parentAssignment);
    if (children.length)
      nested = Object.freeze([...nested, ...children.map((worker) => worker.id)]);
    const added = transition.assignments.map((assignment) => assignmentKey(assignment.ref));
    if (added.length) ordered = membership(ordered, next, added, () => true);
    for (const key of added) {
      const dependencies = next.assignments[key].after.map(assignmentKey);
      changes.set(key, {
        ...read(key),
        dependencies,
        blocked: dependencies.filter((id) => !completed(next.assignments[id])).length,
      });
      affected.add(key);
    }
    linkDependents(changes, read);
    addInputs(changes, read, transition.messages);
  }
  if (transition?.kind === "message_sent" && transition.message.to !== "coordinator")
    addInputs(changes, read, [next.inbox[transition.message.id]]);
  // The writer and replay can append a notice without replacing the table.
  if (transition?.kind === "settled" && next.workers[transition.result.ref.worker].parentAssignment)
    addInputs(changes, read, [next.inbox[childCompletionId(transition.notificationId)]]);
  if (transition?.kind === "attempt_started") {
    const key = assignmentKey(transition.attempt.ref);
    const entry = read(key);
    changes.set(key, { ...entry, attempts: [...entry.attempts, transition.attempt.id] });
  }
  if (transition?.kind === "effect_intent") {
    const key = assignmentKey(transition.effect.ref);
    const entry = read(key);
    changes.set(key, {
      ...entry,
      effects: [...entry.effects, transition.effect.id],
      unresolved: entry.unresolved + 1,
    });
    affected.add(key);
  }
  if (transition?.kind === "effect_observed") {
    const key = assignmentKey(state.effects[transition.effectId].effect.ref);
    const entry = read(key);
    changes.set(key, {
      ...entry,
      unresolved: entry.unresolved - Number(transition.status !== "uncertain"),
    });
    affected.add(key);
  }
  if (transition?.kind === "control_accepted" && transition.action.kind === "cancel")
    for (const ref of transition.action.targets) affected.add(assignmentKey(ref));
  if (changed) {
    affected.add(changed);
    const difference = Number(wasComplete) - Number(completed(next.assignments[changed]));
    if (difference)
      for (const key of childrenOf(read(changed))) {
        const entry = read(key);
        changes.set(key, { ...entry, blocked: entry.blocked + difference });
        if (entry.blocked === 0 || entry.blocked + difference === 0) affected.add(key);
      }
  }
  if (nested === previous.nested && !affected.size && !changes.size)
    return indexedProjection(next, previous);
  const entries = changes.size
    ? updatePages(previous.entries.pages, next, changes)
    : previous.entries;
  if (!entries) return indexedProjection(next, rebuild(next));
  const value = Object.freeze({
    ordered,
    nested,
    entries,
    ready: membership(
      previous.ready,
      next,
      affected,
      (key) => condition(next, key, read(key)) === "ready",
    ),
    queued: membership(
      previous.queued,
      next,
      affected,
      (key) => next.assignments[key].execution.phase === "queued",
    ),
    occupied: membership(previous.occupied, next, affected, (key) =>
      occupied(next.assignments[key]),
    ),
    cancelled: membership(
      previous.cancelled,
      next,
      affected,
      (key) =>
        next.assignments[key].execution.phase === "queued" && Object.hasOwn(next.cancelled, key),
    ),
  });
  return indexedProjection(next, value);
}

// A publication applies the same entry replacements to separate tables.
// The immutable scheduling index already describes that exact revision.
export function indexPublished(state: CoreState, staged: CoreState): CoreState {
  return indexedProjection(state, indexes(staged));
}

// Only publish a private reducer projection. Its immutable indexes hold
// keys and counts, never live rows. Keep them off the public object and
// reuse them only for this exact frozen revision in the same process.
export function snapshotProjection(state: CoreState, owner: StateSnapshots | "saved"): CoreState {
  const snapshot = owner === "saved" ? freezeOwned({ ...state }) : owner.capture(state);
  const value = attached(state);
  if (value) published.set(snapshot, value);
  return snapshot;
}

export function indexSnapshot(state: CoreState): CoreState {
  return indexedProjection(state, published.get(state) ?? rebuild(state));
}

function indexedProjection(next: CoreState, value: Indexes): CoreState {
  const result = { ...next };
  Object.defineProperty(result, derived, {
    value: Object.freeze({
      nextSequence: next.nextSequence,
      workers: next.workers,
      latest: next.latest,
      assignments: next.assignments,
      attempts: next.attempts,
      effects: next.effects,
      inbox: next.inbox,
      cancelled: next.cancelled,
      indexes: value,
    }),
  });
  return result;
}

// Parent links are fixed at acceptance. Preserve the worker table's order
// even when a restored table lists a grandchild before its parent.
export function nestedWorkerIds(state: CoreState): readonly string[] {
  const known = attached(state) ?? published.get(state);
  return (
    known?.nested ?? Object.keys(state.workers).filter((id) => state.workers[id].parentAssignment)
  );
}

// Only a matching projection can answer without scanning the parents.
export function blockedDependencyCount(state: CoreState, key: string): number | undefined {
  const known = attached(state) ?? published.get(state);
  return known && entryAt(known.entries, state, key).blocked;
}

export function dependentAssignments(state: CoreState, key: string): Assignment[] {
  const entry = entryAt(indexes(state).entries, state, key);
  return fromPages(entry.dependents, entry.earlierDependents, (id) => state.assignments[id]);
}

export function childCompletionId(notificationId: string): string {
  return `child-completion:${notificationId}`;
}

export function assignmentInputs(state: CoreState, key: string): InboxMessage[] {
  const entry = entryAt(indexes(state).entries, state, key);
  return fromPages(entry.inbox, entry.inputPrefix, (id) => state.inbox[id]);
}

export function assignmentAttempts(state: CoreState, key: string): AttemptState[] {
  return entryAt(indexes(state).entries, state, key).attempts.map((id) => state.attempts[id]);
}

export function assignmentEffects(state: CoreState, key: string): EffectState[] {
  return entryAt(indexes(state).entries, state, key).effects.map((id) => state.effects[id]);
}

export function assignmentCount(state: CoreState): number {
  return indexes(state).ordered.length;
}

export function firstAssignmentKey(state: CoreState): string | undefined {
  return indexes(state).ordered.pages[0]?.ids[0];
}

export function assignmentOrder(state: CoreState): readonly string[] {
  return keyArray(indexes(state).ordered);
}

export function queuedAssignments(state: CoreState, cancelled = false): Assignment[] {
  const value = indexes(state);
  return keyArray(cancelled ? value.cancelled : value.queued).map((key) => state.assignments[key]);
}

export function cancelledQueue(state: CoreState, limit = Infinity): readonly string[] {
  return keyArray(indexes(state).cancelled, limit);
}

export function queuedCount(state: CoreState): number {
  return indexes(state).queued.length;
}

export function hasQueuedAssignments(state: CoreState): boolean {
  return queuedCount(state) > 0;
}

export function occupiedCount(state: CoreState): number {
  return indexes(state).occupied.length;
}

export function occupiedAssignments(state: CoreState): Assignment[] {
  return keyArray(indexes(state).occupied).map((key) => state.assignments[key]);
}

// A compact view needs only the size of the queue and the rows occupying
// slots, including workers whose cleanup hasn't been confirmed yet.
export function activeWork(state: CoreState): { queued: number; occupied: Assignment[] } {
  const known = attached(state) ?? published.get(state);
  if (known) return { queued: known.queued.length, occupied: occupiedAssignments(state) };

  // No index on a standalone projection. Read it once in sequence order.
  let queued = 0;
  const active: Assignment[] = [];
  for (const row of Object.values(state.assignments)) {
    if (row.execution.phase === "queued") queued++;
    else if (!completed(row)) active.push(row);
  }
  active.sort((left, right) => left.sequence - right.sequence);
  return { queued, occupied: active };
}

// Preserve acceptance order across the two queues. An ended assignment still
// occupies its slot and can receive controls until cleanup is confirmed.
export function outstandingAssignments(state: CoreState): Assignment[] {
  const known = attached(state) ?? published.get(state);
  if (!known)
    return Object.values(state.assignments).filter((assignment) => !completed(assignment));
  const assignments = keyArray(known.queued).map((key) => state.assignments[key]);
  for (const key of keyArray(known.occupied)) assignments.push(state.assignments[key]);
  if (known.queued.length && known.occupied.length)
    assignments.sort((left, right) => left.sequence - right.sequence);
  return assignments;
}

// Match outstandingAssignments without merging both queues. A restored
// snapshot can have tied sequences. Its stable sort puts queued rows first.
export function firstOutstandingAssignment(
  state: CoreState,
  scope: "queued" | "unfinished",
): Assignment | undefined {
  const known = attached(state) ?? published.get(state);
  if (!known)
    return Object.values(state.assignments).find((row) =>
      scope === "queued" ? row.execution.phase === "queued" : !completed(row),
    );
  const waiting = known.queued.pages[0]?.ids[0];
  const queued = waiting ? state.assignments[waiting] : undefined;
  const active = known.occupied.pages[0]?.ids[0];
  if (scope === "queued" || !active) return queued;
  const occupied = state.assignments[active];
  return !queued || occupied.sequence < queued.sequence ? occupied : queued;
}

function outstandingLookupLimit(known: Indexes): number {
  return (known.queued.length + known.occupied.length) / 16;
}

// A descendant must have a parent link. Only collect these candidates
// when the list is small. The control still checks the exact ancestry.
export function cancellationCandidates(
  state: CoreState,
  worker: string | undefined,
  descendants: boolean,
  assignment?: number,
): Assignment[] {
  const known = attached(state) ?? published.get(state);
  if (worker && assignment !== undefined && (!descendants || known?.nested.length === 0)) {
    const row = state.assignments[assignmentKey({ run: state.run, worker, assignment })];
    return !row || completed(row) ? [] : [row];
  }
  if (known && worker) {
    const nested = descendants ? known.nested : [];
    if (nested.length + 1 <= outstandingLookupLimit(known))
      return assignmentsForWorkers(state, new Set(nested).add(worker), "outstanding");
  }
  return outstandingAssignments(state);
}

export function assignmentsForWorkers(
  state: CoreState,
  workers: ReadonlySet<string>,
  scope: "all" | "outstanding",
): Assignment[] {
  if (!workers.size) return [];
  const known = attached(state) ?? published.get(state);
  // Constructing keys costs more than scanning existing ones. Count every
  // follow-up, even when only one worker was requested from a short queue.
  let remaining = !known
    ? 0
    : scope === "all"
      ? known.ordered.length / 32
      : outstandingLookupLimit(known);
  if (workers.size <= remaining) {
    for (const worker of workers) {
      if (Object.hasOwn(state.latest, worker)) remaining -= state.latest[worker];
      if (remaining < 0) break;
    }
    if (remaining >= 0) {
      const rows: Assignment[] = [];
      for (const worker of workers) {
        if (!Object.hasOwn(state.latest, worker)) continue;
        // Acceptance requires contiguous assignment numbers per worker.
        for (let assignment = 1; assignment <= state.latest[worker]; assignment++) {
          const row = state.assignments[assignmentKey({ run: state.run, worker, assignment })];
          if (scope === "all" || !completed(row)) rows.push(row);
        }
      }
      return rows.sort((left, right) => left.sequence - right.sequence);
    }
  }
  const rows = scope === "all" ? Object.values(state.assignments) : outstandingAssignments(state);
  return rows.filter((row) => workers.has(row.ref.worker));
}

export function readiness(state: CoreState): Record<string, ReadinessReason> {
  const value = indexes(state);
  const reasons: Record<string, ReadinessReason> = {};
  let available =
    state.maxConcurrent === null
      ? Infinity
      : Math.max(0, state.maxConcurrent - value.occupied.length);
  for (const key of keyArray(value.ordered)) {
    const reason = condition(state, key, entryAt(value.entries, state, key));
    reasons[key] = reason === "ready" && available === 0 ? "capacity" : reason;
    if (reason === "ready" && available > 0) available--;
  }
  return reasons;
}

export function readinessFor(state: CoreState, key: string): ReadinessReason | undefined {
  if (!Object.hasOwn(state.assignments, key)) return undefined;
  const value = indexes(state);
  const reason = condition(state, key, entryAt(value.entries, state, key));
  if (reason !== "ready" || state.maxConcurrent === null) return reason;
  const available = Math.max(0, state.maxConcurrent - value.occupied.length);
  if ("byKey" in value.entries) {
    const position = keyArray(value.ready).indexOf(key);
    return position >= 0 && position < available ? "ready" : "capacity";
  }
  return inFirst(value.ready, state, key, available) ? "ready" : "capacity";
}

export function readyAssignments(state: CoreState, limit = Infinity): Assignment[] {
  const value = indexes(state);
  const available =
    state.maxConcurrent === null
      ? Infinity
      : Math.max(0, state.maxConcurrent - value.occupied.length);
  return keyArray(value.ready, Math.max(0, Math.min(limit, available))).map((key) =>
    structuredClone(state.assignments[key]),
  );
}
