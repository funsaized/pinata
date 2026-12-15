import {
  assignmentKey,
  type Assignment,
  type AttemptState,
  type CoreState,
  type InboxMessage,
  type EffectState,
  type Transition,
} from "../contracts/index.ts";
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
type InputPage = {
  readonly ids: readonly string[];
  readonly count: number;
  readonly previous?: InputPage;
};
type Entry = Readonly<Counts & Record<List, readonly string[]> & { inputPrefix?: InputPage }>;
type Draft = Counts & Partial<Record<List, string[]>>;
type Buckets = readonly Readonly<Record<string, Entry>>[];
type Indexes = {
  readonly entries: Buckets;
  readonly nested: readonly string[];
  readonly ordered: readonly string[];
  readonly ready: readonly string[];
  readonly queued: readonly string[];
  readonly occupied: readonly string[];
  readonly cancelled: readonly string[];
};
const derived = Symbol("assignment indexes");
const published = new WeakMap<CoreState, Indexes>();
type IndexedState = CoreState & {
  [derived]?: {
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
const emptyBucket = Object.freeze({});
// Every edit copies the directory but only the affected buckets. Widen
// once for long runs. Both sizes are powers of two for bucketFor.
const small: Buckets = Object.freeze(Array.from({ length: 64 }, () => emptyBucket));
const large: Buckets = Object.freeze(Array.from({ length: 256 }, () => emptyBucket));
function emptyBuckets(assignments: number): Buckets {
  return assignments < 512 ? small : large;
}

function bucketFor(key: string, buckets: Buckets): number {
  let hash = 5381;
  for (let index = 0; index < key.length; index++) hash = (hash * 33) ^ key.charCodeAt(index);
  return hash & (buckets.length - 1);
}

function entryAt(buckets: Buckets, key: string): Entry {
  const bucket = buckets[bucketFor(key, buckets)];
  return Object.hasOwn(bucket, key) ? bucket[key] : empty;
}

function updateBuckets(buckets: Buckets, changes: ReadonlyMap<string, Entry | Draft>): Buckets {
  if (!changes.size) return buckets;
  const next = [...buckets];
  const copied = new Map<number, Record<string, Entry>>();
  for (const [key, entry] of changes) {
    const index = bucketFor(key, buckets);
    const fresh = buckets[index] === emptyBucket;
    let bucket = copied.get(index);
    if (!bucket) {
      const copy: Record<string, Entry> = fresh ? Object.create(null) : { ...buckets[index] };
      copied.set(index, copy);
      next[index] = copy;
      bucket = copy;
    }
    const value = Object.freeze({
      dependencies: Object.freeze(entry.dependencies ?? empty.dependencies),
      dependents: Object.freeze(entry.dependents ?? empty.dependents),
      attempts: Object.freeze(entry.attempts ?? empty.attempts),
      effects: Object.freeze(entry.effects ?? empty.effects),
      inbox: Object.freeze(entry.inbox ?? empty.inbox),
      inputPrefix: "inputPrefix" in entry ? entry.inputPrefix : undefined,
      blocked: entry.blocked,
      unresolved: entry.unresolved,
    });
    // Bulk builds write into empty dictionaries. A spread copy has a
    // prototype, so define the key as data even for "__proto__".
    if (fresh) bucket[key] = value;
    else Object.defineProperty(bucket, key, { enumerable: true, value });
  }
  for (const bucket of copied.values()) Object.freeze(bucket);
  return Object.freeze(next);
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
function linkDependents(entries: Map<string, Entry>, previous: Buckets): void {
  const additions = new Map<string, string[]>();
  for (const [key, entry] of entries) {
    for (const dependency of entry.dependencies) {
      const children = additions.get(dependency);
      if (children) children.push(key);
      else additions.set(dependency, [key]);
    }
  }
  for (const [key, children] of additions) {
    const parent = entries.get(key) ?? entryAt(previous, key);
    entries.set(key, {
      ...parent,
      dependents: parent.dependents.length ? [...parent.dependents, ...children] : children,
    });
  }
}

function isArrayIndex(id: string): boolean {
  const value = Number(id);
  return Number.isInteger(value) && value >= 0 && value < 2 ** 32 - 1 && String(value) === id;
}

function addInputs(entries: Map<string, Entry>, previous: Buckets, messages: InboxMessage[]): void {
  const additions = new Map<string, string[]>();
  for (const message of messages) {
    const key = assignmentKey(message.target);
    const ids = additions.get(key);
    if (ids) ids.push(message.id);
    else additions.set(key, [message.id]);
  }
  for (const [key, ids] of additions) {
    const entry = entries.get(key) ?? entryAt(previous, key);
    let inputPrefix = entry.inputPrefix;
    let inbox: string[];
    if (ids.some(isArrayIndex)) {
      // Array indices precede other keys in Object.values(inbox).
      const pages = [entry.inbox];
      for (let page = inputPrefix; page; page = page.previous) pages.push(page.ids);
      const all = pages.reverse().flat().concat(ids);
      inbox = Object.keys(Object.fromEntries(all.map((id) => [id, true])));
      inputPrefix = undefined;
    } else if (entry.inbox.length >= 128) {
      // A parent can receive thousands of completion notices. Seal its
      // existing tail without copying the prefix or keeping any old rows.
      inputPrefix = Object.freeze({
        ids: entry.inbox,
        count: (inputPrefix?.count ?? 0) + entry.inbox.length,
        previous: inputPrefix,
      });
      inbox = ids;
    } else inbox = entry.inbox.length ? [...entry.inbox, ...ids] : ids;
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
    entries: updateBuckets(emptyBuckets(ordered.length), entries),
    nested: Object.freeze(nestedWorkerIds(state)),
    ordered: Object.freeze(ordered),
    ready: Object.freeze(ready),
    queued: Object.freeze(queued),
    occupied: Object.freeze(active),
    cancelled: Object.freeze(cancelled),
  });
}

function attached(state: IndexedState): Indexes | undefined {
  const saved = state[derived];
  if (
    saved &&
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

function position(keys: readonly string[], state: CoreState, key: string): number {
  const sequence = state.assignments[key].sequence;
  let lower = 0;
  let upper = keys.length;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if (state.assignments[keys[middle]].sequence < sequence) lower = middle + 1;
    else upper = middle;
  }
  return lower;
}

function membership(
  keys: readonly string[],
  state: CoreState,
  affected: Set<string>,
  present: (key: string) => boolean,
): readonly string[] {
  // Copy a projection at most once, even for a wide release or run-wide cancel.
  let next: string[] | undefined;
  for (const key of affected) {
    const members = next ?? keys;
    const index = position(members, state, key);
    const include = present(key);
    if ((members[index] === key) === include) continue;
    next ??= [...keys];
    if (include) next.splice(index, 0, key);
    else next.splice(index, 1);
  }
  return next ? Object.freeze(next) : keys;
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
  const changes = new Map<string, Entry>();
  const affected = new Set<string>();
  const read = (key: string) => changes.get(key) ?? entryAt(previous.entries, key);
  if (transition?.kind === "accepted") {
    const children = transition.workers.filter((worker) => worker.parentAssignment);
    if (children.length)
      nested = Object.freeze([...nested, ...children.map((worker) => worker.id)]);
    const added = transition.assignments.map((assignment) => assignmentKey(assignment.ref));
    if (added.length) ordered = Object.freeze([...ordered, ...added]);
    for (const key of added) {
      const dependencies = next.assignments[key].after.map(assignmentKey);
      changes.set(key, {
        ...read(key),
        dependencies,
        blocked: dependencies.filter((id) => !completed(next.assignments[id])).length,
      });
      affected.add(key);
    }
    linkDependents(changes, previous.entries);
    addInputs(changes, previous.entries, transition.messages);
  }
  if (transition?.kind === "message_sent" && transition.message.to !== "coordinator")
    addInputs(changes, previous.entries, [next.inbox[transition.message.id]]);
  // The writer and replay can append a notice without replacing the table.
  if (transition?.kind === "settled" && next.workers[transition.result.ref.worker].parentAssignment)
    addInputs(changes, previous.entries, [
      next.inbox[childCompletionId(transition.notificationId)],
    ]);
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
      for (const key of read(changed).dependents) {
        const entry = read(key);
        changes.set(key, { ...entry, blocked: entry.blocked + difference });
        if (entry.blocked === 0 || entry.blocked + difference === 0) affected.add(key);
      }
  }
  if (nested === previous.nested && !affected.size && !changes.size)
    return indexedProjection(next, previous);
  let buckets = previous.entries;
  const directory = emptyBuckets(ordered.length);
  if (buckets.length !== directory.length) {
    // Migrate the old lists without rereading history or overwriting
    // new links to assignments that were already present.
    for (const bucket of buckets)
      for (const key of Object.keys(bucket)) if (!changes.has(key)) changes.set(key, bucket[key]);
    buckets = directory;
  }
  const value = Object.freeze({
    ordered,
    nested,
    entries: updateBuckets(buckets, changes),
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

export function dependentAssignments(state: CoreState, key: string): Assignment[] {
  return entryAt(indexes(state).entries, key).dependents.map((id) => state.assignments[id]);
}

export function childCompletionId(notificationId: string): string {
  return `child-completion:${notificationId}`;
}

export function assignmentInputs(state: CoreState, key: string): InboxMessage[] {
  const entry = entryAt(indexes(state).entries, key);
  if (!entry.inputPrefix) return entry.inbox.map((id) => state.inbox[id]);
  // Fill the result from the newest block backwards. Look up the
  // current row even for messages that arrived many revisions ago.
  const messages: InboxMessage[] = [];
  messages.length = entry.inputPrefix.count + entry.inbox.length;
  let offset = messages.length;
  let ids = entry.inbox;
  let page: InputPage | undefined = entry.inputPrefix;
  for (;;) {
    offset -= ids.length;
    for (let i = 0; i < ids.length; i++) messages[offset + i] = state.inbox[ids[i]];
    if (!page) return messages;
    ids = page.ids;
    page = page.previous;
  }
}

export function assignmentAttempts(state: CoreState, key: string): AttemptState[] {
  return entryAt(indexes(state).entries, key).attempts.map((id) => state.attempts[id]);
}

export function assignmentEffects(state: CoreState, key: string): EffectState[] {
  return entryAt(indexes(state).entries, key).effects.map((id) => state.effects[id]);
}

export function assignmentOrder(state: CoreState): readonly string[] {
  return indexes(state).ordered;
}

export function queuedAssignments(state: CoreState, cancelled = false): Assignment[] {
  const value = indexes(state);
  return (cancelled ? value.cancelled : value.queued).map((key) => state.assignments[key]);
}

export function cancelledQueue(state: CoreState): readonly string[] {
  return indexes(state).cancelled;
}

export function hasQueuedAssignments(state: CoreState): boolean {
  return indexes(state).queued.length > 0;
}

export function occupiedCount(state: CoreState): number {
  return indexes(state).occupied.length;
}

export function occupiedAssignments(state: CoreState): Assignment[] {
  return indexes(state).occupied.map((key) => state.assignments[key]);
}

// Preserve acceptance order across the two queues. An ended assignment still
// occupies its slot and can receive controls until cleanup is confirmed.
export function outstandingAssignments(state: CoreState): Assignment[] {
  const known = attached(state) ?? published.get(state);
  if (!known)
    return Object.values(state.assignments).filter((assignment) => !completed(assignment));
  const assignments = known.queued.map((key) => state.assignments[key]);
  for (const key of known.occupied) assignments.push(state.assignments[key]);
  if (known.queued.length && known.occupied.length)
    assignments.sort((left, right) => left.sequence - right.sequence);
  return assignments;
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
  for (const key of value.ordered) {
    const reason = condition(state, key, entryAt(value.entries, key));
    reasons[key] = reason === "ready" && available === 0 ? "capacity" : reason;
    if (reason === "ready" && available > 0) available--;
  }
  return reasons;
}

export function readinessFor(state: CoreState, key: string): ReadinessReason | undefined {
  if (!Object.hasOwn(state.assignments, key)) return undefined;
  const value = indexes(state);
  const reason = condition(state, key, entryAt(value.entries, key));
  if (reason !== "ready" || state.maxConcurrent === null) return reason;
  const available = Math.max(0, state.maxConcurrent - value.occupied.length);
  return position(value.ready, state, key) < available ? "ready" : "capacity";
}

export function readyAssignments(state: CoreState, limit = Infinity): Assignment[] {
  const value = indexes(state);
  const available =
    state.maxConcurrent === null
      ? Infinity
      : Math.max(0, state.maxConcurrent - value.occupied.length);
  return value.ready
    .slice(0, Math.max(0, Math.min(limit, available)))
    .map((key) => structuredClone(state.assignments[key]));
}
