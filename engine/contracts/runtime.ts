import { z } from "zod";
import { grantsSchema, modelSchema } from "./common.ts";
import { backendCapabilitiesSchema, progressObservationSchema } from "./backend.ts";
import { applicationStateSchema } from "./application.ts";
import { workspaceEntrySchema } from "./workspace.ts";
import {
  artifactRefSchema,
  assignmentRefSchema,
  identitySchema,
  revisionSchema,
  textSchema,
} from "./common.ts";
import {
  commandReceiptSchema,
  coreStateSchema,
  resultSchema,
  transitionSchema,
} from "./lifecycle.ts";
import { idSchema } from "./common.ts";
import { definitionSummarySchema } from "./definition.ts";
import { configSchema } from "./config.ts";
import { storedWorkerMessageSchema } from "./messages.ts";

export const assignmentProgressSchema = progressObservationSchema.extend({
  ref: assignmentRefSchema,
});
export type AssignmentProgress = z.infer<typeof assignmentProgressSchema>;
export const waitTimeoutSchema = revisionSchema.positive().max(2_147_483_647).optional();
export const waitRequestSchema = z
  .strictObject({
    workers: z.array(idSchema).optional(),
    targets: z.array(assignmentRefSchema).optional(),
    next: z.boolean().default(false),
    includeDecisions: z.union([z.boolean(), z.literal("blocking")]).optional(),
  })
  .refine(
    (request) => !(request.workers && request.targets),
    "Choose workers or exact targets, not both",
  );
export type WaitRequest = z.infer<typeof waitRequestSchema>;
export const waitResultSchema = z.strictObject({
  status: z.enum(["settled", "nothing_pending", "aborted", "decision_requested"]),
  targets: z.array(assignmentRefSchema),
  results: z.array(resultSchema),
  progress: z.array(assignmentProgressSchema).optional(),
  decisions: z
    .array(
      z.strictObject({
        decisionId: identitySchema,
        decision: storedWorkerMessageSchema.shape.decision,
        from: assignmentRefSchema,
        question: textSchema,
      }),
    )
    .optional(),
  cursor: revisionSchema,
});
export type WaitResult = z.infer<typeof waitResultSchema>;

export const recoveryRequestSchema = z.strictObject({
  resumeQueued: z.boolean().optional(),
  targets: z.array(assignmentRefSchema).optional(),
});
export type RecoveryRequest = z.infer<typeof recoveryRequestSchema>;
export const recoveryReceiptSchema = z.strictObject({
  ref: assignmentRefSchema,
  attemptId: identitySchema.optional(),
  status: z.enum(["reattached", "finalizing", "active", "unavailable", "uncertain"]),
  detail: textSchema.optional(),
});
export type RecoveryReceipt = z.infer<typeof recoveryReceiptSchema>;

