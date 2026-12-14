import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactPort } from "../contracts/backend.ts";
import { digestSchema, type ArtifactRef } from "../contracts/common.ts";
import { digestBytes, StorageError } from "./io.ts";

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
