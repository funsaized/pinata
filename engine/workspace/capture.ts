import { createHash, randomUUID } from "node:crypto";
import { close, constants, fstat, lstat, open, readFile, type BigIntStats } from "node:fs";
import { mkdir, readdir, readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import {
  artifactRefSchema,
  DomainError,
  type ArtifactPort,
  type ArtifactRef,
  type RepositoryObservation,
  type WorkspaceEntry,
  type WorkspaceManifest,
} from "../contracts/index.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import { digestFileBytes, isMissing } from "../storage/io.ts";
import { GitCommands, gitLine, nulPaths } from "./git.ts";
import { writeTreeBlobs } from "./git-blobs.ts";
import { observedManifest, treeInput } from "./manifest.ts";
import { repository } from "./location.ts";
import {
  inspectWorkspaceFiles,
  sameFileState,
  validateManifestPath,
  workspacePath,
} from "./paths.ts";

export { validateManifest, readManifest } from "./manifest.ts";

// Keep the two full observations asynchronous without allocating a
// FileHandle and its listeners for every path on both passes.
const inspectPath = promisify(lstat);
const openFile = promisify(open);
const inspectFile = promisify(fstat);
const readContents = promisify(readFile);
const closeFile = promisify(close);

async function filePaths(root: string, paths: string[], signal?: AbortSignal): Promise<string[]> {
  const selected = new Set<string>();
  const visit = async (path: string): Promise<void> => {
    signal?.throwIfAborted();
    const absolute =
      path === "." ? root : await workspacePath(root, path, { allowLeafSymlink: true });
    const info = await inspectPath(absolute);
    if (!info.isDirectory()) {
      selected.add(path);
      return;
    }
    const children = await readdir(absolute, { withFileTypes: true });
    let until = performance.now() + 1;
    for (const [index, child] of children.entries()) {
      if (index % 256 === 0 && performance.now() >= until) {
        await setImmediate();
        signal?.throwIfAborted();
        until = performance.now() + 1;
      }
      if ([".git", ".pinata", "node_modules"].includes(child.name)) continue;
      const name = path === "." ? child.name : `${path}/${child.name}`;
      // Use directory entries for discovery only. Check each directory before
      // descending and resolve ambiguous names as before. The scan checks
      // every selected leaf and its ancestors again before opening the file.
      if (child.isDirectory() || child.name.includes("\uFFFD")) await visit(name);
      else {
        const problem = validateManifestPath(name);
        if (problem) throw new DomainError("invalid_input", `${problem}: ${name}`);
        selected.add(name);
      }
    }
  };
  for (const path of paths) await visit(path);
  return [...selected].sort();
}

async function readEntry(
  path: string,
  before: BigIntStats,
): Promise<{ bytes: Buffer; changed: boolean }> {
  if (before.isSymbolicLink()) {
    const bytes = Buffer.from(await readlink(path));
    return { bytes, changed: !sameFileState(before, await inspectPath(path, { bigint: true })) };
  }
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = await openFile(path, flags);
  try {
    const opened = await inspectFile(fd, { bigint: true });
    // Inspect the opened object before reading any bytes. A pathname can change
    // into a symlink after lstat; outside content must never enter the artifact store.
    if (!opened.isFile() || !sameFileState(before, opened))
      return { bytes: Buffer.alloc(0), changed: true };
    const bytes = await readContents(fd);
    const after = await inspectFile(fd, { bigint: true });
    const current = await inspectPath(path, { bigint: true });
    const changed =
      BigInt(bytes.length) !== opened.size ||
      !sameFileState(before, after) ||
      !sameFileState(before, current);
    return { bytes, changed };
  } finally {
    await closeFile(fd);
  }
}

type PublishBlob = (bytes: Buffer, key: string) => Promise<ArtifactRef>;

// Only the published bytes are shared. Paths and modes stay independent,
// and the next batch or capture always consults its own artifact port.
function batchPublisher(artifacts: ArtifactPort, signal?: AbortSignal): PublishBlob {
  const pending = new Map<string, { bytes: Buffer; write: Promise<ArtifactRef> }>();
  return (bytes, key) => {
    const prior = pending.get(key);
    if (prior?.bytes.equals(bytes)) return prior.write;
    // Compare the whole batch before a custom port can touch its buffers.
    const write = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return artifacts.put(bytes);
    });
    pending.set(key, { bytes, write });
    return write;
  };
}

