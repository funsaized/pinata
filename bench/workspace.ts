// Fresh, disposable Git repositories only. Measure each production operation,
// including its own helper cleanup. No worker or provider runs in this probe.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { ApplicationStore } from "../engine/application/index.ts";
import { processArtifacts } from "../engine/backends/process-transport.ts";
import {
  assignmentKey,
  canonicalJson,
  configSchema,
  definitionSchema,
  workspacePlanSchema,
  type CleanupReceipt,
  type WorkspaceRequest,
} from "../engine/contracts/index.ts";
import { worktreePreviews } from "../engine/host/patch.ts";
import { DurableStore } from "../engine/storage/store.ts";
import { WorkspaceLayer } from "../engine/workspace/index.ts";
import { uiState, UiSource } from "../test/engine/rewrite-ui-fixture.ts";

const directory = resolve(process.argv[2]);
const count = Number(process.argv[3] ?? 1000);
const basis = process.argv[4] ?? "dirty";
const withSetup = process.argv[5] === "setup";
const port = process.argv[6] ?? "process";
assert(Number.isSafeInteger(count) && count >= 8);
assert(basis === "dirty" || basis === "committed");
assert(port === "process" || port === "durable");
await mkdir(directory);
const root = join(await realpath(directory), "repo");
const storeDirectory = join(directory, "store");
await mkdir(root);
await mkdir(storeDirectory);
const files = Array.from({ length: count }, (_, i) => `src/file-${String(i).padStart(8, "0")}.ts`);
const original = (i: number) => `export const value = ${i};\n`;
await mkdir(join(root, "src"));
for (let i = 0; i < count; i += 64) {
  await Promise.all(
    files.slice(i, i + 64).map((path, j) => writeFile(join(root, path), original(i + j))),
  );
}
await writeFile(join(root, ".worktreeinclude"), "ignored-local.txt\n");
await writeFile(join(root, ".gitignore"), "ignored-local.txt\nexcluded.txt\n");
await writeFile(join(root, "ignored-local.txt"), "included fixture\n");
await writeFile(join(root, "excluded.txt"), "not selected\n");
if (process.platform !== "win32") await symlink(files[1], join(root, "link"));
const git = async (...args: string[]) =>
  (
    await promisify(execFile)("git", ["-C", root, "-c", "core.autocrlf=false", ...args])
  ).stdout.trim();
await git("init", "-q");
await git("add", "-A");
await git(
  "-c",
  "user.name=Benchmark",
  "-c",
  "user.email=bench@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "-qm",
  "Fixture",
);
const head = await git("rev-parse", "HEAD");
const index = await readFile(join(root, ".git", "index"));
await writeFile(join(root, files[1]), "unrelated user edit\n");
await writeFile(join(root, "untracked.txt"), "untracked\n");
const state = uiState(1);
const { ref } = Object.values(state.assignments)[0];
const owner =
  port === "durable"
    ? await measure("ownerOpen", () =>
        DurableStore.open({
          directory: storeDirectory,
          manifest: {
            schemaVersion: 1,
            run: ref.run,
            store: storeDirectory,
            workspace: root,
            createdAt: new Date().toISOString(),
          },
        }),
      )
    : undefined;
const artifacts = owner
  ? {
      put: (bytes: Uint8Array) => owner.putArtifact(bytes),
      read: owner.readArtifact.bind(owner),
    }
  : processArtifacts(storeDirectory);
const worker = state.workers[ref.worker];
worker.definition = await artifacts.put(
  Buffer.from(
    canonicalJson(
      definitionSchema.parse({
        schemaVersion: 1,
        name: worker.agent,
        handoffDescription: "Workspace benchmark",
        instructions: "Inspect local files.",
      }),
    ),
  ),
);
worker.config = await artifacts.put(
  Buffer.from(
    canonicalJson(
      configSchema.parse({
        setup: withSetup ? `node -e "require('node:fs').accessSync('ignored-local.txt')"` : false,
      }),
    ),
  ),
);
if (withSetup) worker.grants.tools.push(process.platform === "win32" ? "powershell" : "bash");
const signal = new AbortController().signal;
const layer = new WorkspaceLayer({ root, storeDirectory, includeUncommitted: basis === "dirty" });
const ownerEpoch = "benchmark";
const cleanup: CleanupReceipt = {
  status: "stopped",
  ownerEpoch,
  identities: [],
  evidence: [await artifacts.put(Buffer.from("No backend started"))],
};
async function measure<T>(phase: string, operation: () => Promise<T>): Promise<T> {
  const cpu = process.cpuUsage();
  const start = performance.now();
  const result = await operation();
  const elapsedMs = performance.now() - start;
  const used = process.cpuUsage(cpu);
  console.log(
    JSON.stringify({
      count,
      basis,
      withSetup,
      port,
      phase,
      elapsedMs,
      cpuMs: (used.user + used.system) / 1000,
      peakRssKiB: process.resourceUsage().maxRSS,
    }),
  );
  return result;
}
const freeze = (id: string, mode: "shared" | "worktree") =>
  layer.freeze({ run: ref.run, worker: id, mode }, artifacts, signal);
