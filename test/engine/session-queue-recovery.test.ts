import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readyAssignments } from "../../engine/core/readiness.ts";
import { Runtime } from "../../engine/runtime/index.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { readOwner } from "../../engine/storage/owner.ts";
import { queueHost } from "./fixtures/session-queue-owner.ts";

async function crash(directory: string, mode: "launch" | "reopen", signal: AbortSignal) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/session-queue-owner.ts", import.meta.url)), directory, mode],
    { stdio: ["ignore", "ignore", "pipe"], signal },
  );
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics += chunk;
  });
  const [code, exitSignal] = await once(child, "exit");
  if (process.platform === "win32") assert.notEqual(code, 0, diagnostics);
  else assert.equal(exitSignal, "SIGKILL", diagnostics);
  assert.equal(
    await readFile(join(directory, mode + ".ready"), "utf8"),
    String(child.pid),
    diagnostics,
  );
  const owner = await readOwner(join(directory, "run"));
  assert.equal(owner?.pid, child.pid, diagnostics);
  return owner;
}

test(
  "two owner crashes and racing resumptions hold ready assignments until one explicit release",
  { timeout: 60000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-held-queue-")));
    const store = join(directory, "run");
    const calls = async () =>
      (await readFile(join(directory, "calls.jsonl"), "utf8")).trim().split("\n");
    const saved = async () => (await openSavedSource(store)).snapshot().snapshot;
    const reopen = () => queueHost(directory, { recovery: true });
    const firstOwner = await crash(directory, "launch", t.signal);
    const before = await saved();
    assert.equal(Object.keys(before.attempts).length, 1);
    assert.deepEqual(
      readyAssignments(before).map(({ ref }) => ref.worker),
      ["second", "third"],
    );
    assert.equal((await calls()).length, 1);
    await assert.rejects(Runtime.open({ directory: store }), { code: "owner_unconfirmed" });
    assert.deepEqual(await readOwner(store), firstOwner);
    const secondOwner = await crash(directory, "reopen", t.signal);
    assert.notDeepEqual(firstOwner, secondOwner);
    assert.deepEqual((await saved()).attempts, before.attempts);
    const contenders = await Promise.allSettled([reopen(), reopen()]);
    const winners = contenders.flatMap((entry) =>
      entry.status === "fulfilled" ? [entry.value] : [],
    );
    t.after(async () => {
      for (const host of winners) await host.close("Queue fixture teardown");
    });
    assert.equal(
      winners.length,
      1,
      JSON.stringify(contenders.filter((entry) => entry.status === "rejected")),
    );
    const [host] = winners;
    const { runtime, caller } = host;
    const liveOwner = await readOwner(store);
    assert.equal(liveOwner?.pid, process.pid);
    await assert.rejects(runtime.recover({ resumeQueued: true, targets: [] }, caller), {
      code: "invalid_input",
    });
    await assert.rejects(reopen(), { code: "owner_unconfirmed" });
    assert.deepEqual(await readOwner(store), liveOwner);
    for (const command of [
      { kind: "capacity", maxConcurrent: 2 },
      { kind: "steer", worker: "second", messageId: "queued", text: "fixture-queued-input" },
      { kind: "cancel", scope: "worker", worker: "third" },
    ]) {
      const receipt = await runtime.execute({ requestId: command.kind, command }, caller);
      assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
      await runtime.recover({}, caller);
      const status = await runtime.query({ kind: "status" }, caller);
      assert(status.kind === "status" && status.dispatchHeld);
      assert.deepEqual(status.state.attempts, before.attempts);
      assert.equal((await calls()).length, 1);
    }
    await Promise.all([
      runtime.recover({ resumeQueued: true }, caller),
      runtime.recover({ resumeQueued: true }, caller),
    ]);
    const settled = await runtime.wait({}, caller, t.signal);
    assert.equal(settled.status, "settled");
    const after = await runtime.query({ kind: "status" }, caller);
    assert(after.kind === "status" && !after.dispatchHeld);
    assert.equal(Object.keys(after.state.attempts).length, 2);
    assert.equal(Object.keys(after.state.results).length, 3);
    for (const [id, attempt] of Object.entries(before.attempts))
      assert.deepEqual(after.state.attempts[id], attempt);
    const requests = await calls();
    assert.equal(requests.length, 2);
    assert.match(requests[0], /fixture-before-crash/);
    assert.match(requests[1], /fixture-after-resume/);
    assert.equal(requests[1].split("fixture-queued-input").length, 2);
    assert.doesNotMatch(requests.join(""), /fixture-never-run/);
    assert.equal((await host.close()).status, "closed");
    const final = await reopen();
    t.after(() => final.close());
    await final.runtime.recover({ resumeQueued: true }, final.caller);
    assert.deepEqual(final.source.snapshot().snapshot.results, after.state.results);
    assert.deepEqual(await calls(), requests);
    assert.equal((await final.close()).status, "closed");
    await rm(directory, { recursive: true, force: true });
  },
);
