import { createHash, randomUUID } from "node:crypto";
import { constants, stat, type Stats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileBatches } from "./file-batches.ts";

export type FaultHook = (point: string) => void | Promise<void>;

export class StorageError extends Error {
  readonly code: "conflict" | "owner_unconfirmed" | "commit_unknown";

  constructor(code: StorageError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

export function digestBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// The caller must own these bytes for the entire digest. Incremental
// updates let other work run during a large file or Git blob hash.
export async function digestFileBytes(
  bytes: Uint8Array,
  hash = createHash("sha256"),
): Promise<string> {
  const step = 1024 * 1024;
  if (bytes.length < 2 * step) return hash.update(bytes).digest("hex");
  for (let offset = 0; offset < bytes.length; offset += step) {
    if (offset) await setImmediate();
    hash.update(bytes.subarray(offset, offset + step));
  }
  return hash.digest("hex");
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function isExisting(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

// Most probes miss. Resolve ENOENT without throwing through a promise for
// each one. Missing and invalid parents must still be distinguishable.
export function statOptional(path: string): Promise<Stats | undefined> {
  return new Promise((resolve, reject) => {
    stat(path, (error, file) => {
      if (!error) resolve(file);
      else if (isMissing(error)) resolve(undefined);
      else reject(error);
    });
  });
}

export async function readOptional(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function syncDirectory(path: string): Promise<void> {
  // Windows does not expose directory fsync through Node. File FlushFileBuffers still
  // applies; power-loss durability of directory entries is not asserted there.
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

// Avoid copying a long journal or checkpoint into one contiguous buffer.
// A short vector write can stop inside a block. Resume at the file's current
// position and let writeFile finish the suffix, even on zero progress.
async function writeBlocks(file: FileHandle, blocks: Buffer[]): Promise<void> {
  for (const batch of fileBatches(blocks, { maxFiles: 64, sizeOf: (block) => block.length })) {
    if (batch.length === 1) {
      await file.writeFile(batch[0]);
      continue;
    }
    const { bytesWritten } = await file.writev(batch);
    let skip = bytesWritten;
    for (const block of batch) {
      if (skip >= block.length) {
        skip -= block.length;
        continue;
      }
      await file.writeFile(block.subarray(skip));
      skip = 0;
    }
  }
}

export async function writeSynced(
  path: string,
  bytes: Uint8Array | Buffer[],
  phase: string,
  fault?: FaultHook,
): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await fault?.(`${phase}.write.before`);
    if (Array.isArray(bytes)) await writeBlocks(file, bytes);
    else await file.writeFile(bytes);
    await fault?.(`${phase}.write.after`);
    await fault?.(`${phase}.sync.before`);
    await file.sync();
    await fault?.(`${phase}.sync.after`);
  } finally {
    await file.close();
  }
}

export async function publishImmutable(
  path: string,
  bytes: Uint8Array,
  phase: string,
  fault?: FaultHook,
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const existing = await readOptional(path);
  if (existing) {
    if (!existing.equals(bytes))
      throw new StorageError("conflict", `Immutable bytes differ: ${path}`);
    // FlushFileBuffers requires write access on Windows, even for unchanged bytes.
    const file = await open(path, process.platform === "win32" ? "r+" : "r");
    try {
      await fault?.(`${phase}.sync.before`);
      await file.sync();
      await fault?.(`${phase}.sync.after`);
    } finally {
      await file.close();
    }
    await fault?.(`${phase}.directory-sync.before`);
    await syncDirectory(directory);
    await fault?.(`${phase}.directory-sync.after`);
    return;
  }
  const staged = join(directory, `.unaccepted-${randomUUID()}`);
  await writeSynced(staged, bytes, phase, fault);
  await fault?.(`${phase}.publish.before`);
  // A hard link publishes atomically without replacing an existing artifact. Failed
  // staging remains inspectable; an orphan never authorizes execution.
  try {
    await link(staged, path);
  } catch (error) {
    if (!isExisting(error)) throw error;
    if (!(await readFile(path)).equals(bytes))
      throw new StorageError("conflict", `Immutable bytes differ: ${path}`);
  }
  await fault?.(`${phase}.publish.after`);
  await fault?.(`${phase}.directory-sync.before`);
  await syncDirectory(directory);
  await fault?.(`${phase}.directory-sync.after`);
  await unlink(staged);
}

type ProjectionContent = Buffer | { size: number; digest: string };

async function matchesFile(file: FileHandle, expected: ProjectionContent): Promise<boolean> {
  if (Buffer.isBuffer(expected)) {
    const actual = Buffer.alloc(expected.length);
    const { bytesRead } = await file.read(actual, 0, actual.length, 0);
    return bytesRead === expected.length && actual.equals(expected);
  }

  const block = Buffer.allocUnsafe(Math.min(1024 * 1024, expected.size));
  const hash = createHash("sha256");
  let offset = 0;
  for (;;) {
    const { bytesRead } = await file.read(block, 0, block.length, offset);
    if (!bytesRead) return offset === expected.size && hash.digest("hex") === expected.digest;
    if (offset + bytesRead > expected.size) return false;
    hash.update(block.subarray(0, bytesRead));
    offset += bytesRead;
  }
}

// An exact private file still needs both flushes. On Linux we can check
// the whole file without following links or updating its access time.
// A different name binding or any change during the flush needs replacement.
export async function syncExistingProjection(
  path: string,
  expected: ProjectionContent,
  phase: string,
  fault?: FaultHook,
): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const before = await lstat(path, { bigint: true }).catch(() => undefined);
  if (
    !before?.isFile() ||
    before.nlink !== 1n ||
    (before.mode & 0o7777n) !== 0o600n ||
    Number(before.uid) !== process.geteuid?.() ||
    before.size !== BigInt(Buffer.isBuffer(expected) ? expected.length : expected.size)
  )
    return false;

  const flags =
    constants.O_RDONLY |
    constants.O_NOATIME |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK |
    constants.O_NOCTTY;
  const file = await open(path, flags).catch(() => undefined);
  if (!file) return false;
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile()) return false;
    if (!(await matchesFile(file, expected))) return false;
    await fault?.(`${phase}.sync.before`);
    await file.sync();
    await fault?.(`${phase}.sync.after`);
    await fault?.(`${phase}.directory-sync.before`);
    await syncDirectory(dirname(path));
    await fault?.(`${phase}.directory-sync.after`);
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    return (
      after?.dev === before.dev &&
      after.ino === before.ino &&
      after.mode === before.mode &&
      after.uid === before.uid &&
      after.nlink === before.nlink &&
      after.size === before.size &&
      after.ctimeNs === before.ctimeNs &&
      after.mtimeNs === before.mtimeNs
    );
  } finally {
    await file.close();
  }
}

export async function replaceProjection(
  path: string,
  bytes: Uint8Array | Buffer[],
  phase: string,
  fault?: FaultHook,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staged = join(dirname(path), `.projection-${randomUUID()}`);
  await writeSynced(staged, bytes, phase, fault);
  await fault?.(`${phase}.publish.before`);
  // Windows can reject replacement while another handle or rename is closing.
  // Retry the same atomic operation, retaining the staged file if it still fails.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(staged, path);
      break;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        attempt === 5 ||
        !(error instanceof Error && "code" in error) ||
        !["EPERM", "EACCES", "EBUSY"].includes(String(error.code))
      )
        throw error;
      await delay(10 * 2 ** attempt);
    }
  }
  await fault?.(`${phase}.publish.after`);
  await fault?.(`${phase}.directory-sync.before`);
  await syncDirectory(dirname(path));
  await fault?.(`${phase}.directory-sync.after`);
}

// Copy only fully encoded private blocks, leaving a turn between large slices.
export function* joinBlocks(parts: Buffer[]): Generator<void, Buffer> {
  if (parts.length === 1) return parts[0];
  const joined = Buffer.alloc(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
    yield;
  }
  return joined;
}
