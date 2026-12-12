import { createHash } from "node:crypto";
import {
  digestValue,
  DomainError,
  type ArtifactPort,
  type RepositoryObservation,
  type WorkspaceEntry,
  type WorkspaceManifest,
} from "../contracts/index.ts";
import { validateManifest } from "./capture.ts";
import { GitCommands, nulPaths } from "./git.ts";
import { repository } from "./location.ts";

type BlobRequest = {
  objectId: string;
  size: number;
  files: Array<{ path: string; mode: "100644" | "100755" | "120000" }>;
};

function parseTree(listing: Buffer, format: RepositoryObservation["objectFormat"]) {
  const entries: WorkspaceEntry[] = [];
  const blobs = new Map<string, BlobRequest>();
  for (const record of nulPaths(listing)) {
    const match = /^(\d+) (blob|commit) ([0-9a-f]+) +(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match)
      throw new DomainError("unsupported", "Git tree contains an unsupported object or mode");
    const [, mode, type, objectId, length, path] = match;
    if (objectId.length !== (format === "sha1" ? 40 : 64))
      throw new DomainError("conflict", "Git tree has an invalid object identity");
    if (mode === "160000" && type === "commit" && length === "-") {
      entries.push({ path, mode, objectId });
      continue;
    }
    if (type !== "blob" || (mode !== "100644" && mode !== "100755" && mode !== "120000"))
      throw new DomainError("conflict", "Git tree object type and mode disagree");
    const size = Number(length);
    const blob: BlobRequest = blobs.get(objectId) ?? { objectId, size, files: [] };
    if (!Number.isSafeInteger(size) || size !== blob.size)
      throw new DomainError("conflict", `Invalid Git blob size: ${objectId}`);
    blob.files.push({ mode, path });
    blobs.set(objectId, blob);
  }
  return { entries, blobs };
}

// Bound both the request and its binary reply. An oversized object travels
// alone, as it did with individual cat-file commands.
function* batches(blobs: Iterable<BlobRequest>): Generator<BlobRequest[]> {
  let batch: BlobRequest[] = [];
  let size = 0;
  for (const blob of blobs) {
    if (batch.length && (batch.length >= 2048 || size + blob.size > 8 * 1024 * 1024)) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(blob);
    size += blob.size;
  }
  if (batch.length) yield batch;
}

function verifyBatch(
  output: Buffer,
  batch: BlobRequest[],
  format: RepositoryObservation["objectFormat"],
): Buffer[] {
  let offset = 0;
  const contents: Buffer[] = [];
  for (const { objectId, size } of batch) {
    const header = Buffer.from(`${objectId} blob ${size}\n`);
    const start = offset + header.length;
    const end = start + size;
    if (!output.subarray(offset, start).equals(header) || output[end] !== 10)
      throw new DomainError("conflict", `Unexpected Git batch record: ${objectId}`);
    const bytes = output.subarray(start, end);
    if (createHash(format).update(`blob ${size}\0`).update(bytes).digest("hex") !== objectId)
      throw new DomainError("conflict", `Git object content changed: ${objectId}`);
    contents.push(bytes);
    offset = end + 1;
  }
  if (offset !== output.length)
    throw new DomainError("conflict", "Unexpected trailing Git batch output");
  return contents;
}

export async function manifestAtTree(
  root: string,
  tree: string | null,
  git: GitCommands,
  artifacts: ArtifactPort,
  signal?: AbortSignal,
): Promise<WorkspaceManifest> {
  const startedAt = new Date().toISOString();
  const before = await repository(root, git, signal);
  if (!before) throw new DomainError("invalid_input", "A Git tree requires a repository");
  const listing = tree
    ? (await git.run(root, ["ls-tree", "-r", "-z", "-l", tree], { signal })).stdout
    : Buffer.alloc(0);
  const { entries, blobs } = parseTree(listing, before.objectFormat);
  for (const batch of batches(blobs.values())) {
    const input = batch.map((blob) => blob.objectId + "\n").join("");
    const reply = await git.run(root, ["cat-file", "--batch", "--buffer"], { signal, input });
    const contents = verifyBatch(reply.stdout, batch, before.objectFormat);
    for (let start = 0; start < batch.length; start += 32) {
      const results = await Promise.allSettled(
        contents.slice(start, start + 32).map(async (bytes) => {
          signal?.throwIfAborted();
          return artifacts.put(bytes);
        }),
      );
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason;
        const { objectId, files } = batch[start + index];
        for (const file of files) entries.push({ ...file, objectId, blob: result.value });
      }
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const after = await repository(root, git, signal);
  if (!after) throw new DomainError("conflict", "Repository disappeared during tree capture");
  return validateManifest({
    schemaVersion: 1,
    entries,
    repository: after,
    observation: {
      startedAt,
      endedAt: new Date().toISOString(),
      fingerprint: digestValue({ entries, repository: after }),
      status: digestValue(before) === digestValue(after) ? "stable" : "unstable",
      scope: [`Git tree ${tree ?? "empty"}`],
    },
  });
}
