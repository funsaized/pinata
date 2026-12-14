import { createHash, hash, type Hash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import type { ArtifactPort } from "../contracts/backend.ts";
import { digestValue } from "../contracts/digest.ts";
import { isLargeAcceptance } from "../core/snapshot.ts";
import { digestLargeRecord } from "./large-record.ts";
import {
  digestSchema,
  journalFrameSchema,
  manifestSchema,
  type ArtifactRef,
  type JournalFrame,
  type Manifest,
} from "../contracts/index.ts";
import { digestBytes, isMissing, StorageError } from "./io.ts";
import { fileBatches, mapFileBatch } from "./file-batches.ts";
import { parseConversationManifest, type ConversationManifest } from "./conversation.ts";
import { readOwner, type OwnerClaim } from "./owner.ts";

export type StoreInspection = {
  manifest: Manifest;
  frames: JournalFrame[];
  tail: Buffer;
  owner?: OwnerClaim;
};

const verificationWidth = 16;

export async function verifyArtifact(
  directory: string,
  artifact: ArtifactRef,
  verified = new Set<string>(),
): Promise<Buffer> {
  const bytes = await verifyArtifactBytes(directory, artifact);
  const manifest = parseConversationManifest(bytes);
  if (manifest) await verifyChunks(directory, manifest, verified);
  verified.add(`${artifact.digest}/${artifact.size}`);
  return bytes;
}

async function verifyChunks(
  directory: string,
  manifest: ConversationManifest,
  verified: Set<string>,
): Promise<void> {
  const needed = new Map<string, ArtifactRef>();
  for (const { artifact } of manifest.chunks) {
    const key = `${artifact.digest}/${artifact.size}`;
    if (!verified.has(key)) needed.set(key, artifact);
  }
  for (const batch of fileBatches(needed.values(), {
    maxFiles: verificationWidth,
    sizeOf: (ref) => ref.size,
  })) {
    await mapFileBatch(batch, async (artifact) => {
      await verifyArtifactBytes(directory, artifact);
    });
  }
  for (const key of needed.keys()) verified.add(key);
}

function corruptFrame(start: number, cause: unknown): StorageError {
  return new StorageError(
    "conflict",
    `Corrupt committed journal frame at byte ${start}; retain and reconcile the original evidence`,
    { cause },
  );
}

type Reference = { artifact: ArtifactRef; start: number };
type JournalRead = { hash: Hash; requests: Set<string>; size: number; references: Reference[] };
type OwnerIndex = { requests: Map<string, JournalFrame> };

async function verifyReferences(
  directory: string,
  references: readonly Reference[],
  verified: Set<string>,
): Promise<void> {
  for (const batch of fileBatches(references, {
    maxFiles: verificationWidth,
    sizeOf: ({ artifact }) => artifact.size,
  })) {
    const reads = await Promise.allSettled(
      batch.map(async ({ artifact }) =>
        parseConversationManifest(await verifyArtifactBytes(directory, artifact)),
      ),
    );
    // Resolve failures in journal order, including missing chunks in an
    // earlier manifest. A raw chunk can itself be a later direct reference.
    for (const [index, read] of reads.entries()) {
      const { artifact, start } = batch[index];
      try {
        if (read.status === "rejected") throw read.reason;
        if (read.value) await verifyChunks(directory, read.value, verified);
        verified.add(`${artifact.digest}/${artifact.size}`);
      } catch (cause) {
        throw corruptFrame(start, cause);
      }
    }
  }
}

// Only a reader created here can hand raw file bytes directly to a verifier.
// Custom ports, including wrappers, must still perform their own read.
export type FileVerifier = (ref: ArtifactRef, previous?: FileComparison) => Promise<Buffer>;
const fileReaders = new WeakMap<
  ArtifactPort["read"],
  { directory: string; verify: FileVerifier }
>();

export function artifactReader(directory: string): ArtifactPort["read"] {
  const read = (ref: ArtifactRef) => verifyArtifactBytes(directory, ref);
  fileReaders.set(read, {
    directory,
    verify: (ref, previous) => readBytes(directory, ref, previous),
  });
  return read;
}

export function fileVerifier(read: ArtifactPort["read"]): FileVerifier | undefined {
  return fileReaders.get(read)?.verify;
}

// The caller must verify the bytes it copied before exposing a destination.
export function artifactFile(read: ArtifactPort["read"], digest: string): string | undefined {
  const reader = fileReaders.get(read);
  if (reader && digestSchema.safeParse(digest).success)
    return join(reader.directory, "artifacts", digest);
  return undefined;
}

// A cursor cannot pin the path or trust a timestamp. Reopen it for every
// page and compare through EOF, including short reads and appended bytes.
export class FileComparison {
  static readonly blockSize = 512 * 1024;
  readonly bytes: Buffer;
  private block?: Buffer;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }

  async matches(path: string): Promise<boolean> {
    const { bytes } = this;
    const block = this.block ?? Buffer.allocUnsafe(FileComparison.blockSize);
    // Concurrent cursors need separate storage until each read has drained.
    this.block = undefined;
    const file = await open(path, "r");
    try {
      let offset = 0;
      for (;;) {
        const { bytesRead } = await file.read(block, 0, block.length, null);
        if (!bytesRead) return offset === bytes.length;
        const end = offset + bytesRead;
        if (end > bytes.length || block.compare(bytes, offset, end, 0, bytesRead) !== 0)
          return false;
        offset = end;
      }
    } finally {
      this.block = block;
      await file.close();
    }
  }
}

