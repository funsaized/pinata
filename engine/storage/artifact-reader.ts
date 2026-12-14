import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactPort } from "../contracts/backend.ts";
import { digestSchema, type ArtifactRef } from "../contracts/common.ts";
import { digestBytes, StorageError } from "./io.ts";

// Only a reader created here can hand raw file bytes directly to a verifier.
// Custom ports, including wrappers, must still perform their own read.
export type ByteWindow = { start: number; end: number };
export type FileVerifier = {
  read(ref: ArtifactRef, previous?: FileComparison): Promise<Buffer>;
  verifiedWindow(ref: ArtifactRef, window?: ByteWindow): Promise<Buffer>;
};
const fileReaders = new WeakMap<
  ArtifactPort["read"],
  { directory: string; verify: FileVerifier }
>();

export function artifactReader(directory: string): ArtifactPort["read"] {
  const read = (ref: ArtifactRef) => verifyArtifactBytes(directory, ref);
  fileReaders.set(read, {
    directory,
    verify: {
      read: (ref, previous) => readBytes(directory, ref, previous),
      verifiedWindow: (ref, window) => readWindow(directory, ref, window),
    },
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

// A file larger than the page cache still needs a fresh hash through EOF.
// Keep only the requested bytes. Read into the other block while hashing
// this one so a large continuation doesn't block input for a whole digest.
async function readWindow(
  directory: string,
  { digest, size }: ArtifactRef,
  { start, end }: ByteWindow = { start: 0, end: size },
): Promise<Buffer> {
  const corrupt = () => new StorageError("conflict", `Referenced artifact is corrupt: ${digest}`);
  try {
    const file = await open(join(directory, "artifacts", digest), "r");
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.size !== size ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > size
      )
        throw corrupt();
      const bytes = Buffer.allocUnsafe(end - start);
      const hash = createHash("sha256");
      const blockSize = FileComparison.blockSize;
      const blocks = [Buffer.allocUnsafe(blockSize), Buffer.allocUnsafe(blockSize)];
      let offset = 0;
      let index = 0;
      let pending = file.read(blocks[index], 0, blockSize, null);
      for (;;) {
        const { bytesRead } = await pending;
        if (!bytesRead) break;
        const next = offset + bytesRead;
        if (next > size) throw corrupt();
        const block = blocks[index].subarray(0, bytesRead);
        index = 1 - index;
        pending = file.read(blocks[index], 0, blockSize, null);
        hash.update(block);
        const from = Math.max(offset, start);
        const to = Math.min(next, end);
        if (from < to) block.copy(bytes, from - start, from - offset, to - offset);
        offset = next;
      }
      if (offset !== size || hash.digest("hex") !== digest) throw corrupt();
      return bytes;
    } finally {
      await file.close();
    }
  } catch (cause) {
    if (cause instanceof StorageError) throw cause;
    throw new StorageError("conflict", `Referenced artifact is unavailable: ${digest}`, { cause });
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
  // Also use the pipelined verifier when a caller needs the whole
  // large file. Retain the final reference check across the read.
  if (artifact.size >= 2 * 1024 * 1024) {
    const { digest, size } = artifact;
    const bytes = await readWindow(directory, { digest, size });
    if (artifact.digest !== digest || artifact.size !== size)
      throw new StorageError("conflict", `Referenced artifact is corrupt: ${artifact.digest}`);
    return bytes;
  }
  const bytes = await readBytes(directory, artifact);
  if (bytes.length !== artifact.size || digestBytes(bytes) !== artifact.digest) {
    throw new StorageError("conflict", `Referenced artifact is corrupt: ${artifact.digest}`);
  }
  return bytes;
}
