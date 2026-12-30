import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { piFixture } from "./rewrite-pi-fixture.ts";
import { supervisedSessionProcesses } from "../../engine/agent/processes.ts";
import { materializeConversation } from "../../engine/storage/conversation.ts";
import { verifyArtifact } from "../../engine/storage/index.ts";
import {
  assignmentKey,
  type InboxMessage,
  type WorkerProgress,
} from "../../engine/contracts/index.ts";
import { SessionProgress } from "../../engine/backends/session-progress.ts";
import { currentAction } from "../../engine/ui/fleet.ts";
import { invokeCoordinatorTool } from "../../engine/pi/tools.ts";
import { bindRuntime } from "../../engine/sources/runtime.ts";

test("tool progress samples update times without exposing arguments or output", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const progress = new SessionProgress();
  const tool = { toolCallId: "shell", toolName: "bash", args: { command: "private" } };
  progress.observe({ type: "tool_execution_start", ...tool });
  const event = { type: "tool_execution_update", ...tool, partialResult: "private" } as const;
  now = 2000;
  const update = progress.observe(event);
  assert.equal(currentAction(update, false, 5000), "bash · 4s · updated 3s ago");
  assert.doesNotMatch(JSON.stringify(update), /private/);
  assert.equal(progress.observe(event), undefined);
  now = 4000;
  assert.equal(progress.observe(event)?.current?.lastUpdateAt, now);
});

test(
  "a late subscriber sees the running model turn and the last tool without any assistant prose",
  { timeout: 20_000 },
  async (t) => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const world = await piFixture(t, async (_context, _options, state) => {
      if (state.callCount === 1)
        return fauxAssistantMessage([
          fauxToolCall("read", { path: "a.txt" }),
          fauxToolCall("read", { path: "b.txt" }),
        ]);
      await held;
      return fauxAssistantMessage("Done");
    });
    await Promise.all(
      ["a.txt", "b.txt"].map((name) => writeFile(join(world.workspace, name), name)),
    );
    const updates: WorkerProgress[] = [];
    let start = (): void => {};
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const unsubscribe = world.runtime.subscribe({}, world.caller, (event) => {
      if (event.kind !== "progress") return;
      updates.push(event);
      if (event.current?.action.kind === "model" && event.current.action.turn === 2) start();
    });
    t.after(unsubscribe);
    const source = bindRuntime(world.runtime, world.caller);
    try {
      await world.runtime.execute(
        {
          requestId: "progress",
          command: {
            kind: "create",
            workers: [{ id: "reader", agent: "fixture", task: "Read two files" }],
          },
        },
        world.caller,
      );
      await started;
      const latest = updates.at(-1);
      assert(latest?.current?.action.kind === "model");
      assert.deepEqual(source.snapshot().progress?.[0]?.current, latest.current);
      const released = await invokeCoordinatorTool(
        "pinata_wait",
        { workers: ["reader"], timeoutMs: 10 },
        "bounded",
        source,
        t.signal,
      );
      assert(released.status === "ok" && released.response.method === "wait");
      assert.equal(released.response.result.status, "aborted");
      assert.deepEqual(released.response.result.progress?.[0]?.current, latest.current);
      assert.deepEqual(latest.last?.action, { kind: "tool", name: "read" });
      assert.equal(latest.last?.failed, false);
      assert(updates.some((update) => update.current?.count === 2));
    } finally {
      release();
    }
    const ended = await world.runtime.wait({}, world.caller, t.signal);
    assert.deepEqual(ended.results[0]?.execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.deepEqual(source.snapshot().progress ?? [], []);
    assert.doesNotMatch(
      await readFile(join(world.storeDirectory, "journal.jsonl"), "utf8"),
      /"kind":"progress"/,
    );
  },
);

