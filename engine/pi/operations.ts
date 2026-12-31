import { z } from "zod";
import {
  DomainError,
  identitySchema,
  recoveryRequestSchema,
  runtimeCommandSchema,
  runtimeQuerySchema,
  toolPageRequestSchema,
  waitRequestSchema,
  waitTimeoutSchema,
} from "../contracts/index.ts";

// Both the CLI and Pi describe these operations. Only Pi needs the
// registration, rendering and session code in tools.ts.
type ToolOperation = {
  name: string;
  description: string;
  schema: z.ZodType;
  output?: string;
  request(value: Record<string, unknown>, callId: string): unknown;
};

function commandTool(name: string, kind: string, description: string): ToolOperation {
  const command = runtimeCommandSchema.options.find((option) => option.shape.kind.value === kind);
  if (!command) throw new Error(`No canonical command schema for ${kind}`);
  return {
    name,
    description,
    schema: z.strictObject({
      ...Object.fromEntries(Object.entries(command.shape).filter(([key]) => key !== "kind")),
      requestId: identitySchema.optional(),
    }),
    request({ requestId, ...value }, callId) {
      return {
        method: "execute",
        input: { requestId: requestId ?? callId, command: { kind, ...value } },
      };
    },
  };
}

function queryTool(name: string, kind: string, description: string): ToolOperation {
  const query = runtimeQuerySchema.options.find((option) => option.shape.kind.value === kind);
  if (!query) throw new Error(`No canonical query schema for ${kind}`);
  return {
    name,
    description,
    schema: z.strictObject(
      Object.fromEntries(Object.entries(query.shape).filter(([key]) => key !== "kind")),
    ),
    request: (value) => ({ method: "query", input: { kind, ...value } }),
  };
}

const runCommands = runtimeCommandSchema.options.filter((option) =>
  ["launch", "send", "create", "add", "follow_up", "continue", "background", "capacity"].includes(
    option.shape.kind.value,
  ),
);
export const coordinatorTools: readonly ToolOperation[] = [
  {
    name: "pinata_page",
    description:
      "Read the next bounded fragment of an immutable tool reply using its nextCursor. Concatenate text fragments in offset order to recover the complete original JSON. Cursors expire when their host closes; re-query the original read operation for a fresh cursor.",
    schema: toolPageRequestSchema,
    output: "pinata.tool-page-reply.v1",
    request() {
      throw new DomainError("unsupported", "Tool pages require the original Pi presentation host");
    },
  },
  {
    name: "pinata_run",
    description:
      'Start workers with {kind: "launch", workers: [{agent: "builder", task: "Your assignment"}]}. Use launch again to add workers. The agent name is the default worker ID. Give another instance a unique id. Use {kind: "send", worker: "builder", text: "..."} to steer pending work or start a follow-up after completion. Use continue explicitly for stopped work. Only the first launch accepts run config. Workers can override workspace, backend and lifetime or supply context. Lifetime defaults to surviving for process and herdr-pi. Omit inheritContext unless parent import is explicitly granted. The coordinator decides testing and acceptance.',
    schema: z.strictObject({
      requestId: identitySchema.optional(),
      command: z.union(runCommands),
      notify: z
        .enum(["all", "none"])
        .optional()
        .describe(
          "Pi resumes for blocking questions and once all watched assignments settle. Defaults to all. Use none to suppress automatic turns.",
        ),
    }),
    request: ({ requestId, command }, callId) => ({
      method: "execute",
      input: { requestId: requestId ?? callId, command },
    }),
  },
  commandTool(
    "pinata_steer",
    "steer",
    "Record instructions for an active or queued assignment. The receipt distinguishes durable acceptance from transport and consumption.",
  ),
  commandTool(
    "pinata_answer",
    "answer_decisions",
    "Answer one or more pending coordinator decision requests atomically. Use the decision IDs from pinata_wait or retained messages. Retry the same requestId and answers after an uncertain reply.",
  ),
  commandTool(
    "pinata_cancel",
    "cancel",
    "Cancel an assignment, worker or run. Partial output is retained; confirmed cleanup is reported separately.",
  ),
  commandTool(
    "pinata_integrate",
    "apply",
    "Apply the current files of a retained worktree to its frozen destination, using the worker's latest stopped assignment ref. Arrange a handoff first: keep the source and affected destination files still. Checks conflicts and serializes application operations, but does not block other writers. This does not certify correctness. Inspect the application outcome using its operation ID.",
  ),
  commandTool(
    "pinata_rollback",
    "rollback",
    "Roll back one journaled application if the destination still matches. Later edits are preserved or reported as conflicts.",
  ),
  {
    name: "pinata_wait",
    description:
      "Wait for assignments or the next completion. Blocking questions interrupt the wait by default. Answer with pinata_answer, then wait again. Set includeDecisions to true for all questions or false for results only. Optional timeoutMs releases the wait with status aborted and available progress. Workers keep running.",
    schema: waitRequestSchema.safeExtend({ timeoutMs: waitTimeoutSchema }),
    request: (value) => ({ method: "wait", input: { includeDecisions: "blocking", ...value } }),
  },
  {
    name: "pinata_status",
    description:
      "Inspect state, worker messages, exact results, immutable conversation pages, schema discovery, receipts or an application outcome. Use kind: messages with optional since and worker to read retained messages. Tool input schemas are already supplied: no schema query is needed before launching. For discovery use name: pinata.command.v1, or a tool name such as pinata_run; avoid fetching the entire registry. Results are execution observations, not acceptance decisions.",
    schema: z.strictObject({ query: runtimeQuerySchema.default({ kind: "status" }) }),
    request: ({ query }) => ({ method: "query", input: query }),
  },
  queryTool(
    "pinata_agents",
    "definitions",
    "Discover compact agent descriptions, defaults and effective launch grants. Full instructions remain available through pinata_status query kind definitions.",
  ),
  {
    name: "pinata_recover",
    description:
      "Explicitly reattach original owned attempts or reconcile stopped work from retained evidence. Set resumeQueued:true without targets to release all held work.",
    schema: recoveryRequestSchema,
    request: (value) => ({ method: "recover", input: value }),
  },
];