async function readBytes(
  directory: string,
  artifact: ArtifactRef,
  previous?: FileComparison,
): Promise<Buffer> {
  try {
    const path = join(directory, "artifacts", artifact.digest);
    if (!previous || previous.bytes.length !== artifact.size) return await readFile(path);
    if (await previous.matches(path)) return previous.bytes;
  } catch (cause) {
    throw new StorageError("conflict", `Referenced artifact is unavailable: ${artifact.digest}`, {
      cause,
    });
  }
  throw new StorageError("conflict", `Referenced artifact is corrupt: ${artifact.digest}`);
}

export async function verifyArtifactBytes(
  directory: string,
  artifact: ArtifactRef,
): Promise<Buffer> {
  const bytes = await readBytes(directory, artifact);
  if (bytes.length !== artifact.size || digestBytes(bytes) !== artifact.digest) {
    throw new StorageError("conflict", `Referenced artifact is corrupt: ${artifact.digest}`);
  }
  return bytes;
}

// Read through the size observed on open, even while a live run appends.
// Never hold the whole journal for an empty tail, or repeatedly copy a
// large frame that spans many blocks.
async function* journalBlocks(
  path: string,
  options?: { reuseThrough: number },
): AsyncGenerator<Buffer> {
  const file = await open(path, "r").catch((error) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new StorageError("conflict", "Journal is not a file");
    const { size } = info;
    let position = 0;
    const blockSize = Math.min(size, 1024 * 1024);
    // Stop exactly at the previously verified boundary. The hash consumes
    // each prefix block immediately. A partial new line can span blocks.
    const reuseThrough = Math.min(size, options?.reuseThrough ?? 0);
    const scratch = reuseThrough ? Buffer.allocUnsafe(blockSize) : undefined;
    while (position < size) {
      const end = position < reuseThrough ? reuseThrough : size;
      const length = Math.min(end - position, blockSize);
      const block = scratch && position < reuseThrough ? scratch : Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(block, 0, length, position);
      if (!bytesRead) throw new StorageError("conflict", "Journal truncated during inspection");
      yield block.subarray(0, bytesRead);
      position += bytesRead;
    }
  } finally {
    await file.close();
  }
}

export function readJournal(directory: string): Promise<{ frames: JournalFrame[]; tail: Buffer }> {
  return scanJournal(directory);
}

// Only the scanner can use this schema. It checks the exact revision, prior
// digest and freshly computed SHA-256 below. Keep all record refinements,
// including receipt identity and the inventory of referenced artifacts.
const linkedFrame = journalFrameSchema.safeExtend({
  digest: z.string(),
  record: journalFrameSchema.shape.record.safeExtend({
    previousDigest: z.string(),
    revision: z.number(),
  }),
});

