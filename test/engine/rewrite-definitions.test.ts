import assert from "node:assert/strict";
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  createWorkerResolver,
  findDefinition,
  freezeSkills,
  materializeSkills,
  parseDefinitionMarkdown,
  readLoadout,
  resolveConfig,
  type WorkerResolverOptions,
} from "../../engine/definitions/index.ts";
import {
  DomainError,
  workerRequestSchema,
  type ArtifactPort,
  type BackendCapabilities,
  type CallerAuthority,
} from "../../engine/contracts/index.ts";
import { defineAgent } from "../../engine/definitions/typed.ts";
import { digestValue } from "../../engine/contracts/digest.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { checkResolvedWorker } from "../../engine/core/accept.ts";
import { surfaceError } from "../../engine/sources/runtime.ts";

const model = (id: string) => ({ provider: "fixture", id, thinking: "off" as const });
const capabilities: BackendCapabilities = {
  available: true,
  steer: true,
  continuation: true,
  conversationSeed: true,
  surviving: false,
  cleanup: "confirmed",
  skills: true,
  memory: true,
  fallbacks: true,
};
const caller: CallerAuthority = {
  id: "coordinator",
  kind: "coordinator",
  run: "run",
  grants: {
    access: "write",
    tools: ["read", "edit"],
    workspaces: ["shared", "worktree"],
    inheritContext: true,
    memory: { scope: "worker", access: "write" },
    delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
  },
};
const markdown = (header = "", body = "Follow the task.") =>
  `---\nschemaVersion: 1\nname: reader\nhandoffDescription: Read the workspace.\ntools: [read]\n${header}---\n${body}\n`;

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-definitions-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const personal = join(directory, "personal");
  const project = join(directory, "project");
  const agentDir = join(directory, "pi");
  await Promise.all([mkdir(personal), mkdir(project), mkdir(agentDir)]);
  await writeFile(join(personal, "reader.md"), markdown());
  const bytesByDigest = new Map<string, Buffer>();
  const artifacts: ArtifactPort = {
    async put(input) {
      const bytes = Buffer.from(input);
      const digest = digestBytes(bytes);
      bytesByDigest.set(digest, bytes);
      return { digest, size: bytes.length };
    },
    async read(ref) {
      const bytes = bytesByDigest.get(ref.digest);
      assert(bytes);
      return Buffer.from(bytes);
    },
  };
  const options: WorkerResolverOptions = {
    cwd: directory,
    agentDir,
    definitionDirectories: [personal, project],
    parentModel: model("parent"),
    tools: { read: { access: "read" }, edit: { access: "write" } },
    backends: { "in-process": capabilities, process: capabilities, "herdr-pi": capabilities },
    modelAvailable: () => true,
  };
  const resolve = async (overrides: Partial<WorkerResolverOptions> = {}, request: object = {}) => {
    const workers = await createWorkerResolver({ ...options, ...overrides })(
      [workerRequestSchema.parse({ id: "reader", agent: "reader", task: "Read", ...request })],
      caller,
      { putArtifact: artifacts.put },
    );
    return workers[0];
  };
  return { directory, personal, project, agentDir, artifacts, options, resolve };
}

test("definition Markdown uses a strict closed header and rejects invalid selected overrides", async (t) => {
  assert.equal(
    parseDefinitionMarkdown("\uFEFF" + markdown()).definition.instructions.trim(),
    "Follow the task.",
  );
  for (const input of [
    "No frontmatter",
    "---\nschemaVersion: 1",
    markdown("instructions: another prompt\n"),
    markdown("temperature: 0.3\n"),
    markdown("modelSettings: { reasoning: { effort: impossible } }\n"),
    markdown("pinata: { color: red }\n"),
    markdown("pinata: { unknown: true }\n"),
    markdown("---malformed\n"),
    markdown("schemaVersion: 1\n"),
  ])
    assert.throws(() => parseDefinitionMarkdown(input));
  const f = await fixture(t);
  assert.equal((await findDefinition("reader", [f.personal, f.project])).definition.name, "reader");
  await writeFile(join(f.project, "reader.md"), "bad higher-priority override");
  await assert.rejects(findDefinition("reader", [f.personal, f.project]), /frontmatter/);
  await rm(join(f.project, "reader.md"));
  await symlink(join(f.directory, "absent.md"), join(f.project, "reader.md"));
  await assert.rejects(findDefinition("reader", [f.personal, f.project]));
});