async function scan(
  root: string,
  git: GitCommands,
  artifacts: ArtifactPort | undefined,
  options: {
    paths?: string[];
    excludePaths?: string[];
    signal?: AbortSignal;
    beforeRead?: (path: string) => Promise<void>;
  },
): Promise<{ entries: WorkspaceEntry[]; repository?: RepositoryObservation; changed: boolean }> {
  options.signal?.throwIfAborted();
  const repo = await repository(root, git, options.signal);
  const tracked = new Map<string, { mode: string; objectId: string }>();
  let paths: string[];
  if (repo) {
    const index = await git.run(
      root,
      ["ls-files", "--stage", "-z", "--", ...(options.paths ?? ["."])],
      { signal: options.signal },
    );
    for (const line of nulPaths(index.stdout)) {
      const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(line);
      if (!match || match[3] !== "0")
        throw new DomainError(
          "conflict",
          "The Git index contains an unresolved or malformed entry",
        );
      tracked.set(match[4], { mode: match[1], objectId: match[2] });
    }
    const others = await git.run(
      root,
      ["ls-files", "--others", "--exclude-standard", "-z", "--", ...(options.paths ?? ["."])],
      { signal: options.signal },
    );
    paths = [...new Set([...tracked.keys(), ...nulPaths(others.stdout)])].sort();
  } else paths = await filePaths(root, options.paths ?? ["."], options.signal);
  type Observation = { entry: WorkspaceEntry } | { changed: boolean };
  type PendingFile = { path: string; absolute: string; before: BigIntStats };
  const prepare = async (path: string, absolute: string): Promise<Observation | PendingFile> => {
    options.signal?.throwIfAborted();
    const indexEntry = tracked.get(path);
    if (indexEntry?.mode === "160000") {
      let objectId = indexEntry.objectId;
      try {
        const directory = await inspectPath(absolute);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw new DomainError(
            "capability_denied",
            `Submodule root is not a real directory: ${path}`,
          );
        const metadata = await inspectPath(join(absolute, ".git"));
        if (metadata.isSymbolicLink())
          throw new DomainError("capability_denied", `Submodule metadata is a link: ${path}`);
        if (metadata.isFile() || metadata.isDirectory()) {
          const observed = await git.run(absolute, ["rev-parse", "--verify", "HEAD"], {
            signal: options.signal,
          });
          objectId = gitLine(observed.stdout);
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      return { entry: { path, mode: "160000", objectId } };
    }
    let before: BigIntStats;
    try {
      before = await inspectPath(absolute, { bigint: true });
    } catch (error) {
      if (!isMissing(error)) throw error;
      // Tracked deletions are ordinary checkout state. A just-enumerated
      // untracked path disappearing is evidence that this scan was unstable.
      return { changed: !indexEntry };
    }
    if (!before.isFile() && !before.isSymbolicLink())
      throw new DomainError("unsupported", `Cannot capture non-file workspace entry: ${path}`);
    return { path, absolute, before };
  };
  type ReadFile = { path: string; before: BigIntStats; bytes: Buffer; key: string };
  const read = async (file: PendingFile | Observation): Promise<ReadFile | Observation> => {
    if (!("before" in file)) return file;
    options.signal?.throwIfAborted();
    const { path, absolute, before } = file;
    await options.beforeRead?.(path);
    let content: { bytes: Buffer; changed: boolean };
    try {
      content = await readEntry(absolute, before);
    } catch (error) {
      if (
        !isMissing(error) &&
        !(
          error instanceof Error &&
          "code" in error &&
          ["ELOOP", "EINVAL", "EISDIR"].includes(String(error.code))
        )
      )
        throw error;
      return { changed: true };
    }
    if (content.changed) return { changed: true };
    // Finish hashing every owned view before the batch can call a
    // custom port. A Git identity is also a candidate key for equality.
    const { bytes } = content;
    const key = repo
      ? await digestFileBytes(bytes, createHash(repo.objectFormat).update(`blob ${bytes.length}\0`))
      : await digestFileBytes(bytes);
    return { path, before, bytes, key };
  };
  const publish = async (file: ReadFile | Observation, put?: PublishBlob): Promise<Observation> => {
    if (!("bytes" in file)) return file;
    options.signal?.throwIfAborted();
    const { path, before, bytes, key } = file;
    const mode = before.isSymbolicLink()
      ? "120000"
      : (before.mode & 0o111n) !== 0n
        ? "100755"
        : "100644";
    const blob = put
      ? artifactRefSchema.parse(await put(bytes, key))
      : { digest: repo ? await digestFileBytes(bytes) : key, size: bytes.length };
    return { entry: { path, mode, blob, ...(repo ? { objectId: key } : {}) } };
  };
  const entries: WorkspaceEntry[] = [];
  let changed = false;
  const excluded = new Set(options.excludePaths);
  const selected = paths.filter((path) => {
    // Honor excluded ancestors without scanning every inclusion per file.
    if (excluded.size) {
      for (let parent = path; parent;) {
        if (excluded.has(parent)) return false;
        const slash = parent.lastIndexOf("/");
        if (slash < 0) break;
        parent = parent.slice(0, slash);
      }
    }
    // Runtime and Git metadata stay excluded even without ignore rules.
    return !path.split("/").some((part) => [".git", ".pinata"].includes(part.toLowerCase()));
  });
  // Inspect sizes before opening a batch. Always check the opened identity
  // against its own observation, including on a repeated capture.
  for (const group of fileBatches(selected, { maxFiles: 32 })) {
    options.signal?.throwIfAborted();
    const files = await inspectWorkspaceFiles(root, group, prepare);
    for (const batch of fileBatches(files, {
      maxFiles: 32,
      sizeOf: (file) => ("before" in file ? Number(file.before.size) : 0),
    })) {
      // Submit the bounded set together so the durable owner can publish
      // independent blobs concurrently, even if their reads finished apart.
      const captured = await mapFileBatch(batch, read);
      const put = artifacts ? batchPublisher(artifacts, options.signal) : undefined;
      for (const observation of await mapFileBatch(captured, (file) => publish(file, put))) {
        if ("entry" in observation) entries.push(observation.entry);
        else if (observation.changed) changed = true;
      }
    }
  }
  options.signal?.throwIfAborted();
  return { entries, ...(repo ? { repository: repo } : {}), changed };
}

export async function captureManifest(
  root: string,
  git: GitCommands,
  artifacts: ArtifactPort,
  options: {
    paths?: string[];
    excludePaths?: string[];
    signal?: AbortSignal;
    betweenScans?: () => Promise<void>;
    beforeRead?: (path: string) => Promise<void>;
  } = {},
): Promise<WorkspaceManifest> {
  const startedAt = new Date().toISOString();
  // Only the second observation can become an artifact reference. Read and
  // hash every byte twice, publishing only the content named in the manifest.
  const first = await scan(root, git, undefined, options);
  await options.betweenScans?.();
  const second = await scan(root, git, artifacts, options);
  return observedManifest(
    second,
    {
      startedAt,
      endedAt: new Date().toISOString(),
      status: first.changed || second.changed ? "unstable" : "stable",
      scope: [
        ...(options.paths ?? [
          "tracked and nonignored untracked files; non-Git excludes runtime metadata and node_modules; submodules record their checked-out commit",
        ]),
        ...(options.excludePaths ?? []).map(
          (path) => `excluded local .worktreeinclude file: ${path}`,
        ),
      ],
    },
    first,
  );
}

export async function writeTree(
  root: string,
  input: WorkspaceManifest,
  git: GitCommands,
  artifacts: ArtifactPort,
  signal?: AbortSignal,
): Promise<string> {
  const manifest = treeInput(input);
  if (!manifest.repository)
    throw new DomainError("invalid_input", "Git tree capture requires a Git repository");
  if (manifest.repository.root !== root)
    throw new DomainError(
      "unsupported",
      "Isolated tree capture requires the repository root as the selected workspace",
    );
  const stage = randomUUID();
  const directory = join(git.directory, `tree-${stage}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const index = join(directory, "index");
  const env = { GIT_INDEX_FILE: index };
  const { objectFormat } = manifest.repository;
  const files = manifest.entries.filter((entry) => entry.mode !== "160000");
  await writeTreeBlobs({ root, stage, files, objectFormat, git, artifacts, signal });
  await git.run(root, ["read-tree", "--empty"], { env, signal });
  await git.run(root, ["update-index", "-z", "--index-info"], {
    env,
    signal,
    input: manifest.entries
      .map((entry) => `${entry.mode} ${entry.objectId}\t${entry.path}\0`)
      .join(""),
  });
  const tree = gitLine((await git.run(root, ["write-tree"], { env, signal })).stdout);
  // The capture index and staged blobs are disposable only after Git has accepted
  // their immutable tree. Failed stages remain for diagnosis and recovery.
  await rm(directory, { recursive: true, force: true });
  return tree;
}
