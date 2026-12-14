import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assignmentKey,
  configSchema,
  commandEnvelopeSchema,
  exportSchemas,
  DomainError,
  runtimeQuerySchema,
  queryResultSchema,
  surfaceCallSchema,
  type CoreState,
  type Manifest,
  type Owner,
  type Transition,
  type RuntimeEvent,
  type SurfaceReply,
} from "../contracts/index.ts";
import { replaySaved } from "../core/state.ts";
import { snapshotProjection } from "../core/indexes.ts";
import { MessageQueries } from "../core/messages.ts";
import { inspectSavedStore, recheckSavedStore, type SavedCheck } from "../storage/journal.ts";
import { StorageError } from "../storage/io.ts";
import { artifactReader, verifyArtifactBytes } from "../storage/artifact-reader.ts";
import { finishReplay } from "../storage/replay.ts";
import { freezeOwned } from "../runtime/immutable.ts";
import { ConversationQueries, savedConversation } from "../runtime/queries.ts";
import { readChanges } from "../runtime/changes.ts";
import { surfaceError, type RuntimeSource, type SnapshotEvent } from "./runtime.ts";

type SavedView = {
  manifest: Manifest;
  bytes: number;
  state: CoreState;
  snapshot?: CoreState;
  history: Array<{ digest: string; transition: Transition }>;
  index?: SavedIndex;
};

type SavedIndex = { view: WeakRef<SavedView>; check?: SavedCheck };
type Inspection = { view: SavedView; owner?: Owner };

export const recentRunLimit = 8;
export const recentJournalBytes = 128 * 1024 * 1024;

// A reader owns its index. Counting live indexes must not dereference
// unrelated views and keep their full histories alive through this job.
let recent = new Map<string, WeakRef<SavedIndex>>();
const scheduled = new Map<string, Promise<Inspection>>();
const reading = new Map<string, Promise<Inspection>>();

function remember(view: SavedView, check: SavedCheck): void {
  // Always keep the newest check. Bound extra request indexes by the
  // journal bytes they cover, even when readers remain open.
  view.index = { view: new WeakRef(view), check };
  const next = new Map([[check.directory, new WeakRef(view.index)]]);
  let bytes = check.size;
  for (const [directory, reference] of recent) {
    const other = reference.deref();
    if (!other?.check) continue;
    if (
      directory === check.directory ||
      next.size >= recentRunLimit ||
      bytes + other.check.size > recentJournalBytes
    ) {
      other.check = undefined;
      continue;
    }
    next.set(directory, reference);
    bytes += other.check.size;
  }
  recent = next;
}

// Share only requests that arrived before the manifest read. A later
// group waits for the first replay, then opens and verifies the files
// again even if the previous attempt failed. Other runs never wait.
function inspect(directory: string): Promise<Inspection> {
  const pending = scheduled.get(directory);
  if (pending) return pending;
  const previous = reading.get(directory);
  const start = async () => {
    scheduled.delete(directory);
    try {
      return await readView(directory);
    } finally {
      if (reading.get(directory) === result) reading.delete(directory);
    }
  };
  const result = previous ? previous.then(start, start) : Promise.resolve().then(start);
  scheduled.set(directory, result);
  reading.set(directory, result);
  return result;
}

async function readView(directory: string): Promise<Inspection> {
  const index = recent.get(directory)?.deref();
  const prior = index?.view.deref();
  const previous = prior && index?.check;
  const suffix = previous ? await recheckSavedStore(previous) : undefined;
  const inspected = suffix ?? (await inspectSavedStore(directory));
  if (inspected.tail.length)
    throw new StorageError(
      "conflict",
      "Saved run has an unresolved journal tail; retain and reconcile it before viewing a complete snapshot",
    );
  if (prior && suffix && !suffix.frames.length) {
    remember(prior, suffix.check);
    return { view: prior, owner: suffix.owner };
  }
  const state = await finishReplay(
    replaySaved(inspected.manifest.run, inspected.frames, suffix ? prior?.state : undefined),
  );
  const history = inspected.frames.map(({ digest, record }) => ({
    digest,
    transition: record.transition,
  }));
  const view = {
    manifest: inspected.manifest,
    bytes: inspected.check.size,
    state,
    history: prior && suffix ? prior.history.concat(history) : history,
  };
  remember(view, inspected.check);
  return { view, owner: inspected.owner };
}

export async function openSavedSource(directory: string): Promise<RuntimeSource> {
  return savedSource(directory, await inspect(resolve(directory)));
}

export async function openProjectSource(
  directory: string,
  expected: Manifest,
): Promise<{ source: RuntimeSource; bytes: number }> {
  const inspected = await inspect(directory);
  if (!isDeepStrictEqual(inspected.view.manifest, expected))
    throw new DomainError("conflict", "The selected run changed while opening its saved history");
  return { source: savedSource(directory, inspected), bytes: inspected.view.bytes };
}

