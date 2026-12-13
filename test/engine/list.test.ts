import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createLsToolDefinition,
  type ExtensionToolContext,
  type LsToolInput,
} from "@earendil-works/pi-coding-agent";
import { listTool } from "../../engine/agent/list.ts";

test("worker ls keeps Pi ordering, limits and link handling in overlapping directories", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pinata-list-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const left = join(cwd, "left");
  const right = join(cwd, "right");
  await mkdir(join(left, "a"), { recursive: true });
  await mkdir(right);
  await writeFile(join(right, "a"), "text");
  await writeFile(join(left, ".A"), "hidden");
  await writeFile(join(left, "B"), "");
  await writeFile(join(left, "a file"), "");
  await symlink(
    join(left, "a"),
    join(left, "link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  if (process.platform !== "win32") await symlink(join(right, "absent"), join(left, "dangling"));
  const tool = listTool(tmpdir());
  const pi = createLsToolDefinition(tmpdir());
  const execute = (definition: typeof pi, input: LsToolInput, signal?: AbortSignal) =>
    definition.execute("probe", input, signal, undefined, { cwd } as ExtensionToolContext);
  const compare = async (input: LsToolInput) => {
    assert.deepEqual(await execute(tool, input), await execute(pi, input));
  };
  await Promise.all([
    compare({ path: "left" }),
    compare({ path: "right" }),
    compare({ path: "left", limit: 2 }),
    compare({ path: "@left" }),
  ]);
  await rename(join(right, "a"), join(right, "other"));
  await mkdir(join(right, "a"));
  await compare({ path: "right" });
  await assert.rejects(execute(tool, { path: "right/other" }), /Not a directory/);
  await assert.rejects(execute(tool, { path: "missing" }), /Path not found/);
  await assert.rejects(execute(tool, {}, AbortSignal.abort()), /aborted/i);
});