test("a recovered truncated tool call does not mark the final answer as partial", async (t) => {
  const world = await piFixture(t, (_context, _options, state) =>
    state.callCount === 1
      ? fauxAssistantMessage([fauxToolCall("read", { path: "file.txt" })], { stopReason: "length" })
      : fauxAssistantMessage("Recovered answer"),
  );
  const receipt = await world.runtime.execute(
    {
      requestId: "recovered-output",
      command: {
        kind: "create",
        workers: [{ id: "reader", agent: "fixture", task: "Read the file" }],
      },
    },
    world.caller,
  );
  assert.equal(receipt.status, "accepted");
  const {
    results: [result],
  } = await world.runtime.wait({}, world.caller, AbortSignal.timeout(10_000));
  assert.equal(world.turns.length, 2);
  assert.deepEqual(result.execution, { phase: "ended", reason: "completed", cleanup: "confirmed" });
  assert.equal(result.summary, "Recovered answer");
  assert.equal(result.usage.complete, true);
});

test(
  "a final report blocks later tools in its batch and ends without another provider request",
  { timeout: 20_000 },
  async (t) => {
    const world = await piFixture(
      t,
      (_context, _options, state) =>
        state.callCount === 1
          ? fauxAssistantMessage([
              fauxToolCall("write", { path: "file.txt", content: "before report" }),
              fauxToolCall("submit_result", { summary: "Final report" }),
              fauxToolCall("write", { path: "file.txt", content: "after report" }),
            ])
          : fauxAssistantMessage("Unexpected post-report response"),
      { tools: ["read", "write"], access: "write" },
    );
    await world.runtime.execute(
      {
        requestId: "final-report",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "Report and finish" }],
        },
      },
      world.caller,
    );
    const ended = await world.runtime.wait({}, world.caller, t.signal);
    assert.equal(world.turns.length, 1);
    assert.equal(await readFile(join(world.workspace, "file.txt"), "utf8"), "before report");
    const result = ended.results[0];
    assert.deepEqual(result.execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.equal(result.summary, "Final report");
    assert(result.report);
    assert.equal(result.reportingError, undefined);
    assert(result.session);
    const saved = await materializeConversation(result.session, {
      read: (ref) => verifyArtifact(world.storeDirectory, ref),
    });
    assert.match(Buffer.from(saved).toString("utf8"), /already submitted its final report/);
  },
);

test(
  "queued steering cannot continue a reported assignment, but an explicit follow-up can",
  { timeout: 20_000 },
  async (t) => {
    let entered = (): void => {};
    let release = (): void => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const world = await piFixture(t, async (_context, _options, state) => {
      if (state.callCount === 1) {
        entered();
        await held;
        return fauxAssistantMessage([fauxToolCall("submit_result", { summary: "Final report" })]);
      }
      return fauxAssistantMessage("Explicit follow-up result");
    });
    try {
      await world.runtime.execute(
        {
          requestId: "start",
          command: {
            kind: "create",
            workers: [{ id: "worker", agent: "fixture", task: "Report and finish" }],
          },
        },
        world.caller,
      );
      await started;
      await world.runtime.execute(
        {
          requestId: "steer",
          command: {
            kind: "steer",
            worker: "worker",
            messageId: "late",
            text: "Queued before report",
          },
        },
        world.caller,
      );
      while (true) {
        const status = await world.runtime.query({ kind: "status" }, world.caller);
        assert(status.kind === "status");
        if (status.state.inbox.late.state === "transport_queued") break;
        await delay(1, undefined, { signal: t.signal });
      }
    } finally {
      release();
    }
    const ended = await world.runtime.wait({}, world.caller, t.signal);
    assert.equal(world.turns.length, 1);
    assert.deepEqual(ended.results[0].execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    const status = await world.runtime.query({ kind: "status" }, world.caller);
    assert(status.kind === "status");
    assert.notEqual(status.state.inbox.late.state, "consumed");
    assert.equal(
      status.state.results[assignmentKey(ended.results[0].ref)].result.summary,
      "Final report",
    );
    await world.runtime.execute(
      {
        requestId: "follow-up",
        command: {
          kind: "follow_up",
          worker: "worker",
          messageId: "explicit",
          text: "Start a new assignment",
        },
      },
      world.caller,
    );
    const followed = await world.runtime.wait({}, world.caller, t.signal);
    assert.equal(world.turns.length, 2);
    assert.equal(followed.results[0].ref.assignment, 2);
    assert.equal(followed.results[0].summary, "Explicit follow-up result");
  },
);

test(
  "typed optional reports validate their data without executing it or changing completion policy",
  { timeout: 20_000 },
  async (t) => {
    const world = await piFixture(
      t,
      (_context, _options, state) =>
        fauxAssistantMessage([
          fauxToolCall(
            "submit_result",
            state.callCount === 1
              ? { summary: "Malformed report", data: { unexpected: true } }
              : {
                  summary: "Typed result",
                  data: { cursor: "report-only" },
                },
          ),
        ]),
      { outputType: "pinata.tool-page-request.v1" },
    );
    const accepted = await world.runtime.execute(
      {
        requestId: "typed",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "Return typed data." }],
        },
      },
      world.caller,
    );
    assert.equal(accepted.status, "accepted");
    const ended = await world.runtime.wait({}, world.caller, AbortSignal.timeout(15_000));
    const result = ended.results[0];
    assert.equal(result.execution.phase === "ended" && result.execution.reason, "completed");
    assert.equal(result.summary, "Typed result");
    assert(result.report);
    const report = JSON.parse(
      Buffer.from(await verifyArtifact(world.storeDirectory, result.report)).toString("utf8"),
    );
    assert.deepEqual(report.data, { cursor: "report-only" });
    assert(result.reportingError);
  },
);

