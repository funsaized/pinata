import { reduceSchedule } from "./legacy-schedule.ts";
import { recordMessage } from "./messages.ts";
import {
  assignmentKey,
  DomainError,
  type ArtifactRef,
  type Assignment,
  type AssignmentResult,
  type CoreState,
  type Transition,
} from "../contracts/index.ts";
import { reduceApplication } from "./application.ts";
import { validateAcceptance } from "./invariants.ts";
import { reduceLifecycle, type UpdateEntry } from "./lifecycle.ts";
import { validateExecutionTransition, validateSettlement } from "./execution.ts";
import {
  freezeOwned,
  isLargeAcceptance,
  isValidatedTransition,
  type StateSnapshots,
} from "./snapshot.ts";
import { childCompletionId, indexPublished, indexSnapshot, indexTransition } from "./indexes.ts";

export type { CoreState, EffectState } from "../contracts/index.ts";
export type State = CoreState;

export function initialState(run: string): CoreState {
  return {
    run,
    revision: 0,
    nextSequence: 1,
    workers: {},
    assignments: {},
    latest: {},
    inbox: {},
    messages: {},
    receipts: {},
    effects: {},
    applications: {},
    schedules: {},
    attempts: {},
    sessions: {},
    contextUsage: {},
    cancelled: {},
    attachment: "foreground",
    results: {},
    outbox: {},
    maxConcurrent: null,
  };
}

function setEntry<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function requireAssignment(state: CoreState, key: string): Assignment {
  const assignment = Object.hasOwn(state.assignments, key) ? state.assignments[key] : undefined;
  if (!assignment)
    throw new DomainError("conflict", `Transition references an unknown assignment: ${key}`);
  return assignment;
}

const copyAndSet: UpdateEntry = (record, key, value) => ({ ...record, [key]: value });

const setOwned: UpdateEntry = (record, key, value) => {
  setEntry(record, key, value);
  return record;
};

type ReplayFrame = { record: { revision: number; transition: Transition } };
type ReplayRange = { through?: number; from?: CoreState };
type ReplayInput = "copy" | "consume" | "share";

function replayRecord(
  state: CoreState,
  { transition, revision }: ReplayFrame["record"],
  update: UpdateEntry,
  input: ReplayInput,
): CoreState {
  // Only a full replay owns every table. These events retain scalar
  // values and leave every scheduling index and table identity intact.
  if (
    update === setOwned &&
    ((transition.kind === "capacity_changed" &&
      (typeof transition.maxConcurrent === "number" || transition.maxConcurrent === null)) ||
      (transition.kind === "response_observed" && typeof transition.status === "string"))
  )
    return reduceTransition(state, transition, revision, update, "in-place");
  // A recovering owner retains both the journal and its projection. They
  // can share a row only after all nested values have become immutable.
  if (input === "share") freezeOwned(transition);
  return indexTransition(state, transition, () =>
    reduceTransition(state, transition, revision, update, input === "copy" ? "copy" : "consume"),
  );
}

function replayLimit(
  run: string,
  state: CoreState,
  frames: readonly ReplayFrame[],
  through = frames.length,
): number {
  if (
    state.run !== run ||
    !Number.isSafeInteger(through) ||
    through < state.revision ||
    through > frames.length
  )
    throw new DomainError("conflict", "Replay cursor does not belong to this journal");
  return through;
}

// No intermediate revision escapes. The ordinary reducer still detaches
// transitions and validates them in order. Index maintenance observes each
// change before the next transition, just as it does on a live run.
export function replayTransitions(
  run: string,
  frames: readonly ReplayFrame[],
  // A starting projection must come from earlier semantic replay.
  options: ReplayRange = {},
): CoreState {
  let state = indexSnapshot(options.from ? structuredClone(options.from) : initialState(run));
  const through = replayLimit(run, state, frames, options.through);
  for (let index = state.revision; index < through; index++)
    state = replayRecord(state, frames[index].record, setOwned, "copy");
  return state;
}

// Transfer the private checkpoint into the owner's projection. No caller
// may observe or reuse its mutable tables after this point.
export function replayForOwner(
  run: string,
  frames: readonly ReplayFrame[],
  options: ReplayRange = {},
): Generator<void, CoreState> {
  const state = options.from ?? indexSnapshot(initialState(run));
  const through = replayLimit(run, state, frames, options.through);
  return replayPrivate(state, frames, {
    start: state.revision,
    through,
    update: setOwned,
    input: "share",
  });
}

// The starting projection may still have readers. Copy each table only
// on its first change, including response tables nested inside attempts.
function copyOnWrite(): UpdateEntry {
  const owned = new WeakSet<object>();
  return <T>(table: Record<string, T>, key: string, value: T) => {
    if (owned.has(table)) return setOwned(table, key, value);
    const next = { ...table };
    owned.add(next);
    return setOwned(next, key, value);
  };
}

