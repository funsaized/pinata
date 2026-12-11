import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { assignmentKey } from "../../engine/contracts/index.ts";
import { completionMessageType } from "../../engine/pi/notifications.ts";
import { resultGroups } from "../../engine/pi/result-groups.ts";
import {
  batchSummary,
  preview,
  receiptSummary,
  waitSummary,
  type ResultCard,
} from "../../engine/pi/receipts.ts";
import { toolSummary } from "../../engine/pi/tools.ts";

test("mixed returns keep questions, failures, partial output and cleanup visible", () => {
  const ref = { run: "beta", worker: "scout", assignment: 2 };
  const results: ResultCard[] = [
    {
      ref,
      execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
      summary: "See server.ts.",
    },
    {
      ref: { ...ref, worker: "review" },
      execution: {
        phase: "ended",
        reason: "failed",
        cleanup: "unconfirmed",
        outputTruncated: true,
      },
      summary: "The parser drops \u001b[31minvalid\u001b[0m input. API_KEY=secret",
    },
    {
      ref: { ...ref, worker: "build" },
      execution: { phase: "ended", reason: "cancelled", cleanup: "confirmed" },
      summary: "Cancelled.",
    },
  ];
  const summary = batchSummary(results);
  assert.match(summary, /1 completed.*1 failed.*1 cancelled/);
  assert.match(
    summary,
    /review\/2: failed \(model output limit reached\).*cleanup unconfirmed.*drops invalid input/,
  );
  assert.match(summary, /build\/2: cancelled/);
  assert.doesNotMatch(summary, /secret|API_KEY/);
  assert(!summary.includes("\u001b"));
  const wait = waitSummary({
    status: "decision_requested",
    targets: [ref],
    cursor: 3,
    results: [],
    decisions: [{ decisionId: "decision-1", from: ref, question: "Skip invalid input?" }],
  });
  assert.match(wait, /pinata_answer.*\n\? scout\/2: Skip invalid input\?/);
  assert.equal(preview("👩‍💻".repeat(80)).includes("�"), false);
  assert(visibleWidth(preview("👩‍💻".repeat(80))) <= 120);
  assert.match(
    receiptSummary(
      { status: "accepted", requestId: "saved", revision: 1, assignments: [ref], resolved: [] },
      "cancel",
    ),
    /Stop requested for scout\/2/,
  );
  assert.match(
    toolSummary({
      status: "ok",
      response: {
        method: "recover",
        result: [{ ref, status: "unavailable", detail: "No running attempt" }],
      },
    }),
    /^unavailable.*scout\/2.*No running attempt/,
  );
});

test("silent batches group exact, visible results on replay regardless of delivery order", () => {
  const scout = { run: "old project", worker: "scout", assignment: 1 };
  const review = { ...scout, worker: "review" };
  const newer = { ...scout, run: "new project" };
  const base = { parentId: null, timestamp: new Date(0).toISOString() };
  const launch: SessionEntry = {
    ...base,
    type: "message",
    id: "launch",
    message: {
      role: "toolResult",
      toolName: "pinata_run",
      toolCallId: "batch",
      timestamp: 0,
      isError: false,
      content: [],
      details: {
        status: "ok",
        response: {
          method: "execute",
          result: {
            status: "accepted",
            requestId: "batch",
            assignments: [scout, review],
            resolved: [],
            revision: 1,
          },
        },
      },
    },
  };
  const notice = (ref: typeof scout, resultRef = ref): SessionEntry => ({
    ...base,
    type: "custom_message",
    id: assignmentKey(ref),
    customType: completionMessageType,
    display: true,
    content: "Worker result",
    details: {
      ref,
      result: {
        ref: resultRef,
        summary: "Settled",
        execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
      },
    },
  });
  const branch = [launch, notice(review), notice(newer)];
  assert.equal(resultGroups(branch).size, 0, "partial returns stay visible");
  assert.equal(
    resultGroups([...branch, notice(newer, scout)]).size,
    0,
    "inconsistent references do not suppress cards",
  );
  const groups = resultGroups([...branch, notice(scout)]);
  assert(!groups.has(assignmentKey(newer)));
  assert.deepEqual(groups.get(assignmentKey(scout)), []);
  assert.deepEqual(
    groups.get(assignmentKey(review))?.map((card) => card.ref),
    [scout, review],
  );
});
