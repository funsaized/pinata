// Reproduce the v1 component scan, varying historical and outgoing messages
// independently. Times include matching the full content in the provider payload.
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { CoreState } from "../engine/contracts/index.ts";
import {
  completionMessageType,
  consumedNoticeIds,
  noticeMarker,
} from "../engine/pi/notifications.ts";

for (const count of [8, 128, 512, 1024, 2048]) {
  const run = "be9f16dd-5cb9-4d57-b346-2b438bae6313-notices";
  const parent = SessionManager.inMemory(process.cwd());
  const outbox: CoreState["outbox"] = {};
  const messages = [];
  for (let i = 0; i < count; i++) {
    const worker = `queued-${i}`;
    const id = `${run}/${worker}/1/completed`;
    const content = `${worker}/1: Benchmark result\n${noticeMarker(id)}`;
    outbox[id] = {
      ref: { run, worker, assignment: 1 },
      state: "delivered",
      result: { digest: "a".repeat(64), size: 64 },
      attempts: [{ id: `send-${i}`, state: "delivered" }],
    };
    parent.appendCustomMessageEntry(completionMessageType, content, true, { id });
    messages.push({ role: "user", content });
  }
  const branch = parent.getBranch();
  for (const visible of new Set([8, count])) {
    const payload = { messages: messages.slice(-visible) };
    const expected = Object.keys(outbox).slice(-visible);
    const samples = [];
    for (let pass = 0; pass < 5; pass++) {
      const cpu = process.cpuUsage();
      const before = performance.now();
      const matches = consumedNoticeIds(branch, outbox, payload);
      const elapsed = performance.now() - before;
      const used = process.cpuUsage(cpu);
      samples.push({ elapsed, cpuMs: (used.user + used.system) / 1000 });
      assert.deepEqual(matches, expected);
    }
    console.log(
      JSON.stringify({
        count,
        visible,
        bytes: Buffer.byteLength(JSON.stringify(payload)),
        samples,
        peakRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  }
}