export function replayTail(previous: CoreState, frames: readonly ReplayFrame[]): CoreState {
  const update = copyOnWrite();
  let state = previous;
  for (const { record } of frames) state = replayRecord(state, record, update, "copy");
  return state;
}

// The saved source owns the scanned frames. It can share rows between
// its private history and projection, freezing them before publication.
// A previous view can still be read at any suspension point.
export function* replaySaved(
  run: string,
  frames: readonly ReplayFrame[],
  previous?: CoreState,
): Generator<void, CoreState> {
  const state = previous ?? indexSnapshot(initialState(run));
  if (state.run !== run) throw new DomainError("conflict", "Replay belongs to another run");
  return yield* replayPrivate(state, frames, {
    start: 0,
    through: frames.length,
    input: "consume",
    update: previous ? copyOnWrite() : setOwned,
  });
}

type PrivateReplay = {
  start: number;
  through: number;
  input: "consume" | "share";
  update: UpdateEntry;
};

function* replayPrivate(
  state: CoreState,
  frames: readonly ReplayFrame[],
  { start, through, update, input }: PrivateReplay,
): Generator<void, CoreState> {
  for (let i = start; i < through; i++) {
    const { record } = frames[i];
    const large = isLargeAcceptance(record.transition);
    if (large) yield;
    state = replayRecord(state, record, update, input);
    if (large || (i + 1) % 64 === 0) yield;
  }
  return state;
}

// Staging one edit per row costs more than copying the tables when a
// batch doubles the team. Check revisions too, since an inbox or receipt
// table can grow long before the second assignment. Private replay needs
// neither undo records nor a publication step.
function stageRevision(
  state: CoreState,
  transition: Transition,
  revision: number,
  update: UpdateEntry,
): CoreState {
  const count = transition.kind === "accepted" ? transition.assignments.length : 0;
  const replace = count > 1 && count >= Math.max(state.nextSequence - 1, state.revision);
  return indexTransition(state, transition, () =>
    reduceTransition(state, transition, revision, replace ? copyOnWrite() : update),
  );
}

// A subscriber can read the current projection synchronously between events.
// Retaining a revision gives up ownership of every table, including nested
// response maps. The next edit then forks just the table it touches.
export class ProjectionCursor {
  private projection: CoreState;
  private editable?: WeakSet<object>;

  constructor(snapshot: CoreState) {
    this.projection = indexSnapshot(snapshot);
  }

  get current(): CoreState {
    return this.projection;
  }

  retain(): CoreState {
    this.editable = undefined;
    return this.projection;
  }

  // Admission can insert several assignments. A lifecycle transition can
  // replace one existing row. Return the prior row so a subscriber
  // can refresh its view even when the table is reused.
  advance(transition: Transition, revision: number): Assignment | undefined {
    const state = this.projection;
    let replaced: Assignment | undefined;
    const undo: Array<() => void> = [];
    const update: UpdateEntry = <T>(table: Record<string, T>, key: string, value: T) => {
      if (table === state.assignments && Object.hasOwn(state.assignments, key))
        replaced = state.assignments[key];
      if (!this.editable?.has(table)) {
        const next = copyAndSet(table, key, value);
        this.editable ??= new WeakSet();
        this.editable.add(next);
        return next;
      }
      // A later check in the same transition can still reject the event.
      const prior = Object.getOwnPropertyDescriptor(table, key);
      undo.push(() => {
        if (prior) Object.defineProperty(table, key, prior);
        else delete table[key];
      });
      return setOwned(table, key, value);
    };
    try {
      this.projection = stageRevision(state, transition, revision, update);
      return replaced;
    } catch (error) {
      for (const restore of undo.reverse()) restore();
      throw error;
    }
  }
}

// The runtime owns two private projections. Planning changes only the draft.
// Each successful publication repeats just the entry replacements on the
// committed tables. No validation, planning or IO runs a second time.
// Readers must detach snapshots. Discard the writer after any failed group.
export class ProjectionWriter {
  private readonly committed = new WeakMap<object, object>();
  private readonly snapshots?: StateSnapshots;
  private draft: CoreState;

  constructor(owned: CoreState, snapshots?: StateSnapshots) {
    this.draft = owned;
    this.snapshots = snapshots;
  }

  get current(): CoreState {
    return this.draft;
  }

  // Tables occur directly on CoreState and on attempts (responses). Values
  // with no edited tables can be shared unchanged between the two projections.
  private forPublication<T>(value: T): T {
    if (!value || typeof value !== "object") return value;
    let copy: T | undefined;
    for (const key in value) {
      const child = value[key];
      if (!child || typeof child !== "object") continue;
      const table = this.committed.get(child);
      if (!table) continue;
      copy ??= { ...value };
      copy[key] = table as typeof child;
    }
    return copy ?? value;
  }