test("typed workers recheck collisions and same-size edits between model lookups", async (t) => {
  const world = await fixture(t);
  const path = join(world.directory, "trusted.mjs");
  const bytes = Buffer.from("trusted fixture");
  await writeFile(path, bytes);
  const agents = new Map(
    ["first", "second", "third"].map((name) => [
      name,
      defineAgent({
        name,
        handoffDescription: "Review",
        instructions: "Follow the task.",
        tools: ["read"],
      }),
    ]),
  );
  const requests = [...agents.keys()].map((agent) =>
    workerRequestSchema.parse({ agent, id: agent, task: "Read" }),
  );
  const file = join(world.personal, "reader.md");
  const override = join(world.project, "second.md");
  const run = async (edit: () => Promise<void>, message: RegExp) => {
    let calls = 0;
    const resolver = createWorkerResolver({
      ...world.options,
      bootstrap: { path, bytes, digest: digestBytes(bytes), agents },
      async modelAvailable() {
        if (++calls === 2) await edit();
        return true;
      },
    });
    await assert.rejects(resolver(requests, caller, { putArtifact: world.artifacts.put }), message);
    assert.equal(calls, 2);
  };
  const initial = await stat(file);
  await run(async () => {
    await writeFile(
      join(world.project, "reader.md"),
      markdown().replace("name: reader", "name: writer"),
    );
  }, /Worker third: .*name must match reader/);
  await rm(join(world.project, "reader.md"));
  await run(async () => {
    await writeFile(file, markdown().replace("name: reader", "name: writer"));
    await utimes(file, initial.atime, initial.mtime);
  }, /Worker third: .*name must match reader/);
  await writeFile(file, markdown());
  await run(
    () => writeFile(override, markdown().replace("name: reader", "name: second")),
    /Worker third: .*share the name second/,
  );
  await rm(override);
  await run(() => writeFile(path, "other bootstrap"), /Worker third: .*bootstrap changed/);
});

test("definition resolution freezes only the explicitly requested replacement origin", async (t) => {
  const f = await fixture(t);
  const origin = { run: caller.run, worker: "previous", assignment: 3 };
  const request = workerRequestSchema.parse({
    id: "reader",
    agent: "reader",
    task: "Read",
    origin,
  });
  const resolved = await f.resolve({}, { origin });
  assert.deepEqual(resolved.origin, origin);
  assert.equal(resolved.context, undefined);
  checkResolvedWorker(request, resolved, caller);
  assert.throws(
    () => checkResolvedWorker(request, { ...resolved, origin: undefined }, caller),
    /origin/,
  );
  assert.throws(
    () =>
      checkResolvedWorker(request, { ...resolved, origin: { ...origin, assignment: 4 } }, caller),
    /origin/,
  );
  assert.equal((await f.resolve()).origin, undefined);
});

test("configuration merges map entries while later supplied objects replace earlier objects", () => {
  const resolved = resolveConfig([
    {
      models: { default: model("default"), reader: model("personal") },
      fallbacks: { reader: [model("fallback")] },
      toolProviders: { extra: { extension: "extra.ts", tools: ["extra"] } },
      ui: { palette: "nord", keys: { quit: "q" } },
      passEnv: ["ONE"],
      workspace: "worktree",
    },
    { models: { reader: model("project") }, ui: { motion: "off" }, passEnv: ["TWO"] },
    { models: { other: model("run") }, fallbacks: { reader: [] } },
  ]);
  assert.equal(resolved.models.default.id, "default");
  assert.equal(resolved.models.reader.id, "project");
  assert.equal(resolved.models.other.id, "run");
  assert.deepEqual(resolved.fallbacks.reader, []);
  assert.equal(resolved.toolProviders.extra.extension, "extra.ts");
  assert.deepEqual(resolved.ui, { palette: "inherit", motion: "off", keys: {} });
  assert.deepEqual(resolved.passEnv, ["TWO"]);
  assert.equal(resolved.workspace, "worktree");
  assert.throws(() => resolveConfig([{ ui: { unknown: true } }]));
});

