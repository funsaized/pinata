import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { digestLargeFrame } from "../storage/large-record.ts";
import { mapFileBatch } from "../storage/file-batches.ts";
import {
  backendIdentitySchema,
  backendLaunchWireSchema,
  backendObservationSchema,
  backendOutcomeSchema,
  artifactRefSchema,
  dependencyPreviewSchema,
  assignmentRefSchema,
  canonicalJson,
  digestSchema,
  digestValue,
  cleanupReceiptSchema,
  identitySchema,
  inboxMessageSchema,
  revisionSchema,
  resultSchema,
  sessionCheckpointSchema,
  textSchema,
  transportReceiptSchema,
  type ArtifactPort,
} from "../contracts/index.ts";
import { digestBytes, isMissing, publishImmutable, syncDirectory } from "../storage/io.ts";
import { artifactReader } from "../storage/artifact-reader.ts";
import { supervisorIdentitySchema } from "./supervision/contracts.ts";

export const processOptionsSchema = z.strictObject({
  agentDir: textSchema,
  memoryProject: textSchema.optional(),
  codemode: z.boolean().optional(),
  extensions: z.array(textSchema).optional(),
  bootstrapModule: textSchema.optional(),
  nodeCommand: textSchema.optional(),
});
export type WorkerProcessOptions = z.infer<typeof processOptionsSchema>;
export const processManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  identity: backendIdentitySchema,
  launch: backendLaunchWireSchema,
  options: processOptionsSchema,
  messaging: z.boolean().optional(),
});
export type ProcessManifest = z.infer<typeof processManifestSchema>;
export const processBriefSchema = z.strictObject({
  task: z.string(),
  context: z.array(z.string()),
  dependencies: z.array(
    z.union([
      dependencyPreviewSchema,
      // Workers can resume launches written with full dependency results.
      z.strictObject({
        ref: assignmentRefSchema,
        result: resultSchema,
        artifact: artifactRefSchema,
      }),
    ]),
  ),
});
export const processOutcomeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  throughOrdinal: revisionSchema.positive(),
  outcome: backendOutcomeSchema,
});
export const processEnrollmentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  identity: backendIdentitySchema,
  supervisor: supervisorIdentitySchema,
});
export const processObservationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sourceId: identitySchema,
  ordinal: revisionSchema.positive(),
  observation: backendObservationSchema,
});
export const processActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("input"), message: inboxMessageSchema }),
  z.strictObject({ action: z.literal("checkpoint") }),
  z.strictObject({ action: z.literal("stop"), reason: textSchema }),
  z.strictObject({ action: z.literal("attach"), runtimeOwnerEpoch: identitySchema }),
]);
export type ProcessAction = z.infer<typeof processActionSchema>;
export const processCommandSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: identitySchema,
  ordinal: revisionSchema.positive(),
  runtimeOwnerEpoch: identitySchema,
  command: processActionSchema,
});
export type ProcessCommand = z.infer<typeof processCommandSchema>;
export const processStopSchema = z.strictObject({
  cleanup: cleanupReceiptSchema,
  outcome: backendOutcomeSchema.optional(),
  checkpoint: sessionCheckpointSchema.optional(),
});
export const processResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    id: identitySchema,
    ordinal: revisionSchema.positive(),
    receipt: transportReceiptSchema.optional(),
    checkpoint: sessionCheckpointSchema.optional(),
    stopped: processStopSchema.optional(),
    runtimeOwnerEpoch: identitySchema.optional(),
  }),
  z.strictObject({
    status: z.literal("error"),
    id: identitySchema,
    ordinal: revisionSchema.positive(),
    error: textSchema,
  }),
]);
export type ProcessResponse = z.infer<typeof processResponseSchema>;
export const processReadySchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready") }),
  z.strictObject({
    status: z.literal("failed"),
    error: textSchema,
    cleanup: cleanupReceiptSchema.optional(),
  }),
]);

export function numberedPath(directory: string, stream: string, ordinal: number): string {
  return join(directory, stream, `${String(ordinal).padStart(16, "0")}.json`);
}
const transportFrameSchema = z.strictObject({
  schemaVersion: z.literal(1),
  digest: digestSchema,
  payload: z.unknown(),
});
async function publishFrame(path: string, value: unknown): Promise<string> {
  const payload = canonicalJson(value);
  const digest = digestBytes(Buffer.from(payload));
  await publishImmutable(
    path,
    Buffer.from(`{"digest":"${digest}","payload":${payload},"schemaVersion":1}`),
    "process-transport",
  );
  return digest;
}

export async function writeRecord(path: string, value: unknown): Promise<void> {
  await publishFrame(path, value);
}

