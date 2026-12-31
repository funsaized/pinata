import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  numberedPath,
  processEnrollmentSchema,
  readRecord,
} from "../../engine/backends/process-transport.ts";
import { stopSupervisor } from "../../engine/backends/supervision/index.ts";
import { assignmentKey, digestValue } from "../../engine/contracts/index.ts";
import { readOptional } from "../../engine/storage/io.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { openChildRecoveryHost, prepareChildRecovery } from "./fixtures/rewrite-child-owner.ts";

test(
  "a detached parent can request a child and keep its child wait across a second handoff",
  { timeout: 60_000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-nested-handoff-")));
    await prepareChildRecovery(directory);
    let host = await openChildRecoveryHost(directory);
    const store = host.directory;
    const run = host.caller.run;
    const agent = join(directory, "agent");
    const turns = async () =>
      (await readFile(join(agent, "child-turns.jsonl"), "utf8")).trim().split("\n");
    const pause = () => delay(20, undefined, { signal: t.signal });
    let worker: string | undefined;
    let verified = false;
    t.after(async () => {
      await host.close();
      if (verified) await rm(directory, { recursive: true, force: true, maxRetries: 10 });
      else {
        if (worker) {
          const enrollment = await readRecord(
            join(worker, "enrollment.json"),
            processEnrollmentSchema,
          );
          if (enrollment) await stopSupervisor(enrollment.supervisor);
        }
        t.diagnostic("Retained nested handoff evidence at " + directory);
      }
    });
    const receipt = await host.runtime.execute(
      {
        requestId: "start",
        command: { kind: "launch", workers: [{ agent: "parent", task: "handoff-fixture" }] },
      },
      host.caller,
    );
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    const [parent] = receipt.assignments;
    const leave = async (queued: number) => {
      const plan = host.leavePlan?.();
      assert(plan && host.leaveRunning);
      assert.deepEqual(plan.keep, [parent]);
      assert.equal(plan.queued, queued);
      assert.equal((await host.leaveRunning(plan)).status, "closed");
    };
    while (!host.leavePlan?.() || !(await readOptional(join(agent, "child-turns.jsonl"))))
      await pause();
    const [original] = Object.values(host.source.snapshot().snapshot.attempts);
    worker = join(store, "workers", digestValue(original.attempt.id));
    await leave(0);
    await writeFile(join(agent, "allow-child"), "");
    const parentDirectory = worker;
    const request = (ordinal: number) => numberedPath(parentDirectory, "child-requests", ordinal);
    while (!(await readOptional(request(1)))) await pause();
    const saved = (await openSavedSource(store)).snapshot().snapshot;
    assert.deepEqual(Object.keys(saved.workers), ["parent"]);
    assert.equal((await turns()).length, 1);
    host = await openChildRecoveryHost(directory, run);
    while (!(await readOptional(request(2)))) await pause();
    const queued = host.source.snapshot().snapshot;
    const leaf = { run, worker: "leaf", assignment: 1 };
    assert.deepEqual(queued.workers.leaf.parentAssignment, parent);
    assert.equal(queued.assignments[assignmentKey(leaf)].execution.phase, "queued");
    assert.equal((await turns()).length, 2);
    await leave(1);
    assert.equal(await readOptional(numberedPath(worker, "child-replies", 2)), undefined);
    host = await openChildRecoveryHost(directory, run);
    assert.equal(host.runtime.dispatchHeld(), true);
    assert.equal((await turns()).length, 2);
    await host.runtime.recover({ resumeQueued: true }, host.caller);
    const done = await host.runtime.wait({ targets: [parent, leaf] }, host.caller, t.signal);
    assert.equal(done.status, "settled", JSON.stringify(host.runtime.diagnostics()));
    assert.deepEqual(
      Object.fromEntries(done.results.map((result) => [result.ref.worker, result.summary])),
      { parent: "parent-completed", leaf: "child-completed" },
    );
    const final = host.source.snapshot().snapshot;
    assert.deepEqual(final.attempts[original.attempt.id].identity, original.identity);
    assert.equal(Object.keys(final.attempts).length, 2);
    assert.deepEqual(final.receipts, queued.receipts);
    const calls = await turns();
    assert.equal(calls.length, 4);
    assert.match(calls[3], /child-completed/);
    assert.equal((await host.close()).status, "closed");
    verified = true;
  },
);
