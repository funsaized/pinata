import { createHash } from "node:crypto";
import type { ArtifactPort } from "../contracts/backend.ts";
import { DomainError, type ArtifactRef } from "../contracts/common.ts";
import { canonicalJson } from "../contracts/digest.ts";
import {
  workspaceManifestSchema,
  repositoryObservationSchema,
  type RepositoryObservation,
  type WorkspaceEntry,
  type WorkspaceManifest,
} from "../contracts/workspace.ts";
import { readVerifiedBytes } from "../storage/artifact-reader.ts";
import { decodeRecordArray } from "../storage/record-array.ts";
import { finishReplay } from "../storage/replay.ts";
import { validateManifestPath } from "./paths.ts";

const groupSize = 256;
const sliceMs = 0.5;
// No path or digest alone authorizes reuse. Only deeply frozen copies from
// this reader can pass directly from capture to encoding or tree creation.
const checked = new WeakSet<WorkspaceManifest>();

// Project only schema-checked entries in canonical key order. Splitting
// between entries preserves escaping, including unpaired UTF-16 surrogates.
function ordered(entry: WorkspaceEntry): WorkspaceEntry {
  const { mode, objectId, path } = entry;
  if (mode === "160000") return { mode, objectId, path };
  const { digest, size } = entry.blob;
  return { blob: { digest, size }, mode, objectId, path };
}

function* blocks(entries: WorkspaceEntry[]): Generator<string> {
  for (let i = 0; i < entries.length; i += groupSize) {
    const group = entries.slice(i, i + groupSize).map(ordered);
    yield (i ? "," : "") + JSON.stringify(group).slice(1, -1);
  }
}

type Observation = { entries: WorkspaceEntry[]; repository?: RepositoryObservation };

function* fingerprint({ entries, repository }: Observation): Generator<void, string> {
  const hash = createHash("sha256").update('{"entries":[');
  for (const block of blocks(entries)) {
    hash.update(block);
    yield;
  }
  return hash.update('],"repository":' + canonicalJson(repository ?? null) + "}").digest("hex");
}

function* encode(manifest: WorkspaceManifest): Generator<void, Buffer> {
  if (!checked.has(manifest)) return Buffer.from(canonicalJson(manifest));
  const { entries, ...header } = manifest;
  const parts = [Buffer.from('{"entries":[')];
  for (const block of blocks(entries)) {
    parts.push(Buffer.from(block));
    yield;
  }
  parts.push(Buffer.from("]," + canonicalJson(header).slice(1)));
  return Buffer.concat(parts);
}

export function manifestBytes(manifest: WorkspaceManifest): Promise<Buffer> {
  return finishReplay(encode(manifest), sliceMs);
}

function* checkEntries(manifest: WorkspaceManifest): Generator<void, void> {
  const paths = new Set<string>();
  const folded = process.platform === "linux" ? undefined : new Set<string>();
  const large = manifest.entries.length >= groupSize;
  let count = 0;
  for (const entry of manifest.entries) {
    const problem = validateManifestPath(entry.path);
    if (problem || paths.has(entry.path))
      throw new DomainError(
        "invalid_input",
        `${problem ?? "Duplicate manifest path"}: ${entry.path}`,
      );
    if (folded?.has(entry.path.toLowerCase()))
      throw new DomainError(
        "conflict",
        `Manifest paths may alias on this filesystem: ${entry.path}`,
      );
    paths.add(entry.path);
    folded?.add(entry.path.toLowerCase());
    if (large) {
      if (entry.mode !== "160000") Object.freeze(entry.blob);
      Object.freeze(entry);
    }
    if (++count % groupSize === 0) yield;
  }
  for (const path of paths) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (paths.has(path.slice(0, slash)))
        throw new DomainError(
          "invalid_input",
          `Manifest contains both a file and its descendant: ${path}`,
        );
    }
    if (++count % groupSize === 0) yield;
  }
}

function rememberVerified(manifest: WorkspaceManifest): WorkspaceManifest {
  if (manifest.entries.length >= groupSize) {
    Object.freeze(manifest.entries);
    if (manifest.repository) Object.freeze(manifest.repository);
    Object.freeze(manifest.observation.scope);
    Object.freeze(manifest.observation);
    Object.freeze(manifest);
    checked.add(manifest);
  }
  return manifest;
}

function* verify(manifest: WorkspaceManifest): Generator<void, WorkspaceManifest> {
  yield* checkEntries(manifest);
  if ((yield* fingerprint(manifest)) !== manifest.observation.fingerprint)
    throw new DomainError(
      "conflict",
      "Manifest fingerprint does not match its file and repository observations",
    );
  return rememberVerified(manifest);
}

export function validateManifest(input: unknown): WorkspaceManifest {
  const steps = verify(workspaceManifestSchema.parse(input));
  for (;;) {
    const item = steps.next();
    if (item.done) return item.value;
  }
}

// An external input must be copied before the first asynchronous boundary.
export function treeInput(input: WorkspaceManifest): WorkspaceManifest {
  return checked.has(input) ? input : validateManifest(input);
}

export function* decodeManifest(bytes: Buffer): Generator<void, WorkspaceManifest> {
  const manifest = yield* decodeRecordArray(bytes, {
    field: "entries",
    nextField: "observation",
    schema: workspaceManifestSchema,
    rows: workspaceManifestSchema.shape.entries,
  });
  return manifest ?? workspaceManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
}

export async function readManifest(
  ref: ArtifactRef,
  artifacts: ArtifactPort,
): Promise<WorkspaceManifest> {
  const bytes = await readVerifiedBytes(
    ref,
    artifacts,
    () => new DomainError("conflict", "Workspace manifest artifact content changed"),
  );
  const manifest = await finishReplay(decodeManifest(bytes), sliceMs);
  return finishReplay(verify(manifest), sliceMs);
}

// Only the internal capture paths call this with their own private entries.
// Validate every row under the same schema before computing its fingerprint.
function* capture(
  current: Observation,
  observation: Omit<WorkspaceManifest["observation"], "fingerprint">,
  previous?: Observation,
): Generator<void, WorkspaceManifest> {
  const repository = current.repository && repositoryObservationSchema.parse(current.repository);
  const entries: WorkspaceEntry[] = [];
  for (let start = 0; start < current.entries.length; start += groupSize) {
    const batch = current.entries.slice(start, start + groupSize);
    entries.push(...workspaceManifestSchema.shape.entries.parse(batch));
    yield;
  }
  const value = yield* fingerprint({ entries, repository });
  const changed =
    previous && observation.status === "stable" && (yield* fingerprint(previous)) !== value;
  const result = workspaceManifestSchema.parse({
    schemaVersion: 1,
    entries: [],
    ...(repository ? { repository } : {}),
    observation: {
      ...observation,
      fingerprint: value,
      status: changed ? "unstable" : observation.status,
    },
  });
  result.entries = entries;
  yield* checkEntries(result);
  return rememberVerified(result);
}

export function observedManifest(
  current: Observation,
  observation: Omit<WorkspaceManifest["observation"], "fingerprint">,
  previous?: Observation,
): Promise<WorkspaceManifest> {
  return finishReplay(capture(current, observation, previous), sliceMs);
}