async function readFrame<T>(
  path: string,
  schema: z.ZodType<T>,
): Promise<{ value: T; digest: string; length: number } | undefined> {
  try {
    const bytes = await readFile(path);
    // Decoding a large command can consume the first slice on its own.
    const until = performance.now() + 2;
    const content = bytes.toString("utf8");
    const frame = transportFrameSchema.parse(JSON.parse(content));
    const digest =
      content.length >= 256 * 1024
        ? await digestLargeFrame(frame.payload, until)
        : digestValue(frame.payload);
    if (digest !== frame.digest)
      throw new Error("Worker transport payload digest does not match its retained frame");
    return { value: schema.parse(frame.payload), digest: frame.digest, length: content.length };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
export async function readRecord<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  return (await readFrame(path, schema))?.value;
}

export class ControlReader {
  private synced?: { path: string; digest: string };

  async read<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
    const previous = this.synced;
    this.synced = undefined;
    const frame = await readFrame(path, schema);
    if (!frame) return;
    // A file event can arrive before the publisher's directory sync.
    // Only an exact retry of the last verified record has already crossed
    // this barrier. Retain no command or response content.
    if (previous?.path !== path || previous.digest !== frame.digest)
      await syncDirectory(dirname(path));
    this.synced = { path, digest: frame.digest };
    return frame.value;
  }
}

// A lone replay can overlap small reads. Additional readers already
// keep the file pool busy, so keep their original serial access pattern.
let activeReplays = 0;

async function visitCommands(
  directory: string,
  visit: (record: ProcessCommand, digest: string) => void,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(join(directory, "commands"));
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const files = entries.filter((entry) => /^\d{16}\.json$/.test(entry)).sort();
  const read = async (name: string, index: number) => {
    const frame = await readFrame(join(directory, "commands", name), processCommandSchema);
    if (!frame || frame.value.ordinal !== index + 1)
      throw new Error("Worker command stream has a missing or mismatched ordinal");
    return frame;
  };
  // Start with a single command. Verifying several long messages in
  // the same turn can delay input even when the files are already warm.
  let batch = false;
  activeReplays++;
  try {
    for (let i = 0; i < files.length;) {
      const width: number = batch && activeReplays === 1 && i + 1 < files.length ? 4 : 1;
      const frames =
        width === 1
          ? [await read(files[i], i)]
          : await mapFileBatch(files.slice(i, i + width), (name, j) => read(name, i + j));
      for (const { value, digest } of frames) visit(value, digest);
      batch = frames.every((frame) => frame.length < 16 * 1024);
      i += frames.length;
    }
  } finally {
    activeReplays--;
  }
}

export async function readCommands(directory: string): Promise<ProcessCommand[]> {
  const commands: ProcessCommand[] = [];
  await visitCommands(directory, (record) => commands.push(record));
  return commands;
}

// Keep command payloads in the immutable stream. A retry must match
// both the original frame (including its owner epoch) and the input.
export type CommandProof = { ordinal: number; frameDigest: string };

export async function writeCommand(
  directory: string,
  record: ProcessCommand,
): Promise<CommandProof> {
  const { ordinal } = record;
  const frameDigest = await publishFrame(numberedPath(directory, "commands", ordinal), record);
  return { ordinal, frameDigest };
}

// Compare the message string directly. Only the other fields need
// sorting. Capture both parts before waiting for the retained frame.
function retryKey(command: ProcessAction) {
  if (command.action === "input" && typeof command.message.text === "string") {
    const { text, ...fields } = command.message;
    return { text, rest: canonicalJson({ ...command, message: fields }) };
  }
  return { text: undefined, rest: canonicalJson(command) };
}

export async function verifyCommandRetry(
  directory: string,
  proof: CommandProof,
  id: string,
  command: ProcessAction,
): Promise<void> {
  const input = retryKey(command);
  const frame = await readFrame(
    numberedPath(directory, "commands", proof.ordinal),
    processCommandSchema,
  );
  if (
    !frame ||
    frame.digest !== proof.frameDigest ||
    frame.value.id !== id ||
    frame.value.ordinal !== proof.ordinal
  )
    throw new Error("Worker command no longer matches its retained frame");
  const saved = retryKey(frame.value.command);
  if (saved.text !== input.text || saved.rest !== input.rest)
    throw new Error("Worker command identity was reused with different input");
}

export async function readCommandIndex(directory: string): Promise<Map<string, CommandProof>> {
  const index = new Map<string, CommandProof>();
  let total = 0;
  await visitCommands(directory, ({ id, ordinal }, frameDigest) => {
    index.set(id, { ordinal, frameDigest });
    total++;
  });
  if (index.size !== total) throw new Error("Worker command stream reuses a command identity");
  return index;
}

export async function readStopCommand(directory: string): Promise<ProcessCommand | undefined> {
  let stop: ProcessCommand | undefined;
  // Finding a stop does not end verification of the stream.
  await visitCommands(directory, (record) => {
    if (record.id === "stop" && record.command.action === "stop") stop ??= record;
  });
  return stop;
}

// Workers publish immutable content and their own transport outbox. Only the
// owning Runtime may append lifecycle transitions to the run journal.
export function processArtifacts(storeDirectory: string): ArtifactPort {
  return {
    async put(bytes) {
      const reference = { digest: digestBytes(bytes), size: bytes.byteLength };
      await publishImmutable(
        join(storeDirectory, "artifacts", reference.digest),
        bytes,
        "process-artifact",
      );
      return reference;
    },
    read: artifactReader(storeDirectory),
  };
}
