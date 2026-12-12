// Create once on a fresh repository. Run saved and owner reads in fresh hosts.
// Mixed sessions add one assignment with 40 responses per 100 revisions.
// Long sessions hold one attempt open. Fixed sessions vary only the journal
// length after one completed assignment.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  assignmentKey,
  canonicalJson,
  commandEnvelopeSchema,
  digestValue,
  frozenWorkerSchema,
  transitionArtifacts,
  type AssignmentResult,
  type BackendOutcome,
  type CallerAuthority,
  type Transition,
} from "../engine/contracts/index.ts";
import { prepareCommand } from "../engine/core/accept.ts";
import { initialState, reduce } from "../engine/core/state.ts";
import { assignmentUsage } from "../engine/core/usage.ts";
import { Runtime } from "../engine/runtime/index.ts";
import { openSavedSource } from "../engine/sources/saved.ts";
import { projectRuns } from "../engine/sources/project.ts";
import { DurableStore, type AppendRequest } from "../engine/storage/store.ts";

const [mode, location, countText, shape = "mixed"] = process.argv.slice(2);
const workspace = resolve(location);
const count = Number(countText);
assert(Number.isSafeInteger(count) && count >= 100 && count % 100 === 0);
assert(shape === "mixed" || shape === "fixed" || shape === "long");
const turns = shape === "long" ? (count - 20) / 2 : 40;
const workers = shape === "mixed" ? count / 100 : 1;
const run = `retained-${shape}-${count}`;
const directory = join(workspace, ".git", "pinata", "runs", run);
const ref = { run, worker: "worker-0", assignment: 1 };
const caller: CallerAuthority = {
  id: "fixture",
  run,
  kind: "coordinator",
  grants: {
    tools: ["read"],
    access: "read",
    workspaces: ["shared"],
    inheritContext: false,
    memory: { scope: "none", access: "read" },
    delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
  },
};

async function create() {
  await mkdir(workspace);
  await promisify(execFile)("git", ["init", "-q", workspace]);
  await mkdir(directory, { recursive: true });
  const store = await DurableStore.open({
    directory,
    manifest: {
      schemaVersion: 1,
      run,
      workspace: await realpath(workspace),
      store: await realpath(directory),
      createdAt: "2026-12-01T00:00:00Z",
    },
  });
  try {
    let state = initialState(run);
    const pending: AppendRequest[] = [];
    const save = (value: unknown) => store.putArtifact(Buffer.from(canonicalJson(value)));
    function record(transition: Transition) {
      const id =
        transition.kind === "accepted" ? transition.requestId : "history-" + state.revision;
      const payloadDigest =
        transition.kind === "accepted" ? transition.payloadDigest : digestValue(transition);
      state = reduce(state, transition, state.revision + 1);
      pending.push({
        requestId: id,
        transition,
        payloadDigest,
        artifacts: transitionArtifacts(transition),
      });
    }
    const definition = await save("Scripted history");
    const tasks = Array.from({ length: workers }, (_, i) => ({
      id: "worker-" + i,
      agent: "fixture",
      task: "Inspect " + i,
    }));
    const resolved = tasks.map(({ id, agent }) =>
      frozenWorkerSchema.parse({
        id,
        agent,
        definition,
        tools: ["read"],
        access: "read",
        workspace: "shared",
        backend: "in-process",
        lifetime: "attached",
        grants: caller.grants,
        fallbacks: [],
      }),
    );
    const request = commandEnvelopeSchema.parse({
      requestId: "start",
      command: { kind: "create", workers: tasks },
    });
    record(prepareCommand(state, request, caller, { workers: resolved }));
    for (const { id } of tasks) {
      const ref = { run, worker: id, assignment: 1 };
      const attemptId = assignmentKey(ref) + "/attempt/1";
      const ownerEpoch = "scripted";
      const identity = { id: "session-" + id, kind: "in-process" as const, ownerEpoch };
      const evidence = await save(identity);
      record({ kind: "assignment_state", ref, execution: { phase: "preparing" } });
      record({
        kind: "attempt_started",
        attempt: { id: attemptId, ref, ordinal: 1, backend: "in-process", ownerEpoch },
      });
      record({
        kind: "effect_intent",
        effect: { kind: "prepare", ref, id: attemptId + "/prepare" },
      });
      record({
        kind: "workspace_prepared",
        attemptId,
        prepared: { cwd: workspace, identity: id, artifacts: [] },
      });
      record({ kind: "effect_observed", effectId: attemptId + "/prepare", status: "completed" });
      record({ kind: "effect_intent", effect: { kind: "launch", ref, id: attemptId + "/launch" } });
      record({ kind: "backend_enrolled", attemptId, identity, evidence: [evidence] });
      record({ kind: "effect_observed", effectId: attemptId + "/launch", status: "completed" });
      record({ kind: "assignment_state", ref, execution: { phase: "running" } });
      for (let turn = 0; turn < turns; turn++) {
        const responseId = "turn-" + turn;
        record({ kind: "response_observed", attemptId, responseId, status: "started" });
        record({ kind: "response_observed", attemptId, responseId, status: "completed" });
      }
      const outcome: BackendOutcome = {
        reason: "completed",
        summary: "Inspected " + id,
        artifacts: [],
        usage: {
          expectedAttempts: [attemptId],
          complete: true,
          observations: [
            {
              attempt: attemptId,
              kind: "attempt_total",
              source: "script",
              usage: { input: turns, output: turns, cacheRead: 0, cacheWrite: 0, cost: 0 },
            },
          ],
        },
      };
      record({ kind: "attempt_outcome", attemptId, outcome, artifact: await save(outcome) });
      record({ kind: "assignment_state", ref, execution: { phase: "finalizing" } });
      record({
        kind: "effect_intent",
        effect: { kind: "cleanup", ref, id: attemptId + "/cleanup" },
      });
      record({ kind: "effect_observed", effectId: attemptId + "/cleanup", status: "completed" });
      record({
        kind: "cleanup_observed",
        attemptId,
        receipt: { status: "stopped", ownerEpoch, identities: [identity.id], evidence: [evidence] },
      });
      const result: AssignmentResult = {
        ref,
        summary: outcome.summary,
        execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
        artifacts: [],
        usage: assignmentUsage(state, ref),
      };
      const notificationId = `${run}/${id}/1/completed`;
      record({ kind: "settled", result, notificationId, resultArtifact: await save(result) });
      for (const delivery of ["dispatch_intent", "delivered"] as const)
        record({
          kind: "outbox_state",
          notificationId,
          attemptId: "delivery-" + id,
          state: delivery,
        });
      if (pending.length >= 256) await store.appendBatch(pending.splice(0));
    }
    // The fixed-state control holds the result and state size constant.
    while (state.revision < count) {
      record({ kind: "capacity_changed", maxConcurrent: (state.revision % 8) + 1 });
      if (pending.length >= 256) await store.appendBatch(pending.splice(0));
    }
    if (pending.length) await store.appendBatch(pending);
    assert.equal(state.revision, count);
    await store.checkpoint(state);
    console.log(
      JSON.stringify({
        mode,
        workspace,
        directory,
        count,
        workers,
        shape,
        turns,
        digest: digestValue(state),
        bytes: (await stat(join(directory, "journal.jsonl"))).size,
      }),
    );
  } finally {
    await store.close();
  }
}