test("new worker requests reject removed observation and file-input options", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.resolve()).observeWorkspace, undefined);
  for (const removed of [{ observeWorkspace: true }, { observeWorkspace: false }, { inputs: [] }])
    assert.throws(() =>
      workerRequestSchema.parse({ id: "reader", agent: "reader", task: "Read", ...removed }),
    );
});

test("new workers derive lifetime from their resolved backend unless explicitly overridden", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.resolve()).lifetime, "attached");
  for (const backend of ["process", "herdr-pi"] as const) {
    const options = {
      config: { project: { backend } },
      backends: { ...f.options.backends, [backend]: { ...capabilities, surviving: true } },
    };
    assert.equal((await f.resolve(options)).lifetime, "surviving");
    assert.equal((await f.resolve(options, { lifetime: "attached" })).lifetime, "attached");
    assert.equal((await f.resolve(options, { backend: "in-process" })).lifetime, "attached");
    assert.equal((await f.resolve({}, { backend })).lifetime, "attached");
    await assert.rejects(f.resolve({}, { backend, lifetime: "surviving" }), /cannot survive/);
  }
});

test("worker resolution freezes precedence, fallbacks and backend capabilities before launch", async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.project, "reader.md"),
    markdown(
      "model: fixture/definition\nmodelSettings: { reasoning: { effort: high } }\npinata: { color: '#aabbcc', fallbacks: [{ provider: fixture, id: alternate, thinking: low }] }\n",
    ),
  );
  const config = {
    personal: { models: { default: model("default"), reader: model("personal") } },
    project: { models: { reader: model("project") } },
    run: { models: { reader: model("run") } },
  };
  assert.equal((await f.resolve({ config }, { model: model("task") })).model?.id, "task");
  assert.equal((await f.resolve({ config })).model?.id, "run");
  const resolved = await f.resolve();
  assert.equal(resolved.model?.id, "definition");
  assert.equal(resolved.model?.thinking, "high");
  assert.equal(resolved.fallbacks[0].id, "alternate");
  assert(resolved.loadout);
  assert.equal((await readLoadout(resolved.loadout, f.artifacts)).color, "#aabbcc");
  const explicitModel = model("unavailable");
  const fallback = await f.resolve(
    { modelAvailable: (candidate) => candidate.id === "alternate" },
    { model: explicitModel },
  );
  assert.equal(fallback.model?.id, "alternate");
  assert(fallback.loadout);
  assert.equal((await readLoadout(fallback.loadout, f.artifacts)).provenance.model, "fallback:1");
  const request = workerRequestSchema.parse({
    id: "reader",
    agent: "reader",
    task: "Read",
    model: explicitModel,
  });
  checkResolvedWorker(request, fallback, caller);
  assert.throws(
    () => checkResolvedWorker(request, { ...fallback, model: model("unconfigured") }, caller),
    { code: "unsupported" },
  );
  assert.deepEqual(
    (await f.resolve({ config: { run: { fallbacks: { reader: [] } } } })).fallbacks,
    [],
  );
  await assert.rejects(
    f.resolve({ backends: { "in-process": { ...capabilities, fallbacks: false } } }),
    /fallbacks/,
  );
  await assert.rejects(f.resolve({ modelAvailable: () => false }), /None of the configured models/);
  await assert.rejects(
    f.resolve(
      { backends: { "in-process": { ...capabilities, conversationSeed: false } } },
      { inheritContext: "parent" },
    ),
    /Worker reader: This backend cannot import parent context/,
  );
  await assert.rejects(f.resolve({}, { lifetime: "surviving" }), /cannot survive/);
  await writeFile(join(f.project, "reader.md"), markdown());
  assert.equal(
    (await f.resolve({ config: { run: { models: { default: model("default") } } } })).model?.id,
    "default",
  );
  assert.equal((await f.resolve()).model?.id, "parent");
});

