import type { Dirent } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DomainError, manifestSchema } from "../contracts/index.ts";
import { fileBatches } from "../storage/file-batches.ts";
import { isMissing } from "../storage/io.ts";
import { discoverWorkspaceStore } from "../workspace/location.ts";
import { openSavedSource } from "./saved.ts";
import type { RuntimeSource } from "./runtime.ts";

export type ProjectRun = {
  run: string;
  directory: string;
  workspace: string;
  createdAt?: string;
  live: boolean;
  control: boolean;
  summary?: { workers: number; assignments: number; unfinished: number };
};
export type ProjectRunList = { runs: ProjectRun[]; skipped: number };
export type ProjectRunCatalog = {
  workspace: string;
  list(): Promise<ProjectRunList>;
  open(run: ProjectRun): Promise<RuntimeSource>;
};

type DatedRun = { run: ProjectRun; time: number };

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// Bound custom stores can lack creation times. Compare instants, since
// manifest offsets can differ, then break ties independently of locale.
function created(run: ProjectRun): number {
  return run.createdAt ? Date.parse(run.createdAt) : -Infinity;
}

export function newestFirst(
  left: ProjectRun,
  right: ProjectRun,
  leftTime = created(left),
  rightTime = created(right),
): number {
  return (
    rightTime - leftTime ||
    compareText(left.run, right.run) ||
    compareText(left.directory, right.directory)
  );
}

function summarize(source: RuntimeSource): ProjectRun["summary"] {
  let state;
  try {
    state = source.snapshot().snapshot;
  } catch {
    // A disconnected source can still supply its identity and capabilities.
    return undefined;
  }
  const assignments = Object.values(state.assignments);
  return {
    workers: Object.keys(state.workers).length,
    assignments: assignments.length,
    unfinished: assignments.filter(
      ({ execution }) => execution.phase !== "ended" || execution.cleanup !== "confirmed",
    ).length,
  };
}

async function projectIdentity(workspace: string): Promise<string> {
  const location = await discoverWorkspaceStore(workspace);
  return location.commonDirectory ?? location.root;
}

async function readManifest(directory: string): Promise<ProjectRun | undefined> {
  const canonical = await realpath(directory);
  const saved = manifestSchema.parse(
    JSON.parse(await readFile(join(canonical, "run.json"), "utf8")),
  );
  if ((await realpath(saved.store)) !== canonical) return undefined;
  return {
    run: saved.run,
    workspace: saved.workspace,
    directory: canonical,
    createdAt: saved.createdAt,
    live: false,
    control: false,
  };
}

// Discovery reads only this project's store and explicitly bound sources. It
// never opens an owning host, scans global sessions or grants control.
export function projectRuns(
  workspace: string,
  sources: () => readonly RuntimeSource[],
): ProjectRunCatalog {
  const opened = new Map<string, RuntimeSource>();
  return {
    workspace,
    async list() {
      const location = await discoverWorkspaceStore(workspace);
      const identity = location.commonDirectory ?? location.root;
      const runs = new Map<string, DatedRun>();
      let skipped = 0;
      let entries: Dirent[] = [];
      try {
        entries = await readdir(location.store, { withFileTypes: true });
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      // Each store must name its actual directory. Recheck project membership
      // once per distinct workspace after reading this list. Opening a run
      // always checks the current manifest and Git pointers again.
      const groups = new Map<string, DatedRun[]>();
      for (const batch of fileBatches(entries, { maxFiles: 8 })) {
        const folders = batch.filter((entry) => entry.isDirectory());
        const manifests = await Promise.allSettled(
          folders.map((entry) => readManifest(join(location.store, entry.name))),
        );
        for (const manifest of manifests) {
          if (manifest.status === "rejected") skipped++;
          else if (manifest.value) {
            const run = manifest.value;
            const dated = { run, time: created(run) };
            const group = groups.get(run.workspace);
            if (group) group.push(dated);
            else groups.set(run.workspace, [dated]);
          }
        }
      }
      for (const batch of fileBatches(groups, { maxFiles: 8 })) {
        const checks = await Promise.allSettled(batch.map(([path]) => projectIdentity(path)));
        for (const [index, check] of checks.entries()) {
          const [, group] = batch[index];
          if (check.status === "rejected") skipped += group.length;
          else if (check.value === identity) {
            for (const dated of group) runs.set(dated.run.directory, dated);
          }
        }
      }
      for (const source of sources()) {
        if (!source.location) continue;
        try {
          if ((await projectIdentity(source.location.workspace)) !== identity) continue;
          const directory = await realpath(source.location.directory);
          const run = {
            ...runs.get(directory)?.run,
            run: source.run,
            workspace: source.location.workspace,
            directory,
            summary: summarize(source),
            live: source.capabilities.live,
            control: source.capabilities.control,
          };
          runs.set(directory, { run, time: created(run) });
        } catch {
          skipped++;
        }
      }
      const ranked = [...runs.values()];
      ranked.sort(
        (a, b) =>
          Number(b.run.live) - Number(a.run.live) || newestFirst(a.run, b.run, a.time, b.time),
      );
      return { runs: ranked.map(({ run }) => run), skipped };
    },
    async open(run) {
      const identity = await projectIdentity(workspace);
      const directory = await realpath(run.directory);
      for (const source of sources()) {
        if (
          source.location &&
          source.run === run.run &&
          (await realpath(source.location.directory)) === directory &&
          (await projectIdentity(source.location.workspace)) === identity
        )
          return source;
      }
      const checked = await readManifest(directory);
      if (
        !checked ||
        (await projectIdentity(checked.workspace)) !== identity ||
        checked.run !== run.run
      )
        throw new DomainError("conflict", "This run no longer belongs to the selected project");
      const existing = opened.get(directory);
      if (existing) return existing;
      const source = await openSavedSource(directory);
      opened.set(directory, source);
      return source;
    },
  };
}