async function measure<T>(phase: string, operation: () => Promise<T> | T): Promise<T> {
  const before = process.cpuUsage();
  const started = performance.now();
  const value = await operation();
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(before);
  console.log(
    JSON.stringify({
      count,
      workers,
      phase,
      elapsedMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      peakRssKiB: process.resourceUsage().maxRSS,
      heap: process.memoryUsage().heapUsed,
    }),
  );
  return value;
}
const since = count - 10;
if (mode === "create") await create();
else if (mode === "saved") {
  const source = await measure("openSavedSource", () => openSavedSource(directory));
  const query = (input: unknown) => source.request({ method: "query", input });
  const first = await measure("savedStatus", () => query({ kind: "status" }));
  assert(
    first.status === "ok" &&
      first.response.method === "query" &&
      first.response.result.kind === "status",
  );
  assert.equal(first.response.result.state.revision, count);
  const exact = await measure("savedResult", () => query({ kind: "result", ref }));
  assert(
    exact.status === "ok" &&
      exact.response.method === "query" &&
      exact.response.result.kind === "result",
  );
  assert.equal(exact.response.result.result?.summary, "Inspected worker-0");
  const events = await measure("savedTail", () => query({ kind: "events", since }));
  assert(
    events.status === "ok" &&
      events.response.method === "query" &&
      events.response.result.kind === "events",
  );
  assert.equal(events.response.result.events.length, 10);
  const catalog = projectRuns(workspace, () => []);
  const list = await measure("list", () => catalog.list());
  assert.equal(list.runs[0].run, run);
  const reopened = await measure("catalogOpen", () => catalog.open(list.runs[0]));
  await measure("catalogRepeat", () => catalog.open(list.runs[0]));
  let rev = 0;
  await measure("reconnect", async () => {
    const unsubscribe = await reopened.subscribe((event) => {
      if (event.kind === "snapshot") rev = event.revision;
    });
    unsubscribe();
  });
  assert.equal(rev, count);
  console.log(JSON.stringify({ digest: digestValue(first.response.result.state), count }));
} else if (mode === "owner") {
  const runtime = await measure("reopen", () => Runtime.open({ directory }));
  try {
    const current = await measure("ownerStatus", () => runtime.query({ kind: "status" }, caller));
    assert.equal(current.kind, "status");
    await measure("ownerRepeat", () => runtime.query({ kind: "status" }, caller));
    const exact = await measure("ownerResult", () =>
      runtime.query({ kind: "result", ref }, caller),
    );
    assert(exact.kind === "result" && exact.result?.summary === "Inspected worker-0");
    const revisions: number[] = [];
    await measure("ownerTail", () =>
      runtime.subscribe({ since }, caller, (event) => {
        if (event.kind === "committed") revisions.push(event.revision);
      })(),
    );
    assert.deepEqual(
      revisions,
      Array.from({ length: 10 }, (_, i) => since + i + 1),
    );
    console.log(JSON.stringify({ digest: digestValue(current.state), count }));
  } finally {
    assert.equal((await measure("ownerClose", () => runtime.close())).status, "closed");
  }
} else throw new Error("Expected create, saved or owner");