export const runtimeQuerySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("wait"), wait: waitRequestSchema }),
  z.strictObject({ kind: z.literal("status") }),
  z.strictObject({
    kind: z.literal("messages"),
    since: revisionSchema.default(0),
    worker: idSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("config") }),
  z.strictObject({ kind: z.literal("receipt"), requestId: identitySchema }),
  z.strictObject({ kind: z.literal("result"), ref: assignmentRefSchema }),
  z.strictObject({ kind: z.literal("events"), since: revisionSchema.default(0) }),
  z.strictObject({ kind: z.literal("schemas"), name: textSchema.optional() }),
  z.strictObject({ kind: z.literal("definitions") }),
  z.strictObject({
    kind: z.literal("conversation"),
    ref: assignmentRefSchema,
    cursor: textSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("conversation_preview"), ref: assignmentRefSchema }),
  z.strictObject({ kind: z.literal("changes"), ref: assignmentRefSchema }),
  z.strictObject({ kind: z.literal("application"), operationId: identitySchema }),
]);
export type RuntimeQuery = z.infer<typeof runtimeQuerySchema>;
export const subscriptionSchema = z.strictObject({ since: revisionSchema.optional() });
export type Subscription = z.infer<typeof subscriptionSchema>;
export const runtimeEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("committed"),
    id: identitySchema,
    revision: revisionSchema.positive(),
    ownerEpoch: identitySchema,
    transition: transitionSchema,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("snapshot"),
    id: identitySchema,
    revision: revisionSchema,
    ownerEpoch: identitySchema,
    snapshot: coreStateSchema,
    progress: z.array(assignmentProgressSchema).optional(),
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("activity"),
    source: identitySchema,
    ordinal: revisionSchema,
    ownerEpoch: identitySchema,
    revision: revisionSchema,
    ref: assignmentRefSchema,
    text: z.string(),
    snapshot: z.literal(true).optional(),
  }),
  assignmentProgressSchema.extend({
    schemaVersion: z.literal(1),
    ownerEpoch: identitySchema,
    revision: revisionSchema,
  }),
]);
export type RuntimeEvent = z.infer<typeof runtimeEventSchema>;
export type LeavePlan = {
  ownerEpoch: string;
  keep: import("./common.ts").AssignmentRef[];
  stop: import("./common.ts").AssignmentRef[];
  queued: number;
};
export const shutdownRequestSchema = z.strictObject({ reason: textSchema });
export type ShutdownRequest = z.infer<typeof shutdownRequestSchema>;
export const shutdownReceiptSchema = z.strictObject({
  status: z.enum(["closed", "owner_unconfirmed"]),
  revision: revisionSchema,
  reason: z.string().optional(),
});
export type ShutdownReceipt = z.infer<typeof shutdownReceiptSchema>;
export const receiptQueryResultSchema = z.strictObject({
  kind: z.literal("receipt"),
  receipt: commandReceiptSchema.nullable(),
});
export const assignmentQueryResultSchema = z.strictObject({
  kind: z.literal("result"),
  result: resultSchema.nullable(),
  artifact: artifactRefSchema.optional(),
});
export const conversationQueryResultSchema = z.strictObject({
  kind: z.literal("conversation"),
  ref: assignmentRefSchema,
  source: z.enum(["assignment", "checkpoint", "unavailable"]),
  partial: z.literal(true).optional(),
  entries: z.array(z.json()),
  artifact: artifactRefSchema.optional(),
  cursor: textSchema.optional(),
  complete: z.boolean(),
});
export type ConversationQueryResult = z.infer<typeof conversationQueryResultSchema>;
export const conversationPreviewSchema = z.strictObject({
  kind: z.literal("conversation_preview"),
  ref: assignmentRefSchema,
  source: z.enum(["assignment", "checkpoint", "unavailable"]),
  partial: z.literal(true).optional(),
  artifact: artifactRefSchema.optional(),
  message: z.strictObject({ text: z.string(), truncated: z.boolean() }).optional(),
  complete: z.boolean(),
});
export type ConversationPreview = z.infer<typeof conversationPreviewSchema>;
export const changesQueryResultSchema = z.strictObject({
  kind: z.literal("changes"),
  ref: assignmentRefSchema,
  source: z.enum(["snapshot", "unavailable"]),
  snapshot: artifactRefSchema.optional(),
  mode: z.enum(["shared", "worktree"]).optional(),
  changes: z.array(
    z.strictObject({
      path: textSchema,
      before: workspaceEntrySchema.nullable(),
      after: workspaceEntrySchema.nullable(),
    }),
  ),
});
export type ChangesQueryResult = z.infer<typeof changesQueryResultSchema>;
export const launchInfoSchema = z.strictObject({
  parentContextAvailable: z.boolean(),
  grants: grantsSchema,
  backend: z.string(),
  workspace: z.string(),
  parentModel: modelSchema.optional(),
  models: z.record(z.string(), modelSchema),
  backends: z.record(z.string(), backendCapabilitiesSchema),
});
export type LaunchInfo = z.infer<typeof launchInfoSchema>;
export const queryResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("config"), config: configSchema.nullable() }),
  changesQueryResultSchema,
  z.strictObject({ kind: z.literal("application"), operation: applicationStateSchema.nullable() }),
  z.strictObject({ kind: z.literal("wait"), wait: waitResultSchema }),
  z.strictObject({
    kind: z.literal("status"),
    state: coreStateSchema,
    recovery: z.array(recoveryReceiptSchema).optional(),
    dispatchHeld: z.boolean().optional(),
    inspection: z
      .strictObject({
        code: textSchema.optional(),
        reason: textSchema,
        detail: textSchema.optional(),
        actions: z.array(textSchema),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("messages"),
    messages: z.array(storedWorkerMessageSchema),
    cursor: revisionSchema,
  }),
  receiptQueryResultSchema,
  assignmentQueryResultSchema,
  conversationQueryResultSchema,
  conversationPreviewSchema,
  z.strictObject({
    kind: z.literal("definitions"),
    definitions: z.array(definitionSummarySchema),
    launch: launchInfoSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("events"),
    events: z.array(runtimeEventSchema),
    cursor: revisionSchema,
  }),
  z.strictObject({ kind: z.literal("schemas"), schemas: z.record(z.string(), z.json()) }),
]);
export type QueryResult = z.infer<typeof queryResultSchema>;
