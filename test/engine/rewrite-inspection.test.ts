import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { canonicalJson } from "../../engine/contracts/index.ts";
import { runCli } from "../../engine/headless/main.ts";
import { DurableStore } from "../../engine/storage/index.ts";
import { openHost } from "./fixtures/rewrite-cli-factory.ts";
import { MemoryTerminal } from "./rewrite-ui-fixture.ts";

async function invoke(args: string[], terminal?: MemoryTerminal) {
  let out = "",
    error = "";
  const code = await runCli(args, {
    out: (text) => (out += text),
    error: (text) => (error += text),
    input: async () => "",
    signal: AbortSignal.timeout(10000),
    terminal,
  });
  return { out, error, code };
}

async function local(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pinata-inspection-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = join(root, "project  with spaces");
  const agentDir = join(root, "agent");
  await Promise.all([mkdir(workspace), mkdir(agentDir)]);
  return { workspace, agentDir, options: ["--workspace", workspace, "--agent-dir", agentDir] };
}

test("inspection rejects conflicting flags and ambiguous run arguments", async () => {
  for (const args of [
    ["logs", "--latest"],
    ["status", "--latest", "elsewhere"],
    ["runs", "id"],
    ["status", "--json", "--human"],
    ["view", "--human"],
    ["query", "--human"],
    ["agents", "show", "a", "b"],
    ["doctor", "--bootstrap", "a.js"],
    ["config", "explain", "--definitions", "."],
    ["config", "other"],
    ["result", "--since", "5"],
    ["runs", "--latest"],
  ]) {
    const result = await invoke(args);
    assert.equal(result.code, 2, args.join(" "));
    assert(result.error);
  }
  const mistaken = await invoke(["status", "this-is-only-a-run-id"]);
  assert.match(mistaken.error, /pinata runs/);
});

test("latest and runs skip damaged evidence and open a saved source without acquiring ownership", async (t) => {
  const { workspace } = await local(t);
  const args = ["--workspace", workspace];
  const latest = ["status", "--latest", ...args];
  assert.equal((await invoke(latest)).code, 2);
  assert.deepEqual(JSON.parse((await invoke(["runs", ...args, "--json"])).out), {
    runs: [],
    skipped: 0,
  });
  assert.deepEqual(await readdir(workspace), []);
  const runs = join(workspace, ".pinata", "runs");
  for (const [run, createdAt] of [
    ["older", "2026-10-01T10:00:00+02:00"],
    ["chosen", "2026-10-01T09:00:00Z"],
    ["same-time", "2026-10-01T09:00:00Z"],
    ["broken", "2026-10-02T10:00:00Z"],
  ]) {
    const directory = join(runs, run);
    const store = await DurableStore.open({
      directory,
      manifest: { workspace, run, schemaVersion: 1, store: directory, createdAt },
    });
    await store.close();
  }
  await writeFile(join(runs, "broken", "journal.jsonl"), "corrupt");
  await mkdir(join(runs, "incomplete"));
  await writeFile(
    join(runs, "incomplete", "run.json"),
    JSON.stringify({
      schemaVersion: 1,
      workspace,
      run: "undated",
      store: join(runs, "incomplete"),
    }),
  );
  const before = await readdir(runs, { recursive: true });
  const human = await invoke(["runs", ...args]);
  assert.match(human.out, /chosen/);
  assert(human.out.includes(join(runs, "chosen")));
  assert.match(human.out, /Skipped 1/);
  const chosen = await invoke([...latest, "--json"]);
  assert.equal(chosen.code, 0, chosen.error);
  assert.equal(JSON.parse(chosen.out).response.result.state.run, "chosen");
  assert.match(chosen.error, /Skipped 2.*\nSelected chosen/);
  const terminal = new MemoryTerminal();
  const viewing = invoke(["view", "--latest", ...args], terminal);
  const deadline = Date.now() + 5000;
  while (!terminal.input) {
    assert(Date.now() < deadline);
    await tick();
  }
  terminal.input("\x1b[1;2A");
  const observed = await viewing;
  assert.equal(observed.code, 0, observed.error);
  assert.match(observed.error, /Selected chosen/);
  assert.equal(terminal.stops, 1);
  assert.deepEqual(await readdir(runs, { recursive: true }), before);
  assert.equal(await readFile(join(runs, "broken", "journal.jsonl"), "utf8"), "corrupt");
});

