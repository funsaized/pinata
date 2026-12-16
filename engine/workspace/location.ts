import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DomainError, type RepositoryObservation } from "../contracts/index.ts";
import { digestBytes, isMissing } from "../storage/io.ts";
import { GitCommands, gitLine } from "./git.ts";
import { canonicalWorkspace, sameFileState } from "./paths.ts";

export type WorkspaceStoreLocation = {
  root: string;
  store: string;
  repositoryRoot?: string;
  gitDirectory?: string;
  commonDirectory?: string;
};

// Bootstrap needs a store before supervised Git can retain its own evidence.
// Git's on-disk gitdir/commondir pointers provide that location without spawning
// a process or evaluating repository configuration. Execution revalidates Git.
export async function discoverWorkspaceStore(path: string): Promise<WorkspaceStoreLocation> {
  const root = await canonicalWorkspace(path);
  let current = root;
  while (true) {
    const marker = join(current, ".git");
    let present = false;
    try {
      await lstat(marker);
      present = true;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (present) {
      const canonicalMarker = await realpath(marker);
      const state = await lstat(canonicalMarker);
      let gitDirectory: string;
      if (state.isDirectory()) gitDirectory = canonicalMarker;
      else {
        if (!state.isFile())
          throw new DomainError("invalid_input", "Git marker is not a regular file or directory");
        const pointer = (await readFile(canonicalMarker, "utf8")).trim();
        if (!/^gitdir: [^\r\n]+$/.test(pointer) || pointer.includes("\0"))
          throw new DomainError("invalid_input", "Git marker has an invalid gitdir pointer");
        gitDirectory = await canonicalWorkspace(resolve(current, pointer.slice(8)));
      }
      let commonDirectory = gitDirectory;
      let commonPointer: string | undefined;
      try {
        const commonPath = join(gitDirectory, "commondir");
        if (!(await lstat(commonPath)).isFile())
          throw new DomainError("invalid_input", "Git commondir pointer is not a regular file");
        commonPointer = (await readFile(commonPath, "utf8")).trim();
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (commonPointer !== undefined) {
        if (!commonPointer || /[\r\n]/.test(commonPointer) || commonPointer.includes("\0"))
          throw new DomainError("invalid_input", "Git commondir pointer is invalid");
        commonDirectory = await canonicalWorkspace(resolve(gitDirectory, commonPointer));
      }
      let complete = false;
      try {
        complete =
          (await lstat(join(gitDirectory, "HEAD"))).isFile() &&
          (await lstat(join(commonDirectory, "objects"))).isDirectory();
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (!complete && current !== root && state.isDirectory() && commonPointer === undefined) {
        // Git ignores incomplete directory markers while walking ancestors.
        // Explicit gitdir/commondir pointers remain strict, including broken ones.
        const parent = dirname(current);
        if (parent === current) return { root, store: join(root, ".pinata", "runs") };
        current = parent;
        continue;
      }
      if (!complete)
        throw new DomainError(
          "invalid_input",
          "Git marker does not identify a complete repository layout",
        );
      return {
        root,
        store: join(commonDirectory, "pinata", "runs"),
        repositoryRoot: current,
        gitDirectory,
        commonDirectory,
      };
    }
    const parent = dirname(current);
    if (parent === current) return { root, store: join(root, ".pinata", "runs") };
    current = parent;
  }
}

// An unborn HEAD can resolve to a different ref named HEAD, even with
// --verify. Accept a joined branch reply only for a direct, matching
// HEAD file. Leave aliases, symbolic chains and other layouts to Git.
async function matchesHead(directory: string, head: string, name: string): Promise<boolean> {
  if (name !== "HEAD" && !name.startsWith("refs/heads/")) return false;
  const expected = Buffer.from(name === "HEAD" ? `${head}\n` : `ref: ${name}\n`);
  if (expected.length > 4096) return false;
  const path = join(directory, "HEAD");
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.size !== BigInt(expected.length)) return false;
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!sameFileState(before, await file.stat({ bigint: true }))) return false;
      const actual = Buffer.alloc(expected.length);
      const { bytesRead } = await file.read(actual, 0, actual.length, 0);
      return (
        bytesRead === expected.length &&
        actual.equals(expected) &&
        sameFileState(before, await lstat(path, { bigint: true }))
      );
    } finally {
      await file.close();
    }
  } catch {
    // A failed probe still requires a supervised symbolic-ref.
    return false;
  }
}

