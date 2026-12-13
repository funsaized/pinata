import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { CoreState } from "../../engine/contracts/index.ts";
import {
  completionMessageType,
  workerMessageType,
  consumedNoticeIds,
  noticeInPayload,
  noticeMarker,
} from "../../engine/pi/notifications.ts";

function fixture(ids: string[]) {
  const parent = SessionManager.inMemory(process.cwd());
  const outbox: CoreState["outbox"] = Object.create(null);
  const messages = ids.map((id, index) => {
    const content = `🌵 ${index} ${noticeMarker(id)}\nend`;
    parent.appendCustomMessageEntry(
      index % 2 ? workerMessageType : completionMessageType,
      content,
      true,
      { id },
    );
    outbox[id] = {
      ref: { run: "r", worker: "worker", assignment: 1 },
      messageId: id,
      state: "delivered",
      attempts: [{ id: "send", state: "delivered" }],
    };
    return content;
  });
  return { outbox, messages, branch: parent.getBranch() };
}

test("consumption requires the complete marker-bearing entry, in branch order and with attempt evidence", () => {
  const ids = [
    "a",
    "a]b",
    "a]c",
    noticeMarker("a"),
    "__proto__",
    "0",
    "a",
    "seen",
    "no-send",
    "missing",
  ];
  const { outbox, messages, branch } = fixture(ids);
  outbox.seen.state = "consumed";
  outbox["no-send"].attempts = [];
  delete outbox.missing;
  const cycle: unknown[] = [];
  cycle.push(cycle, { text: messages[4] });
  for (const payload of [
    messages
      .slice()
      .reverse()
      .map((content) => ({ role: "user", content })),
    messages.map((message, i) => (i % 2 === 0 ? message.slice(0, -1) : `x${message}y`)).join(""),
    { messages: [{ content: messages.slice(-5).join("\n") }, cycle] },
    [messages[3], messages[6], noticeMarker("a]b"), messages[1].split("🌵")],
    ["[pinata-notice:".repeat(5000) + "]" + messages[2]],
    messages.map((_, i) => noticeMarker(ids[i])),
  ]) {
    const expected = ids.filter(
      (id, i) =>
        outbox[id]?.attempts.length &&
        outbox[id].state !== "consumed" &&
        noticeInPayload(payload, id, messages[i]),
    );
    assert.deepEqual(consumedNoticeIds(branch, outbox, payload), expected);
  }
});

test("outgoing content is traversed once as the number of notices doubles", () => {
  for (const size of [8, 16, 32, 64, 128, 256]) {
    const ids = Array.from({ length: size }, (_, i) => String(i));
    const { outbox, messages, branch } = fixture(ids);
    let reads = 0;
    const payload = {
      get nested() {
        reads++;
        return messages.map((text) => ({ text }));
      },
    };
    assert.deepEqual(consumedNoticeIds(branch, outbox, payload), ids);
    assert.equal(reads, 1);
    const dropped = {
      get nested() {
        reads++;
        return ["dropped"];
      },
    };
    assert.deepEqual(consumedNoticeIds(branch, outbox, dropped), []);
    assert.equal(reads, 2);
  }
});
