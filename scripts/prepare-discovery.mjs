import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { brotliCompressSync, constants } from "node:zlib";

// This build runs in its own process. Track the inputs to the actual
// CLI, so a changed schema or dependency invalidates both replies.
const engine = new URL("../engine/", import.meta.url).href;
const zod = new URL("./", import.meta.resolve("zod")).href;
const files = new Set([import.meta.resolve("zod/package.json")]);
registerHooks({
  load(url, context, next) {
    if (!url.startsWith("node:")) {
      assert(
        url.startsWith(engine) || url.startsWith(zod),
        "Unexpected discovery dependency " + url,
      );
      files.add(url);
    }
    return next(url, context);
  },
});
const { runCli } = await import("../engine/headless/main.ts");

async function response(command) {
  let output = "";
  const code = await runCli([command, "--json"], {
    out: (text) => {
      output += text;
    },
    error: (message) => {
      throw new Error(message);
    },
    signal: new AbortController().signal,
    input: async () => {
      throw new Error("Discovery must not read input");
    },
  });
  assert.equal(code, 0);
  assert(output.length > 1);
  assert.equal(output.indexOf("\n"), output.length - 1);
  return output.slice(0, -1);
}

const schemas = await response("schema");
const tools = await response("tools");
// Module load order can vary. Sort relative paths to keep builds reproducible.
const inputs = [...files]
  .map((url) => {
    const root = url.startsWith(engine) ? engine : zod;
    const name = url.slice(root.length);
    assert.match(name, /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/);
    return [root === engine ? "engine" : "zod", name, hash("sha256", readFileSync(new URL(url)))];
  })
  .sort();

// Byte offsets let one named query skip parsing the entire registry.
// Check that re-encoding every entry reproduces the canonical reply.
const body = Buffer.from(schemas);
const ranges = {};
let offset = 1;
for (const [name, value] of Object.entries(JSON.parse(schemas))) {
  const start = offset + Buffer.byteLength(JSON.stringify(name)) + 1;
  const json = JSON.stringify(value);
  const end = start + Buffer.byteLength(json);
  assert.equal(body.toString("utf8", start, end), json);
  ranges[name] = [start, end];
  offset = end + 1;
}
assert.equal(offset, body.length);
const source = [JSON.stringify({ inputs, ranges }), tools, schemas, ""].join("\n");
const bytes = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
process.stdout.write(hash("sha256", bytes));
process.stdout.write(bytes);