async function checkoutFields(
  cwd: string,
  git: GitCommands,
  signal?: AbortSignal,
  expected?: RepositoryObservation,
): Promise<
  | {
      root: string;
      common: string;
      directory: string;
      format: string;
      head: string | null;
      name?: string;
    }
  | undefined
> {
  const recheck = !!expected?.head;
  const combined = await git.run(
    cwd,
    [
      "rev-parse",
      "--show-object-format",
      "--show-toplevel",
      "--git-common-dir",
      "--git-dir",
      ...(recheck ? ["--show-ref-format", "HEAD", "--symbolic-full-name"] : []),
      "--verify",
      "HEAD",
      ...(recheck ? ["--"] : []),
    ],
    { signal, allowFailure: true },
  );
  if (combined.code === 0) {
    const [format, root, common, directory, ...rest] = gitLine(combined.stdout).split(/\r?\n/);
    const refs = recheck ? rest.shift() : undefined;
    const [head, name] = rest;
    if (
      rest.length === (recheck ? 2 : 1) &&
      root &&
      common &&
      directory &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)
    ) {
      const fields = { format, root, common, directory, head };
      if (!recheck) return fields;
      if (
        refs === "files" &&
        !combined.stderr &&
        expected?.head === head &&
        name === (expected.branch ?? "HEAD")
      )
        return { ...fields, name };
      // Other ref stores and older Git still need a symbolic-ref lookup.
      if (refs === "files" || refs === "reftable" || refs === "--show-ref-format") return fields;
    }
  } else if (/not a git repository/i.test(combined.stderr)) return undefined;
  if (recheck) return checkoutFields(cwd, git, signal);

  // Unborn HEADs, Git versions that don't combine these switches and paths
  // containing line breaks need independent replies.
  const found = await git.run(cwd, ["rev-parse", "--show-toplevel"], {
    signal,
    allowFailure: true,
  });
  if (found.code !== 0) {
    if (/not a git repository/i.test(found.stderr)) return undefined;
    throw new DomainError(
      "invalid_input",
      `Cannot inspect the Git checkout (exit ${found.code}${found.signal ? `, signal ${found.signal}` : ""}): ${found.stderr.trim()}`,
    );
  }
  const field = async (name: string) =>
    gitLine((await git.run(cwd, ["rev-parse", name], { signal })).stdout);
  const common = await field("--git-common-dir");
  const directory = await field("--git-dir");
  const format = await field("--show-object-format");
  const headReply = await git.run(cwd, ["rev-parse", "--verify", "HEAD"], {
    signal,
    allowFailure: true,
  });
  return {
    root: gitLine(found.stdout),
    common,
    directory,
    format,
    head: headReply.code === 0 ? gitLine(headReply.stdout) : null,
  };
}

export async function repository(
  cwd: string,
  git: GitCommands,
  signal?: AbortSignal,
  expected?: RepositoryObservation,
): Promise<RepositoryObservation | undefined> {
  const fields = await checkoutFields(cwd, git, signal, expected);
  if (!fields) return undefined;
  const root = await canonicalWorkspace(fields.root);
  const commonDirectory = await realpath(resolve(cwd, fields.common));
  const gitDirectory = await realpath(resolve(cwd, fields.directory));
  const objectFormat = fields.format;
  if (objectFormat !== "sha1" && objectFormat !== "sha256")
    throw new DomainError("unsupported", `Unsupported Git object format ${objectFormat}`);
  let branch: string | null;
  if (fields.name && fields.head && (await matchesHead(gitDirectory, fields.head, fields.name))) {
    signal?.throwIfAborted();
    branch = fields.name === "HEAD" ? null : fields.name;
  } else {
    const reply = await git.run(cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      signal,
      allowFailure: true,
    });
    branch = reply.code === 0 ? gitLine(reply.stdout) : null;
  }
  let indexDigest: string | null;
  try {
    indexDigest = digestBytes(await readFile(join(gitDirectory, "index")));
  } catch (error) {
    if (!isMissing(error)) throw error;
    indexDigest = null;
  }
  return {
    root,
    commonDirectory,
    gitDirectory,
    objectFormat,
    head: fields.head,
    branch,
    indexDigest,
  };
}

export async function workspaceStore(
  root: string,
  git: GitCommands,
  signal?: AbortSignal,
): Promise<{ root: string; store: string; repository?: RepositoryObservation }> {
  const canonical = await canonicalWorkspace(root);
  const repo = await repository(canonical, git, signal);
  return {
    root: canonical,
    store: repo ? join(repo.commonDirectory, "pinata", "runs") : join(canonical, ".pinata", "runs"),
    ...(repo ? { repository: repo } : {}),
  };
}
