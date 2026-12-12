// Measure an ordinary delegated batch through Pi's provider/tool loop.
// The host has no network provider. Request bytes are serialized diagnostic
// inputs at the faux callback. Its usage is synthetic, never a token saving.
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { checkpointConversation } from "../engine/agent/conversation.ts";
import { processArtifacts } from "../engine/backends/process-transport.ts";
import { freezeConversationSeed } from "../engine/context/conversation.ts";
import {
  childWaitResultSchema,
  toolPageSchema,
  type ArtifactRef,
} from "../engine/contracts/index.ts";
import { openHost } from "../engine/host/index.ts";
import { inspectStore } from "../engine/storage/journal.ts";
import { retainedBytes } from "./metrics.ts";

const [location, count = "8", mode = "on", slots = "4", history = "128", seed = "inherit"] =
  process.argv.slice(2);
const size = Number(count);
const maxConcurrent = Number(slots);
const entries = Number(history);
assert(Number.isSafeInteger(size) && size > 0);
assert(Number.isSafeInteger(maxConcurrent) && maxConcurrent > 0);
assert(Number.isSafeInteger(entries) && entries >= 0);
assert(mode === "on" || mode === "off");
assert(seed === "inherit" || seed === "fresh");
const codemode = mode === "on";
const phases: Record<string, number> = {};
async function measure<T>(name: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const value = await run();
  phases[name] = performance.now() - start;
  return value;
}

await mkdir(resolve(location));
const directory = await realpath(location);
const workspace = join(directory, "project");
const agentDir = join(directory, "agent");
const sessions = join(directory, "parent");
await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(sessions)]);
await writeFile(join(workspace, "module.txt"), "observed value ☃\n");
const modelRuntime = await measure("registry", () =>
  ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  }),
);
const primary = { provider: "local-team", id: "ordinary", thinking: "off" } as const;
const alternate = { provider: "local-team", id: "specialist", thinking: "low" } as const;
const children = Array.from({ length: size }, (_, index) => ({
  id: "leaf-" + index,
  agent: "inspect",
  task: "Read module.txt for inspection number " + index + ".",
  ...(seed === "inherit" ? { inheritContext: "parent" } : {}),
  ...(index === 0 ? { model: alternate } : {}),
}));
const workers = children.map((child) => child.id);
const batch = { requestId: "lead/delegate", command: { kind: "add", workers: children } };
const provider = fauxProvider({
  provider: primary.provider,
  models: [primary, alternate].map(({ id }) => ({ id, contextWindow: 500_000, maxTokens: 16384 })),
  tokenSize: { min: 1024, max: 1024 },
});
type Turn = {
  worker: string;
  ms: number;
  inputBytes: number;
  schemaBytes: number;
  tool: string;
  toolBytes: number;
  callbackMs: number;
};
const turns: Turn[] = [];
const firstRequests = new Set<string>();
const bytes = (input: unknown) => Buffer.byteLength(JSON.stringify(input));
const report = (index: number) => ({
  summary: "Inspected " + index,
  data: { index, value: "observed value ☃" },
});
let leadTurn = 0,
  issued = 0,
  delegated = 0,
  waitText = "",
  blocked = false;
