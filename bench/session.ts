// Measure Pi JSONL checkpoints and full-screen following independently of
// provider time. The generated session and immutable artifacts stay in a new
// directory. Use the same directory depth and port on both checkouts.
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { checkpointConversation, validateConversation } from "../engine/agent/conversation.ts";
import { processArtifacts } from "../engine/backends/process-transport.ts";
import {
  runtimeQuerySchema,
  surfaceCallSchema,
  surfaceReplySchema,
  type ArtifactPort,
} from "../engine/contracts/index.ts";
import { ConversationQueries, type ConversationSnapshot } from "../engine/runtime/queries.ts";
import { immutable } from "../engine/runtime/immutable.ts";
import {
  materializeConversation,
  verifyConversationArtifact,
} from "../engine/storage/conversation.ts";
import { DurableStore } from "../engine/storage/store.ts";
import { createPaint } from "../engine/ui/palette.ts";
import { renderScreen } from "../engine/ui/render.ts";
import { ScreenRouter } from "../engine/ui/router.ts";
import { UiSource, uiState } from "../test/engine/rewrite-ui-fixture.ts";

const [location, length = "10000", port = "durable", boundary = "direct"] = process.argv.slice(2);
const count = Number(length);
assert(Number.isSafeInteger(count) && count >= 4);
assert(port === "durable" || port === "process");
assert(boundary === "direct" || boundary === "surface");
await mkdir(resolve(location));
const directory = await realpath(location);
const file = join(directory, "session.jsonl");
const store =
  port === "durable"
    ? await DurableStore.open({
        directory,
        manifest: {
          schemaVersion: 1,
          run: "session",
          store: directory,
          workspace: directory,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      })
    : undefined;
const files = store
  ? { put: (bytes: Uint8Array) => store.putArtifact(bytes), read: store.readArtifact.bind(store) }
  : processArtifacts(directory);
let reads = 0,
  writes = 0,
  readBytes = 0,
  writtenBytes = 0,
  queries = 0,
  cursorBytes = 0;
const artifacts: ArtifactPort = {
  read(ref) {
    reads++;
    readBytes += ref.size;
    return files.read(ref);
  },
  put(bytes) {
    writes++;
    writtenBytes += bytes.length;
    return files.put(bytes);
  },
};
const source = new UiSource(uiState(1));
const reader = new ConversationQueries({ read: (ref) => artifacts.read(ref) });
let snapshot: ConversationSnapshot | undefined;
source.respond = async (input) => {
  const call = surfaceCallSchema.parse(input);
  assert(call.method === "query");
  const query = runtimeQuerySchema.parse(call.input);
  assert(query.kind === "conversation");
  queries++;
  const result = await reader.query(query, snapshot);
  if (result.cursor) cursorBytes += Buffer.byteLength(result.cursor);
  if (boundary === "surface")
    return surfaceReplySchema.parse({
      status: "ok",
      response: { method: "query", result: immutable(result) },
    });
  return { status: "ok", response: { method: "query", result } };
};
const router = new ScreenRouter(source, { now: () => 1000 });
const screen = { width: 120, height: 40, paint: createPaint("terminal-default") };
const measurements: unknown[] = [];
async function measure<T>(step: string, operation: () => Promise<T> | T): Promise<T> {
  reads = writes = readBytes = writtenBytes = queries = cursorBytes = 0;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const value = await operation();
  const ms = performance.now() - start;
  const used = process.cpuUsage(cpu);
  measurements.push({
    step,
    ms,
    cpuMs: (used.user + used.system) / 1000,
    reads,
    readBytes,
    writes,
    writtenBytes,
    queries,
    cursorBytes,
    heap: process.memoryUsage().heapUsed,
  });
  return value;
}

async function setup() {
  const timestamp = "2026-11-01T00:00:00.000Z";
  const lines = [
    JSON.stringify({
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: "fixture",
      timestamp,
      cwd: directory,
    }),
  ];
  for (let i = 0; i < count; i++) {
    const text = i === count - 1 ? "Final note" : "Module " + i + " · 漢字 🍭 e\u0301";
    const message =
      i % 2 === 0
        ? { role: "user", content: text, timestamp: i }
        : { ...fauxAssistantMessage(text), timestamp: i };
    lines.push(
      JSON.stringify({
        type: "message",
        id: "m" + i,
        parentId: i ? "m" + (i - 1) : null,
        timestamp,
        message,
      }),
    );
  }
  await writeFile(file, lines.join("\n") + "\n");
  const manager = SessionManager.open(file, directory, directory);
  assert.equal(manager.getEntryCount(), count);
  return manager;
}

try {
  const manager = await measure("setup", setup);
  await router.start();
  router.screen = "conversation";
  const initial = await readFile(file);
  for (const step of ["first", "unchanged", "oneByte", "append", "branch", "compact", "edit"]) {
    if (step === "oneByte") {
      const changed = Buffer.from(initial.toString().replace("Final note", "Final notex"));
      assert.equal(changed.length, initial.length + 1);
      await writeFile(file, changed);
    }
    if (step === "append") {
      await writeFile(file, initial);
      manager.appendMessage({ role: "user", content: "x", timestamp: count });
    }
    if (step === "branch") {
      manager.branch("m2");
      manager.appendMessage(fauxAssistantMessage("Branched answer"));
    }
    if (step === "compact") manager.appendCompaction("Keep the branch", "m2", 1000);
    if (step === "edit")
      await writeFile(file, (await readFile(file, "utf8")).replace("Module 0", "Edited 0"));
    const checkpoint = await measure(step + "/save", () =>
      checkpointConversation(manager, "worker-1", artifacts),
    );
    const { artifact } = checkpoint;
    snapshot = { source: "checkpoint", artifact };
    await measure(step + "/verify", () => verifyConversationArtifact(artifact, artifacts));
    await measure(step + "/query", () => router.loadConversation());
    const output = await measure(step + "/compose", () => renderScreen(router, screen));
    const view = router.conversation();
    assert(!view.error, view.error);
    const page = view.page;
    assert(page?.complete);
    const actual = await readFile(file);
    assert.equal(validateConversation(actual).entries, page.entries.length);
    assert.deepEqual(await materializeConversation(artifact, files), actual);
    const expected = actual
      .toString()
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line));
    assert.deepEqual(page.entries, expected);
    // Fresh entries prevent reuse. Reading both scroll limits also checks
    // heights outside the visible window.
    const oracle = new ScreenRouter(source, { now: () => 1000 });
    try {
      oracle.screen = "conversation";
      oracle.conversation().page = { ...page, entries: expected };
      assert.deepEqual(output, renderScreen(oracle, screen));
      assert.equal(view.maxScroll, oracle.conversation().maxScroll);
    } finally {
      oracle.dispose();
    }
  }
  global.gc?.();
  console.log(
    JSON.stringify({
      count,
      port,
      boundary,
      bytes: initial.length,
      measurements,
      heap: process.memoryUsage().heapUsed,
      peakRssKiB: process.resourceUsage().maxRSS,
    }),
  );
} finally {
  router.dispose();
  await store?.close();
}
