import { createHash } from "node:crypto";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { types } from "node:util";
import type { ArtifactPort } from "../contracts/backend.ts";
import { digestSchema, type ArtifactRef } from "../contracts/common.ts";
import { digestBytes, digestFileBytes, StorageError } from "./io.ts";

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
      verifiedWindow: (ref, window) =>
        verifyArtifactBytes(directory, ref, window ?? { start: 0, end: ref.size }),
    },
  });
  return read;
}

export function fileVerifier(read: ArtifactPort["read"]): FileVerifier | undefined {
  return fileReaders.get(read)?.verify;
}

// A custom port may recycle a view or edit its argument. Verify the
// private bytes the caller will use, and give the port a separate reference.
export async function readVerifiedBytes(
  reference: ArtifactRef,
  artifacts: Pick<ArtifactPort, "read">,
  mismatch: () => Error,
  options: {
    read?: ArtifactPort["read"];
    slot?: Buffer;
    fresh?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<Buffer> {
  const { digest, size } = reference;
  const { read = artifacts.read } = options;
  const privateReader = fileVerifier(read);
  let slot = options.slot;
  if (
    !privateReader &&
    (!slot || options.fresh) &&
    size >= 2 * 1024 * 1024 &&
    size <= 64 * 1024 * 1024
  ) {
    // Touch large destinations in slices before asking for borrowed
    // bytes. The snapshot itself must complete without yielding.
    slot ??= Buffer.allocUnsafeSlow(size);
    const step = 1024 * 1024;
    for (let offset = 0; offset < size; offset += step) {
      slot.fill(0, offset, Math.min(size, offset + step));
      await setImmediate();
      options.signal?.throwIfAborted();
    }
  }
  const input = await Reflect.apply(read, artifacts, [{ digest, size }]);
  let bytes: Buffer;
  if (privateReader && Buffer.isBuffer(input)) {
    bytes = input;
  } else {
    // A short view can shadow its length and leave a previous file's
    // suffix in a reused slot. Check the intrinsic length before copying.
    if (
      !types.isUint8Array(input) ||
      Reflect.get(Uint8Array.prototype, "byteLength", input) !== size
    )
      throw mismatch();
    if (slot) slot.set(input);
    bytes = slot ?? Buffer.copyBytesFrom(input);
    if (bytes.length !== size || (await digestFileBytes(bytes)) !== digest) throw mismatch();
  }
  if (reference.digest !== digest || reference.size !== size) throw mismatch();
  return bytes;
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
    const file = await open(path, "r");
    try {
      return await this.matchesOpenFile(file);
    } finally {
      await file.close();
    }
  }

  async matchesOpenFile(file: FileHandle, signal?: AbortSignal): Promise<boolean> {
    const { bytes } = this;
    const block =
      this.block ?? Buffer.allocUnsafe(Math.min(FileComparison.blockSize, bytes.length + 1));
    // Concurrent cursors need separate storage until each read has drained.
    this.block = undefined;
    try {
      let offset = 0;
      for (;;) {
        signal?.throwIfAborted();
        // A staging writer can leave the descriptor positioned at EOF.
        const { bytesRead } = await file.read(block, 0, block.length, offset);
        if (!bytesRead) return offset === bytes.length;
        const end = offset + bytesRead;
        if (end > bytes.length || block.compare(bytes, offset, end, 0, bytesRead) !== 0)
          return false;
        offset = end;
      }
    } finally {
      this.block = block;
    }
  }
}

// Hash through EOF. Start the next read before hashing this block.
// The destination is optional. Conflict checks only need the digest.
export async function digestOpenFile(
  file: FileHandle,
  size: number,
  changed: () => Error,
  keep?: { start: number; bytes: Buffer },
): Promise<string> {
  if (!keep && size < 2 * 1024 * 1024) {
    const bytes = await file.readFile();
    if (bytes.length !== size) throw changed();
    return digestBytes(bytes);
  }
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
    if (next > size) throw changed();
    const block = blocks[index].subarray(0, bytesRead);
    index = 1 - index;
    pending = file.read(blocks[index], 0, blockSize, null);
    hash.update(block);
    if (keep) {
      const from = Math.max(offset, keep.start);
      const to = Math.min(next, keep.start + keep.bytes.length);
      if (from < to) block.copy(keep.bytes, from - keep.start, from - offset, to - offset);
    }
    offset = next;
  }
  if (offset !== size) throw changed();
  return hash.digest("hex");
}

// Keep only the requested bytes even though every read must check
// the whole file. Let callers distinguish absence from corruption.
export async function readVerifiedFile(
  path: string,
  { digest, size }: ArtifactRef,
  corrupt: () => Error,
  window?: ByteWindow,
): Promise<Buffer> {
  if (!window && size < 2 * 1024 * 1024) {
    const bytes = await readFile(path);
    if (bytes.length !== size || digestBytes(bytes) !== digest) throw corrupt();
    return bytes;
  }
  const { start, end } = window ?? { start: 0, end: size };
  const file = await open(path, "r");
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
    if ((await digestOpenFile(file, size, corrupt, { start, bytes })) !== digest) throw corrupt();
    return bytes;
  } finally {
    await file.close();
  }
}

export async function verifyArtifactBytes(
  directory: string,
  artifact: ArtifactRef,
  window?: ByteWindow,
): Promise<Buffer> {
  const { digest, size } = artifact;
  const corrupt = () => new StorageError("conflict", `Referenced artifact is corrupt: ${digest}`);
  try {
    const bytes = await readVerifiedFile(
      join(directory, "artifacts", digest),
      { digest, size },
      corrupt,
      window,
    );
    if (artifact.digest !== digest || artifact.size !== size) throw corrupt();
    return bytes;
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
