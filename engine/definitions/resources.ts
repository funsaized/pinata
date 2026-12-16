import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { types } from "node:util";
import { DomainError, type ArtifactRef } from "../contracts/common.ts";
import { type ArtifactPort } from "../contracts/backend.ts";
import { digestValue } from "../contracts/digest.ts";
import {
  frozenSkillSchema,
  loadoutSchema,
  type FrozenLoadout,
  type FrozenSkill,
} from "../contracts/loadout.ts";
import { fileVerifier, readVerifiedBytes } from "../storage/artifact-reader.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import {
  digestBytes,
  isExisting,
  isMissing,
  publishImmutable,
  syncDirectory,
} from "../storage/io.ts";
import { sameFileState, validateManifestPath } from "../workspace/paths.ts";

async function resource(
  path: string,
  observed?: BigIntStats,
): Promise<{ bytes: Buffer; executable: boolean }> {
  const before = observed ?? (await lstat(path, { bigint: true }));
  await checkPath(path);
  if (!before.isFile() || before.isSymbolicLink())
    throw new DomainError(
      "invalid_input",
      `Selected resource must be a regular file: ${path}`,
      "skills",
    );
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags);
  try {
    const opened = await file.stat({ bigint: true });
    if (!sameFileState(before, opened) || !opened.isFile())
      throw new DomainError("conflict", `Selected resource changed while opening: ${path}`);
    const bytes = await file.readFile();
    const after = await file.stat({ bigint: true });
    if (!sameFileState(before, after) || BigInt(bytes.length) !== before.size)
      throw new DomainError("conflict", `Selected resource changed while reading: ${path}`);
    return { bytes, executable: (before.mode & 0o111n) !== 0n };
  } finally {
    await file.close();
  }
}

async function skillSource(selected: string, cwd: string): Promise<string> {
  const requested = resolve(cwd, selected);
  try {
    const resolved = await realpath(requested);
    return (await lstat(resolved)).isDirectory()
      ? await realpath(join(resolved, "SKILL.md"))
      : resolved;
  } catch (cause) {
    if (
      isMissing(cause) ||
      (cause instanceof Error && "code" in cause && cause.code === "ENOTDIR")
    ) {
      const error = new DomainError(
        "invalid_input",
        `Selected skill is missing: ${requested}. Correct pinata.skills or install the skill file or directory containing SKILL.md before starting a new worker.`,
        "pinata.skills",
      );
      error.cause = cause;
      throw error;
    }
    throw cause;
  }
}

type Resource = FrozenSkill["files"][number];
const batchSize = 16;

// Installers in one process share a descriptor table. Limit only native
// file operations. An extension can depend on another worker finishing.
let availableFiles = batchSize;
const waitingForFile: Array<() => void> = [];

async function withFile<T>(operation: () => Promise<T>): Promise<T> {
  if (availableFiles) availableFiles--;
  else await new Promise<void>((ready) => waitingForFile.push(ready));
  try {
    return await operation();
  } finally {
    const next = waitingForFile.shift();
    if (next) next();
    else availableFiles++;
  }
}

async function checkPath(path: string): Promise<void> {
  if ((await realpath(path)) !== path)
    throw new DomainError("conflict", `Skill resource path changed: ${path}`);
}

// Capture in sorted depth-first order. Each directory ends a batch,
// so its children still precede the next file in the manifest.
async function captureFiles(
  source: string,
  artifacts: Pick<ArtifactPort, "put">,
  maxFiles: number,
): Promise<Resource[]> {
  const root = dirname(source);
  const files: Resource[] = [];
  async function visit(parent: string, entry?: string): Promise<void> {
    await checkPath(parent);
    const names = entry
      ? [entry]
      : (await readdir(parent)).sort().filter((name) => name !== ".git" && name !== ".pinata");
    for (const group of fileBatches(names, { maxFiles })) {
      const rows = await mapFileBatch(group, async (name) => {
        const path = join(parent, name);
        const key = relative(root, path).split("\\").join("/");
        if (validateManifestPath(key))
          throw new DomainError(
            "invalid_input",
            `Unsafe selected skill resource: ${key}`,
            "pinata.skills",
          );
        const state = await lstat(path, { bigint: true });
        if (state.isSymbolicLink())
          throw new DomainError(
            "capability_denied",
            `Selected skill resource traverses a link: ${path}`,
            "pinata.skills",
          );
        return { key, path, state };
      });
      for (const batch of fileBatches(rows, {
        maxFiles,
        sizeOf: (row) => Number(row.state.size),
        isolate: (row) => row.state.isDirectory(),
      })) {
        const first = batch[0];
        if (first.state.isDirectory()) {
          await visit(first.path);
          continue;
        }
        const contents = await mapFileBatch(batch, (row) =>
          withFile(() => resource(row.path, row.state)),
        );
        files.push(
          ...(await mapFileBatch(contents, async (content, i) => ({
            path: batch[i].key,
            artifact: await artifacts.put(content.bytes),
            executable: content.executable,
          }))),
        );
      }
    }
  }
  const name = basename(source);
  await visit(root, name.toLowerCase() === "skill.md" ? undefined : name);
  return files;
}