test(
  "replacement Pi backend retains exact results, consumed inputs and follow-up conversation",
  { timeout: 20_000 },
  async (t) => {
    const world = await piFixture(t, (_context, _options, state) =>
      fauxAssistantMessage(`response-${state.callCount}`),
    );
    const accepted = await world.runtime.execute(
      {
        requestId: "first",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "First task" }],
        },
      },
      world.caller,
    );
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    const first = await world.runtime.wait(
      { workers: ["worker"] },
      world.caller,
      AbortSignal.timeout(15_000),
    );
    assert.equal(first.status, "settled", JSON.stringify(world.runtime.diagnostics()));
    assert.equal(first.results[0].execution.phase, "ended");
    assert.deepEqual(first.results[0].execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.match(first.results[0].summary, /response-/);
    const follow = await world.runtime.execute(
      {
        requestId: "follow",
        command: {
          kind: "follow_up",
          worker: "worker",
          messageId: "follow-message",
          text: "Second task",
        },
      },
      world.caller,
    );
    assert.equal(follow.status, "accepted", JSON.stringify(follow));
    const second = await world.runtime.wait(
      { workers: ["worker"] },
      world.caller,
      AbortSignal.timeout(15_000),
    );
    assert.equal(second.status, "settled", JSON.stringify(world.runtime.diagnostics()));
    assert.deepEqual(second.results[0].execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.equal(second.results[0].ref.assignment, 2);
    assert.match(JSON.stringify(world.turns.at(-1)), /First task/);
    assert.match(JSON.stringify(world.turns.at(-1)), /response-/);
    const status = await world.runtime.query({ kind: "status" }, world.caller);
    if (status.kind !== "status") throw new Error("Missing status");
    assert(Object.values(status.state.inbox).every((message) => message.state === "consumed"));
    assert.equal(Object.keys(status.state.outbox).length, 2);
    assert.equal(Object.values(status.state.sessions).length, 1);
    assert.equal(Object.values(status.state.contextUsage).length, 2);
  },
);

