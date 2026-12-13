// Run from a checkout with an unused directory for retained evidence.
// This measures a live router over real chunk reads and a synthetic event source.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { processArtifacts } from "../engine/backends/process-transport.ts";
import { runtimeQuerySchema, surfaceCallSchema } from "../engine/contracts/index.ts";
import { ConversationQueries } from "../engine/runtime/queries.ts";
import { storeConversation } from "../engine/storage/conversation.ts";
import { createPaint } from "../engine/ui/palette.ts";
import { renderScreen } from "../engine/ui/render.ts";
import { ScreenRouter } from "../engine/ui/router.ts";
import { uiState, UiSource } from "../test/engine/rewrite-ui-fixture.ts";
import { stat } from "./metrics.ts";

const directory = resolve(process.argv[2]);
await mkdir(directory);
const count = Number(process.argv[3] ?? 10_000);
const state = uiState(2);
for (const assignment of Object.values(state.assignments)) {
  const { ref } = assignment;
  const id = ref.worker;
  const ownerEpoch = "epoch-one";
  assignment.execution = { phase: "running" };
  state.attempts[id] = {
    attempt: { id, ref, ordinal: 1, backend: "in-process", ownerEpoch },
    identity: { id, kind: "in-process", ownerEpoch },
    enrollmentEvidence: [],
    responses: {},
    usageObservations: [],
  };
}
const source = new UiSource(state);
const { ref } = Object.values(state.assignments)[0];
const bytes = Buffer.from(
  Array.from(
    { length: count },
    (_, i) =>
      JSON.stringify({
        id: String(i),
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `Inspected module ${i}. ✓` }],
        },
      }) + "\n",
  ).join(""),
);
const artifacts = processArtifacts(directory);
const writeStart = performance.now();
const artifact = await storeConversation(
  bytes,
  {
    kind: "assignment",
    ref,
    session: "fixture",
    fromEntry: null,
    throughEntry: String(count - 1),
  },
  artifacts,
);
const writeMs = performance.now() - writeStart;
let queries = 0;
let readBytes = 0;
const reader = new ConversationQueries({
  async read(reference) {
    readBytes += reference.size;
    return artifacts.read(reference);
  },
});
source.respond = async (input) => {
  const call = surfaceCallSchema.parse(input);
  assert(call.method === "query");
  const query = runtimeQuerySchema.parse(call.input);
  assert(query.kind === "conversation");
  queries++;
  const result = await reader.query(query, { source: "assignment", artifact });
  return { status: "ok", response: { method: "query", result } };
};
let done: (() => void) | undefined;
const router = new ScreenRouter(source, {
  changed() {
    if (!router.conversation().loading) done?.();
  },
});
async function composed() {
  if (router.conversation().loading)
    await new Promise<void>((resolve) => {
      done = resolve;
    });
  done = undefined;
  const view = router.conversation();
  assert(!view.error, view.error);
  assert.equal(view.page?.entries.length, count);
  assert(view.page?.complete);
  return renderScreen(router, { width: 120, height: 40, paint: createPaint("terminal-default") });
}
try {
  await router.start();
  const initial = performance.now();
  router.navigate("conversation", ref);
  const expected = await composed();
  const initialMs = performance.now() - initial;
  assert(expected.some((row) => row.includes(`module ${count - 1}.`)));
  const frames = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    const output = await composed();
    frames.push(performance.now() - start);
    assert.deepEqual(output, expected);
  }
  const initialQueries = queries;
  const initialReadBytes = readBytes;
  const updates = [];
  for (let i = 0; i < 6; i++) {
    const attemptId = i < 4 ? "worker-2" : "worker-1";
    const status = i % 2 ? "completed" : "started";
    queries = readBytes = 0;
    const cpu = process.cpuUsage();
    const start = performance.now();
    await source.emit({
      kind: "committed",
      schemaVersion: 1,
      revision: i + 1,
      ownerEpoch: source.epoch,
      id: String(i),
      transition: { kind: "response_observed", attemptId, status, responseId: String(i >> 1) },
    });
    const output = await composed();
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    assert.deepEqual(output, expected);
    assert.equal(router.state.revision, i + 1);
    updates.push({ attemptId, status, ms, cpuMs: (user + system) / 1000, queries, readBytes });
  }
  console.log(
    JSON.stringify({
      count,
      bytes: bytes.length,
      writeMs,
      initialMs,
      initialQueries,
      initialReadBytes,
      frames: stat(frames),
      updates,
      peakRssKiB: process.resourceUsage().maxRSS,
    }),
  );
} finally {
  router.dispose();
}
