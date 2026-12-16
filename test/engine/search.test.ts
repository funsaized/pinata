import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionToolContext, GrepToolInput } from "@earendil-works/pi-coding-agent";

const directory = await mkdtemp(join(tmpdir(), "pinata-search-"));
const cwd = join(directory, "space in path");
const agent = join(directory, "agent");
const saved = { ...process.env };
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = "1";
await mkdir(cwd);
const { createGrepToolDefinition } = await import("@earendil-works/pi-coding-agent");
const { searchTool } = await import("../../engine/agent/search.ts");
const tool = searchTool(directory);
const standard = createGrepToolDefinition(directory);

function execute(search: typeof tool, input: GrepToolInput, signal?: AbortSignal) {
  return search.execute("probe", input, signal, undefined, { cwd } as ExtensionToolContext);
}

test("worker search matches Pi for filters, context, aliases, byte and match limits", async (t) => {
  if (spawnSync("rg", ["--version"]).error) return t.skip("ripgrep unavailable");
  const name = "probe file.txt";
  const path = join(cwd, name);
  await writeFile(
    path,
    [
      "Hello.1",
      "Hello12",
      "-search",
      "\rHey",
      "🍬".repeat(280),
      ...Array.from({ length: 120 }, () => "Hello".repeat(100)),
    ].join("\r\n"),
  );
  await writeFile(join(cwd, "invalid.bin"), Buffer.from([97, 98, 255, 10]));
  const cases: GrepToolInput[] = [
    { pattern: "Hello.", glob: "*.txt", literal: true },
    { pattern: "^-search", path: name },
    { pattern: "-search", path: name },
    { pattern: "hello", ignoreCase: true, limit: 2 },
    { pattern: "llo", path: name, limit: 1.5 },
    { pattern: "Hey", path: name, limit: 1 },
    { pattern: "Hello12", path: name, limit: 1 },
    { pattern: "llo", path: name, context: 2, limit: 1 },
    { pattern: "llo", path: name, limit: 124 },
    { pattern: "🍬", path: name },
    { pattern: "Hello12", path: "@" + name },
    { pattern: "Hello12", path: pathToFileURL(path).href },
    { pattern: "Hello12", path: "probe\u00a0file.txt" },
    { pattern: "missing" },
    { pattern: "ab", path: "invalid.bin" },
  ];
  for (const input of cases) {
    const controller = new AbortController();
    assert.deepEqual(
      await execute(tool, input, controller.signal),
      await execute(standard, input),
      JSON.stringify(input),
    );
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  }
  for (const input of [
    { pattern: "(" },
    { pattern: "hello", path: "missing" },
    { pattern: "a\0" },
  ]) {
    const expected = await execute(standard, input).catch((error) => error.message);
    assert.equal(typeof expected, "string");
    await assert.rejects(execute(tool, input), { message: expected });
  }
});

test("worker search aborts before starting", async () => {
  await assert.rejects(execute(tool, { pattern: "abc" }, AbortSignal.abort()), /aborted/i);
});

test("large searches count matches, bytes and long lines past the displayed page", async (t) => {
  if (spawnSync("rg", ["--version"]).error) return t.skip("ripgrep unavailable");
  const path = "résultats.txt";
  const line = `value ${"🍬".repeat(23)}\r\n`;
  await writeFile(join(cwd, path), line.repeat(1300) + "value".repeat(108) + "\nvalue");
  for (const limit of [1000, 1001, 1301, 1302, 2000]) {
    const input = { path, pattern: "value", limit };
    const expected = await execute(standard, input);
    assert(expected.details?.truncation?.truncated);
    assert.equal(Boolean(expected.details?.linesTruncated), limit > 1300);
    assert.deepEqual(await execute(tool, input), expected);
  }
});

test("a missing PATH installation retains Pi's offline failure", async (t) => {
  if (process.platform === "win32") return t.skip("Windows uses Pi's built-in search");
  process.env.PATH = directory;
  t.after(() => {
    process.env.PATH = saved.PATH;
  });
  const input = { pattern: "abc" };
  const message = await execute(standard, input).catch((error) => error.message);
  assert.match(message, /ripgrep/);
  await assert.rejects(execute(tool, input), { message });
});

test(
  "worker search starts just the search, waits for abort and respects Pi's local binary",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    const bin = join(directory, "bin");
    const local = join(agent, "bin");
    await mkdir(bin);
    const log = join(directory, "search.log");
    const code = `#!/usr/bin/env node
const {appendFileSync}=require("node:fs");
appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.pid, ...process.argv.slice(2)])+"\\n");
if(process.argv.at(-2)==="hold")setInterval(()=>{},1000)
else process.exitCode=1;
`;
    await writeFile(join(bin, "rg"), code, { mode: 0o700 });
    process.env.PATH = bin + delimiter + saved.PATH;
    t.after(() => {
      process.env.PATH = saved.PATH;
    });
    const pattern = "--files ; echo $HOME";
    await execute(tool, { pattern, glob: "-flags", ignoreCase: true, literal: true });
    const calls = async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const first = await calls();
    assert.equal(first.length, 1);
    assert.deepEqual(first[0].slice(1), [
      "--no-config",
      "--json",
      "--line-number",
      "--color=never",
      "--hidden",
      "--ignore-case",
      "--fixed-strings",
      "--glob",
      "-flags",
      "--",
      pattern,
      cwd,
    ]);
    const controller = new AbortController();
    const changes = watch(log);
    try {
      const entered = once(changes, "change", { signal: AbortSignal.timeout(10_000) });
      const result = execute(tool, { pattern: "hold" }, controller.signal);
      await entered;
      controller.abort();
      await assert.rejects(result, /aborted/i);
      const recorded = await calls();
      assert.equal(recorded.length, 2);
      assert.throws(() => process.kill(recorded[1][0], 0), { code: "ESRCH" });
      assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    } finally {
      controller.abort();
      changes.close();
    }
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "rg"), "#!/bin/sh\necho local-only >&2\nexit 2\n", { mode: 0o700 });
    await assert.rejects(execute(tool, { pattern: "other" }), /local-only/);
    assert.equal((await calls()).length, 2);
  },
);

test.after(async () => {
  for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE"]) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
});