  stage(transition: Transition): () => CoreState {
    const edits: Array<() => void> = [];
    const update: UpdateEntry = <T>(table: Record<string, T>, key: string, value: T) => {
      // Fork a table on its first edit. Later revisions, including later
      // groups, replace only the affected key on each side of the barrier.
      const committed = this.committed.get(table) as Record<string, T> | undefined;
      const destination = committed ?? table;
      const draft = committed ? table : { ...table };
      if (!committed) this.committed.set(draft, destination);
      const published = this.forPublication(value);
      edits.push(() => {
        this.snapshots?.changed(destination);
        setEntry(destination, key, published);
      });
      return setOwned(draft, key, value);
    };
    const state = this.draft;
    this.draft = stageRevision(state, transition, state.revision + 1, update);
    const projection = indexPublished(this.forPublication(this.draft), this.draft);
    return () => {
      for (const edit of edits) edit();
      this.snapshots?.published(projection, transition);
      return projection;
    };
  }
}

// Transition validation happens once at the journal boundary. The reducer never performs IO.
export function reduce(state: CoreState, value: Transition, revision: number): CoreState {
  // An admission or cancellation can change thousands of rows in the same table.
  const update =
    value.kind === "accepted" || value.kind === "control_accepted" ? copyOnWrite() : copyAndSet;
  return indexTransition(state, value, () => reduceTransition(state, value, revision, update));
}