const respond: FauxResponseFactory = async (context) => {
  const now = performance.now();
  provider.appendResponses([respond]);
  const tools = getCurrentTools(context.messages);
  const parent = tools.some((tool) => tool.name === "pinata_children");
  const lastUser = context.messages.findLast((message) => message.role === "user");
  const match = /inspection number (\d+)/.exec(JSON.stringify(lastUser));
  const index = Number(match?.[1]);
  const worker = parent ? "lead" : "leaf-" + index;
  const last = context.messages.findLast((message) => message.role === "toolResult");
  const text =
    last?.role === "toolResult"
      ? last.content.find((part) => part.type === "text")?.text
      : undefined;
  if (last?.role === "toolResult") assert(!last.isError, text);
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => {
    const request = fauxToolCall(name, args);
    turns.push({
      worker,
      ms: now - issued,
      inputBytes: bytes(context),
      schemaBytes: bytes(tools),
      tool: name,
      toolBytes: bytes(request),
      callbackMs: performance.now() - now,
    });
    return fauxAssistantMessage([request]);
  };
  if (!parent) {
    assert(Number.isSafeInteger(index), JSON.stringify(lastUser).slice(-200));
    assert(!tools.some((tool) => tool.name.startsWith("pinata_memory")));
    if (!firstRequests.has(worker)) {
      assert.equal(JSON.stringify(context.messages).includes("Parent note 🍬"), seed === "inherit");
      firstRequests.add(worker);
      return call("read", { path: "module.txt" });
    }
    assert.match(text ?? "", /observed value ☃/);
    return call("submit_result", report(index));
  }
  switch (leadTurn++) {
    case 0:
      assert(JSON.stringify(context.messages).includes("Parent note 🍬"));
      return call("pinata_memory_read", {});
    case 1:
      assert.equal(JSON.parse(text ?? "").revision, 0);
      return call("pinata_memory_edit", {
        expectedRevision: 0,
        text: "Inspect the module.",
        data: { size },
      });
    case 2:
      assert.equal(JSON.parse(text ?? "").revision, 1);
      delegated = performance.now() - issued;
      return codemode
        ? call("codemode", {
            code: "return await tools.pinata_children(" + JSON.stringify(batch) + ")",
          })
        : call("pinata_children", batch);
    case 3:
      return call("pinata_child_wait", { workers });
    case 4: {
      const page = toolPageSchema.safeParse(JSON.parse(text ?? ""));
      if (page.success) {
        assert.equal(page.data.offset, Buffer.byteLength(waitText));
        waitText += page.data.text;
        if (page.data.nextCursor) {
          leadTurn--;
          return call("pinata_page", { cursor: page.data.nextCursor });
        }
      }
      const receipt = childWaitResultSchema.parse(JSON.parse(waitText || text || ""));
      blocked = receipt.status === "capacity_blocked";
      assert.equal(blocked, maxConcurrent === 1);
      if (!blocked) {
        assert.equal(receipt.status, "settled");
        assert.equal(receipt.results.length, size);
      }
      return call("submit_result", { summary: "Delegated", data: { children: size, blocked } });
    }
    case 5:
      return call("pinata_memory_read", {});
    case 6:
      assert.equal(JSON.parse(text ?? "").revision, 1);
      assert.deepEqual(JSON.parse(text ?? "").value, {
        text: "Inspect the module.",
        data: { size },
      });
      return call("submit_result", {
        summary: "Synthesis",
        data: { children: size, blocked: false },
      });
    default:
      throw new Error("Unexpected coordinator turn");
  }
};
provider.setResponses(Array.from({ length: size + 4 }, () => respond));
modelRuntime.registerNativeProvider(provider.provider);
let parentSeed: ArtifactRef | undefined;
const host = await measure("open", () =>
  openHost({
    workspace,
    agentDir,
    directory: join(directory, "run"),
    definitionDirectories: [],
    modelRuntime,
    bootstrapModule: fileURLToPath(new URL("./nested-agents.ts", import.meta.url)),
    parentModel: primary,
    config: { run: { codemode, execution: { maxConcurrent } } },
    parentContext: async () => {
      assert(parentSeed);
      return parentSeed;
    },
    grants: {
      access: "read",
      tools: ["read"],
      workspaces: ["shared"],
      inheritContext: true,
      memory: { scope: "worker", access: "write" },
      delegation: {
        maxDepth: 1,
        agents: ["inspect"],
        models: [alternate],
        tools: ["read"],
        workspaces: ["shared"],
      },
    },
  }),
);
const { runtime, caller } = host;
const artifacts = processArtifacts(host.directory);
let revision = 0;
try {
  const definitions = await measure("discover", () =>
    runtime.query({ kind: "definitions" }, caller),
  );
  assert(definitions.kind === "definitions" && definitions.definitions.length === 2);
  const session = SessionManager.create(workspace, sessions);
  session.appendMessage({ role: "user", content: "Parent note 🍬", timestamp: 1 });
  for (let i = 0; i < entries; i++)
    session.appendMessage({
      role: "user",
      content: "Module " + i + " " + "A manual review of the documentation. ".repeat(6),
      timestamp: i + 2,
    });
  parentSeed = await measure(
    "seed",
    async () =>
      (
        await freezeConversationSeed({
          checkpoint: await checkpointConversation(session, "coordinator", artifacts),
          artifacts,
        })
      ).artifact,
  );
  const start = {
    requestId: "launch",
    command: {
      kind: "create",
      workers: [{ id: "lead", agent: "lead", task: "Coordinate the module inspections." }],
    },
  };
  issued = performance.now();
  const accepted = await measure("accept", () => runtime.execute(start, caller));
  assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
  const wait = () => runtime.wait({}, caller, AbortSignal.timeout(120_000));
  await measure("team", async () => {
    await wait();
    await wait();
  });
  assert.equal(
    firstRequests.size,
    size,
    JSON.stringify(
      Object.values(host.source.snapshot().snapshot.results).map((x) => x.result.summary),
    ).slice(0, 1500),
  );
  assert.deepEqual(await measure("retry", () => runtime.execute(start, caller)), accepted);
  await measure("follow", async () => {
    const follow = await runtime.execute(
      {
        requestId: "done",
        command: {
          kind: "follow_up",
          worker: "lead",
          messageId: "review",
          text: "Synthesize from the recorded results.",
          after: workers.map((worker) => ({ run: caller.run, worker, assignment: 1 })),
        },
      },
      caller,
    );
    assert.equal(follow.status, "accepted", JSON.stringify(follow));
    await wait();
  });
  const snapshot = host.source.snapshot().snapshot;
  assert.equal(Object.keys(snapshot.results).length, size + 2);
  assert.equal(Object.keys(snapshot.attempts).length, size + 2);
  const seeds = new Set<string>();
  for (const [index, id] of workers.entries()) {
    const worker = snapshot.workers[id];
    assert.deepEqual(worker.model, index === 0 ? alternate : primary);
    assert.equal(worker.modelSource?.kind, index === 0 ? "task" : "parent");
    assert.equal(worker.parentAssignment?.worker, "lead");
    assert.equal(worker.grants.memory.scope, "none");
    assert.equal(Boolean(worker.context), seed === "inherit");
    if (worker.context) seeds.add(worker.context.digest);
  }
  assert.equal(seeds.size, seed === "inherit" ? 1 : 0);
  const usage = [];
  for (const { result } of Object.values(snapshot.results)) {
    const { execution, ref } = result;
    assert(
      execution.phase === "ended" &&
        execution.reason === "completed" &&
        execution.cleanup === "confirmed",
      JSON.stringify({ ref, execution, summary: result.summary }),
    );
    assert(result.report && !result.reportingError, result.summary);
    const output = JSON.parse((await artifacts.read(result.report)).toString());
    if (ref.worker === "lead")
      assert.deepEqual(output.data, { children: size, blocked: ref.assignment === 1 && blocked });
    else assert.deepEqual(output, report(workers.indexOf(ref.worker)));
    assert(result.usage.complete);
    usage.push(result.usage.total);
  }
  const first = turns.filter((turn) => turn.tool === "read").map((turn) => turn.ms - delegated);
  assert.equal(first.length, size);
  console.log(
    JSON.stringify({
      size,
      maxConcurrent,
      entries,
      codemode,
      seed,
      seedBytes: parentSeed.size,
      phases,
      turns,
      usage,
      blocked,
      first: first[0],
      p95: first[Math.ceil(first.length * 0.95) - 1],
      last: first.at(-1),
    }),
  );
} finally {
  const closed = await measure("close", () => host.close());
  assert.equal(closed.status, "closed");
  revision = closed.revision;
}
const saved = await measure("inspect", () => inspectStore(host.directory));
assert.equal(saved.frames.length, revision);
assert(!saved.owner && !saved.tail.length);
console.log(
  JSON.stringify({
    passed: true,
    revision,
    phases,
    retained: await retainedBytes(host.directory),
    peakRssKiB: process.resourceUsage().maxRSS,
  }),
);
