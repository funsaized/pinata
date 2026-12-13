import { z } from "zod";
import {
  artifactRefSchema,
  digestSchema,
  identitySchema,
  revisionSchema,
  textSchema,
} from "./common.ts";
import { coreStateSchema, transitionArtifacts, transitionSchema } from "./lifecycle.ts";

export const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  run: identitySchema,
  workspace: textSchema,
  store: textSchema,
  createdAt: z.iso.datetime({ offset: true }),
});
export type Manifest = z.infer<typeof manifestSchema>;
export const journalRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    revision: revisionSchema.positive(),
    requestId: identitySchema,
    payloadDigest: digestSchema,
    previousDigest: z.union([z.literal(""), digestSchema]),
    transition: transitionSchema,
    artifacts: z.array(artifactRefSchema).default([]),
  })
  .superRefine((record, context) => {
    const transition = record.transition;
    if (
      (transition.kind === "accepted" ||
        transition.kind === "control_accepted" ||
        transition.kind === "schedule_changed" ||
        transition.kind === "schedule_occurrence" ||
        transition.kind === "application_accepted") &&
      (transition.requestId !== record.requestId ||
        transition.receipt.requestId !== record.requestId ||
        transition.payloadDigest !== record.payloadDigest ||
        transition.receipt.revision !== record.revision)
    )
      context.addIssue({
        code: "custom",
        message: "Acceptance receipt and journal identity disagree",
        path: ["transition"],
      });
    const required = transitionArtifacts(transition);
    if (required.length) {
      const present = new Set(record.artifacts.map((entry) => `${entry.digest}/${entry.size}`));
      for (const artifact of required)
        if (!present.has(`${artifact.digest}/${artifact.size}`))
          context.addIssue({
            code: "custom",
            message: `Missing referenced artifact ${artifact.digest}`,
            path: ["artifacts"],
          });
    }
    if (record.artifacts.length < 2) return;
    const sizes = new Map<string, number>();
    for (const artifact of record.artifacts) {
      const previous = sizes.get(artifact.digest);
      if (previous !== undefined && previous !== artifact.size)
        context.addIssue({
          code: "custom",
          message: `Conflicting sizes for artifact ${artifact.digest}`,
          path: ["artifacts"],
        });
      sizes.set(artifact.digest, artifact.size);
    }
  });
export type JournalRecord = z.infer<typeof journalRecordSchema>;
export const journalFrameSchema = z.strictObject({
  record: journalRecordSchema,
  digest: digestSchema,
  commit: z.literal("pinata.commit.v1"),
});
export type JournalFrame = z.infer<typeof journalFrameSchema>;
export { ownerSchema, type Owner } from "./owner.ts";
export const checkpointSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: revisionSchema,
  digest: z.union([z.literal(""), digestSchema]),
  state: artifactRefSchema.optional(),
  projection: z.literal("core").optional(),
  snapshot: coreStateSchema.optional(),
});
export type Checkpoint = z.infer<typeof checkpointSchema>;
