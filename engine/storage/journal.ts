import { createHash, type Hash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactPort } from "../contracts/backend.ts";
import { digestValue } from "../contracts/digest.ts";
import {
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
type JournalRead = { hash: Hash; references: Reference[] };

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
const fileReaders = new WeakMap<ArtifactPort["read"], string>();

export function artifactReader(directory: string): ArtifactPort["read"] {
  const read = (ref: ArtifactRef) => verifyArtifactBytes(directory, ref);
  fileReaders.set(read, directory);
  return read;
}

export async function readForVerification(
  port: ArtifactPort,
  ref: ArtifactRef,
): Promise<{ bytes: Uint8Array; fromFile: boolean }> {
  const read = port.read;
  const directory = fileReaders.get(read);
  if (directory === undefined) return { bytes: await read.call(port, ref), fromFile: false };
  return { bytes: await readBytes(directory, ref), fromFile: true };
}

async function readBytes(directory: string, artifact: ArtifactRef): Promise<Buffer> {
  try {
    return await readFile(join(directory, "artifacts", artifact.digest));
  } catch (cause) {
    throw new StorageError("conflict", `Referenced artifact is unavailable: ${artifact.digest}`, {
      cause,
    });
  }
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
  options?: { reuseBlock: boolean },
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
    const scratch = options?.reuseBlock ? Buffer.allocUnsafe(blockSize) : undefined;
    while (position < size) {
      const length = Math.min(size - position, blockSize);
      const block = scratch ?? Buffer.allocUnsafe(length);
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

async function scanJournal(
  directory: string,
  capture?: JournalRead,
): Promise<{ frames: JournalFrame[]; tail: Buffer }> {
  const pieces: Buffer[] = [];
  const frames: JournalFrame[] = [];
  let start = 0;
  let previousDigest = "";
  const requests = new Set<string>();
  const verified = new Set<string>();
  const referenced = new Set<string>();
  const pending: Reference[] = [];
  for await (const bytes of journalBlocks(join(directory, "journal.jsonl"))) {
    capture?.hash.update(bytes);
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
        frame = journalFrameSchema.parse(JSON.parse(line.toString("utf8")));
        if (
          frame.digest !== digestValue(frame.record) ||
          frame.record.previousDigest !== previousDigest ||
          frame.record.revision !== frames.length + 1 ||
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
      requests.add(frame.record.requestId);
      previousDigest = frame.digest;
      start += line.length + 1;
      offset = newline + 1;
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

async function inspect(directory: string, capture?: JournalRead): Promise<StoreInspection> {
  const manifest = await readManifest(directory);
  const journal = await scanJournal(directory, capture);
  const owner = await readOwner(directory);
  return { manifest, ...journal, ...(owner ? { owner } : {}) };
}

export type SavedCheck = {
  directory: string;
  manifest: Manifest;
  digest: string;
  references: Reference[];
};

// Capture the exact blocks parsed during inspection. Only a successful
// semantic replay in this process can associate the check with a saved view.
export async function inspectSavedStore(
  directory: string,
): Promise<StoreInspection & { check: SavedCheck }> {
  const capture: JournalRead = { hash: createHash("sha256"), references: [] };
  const inspection = await inspect(directory, capture);
  return {
    ...inspection,
    check: {
      directory,
      manifest: inspection.manifest,
      digest: capture.hash.digest("hex"),
      references: capture.references,
    },
  };
}

export async function recheckSavedStore(
  check: SavedCheck,
): Promise<{ owner?: OwnerClaim } | undefined> {
  const { directory } = check;
  const manifest = await readManifest(directory);
  if (digestValue(manifest) !== digestValue(check.manifest)) return undefined;
  const hash = createHash("sha256");
  for await (const block of journalBlocks(join(directory, "journal.jsonl"), { reuseBlock: true }))
    hash.update(block);
  if (hash.digest("hex") !== check.digest) return undefined;
  // Artifacts and ownership can change independently of the journal.
  await verifyReferences(directory, check.references, new Set());
  return { owner: await readOwner(directory) };
}
