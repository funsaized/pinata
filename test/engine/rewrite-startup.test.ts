import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalJson, digestValue } from "../../engine/contracts/digest.ts";
import { writeRecord } from "../../engine/backends/process-transport.ts";
import { usage } from "../../engine/headless/arguments.ts";
import { stagePackage } from "../../scripts/stage-package.mjs";

const execute = promisify(execFile);
const loader = new URL("../../engine/typescript.mjs", import.meta.url).href;
const cli = fileURLToPath(new URL("../../bin/pinata.mjs", import.meta.url));

test("plain help needs no TypeScript and preserves option validation and safe errors", async () => {
  const noTypes = `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(name, context, next) {
        if (name.endsWith(".ts")) throw new Error(name);
        return next(name, context);
      },
    });
  `;
  const preload = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
  for (const args of [[], ["--help"], ["help"]]) {
    const { stdout } = await execute(process.execPath, [
      "--import",
      preload(noTypes),
      cli,
      ...args,
    ]);
    assert.equal(stdout, usage + "\n");
  }
  await assert.rejects(execute(process.execPath, [cli, "--help", "--unknown"]), {
    code: 2,
    stderr: /Unknown option --unknown/,
  });
  const failedOutput = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeSync;
    fs.writeSync = (fd, ...args) => {
      if (fd === 1) throw new Error("private output error");
      return write(fd, ...args);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(
    execute(process.execPath, ["--import", preload(failedOutput), cli, "--help"]),
    { code: 2, stderr: /pinata: The runtime request failed/ },
  );
});

test("public entries and CLI tool discovery leave optional Pi peers unloaded", async () => {
  const probe = `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const peers = new Set();
    const hooks = registerHooks({
      resolve(name, context, next) {
        if (name.startsWith("@earendil-works/pi-")) peers.add(name);
        return next(name, context);
      },
    });
    const api = await import("pi-pinata");
    const host = await import("pi-pinata/host");
    const runtime = await import("pi-pinata/runtime");
    assert.equal(api.Runtime, runtime.Runtime);
    assert.equal(api.openHost, host.openHost);
    assert.equal(api.defineAgent, host.defineAgent);
    assert.deepEqual([...peers], []);
    const { runCli } = await import("./engine/headless/main.ts");
    let output = "";
    assert.equal(await runCli(["tools", "--json"], {
      out: text => output += text,
      error: message => assert.fail(message),
      signal: new AbortController().signal,
      input: async () => assert.fail("unexpected input"),
    }), 0);
    const tools = JSON.parse(output);
    assert(tools.some(tool => tool.scope === "coordinator" && tool.name === "pinata_run"));
    assert(tools.some(tool => tool.scope === "worker" && tool.name === "pinata_message"));
    assert.deepEqual([...peers], []);
    hooks.deregister();
  `;
  await execute(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: new URL("../../", import.meta.url),
  });
});

test("prepared discovery checks packaged inputs and preserves exact named schemas", async (t) => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), "pinata discovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(join(root, "engine"), join(directory, "engine"), { recursive: true });
  await cp(join(root, "node_modules", "zod"), join(directory, "node_modules", "zod"), {
    recursive: true,
    dereference: true,
  });
  const env = { ...process.env, NODE_OPTIONS: "" };
  const { stdout } = await execute(
    process.execPath,
    [join(root, "scripts/prepare-discovery.mjs")],
    {
      encoding: "buffer",
      env,
    },
  );
  await writeFile(join(directory, "engine/headless/discovery.br"), stdout);
  const probe = join(root, "test/engine/fixtures/rewrite-prepared.mjs");
  await execute(process.execPath, [probe, directory], { env });
});

test("Node uses native TypeScript when available and scopes fallback hooks to the engine", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata startup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const installed of [false, true]) {
    const parent = installed ? join(directory, "node_modules", "pinata") : directory;
    const engine = join(parent, "engine");
    await mkdir(engine, { recursive: true });
    await copyFile(fileURLToPath(loader), join(engine, "typescript.mjs"));
    await writeFile(join(parent, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(engine, "entry.ts"), "export const value: number = 42;");
    await writeFile(join(parent, "other.ts"), "export const separate: boolean = true;");
    const probe = `
      import assert from "node:assert/strict";
      const { hooks } = await import(${JSON.stringify(pathToFileURL(join(engine, "typescript.mjs")).href)});
      assert.equal(Boolean(hooks), ${installed} || !process.features.typescript);
      const { value } = await import(${JSON.stringify(pathToFileURL(join(engine, "entry.ts")).href)});
      assert.equal(value, 42);
      if(hooks) await assert.rejects(import(${JSON.stringify(pathToFileURL(join(parent, "other.ts")).href)}));
      hooks?.deregister();
    `;
    for (const flags of [[], ["--no-experimental-strip-types"]]) {
      await execute(process.execPath, [...flags, "--input-type=module", "-e", probe]);
    }
  }
});