const shared = await measure("sharedFreeze", () => freeze("shared", "shared"));
const sharedRef = { ...ref, worker: "shared" };
const request: WorkspaceRequest = { worker, ref, ownerEpoch, artifacts, inputs: [] };
const direct = await measure("sharedPrepare", () =>
  layer.prepare(
    { ...request, ref: sharedRef, worker: { ...worker, id: "shared", workspacePlan: shared } },
    signal,
  ),
);
assert.equal(direct.cwd, root);
await layer.release({ ref: sharedRef, prepared: direct, cleanup, artifacts });
worker.workspace = "worktree";
worker.workspacePlan = await measure("freeze", () => freeze(worker.id, "worktree"));
const other = await measure("secondFreeze", () => freeze("other", "worktree"));
const otherPlan = workspacePlanSchema.parse(
  JSON.parse(Buffer.from(await artifacts.read(other)).toString("utf8")),
);
const prepared = await measure("prepare", () => layer.prepare(request, signal));
const { worktree } = prepared;
assert(worktree);
assert.notEqual(prepared.cwd, otherPlan.destination);
assert.equal(
  await readFile(join(prepared.cwd, files[1]), "utf8"),
  basis === "dirty" ? "unrelated user edit\n" : original(1),
);
assert.equal(await readFile(join(prepared.cwd, "ignored-local.txt"), "utf8"), "included fixture\n");
await assert.rejects(readFile(join(prepared.cwd, "excluded.txt")), { code: "ENOENT" });
await measure("release", () => layer.release({ ref, prepared, cleanup, artifacts }));
const follow = { ...ref, assignment: 2 };
const resumed = await measure("resume", () => layer.prepare({ ...request, ref: follow }, signal));
assert.deepEqual(resumed.worktree, worktree);
await layer.release({ ref: follow, prepared: resumed, cleanup, artifacts });
state.results[assignmentKey(ref)] = {
  artifact: worktree.plan,
  result: {
    ref,
    summary: "Review",
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
    artifacts: [],
    worktree,
    usage: { complete: true, expectedAttempts: [], observations: [] },
  },
};
const previews = worktreePreviews(new UiSource(state), storeDirectory);
const selected = join(prepared.cwd, files[0]);
const edited = "export const value = 2;\n";
const isolatedIndex = await readFile(join(worktree.gitDirectory, "index"));
try {
  await writeFile(selected, original(1));
  const version = await stat(selected);
  const first = await measure("preview", () => previews.inspect(ref, signal));
  assert(first.includes("+" + original(1)));
  await writeFile(selected, edited);
  await utimes(selected, version.atime, version.mtime);
  const next = await measure("changedPreview", () => previews.inspect(ref, signal));
  assert(next.includes("+" + edited));
  assert(!next.includes("unrelated user edit"));
} finally {
  await previews.close();
}
const store = await measure("open", () => ApplicationStore.open({ destination: root, artifacts }));
try {
  const operationId = "selected";
  const applied = await measure("apply", () =>
    store.applyWorktree({ ref, worktree, operationId, signal }),
  );
  assert.equal(applied.status, "applied");
  assert.equal(await readFile(join(root, files[0]), "utf8"), edited);
  const retry = await measure("retry", () =>
    store.applyWorktree({ ref, worktree, operationId, signal }),
  );
  assert.equal(retry.status, "already_recorded");
  await measure("rollback", () => store.rollback(operationId));
  assert.equal(await readFile(join(root, files[0]), "utf8"), original(0));
  assert.equal(await readFile(join(root, files[1]), "utf8"), "unrelated user edit\n");
} finally {
  assert.equal((await measure("close", () => store.close())).status, "stopped");
}
assert.deepEqual(await readFile(join(worktree.gitDirectory, "index")), isolatedIndex);
assert.deepEqual(await readFile(join(root, ".git", "index")), index);
assert.equal(await git("rev-parse", "HEAD"), head);
if (owner) await measure("ownerClose", () => owner.close());
console.log(JSON.stringify({ passed: true, count, basis, withSetup, port }));