test(
  "replacement Pi consumes live steering by message identity and retains the exact checkpoint",
  { timeout: 20_000 },
  async (t) => {
    let markEntered = (): void => {};
    let releaseResponse = (): void => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const world = await piFixture(t, async (_context, _options, state) => {
      if (state.callCount === 1) {
        markEntered();
        await release;
        return fauxAssistantMessage("Initial response");
      }
      return fauxAssistantMessage("Steered response");
    });
    t.after(releaseResponse);
    let markQueued = (): void => {};
    const queued = new Promise<void>((resolve) => {
      markQueued = resolve;
    });
    const unsubscribe = world.runtime.subscribe({}, world.caller, (event) => {
      if (
        event.kind === "committed" &&
        event.transition.kind === "inbox_state" &&
        event.transition.messageId === "live-input" &&
        event.transition.state === "transport_queued"
      )
        markQueued();
    });
    t.after(unsubscribe);
    const accepted = await world.runtime.execute(
      {
        requestId: "first",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "Start and accept steering" }],
        },
      },
      world.caller,
    );
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    await entered;
    const steering = await world.runtime.execute(
      {
        requestId: "steer",
        command: {
          kind: "steer",
          worker: "worker",
          messageId: "live-input",
          text: "Distinct live instruction",
        },
      },
      world.caller,
    );
    assert.equal(steering.status, "accepted", JSON.stringify(steering));
    await queued;
    releaseResponse();
    const ended = await world.runtime.wait({}, world.caller, AbortSignal.timeout(15_000));
    assert.equal(ended.status, "settled", JSON.stringify(world.runtime.diagnostics()));
    assert.equal(ended.results[0].summary, "Steered response");
    assert.match(JSON.stringify(world.turns.at(-1)), /Distinct live instruction/);
    const state = await world.runtime.query({ kind: "status" }, world.caller);
    if (state.kind !== "status") throw new Error("Missing status");
    const message = state.state.inbox["live-input"];
    assert.equal(message.state, "consumed");
    const checkpoint = message.attempts.find((attempt) => attempt.state === "consumed")?.checkpoint;
    assert(checkpoint);
    const saved = (
      await materializeConversation(checkpoint, {
        read: (ref) => verifyArtifact(world.storeDirectory, ref),
      })
    ).toString("utf8");
    assert.match(saved, /"messageId":"live-input"/);
    assert.match(saved, /Distinct live instruction/);
  },
);

test(
  "Pi records saved steering during a blocked usage observation and drains both before settlement",
  { timeout: 20_000 },
  async (t) => {
    function latch() {
      let release = (): void => {};
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ready, release };
    }
    const entered = latch();
    const queued = latch();
    const proof = latch();
    const pending = latch();
    const usage = latch();
    const world = await piFixture(t, async (_context, _options, state) => {
      if (state.callCount === 1) {
        entered.release();
        await queued.ready;
      }
      return fauxAssistantMessage("Complete");
    });
    const start = world.backend.start.bind(world.backend);
    const seen: string[] = [];
    const blocked: typeof world.backend.start = (launch, observe, signal) =>
      start(
        launch,
        async (event) => {
          if (event.kind === "usage") {
            seen.push("pending");
            pending.release();
            await usage.ready;
          }
          await observe(event);
          if (event.kind === "usage") seen.push("saved");
          if (event.kind === "input_consumed" && event.messageId === "live") proof.release();
        },
        signal,
      );
    t.mock.method(world.backend, "start", blocked);
    t.after(
      world.runtime.subscribe({}, world.caller, (event) => {
        if (
          event.kind === "committed" &&
          event.transition.kind === "inbox_state" &&
          event.transition.state === "transport_queued" &&
          event.transition.messageId === "live"
        )
          queued.release();
      }),
    );
    const deadline = AbortSignal.timeout(10_000);
    const release = () => {
      entered.release();
      queued.release();
      usage.release();
      pending.release();
      proof.release();
    };
    deadline.addEventListener("abort", release, { once: true });
    try {
      const created = await world.runtime.execute(
        {
          requestId: "first",
          command: {
            kind: "create",
            workers: [{ id: "worker", agent: "fixture", task: "Accept an input" }],
          },
        },
        world.caller,
      );
      assert.equal(created.status, "accepted");
      await entered.ready;
      const sent = await world.runtime.execute(
        {
          requestId: "live",
          command: {
            kind: "steer",
            worker: "worker",
            messageId: "live",
            text: "Check the last change",
          },
        },
        world.caller,
      );
      assert.equal(sent.status, "accepted");
      await Promise.all([pending.ready, proof.ready]);
      deadline.throwIfAborted();
      const status = await world.runtime.query({ kind: "status" }, world.caller);
      assert(status.kind === "status");
      assert.equal(status.state.inbox.live.state, "consumed");
      assert(status.state.inbox.live.attempts.at(-1)?.checkpoint);
      assert.deepEqual(Object.keys(status.state.results), []);
      assert.deepEqual(seen, ["pending"]);
    } finally {
      deadline.removeEventListener("abort", release);
      release();
    }
    const result = await world.runtime.wait({}, world.caller, deadline);
    assert.equal(result.status, "settled");
    assert.equal(result.results[0].usage.complete, true);
    assert.equal(result.results[0].execution.phase, "ended");
    assert.equal(result.results[0].execution.cleanup, "confirmed");
    assert.deepEqual(seen, ["pending", "saved", "pending", "saved"]);
  },
);