export async function freezeSkills(
  paths: readonly string[],
  options: {
    cwd: string;
    agentDir: string;
    artifacts: Pick<ArtifactPort, "put">;
    concurrentWrites?: boolean;
  },
): Promise<FrozenSkill[]> {
  const frozen: FrozenSkill[] = [];
  const names = new Set<string>();
  for (const selected of paths) {
    const sourcePath = await skillSource(selected, options.cwd);
    const root = dirname(sourcePath);
    const initial = await resource(sourcePath);
    const { loadSkills } = await import("@earendil-works/pi-coding-agent");
    const loaded = loadSkills({
      cwd: options.cwd,
      agentDir: options.agentDir,
      skillPaths: [sourcePath],
      includeDefaults: false,
    });
    if (loaded.diagnostics.length || loaded.skills.length !== 1)
      throw new DomainError(
        "invalid_input",
        `${sourcePath}: ${loaded.diagnostics.map((diagnostic) => diagnostic.message).join("; ") || "Expected one explicit skill"}`,
        "pinata.skills",
      );
    const skill = loaded.skills[0];
    if (names.has(skill.name))
      throw new DomainError(
        "conflict",
        `Duplicate selected skill name: ${skill.name}`,
        "pinata.skills",
      );
    names.add(skill.name);
    const maxFiles = options.concurrentWrites ? batchSize : 1;
    const files = await captureFiles(sourcePath, options.artifacts, maxFiles);
    const entryPath = relative(root, sourcePath).split("\\").join("/");
    const entry = files.find((file) => file.path === entryPath);
    if (
      !entry ||
      digestBytes(initial.bytes) !== entry.artifact.digest ||
      digestBytes((await resource(sourcePath)).bytes) !== entry.artifact.digest
    )
      throw new DomainError("conflict", `Selected skill changed while freezing: ${sourcePath}`);
    frozen.push(
      frozenSkillSchema.parse({
        name: skill.name,
        description: skill.description,
        sourcePath,
        entryPath,
        files,
        digest: digestValue(files),
      }),
    );
  }
  return frozen;
}

export async function readLoadout(
  ref: ArtifactRef,
  artifacts: ArtifactPort,
): Promise<FrozenLoadout> {
  const bytes = Buffer.copyBytesFrom(await artifacts.read({ ...ref }));
  if (digestBytes(bytes) !== ref.digest || bytes.length !== ref.size)
    throw new DomainError(
      "context_unavailable",
      "Frozen loadout content does not match its retained reference",
    );
  return loadoutSchema.parse(JSON.parse(bytes.toString("utf8")));
}

type Parent = { path: string; dev: bigint; ino: bigint };
type ResourcePath = { file: Resource; parent: Parent; path: string };

async function childFolder(path: string): Promise<Parent> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!isExisting(error)) throw error;
  }
  const state = await lstat(path, { bigint: true });
  if (!state.isDirectory())
    throw new DomainError(
      "conflict",
      `Frozen resource directory is a link or non-directory: ${path}`,
    );
  return { path, dev: state.dev, ino: state.ino };
}

async function checkFolder(parent: Parent): Promise<void> {
  const { path, dev, ino } = parent;
  await checkPath(path);
  const current = await lstat(path, { bigint: true });
  if (!current.isDirectory() || current.dev !== dev || current.ino !== ino)
    throw new DomainError("conflict", `Skill destination changed: ${path}`);
}

async function existingFile(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

const stagingName = /^\.unaccepted-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

// Publication can stop after linking the temporary file. The only other
// allowed name must be that staging entry beside this file. Keep the evidence.
async function privateSkillFile(path: string, state: BigIntStats): Promise<boolean> {
  if (!state.isFile()) return false;
  if (state.nlink === 1n) return true;
  if (state.nlink !== 2n) return false;
  if (stagingName.test(basename(path))) return false;
  const directory = dirname(path);
  for (const name of await readdir(directory)) {
    if (!stagingName.test(name)) continue;
    const staged = join(directory, name);
    if (staged === path) continue;
    const other = await existingFile(staged);
    if (other && other.nlink === 2n && sameFileState(state, other)) return true;
  }
  return false;
}

async function installResource(
  { file, parent, path }: ResourcePath,
  bytes: Buffer,
): Promise<BigIntStats> {
  const conflict = () => new DomainError("conflict", `Frozen skill file changed: ${path}`);
  const mode = file.executable ? 0o700 : 0o600;
  // Both reading the artifact and waiting for a file slot can yield.
  await checkFolder(parent);
  const existing = await existingFile(path);
  if (!existing) await publishImmutable(path, bytes, "skill-resource");
  const state = existing ?? (await lstat(path, { bigint: true }));
  if (state.size !== BigInt(bytes.length) || !(await privateSkillFile(path, state)))
    throw conflict();
  const flags =
    process.platform === "win32"
      ? constants.O_RDWR
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      state.nlink !== opened.nlink ||
      !sameFileState(state, opened) ||
      !(await handle.readFile()).equals(bytes) ||
      !sameFileState(opened, await handle.stat({ bigint: true }))
    )
      throw conflict();
    if (process.platform === "win32" || Number(state.mode & 0o7777n) !== mode) {
      if (!(await privateSkillFile(path, await handle.stat({ bigint: true })))) throw conflict();
      await handle.chmod(mode);
      await handle.sync();
      return await handle.stat({ bigint: true });
    }
    if (existing) await handle.sync();
    return opened;
  } finally {
    await handle.close();
  }
}

