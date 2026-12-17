import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createReadToolDefinition,
  loadSkills,
  SettingsManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { WorkerResources, type WorkerExtension } from "../../engine/agent/resources.ts";

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pinata-worker-resources-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent");
  const skill = join(cwd, "explicit", "SKILL.md");
  await mkdir(join(cwd, "explicit"));
  await mkdir(join(agentDir, "skills", "other"), { recursive: true });
  await writeFile(
    skill,
    "---\nname: explicit\ndescription: Use only when assigned.\n---\nAssigned",
  );
  await writeFile(
    join(agentDir, "skills", "other", "SKILL.md"),
    "---\nname: other\ndescription: Unselected.\n---\nOther",
  );
  await writeFile(join(cwd, "AGENTS.md"), "Different from the frozen contents");
  const open = () => {
    const files = {
      agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Frozen instructions" }],
    };
    const append = ["Worker definition", "Additional instructions"];
    const skills = loadSkills({ cwd, agentDir, skillPaths: [skill], includeDefaults: false });
    assert.equal(skills.skills.length, 1);
    const factories: WorkerExtension[] = [
      (pi) => {
        let calls = 0;
        const remove = pi.on("tool_call", async () => ({ block: true, reason: "removed" }));
        pi.on("tool_call", async () => ({ block: true, reason: "call " + ++calls }));
        remove();
        pi.on("before_provider_request", async () => {});
      },
      (pi) => {
        pi.registerTool(createReadToolDefinition(cwd));
      },
    ];
    const loader = new WorkerResources({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      disabledBuiltinExtensions: ["mcp"],
      extensionFactories: factories,
      agentsFilesOverride: () => files,
      skillsOverride: () => skills,
      systemPromptOverride: () => undefined,
      appendSystemPromptOverride: () => append,
    });
    loader.initialize({ files, append, skills }, factories);
    return loader;
  };
  return { open, cwd };
}

function resources(loader: ResourceLoader) {
  const { extensions, errors, warnings } = loader.getExtensions();
  return {
    extensions: extensions.map(({ handlers, tools, ...info }) => ({
      ...info,
      handlers: Array.from(handlers, ([name, list]) => [name, list.length]),
      tools: Array.from(tools, ([name, { definition, sourceInfo }]) => [
        name,
        definition.parameters,
        sourceInfo,
      ]),
    })),
    errors,
    warnings,
    files: loader.getAgentsFiles(),
    skills: loader.getSkills(),
    system: loader.getSystemPrompt(),
    append: loader.getAppendSystemPrompt(),
    prompts: loader.getPrompts(),
    themes: loader.getThemes(),
    systemSource: loader.getSystemPromptSource(),
    appendSources: loader.getAppendSystemPromptSources(),
  };
}

test("headless worker resources match a full Pi reload, down to tool sources and handlers", async (t) => {
  const { open } = await fixture(t);
  const loader = open();
  const initial = resources(loader);
  assert.deepEqual(
    initial.skills.skills.map((skill) => skill.name),
    ["explicit"],
  );
  assert.equal(initial.files.agentsFiles[0].content, "Frozen instructions");
  assert.deepEqual(initial.extensions[0].handlers, [
    ["tool_call", 1],
    ["before_provider_request", 1],
  ]);
  await loader.reload();
  assert.deepEqual(resources(loader), initial);
});

test("worker registration and replay keep separate handler state, runtimes and tools", async (t) => {
  const { open, cwd } = await fixture(t);
  const left = open(),
    right = open();
  const call = async (loader: ResourceLoader) => {
    const handlers = loader.getExtensions().extensions[0].handlers.get("tool_call");
    assert(handlers?.length === 1);
    return handlers[0]({ toolName: "read" }, { cwd });
  };
  const first = left.getExtensions(),
    second = right.getExtensions();
  assert.notEqual(first.runtime, second.runtime);
  assert.notEqual(
    first.extensions[1].tools.get("read")?.definition,
    second.extensions[1].tools.get("read")?.definition,
  );
  assert.deepEqual(await call(left), { block: true, reason: "call 1" });
  assert.deepEqual(await call(left), { block: true, reason: "call 2" });
  assert.deepEqual(await call(right), { block: true, reason: "call 1" });
  await left.reload();
  assert.deepEqual(await call(left), { block: true, reason: "call 1" });
  assert.deepEqual(await call(right), { block: true, reason: "call 2" });
});