test(
  "Pi drains a group of consumed inputs before retrying a lost receipt at shutdown",
  { timeout: 20_000 },
  async (t) => {
    let enter = (): void => {};
    let resume = (): void => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const world = await piFixture(t, async (_context, _options, state) => {
      if (state.callCount === 1) {
        enter();
        await release;
      }
      return fauxAssistantMessage("Received");
    });
    t.after(resume);
    const ids = Array.from({ length: 40 }, (_, i) => "live-" + i);
    const pending = new Set(ids);
    const attempts: string[] = [];
    let active = 0,
      peak = 0,
      receiptLost = false;
    const start = world.backend.start.bind(world.backend);
    const loseReceipt: typeof world.backend.start = (launch, observe, signal) =>
      start(
        launch,
        async (event) => {
          if (event.kind !== "input_consumed") return observe(event);
          attempts.push(event.messageId);
          peak = Math.max(peak, ++active);
          try {
            await observe(event);
            if (event.messageId === ids[3] && !receiptLost) {
              receiptLost = true;
              throw new Error("Lost consumption receipt");
            }
          } finally {
            active--;
          }
        },
        signal,
      );
    t.mock.method(world.backend, "start", loseReceipt);
    t.after(
      world.runtime.subscribe({}, world.caller, (event) => {
        if (event.kind !== "committed" || event.transition.kind !== "inbox_state") return;
        if (event.transition.state !== "transport_queued") return;
        pending.delete(event.transition.messageId);
        if (!pending.size) resume();
      }),
    );
    const accepted = await world.runtime.execute(
      {
        requestId: "launch",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "Receive a burst" }],
        },
      },
      world.caller,
    );
    assert.equal(accepted.status, "accepted");
    await entered;
    await Promise.all(
      ids.map(async (messageId) => {
        const sent = await world.runtime.execute(
          {
            requestId: messageId,
            command: { kind: "steer", worker: "worker", messageId, text: messageId },
          },
          world.caller,
        );
        assert.equal(sent.status, "accepted");
      }),
    );
    const ended = await world.runtime.wait({}, world.caller, AbortSignal.timeout(15_000));
    assert.equal(ended.status, "settled", JSON.stringify(world.runtime.diagnostics()));
    assert.deepEqual(ended.results[0].execution, {
      phase: "ended",
      reason: "failed",
      cleanup: "confirmed",
    });
    assert(receiptLost);
    assert.equal(active, 0);
    assert.equal(peak, 32);
    assert.deepEqual(attempts, [
      "launch/worker/initial",
      ...ids.slice(0, 31),
      ids[3],
      ...ids.slice(31),
    ]);
    const status = await world.runtime.query({ kind: "status" }, world.caller);
    assert(status.kind === "status");
    for (const id of ids) {
      const message: InboxMessage = status.state.inbox[id];
      assert.equal(message.state, "consumed");
      assert.equal(message.attempts.filter((a) => a.state === "dispatch_intent").length, 1);
      assert.equal(message.attempts.filter((a) => a.state === "consumed").length, 1);
      assert(message.attempts.at(-1)?.checkpoint);
    }
  },
);