test("installed modules reuse Node's exact output only for matching source and erasures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pinata types-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, "node_modules");
  await mkdir(parent);
  await mkdir(join(root, "engine"));
  await copyFile(fileURLToPath(loader), join(root, "engine/typescript.mjs"));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  const original = 'export const value: string = "Piñata";\n';
  await writeFile(join(root, "engine/entry.ts"), original);
  const files = ["package.json", "engine/typescript.mjs", "engine/entry.ts"].map((path) => ({
    path,
  }));
  const installed = await stagePackage(root, parent, files);
  const entry = join(installed, "engine/entry.ts");
  const index = join(installed, "engine/typescript-map.json");
  const valid = await readFile(index, "utf8");
  const probe = async (expected: string, calls: number) => {
    const program = `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      import api, { registerHooks, syncBuiltinESMExports } from "node:module";
      const strip = api.stripTypeScriptTypes;
      let calls = 0;
      api.stripTypeScriptTypes = (...args) => {
        calls++;
        return strip(...args);
      };
      syncBuiltinESMExports();
      await import("./engine/typescript.mjs");
      const href = new URL("./engine/entry.ts?installed=yes", import.meta.url).href;
      registerHooks({
        load(url, context, next) {
          const result = next(url, context);
          if (url === href) {
            const text = readFileSync(new URL(url), "utf8");
            assert.equal(result.source, strip(text, { sourceUrl: url }));
          }
          return result;
        }
      });
      assert.equal((await import(href)).value, ${JSON.stringify(expected)});
      assert.equal(calls, ${calls});
    `;
    await execute(process.execPath, ["--input-type=module", "-e", program], { cwd: installed });
  };
  await probe("Piñata", 0);
  await writeFile(entry, original.replace("Piñata", "Edited"));
  await probe("Edited", 1);
  await writeFile(entry, original);
  await writeFile(index, valid.replace(/"digest":"\w+"/, '"digest":"wrong"'));
  await probe("Piñata", 1);
  await writeFile(index, valid.slice(0, -1));
  await probe("Piñata", 1);
  await assert.rejects(readFile(join(root, "engine/typescript-map.json")), { code: "ENOENT" });
});

test(
  "compile caching preserves CLI output when cold, warm, disabled or unavailable",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pinata-startup-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cache = join(directory, "cache");
    const blocked = join(directory, "not-a-directory");
    await writeFile(blocked, "retained");
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: cache };
    delete env.NODE_DISABLE_COMPILE_CACHE;
    const outputs: string[] = [];
    for (const environment of [
      env,
      env,
      { ...env, NODE_DISABLE_COMPILE_CACHE: "1" },
      { ...env, NODE_COMPILE_CACHE: blocked },
    ]) {
      const result = await execute(
        process.execPath,
        [cli, "schema", "pinata.command.v1", "--json"],
        { env: environment },
      );
      outputs.push(result.stdout);
    }
    assert(outputs.every((output) => output === outputs[0]));
    assert(JSON.parse(outputs[0]).properties.command);
    assert((await readdir(cache)).length > 0);
    assert.equal(await readFile(blocked, "utf8"), "retained");
    const parent = await execute(
      process.execPath,
      [
        "--import",
        loader,
        "--input-type=module",
        "-e",
        `
    import { getCompileCacheDir, flushCompileCache } from "node:module";
    import { execFileSync } from "node:child_process";
    flushCompileCache();
    const child = execFileSync(process.execPath, ["--import", ${JSON.stringify(loader)}, "--input-type=module", "-e", 'import { getCompileCacheDir } from "node:module"; console.log(getCompileCacheDir())'], { encoding: "utf8" }).trim();
    console.log(JSON.stringify({ directory: getCompileCacheDir(), child, inherited: process.env.NODE_COMPILE_CACHE }));
  `,
      ],
      { env },
    );
    const inherited = JSON.parse(parent.stdout);
    assert.equal(inherited.child, inherited.directory);
    assert.equal(inherited.inherited, cache);
  },
);

test("process records retain canonical bytes and digests when payload serialization is shared", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const payload = { z: "🌲", a: [{ c: 3, a: 1 }, null], ignored: undefined };
  const path = join(directory, "record.json");
  await writeRecord(path, payload);
  assert.equal(
    await readFile(path, "utf8"),
    canonicalJson({ schemaVersion: 1, digest: digestValue(payload), payload }),
  );
});
