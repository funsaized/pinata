import {
  assignmentKey,
  type Assignment,
  type AttemptState,
  type CoreState,
  type InboxMessage,
  type EffectState,
  type Transition,
} from "../contracts/index.ts";

export type ReadinessReason =
  | "ready"
  | "dependency"
  | "capacity"
  | "cancelled"
  | "active"
  | "cleanup_unconfirmed"
  | "effect_unconfirmed"
  | "ended";

type Entry = {
  readonly dependencies: readonly string[];
  readonly dependents: readonly string[];
  readonly attempts: readonly string[];
  readonly effects: readonly string[];
  readonly inbox: readonly string[];
  readonly blocked: number;
  readonly unresolved: number;
};
type Buckets = readonly Readonly<Record<string, Entry>>[];
type Indexes = {
  readonly entries: Buckets;
  readonly ordered: readonly string[];
  readonly ready: readonly string[];
  readonly queued: readonly string[];
  readonly occupied: readonly string[];
  readonly cancelled: readonly string[];
};
const derived = Symbol("assignment indexes");
type IndexedState = CoreState & {
  [derived]?: {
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
const emptyBuckets: Buckets = Object.freeze(Array.from({ length: 64 }, () => emptyBucket));

function bucketFor(key: string): number {
  let hash = 5381;
  for (let index = 0; index < key.length; index++) hash = (hash * 33) ^ key.charCodeAt(index);
  return hash & 63;
}

function entryAt(buckets: Buckets, key: string): Entry {
  const bucket = buckets[bucketFor(key)];
  return Object.hasOwn(bucket, key) ? bucket[key] : empty;
}

function updateBuckets(buckets: Buckets, changes: Map<string, Entry>): Buckets {
  if (!changes.size) return buckets;
  const next = [...buckets];
  const copied = new Map<number, Record<string, Entry>>();
  for (const [key, entry] of changes) {
    const index = bucketFor(key);
    let bucket = copied.get(index);
    if (!bucket) {
      bucket = { ...buckets[index] };
      copied.set(index, bucket);
      next[index] = bucket;
    }
    Object.defineProperty(bucket, key, {
      enumerable: true,
      value: Object.freeze({
        ...entry,
        dependencies: Object.freeze(entry.dependencies),
        dependents: Object.freeze(entry.dependents),
        attempts: Object.freeze(entry.attempts),
        effects: Object.freeze(entry.effects),
        inbox: Object.freeze(entry.inbox),
      }),
    });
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

function condition(state: CoreState, key: string, entry: Entry): ReadinessReason {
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
    // Preserve Object.values(inbox) order, including integer-like message IDs.
    const inbox =
      entry.inbox.length || ids.length > 1
        ? Object.keys(Object.fromEntries([...entry.inbox, ...ids].map((id) => [id, true])))
        : ids;
    entries.set(key, { ...entry, inbox });
  }
}

function rebuild(state: CoreState): Indexes {
  const entries = new Map<string, Entry>();
  const ordered = Object.keys(state.assignments).sort(
    (left, right) => state.assignments[left].sequence - state.assignments[right].sequence,
  );
  for (const key of ordered) {
    const dependencies = state.assignments[key].after.map(assignmentKey);
    entries.set(key, {
      ...empty,
      dependencies,
      blocked: dependencies.filter((id) => !completed(state.assignments[id])).length,
    });
  }
  linkDependents(entries, emptyBuckets);
  addInputs(entries, emptyBuckets, Object.values(state.inbox));
  for (const [id, attempt] of Object.entries(state.attempts)) {
    const key = assignmentKey(attempt.attempt.ref);
    const entry = entries.get(key) ?? empty;
    entries.set(key, { ...entry, attempts: [...entry.attempts, id] });
  }
  for (const [key, entry] of entries)
    if (entry.attempts.length > 1)
      entries.set(key, {
        ...entry,
        attempts: [...entry.attempts].sort(
          (left, right) =>
            state.attempts[left].attempt.ordinal - state.attempts[right].attempt.ordinal,
        ),
      });
  for (const [id, effect] of Object.entries(state.effects)) {
    const key = assignmentKey(effect.effect.ref);
    const entry = entries.get(key) ?? empty;
    const unresolved = effect.status === "intent" || effect.status === "uncertain";
    entries.set(key, {
      ...entry,
      effects: [...entry.effects, id],
      unresolved: entry.unresolved + Number(unresolved),
    });
  }
  return Object.freeze({
    entries: updateBuckets(emptyBuckets, entries),
    ordered: Object.freeze(ordered),
    ready: Object.freeze(
      ordered.filter((key) => condition(state, key, entries.get(key) ?? empty) === "ready"),
    ),
    queued: Object.freeze(
      ordered.filter((key) => state.assignments[key].execution.phase === "queued"),
    ),
    occupied: Object.freeze(ordered.filter((key) => occupied(state.assignments[key]))),
    cancelled: Object.freeze(
      ordered.filter(
        (key) =>
          state.assignments[key].execution.phase === "queued" &&
          Object.hasOwn(state.cancelled, key),
      ),
    ),
  });
}

function indexes(state: IndexedState): Indexes {
  const saved = state[derived];
  if (
    saved &&
    saved.assignments === state.assignments &&
    saved.attempts === state.attempts &&
    saved.effects === state.effects &&
    saved.inbox === state.inbox &&
    saved.cancelled === state.cancelled
  )
    return saved.indexes;
  return rebuild(state);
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
// by JSON and structuredClone; snapshots and checkpoints rebuild it from state.
export function indexTransition(
  state: CoreState,
  input: Transition,
  apply: () => CoreState,
): CoreState {
  const previous = indexes(state);
  let ordered = previous.ordered;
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
  if (transition?.kind === "settled" && state.inbox !== next.inbox)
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
  if (!affected.size && !changes.size) return indexedProjection(next, previous);
  const value = Object.freeze({
    ordered,
    entries: updateBuckets(previous.entries, changes),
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

export function indexSnapshot(state: CoreState): CoreState {
  return indexedProjection(state, rebuild(state));
}

function indexedProjection(next: CoreState, value: Indexes): CoreState {
  const result = { ...next };
  Object.defineProperty(result, derived, {
    value: Object.freeze({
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

export function dependentAssignments(state: CoreState, key: string): Assignment[] {
  return entryAt(indexes(state).entries, key).dependents.map((id) => state.assignments[id]);
}

export function childCompletionId(notificationId: string): string {
  return `child-completion:${notificationId}`;
}

export function assignmentInputs(state: CoreState, key: string): InboxMessage[] {
  return entryAt(indexes(state).entries, key).inbox.map((id) => state.inbox[id]);
}

export function assignmentAttempts(state: CoreState, key: string): AttemptState[] {
  return entryAt(indexes(state).entries, key).attempts.map((id) => state.attempts[id]);
}

export function assignmentEffects(state: CoreState, key: string): EffectState[] {
  return entryAt(indexes(state).entries, key).effects.map((id) => state.effects[id]);
}

export function queuedAssignments(state: CoreState, cancelled = false): Assignment[] {
  const value = indexes(state);
  return (cancelled ? value.cancelled : value.queued).map((key) => state.assignments[key]);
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