test(
  "replacement Pi tools preserve read-only grants even when the model requests a write",
  { timeout: 20_000 },
  async (t) => {
    const world = await piFixture(
      t,
      (_context, _options, state) =>
        state.callCount === 1
          ? fauxAssistantMessage([
              fauxToolCall("write", { path: "owned.txt", content: "unauthorized" }),
            ])
          : fauxAssistantMessage("Write was blocked"),
      { tools: ["read", "write"], access: "read" },
    );
    await writeFile(join(world.workspace, "owned.txt"), "original");
    const accepted = await world.runtime.execute(
      {
        requestId: "first",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "Exercise read-only tools" }],
        },
      },
      world.caller,
    );
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    const ended = await world.runtime.wait({}, world.caller, AbortSignal.timeout(15_000));
    assert.equal(ended.status, "settled", JSON.stringify(world.runtime.diagnostics()));
    assert.equal(await readFile(join(world.workspace, "owned.txt"), "utf8"), "original");
    assert.match(JSON.stringify(world.turns.at(-1)), /read-only/);
  },
);

test(
  "replacement Pi shell processes are enrolled and stopped before workspace release",
  { timeout: 30_000, skip: process.platform === "win32" },
  async (t) => {
    const world = await piFixture(
      t,
      (_context, _options, state) =>
        state.callCount === 1
          ? fauxAssistantMessage([fauxToolCall("bash", { command: "printf supervised" })])
          : fauxAssistantMessage([fauxText("Shell completed")]),
      {
        tools: ["read", "bash"],
        access: "write",
        createProcesses: (launch) => supervisedSessionProcesses(launch),
      },
    );
    const accepted = await world.runtime.execute(
      {
        requestId: "first",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "Exercise shell supervision" }],
        },
      },
      world.caller,
    );
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    const ended = await world.runtime.wait({}, world.caller, AbortSignal.timeout(20_000));
    assert.equal(ended.status, "settled", JSON.stringify(world.runtime.diagnostics()));
    assert.deepEqual(ended.results[0].execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.match(JSON.stringify(world.turns.at(-1)), /supervised/);
    await world.runtime.close({ reason: "Confirm writer cleanup has drained" });
    assert(world.releases.length > 0);
  },
);

test("a failed assignment transcript write retains the worker checkpoint for inspection and recovery", async (t) => {
  const world = await piFixture(t, () => fauxAssistantMessage("Retained despite excerpt failure"));
  const start = world.backend.start.bind(world.backend);
  const failExcerpt: typeof world.backend.start = (launch, observe, signal) =>
    start(
      {
        ...launch,
        artifacts: {
          ...launch.artifacts,
          async put(bytes) {
            const text = Buffer.from(bytes).toString("utf8");
            if (text.startsWith("{") && text.includes('"ref":') && text.includes('"entries":'))
              throw new Error("Scripted assignment excerpt write failure");
            return launch.artifacts.put(bytes);
          },
        },
      },
      observe,
      signal,
    );
  t.mock.method(world.backend, "start", failExcerpt);
  const accepted = await world.runtime.execute(
    {
      requestId: "start",
      command: {
        kind: "create",
        workers: [{ id: "worker", agent: "fixture", task: "Preserve the response" }],
      },
    },
    world.caller,
  );
  assert.equal(accepted.status, "accepted");
  const ended = await world.runtime.wait({}, world.caller, AbortSignal.timeout(10_000));
  const ref = ended.results[0].ref;
  assert.deepEqual(ended.results[0].execution, {
    phase: "ended",
    reason: "failed",
    cleanup: "confirmed",
  });
  const result = await world.runtime.query({ kind: "result", ref }, world.caller);
  assert(result.kind === "result" && result.result);
  assert(
    result.result.session,
    "the full worker checkpoint remains referenced after excerpt failure",
  );
  assert.equal(result.result.transcript, undefined);
  const status = await world.runtime.query({ kind: "status" }, world.caller);
  assert(status.kind === "status");
  const initial = status.state.inbox["start/worker/initial"];
  assert.equal(initial.state, "consumed");
  const consumed = initial.attempts.at(-1)?.checkpoint;
  assert(consumed);
  const bytes = await materializeConversation(consumed, {
    read: (artifact) => verifyArtifact(world.storeDirectory, artifact),
  });
  assert.match(bytes.toString("utf8"), /"messageId":"start\/worker\/initial"/);
  const conversation = await world.runtime.query({ kind: "conversation", ref }, world.caller);
  assert(conversation.kind === "conversation");
  assert.equal(conversation.source, "checkpoint");
  assert.match(JSON.stringify(conversation.entries), /Retained despite excerpt failure/);
});