test("a resolver cannot enlarge the model grant or substitute an unauthorized fallback", async (t) => {
  const f = await fixture(t);
  const allowed = model("allowed");
  const other = model("other");
  const parent: CallerAuthority = {
    ...caller,
    kind: "worker",
    grants: {
      ...caller.grants,
      delegation: { ...caller.grants.delegation, maxDepth: 1, models: [allowed] },
    },
  };
  const request = workerRequestSchema.parse({ agent: "reader", task: "Read", model: allowed });
  const resolved = await f.resolve({}, request);
  checkResolvedWorker(request, resolved, parent);
  assert.throws(
    () => checkResolvedWorker(request, { ...resolved, model: other, fallbacks: [other] }, parent),
    { code: "capability_denied", field: "model" },
  );
  const delegation = { ...parent.grants.delegation, models: [allowed, other] };
  const grants = { ...resolved.grants, delegation };
  assert.throws(() => checkResolvedWorker(request, { ...resolved, grants }, parent), {
    code: "capability_denied",
    field: "delegation",
  });
});

test("explicit web provider compatibility freezes one source and refuses ambiguous registrations", async (t) => {
  const f = await fixture(t);
  const extension = join(f.directory, "web-provider.ts");
  await writeFile(extension, "export default () => {};\n");
  await writeFile(
    join(f.project, "reader.md"),
    markdown().replace("tools: [read]", "tools: [web_search]"),
  );
  const resolve = (duplicate: boolean) =>
    createWorkerResolver({
      ...f.options,
      tools: { web_search: { access: "read" } },
      config: {
        run: {
          webExtension: extension,
          ...(duplicate
            ? { toolProviders: { duplicate: { extension, tools: ["web_search"] } } }
            : {}),
        },
      },
    })(
      [workerRequestSchema.parse({ id: "reader", agent: "reader", task: "Search" })],
      {
        ...caller,
        grants: { ...caller.grants, tools: ["web_search"] },
      },
      { putArtifact: f.artifacts.put },
    );
  const [worker] = await resolve(false);
  assert(worker.loadout);
  assert.deepEqual(
    (await readLoadout(worker.loadout, f.artifacts)).providers.map((provider) => provider.path),
    [extension],
  );
  await assert.rejects(resolve(true), /Multiple configured providers/);
});

