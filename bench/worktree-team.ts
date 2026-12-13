// Accept an isolated team behind a busy shared worker. Charge host open,
// command latency, exact retry, a new command after an edit, and all cleanup.
// The finish variant also materializes and runs every accepted worker.
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, stat, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { workspacePlanSchema } from "../engine/contracts/index.ts";
import { openHost } from "../engine/host/index.ts";
import { inspectStore, verifyArtifact } from "../engine/storage/journal.ts";
import { prepareFixture } from "./engine.ts";
import { retainedBytes } from "./metrics.ts";

const [location, size = "8", outcome = "cancel", basis = "dirty"] = process.argv.slice(2);
const workers = Number(size);
assert(Number.isSafeInteger(workers) && workers > 0);
assert(outcome === "finish" || outcome === "cancel");
assert(basis === "dirty" || basis === "committed");
await mkdir(resolve(location));
const directory = await realpath(location);
const phases: Record<string, { ms: number; cpuMs: number }> = {};
async function measure<T>(phase: string, operation: () => Promise<T>): Promise<T> {
  const before = performance.now(),
    cpu = process.cpuUsage();
  const result = await operation();
  const used = process.cpuUsage(cpu);
  phases[phase] = { ms: performance.now() - before, cpuMs: (used.user + used.system) / 1000 };
  return result;
}

const { repository, agentDir, definitions } = await measure("fixture", () =>
  prepareFixture(directory),
);
const dirty = join(repository, "src", "module-0.ts");
const original = await readFile(dirty, "utf8");
const index = join(repository, ".git", "index");
const oldIndex = await readFile(index);
await writeFile(dirty, "first user edit\n");
const version = await stat(dirty);
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: join(agentDir, "models.json"),
  allowModelNetwork: false,
  refreshOnCreate: false,
});
const provider = fauxProvider({ provider: "acceptance", models: [{ id: "scripted" }] });
let entered = () => {};
let release = () => {};
const ready = new Promise<void>((resolve) => {
  entered = resolve;
});
const held = new Promise<void>((resolve) => {
  release = resolve;
});
let calls = 0;
provider.setResponses([
  async () => {
    calls++;
    entered();
    await held;
    return fauxAssistantMessage("Ready.");
  },
  ...Array.from({ length: workers + 1 }, () => () => {
    calls++;
    return fauxAssistantMessage("Inspected.");
  }),
]);
modelRuntime.registerNativeProvider(provider.provider);
const host = await measure("open", () =>
  openHost({
    workspace: repository,
    directory: join(directory, "run"),
    agentDir,
    definitionDirectories: [definitions],
    modelRuntime,
    config: {
      run: {
        backend: "in-process",
        includeUncommitted: basis === "dirty",
        setup: false,
        models: { default: { provider: "acceptance", id: "scripted", thinking: "off" } },
        execution: { maxConcurrent: 1 },
      },
    },
  }),
);
const { runtime, caller } = host;
const isolated = (id: string) => ({
  id,
  agent: "scout",
  task: "Inspect the checkout.",
  workspace: "worktree",
});
const group = Array.from({ length: workers }, (_, i) => isolated("isolated-" + i));
const late = isolated("after-edit");
const command = { requestId: "team", command: { kind: "add", workers: group } };
const bases = new Set<string>();
const destinations = new Map<string, string>();
const trees = new Set<string>();
let revision = 0;
try {
  await measure("busy", async () => {
    const receipt = await runtime.execute(
      {
        requestId: "create",
        command: { kind: "create", workers: [{ id: "gate", agent: "scout", task: "Read." }] },
      },
      caller,
    );
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    await Promise.race([
      ready,
      runtime.wait({}, caller).then((result) => {
        throw new Error(JSON.stringify(result));
      }),
    ]);
  });
  const accepted = await measure("accept", () => runtime.execute(command, caller));
  assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
  await writeFile(dirty, "other user edit\n");
  await utimes(dirty, version.atime, version.mtime);
  const retry = await measure("retry", () => runtime.execute(command, caller));
  assert.deepEqual(retry, accepted);
  const added = await measure("later", () =>
    runtime.execute({ requestId: "later", command: { kind: "add", workers: [late] } }, caller),
  );
  assert.equal(added.status, "accepted", JSON.stringify(added));
  const state = host.source.snapshot().snapshot;
  assert.equal(Object.keys(state.workers).length, workers + 2);
  for (const request of [...group, late]) {
    const ref = state.workers[request.id].workspacePlan;
    assert(ref);
    const plan = workspacePlanSchema.parse(
      JSON.parse((await verifyArtifact(host.directory, ref)).toString("utf8")),
    );
    assert.equal(plan.mode, "worktree");
    assert.equal(plan.worker, request.id);
    assert(plan.base && plan.baseTree);
    if (request === late) assert.equal(trees.has(plan.baseTree), basis === "committed");
    else {
      bases.add(plan.base.digest);
      trees.add(plan.baseTree);
    }
    destinations.set(request.id, plan.destination);
  }
  assert.equal(trees.size, 1);
  assert.equal(new Set(destinations.values()).size, workers + 1);
  assert.equal(calls, 1);
  await measure("dispatch", async () => {
    const receipt = await runtime.execute(
      {
        requestId: "dispatch",
        command:
          outcome === "cancel"
            ? { kind: "cancel", scope: "run" }
            : { kind: "capacity", maxConcurrent: 2 },
      },
      caller,
    );
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
  });
  await measure("settle", async () => {
    release();
    const done = await runtime.wait({}, caller);
    assert(done.status === "settled" || done.status === "nothing_pending");
  });
  const results = Object.values(host.source.snapshot().snapshot.results);
  assert.equal(results.length, workers + 2);
  for (const { result } of results) {
    const { execution, ref } = result;
    assert(
      execution.phase === "ended" && execution.cleanup === "confirmed",
      JSON.stringify(execution),
    );
    assert.equal(
      execution.reason,
      outcome === "finish" ? "completed" : "cancelled",
      result.summary,
    );
    if (outcome === "finish" && ref.worker !== "gate") {
      assert(result.worktree);
      assert.equal(result.worktree.path, destinations.get(ref.worker));
      const expected = ref.worker === late.id ? "other user edit\n" : "first user edit\n";
      assert.equal(
        await readFile(join(result.worktree.path, "src", "module-0.ts"), "utf8"),
        basis === "dirty" ? expected : original,
      );
    }
  }
  assert.equal(calls, outcome === "cancel" ? 1 : workers + 2);
} finally {
  release();
  const closed = await measure("close", () => host.close());
  assert.equal(closed.status, "closed");
  revision = closed.revision;
}
assert.equal(await readFile(dirty, "utf8"), "other user edit\n");
assert.deepEqual(await readFile(index), oldIndex);
const inspected = await measure("inspect", () => inspectStore(host.directory));
assert.equal(inspected.frames.length, revision);
assert(!inspected.owner && !inspected.tail.length);
console.log(
  JSON.stringify({
    workers,
    outcome,
    basis,
    phases,
    calls,
    revision,
    baseArtifacts: bases.size,
    destinations: destinations.size,
    retained: await retainedBytes(host.directory),
    peakRssKiB: process.resourceUsage().maxRSS,
  }),
);