// A getter or a proxy may supply a different reader for each file.
function batchReader(artifacts: ArtifactPort): ArtifactPort["read"] | undefined {
  if (types.isProxy(artifacts) || !Object.getOwnPropertyDescriptor(artifacts, "read")?.value)
    return;
  const read = artifacts.read;
  if (fileVerifier(read)) return read;
}

async function installFiles(
  target: Parent,
  skill: FrozenSkill,
  artifacts: ArtifactPort,
  installed: Map<string, BigIntStats>,
  directories: Map<string, Parent>,
): Promise<void> {
  const names = new Set<string>();
  for (const { path } of skill.files) {
    if (validateManifestPath(path))
      throw new DomainError("invalid_input", "Frozen skill contains an unsafe resource path");
    names.add(path.normalize("NFD").toUpperCase().toLowerCase());
  }
  // A custom reader can move a directory or borrow the reference.
  // Keep these reads and possibly aliased paths in manifest order.
  const read = names.size === skill.files.length ? batchReader(artifacts) : undefined;
  const maxFiles = read ? batchSize : 1;
  const parents = new Map<string, Promise<Parent>>();
  for (const batch of fileBatches(skill.files, {
    maxFiles,
    sizeOf: (file) => file.artifact.size,
  })) {
    const paths = await mapFileBatch(batch, async (file) => {
      let parent = target;
      for (const part of file.path.split("/").slice(0, -1)) {
        const path = join(parent.path, part);
        let checked = parents.get(path);
        if (!checked) {
          checked = checkFolder(parent).then(() => childFolder(path));
          parents.set(path, checked);
        }
        parent = await checked;
        directories.set(path, parent);
      }
      return { file, path: join(target.path, file.path), parent };
    });
    const contents = await mapFileBatch(batch, (file) => {
      const get = () =>
        readVerifiedBytes(
          file.artifact,
          artifacts,
          () =>
            new DomainError("context_unavailable", `Frozen skill artifact changed: ${file.path}`),
          { read },
        );
      return read ? withFile(get) : get();
    });
    const results = await mapFileBatch(paths, (entry, i) =>
      withFile(() => installResource(entry, contents[i])),
    );
    for (const [i, entry] of paths.entries()) installed.set(entry.path, results[i]);
  }
}

export async function materializeSkills(
  skills: readonly FrozenSkill[],
  artifacts: ArtifactPort,
  root: string,
): Promise<string[]> {
  if (!skills.length) return [];
  const selected = skills.map((skill) => frozenSkillSchema.parse(skill));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = { ...(await childFolder(root)), path: await realpath(root) };
  const paths: string[] = [];
  const directories = new Map<string, Parent>();
  const installed = new Map<string, BigIntStats>();
  for (const skill of selected) {
    if (digestValue(skill.files) !== skill.digest)
      throw new DomainError("conflict", "Frozen skill resource manifest changed");
    if (!skill.files.some((file) => file.path === skill.entryPath))
      throw new DomainError("conflict", "Frozen skill lacks its entry file");
    await checkFolder(base);
    const target = await childFolder(join(base.path, skill.digest));
    directories.set(target.path, target);
    await installFiles(target, skill, artifacts, installed, directories);
    paths.push(join(root, skill.digest, skill.entryPath));
  }

  // A later read can change an earlier resource. Check the whole destination
  // again before handing any path to the worker.
  for (const batch of fileBatches(directories.values(), { maxFiles: batchSize })) {
    await mapFileBatch(batch, async (parent) => {
      await checkFolder(parent);
      await withFile(() => syncDirectory(parent.path));
    });
  }
  for (const batch of fileBatches(installed, { maxFiles: batchSize })) {
    await mapFileBatch(batch, async ([path, info]) => {
      const current = await lstat(path, { bigint: true });
      if (!sameFileState(info, current) || current.nlink !== info.nlink)
        throw new DomainError("conflict", `Installed skill file changed: ${path}`);
    });
  }
  await checkFolder(base);
  if ((await realpath(root)) !== base.path) throw new DomainError("conflict", "Skill root changed");
  return paths;
}

export async function verifyProviders(loadout: FrozenLoadout): Promise<string[]> {
  for (const provider of loadout.providers) {
    const bytes = await readFile(provider.path);
    if (digestBytes(bytes) !== provider.artifact.digest || bytes.length !== provider.artifact.size)
      throw new DomainError(
        "context_unavailable",
        `Frozen tool provider changed: ${provider.path}`,
      );
  }
  return loadout.providers.map((provider) => provider.path);
}
