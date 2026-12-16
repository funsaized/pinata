import {
  childCommandEnvelopeSchema,
  childQuerySchema,
  childQueryResultSchema,
  childWaitResultSchema,
  childWaitSchema,
  type ChildPort,
  type ChildWaitResult,
} from "../contracts/delegation.ts";
import {
  assignmentKey,
  DomainError,
  type AssignmentRef,
  type CallerAuthority,
} from "../contracts/common.ts";
import { type CoreState } from "../contracts/lifecycle.ts";
import { type CommandEnvelope } from "../contracts/commands.ts";
import { childAuthority, descendantWorkers, isDescendant } from "../core/delegation.ts";
import {
  assignmentInputs,
  assignmentsForWorkers,
  nestedWorkerIds,
  occupiedAssignments,
} from "../core/indexes.ts";
import { type Runtime } from "./index.ts";
import { immutable } from "./immutable.ts";

type ChildRuntime = Pick<Runtime, "execute" | "query" | "wait">;
// Select synchronously under the runtime queue. Only detached values can leave that turn.
type Read = <T>(select: (state: CoreState) => T) => Promise<T>;

function awaitReply<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("Child request wait aborted"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export class ChildBindings {
  private readonly runtime: ChildRuntime;
  private readonly read: Read;
  private readonly waiting = new Set<string>();
  constructor(runtime: ChildRuntime, read: Read) {
    this.runtime = runtime;
    this.read = read;
  }

  bind(parent: AssignmentRef): ChildPort {
    const bound = immutable(parent);
    const localRef = (ref: { worker: string; assignment: number }) => ({ run: bound.run, ...ref });
    const scopedId = (id: string) => `child:${assignmentKey(bound)}:${id}`;
    return {
      execute: async (input, signal) => {
        signal?.throwIfAborted();
        const request = childCommandEnvelopeSchema.parse(input);
        const caller = await this.read((state) => childAuthority(state, bound));
        const command = request.command;
        let translated: CommandEnvelope["command"];
        switch (command.kind) {
          case "add":
            translated = {
              kind: "add",
              workers: command.workers.map((worker) => ({
                ...worker,
                origin: worker.origin ? localRef(worker.origin) : undefined,
                ...(worker.messageId ? { messageId: scopedId(worker.messageId) } : {}),
                after: worker.after.map((ref) => (typeof ref === "string" ? ref : localRef(ref))),
              })),
            };
            break;
          case "follow_up":
            translated = {
              ...command,
              messageId: scopedId(command.messageId),
              after: command.after.map((ref) => (typeof ref === "string" ? ref : localRef(ref))),
            };
            break;
          case "steer":
            translated = { ...command, messageId: scopedId(command.messageId) };
            break;
          case "cancel":
            translated = command;
            break;
        }
        return awaitReply(
          this.runtime.execute(
            { requestId: scopedId(request.requestId), command: translated },
            caller,
          ),
          signal,
        );
      },
      query: async (input, signal) => {
        signal?.throwIfAborted();
        const query = childQuerySchema.parse(input);
        if (query.kind === "status")
          return this.read((state) => {
            childAuthority(state, bound);
            const descendants = descendantWorkers(state, bound.worker);
            // A status query includes notices from earlier assignments, in
            // delivery order even when an older child finishes last.
            const inbox =
              state.latest[bound.worker] === 1
                ? assignmentInputs(state, assignmentKey(bound))
                : Object.values(state.inbox);
            return immutable({
              kind: "status" as const,
              workers: nestedWorkerIds(state)
                .filter((id) => descendants.has(id))
                .map((id) => state.workers[id]),
              assignments: assignmentsForWorkers(state, descendants, "all"),
              notices: inbox.filter(
                (message) => message.kind === "notice" && message.target.worker === bound.worker,
              ),
              maxConcurrent: state.maxConcurrent,
            });
          });
        const caller = await this.read((state) => {
          const authority = childAuthority(state, bound);
          if (!isDescendant(state, bound.worker, query.ref.worker))
            throw new DomainError(
              "capability_denied",
              "Child query targets a worker outside its parent's descendants",
            );
          return authority;
        });
        return childQueryResultSchema.parse(
          await awaitReply(
            this.runtime.query({ ...query, ref: localRef(query.ref) }, caller),
            signal,
          ),
        );
      },
      wait: (input, signal) => this.wait(bound, input, signal),
    };
  }

  private async wait(
    parent: AssignmentRef,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ChildWaitResult> {
    const request = childWaitSchema.parse(input);
    const parentKey = assignmentKey(parent);
    this.waiting.add(parentKey);
    try {
      const selection = await this.read((state) => this.selectWait(state, parent, request.workers));
      if ("status" in selection) return selection;
      return childWaitResultSchema.parse(
        await this.runtime.wait(
          { workers: selection.workers, next: request.next },
          selection.caller,
          signal,
        ),
      );
    } finally {
      this.waiting.delete(parentKey);
    }
  }

  private selectWait(
    state: CoreState,
    parent: AssignmentRef,
    requested?: string[],
  ): ChildWaitResult | { workers: string[]; caller: CallerAuthority } {
    const parentKey = assignmentKey(parent);
    const caller = childAuthority(state, parent);
    const wanted = requested ? new Set(requested) : descendantWorkers(state, parent.worker);
    if (requested?.some((worker) => !isDescendant(state, parent.worker, worker)))
      throw new DomainError(
        "capability_denied",
        "Child wait targets a worker outside its parent's descendants",
      );
    const workers = requested ?? [...wanted];
    const selected = assignmentsForWorkers(state, wanted, "outstanding").filter(
      (assignment) => assignment.execution.phase !== "ended",
    );
    const queued = selected.filter((assignment) => assignment.execution.phase === "queued");
    // All roots ask about the same parent in one revision. A successful
    // search ends the wait. A failed one has exhausted every visited edge.
    const visited = new Set<string>();
    const dependsOnParent = (initial: AssignmentRef): boolean => {
      const pending = [initial];
      while (pending.length) {
        const ref = pending.pop();
        if (!ref) break;
        const key = assignmentKey(ref);
        if (key === parentKey) return true;
        if (visited.has(key)) continue;
        visited.add(key);
        const assignment = state.assignments[key];
        if (assignment && assignment.execution.phase !== "ended")
          for (const dependency of assignment.after) pending.push(dependency);
      }
      return false;
    };
    const occupied = occupiedAssignments(state);
    const dependencyBlocked = queued.some((assignment) => assignment.after.some(dependsOnParent));
    const capacityBlocked =
      queued.length > 0 &&
      state.maxConcurrent !== null &&
      occupied.length >= state.maxConcurrent &&
      occupied.every((assignment) => this.waiting.has(assignmentKey(assignment.ref)));
    if (dependencyBlocked || capacityBlocked)
      return {
        status: dependencyBlocked ? "dependency_blocked" : "capacity_blocked",
        targets: selected.map(({ ref }) => Object.freeze({ ...ref })),
        results: [],
        cursor: state.revision,
        guidance:
          "Inspect child status without blocking, then finish this parent assignment to release its ordering/capacity slot. The coordinator can explicitly continue it after the children finish.",
      };
    return { workers, caller };
  }
}
