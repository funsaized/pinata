import {
  assignmentKey,
  DomainError,
  type ArtifactRef,
  type AssignmentRef,
} from "../contracts/common.ts";
import type { ChangesQueryResult } from "../contracts/runtime.ts";
import { workspaceSnapshotSchema, type WorkspaceEntry } from "../contracts/workspace.ts";
import { verifyArtifactBytes } from "../storage/artifact-reader.ts";
import { mapFileBatch } from "../storage/file-batches.ts";
import { finishReplay } from "../storage/replay.ts";
import { decodeManifest } from "../workspace/manifest.ts";
import { freezeOwned } from "./immutable.ts";

type Changes = ChangesQueryResult["changes"];
type Comparison = { snapshot: ArtifactRef; result: Promise<Changes> | Changes | WeakRef<Changes> };

function sameFile(left: WorkspaceEntry, right: WorkspaceEntry): boolean {
  if (left.mode !== right.mode || left.objectId !== right.objectId) return false;
  if (left.mode === "160000" || right.mode === "160000") return true;
  return left.blob.digest === right.blob.digest && left.blob.size === right.blob.size;
}

function* ordered(entries: WorkspaceEntry[]): Generator<void, WorkspaceEntry[]> {
  for (let i = 1; i < entries.length; i++) {
    if (entries[i - 1].path >= entries[i].path) {
      // Older snapshots can arrive unsorted. Keep the last entry for
      // each path, then use the same UTF-16 order as the original query.
      const table = new Map(entries.map((entry) => [entry.path, entry]));
      return [...table.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    if (i % 1024 === 0) yield;
  }
  return entries;
}

function* compare(before: WorkspaceEntry[], after: WorkspaceEntry[]): Generator<void, Changes> {
  const previous = yield* ordered(before);
  const current = yield* ordered(after);
  const changes: Changes = [];
  let i = 0;
  let j = 0;
  let steps = 0;
  while (i < previous.length || j < current.length) {
    const a = previous[i];
    const b = current[j];
    const path = !b || (a && a.path < b.path) ? a.path : b.path;
    const left = a?.path === path ? previous[i++] : null;
    const right = b?.path === path ? current[j++] : null;
    if (!left || !right || !sameFile(left, right))
      changes.push(freezeOwned({ path, before: left, after: right }));
    if (++steps % 256 === 0) yield;
  }
  Object.freeze(changes);
  return changes;
}

function copy(entry: WorkspaceEntry | null): WorkspaceEntry | null {
  if (!entry) return null;
  return entry.mode === "160000" ? { ...entry } : { ...entry, blob: { ...entry.blob } };
}

function* detached(changes: Changes): Generator<void, Changes> {
  const result: Changes = [];
  for (const { path, before, after } of changes) {
    result.push({ path, before: copy(before), after: copy(after) });
    if (result.length % 256 === 0) yield;
  }
  return result;
}

function small(changes: Changes): boolean {
  if (changes.length > 512) return false;
  let units = 0;
  for (const { path } of changes) units += path.length;
  return units <= 32 * 1024;
}

// One reader per runtime or saved source. A hit still verifies the snapshot
// and both manifests through EOF. Only the comparison survives. A
// collected weak result is a miss and goes through the ordinary read.
export class ChangeQueries {
  private readonly directory: string;
  private last?: Comparison | null;

  constructor(directory: string) {
    this.directory = directory;
  }

  close(): void {
    // Reads started before shutdown can still finish.
    this.last = null;
  }

  private async read(files: ArtifactRef[]): Promise<Changes> {
    const [before, after] = await mapFileBatch(files, async (file) => {
      const bytes = await verifyArtifactBytes(this.directory, file);
      return (await finishReplay(decodeManifest(bytes), 0.5)).entries;
    });
    if (!after) return freezeOwned([]);
    return finishReplay(compare(before, after), 0.5);
  }

  private async load(
    snapshot: ArtifactRef,
    base: ArtifactRef,
    manifest: ArtifactRef,
  ): Promise<Changes> {
    const files =
      base.digest === manifest.digest && base.size === manifest.size ? [base] : [base, manifest];
    const cached = this.last;
    if (
      cached &&
      cached.snapshot.digest === snapshot.digest &&
      cached.snapshot.size === snapshot.size
    ) {
      const previous = cached.result instanceof WeakRef ? cached.result.deref() : cached.result;
      if (previous) {
        await mapFileBatch(files, (file) =>
          verifyArtifactBytes(
            this.directory,
            file,
            file.size < 256 * 1024 ? undefined : { start: 0, end: 0 },
          ),
        );
        // Another query can fail on a file restored before this read began.
        if (Array.isArray(previous)) return previous;
        const shared = await previous.catch(() => undefined);
        if (shared) return shared;
      }
    }
    const result = this.read(files);
    if (this.last !== null) this.last = { snapshot: { ...snapshot }, result };
    let rows: Changes | undefined;
    try {
      rows = await result;
      return rows;
    } finally {
      if (this.last?.result === result) {
        // A promise can retain its caller's async context after settling.
        // Hold one small comparison. A large one is reusable only
        // while its frozen rows are still alive.
        if (!rows) this.last = undefined;
        else this.last.result = small(rows) ? rows : new WeakRef(rows);
      }
    }
  }

  async query(
    assignment: AssignmentRef,
    artifact: ArtifactRef | undefined,
    ownership: "copy" | "frozen" = "copy",
  ): Promise<ChangesQueryResult> {
    const ref = { ...assignment };
    const frozen = ownership === "frozen";
    if (!artifact) {
      const empty: ChangesQueryResult = {
        kind: "changes",
        ref,
        source: "unavailable",
        changes: [],
      };
      return frozen ? freezeOwned(empty) : empty;
    }
    const snapshot = { ...artifact };
    const bytes = await verifyArtifactBytes(this.directory, snapshot);
    const saved = workspaceSnapshotSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (assignmentKey(saved.ref) !== assignmentKey(ref))
      throw new DomainError(
        "context_unavailable",
        "Workspace snapshot belongs to a different assignment",
      );

    const rows = await this.load(snapshot, saved.base, saved.manifest);
    const changes = frozen ? rows : await finishReplay(detached(rows), 0.5);
    const result: ChangesQueryResult = {
      kind: "changes",
      ref,
      source: "snapshot",
      snapshot,
      mode: saved.mode,
      changes,
    };
    if (!frozen) return result;
    Object.freeze(ref);
    Object.freeze(snapshot);
    return Object.freeze(result);
  }
}
