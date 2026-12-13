import type { BigIntStats, Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DomainError } from "../contracts/index.ts";
import { mapFileBatch } from "../storage/file-batches.ts";
import { isMissing } from "../storage/io.ts";

export function sameFileState(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export async function canonicalWorkspace(path: string): Promise<string> {
  const root = await realpath(path);
  if (!(await lstat(root)).isDirectory())
    throw new DomainError("invalid_input", "Workspace must be a directory");
  return root;
}

export function insideWorkspace(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return (
    suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`))
  );
}

export function validateManifestPath(path: string): string | null {
  if (
    !path ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    /^[a-z]:/i.test(path)
  )
    return "Expected a relative portable path without NUL or drive aliases";
  const segments = path.split("/");
  if (segments.some((part) => !part || part === "." || part === ".."))
    return "Path has an empty or traversal segment";
  if (segments.some((part) => [".git", ".pinata"].includes(part.toLowerCase())))
    return "Path addresses runtime or Git metadata";
  if (
    process.platform === "win32" &&
    segments.some(
      (part) =>
        /[<>:"|?*\x00-\x1F]/.test(part) ||
        /[ .]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  )
    return "Path is not a native Windows filename";
  return null;
}

function workspaceParts(path: string): string[] {
  const problem = validateManifestPath(path);
  if (problem) throw new DomainError("invalid_input", `${problem}: ${path}`);
  return path.split("/");
}

async function resolveEntry(
  canonicalRoot: string,
  parts: string[],
  options: { allowLeafSymlink?: boolean; parents?: Map<string, Promise<Stats>> },
): Promise<string> {
  let current = canonicalRoot;
  // A capture inspects the leaf itself, including links and deleted files.
  const end = options.allowLeafSymlink ? parts.length - 1 : parts.length;
  for (let index = 0; index < end; index++) {
    current = join(current, parts[index]);
    try {
      let pending = options.parents?.get(current);
      if (!pending) {
        pending = lstat(current);
        options.parents?.set(current, pending);
      }
      const state = await pending;
      if (state.isSymbolicLink())
        throw new DomainError(
          "capability_denied",
          `Workspace path traverses a link: ${parts.join("/")}`,
        );
      if (index < parts.length - 1 && !state.isDirectory())
        throw new DomainError(
          "conflict",
          `Workspace parent is not a directory: ${parts.join("/")}`,
        );
    } catch (error) {
      if (isMissing(error)) break;
      throw error;
    }
  }
  return resolve(canonicalRoot, ...parts);
}

export async function workspacePath(
  root: string,
  path: string,
  options: { allowLeafSymlink?: boolean } = {},
): Promise<string> {
  const parts = workspaceParts(path);
  return resolveEntry(await canonicalWorkspace(root), parts, options);
}

// Share the ancestor observations of simultaneous readers only. The next
// batch, the second scan and every mutation check the paths again.
export async function inspectWorkspaceFiles<T>(
  root: string,
  paths: readonly string[],
  inspect: (path: string, absolute: string) => Promise<T>,
): Promise<T[]> {
  const canonicalRoot = await canonicalWorkspace(root);
  const parents = new Map<string, Promise<Stats>>();
  return mapFileBatch(paths, async (path) => {
    const absolute = await resolveEntry(canonicalRoot, workspaceParts(path), {
      allowLeafSymlink: true,
      parents,
    });
    return inspect(path, absolute);
  });
}

export function isSecretPath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  return parts.some((part) => {
    if (/^\.env(?:\.|$)/.test(part) && !/^\.env\.(?:example|sample|template)$/.test(part))
      return true;
    return (
      [
        ".ssh",
        ".aws",
        ".npmrc",
        ".netrc",
        ".pypirc",
        "credentials.json",
        "auth.json",
        "id_rsa",
        "id_ed25519",
      ].includes(part) || /\.(?:pem|p12|pfx|key)$/.test(part)
    );
  });
}
