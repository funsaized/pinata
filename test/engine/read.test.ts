import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createReadToolDefinition,
  DEFAULT_MAX_BYTES,
  type ExtensionToolContext,
  type ReadToolInput,
} from "@earendil-works/pi-coding-agent";
import { readTool } from "../../engine/agent/read.ts";

test("worker reads match Pi across UTF-8 boundaries, partial pages and trailing lines", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pinata-read-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const tool = readTool(tmpdir());
  const pi = createReadToolDefinition(tmpdir());
  const execute = (definition: typeof pi, input: ReadToolInput) =>
    definition.execute("page", input, undefined, undefined, { cwd } as ExtensionToolContext);
  const compare = async (input: ReadToolInput) => {
    assert.deepEqual(await execute(tool, input), await execute(pi, input));
  };
  const block = 256 * 1024;
  const file = join(cwd, "log");
  await writeFile(
    file,
    Buffer.concat([
      Buffer.from("x".repeat(block - 2) + "🍬\r\n"),
      Buffer.from("y".repeat(DEFAULT_MAX_BYTES) + "\n\n"),
      Buffer.from("a\n".repeat(40_000)),
      Buffer.from([0xf0, 0x9f, 0x0a, 0xff, 0x0d, 0x0a]),
      Buffer.from("🎈\r\n".repeat(60_000)),
    ]),
  );
  await Promise.all([
    compare({ path: "log" }),
    compare({ path: file, offset: 2, limit: 1 }),
    compare({ path: "log", offset: 2 }),
    compare({ path: "log", offset: 3, limit: 2001 }),
    compare({ path: "log", offset: 4, limit: 35_000 }),
    compare({ path: "log", offset: 40_002, limit: 10 }),
    compare({ path: "log", offset: 40_006 }),
    compare({ path: "log", offset: 100_006, limit: 100 }),
  ]);
  await assert.rejects(execute(tool, { path: "log", offset: 100_007 }), /100006 lines total/);
  await writeFile(file, "\n".repeat(block + 1) + "now");
  for (const offset of [1, 2, block, block + 1, block + 2]) {
    await compare({ path: "log", offset, limit: block });
  }
  await compare({ path: "@log", offset: block });
  await compare({ path: "log", offset: 1.5, limit: 2.5 });
  await writeFile(file, "a".repeat(DEFAULT_MAX_BYTES + 1) + "\nlast");
  await compare({ path: "log" });
  await compare({ path: "log", limit: 1 });
  await writeFile(file, "a".repeat(DEFAULT_MAX_BYTES) + "\n");
  await compare({ path: "log" });
  await writeFile(file, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
  await compare({ path: "log" });
  await writeFile(file, "edited\n");
  await compare({ path: "log" });
  await compare({ path: "log", offset: 2 });
  await writeFile(file, "");
  await compare({ path: "log" });
  await assert.rejects(execute(tool, { path: "missing" }), /ENOENT/);
});

test("cancelled reads release their listeners and leave the file usable", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pinata-cancel-read-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, "log");
  await writeFile(file, "working\n".repeat(100_000));
  const tool = readTool(cwd);
  const execute = (signal: AbortSignal) =>
    tool.execute("read", { path: "log" }, signal, undefined, { cwd } as ExtensionToolContext);
  await assert.rejects(execute(AbortSignal.abort()), /Operation aborted/);
  const controller = new AbortController();
  const pending = execute(controller.signal);
  controller.abort();
  await assert.rejects(pending, /Operation aborted/);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  const next = new AbortController();
  assert.ok((await execute(next.signal)).details?.truncation?.truncated);
  assert.deepEqual(getEventListeners(next.signal, "abort"), []);
});
