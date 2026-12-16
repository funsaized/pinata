import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import type { ArtifactPort } from "../contracts/backend.ts";
import { DomainError } from "../contracts/common.ts";
import type { RepositoryObservation, WorkspaceEntry } from "../contracts/workspace.ts";
import { fileVerifier } from "../storage/artifact-reader.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import { digestBytes, digestFileBytes, publishImmutable } from "../storage/io.ts";
import { GitCommands } from "./git.ts";
import { blobImportArguments, type BlobInput } from "./git-protocol.ts";

type CapturedFile = Exclude<WorkspaceEntry, { mode: "160000" }>;

// Git already owns most blobs in a typical checkout. Ask which ones need
// staging. This never substitutes for reading and verifying the artifact.
async function missingBlobs(
  root: string,
  files: CapturedFile[],
  git: GitCommands,
  signal?: AbortSignal,
): Promise<Map<string, CapturedFile>> {
  const missing = new Map<string, CapturedFile>();
  for (const entry of files) {
    if (!entry.objectId)
      throw new DomainError("conflict", `Git blob does not match its manifest: ${entry.path}`);
    if (!missing.has(entry.objectId)) missing.set(entry.objectId, entry);
  }
  // Starting another Git command costs more than staging a few small files.
  if (missing.size < 32) return missing;
  for (const batch of fileBatches(missing, { maxFiles: 2048 })) {
    const input = batch.map(([id]) => id + "\n").join("");
    const { stdout } = await git.run(root, ["cat-file", "--batch-check", "--buffer"], {
      input,
      signal,
    });
    const lines = stdout.toString("utf8").split("\n");
    if (lines.length !== batch.length + 1 || lines.at(-1) !== "")
      throw new DomainError("conflict", "Incomplete Git object inventory");
    for (const [index, [id, entry]] of batch.entries()) {
      if (lines[index] === `${id} missing`) continue;
      if (lines[index] !== `${id} blob ${entry.blob.size}`)
        throw new DomainError("conflict", `Unexpected Git object inventory: ${id}`);
      missing.delete(id);
    }
  }
  return missing;
}

const smallBlobBytes = 16 * 1024;
const minimumImport = 256;

async function supportsImport(
  root: string,
  git: GitCommands,
  missing: Map<string, CapturedFile>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (git.run !== GitCommands.prototype.run || missing.size < minimumImport) return false;
  let small = 0;
  for (const entry of missing.values()) {
    if (entry.blob.size <= smallBlobBytes) small++;
    if (small === minimumImport) break;
  }
  if (small < minimumImport) return false;
  // Some Git installations omit fast-import. Decide before writing any
  // object. A failure during a real import must always reach the caller.
  const help = await git.run(root, ["fast-import", "-h"], { allowFailure: true, signal });
  return (
    (help.code === 0 || help.code === 129) &&
    (help.stdout.includes("--done") || help.stderr.includes("--done"))
  );
}

type PendingBlob = { id: string; bytes: Buffer };
type BlobGroup = { input: BlobInput; ids: string[] };

// Build the stream ourselves. Neither paths nor file data are directives.
// Only the immutable size and digest travel in the retained Git request.
async function stageGroup(
  directory: string,
  stage: string,
  blobs: PendingBlob[],
): Promise<BlobGroup> {
  const parts: Buffer[] = [];
  let mark = 0;
  let until = performance.now() + 1;
  for (const { bytes } of blobs) {
    mark++;
    if (mark % 256 === 0 && performance.now() >= until) {
      await setImmediate();
      until = performance.now() + 1;
    }
    parts.push(
      Buffer.from(`blob\nmark :${mark}\ndata ${bytes.length}\n`),
      bytes,
      Buffer.from(`\nget-mark :${mark}\n`),
    );
  }
  parts.push(Buffer.from("done\n"));
  const bytes = Buffer.concat(parts);
  const digest = digestBytes(bytes);
  await publishImmutable(join(directory, `blobs-${digest}`), bytes, "tree-blob");
  return { input: { stage, digest, size: bytes.length }, ids: blobs.map((blob) => blob.id) };
}

function checkIdentities(stdout: Buffer, expected: string[]): void {
  const ids = stdout.toString("utf8").trimEnd().split("\n");
  if (ids.length !== expected.length || ids.some((id, index) => id !== expected[index]))
    throw new DomainError("conflict", "Git wrote unexpected immutable blob identities");
}

export async function writeTreeBlobs(options: {
  root: string;
  stage: string;
  files: CapturedFile[];
  objectFormat: RepositoryObservation["objectFormat"];
  git: GitCommands;
  artifacts: ArtifactPort;
  signal?: AbortSignal;
}): Promise<void> {
  const { root, stage, files, objectFormat, git, artifacts, signal } = options;
  const directory = join(git.directory, `tree-${stage}`);
  const missing = await missingBlobs(root, files, git, signal);
  const canImport = await supportsImport(root, git, missing, signal);
  const groups: BlobGroup[] = [];
  const pending: PendingBlob[] = [];
  let size = 0;
  for (const batch of fileBatches(files, { maxFiles: 32, sizeOf: (entry) => entry.blob.size })) {
    const blobs = await mapFileBatch(batch, async (entry) => {
      signal?.throwIfAborted();
      const read = artifacts.read;
      const source = await read.call(artifacts, { ...entry.blob });
      const selected = entry.objectId && missing.get(entry.objectId) === entry;
      // Borrowed bytes must be checked synchronously. Take a private
      // copy only when staging will keep them beyond this turn.
      const privateRead = fileVerifier(read);
      const bytes = selected && !privateRead ? Buffer.copyBytesFrom(source) : source;
      const hash = createHash(objectFormat).update(`blob ${bytes.length}\0`);
      const objectId =
        selected || privateRead
          ? await digestFileBytes(bytes, hash)
          : hash.update(bytes).digest("hex");
      if (entry.objectId !== objectId || bytes.length !== entry.blob.size)
        throw new DomainError("conflict", `Git blob does not match its manifest: ${entry.path}`);
      if (!selected) return;
      if (canImport && bytes.byteLength <= smallBlobBytes && Buffer.isBuffer(bytes))
        return { id: objectId, bytes };
      await publishImmutable(join(directory, entry.blob.digest), bytes, "tree-blob");
    });
    for (const blob of blobs) {
      if (!blob) continue;
      pending.push(blob);
      size += blob.bytes.length;
      missing.delete(blob.id);
    }
    // Check after each 32-file batch. Even with framing and a full
    // final batch, the stream fits the helper's 8 MiB input bound.
    if (size >= 4 * 1024 * 1024 || pending.length >= 8192) {
      groups.push(await stageGroup(directory, stage, pending));
      pending.length = 0;
      size = 0;
    }
  }
  if (pending.length) groups.push(await stageGroup(directory, stage, pending));

  // Finish verifying all manifest entries before handing any bytes to Git.
  for (const group of groups) {
    const reply = await git.run(root, blobImportArguments, { blobs: group.input, signal });
    checkIdentities(reply.stdout, group.ids);
  }
  if (missing.size) {
    const written = await git.run(root, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
      input:
        [...missing.values()]
          .map((entry) => JSON.stringify(join(directory, entry.blob.digest)))
          .join("\n") + "\n",
      signal,
    });
    checkIdentities(written.stdout, [...missing.keys()]);
  }
}
