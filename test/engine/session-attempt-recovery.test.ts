import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assignmentKey } from "../../engine/contracts/index.ts";
import { assignmentUsage } from "../../engine/core/usage.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { crash, queueHost } from "./fixtures/session-queue-owner.ts";

for (const boundary of [
  "provider",
  "attempt_outcome",
  "cancelled",
  "session_checkpoint",
  "cleanup_intent",
  "cleanup_effect",
  "cleanup_observed",
  "settled",
  "bash",
] as const)
  test(
    `in-process loss at ${boundary} preserves attempts without relaunching`,
    { timeout: 40_000, skip: boundary === "bash" && process.platform === "win32" },
    async (t) => {
      const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-attempt-")));
      const store = join(directory, "run");
      const calls = async () =>
        (await readFile(join(directory, "calls.jsonl"), "utf8")).trim().split("\n");
      const reopen = () => queueHost(directory, { recovery: true });
      await crash(directory, boundary, t.signal);
      const saved = await openSavedSource(store);
      const before = saved.snapshot().snapshot;
      assert.equal(Object.keys(before.attempts).length, 1);
      const [original] = Object.values(before.attempts);
      const { id, ref } = original.attempt;
      const key = assignmentKey(ref);
      const requests = await calls();
      assert.equal(requests.length, boundary === "bash" ? 2 : 1);
      if (boundary === "bash") {
        assert.match(requests[1], /"text":"shell-ran/);
        assert.match(requests[1], /"isError":false/);
      }
      if (boundary === "attempt_outcome") await crash(directory, "recovered_settlement", t.signal);
      const host = await reopen();
      t.after(() => host.close());
      const { runtime, caller } = host;
      const continuation = {
        requestId: "continue",
        command: {
          kind: "continue",
          worker: ref.worker,
          messageId: "manual",
          text: "deliberately-continue",
        },
      };
      if (boundary === "provider") {
        assert(!original.outcome);
        const [receipt] = await runtime.recover({}, caller);
        assert.equal(receipt.status, "uncertain");
        assert.equal(receipt.attemptId, id);
        assert.equal((await runtime.execute(continuation, caller)).status, "rejected");
        assert.equal((await host.close()).status, "owner_unconfirmed");
        assert.deepEqual(await calls(), requests);
        const stillBlocked = (await openSavedSource(store)).snapshot().snapshot;
        assert.deepEqual(Object.keys(stillBlocked.attempts), [id]);
        assert(!stillBlocked.results[key]);
        await rm(directory, { recursive: true, force: true });
        return;
      }
      assert(original.outcome?.session);
      const wait = await runtime.wait({ targets: [ref] }, caller, AbortSignal.timeout(10_000));
      const after = host.source.snapshot().snapshot;
      assert.equal(wait.status, "settled", JSON.stringify(runtime.diagnostics()));
      assert.deepEqual(Object.keys(after.attempts), [id]);
      assert.deepEqual(after.attempts[id].outcome, original.outcome);
      assert.equal(after.attempts[id].cleanup?.status, "stopped");
      assert.equal(after.attempts[id].cleanup?.ownerEpoch, original.attempt.ownerEpoch);
      assert.deepEqual(after.results[key].result.execution, {
        phase: "ended",
        reason: boundary === "cancelled" ? "cancelled" : "completed",
        cleanup: "confirmed",
      });
      assert.deepEqual(after.results[key].result.usage, assignmentUsage(before, ref));
      assert.deepEqual(after.inbox, before.inbox);
      assert.deepEqual(after.sessions[ref.worker], original.outcome.session);
      assert.equal(Object.keys(after.outbox).length, 1);
      await runtime.recover({ targets: [ref] }, caller);
      const history = await runtime.query({ kind: "events", since: 0 }, caller);
      assert(history.kind === "events");
      const changes = history.events.flatMap((event) =>
        event.kind === "committed" ? [event.transition.kind] : [],
      );
      for (const name of [
        "attempt_started",
        "attempt_outcome",
        "cleanup_observed",
        "session_checkpoint",
        "settled",
      ])
        assert.equal(changes.filter((kind) => kind === name).length, 1, name);
      assert.equal((await host.close()).status, "closed");
      const again = await reopen();
      t.after(() => again.close());
      const replay = again.source.snapshot().snapshot;
      assert.deepEqual(replay.attempts, after.attempts);
      assert.deepEqual(replay.outbox, after.outbox);
      assert.deepEqual(replay.results, after.results);
      assert.deepEqual(await calls(), requests);
      if (boundary === "cancelled") {
        assert(await again.source.canContinue?.(ref));
        const accepted = await again.runtime.execute(continuation, again.caller);
        assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
        assert.deepEqual(accepted.assignments, [{ ...ref, assignment: 2 }]);
        const completed = await again.runtime.wait(
          { targets: accepted.assignments },
          again.caller,
          t.signal,
        );
        assert.equal(completed.status, "settled");
        assert.deepEqual(again.source.snapshot().snapshot.results[key], after.results[key]);
        const resumed = await calls();
        assert.equal(resumed.length, 2);
        assert.match(resumed[1], /assignment-before-loss/);
        assert.match(resumed[1], /deliberately-continue/);
      }
      assert.equal((await again.close()).status, "closed");
      await rm(directory, { recursive: true, force: true });
    },
  );