test("explicit skill snapshots retain resource bytes without broadening tools or read access", async (t) => {
  const f = await fixture(t);
  const unused = join(f.directory, "unused-resources");
  assert.deepEqual(await materializeSkills([], f.artifacts, unused), []);
  await assert.rejects(access(unused), { code: "ENOENT" });
  const skill = join(f.project, "skills", "example");
  await mkdir(join(skill, "scripts"), { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: example\ndescription: Example skill\n---\nRead scripts/example.txt.\n",
  );
  await writeFile(join(skill, "scripts", "example.txt"), "frozen resource");
  await writeFile(
    join(f.project, "reader.md"),
    markdown("pinata: { skills: [skills/example], color: accent.cyan }\n"),
  );
  const workers = await Promise.all(
    ["in-process", "process", "herdr-pi"].map((backend) => f.resolve({}, { backend })),
  );
  for (const worker of workers) {
    assert.deepEqual(worker.tools, ["read"]);
    assert.equal(worker.access, "read");
    assert(worker.loadout);
    const loadout = await readLoadout(worker.loadout, f.artifacts);
    assert.equal(loadout.skills[0].files.length, 2);
    assert.equal(loadout.color, "accent.cyan");
  }
  const frozen = workers[0];
  assert(frozen.loadout);
  const loadout = await readLoadout(frozen.loadout, f.artifacts);
  await writeFile(join(skill, "scripts", "example.txt"), "changed resource");
  const [materialized] = await materializeSkills(
    loadout.skills,
    f.artifacts,
    join(f.directory, "resolved"),
  );
  assert.equal(
    await readFile(join(dirname(materialized), "scripts", "example.txt"), "utf8"),
    "frozen resource",
  );
  const changed = await f.resolve();
  assert.notEqual(changed.loadout?.digest, frozen.loadout.digest);
  await assert.rejects(
    f.resolve({ backends: { "in-process": { ...capabilities, skills: false } } }),
    /skills/,
  );
  await writeFile(
    join(f.project, "reader.md"),
    markdown().replace("tools: [read]", "tools: [read, edit]"),
  );
  await assert.rejects(f.resolve(), /Read-only definition/);
  await writeFile(join(f.project, "reader.md"), markdown("pinata: { skills: [skills/example] }\n"));
  await symlink(join(f.directory, "missing"), join(skill, "linked"));
  await assert.rejects(f.resolve(), /traverses a link/);
});

test("custom skill storage finishes each publication before reading the next file", async (t) => {
  const f = await fixture(t);
  const root = join(f.directory, "demo");
  await mkdir(root);
  await writeFile(
    join(root, "SKILL.md"),
    "---\nname: demo\ndescription: Ordered resources\n---\nReview the files.\n",
  );
  for (const name of ["a", "b", "c"]) await writeFile(join(root, name), name);
  const run = (put: ArtifactPort["put"]) =>
    freezeSkills([root], { cwd: f.directory, agentDir: f.agentDir, artifacts: { put } });
  const written: string[] = [];
  const [frozen] = await run(async (bytes) => {
    const order = written.push(Buffer.from(bytes).toString());
    await setImmediate();
    assert.equal(written.length, order);
    if (order === 1) await writeFile(join(root, "a"), "after entry");
    return f.artifacts.put(bytes);
  });
  assert.deepEqual(
    frozen.files.map((file) => file.path),
    ["SKILL.md", "a", "b", "c"],
  );
  assert.deepEqual(written.slice(1), ["after entry", "b", "c"]);
  let calls = 0;
  await assert.rejects(
    run(async (bytes) => {
      if (++calls === 1) {
        const moved = root + "-original";
        await rename(root, moved);
        await symlink(moved, root, process.platform === "win32" ? "junction" : "dir");
      }
      return f.artifacts.put(bytes);
    }),
    { code: "conflict" },
  );
  assert.equal(calls, 1);
});

test("skill capture drains a failed batch and keeps depth-first manifest order", async (t) => {
  const f = await fixture(t);
  const source = join(f.directory, "demo");
  const nested = join(source, "c");
  await mkdir(nested, { recursive: true });
  await writeFile(
    join(source, "SKILL.md"),
    "---\nname: demo\ndescription: Explicit files\n---\nRead the resources.\n",
  );
  for (const name of ["a", "b", "c/one", "c/two", "d"]) await writeFile(join(source, name), name);
  const capture = (put: ArtifactPort["put"]) =>
    freezeSkills([source], {
      cwd: f.directory,
      agentDir: f.agentDir,
      artifacts: { put },
      concurrentWrites: true,
    });
  const written: string[] = [];
  await assert.rejects(
    capture(async (bytes) => {
      const content = Buffer.from(bytes).toString();
      if (content === "b") throw new Error("Second file");
      await setImmediate();
      if (content === "a") throw new Error("First file");
      await setImmediate();
      written.push(content);
      return f.artifacts.put(bytes);
    }),
    /First file/,
  );
  assert.equal(written.length, 1);
  assert.match(written[0], /Explicit files/);
  const [frozen] = await capture(async (bytes) => {
    if (Buffer.from(bytes).toString() === "c/one") await setImmediate();
    return f.artifacts.put(bytes);
  });
  assert.deepEqual(
    frozen.files.map((file) => file.path),
    ["SKILL.md", "a", "b", "c/one", "c/two", "d"],
  );
  assert.equal(frozen.digest, digestValue(frozen.files));
});

test("a skill reader cannot redirect a write or silently change an earlier file", async (t) => {
  const f = await fixture(t);
  const folder = join(f.directory, "demo");
  await mkdir(join(folder, "scripts"), { recursive: true });
  await writeFile(
    join(folder, "SKILL.md"),
    "---\nname: demo\ndescription: Read resources\n---\nRead scripts/a.\n",
  );
  await writeFile(join(folder, "scripts", "a"), "original");
  await writeFile(join(folder, "scripts", "b"), "second");
  const skills = await freezeSkills([folder], {
    cwd: f.directory,
    agentDir: f.agentDir,
    artifacts: f.artifacts,
  });
  const [skill] = skills;
  const root = join(f.directory, "files");
  const dir = join(root, skill.digest, "scripts");
  const path = join(dir, "a");
  const other = join(f.directory, "other");
  await mkdir(other);
  const install = (before: (n: number) => Promise<void>) => {
    let n = 0;
    return materializeSkills(
      skills,
      {
        ...f.artifacts,
        async read(ref) {
          await before(++n);
          return f.artifacts.read(ref);
        },
      },
      root,
    );
  };
  await assert.rejects(
    install(async (n) => {
      if (n === 2) {
        await rename(dir, dir + "-original");
        await symlink(other, dir, process.platform === "win32" ? "junction" : "dir");
      }
    }),
    { code: "conflict" },
  );
  await assert.rejects(access(join(other, "a")), { code: "ENOENT" });
  await unlink(dir);
  await rename(dir + "-original", dir);
  await assert.rejects(
    install(async (n) => {
      if (n === 3) await writeFile(path, "my edit");
    }),
    { code: "conflict" },
  );
  assert.equal(await readFile(path, "utf8"), "my edit");
  await writeFile(path, "original");
  const staged = join(dir, ".unaccepted-4a30fc58-a187-4874-bb24-4291ff51648d");
  await link(path, staged);
  await materializeSkills(skills, f.artifacts, root);
  assert.equal(await readFile(staged, "utf8"), "original");
  await unlink(staged);
  const external = join(other, "a");
  await link(path, external);
  if (process.platform !== "win32") await chmod(external, 0o700);
  await assert.rejects(materializeSkills(skills, f.artifacts, root), { code: "conflict" });
  if (process.platform !== "win32") assert.equal((await lstat(external)).mode & 0o777, 0o700);
});

test("a skill reader gets separate references and cannot change the manifest during installation", async (t) => {
  const f = await fixture(t);
  const artifact = await f.artifacts.put(Buffer.from("bytes"));
  const files = [
    { path: "entry.md", artifact, executable: false },
    { path: "second", artifact, executable: false },
  ];
  const skill = {
    files,
    digest: digestValue(files),
    description: "demo",
    sourcePath: "demo",
    entryPath: "entry.md",
    name: "demo",
  };
  const target = join(f.directory, "installed");
  let n = 0;
  const [entry] = await materializeSkills(
    [skill],
    {
      ...f.artifacts,
      async read(ref) {
        const bytes = await f.artifacts.read(ref);
        ref.digest = "f".repeat(64);
        if (++n === 1) skill.files[1].path = "../outside";
        return bytes;
      },
    },
    target,
  );
  assert.equal(n, 2);
  assert.equal(artifact.digest, digestBytes(Buffer.from("bytes")));
  assert.equal(await readFile(entry, "utf8"), "bytes");
  assert.equal(await readFile(join(dirname(entry), "second"), "utf8"), "bytes");
  await assert.rejects(access(join(target, "outside")), { code: "ENOENT" });
});

test("missing selected skills report their resolved path before worker acceptance", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.project, "empty-skill"));
  await writeFile(join(f.project, "plain-file"), "not a directory");
  for (const selected of ["missing-skill", "empty-skill", "plain-file/SKILL.md"]) {
    await writeFile(join(f.project, "reader.md"), markdown(`pinata: { skills: [${selected}] }\n`));
    await assert.rejects(f.resolve(), (error: unknown) => {
      const detail = surfaceError(error);
      assert.equal(detail.code, "invalid_input");
      assert.equal(detail.field, "pinata.skills");
      assert(detail.message.includes(join(f.project, selected)));
      assert(error instanceof Error && error.cause instanceof Error);
      return true;
    });
  }
});