function recordDigest(record: JournalFrame["record"]): string {
  // These two flat records dominate long histories. Construct their keys in
  // canonical order so JSON.stringify can encode the whole record in one pass.
  // Fall back if a future schema introduces any additional fields.
  const { artifacts, payloadDigest, previousDigest, requestId, revision, schemaVersion } = record;
  const event = record.transition;
  if (artifacts.length || Object.keys(record).length !== 7) return digestValue(record);
  let transition;
  if (event.kind === "capacity_changed" && Object.keys(event).length === 2)
    transition = { kind: event.kind, maxConcurrent: event.maxConcurrent };
  else if (event.kind === "response_observed" && Object.keys(event).length === 4)
    transition = {
      attemptId: event.attemptId,
      kind: event.kind,
      responseId: event.responseId,
      status: event.status,
    };
  else return digestValue(record);
  return hash(
    "sha256",
    JSON.stringify({
      artifacts,
      payloadDigest,
      previousDigest,
      requestId,
      revision,
      schemaVersion,
      transition,
    } satisfies JournalFrame["record"]),
  );
}

async function scanJournal(
  directory: string,
  reader?: JournalRead | OwnerIndex,
  prefix?: { check: SavedCheck; verified: Set<string>; blocks: AsyncIterable<Buffer> },
): Promise<{ frames: JournalFrame[]; tail: Buffer }> {
  const capture = reader && "hash" in reader ? reader : undefined;
  const pieces: Buffer[] = [];
  const frames: JournalFrame[] = [];
  let start = prefix?.check.size ?? 0;
  let previousDigest = prefix?.check.previousDigest ?? "";
  const priorRevisions = prefix?.check.requests.size ?? 0;
  const requests = reader?.requests ?? new Set<string>();
  const verified = prefix?.verified ?? new Set<string>();
  const referenced = new Set<string>();
  if (prefix)
    for (const { artifact } of prefix.check.references)
      referenced.add(`${artifact.digest}/${artifact.size}`);
  const pending: Reference[] = [];
  let until = performance.now() + 2;
  for await (const bytes of prefix?.blocks ?? journalBlocks(join(directory, "journal.jsonl"))) {
    if (capture) {
      capture.hash.update(bytes);
      capture.size += bytes.length;
    }
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      if (newline < 0) {
        pieces.push(bytes.subarray(offset));
        break;
      }
      let line = bytes.subarray(offset, newline);
      if (pieces.length) {
        pieces.push(line);
        line = Buffer.concat(pieces);
        pieces.length = 0;
      }
      let frame: JournalFrame;
      try {
        frame = linkedFrame.parse(JSON.parse(line.toString("utf8")));
        const digest = isLargeAcceptance(frame.record.transition)
          ? await digestLargeRecord(frame.record)
          : recordDigest(frame.record);
        if (
          frame.digest !== digest ||
          frame.record.previousDigest !== previousDigest ||
          frame.record.revision !== priorRevisions + frames.length + 1 ||
          prefix?.check.requests.has(frame.record.requestId) ||
          requests.has(frame.record.requestId)
        ) {
          throw new Error("Broken digest, revision, or request identity chain");
        }
      } catch (cause) {
        if (pending.length) await verifyReferences(directory, pending, verified);
        throw corruptFrame(start, cause);
      }
      for (const artifact of frame.record.artifacts) {
        const key = `${artifact.digest}/${artifact.size}`;
        if (referenced.has(key)) continue;
        referenced.add(key);
        const reference = { artifact, start };
        pending.push(reference);
        capture?.references.push(reference);
        if (pending.length === verificationWidth) {
          await verifyReferences(directory, pending, verified);
          pending.length = 0;
        }
      }
      frames.push(frame);
      if (requests instanceof Map) requests.set(frame.record.requestId, frame);
      else requests.add(frame.record.requestId);
      previousDigest = frame.digest;
      start += line.length + 1;
      offset = newline + 1;
      // A single block can hold thousands of short records. Let other
      // readers and input handlers run without shrinking the IO blocks.
      if (frames.length % 128 === 0 && performance.now() >= until) {
        await setImmediate();
        until = performance.now() + 2;
      }
    }
  }
  if (pending.length) await verifyReferences(directory, pending, verified);
  const tail = Buffer.concat(pieces);
  // A complete commit marker without the final newline is still committed evidence.
  // Refuse it rather than treating it as disposable torn output.
  if (tail.includes(Buffer.from('"pinata.commit.v1"'))) {
    throw new StorageError(
      "conflict",
      "Trailing record contains a commit marker; cannot isolate it as uncommitted output",
    );
  }
  return { frames, tail };
}