test("saved human output preserves default formatting, canonical replies, cursors and owner evidence", async (t) => {
  const { workspace, agentDir } = await local(t);
  const host = await openHost({ workspace, agentDir });
  try {
    const receipt = await host.runtime.execute(
      {
        requestId: "inspect",
        command: {
          kind: "launch",
          workers: [{ agent: "scout", task: "Search 🍬 文件. PASSWORD=hidden" }],
        },
      },
      host.caller,
    );
    assert.equal(receipt.status, "accepted");
    assert.equal(
      (await host.runtime.wait({}, host.caller, AbortSignal.timeout(10000))).status,
      "settled",
    );
    const { directory } = host;
    const owner = await readFile(join(directory, "owner", "claim.json"));
    const journal = await readFile(join(directory, "journal.jsonl"));
    for (const [command, pattern] of [
      ["status", /scout\/1  completed  cleanup confirmed/],
      ["result", /Scripted CLI completion/],
      ["conversation", /Scripted CLI completion/],
      ["changes", /No retained snapshot/],
      ["logs", /settled scout\/1/],
    ] as const) {
      const args = [
        command,
        directory,
        ...(["status", "logs"].includes(command) ? [] : ["scout", "1"]),
      ];
      const human = await invoke([...args, "--human"]);
      assert.equal(human.code, 0, human.error);
      assert.match(human.out, pattern);
      assert(!human.out.includes("\x1b"));
      assert.doesNotMatch(human.out, /hidden/);
      if (command === "conversation") assert.match(human.out, /🍬 文件/);
      const standard = await invoke(args);
      const machine = await invoke([...args, "--json"]);
      const reply = JSON.parse(machine.out);
      assert.equal(machine.out, canonicalJson(reply) + "\n");
      assert.deepEqual(JSON.parse(standard.out), reply);
      assert.equal(standard.out, JSON.stringify(JSON.parse(standard.out), null, 2) + "\n");
    }
    const latest = await invoke(["status", "--latest", "--workspace", workspace, "--human"]);
    assert.match(latest.error, /Selected/);
    assert.match(latest.out, /scout\/1/);
    const logs = await invoke(["logs", directory, "--since", "1", "--human"]);
    assert.doesNotMatch(logs.out, /#1 /);
    assert.match(logs.out, /Cursor/);
    assert.equal((await invoke(["logs", directory, "--since", "broken", "--human"])).code, 2);
    assert.equal(
      (await invoke(["conversation", directory, "scout", "--human", "--cursor", "bad"])).code,
      2,
    );
    assert.deepEqual(await readFile(join(directory, "owner", "claim.json")), owner);
    assert.deepEqual(await readFile(join(directory, "journal.jsonl")), journal);
  } finally {
    assert.equal((await host.close()).status, "closed");
  }
});

test("human discovery distinguishes absent, empty and invalid directories and reports selected files", async (t) => {
  const { options, workspace } = await local(t);
  const agents = async (...args: string[]) => invoke(["agents", ...args, ...options, "--human"]);
  assert.match((await agents("show", "reviewer")).out, /requests write.*bash/);
  assert.match((await agents("list")).out, /@scout/);
  const missing = join(workspace, "missing");
  const rejected = await agents("validate", "--definitions", missing);
  assert.equal(rejected.code, 2);
  assert(rejected.error.includes(missing));
  await mkdir(missing);
  const validate = () => agents("validate", "--definitions", missing);
  assert.match((await validate()).out, /0 agents/);
  await writeFile(join(missing, "broken.md"), "---\nname: broken\n---\nHello");
  await writeFile(join(missing, "Invalid.md"), "Hello");
  await writeFile(
    join(missing, "ok.md"),
    "---\nschemaVersion: 1\nname: ok\nhandoffDescription: A useful agent\n---\nHello",
  );
  const invalid = await validate();
  assert.equal(invalid.code, 2);
  assert.match(invalid.error, /1 valid, 2 invalid/);
  assert.match(invalid.error, /broken.md.*schemaVersion/);
  assert.match(invalid.error, /Invalid.md.*filename/);
});

test("diagnostics explain actual entry merges and replacement without loading code, secrets or run state", async (t) => {
  const { options, workspace, agentDir } = await local(t);
  await mkdir(join(workspace, ".pi"));
  const model = { provider: "stub", id: "local", thinking: "off" };
  const provider = { extension: "untrusted.mjs", tools: ["external"] };
  const personal = {
    models: { scout: model, reviewer: model },
    fallbacks: { scout: [model] },
    toolProviders: { custom: provider },
    passEnv: ["PROJECT_TOKEN"],
    setup: "echo private-value",
    ui: { palette: "pinata", motion: "off" },
  };
  await writeFile(join(agentDir, "pinata.json"), JSON.stringify(personal));
  await writeFile(join(agentDir, "auth.json"), "private-value");
  await writeFile(
    join(workspace, ".pi", "pinata.json"),
    JSON.stringify({
      models: { reviewer: { ...model, id: "latest" } },
      fallbacks: { reviewer: [] },
      toolProviders: { secondary: { ...provider, extension: "missing.mjs" } },
      ui: { motion: "reduced" },
      workspace: "worktree",
      backend: "herdr-pi",
    }),
  );
  await writeFile(join(workspace, "untrusted.mjs"), "throw Error('must not load');");
  const explained = await invoke(["config", "explain", ...options, "--json"]);
  assert.equal(explained.code, 0, explained.error);
  const { settings, host, run } = JSON.parse(explained.out);
  assert.equal(host, "unavailable");
  assert.equal(run, "unavailable");
  const fields = Object.fromEntries(
    settings.map((setting: { field: string }) => [setting.field, setting]),
  );
  assert.equal(fields["models.scout"].source, "personal");
  assert.equal(fields["models.reviewer"].source, "project");
  assert.equal(fields["models.reviewer"].value.id, "latest");
  assert.equal(fields["fallbacks.scout"].source, "personal");
  assert.equal(fields["fallbacks.reviewer"].source, "project");
  assert.equal(fields["toolProviders.custom"].source, "personal");
  assert.equal(fields["toolProviders.secondary"].source, "project");
  assert.equal(fields.mode.source, "default");
  assert.equal(fields.ui.source, "project");
  assert.equal(fields.ui.value.palette, "inherit");
  const doctor = await invoke(["doctor", ...options]);
  assert.equal(doctor.code, 0, doctor.error);
  assert.match(doctor.out, /Git checkout/);
  assert.match(doctor.out, /duplicate tool/);
  assert.match(doctor.out, /extension file path/);
  assert.doesNotMatch(doctor.out + explained.out, /private-value/);
  assert.deepEqual((await readdir(workspace)).sort(), [".pi", "untrusted.mjs"]);
  await writeFile(join(agentDir, "pinata.json"), "{malformed");
  const failure = await invoke(["doctor", ...options, "--json"]);
  assert.equal(failure.code, 2);
  assert.match(failure.out, /pinata.json/);
});