test("batch resolution captures definitions once, deduplicates artifacts, and sees later edits", async (t) => {
  const f = await fixture(t);
  const requests = ["first", "second"].map((id) =>
    workerRequestSchema.parse({ id, agent: "reader", task: "Read" }),
  );
  const resolver = createWorkerResolver({
    ...f.options,
    freezeWorker: async (worker) => {
      if (worker.id === "first")
        await writeFile(join(f.personal, "reader.md"), markdown("", "Changed instructions."));
      return worker;
    },
  });
  const writes: string[] = [];
  const storage = {
    putArtifact: async (bytes: Uint8Array) => {
      writes.push(digestBytes(bytes));
      return f.artifacts.put(bytes);
    },
  };
  const workers = await resolver(requests, caller, storage);
  assert.deepEqual(workers[0].definition, workers[1].definition);
  assert.equal(writes.length, new Set(writes).size);
  const later = await resolver([requests[1]], caller, storage);
  assert.notDeepEqual(later[0].definition, workers[0].definition);
});

test("shared plans may finish out of order while model selection and receipts stay ordered", async (t) => {
  const f = await fixture(t);
  const ids = ["first", "second", "third"];
  const selected: string[] = [];
  const finished: string[] = [];
  const resolver = createWorkerResolver({
    ...f.options,
    modelAvailable(candidate) {
      selected.push(candidate.id);
      return true;
    },
    async freezeWorker(worker, request, _caller, artifacts) {
      for (let i = ids.indexOf(worker.id); i < ids.length; i++) await setImmediate();
      finished.push(worker.id);
      return { ...worker, workspacePlan: await artifacts.put(Buffer.from(request.id)) };
    },
  });
  const requests = ids.map((id) =>
    workerRequestSchema.parse({ id, agent: "reader", task: "Read", model: model(id) }),
  );
  const workers = await resolver(requests, caller, { putArtifact: f.artifacts.put });
  assert.deepEqual(selected, ids);
  assert.deepEqual(finished, [...ids].reverse());
  assert.deepEqual(
    workers.map((worker) => worker.id),
    ids,
  );
  for (const worker of workers) {
    assert.deepEqual(worker.model, model(worker.id));
    assert.deepEqual(worker.modelSource, { kind: "task" });
    assert(worker.workspacePlan);
    assert.equal((await f.artifacts.read(worker.workspacePlan)).toString(), worker.id);
  }
});