function savedSource(directory: string, { view, owner }: Inspection): RuntimeSource {
  const { state } = view;
  const messages = new MessageQueries();
  const ownerEpoch = owner?.epoch ?? `saved/${view.history.at(-1)?.digest ?? "empty"}`;
  // A saved projection never changes. Keep its private indexes out of the
  // public object and freeze it only when a full snapshot is requested.
  let snapshot: SnapshotEvent | undefined;
  function current(): SnapshotEvent {
    return (snapshot ??= Object.freeze<SnapshotEvent>({
      schemaVersion: 1,
      kind: "snapshot",
      id: `${state.run}/saved/${state.revision}`,
      revision: state.revision,
      ownerEpoch,
      snapshot: (view.snapshot ??= snapshotProjection(state, "saved")),
    }));
  }

  // The journal has already proved contiguous revisions. Keep only what
  // a future events query needs and construct IDs for its requested suffix.
  function eventsSince(since: number): RuntimeEvent[] {
    return freezeOwned(
      view.history.slice(since).map<RuntimeEvent>(({ digest, transition }, offset) => {
        const revision = since + 1 + offset;
        return {
          schemaVersion: 1,
          kind: "committed",
          id: `${state.run}/transaction/${revision}/${digest}`,
          revision,
          ownerEpoch,
          transition,
        };
      }),
    );
  }
  const conversations = new ConversationQueries({ read: artifactReader(directory) });
  const source: RuntimeSource = {
    run: state.run,
    location: { workspace: view.manifest.workspace, directory },
    capabilities: {
      live: false,
      control: false,
      wait: false,
      recover: false,
      notifications: false,
      snapshots: true,
    },
    snapshot: current,
    async subscribe(consume) {
      await consume(current());
      return () => {};
    },
    async request(input): Promise<SurfaceReply> {
      try {
        const call = surfaceCallSchema.parse(input);
        if (call.method === "execute") {
          const parsed = commandEnvelopeSchema.safeParse(call.input);
          const requestId = parsed.success
            ? parsed.data.requestId
            : typeof call.input === "object" &&
                call.input !== null &&
                "requestId" in call.input &&
                typeof call.input.requestId === "string" &&
                call.input.requestId.length &&
                !call.input.requestId.includes("\0")
              ? call.input.requestId
              : "invalid-request";
          const issue = !parsed.success ? parsed.error.issues[0] : undefined;
          return {
            status: "ok",
            response: {
              method: "execute",
              result: {
                status: "rejected",
                requestId,
                revision: state.revision,
                error: parsed.success
                  ? {
                      code: "capability_denied",
                      message:
                        "Saved run sources are read-only; use Pi tools or an embedded owning runtime for control",
                    }
                  : {
                      code: "invalid_input",
                      message: issue?.message ?? "Invalid command envelope",
                      ...(issue?.path.length ? { field: issue.path.join(".") } : {}),
                    },
              },
            },
          };
        }
        if (call.method !== "query")
          throw new DomainError(
            "unsupported",
            "Saved run sources cannot wait, recover or acknowledge notifications; use Pi tools or an embedded owning runtime",
          );
        const query = runtimeQuerySchema.parse(call.input);
        switch (query.kind) {
          case "conversation_preview":
            return {
              status: "ok",
              response: {
                method: "query",
                result: await conversations.preview(query.ref, savedConversation(state, query.ref)),
              },
            };
          case "messages":
            return {
              status: "ok",
              response: { method: "query", result: structuredClone(messages.query(state, query)) },
            };
          case "application":
            return {
              status: "ok",
              response: {
                method: "query",
                result: {
                  kind: "application",
                  operation: Object.hasOwn(state.applications, query.operationId)
                    ? structuredClone(state.applications[query.operationId])
                    : null,
                },
              },
            };
          case "changes": {
            const key = assignmentKey(query.ref);
            if (query.ref.run !== state.run || !Object.hasOwn(state.assignments, key))
              throw new DomainError("invalid_input", "Unknown changes assignment", "ref");
            return {
              status: "ok",
              response: {
                method: "query",
                result: await readChanges(query.ref, state.results[key]?.result.snapshot, {
                  read: (ref) => verifyArtifactBytes(directory, ref),
                }),
              },
            };
          }
          case "config":
            return {
              status: "ok",
              response: {
                method: "query",
                result: {
                  kind: "config",
                  config: state.config
                    ? configSchema.parse(
                        JSON.parse(
                          Buffer.from(await verifyArtifactBytes(directory, state.config)).toString(
                            "utf8",
                          ),
                        ),
                      )
                    : null,
                },
              },
            };
          case "status":
            return {
              status: "ok",
              response: {
                method: "query",
                result: { kind: "status", state: current().snapshot },
              },
            };
          case "receipt":
            return {
              status: "ok",
              response: {
                method: "query",
                result: {
                  kind: "receipt",
                  receipt: structuredClone(state.receipts[query.requestId]?.receipt ?? null),
                },
              },
            };
          case "result": {
            const found = state.results[assignmentKey(query.ref)];
            return {
              status: "ok",
              response: {
                method: "query",
                result: freezeOwned({
                  kind: "result" as const,
                  result: found?.result ?? null,
                  ...(found ? { artifact: found.artifact } : {}),
                }),
              },
            };
          }
          case "conversation":
            return {
              status: "ok",
              response: {
                method: "query",
                result: await conversations.query(query, savedConversation(state, query.ref)),
              },
            };
          case "events":
            return {
              status: "ok",
              response: {
                method: "query",
                result: {
                  kind: "events",
                  events: eventsSince(query.since),
                  cursor: state.revision,
                },
              },
            };
          case "schemas": {
            const schemas = exportSchemas(query.name);
            return {
              status: "ok",
              response: {
                method: "query",
                result: queryResultSchema.parse({
                  kind: "schemas",
                  schemas,
                }),
              },
            };
          }
          default:
            throw new DomainError(
              "unsupported",
              `${query.kind} queries require a live runtime source`,
            );
        }
      } catch (error) {
        return { status: "error", error: surfaceError(error) };
      }
    },
  };
  return source;
}
