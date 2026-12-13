import { createHash, randomUUID } from "node:crypto";
import { close, constants, fstat, lstat, open, readFile, type BigIntStats } from "node:fs";
import { mkdir, readdir, readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  canonicalJson,
  digestValue,
  DomainError,
  workspaceManifestSchema,
  type ArtifactPort,
  type ArtifactRef,
  type RepositoryObservation,
  type WorkspaceEntry,
  type WorkspaceManifest,
} from "../contracts/index.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import { digestBytes, isMissing, publishImmutable } from "../storage/io.ts";
import { GitCommands, gitLine, nulPaths } from "./git.ts";
import { repository } from "./location.ts";
import {
  inspectWorkspaceFiles,
  sameFileState,
  validateManifestPath,
  workspacePath,
} from "./paths.ts";

// Keep the two full observations asynchronous without allocating a
// FileHandle and its listeners for every path on both passes.
const inspectPath = promisify(lstat);
const openFile = promisify(open);
const inspectFile = promisify(fstat);
const readContents = promisify(readFile);
const closeFile = promisify(close);

export function validateManifest(input: unknown): WorkspaceManifest {
  const manifest = workspaceManifestSchema.parse(input);
  const paths = new Set<string>();
  const folded = new Set<string>();
  for (const entry of manifest.entries) {
    const problem = validateManifestPath(entry.path);
    if (problem || paths.has(entry.path))
      throw new DomainError(
        "invalid_input",
        `${problem ?? "Duplicate manifest path"}: ${entry.path}`,
      );
    const key = entry.path.toLowerCase();
    if (process.platform !== "linux" && folded.has(key))
      throw new DomainError(
        "conflict",
        `Manifest paths may alias on this filesystem: ${entry.path}`,
      );
    paths.add(entry.path);
    folded.add(key);
  }
  for (const path of paths) {
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      if (paths.has(parts.join("/")))
        throw new DomainError(
          "invalid_input",
          `Manifest contains both a file and its descendant: ${path}`,
        );
    }
  }
  const fingerprint = digestValue({
    entries: manifest.entries,
    repository: manifest.repository ?? null,
  });
  if (fingerprint !== manifest.observation.fingerprint)
    throw new DomainError(
      "conflict",
      "Manifest fingerprint does not match its file and repository observations",
    );
  return manifest;
}

export async function readManifest(
  ref: ArtifactRef,
  artifacts: ArtifactPort,
): Promise<WorkspaceManifest> {
  return validateManifest(JSON.parse(Buffer.from(await artifacts.read(ref)).toString("utf8")));
}

async function filePaths(root: string, paths: string[]): Promise<string[]> {
  const selected: string[] = [];
  const visit = async (path: string): Promise<void> => {
    const absolute =
      path === "." ? root : await workspacePath(root, path, { allowLeafSymlink: true });
    const info = await inspectPath(absolute);
    if (!info.isDirectory()) {
      selected.push(path);
      return;
    }
    for (const child of await readdir(absolute)) {
      if ([".git", ".pinata", "node_modules"].includes(child)) continue;
      await visit(path === "." ? child : `${path}/${child}`);
    }
  };
  for (const path of paths) await visit(path);
  return [...new Set(selected)].sort();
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
    return { bytes, changed: !sameFileState(before, after) || !sameFileState(before, current) };
  } finally {
    await closeFile(fd);
  }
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
  } else paths = await filePaths(root, options.paths ?? ["."]);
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
  type ReadFile = { path: string; before: BigIntStats; bytes: Buffer };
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
    return { path, before, bytes: content.bytes };
  };
  const publish = async (file: ReadFile | Observation): Promise<Observation> => {
    if (!("bytes" in file)) return file;
    options.signal?.throwIfAborted();
    const { path, before, bytes } = file;
    const blob = artifacts
      ? await artifacts.put(bytes)
      : { digest: digestBytes(bytes), size: bytes.length };
    const mode = before.isSymbolicLink()
      ? "120000"
      : (before.mode & 0o111n) !== 0n
        ? "100755"
        : "100644";
    const objectId = repo
      ? createHash(repo.objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
      : undefined;
    return { entry: { path, mode, blob, ...(objectId ? { objectId } : {}) } };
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
      for (const observation of await mapFileBatch(captured, publish)) {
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
  const fingerprint = digestValue({
    entries: second.entries,
    repository: second.repository ?? null,
  });
  const initialFingerprint = digestValue({
    entries: first.entries,
    repository: first.repository ?? null,
  });
  return validateManifest({
    schemaVersion: 1,
    entries: second.entries,
    ...(second.repository ? { repository: second.repository } : {}),
    observation: {
      startedAt,
      endedAt: new Date().toISOString(),
      fingerprint,
      status:
        first.changed || second.changed || fingerprint !== initialFingerprint
          ? "unstable"
          : "stable",
      scope: [
        ...(options.paths ?? [
          "tracked and nonignored untracked files; non-Git excludes runtime metadata and node_modules; submodules record their checked-out commit",
        ]),
        ...(options.excludePaths ?? []).map(
          (path) => `excluded local .worktreeinclude file: ${path}`,
        ),
      ],
    },
  });
}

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

export async function writeTree(
  root: string,
  input: WorkspaceManifest,
  git: GitCommands,
  artifacts: ArtifactPort,
  signal?: AbortSignal,
): Promise<string> {
  const manifest = validateManifest(input);
  if (!manifest.repository)
    throw new DomainError("invalid_input", "Git tree capture requires a Git repository");
  if (manifest.repository.root !== root)
    throw new DomainError(
      "unsupported",
      "Isolated tree capture requires the repository root as the selected workspace",
    );
  const directory = join(git.directory, `tree-${randomUUID()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const index = join(directory, "index");
  const env = { GIT_INDEX_FILE: index };
  const { objectFormat } = manifest.repository;
  const files = manifest.entries.filter((entry) => entry.mode !== "160000");
  const missing = await missingBlobs(root, files, git, signal);
  for (const batch of fileBatches(files, { maxFiles: 32, sizeOf: (entry) => entry.blob.size })) {
    await mapFileBatch(batch, async (entry) => {
      signal?.throwIfAborted();
      const bytes = await artifacts.read(entry.blob);
      const objectId = createHash(objectFormat)
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
      if (entry.objectId !== objectId || bytes.length !== entry.blob.size)
        throw new DomainError("conflict", `Git blob does not match its manifest: ${entry.path}`);
      if (missing.get(objectId) === entry)
        await publishImmutable(join(directory, entry.blob.digest), bytes, "tree-blob");
    });
  }
  if (missing.size) {
    const written = await git.run(root, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
      input:
        [...missing.values()]
          .map((entry) => JSON.stringify(join(directory, entry.blob.digest)))
          .join("\n") + "\n",
      signal,
    });
    const identities = written.stdout.toString("utf8").trimEnd().split("\n");
    if (canonicalJson(identities) !== canonicalJson([...missing.keys()]))
      throw new DomainError("conflict", "Git wrote unexpected immutable blob identities");
  }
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
