// This probe runs from a temporary package without Node options or test flags.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, exportSchemas } from "../../../engine/contracts/public.mjs";

const directory = process.argv[2];
const entry = join(directory, "engine/headless/prepared.mjs");
const { preparedDiscovery } = await import(pathToFileURL(entry).href);
const all = ["schema", "--json"];
const tools = ["tools", "--json"];
const schemas = exportSchemas();
assert.equal(preparedDiscovery(all).toString(), canonicalJson(schemas) + "\n");
for (const [name, value] of Object.entries(schemas)) {
  const result = preparedDiscovery(["schema", name, "--json"]);
  assert.equal(result.toString(), canonicalJson(value) + "\n", name);
}
assert.equal(preparedDiscovery(["schema", "pinata.invalid", "--json"]), undefined);
assert.equal(preparedDiscovery(["tools", "--json", "--json"]), undefined);

const archive = join(directory, "engine/headless/discovery.br");
const good = await readFile(archive);
await writeFile(archive, good.subarray(0, -1));
assert.equal(preparedDiscovery(all), undefined);
await writeFile(archive, good);
for (const name of ["engine/pi/operations.ts", "node_modules/zod/index.js"]) {
  const file = join(directory, name);
  const original = await readFile(file);
  const modified = Buffer.from(original);
  modified[0] ^= 1;
  await writeFile(file, modified);
  assert.equal(preparedDiscovery(tools), undefined);
  await writeFile(file, original);
}
assert.match(preparedDiscovery(tools).toString(), /pinata_integrate/);
