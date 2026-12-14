import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdtemp,
  open,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { types } from "node:util";
import { DomainError, type ArtifactPort, type ArtifactRef } from "../contracts/index.ts";
import { digestFileBytes, StorageError } from "../storage/io.ts";
import { artifactFile, fileVerifier } from "../storage/artifact-reader.ts";
import { sameFileState } from "./paths.ts";

function unsupported(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    [
      "EACCES",
      "ELOOP",
      "ENOENT",
      "ENOSYS",
      "ENOTSUP",
      "EOPNOTSUPP",
      "EPERM",
      "EXDEV",
      "EINVAL",
      "ENAMETOOLONG",
    ].includes(String(error.code))
  );
}

function unavailable(error: unknown): undefined {
  if (unsupported(error)) return undefined;
  throw error;
}

async function copyDescriptors(
  source: string,
  target: FileHandle,
  blob: ArtifactRef,
): Promise<boolean> {
  // Linux lets the kernel copy between two pinned inodes. Opening the
  // target ourselves preserves exclusive creation, umask and inherited ACLs.
  const input = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(unavailable);
  if (!input) return false;
  try {
    const state = await input.stat();
    if (!state.isFile() || state.size !== blob.size)
      throw new StorageError("conflict", `Referenced artifact is corrupt: ${blob.digest}`);
    const permissions = (await target.stat()).mode & 0o777;
    try {
      await copyFile(
        `/proc/self/fd/${input.fd}`,
        `/proc/self/fd/${target.fd}`,
        constants.COPYFILE_FICLONE,
      );
    } catch (error) {
      if (unsupported(error)) return false;
      throw error;
    }
    await target.chmod(permissions);
    return true;
  } finally {
    await input.close();
  }
}

async function verifyCopy(file: FileHandle, blob: ArtifactRef, signal: AbortSignal): Promise<void> {
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(512 * 1024);
  let size = 0;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(block, 0, block.length, null);
    if (!bytesRead) break;
    hash.update(block.subarray(0, bytesRead));
    size += bytesRead;
    if (size > blob.size) break;
  }
  if (size !== blob.size || hash.digest("hex") !== blob.digest)
    throw new StorageError("conflict", `Referenced artifact is corrupt: ${blob.digest}`);
}

// One materialization owns this buffer. Reserve disjoint slices before
// any await. The next batch may reuse them only after all writes drain.
export class CheckoutBuffer {
  private storage?: Uint8Array;
  private capacity = 0;
  private used = 0;
  private fresh = false;

  beginBatch(size: number): void {
    this.capacity = size;
    this.used = 0;
    const length = this.storage?.length ?? 0;
    if (length < size || length > Math.max(8 * 1024 * 1024, 2 * size)) this.storage = undefined;
    this.fresh = !this.storage;
  }

  async snapshot(options: {
    artifacts: ArtifactPort;
    blob: ArtifactRef;
    path: string;
    signal: AbortSignal;
  }): Promise<Uint8Array> {
    const { artifacts, blob, path, signal } = options;
    const read = artifacts.read;
    if (fileVerifier(read)) return read({ ...blob });

    let target: Uint8Array | undefined;
    if (this.capacity <= 64 * 1024 * 1024 && blob.size <= this.capacity - this.used) {
      this.storage ??= new Uint8Array(this.capacity);
      target = this.storage.subarray(this.used, this.used + blob.size);
      this.used += blob.size;
      // Touch large destinations in slices before asking for borrowed
      // bytes. The snapshot itself must complete without yielding.
      if (this.fresh && target.length >= 2 * 1024 * 1024) {
        const step = 1024 * 1024;
        for (let offset = 0; offset < target.length; offset += step) {
          target.fill(0, offset, offset + step);
          await setImmediate();
          signal.throwIfAborted();
        }
      }
    }

    const input = await read.call(artifacts, { ...blob });
    const mismatch = () => new DomainError("conflict", `Captured file bytes do not match ${path}`);
    // Read the intrinsic view length. A reader can shadow byteLength and
    // a short copy could then leave a suffix from the previous file.
    if (
      !types.isUint8Array(input) ||
      Reflect.get(Uint8Array.prototype, "byteLength", input) !== blob.size
    )
      throw mismatch();
    if (target) target.set(input);
    const bytes = target ?? Buffer.copyBytesFrom(input);
    if (bytes.length !== blob.size || (await digestFileBytes(bytes)) !== blob.digest)
      throw mismatch();
    return bytes;
  }
}

// Only the verified private copy can enter the checkout. A failed link
// must never replace a file created by a user during preparation.
export async function copyLargeFile(options: {
  read: ArtifactPort["read"];
  blob: ArtifactRef;
  path: string;
  mode: number;
  signal: AbortSignal;
  beforeWrite(): Promise<void>;
}): Promise<boolean> {
  const { read, blob, path, mode, signal, beforeWrite } = options;
  if (process.platform !== "linux") return false;
  const source = artifactFile(read, blob.digest);
  if (!source) return false;
  signal.throwIfAborted();
  const directory = await mkdtemp(join(dirname(path), ".pinata-copy-")).catch(unavailable);
  if (!directory) return false;
  const staged = join(directory, "file");
  let keepDirectory = false;
  try {
    const file = await open(staged, "wx+", mode);
    let copied: BigIntStats | undefined;
    let linked = false;
    try {
      if (!(await copyDescriptors(source, file, blob))) return false;
      copied = await file.stat({ bigint: true });
      await verifyCopy(file, blob, signal);
      signal.throwIfAborted();
      await file.sync();
      await beforeWrite();
      if (!sameFileState(copied, await lstat(staged, { bigint: true })))
        throw new StorageError("conflict", "Staged workspace copy changed before publication");
      signal.throwIfAborted();
      try {
        await link(staged, path);
        linked = true;
        return true;
      } catch (error) {
        if (unsupported(error)) return false;
        throw error;
      }
    } finally {
      try {
        // Preserve edits and replacements, even if the hook itself failed.
        // A successful link changes ctime but leaves the file in the checkout.
        const current = await file.stat({ bigint: true });
        keepDirectory =
          (!linked && copied !== undefined && !sameFileState(copied, current)) ||
          !sameFileState(current, await lstat(staged, { bigint: true }));
        if (!keepDirectory) await unlink(staged);
      } finally {
        await file.close();
      }
    }
  } finally {
    if (!keepDirectory) await rmdir(directory);
  }
}
