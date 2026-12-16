import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";

// Node preserves positions by replacing type syntax with spaces and,
// occasionally, a semicolon. Leave any other transformation to the loader.
function erasures(source) {
  const output = Buffer.from(stripTypeScriptTypes(source.toString("utf8")));
  if (source.length !== output.length) return;
  const spans = [];
  for (let index = 0; index < output.length; index++) {
    if (source[index] === output[index]) continue;
    if (output[index] === 59) {
      spans.push(index, 0);
      continue;
    }
    if (output[index] !== 32) return;
    const start = index;
    while (output[index + 1] === 32) index++;
    spans.push(start, index + 1);
  }
  return { spans, digest: hash("sha256", output) };
}

// Stage exactly npm's selected files in the caller's temporary directory.
// Even interrupted builds leave the checkout and original types untouched.
export async function stagePackage(root, directory, files) {
  const target = await mkdtemp(join(directory, "source-"));
  const index = {};
  for (const { path } of files) {
    assert(!path.split(/[\\/]/).some((part) => !part || part === ".." || part.includes(":")));
    const destination = join(target, path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(root, path), destination);
    if (!/^engine[\\/].*\.ts$/.test(path) || path.endsWith(".d.ts")) continue;
    const source = await readFile(destination);
    const entry = erasures(source);
    if (entry) index[hash("sha256", source)] = entry;
  }
  await writeFile(join(target, "engine", "typescript-map.json"), JSON.stringify(index), {
    flag: "wx",
  });
  if (files.some(({ path }) => path.replaceAll("\\", "/") === "engine/headless/prepared.mjs")) {
    // Generate with the installed build dependencies in a new Node process.
    // Keep publish credentials, configuration and loader hooks out of it.
    const discovery = execFileSync(process.execPath, ["scripts/prepare-discovery.mjs"], {
      cwd: root,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ["ignore", "pipe", "pipe"],
    });
    await writeFile(join(target, "engine/headless/discovery.br"), discovery, { flag: "wx" });
  }
  return target;
}

export function checkStagedFiles(preview, packed) {
  const prepared = new Set(["engine/typescript-map.json", "engine/headless/discovery.br"]);
  const original = packed.files.filter((file) => !prepared.delete(file.path.replaceAll("\\", "/")));
  assert.equal(prepared.size, 0, "Missing generated package files");
  assert.deepEqual(
    original,
    preview.files,
    "Staging changed the package file list, sizes or modes",
  );
}
