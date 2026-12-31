import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  numberedPath,
  processEnrollmentSchema,
  readRecord,
} from "../../engine/backends/process-transport.ts";
import { stopSupervisor } from "../../engine/backends/supervision/index.ts";
import { assignmentKey, digestValue } from "../../engine/contracts/index.ts";
import { openHost, type Host } from "../../engine/host/index.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { readOwner } from "../../engine/storage/owner.ts";
import { deferred } from "./deferred.ts";

async function stopDetached(store: string) {
  const workers = join(store, "workers");
  for (const name of await readdir(workers)) {
    const enrollment = await readRecord(
      join(workers, name, "enrollment.json"),
      processEnrollmentSchema,
    );
    if (enrollment)
      await stopSupervisor(enrollment.supervisor, { graceMs: 100, confirmationMs: 2000 });
  }
}

test(
  "leave running hands a blocked question to the next owner, stops attached work and holds dependents",
  { timeout: 60_000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-handoff-")));
    const agentDir = join(directory, "agent");
    const workspace = join(directory, "workspace");
    const store = join(directory, "run");
    await Promise.all([mkdir(agentDir), mkdir(workspace)]);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    const attached = deferred();
    const faux = fauxProvider({
      provider: "process-fixture",
      models: [{ id: "script", contextWindow: 200_000, maxTokens: 4096 }],
    });
    faux.setResponses([
      async (_context, options) => {
        attached.resolve();
        const signal = options?.signal;
        assert(signal);
        if (!signal.aborted) await once(signal, "abort");
        return fauxAssistantMessage("Stopped", { stopReason: "aborted" });
      },
    ]);
    modelRuntime.registerNativeProvider(faux.provider);
    const open = async (recovery: boolean) =>
      openHost({
        workspace,
        agentDir,
        directory: store,
        run: "handoff",
        recovery,
        parentModel: { provider: "process-fixture", id: "script", thinking: "off" },
        modelRuntime,
        bootstrapModule: fileURLToPath(
          new URL("./fixtures/rewrite-process-provider.ts", import.meta.url),
        ),
        config: { run: { codemode: false } },
      });
    const first = await open(false);
    let second: Host | undefined;
    let workerDirectory: string | undefined;
    let verified = false;
    t.after(async () => {
      if (!verified && workerDirectory) await stopDetached(store);
      await second?.close();
      await first.close();
      if (verified) await rm(directory, { recursive: true, force: true, maxRetries: 10 });
      else t.diagnostic("Retained handoff fixture at " + directory);
    });
    const turns = async () =>
      (await readFile(join(agentDir, "turns.jsonl"), "utf8")).trim().split("\n");
    const receipt = await first.runtime.execute(
      {
        requestId: "start",
        command: {
          kind: "launch",
          workers: [
            { id: "blocked", agent: "scout", backend: "process", task: "ask-decision" },
            { id: "local", agent: "scout", backend: "in-process", task: "wait for stop" },
            { id: "later", agent: "scout", backend: "process", task: "held", after: ["blocked"] },
          ],
        },
      },
      first.caller,
    );
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    const [blocked, local, later] = receipt.assignments;
    await attached.promise;
    const question = async (host: Host) =>
      host.runtime.wait(
        { targets: [blocked], includeDecisions: "blocking" },
        host.caller,
        t.signal,
      );
    const pending = await question(first);
    assert.equal(pending.status, "decision_requested", JSON.stringify(first.runtime.diagnostics()));
    const decisionId = pending.decisions?.[0].decisionId;
    assert(decisionId);
    const before = first.source.snapshot();
    const attempt = Object.values(before.snapshot.attempts).find(
      (entry) => entry.attempt.ref.worker === blocked.worker,
    );
    assert(attempt?.identity);
    workerDirectory = join(store, "workers", digestValue(attempt.attempt.id));
    const plan = first.leavePlan?.();
    assert(plan && first.leaveRunning);
    assert.deepEqual(plan.keep, [blocked]);
    assert.deepEqual(plan.stop, [local]);
    assert.equal(plan.queued, 1);
    assert.equal(plan.ownerEpoch, before.ownerEpoch);
    await assert.rejects(first.leaveRunning({ ...plan, ownerEpoch: "stale" }));
    assert.equal((await readOwner(store))?.epoch, before.ownerEpoch);
    assert.equal((await first.leaveRunning(plan)).status, "closed");
    assert.equal(await readOwner(store), undefined);
    const saved = (await openSavedSource(store)).snapshot().snapshot;
    assert.equal(saved.assignments[assignmentKey(blocked)].execution.phase, "running");
    assert.equal(saved.assignments[assignmentKey(later)].execution.phase, "queued");
    assert.deepEqual(saved.results[assignmentKey(local)].result.execution, {
      phase: "ended",
      reason: "cancelled",
      cleanup: "confirmed",
    });
    assert.equal(saved.messages[decisionId].answer, undefined);
    assert.equal((await turns()).length, 1);
    await assert.rejects(readFile(numberedPath(workerDirectory, "child-replies", 1)), {
      code: "ENOENT",
    });
    second = await open(true);
    const { caller, runtime } = second;
    const resumed = second.source.snapshot();
    assert.notEqual(resumed.ownerEpoch, before.ownerEpoch);
    assert.deepEqual(resumed.snapshot.attempts[attempt.attempt.id].identity, attempt.identity);
    assert.deepEqual(resumed.snapshot.workers, before.snapshot.workers);
    assert.deepEqual((await question(second)).decisions, pending.decisions);
    const answer = {
      requestId: "answer",
      command: { kind: "answer_decisions", answers: [{ decisionId, text: "only-once" }] },
    };
    const accepted = await runtime.execute(answer, caller);
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    assert.deepEqual(await runtime.execute(answer, caller), accepted);
    const done = await runtime.wait({ targets: [blocked] }, caller, t.signal);
    assert.equal(done.status, "settled", JSON.stringify(runtime.diagnostics()));
    assert.deepEqual(done.results[0].execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    const status = await runtime.query({ kind: "status" }, caller);
    assert(status.kind === "status" && status.dispatchHeld);
    assert.deepEqual(Object.keys(status.state.messages), [decisionId]);
    assert.equal(status.state.assignments[assignmentKey(later)].execution.phase, "queued");
    const calls = await turns();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].match(/"toolName":"pinata_message"/g)?.length, 1);
    assert.match(calls[1], /"answer":"only-once"/);
    await runtime.recover({ resumeQueued: true }, caller);
    const finished = await runtime.wait({ targets: [later] }, caller, t.signal);
    assert.equal(finished.status, "settled");
    assert.deepEqual(finished.results[0].execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.equal((await turns()).length, 3);
    assert.equal(faux.state.callCount, 1);
    assert.equal((await second.close()).status, "closed");
    assert.equal(await readOwner(store), undefined);
    verified = true;
  },
);
