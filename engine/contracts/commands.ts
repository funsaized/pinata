import { z } from "zod";
import { agentColorSchema } from "./definition.ts";
import {
  accessSchema,
  artifactRefSchema,
  assignmentRefSchema,
  backendSchema,
  grantsSchema,
  idSchema,
  identitySchema,
  lifetimeSchema,
  memorySchema,
  modelSchema,
  revisionSchema,
  textSchema,
  workspaceSchema,
} from "./common.ts";
import { configLayerSchema, modelLayerSchema } from "./config.ts";
import { decisionAnswersSchema } from "./messages.ts";
import { applicationCommandSchema } from "./application.ts";

export const workerRequestInputSchema = z.strictObject({
  id: idSchema
    .optional()
    .describe("Defaults to the agent name. Set a unique ID for another instance."),
  agent: idSchema,
  task: textSchema,
  origin: assignmentRefSchema.optional(),
  messageId: identitySchema.optional(),
  after: z.array(z.union([idSchema, assignmentRefSchema])).default([]),
  workspace: workspaceSchema.optional(),
  model: modelSchema.optional(),
  backend: backendSchema.optional(),
  lifetime: lifetimeSchema.optional(),
  context: z
    .array(z.string())
    .default([])
    .describe(
      "Quoted context text, such as upstream report contents. Use after for ordering and query result/conversation to read predecessor reports.",
    ),
  inheritContext: z.enum(["none", "parent"]).optional(),
  memory: memorySchema.optional(),
  delegation: z.strictObject({ maxDepth: revisionSchema }).optional(),
});
export function withWorkerId<T extends { agent: string; id?: string }>(
  worker: T,
): T & { id: string } {
  return { ...worker, id: worker.id ?? worker.agent };
}
export const workerRequestSchema = workerRequestInputSchema.transform(withWorkerId);
export type WorkerRequest = z.infer<typeof workerRequestSchema>;
export const modelSourceSchema = z.strictObject({
  kind: z.enum(["task", "agent-config", "definition", "default-config", "parent", "fallback"]),
  layer: modelLayerSchema.optional(),
  index: revisionSchema.positive().optional(),
});
export type ModelSource = z.infer<typeof modelSourceSchema>;
export const frozenWorkerSchema = z.strictObject({
  id: idSchema,
  agent: idSchema,
  definition: artifactRefSchema,
  color: agentColorSchema.optional(),
  loadout: artifactRefSchema.optional(),
  model: modelSchema.optional(),
  modelSource: modelSourceSchema.optional(),
  fallbacks: z.array(modelSchema),
  tools: z.array(textSchema),
  access: accessSchema,
  workspace: workspaceSchema,
  observeWorkspace: z.boolean().optional(),
  backend: backendSchema,
  lifetime: lifetimeSchema,
  grants: grantsSchema,
  origin: assignmentRefSchema.optional(),
  parentAssignment: assignmentRefSchema.optional(),
  depth: revisionSchema.default(0),
  config: artifactRefSchema.optional(),
  context: artifactRefSchema.optional(),
  workspacePlan: artifactRefSchema.optional(),
});
export type FrozenWorker = z.infer<typeof frozenWorkerSchema>;
const launchFields = {
  workers: z.array(workerRequestSchema).min(1),
  config: configLayerSchema.optional(),
};
export const runtimeCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("launch"), ...launchFields }),
  z.strictObject({ kind: z.literal("create"), ...launchFields }),
  z.strictObject({ kind: z.literal("add"), workers: z.array(workerRequestSchema).min(1) }),
  z.strictObject({
    kind: z.literal("follow_up"),
    worker: idSchema,
    messageId: identitySchema,
    text: textSchema,
    after: z.array(z.union([idSchema, assignmentRefSchema])).default([]),
  }),
  z.strictObject({
    kind: z.literal("send"),
    worker: idSchema,
    text: textSchema,
    messageId: identitySchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("steer"),
    worker: idSchema,
    messageId: identitySchema,
    text: textSchema,
  }),
  z.strictObject({
    kind: z.literal("cancel"),
    scope: z.enum(["assignment", "worker", "run"]),
    worker: idSchema.optional(),
    assignment: revisionSchema.positive().optional(),
    descendants: z.boolean().default(true),
  }),
  z.strictObject({ kind: z.literal("background") }),
  z.strictObject({
    kind: z.literal("continue"),
    worker: idSchema,
    messageId: identitySchema,
    text: textSchema,
  }),
  z.strictObject({
    kind: z.literal("capacity"),
    maxConcurrent: revisionSchema.positive().nullable(),
  }),
  z.strictObject({ kind: z.literal("answer_decisions"), answers: decisionAnswersSchema }),
  ...applicationCommandSchema.options,
]);
export type RuntimeCommand = z.infer<typeof runtimeCommandSchema>;
export const commandEnvelopeSchema = z.strictObject({
  requestId: identitySchema,
  expectedRevision: revisionSchema.optional(),
  command: runtimeCommandSchema,
});
export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>;
