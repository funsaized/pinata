import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelRef } from "../../engine/contracts/index.ts";
import { openHost } from "../../engine/host/index.ts";

const model = (id: string, thinking: ModelRef["thinking"] = "off"): ModelRef => ({
  provider: "nested-models",
  id,
  thinking,
});
const approved = model("approved", "low");
const unavailable = model("missing");
const worker = (agent: string, override?: ModelRef) => ({
  agent,
  task: "Inspect the project.",
  ...(override ? { model: override } : {}),
});

async function nestedHost(t: TestContext, models?: ModelRef[]) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-nested-models-")));
  const workspace = join(directory, "project");
  const agentDir = join(directory, "pi");
  await Promise.all([mkdir(workspace), mkdir(agentDir)]);
  await promisify(execFile)("git", ["init", "--quiet", workspace]);
  const agents = ["scout", "review", "plain", "unresolved"];
  const defined = "model: nested-models/defined\nmodelSettings: { reasoning: { effort: high } }";
  for (const [name, fields] of Object.entries({
    lead: `handoffs: [${agents.join(", ")}]\npinata: { delegation: { maxDepth: 1 } }`,
    scout: defined,
    review: defined,
    plain: "",
  }))
    await writeFile(
      join(agentDir, `${name}.md`),
      `---\nschemaVersion: 1\nname: ${name}\nhandoffDescription: Inspect the project.\n${fields}\n---\nInspect.\n`,
    );
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const provider = fauxProvider({
    provider: "nested-models",
    models: ["lead", "configured", "defined", "general", "approved"].map((id) => ({ id })),
  });
  // Hold the only slot so each child request uses the same active parent assignment.
  let entered = (): void => {};
  let release = (): void => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  provider.setResponses([
    async () => {
      entered();
      await held;
      return fauxAssistantMessage("Done.");
    },
  ]);
  modelRuntime.registerNativeProvider(provider.provider);
  const host = await openHost({
    directory: join(directory, "run"),
    workspace,
    agentDir,
    definitionDirectories: [agentDir],
    modelRuntime,
    grants: {
      access: "read",
      tools: [],
      workspaces: ["shared"],
      inheritContext: false,
      memory: { scope: "none", access: "read" },
      delegation: {
        maxDepth: 1,
        agents,
        tools: [],
        workspaces: ["shared"],
        ...(models ? { models } : {}),
      },
    },
    config: {
      personal: { models: { scout: model("configured", "medium"), default: model("general") } },
      project: { fallbacks: { scout: [model("general")], review: [model("general"), approved] } },
      run: { execution: { maxConcurrent: 1 } },
    },
  });
  t.after(async () => {
    release();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const created = await host.runtime.execute(
    {
      requestId: "start",
      command: {
        kind: "create",
        config: { models: { default: model("general") } },
        workers: [worker("lead", model("lead"))],
      },
    },
    host.caller,
  );
  assert.equal(created.status, "accepted", JSON.stringify(created));
  await started;
  const child = host.runtime.bindChild({ run: host.caller.run, worker: "lead", assignment: 1 });
  return {
    add: (requestId: string, workers: ReturnType<typeof worker>[]) =>
      child.execute({ requestId, command: { kind: "add", workers } }),
    workers: () => host.source.snapshot().snapshot.workers,
  };
}

test(
  "a parent cannot override child models by default, and omission respects the frozen run",
  { timeout: 15_000 },
  async (t) => {
    const { add, workers } = await nestedHost(t);
    // The first definition is deliberately missing. Check the entire grant before resolving any worker.
    const denied = await add("override", [worker("unresolved"), worker("scout", approved)]);
    assert(denied.status === "rejected");
    assert.equal(denied.error.code, "capability_denied");
    assert.equal(denied.error.field, "model");
    assert.deepEqual(Object.keys(workers()), ["lead"]);
    const accepted = await add("defaults", [worker("scout"), worker("review"), worker("plain")]);
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    const changed = await add("defaults", [{ ...worker("scout"), model: approved }]);
    assert(changed.status === "rejected");
    assert.equal(changed.error.code, "conflict");
    const { scout, review, plain } = workers();
    assert.deepEqual(scout.model, model("configured", "medium"));
    assert.deepEqual(scout.modelSource, { kind: "agent-config", layer: "personal" });
    assert.deepEqual(review.model, model("defined", "high"));
    assert.deepEqual(review.modelSource, { kind: "definition" });
    assert.deepEqual(plain.model, model("general"));
    assert.deepEqual(plain.modelSource, { kind: "default-config", layer: "run" });
  },
);

test(
  "a model grant authorizes only exact overrides and fallback choices at the last delegation depth",
  { timeout: 15_000 },
  async (t) => {
    const { add, workers } = await nestedHost(t, [approved, unavailable]);
    for (const [index, override] of [
      { ...approved, provider: "other" },
      { ...approved, id: "unknown" },
      model("approved", "high"),
    ].entries()) {
      const denied = await add(`denied-${index}`, [worker("plain"), worker("scout", override)]);
      assert(denied.status === "rejected");
      assert.equal(denied.error.code, "capability_denied");
      assert.deepEqual(Object.keys(workers()), ["lead"]);
    }
    const unsupported = await add("unavailable", [worker("scout", unavailable)]);
    assert(unsupported.status === "rejected");
    assert.equal(unsupported.error.code, "unsupported");
    const requests = [worker("scout"), worker("review", unavailable), worker("plain", approved)];
    const accepted = await add("allowed", requests);
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    assert.deepEqual(await add("allowed", requests), accepted);
    const { scout, review, plain } = workers();
    assert.deepEqual(scout.model, model("configured", "medium"));
    assert.deepEqual(review.model, approved);
    assert.deepEqual(review.modelSource, { kind: "fallback", index: 2, layer: "project" });
    assert.deepEqual(plain.model, approved);
    assert.deepEqual(plain.modelSource, { kind: "task" });
    assert.equal(plain.grants.delegation.models, undefined);
  },
);
