import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openHost } from "../../engine/host/index.ts";
import { dependencyList, readDependency } from "../../engine/agent/dependencies.ts";
import {
  processArtifacts,
  processBriefSchema,
  processManifestSchema,
  readRecord,
} from "../../engine/backends/process-transport.ts";
import { serializeProcessBrief } from "../../engine/backends/process.ts";
import { canonicalJson } from "../../engine/contracts/digest.ts";
import { dependencyPageSchema } from "../../engine/contracts/dependencies.ts";
import type { AssignmentResult } from "../../engine/contracts/lifecycle.ts";
import { piFixture } from "./rewrite-pi-fixture.ts";
import {
  dependencyAnswer,
  installDependencyProvider,
} from "./fixtures/rewrite-dependency-provider.ts";

test("an index without its source rechecks the full dependency and its identity", async (t) => {
  const result: AssignmentResult = {
    ref: { run: "run", worker: "base", assignment: 1 },
    summary: "é🍬" + "a".repeat(16 * 1024 * 1024) + "last",
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
    artifacts: [],
    usage: { expectedAttempts: [], observations: [], complete: true },
  };
  const bytes = Buffer.from(canonicalJson(result));
  const artifact = { digest: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  const other = { ...result.ref, assignment: 2 };
  let reads = 0;
  const launch = {
    brief: {
      task: "consume",
      context: [],
      dependencies: [result.ref, other].map((ref) => ({ ref, artifact, result })),
    },
    artifacts: {
      put: async () => artifact,
      read: async () => {
        reads++;
        return bytes;
      },
    },
  };
  const read = (offset: number, ref = result.ref) =>
    readDependency(launch, { kind: "result", ref, offset });
  const page = await read(0);
  assert(page.kind === "result");
  const offset = page.total - 200;
  const tail = await read(offset);
  assert(tail.kind === "result");
  assert.equal(tail.text, bytes.toString().slice(offset));
  await assert.rejects(read(offset, other), /different assignment identity/);
  bytes[1] ^= 1;
  await assert.rejects(read(offset), /integrity failure/);
  bytes[1] ^= 1;
  assert.deepEqual(await read(offset), tail);
  assert.equal(reads, 5);

  const directory = await mkdtemp(join(tmpdir(), "pinata-dependency-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = processArtifacts(directory);
  assert.deepEqual(await files.put(bytes), artifact);
  const fromFile = (offset: number, ref = result.ref) =>
    readDependency({ ...launch, artifacts: files }, { kind: "result", ref, offset });
  assert.deepEqual(await fromFile(0), page);
  assert.deepEqual(await fromFile(offset), tail);
  assert.deepEqual(await Promise.all([fromFile(offset), fromFile(0)]), [tail, page]);
  await assert.rejects(fromFile(page.text.indexOf("🍬") + 1), { code: "invalid_input" });
  await assert.rejects(fromFile(page.total + 1, other), /different assignment identity/);
  await assert.rejects(fromFile(page.total + 1), { code: "invalid_input" });
  const end = await fromFile(page.total);
  assert(end.kind === "result");
  assert.equal(end.text, "");
  assert.equal(end.next, undefined);
  bytes[1] ^= 1;
  await writeFile(join(directory, "artifacts", artifact.digest), bytes);
  await assert.rejects(fromFile(offset), { code: "conflict" });
});

test("large results retain exact offsets across split pairs, escaped pages and edits", async () => {
  const result: AssignmentResult = {
    ref: { run: "run", worker: "base", assignment: 1 },
    summary: "",
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
    artifacts: [],
    usage: { expectedAttempts: [], observations: [], complete: true },
  };
  const marker = '"summary":"';
  const prefix = canonicalJson(result).indexOf(marker) + marker.length;
  // Put a pair across two successive 12,000-unit boundaries. Escapes and
  // three-byte characters force a smaller page to fit the wire limit.
  result.summary =
    "a".repeat(11_999 - prefix) +
    "🍬" +
    "é".repeat(11_998) +
    "🍬" +
    "\\".repeat(600) +
    "漢".repeat(14_000) +
    "abc".repeat(2_000_000);
  const text = canonicalJson(result);
  const bytes = Buffer.from(text);
  const artifact = { digest: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  const launch = {
    brief: { task: "consume", context: [], dependencies: [{ ref: result.ref, result, artifact }] },
    artifacts: { put: async () => artifact, read: async () => bytes },
  };
  const read = (offset: number) =>
    readDependency(launch, { kind: "result", ref: result.ref, offset });
  for (const offset of [
    0,
    1,
    11_998,
    11_999,
    12_001,
    23_999,
    24_001,
    40_123,
    text.length - 1,
    text.length,
  ]) {
    const page = await read(offset);
    assert(page.kind === "result");
    assert.equal(page.offset, offset);
    assert.equal(page.total, text.length);
    assert.equal(page.text, text.slice(offset, page.next));
    assert(Buffer.byteLength(canonicalJson(page)) <= 32_768);
    assert.equal(Buffer.from(page.text).toString(), page.text);
    if (offset === 0) assert.equal(page.next, 11_999);
    if (offset === 24_001) assert.equal(page.next, offset + 6_000);
    if (offset === text.length) assert.equal(page.next, undefined);
  }
  for (const offset of [12_000, 24_000, text.length + 1])
    await assert.rejects(read(offset), { code: "invalid_input" });
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(read(0), /integrity failure/);
  bytes[bytes.length - 1] ^= 1;
  bytes[prefix] = 0xff;
  artifact.digest = createHash("sha256").update(bytes).digest("hex");
  const historical = await read(1);
  assert(historical.kind === "result");
  assert.equal(historical.text, bytes.toString("utf8").slice(1, historical.next));
});

test("dependency lists fill the exact wire limit including a wider next offset", () => {
  const dependencies = Array.from({ length: 11 }, (_, index) => ({
    ref: { run: "run", worker: "base", assignment: index + 1 },
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" } as const,
    summary: '漢🍬"\u0001'.repeat(25),
    summaryComplete: true,
    artifact: { digest: "0".repeat(64), size: 1 },
  }));
  const expected = {
    kind: "list",
    offset: 8,
    total: 11,
    entries: dependencies.slice(8, 10),
    next: 10,
  };
  const second = dependencies[9].ref;
  second.run += "x".repeat(32_768 - Buffer.byteLength(canonicalJson(expected)));
  const full = dependencyList(dependencies, 8);
  assert.equal(Buffer.byteLength(canonicalJson(full)), 32_768);
  assert.deepEqual(full, expected);
  second.run += "x";
  const shorter = dependencyList(dependencies, 8);
  assert.deepEqual(shorter, { ...expected, entries: [dependencies[8]], next: 9 });
  assert.deepEqual(dependencyList(dependencies, 11), {
    kind: "list",
    offset: 11,
    total: 11,
    entries: [],
  });
});

test("dependency reads select the first current match before asking for any bytes", async () => {
  const ref = { run: 'run-"🍬', worker: "base", assignment: 3 };
  const artifacts = new Map<string, Buffer>();
  function publish(summary: string) {
    const result: AssignmentResult = {
      ref,
      summary,
      execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
      artifacts: [],
      usage: { expectedAttempts: [], observations: [], complete: true },
    };
    const bytes = Buffer.from(canonicalJson(result));
    const digest = createHash("sha256").update(bytes).digest("hex");
    artifacts.set(digest, bytes);
    return { ref, result, artifact: { digest, size: bytes.length } };
  }
  const first = publish("first");
  const last = publish("last");
  const dependencies = [{ ...first, ref: { ...ref, run: "elsewhere" } }, last];
  const reads: string[] = [];
  const launch = {
    brief: { task: "consume", context: [], dependencies },
    artifacts: {
      async put(): Promise<never> {
        assert.fail("unexpected publication");
      },
      async read({ digest }: { digest: string }) {
        reads.push(digest);
        const bytes = artifacts.get(digest);
        assert(bytes);
        return bytes;
      },
    },
  };
  const read = () => readDependency(launch, { kind: "result", ref });
  await read();
  dependencies[0] = first;
  await read();
  dependencies.pop();
  for (const other of [{ worker: "other" }, { assignment: 1 }, { run: "other" }]) {
    dependencies[0] = { ...first, ref: { ...ref, ...other } };
    await assert.rejects(read(), { code: "capability_denied" });
  }
  assert.deepEqual(reads, [last.artifact.digest, first.artifact.digest]);
});

test("dependency fan-in previews stay bounded while every exact result remains readable", async () => {
  const summary = 'Evidence 🙂 \\"\u0001 with a long retained answer. '.repeat(3000);
  const result: AssignmentResult = {
    ref: { run: "run", worker: "base", assignment: 1 },
    summary,
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
    artifacts: [],
    usage: { expectedAttempts: [], observations: [], complete: true },
  };
  const bytes = Buffer.from(canonicalJson(result));
  const artifact = { digest: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  const dependencies = Array.from({ length: 1000 }, (_, index) => ({
    ref: { ...result.ref, assignment: index + 1 },
    result: { ...result, ref: { ...result.ref, assignment: index + 1 } },
    artifact,
  }));
  let offset = 0;
  const assignments: number[] = [];
  while (true) {
    const page = dependencyList(dependencies, offset);
    dependencyPageSchema.parse(page);
    assert(Buffer.byteLength(canonicalJson(page)) < 10_000);
    assert(
      page.entries.every(
        (entry) =>
          !entry.summaryComplete && Buffer.from(entry.summary).toString("utf8") === entry.summary,
      ),
    );
    assignments.push(...page.entries.map((entry) => entry.ref.assignment));
    if (page.next === undefined) break;
    offset = page.next;
  }
  assert.deepEqual(
    assignments,
    Array.from({ length: 1000 }, (_, index) => index + 1),
  );
  const launch = {
    brief: { task: "consumer", context: [], dependencies: [dependencies[0]] },
    artifacts: {
      put: async () => artifact,
      read: async () => bytes,
    },
  };
  assert.deepEqual(processBriefSchema.parse(launch.brief), launch.brief);
  const wire = serializeProcessBrief(launch.brief, {});
  assert(wire.length < 4000);
  const compactLaunch = {
    ...launch,
    brief: processBriefSchema.parse(JSON.parse(wire.toString("utf8"))),
  };
  assert.deepEqual(
    dependencyList(compactLaunch.brief.dependencies),
    dependencyList(launch.brief.dependencies),
  );
  let text = "";
  offset = 0;
  while (true) {
    const page = await readDependency(compactLaunch, { kind: "result", ref: result.ref, offset });
    assert.equal(page.kind, "result");
    if (page.kind !== "result") throw new Error("Expected result page");
    assert(Buffer.byteLength(canonicalJson(page)) <= 32_768);
    assert(page.text.length <= 12_000 && Buffer.from(page.text).toString("utf8") === page.text);
    text += page.text;
    if (page.next === undefined) break;
    offset = page.next;
  }
  assert.equal(text, bytes.toString("utf8"));
  // A cached result can never supply authorization or cover a change outside
  // the requested page. The fixture deliberately returns the same array.
  const seek = text.indexOf("🙂", 24000);
  assert(seek > 24000);
  const request = { kind: "result", ref: result.ref, offset: seek };
  await assert.rejects(readDependency(compactLaunch, { ...request, offset: seek + 1 }), {
    code: "invalid_input",
  });
  bytes[0] ^= 1;
  await assert.rejects(readDependency(compactLaunch, request), /integrity failure/);
  bytes[0] ^= 1;
  const sought = await readDependency(compactLaunch, request);
  assert(sought.kind === "result");
  assert.equal(sought.text, text.slice(seek, sought.next));
  await assert.rejects(
    readDependency(
      { ...compactLaunch, brief: { ...compactLaunch.brief, dependencies: [] } },
      request,
    ),
    { code: "capability_denied" },
  );
  await assert.rejects(
    readDependency(
      { ...launch, brief: { ...launch.brief, dependencies: [dependencies[1]] } },
      { ...request, ref: dependencies[1].ref },
    ),
    /different assignment identity/,
  );
  await assert.rejects(
    readDependency(launch, { kind: "result", ref: { ...result.ref, assignment: 2 } }),
    { code: "capability_denied" },
  );
  await assert.rejects(
    readDependency(launch, { kind: "result", ref: result.ref, offset: text.length + 1 }),
    {
      code: "invalid_input",
    },
  );
  const changed = Buffer.from(
    canonicalJson({ ...result, summary: "same ref, changed retained bytes" }),
  );
  await assert.rejects(
    readDependency(
      { ...launch, artifacts: { ...launch.artifacts, read: async () => changed } },
      { kind: "result", ref: result.ref },
    ),
    /integrity failure/,
  );
  await assert.rejects(
    readDependency(launch, { kind: "result", ref: result.ref, artifact }),
    /Unrecognized key/,
  );
  const oversized = dependencies.slice(0, 12).map((entry) => ({
    ...entry,
    ref: { ...entry.ref, run: "界".repeat(1300) },
    result: { ...entry.result, summary: "\u0001".repeat(512) },
  }));
  const seen: number[] = [];
  offset = 0;
  for (;;) {
    const page = dependencyList(oversized, offset);
    assert(Buffer.byteLength(canonicalJson(page)) <= 32_768);
    seen.push(...page.entries.map((entry) => entry.ref.assignment));
    if (page.next === undefined) break;
    assert(page.next > offset, "Each nonterminal page must advance");
    offset = page.next;
  }
  assert.deepEqual(
    seen,
    oversized.map((entry) => entry.ref.assignment),
  );
  assert.throws(
    () => dependencyList([{ ...oversized[0], ref: { ...result.ref, run: "界".repeat(20_000) } }]),
    /page metadata limit/,
  );
  const secondResult = {
    ...result,
    ref: { ...result.ref, assignment: 2 },
    summary: "second result",
  };
  const secondBytes = Buffer.from(canonicalJson(secondResult));
  const secondArtifact = {
    digest: createHash("sha256").update(secondBytes).digest("hex"),
    size: secondBytes.length,
  };
  const twoAssignments = {
    brief: {
      ...launch.brief,
      dependencies: [
        ...launch.brief.dependencies,
        { ref: secondResult.ref, result: secondResult, artifact: secondArtifact },
      ],
    },
    artifacts: {
      ...launch.artifacts,
      read: async (ref: typeof artifact) =>
        ref.digest === secondArtifact.digest ? secondBytes : bytes,
    },
  };
  const secondPage = await readDependency(twoAssignments, {
    kind: "result",
    ref: secondResult.ref,
  });
  assert.equal(secondPage.kind, "result");
  if (secondPage.kind === "result")
    assert.equal(JSON.parse(secondPage.text).summary, "second result");
});

test(
  "a real read-only Pi worker can page its complete predecessor result without an expanded tool grant",
  { timeout: 30_000 },
  async (t) => {
    const answer = "Retained dependency evidence 🙂. ".repeat(2000);
    let text = "";
    let initialBriefLength = 0;
    const world = await piFixture(t, (context) => {
      const messages = JSON.stringify(context.messages);
      if (!messages.includes("DEPENDENT_TASK")) return fauxAssistantMessage(answer);
      const response = context.messages.findLast(
        (message) => message.role === "toolResult" && message.toolName === "pinata_dependency",
      );
      let offset = 0;
      if (response?.role === "toolResult") {
        const content = response.content.find((entry) => entry.type === "text");
        if (content?.type !== "text") throw new Error("Dependency page was not returned");
        const page = dependencyPageSchema.parse(JSON.parse(content.text));
        if (page.kind !== "result") throw new Error("Expected a result page");
        text += page.text;
        if (page.next === undefined)
          return fauxAssistantMessage("Read complete dependency evidence");
        offset = page.next;
      } else {
        initialBriefLength = messages.length;
        assert(messages.includes("pinata_dependency"));
        assert(!messages.includes(answer));
      }
      return fauxAssistantMessage([
        fauxToolCall("pinata_dependency", {
          kind: "result",
          ref: { run: world.caller.run, worker: "base", assignment: 1 },
          offset,
        }),
      ]);
    });
    const receipt = await world.runtime.execute(
      {
        requestId: "dependency-pages",
        command: {
          kind: "create",
          workers: [
            { id: "base", agent: "fixture", task: "BASE_TASK" },
            { id: "consumer", agent: "fixture", task: "DEPENDENT_TASK", after: ["base"] },
          ],
        },
      },
      world.caller,
    );
    assert.equal(receipt.status, "accepted");
    const result = await world.runtime.wait({}, world.caller, AbortSignal.timeout(25_000));
    assert.equal(result.status, "settled");
    assert(
      result.results.every(
        (entry) => entry.execution.phase === "ended" && entry.execution.reason === "completed",
      ),
    );
    assert(initialBriefLength < 15_000);
    assert.equal(JSON.parse(text).summary, answer);
    const state = await world.runtime.query({ kind: "status" }, world.caller);
    if (state.kind !== "status") throw new Error("Missing state");
    assert.deepEqual(state.state.workers.consumer.tools, ["read"]);
  },
);

test(
  "a process worker receives only scoped dependency result paging without extra file or child tools",
  { skip: !["linux", "darwin"].includes(process.platform), timeout: 40_000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-process-dependency-")));
    const workspace = join(directory, "workspace");
    const agentDir = join(directory, "agent");
    const definitions = join(directory, "definitions");
    await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(definitions)]);
    await writeFile(
      join(definitions, "reader.md"),
      "---\nschemaVersion: 1\nname: reader\nhandoffDescription: Inspect dependency results.\ntools: [read]\npinata:\n  access: read\n---\nRead only the assigned dependency results.\n",
    );
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    installDependencyProvider(modelRuntime, agentDir);
    const host = await openHost({
      workspace,
      directory: join(directory, "run"),
      agentDir,
      definitionDirectories: [definitions],
      modelRuntime,
      bootstrapModule: fileURLToPath(
        new URL("./fixtures/rewrite-dependency-provider.ts", import.meta.url),
      ),
      parentModel: { provider: "dependency-fixture", id: "script", thinking: "off" },
      config: { run: { backend: "process", codemode: false, setup: false } },
    });
    t.after(async () => {
      await host.close("Process dependency test complete");
      await rm(directory, { recursive: true, force: true });
    });
    const receipt = await host.runtime.execute(
      {
        requestId: "process-dependencies",
        command: {
          kind: "create",
          workers: [
            { id: "base", agent: "reader", task: "PROCESS_BASE_TASK" },
            { id: "consumer", agent: "reader", task: "PROCESS_DEPENDENT_TASK", after: ["base"] },
          ],
        },
      },
      host.caller,
    );
    assert.equal(receipt.status, "accepted");
    const ended = await host.runtime.wait({}, host.caller, AbortSignal.timeout(30_000));
    assert.equal(
      ended.status,
      "settled",
      JSON.stringify({ wait: ended, diagnostics: host.runtime.diagnostics() }),
    );
    assert(
      ended.results.every(
        (result) => result.execution.phase === "ended" && result.execution.reason === "completed",
      ),
      JSON.stringify(ended),
    );
    const workers = join(directory, "run", "workers");
    const manifests = await Promise.all(
      (await readdir(workers)).map((id) =>
        readRecord(join(workers, id, "manifest.json"), processManifestSchema),
      ),
    );
    const consumer = manifests.find((manifest) => manifest?.launch.ref.worker === "consumer");
    assert(consumer);
    const artifacts = processArtifacts(consumer.launch.storeDirectory);
    const wireBytes = await artifacts.read(consumer.launch.brief);
    const wire = processBriefSchema.parse(JSON.parse(Buffer.from(wireBytes).toString("utf8")));
    assert.equal(wire.dependencies.length, 1);
    const [dependency] = wire.dependencies;
    assert("result" in dependency);
    assert.equal(dependency.result.summary, dependencyAnswer);

    const observation = JSON.parse(
      await readFile(join(agentDir, "dependency-observed.json"), "utf8"),
    );
    assert.equal(observation.summary, dependencyAnswer);
    assert(observation.pages > 1 && observation.initialBriefBytes < 15_000);
    assert.deepEqual(observation.tools.sort(), [
      "pinata_dependency",
      "pinata_message",
      "read",
      "submit_result",
    ]);
    const state = await host.runtime.query({ kind: "status" }, host.caller);
    assert(state.kind === "status");
    assert.equal(state.state.workers.consumer.access, "read");
    assert.deepEqual(state.state.workers.consumer.tools, ["read"]);
  },
);
