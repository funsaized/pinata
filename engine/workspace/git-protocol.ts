import { z } from "zod";
import { configSchema } from "../contracts/config.ts";
import { digestSchema } from "../contracts/common.ts";

export const blobImportArguments = [
  "-c",
  "core.fsync=all",
  "-c",
  "core.fsyncMethod=fsync",
  "fast-import",
  "--quiet",
  "--done",
] as const;

const blobInputSchema = z.strictObject({
  stage: z.uuid(),
  digest: digestSchema,
  size: z
    .number()
    .int()
    .positive()
    .max(8 * 1024 * 1024),
});
export type BlobInput = z.infer<typeof blobInputSchema>;

export const gitNoticeSchema = z.union([
  z.uuid(),
  z.strictObject({ id: z.uuid(), requestDigest: digestSchema }),
]);

export const gitRequestSchema = z.strictObject({
  id: z.uuid(),
  cwd: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  input: z.string().optional(),
  blobs: blobInputSchema.optional(),
  program: z
    .strictObject({
      executable: z.string().min(1),
      passEnv: configSchema.shape.passEnv
        .removeDefault()
        .refine(
          (names) => names.every((name) => !name.startsWith("GIT_")),
          "Setup cannot inherit Git control variables",
        ),
      sourceRoot: z.string().min(1),
    })
    .optional(),
});
export const gitCommandResultSchema = z.strictObject({
  id: z.uuid(),
  requestDigest: digestSchema,
  code: z.number().int().nullable(),
  signal: z.string().nullable().optional(),
  error: z.string().optional(),
  stdout: digestSchema,
  stderr: digestSchema,
});