async function readManifest(directory: string): Promise<Manifest> {
  try {
    return manifestSchema.parse(JSON.parse(await readFile(join(directory, "run.json"), "utf8")));
  } catch (cause) {
    throw new StorageError("conflict", "Missing, corrupt, or unsupported run manifest", { cause });
  }
}

export function inspectStore(directory: string): Promise<StoreInspection> {
  return inspect(directory);
}

// The owner needs the same uniqueness check as every reader, plus a lookup
// by request ID. Build that lookup once, private until verification succeeds.
export async function inspectForOwner(directory: string): Promise<StoreInspection & OwnerIndex> {
  const requests = new Map<string, JournalFrame>();
  const inspection = await inspect(directory, { requests });
  return { ...inspection, requests };
}

async function inspect(
  directory: string,
  reader?: JournalRead | OwnerIndex,
): Promise<StoreInspection> {
  const manifest = await readManifest(directory);
  const journal = await scanJournal(directory, reader);
  const owner = await readOwner(directory);
  return { manifest, ...journal, ...(owner ? { owner } : {}) };
}

export type SavedCheck = {
  directory: string;
  manifest: Manifest;
  digest: string;
  size: number;
  requests: ReadonlySet<string>;
  previousDigest: string;
  references: Reference[];
};

// Capture the exact blocks parsed during inspection. Only a successful
// semantic replay in this process can associate the check with a saved view.
export async function inspectSavedStore(
  directory: string,
): Promise<StoreInspection & { check: SavedCheck }> {
  const capture: JournalRead = {
    hash: createHash("sha256"),
    references: [],
    size: 0,
    requests: new Set(),
  };
  const inspection = await inspect(directory, capture);
  return {
    ...inspection,
    check: {
      directory,
      manifest: inspection.manifest,
      digest: capture.hash.digest("hex"),
      requests: capture.requests,
      size: capture.size,
      previousDigest: inspection.frames.at(-1)?.digest ?? "",
      references: capture.references,
    },
  };
}

// Recheck and read the suffix from a single open file, through the size
// observed at open. A changed or shorter prefix requires a fresh inspection.
export async function recheckSavedStore(
  check: SavedCheck,
): Promise<(StoreInspection & { check: SavedCheck }) | undefined> {
  const { directory } = check;
  if (
    check.requests.size
      ? !digestSchema.safeParse(check.previousDigest).success
      : check.previousDigest !== ""
  )
    return undefined;
  const manifest = await readManifest(directory);
  if (digestValue(manifest) !== digestValue(check.manifest)) return undefined;
  const hash = createHash("sha256");
  const blocks = journalBlocks(join(directory, "journal.jsonl"), { reuseThrough: check.size });
  try {
    let remaining = check.size;
    while (remaining > 0) {
      const block = await blocks.next();
      if (block.done) return undefined;
      hash.update(block.value);
      remaining -= block.value.length;
    }
    if (hash.copy().digest("hex") !== check.digest) return undefined;
    // Artifacts and ownership can change independently of the journal.
    const verified = new Set<string>();
    await verifyReferences(directory, check.references, verified);
    const capture: JournalRead = { hash, references: [], requests: new Set(), size: check.size };
    const journal = await scanJournal(directory, capture, { check, verified, blocks });
    const owner = await readOwner(directory);
    const frame = journal.frames.at(-1);
    if (!frame) return { manifest, owner, ...journal, check };
    const requests = new Set(check.requests);
    for (const id of capture.requests) requests.add(id);
    return {
      manifest,
      owner,
      ...journal,
      check: {
        directory,
        manifest,
        requests,
        size: capture.size,
        digest: hash.digest("hex"),
        previousDigest: frame.digest,
        references: check.references.concat(capture.references),
      },
    };
  } finally {
    await blocks.return(undefined);
  }
}
