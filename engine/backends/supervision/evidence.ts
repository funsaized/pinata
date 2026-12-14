import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { artifactRefSchema, type ArtifactRef } from "../../contracts/common.ts";
import {
  digestBytes,
  publishImmutable,
  replaceProjection,
  syncDirectory,
} from "../../storage/io.ts";

export async function retainEvidence(directory: string, value: unknown): Promise<ArtifactRef> {
  const bytes = Buffer.from(JSON.stringify(value));
  const reference = { digest: digestBytes(bytes), size: bytes.length };
  await publishImmutable(
    join(directory, "evidence", reference.digest),
    bytes,
    "supervisor-evidence",
  );
  return reference;
}

export async function readEvidence(directory: string, input: ArtifactRef): Promise<Buffer> {
  const reference = artifactRefSchema.parse(input);
  const bytes = await readFile(join(directory, "evidence", reference.digest));
  if (bytes.length !== reference.size || digestBytes(bytes) !== reference.digest)
    throw new Error("Supervisor evidence failed its digest check");
  return bytes;
}

export async function writeProjection(
  directory: string,
  name: string,
  value: unknown,
): Promise<void> {
  await replaceProjection(
    join(directory, name),
    Buffer.from(JSON.stringify(value)),
    "supervisor-projection",
  );
}

// Idle inspections still observe the whole scope. On Linux we can flush
// an exact private copy without rewriting it or updating its access time.
async function syncMatchingEnrollment(directory: string, path: string, bytes: Buffer) {
  const before = await lstat(path, { bigint: true }).catch(() => undefined);
  if (
    !before?.isFile() ||
    before.nlink !== 1n ||
    (before.mode & 0o7777n) !== 0o600n ||
    Number(before.uid) !== process.geteuid?.() ||
    before.size !== BigInt(bytes.length)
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
    const actual = Buffer.alloc(bytes.length);
    const { bytesRead } = await file.read(actual, 0, actual.length, 0);
    if (bytesRead !== bytes.length || !actual.equals(bytes)) return false;
    await file.sync();
    await syncDirectory(directory);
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

export async function writeEnrollment(
  directory: string,
  value: unknown,
  inspection: boolean,
): Promise<void> {
  const path = join(directory, "enrollment.json");
  const bytes = Buffer.from(JSON.stringify(value));
  if (
    inspection &&
    process.platform === "linux" &&
    (await syncMatchingEnrollment(directory, path, bytes))
  )
    return;
  await replaceProjection(path, bytes, "supervisor-projection");
}