test("an earlier plan failure wins over a later resolution error after all writes drain", async (t) => {
  const f = await fixture(t);
  const finished: string[] = [];
  const resolver = createWorkerResolver({
    ...f.options,
    modelAvailable: (candidate) => candidate.id !== "denied",
    async freezeWorker(worker) {
      if (worker.id !== "second") await setImmediate();
      if (worker.id === "last") await setImmediate();
      finished.push(worker.id);
      if (worker.id !== "last") throw new DomainError("conflict", "Plan changed", "workspace");
      return worker;
    },
  });
  const requests = ["first", "second", "last", "denied"].map((id) =>
    workerRequestSchema.parse({ id, agent: "reader", task: "Read", model: model(id) }),
  );
  await assert.rejects(resolver(requests, caller, { putArtifact: f.artifacts.put }), (error) => {
    assert(error instanceof DomainError && error.cause instanceof DomainError);
    assert.deepEqual(error.toJSON(), {
      code: "conflict",
      field: "workspace",
      message: "Worker first: Plan changed",
    });
    return true;
  });
  assert.deepEqual(finished, ["second", "first", "last"]);
});

test("worktree and parent context capture stay serial between shared groups", async (t) => {
  const f = await fixture(t);
  const events: string[] = [];
  const resolver = createWorkerResolver({
    ...f.options,
    async parentContext(request) {
      events.push("capture " + request.id);
      return f.artifacts.put(Buffer.from("parent"));
    },
    async freezeWorker(worker) {
      events.push("start " + worker.id);
      await setImmediate();
      events.push("finish " + worker.id);
      return worker;
    },
  });
  const requests = [
    { id: "a" },
    { id: "b", workspace: "worktree" },
    { id: "c", workspace: "worktree" },
    { id: "d" },
    { id: "e", inheritContext: "parent" },
    { id: "f" },
  ].map((request) => workerRequestSchema.parse({ agent: "reader", task: "Read", ...request }));
  await resolver(requests, caller, { putArtifact: f.artifacts.put });
  assert.deepEqual(events, [
    "start a",
    "finish a",
    "start b",
    "finish b",
    "start c",
    "finish c",
    "start d",
    "finish d",
    "capture e",
    "start e",
    "finish e",
    "start f",
    "finish f",
  ]);
});