function reduceTransition(
  state: CoreState,
  value: Transition,
  revision: number,
  update: UpdateEntry,
  mode: "copy" | "consume" | "in-place" = "copy",
): CoreState {
  if (revision !== state.revision + 1)
    throw new DomainError("conflict", "Journal revision is not contiguous");
  const next = mode === "in-place" ? state : { ...state };
  const transition =
    mode !== "copy" || isValidatedTransition(value) ? value : structuredClone(value);
  next.revision = revision;
  switch (transition.kind) {
    case "message_sent":
      return recordMessage(state, transition.message, next, update);
    case "schedule_changed":
    case "schedule_occurrence":
      return reduceSchedule(state, transition, revision, reduce);
    case "application_accepted":
    case "application_observed":
      return reduceApplication(state, transition, revision);
    case "accepted": {
      validateAcceptance(state, transition, revision);
      if (transition.decisions) {
        next.messages = { ...state.messages };
        for (const { decisionId, text } of transition.decisions.answers) {
          next.messages[decisionId] = { ...state.messages[decisionId], answer: { text, revision } };
        }
      }
      for (const worker of transition.workers) {
        if (Object.hasOwn(next.workers, worker.id))
          throw new DomainError("conflict", `Worker already accepted: ${worker.id}`);
        next.workers = update(next.workers, worker.id, worker);
      }
      for (const assignment of transition.assignments) {
        const key = assignmentKey(assignment.ref);
        const latest = Object.hasOwn(next.latest, assignment.ref.worker)
          ? next.latest[assignment.ref.worker]
          : 0;
        if (
          assignment.ref.run !== state.run ||
          !Object.hasOwn(next.workers, assignment.ref.worker) ||
          Object.hasOwn(next.assignments, key) ||
          assignment.ref.assignment !== latest + 1 ||
          assignment.sequence !== next.nextSequence
        )
          throw new DomainError("conflict", `Invalid accepted assignment: ${key}`);
        next.assignments = update(next.assignments, key, assignment);
        next.latest = update(next.latest, assignment.ref.worker, assignment.ref.assignment);
        next.nextSequence += 1;
      }
      for (const message of transition.messages) {
        if (Object.hasOwn(next.inbox, message.id))
          throw new DomainError("conflict", `Message already accepted: ${message.id}`);
        requireAssignment(next, assignmentKey(message.target));
        next.inbox = update(next.inbox, message.id, message);
      }
      next.receipts = update(state.receipts, transition.requestId, {
        payloadDigest: transition.payloadDigest,
        receipt: transition.receipt,
      });
      if (transition.config) {
        if (state.config) throw new DomainError("conflict", "Run configuration is already frozen");
        next.config = transition.config;
        if (transition.modelLayers) next.modelLayers = transition.modelLayers;
      }
      if (transition.maxConcurrent !== undefined) {
        if (state.nextSequence !== 1)
          throw new DomainError("conflict", "Initial capacity is already frozen");
        next.maxConcurrent = transition.maxConcurrent;
      }
      return next;
    }
    case "effect_intent": {
      requireAssignment(next, assignmentKey(transition.effect.ref));
      if (Object.hasOwn(next.effects, transition.effect.id))
        throw new DomainError("conflict", `Effect already recorded: ${transition.effect.id}`);
      next.effects = update(state.effects, transition.effect.id, {
        effect: transition.effect,
        status: "intent",
      });
      return next;
    }
    case "effect_observed": {
      const effect = Object.hasOwn(next.effects, transition.effectId)
        ? next.effects[transition.effectId]
        : undefined;
      if (!effect || (effect.status !== "intent" && effect.status !== "uncertain"))
        throw new DomainError("conflict", `Effect cannot be observed: ${transition.effectId}`);
      next.effects = update(state.effects, transition.effectId, {
        ...effect,
        status: transition.status,
        ...(transition.detail === undefined ? {} : { detail: transition.detail }),
      });
      return next;
    }
    case "assignment_state": {
      const key = assignmentKey(transition.ref);
      const assignment = requireAssignment(next, key);
      validateExecutionTransition(state, assignment, transition.execution);
      next.assignments = update(state.assignments, key, {
        ...assignment,
        execution: transition.execution,
      });
      return next;
    }
    case "settled": {
      const key = assignmentKey(transition.result.ref);
      const assignment = requireAssignment(next, key);
      validateSettlement(state, transition);
      if (
        transition.result.execution.phase !== "ended" ||
        Object.hasOwn(next.results, key) ||
        Object.hasOwn(next.outbox, transition.notificationId)
      )
        throw new DomainError("conflict", "Settlement must be unique and ended");
      next.assignments = update(state.assignments, key, {
        ...assignment,
        execution: transition.result.execution,
      });
      next.results = update(state.results, key, {
        result: transition.result,
        artifact: transition.resultArtifact,
      });
      const parent = state.workers[transition.result.ref.worker].parentAssignment;
      if (parent) {
        const message = {
          id: childCompletionId(transition.notificationId),
          target: parent,
          sender: "runtime",
          kind: "notice" as const,
          text: JSON.stringify({
            kind: "child_completion",
            ref: transition.result.ref,
            result: transition.resultArtifact,
            execution: transition.result.execution,
            summary: transition.result.summary,
          }),
          state: "recorded" as const,
          attempts: [],
        };
        if (Object.hasOwn(state.inbox, message.id))
          throw new DomainError("conflict", "Child completion notice identity is already used");
        next.inbox = update(state.inbox, message.id, message);
      }
      next.outbox = update(state.outbox, transition.notificationId, {
        ref: transition.result.ref,
        result: transition.resultArtifact,
        state: "recorded",
        attempts: [],
      });
      return next;
    }
    case "inbox_state": {
      const message = Object.hasOwn(next.inbox, transition.messageId)
        ? next.inbox[transition.messageId]
        : undefined;
      const consumed = message?.attempts.at(-1);
      if (
        message?.state === "consumed" &&
        transition.state === "consumed" &&
        consumed?.id === transition.attemptId &&
        consumed.checkpoint &&
        transition.checkpoint &&
        consumed.checkpoint.digest === transition.checkpoint.digest &&
        consumed.checkpoint.size === transition.checkpoint.size
      )
        return next;
      if (
        !message ||
        message.state === "consumed" ||
        (transition.state === "consumed" && !transition.checkpoint)
      )
        throw new DomainError(
          "conflict",
          "Inbox observation lacks a valid message or consumption checkpoint",
        );
      if (transition.state !== "dispatch_intent" && message.state === "recorded")
        throw new DomainError("conflict", "Input observation precedes its dispatch intent");
      if (transition.state === "dispatch_intent" && message.state !== "recorded")
        throw new DomainError(
          "conflict",
          "Input delivery must be reconciled before another attempt",
        );
      if (
        transition.state !== "dispatch_intent" &&
        message.attempts.at(-1)?.id !== transition.attemptId
      )
        throw new DomainError("conflict", "Input observation names a different dispatch attempt");
      next.inbox = update(state.inbox, transition.messageId, {
        ...message,
        state: transition.state,
        attempts: [
          ...message.attempts,
          {
            id: transition.attemptId,
            state: transition.state,
            ...(transition.checkpoint ? { checkpoint: transition.checkpoint } : {}),
          },
        ],
      });
      return next;
    }
    case "capacity_changed":
      next.maxConcurrent = transition.maxConcurrent;
      return next;
    default:
      return reduceLifecycle(state, transition, next, update);
  }
}

export function dependencyResults(
  state: CoreState,
  assignment: Assignment,
): Array<{ ref: AssignmentResult["ref"]; result: AssignmentResult; artifact: ArtifactRef }> {
  return assignment.after.map((ref) => {
    const stored = state.results[assignmentKey(ref)];
    if (!stored)
      throw new DomainError(
        "context_unavailable",
        `Missing result for ${ref.worker}/${ref.assignment}`,
      );
    return {
      ref: structuredClone(ref),
      result: structuredClone(stored.result),
      artifact: structuredClone(stored.artifact),
    };
  });
}
