import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { digestValue } from "../../engine/contracts/digest.ts";
import { runCli } from "../../engine/headless/main.ts";
import { newestFirst, projectRuns } from "../../engine/sources/project.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { parseConversationManifest, storeConversation } from "../../engine/storage/conversation.ts";
import { DurableStore } from "../../engine/storage/index.ts";
import { discoverWorkspaceStore } from "../../engine/workspace/location.ts";
import { UiSource, uiState } from "./rewrite-ui-fixture.ts";

async function temporary(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pinata-project-runs-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}
async function save(workspace: string, run: string, custom?: string): Promise<string> {
  const directory = custom ?? join((await discoverWorkspaceStore(workspace)).store, run);
  const store = await DurableStore.open({
    directory,
    manifest: {
      schemaVersion: 1,
      run,
      workspace,
      store: directory,
      createdAt: "2026-11-15T00:00:00.000Z",
    },
  });
  await store.close();
  return directory;
}

function capacity(maxConcurrent: number) {
  const transition = { kind: "capacity_changed" as const, maxConcurrent };
  return {
    requestId: `capacity-${maxConcurrent}`,
    payloadDigest: digestValue(transition),
    transition,
  };
}

test("switching between live saved readers rechecks both histories and keeps separate snapshots", async (t) => {
  const root = await temporary(t);
  const a = await save(root, "first");
  const b = await save(root, "second");
  const first = await openSavedSource(a);
  const second = await openSavedSource(b);
  const store = await DurableStore.open({ directory: a });
  await store.append(capacity(7));
  await store.close();
  const updated = await openSavedSource(a);
  assert.equal(updated.snapshot().snapshot.maxConcurrent, 7);
  assert.equal(updated.snapshot().snapshot.workers, first.snapshot().snapshot.workers);
  assert.equal(first.snapshot().revision, 0);
  assert.equal(second.snapshot().revision, 0);
  assert.notEqual(first.snapshot().snapshot, second.snapshot().snapshot);
  assert.equal((await openSavedSource(b)).snapshot().snapshot, second.snapshot().snapshot);
  await appendFile(join(a, "journal.jsonl"), "{");
  await assert.rejects(openSavedSource(a), /unresolved journal tail/);
  assert.equal(updated.snapshot().revision, 1);
  assert.equal((await openSavedSource(b)).snapshot().revision, 0);
});

test("switching among nine live runs drops the least recent index and preserves every reader", async (t) => {
  const root = await temporary(t);
  const paths = await Promise.all(
    Array.from({ length: 9 }, (_, i) => save(root, `run-${i}`, join(root, `run-${i}`))),
  );
  const readers = [];
  for (const path of paths.slice(0, 8)) readers.push(await openSavedSource(path));
  const first = readers[0].snapshot().snapshot;
  const second = readers[1].snapshot().snapshot;
  assert.equal((await openSavedSource(paths[0])).snapshot().snapshot, first);
  readers.push(await openSavedSource(paths[8]));
  assert.equal((await openSavedSource(paths[0])).snapshot().snapshot, first);
  const reopened = (await openSavedSource(paths[1])).snapshot().snapshot;
  assert.notEqual(reopened, second);
  assert.deepEqual(reopened, second);
  for (const [i, reader] of readers.entries()) {
    assert.equal(reader.snapshot().snapshot.run, `run-${i}`);
  }
});

test("saved readers can share a pending open but must see edits after verification starts", async (t) => {
  const root = await temporary(t);
  const directory = await save(root, "simultaneous");
  const manifest = join(directory, "run.json");
  const original = await readFile(manifest);
  const read = readFile;
  let opens = 0;
  let late: Promise<void> | undefined;
  const hook = t.mock.method(fs.promises, "readFile", async (path: string) => {
    const bytes = await read(path);
    if (path === manifest && ++opens === 1) {
      await writeFile(manifest, "{}");
      late = assert.rejects(openSavedSource(directory), /manifest/);
    }
    return bytes;
  });
  try {
    syncBuiltinESMExports();
    const [a, b] = await Promise.all([openSavedSource(directory), openSavedSource(directory)]);
    assert(late);
    await late;
    assert.notEqual(a, b);
    assert.notEqual(a.capabilities, b.capabilities);
    assert.equal(a.snapshot().snapshot, b.snapshot().snapshot);
    assert.equal(opens, 2);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  await writeFile(manifest, original);
  assert.equal((await openSavedSource(directory)).snapshot().revision, 0);
});

test("a new saved reader verifies the journal, manifest and current owner before reusing state", async (t) => {
  const root = await temporary(t);
  const directory = await save(root, "reopen");
  const store = await DurableStore.open({ directory });
  const frame = await store.append(capacity(2));
  const original = await openSavedSource(directory);
  assert.equal(original.snapshot().ownerEpoch, store.owner.epoch);
  await store.close();
  const reader = await openSavedSource(directory);
  assert.notEqual(reader, original);
  assert.equal(reader.snapshot().ownerEpoch, `saved/${frame.digest}`);
  const shared = reader.snapshot().snapshot.workers;
  assert(Object.isFrozen(shared));
  assert.equal(shared, original.snapshot().snapshot.workers);
  const query = { method: "query", input: { kind: "events", since: 0 } };
  const events = await reader.request(query);
  assert(
    events.status === "ok" &&
      events.response.method === "query" &&
      events.response.result.kind === "events",
  );
  const [event] = events.response.result.events;
  assert.equal(event.kind, "committed");
  assert.equal(event.ownerEpoch, reader.snapshot().ownerEpoch);
  assert(Object.isFrozen(event.transition));

  const manifest = join(directory, "run.json");
  const bytes = await readFile(manifest);
  await writeFile(manifest, "{}");
  await assert.rejects(openSavedSource(directory), /manifest/);
  await writeFile(manifest, bytes);

  const path = join(directory, "journal.jsonl");
  const info = await stat(path);
  const record = { ...frame.record, ...capacity(3) };
  await writeFile(path, JSON.stringify({ ...frame, record }) + "\n");
  await utimes(path, info.atime, info.mtime);
  assert.equal((await stat(path)).size, info.size);
  await assert.rejects(openSavedSource(directory), /Corrupt committed journal frame/);
  await writeFile(path, JSON.stringify({ ...frame, record, digest: digestValue(record) }) + "\n");
  await utimes(path, info.atime, info.mtime);
  const replacement = await openSavedSource(directory);
  assert.equal(replacement.snapshot().snapshot.maxConcurrent, 3);
  assert.equal(original.snapshot().snapshot.maxConcurrent, 2);

  const next = await DurableStore.open({ directory });
  await next.append(capacity(4));
  await next.close();
  const appended = await openSavedSource(directory);
  assert.equal(appended.snapshot().revision, 2);
  assert.equal(appended.snapshot().snapshot.maxConcurrent, 4);
  assert.equal(appended.snapshot().snapshot.workers, replacement.snapshot().snapshot.workers);
  assert.equal(replacement.snapshot().revision, 1);
  await appendFile(path, "{");
  await assert.rejects(openSavedSource(directory), /unresolved journal tail/);
});

test("verified journal prefixes retain exact request, digest and revision checks across blocks", async (t) => {
  const root = await temporary(t);
  const directory = await save(root, "journal-tail");
  const empty = await openSavedSource(directory);
  const store = await DurableStore.open({ directory });
  const prior = await store.append(capacity(3));
  const last = await store.append({ ...capacity(4), requestId: "🍭".repeat(262147) });
  await store.close();
  const prefix = await openSavedSource(directory);
  assert.equal(empty.snapshot().revision, 0);
  assert.equal(prefix.snapshot().revision, 2);
  const path = join(directory, "journal.jsonl");
  const original = await readFile(path);
  const record = { ...last.record, ...capacity(5), previousDigest: last.digest, revision: 3 };
  const encode = (value: typeof record) =>
    JSON.stringify({
      record: value,
      digest: digestValue(value),
      commit: "pinata.commit.v1",
    }) + "\n";
  for (const invalid of [
    { ...record, requestId: prior.record.requestId },
    { ...record, previousDigest: prior.digest },
    { ...record, revision: 4 },
  ]) {
    await appendFile(path, encode(invalid));
    await assert.rejects(
      openSavedSource(directory),
      new RegExp(`frame at byte ${original.length}`),
    );
    await writeFile(path, original);
    assert.equal(prefix.snapshot().snapshot.maxConcurrent, 4);
  }
  await appendFile(path, encode({ ...record, requestId: "界".repeat(350000) }));
  const [a, b] = await Promise.all([openSavedSource(directory), openSavedSource(directory)]);
  assert.deepEqual(a.snapshot(), b.snapshot());
  assert.equal(a.snapshot().revision, 3);
  assert.equal(a.snapshot().snapshot.maxConcurrent, 5);
  await writeFile(path, original);
  const restored = await openSavedSource(directory);
  assert.deepEqual(restored.snapshot(), prefix.snapshot());
  assert.equal(b.snapshot().revision, 3);
});

test("saved readers recheck direct artifacts and conversation chunks after a verified replay", async (t) => {
  const root = await temporary(t);
  const directory = await save(root, "verified-artifacts");
  const store = await DurableStore.open({ directory });
  const transcript = await storeConversation(
    Buffer.from(
      Array.from({ length: 300 }, (_, index) => JSON.stringify({ index }) + "\n").join(""),
    ),
    {
      kind: "assignment",
      ref: { run: store.manifest.run, worker: "base", assignment: 1 },
      session: "history",
      fromEntry: null,
      throughEntry: "last",
    },
    { put: (bytes) => store.putArtifact(bytes), read: (ref) => store.readArtifact(ref) },
  );
  const saved = parseConversationManifest(await store.readArtifact(transcript));
  assert(saved);
  const direct = await store.putArtifact(Buffer.from("evidence"));
  await store.append({ ...capacity(2), artifacts: [transcript, direct] });
  await store.close();
  const original = await openSavedSource(directory);
  const path = join(directory, "artifacts", direct.digest);
  await writeFile(path, "modified");
  await assert.rejects(openSavedSource(directory), /Corrupt committed journal frame at byte 0/);
  await writeFile(path, "evidence");
  const reopened = await openSavedSource(directory);
  assert.equal(reopened.snapshot().snapshot.workers, original.snapshot().snapshot.workers);
  await rm(join(directory, "artifacts", saved.chunks[1].artifact.digest));
  await assert.rejects(openSavedSource(directory), /Corrupt committed journal frame at byte 0/);
  assert.equal(reopened.snapshot().revision, 1);
});

test("project runs include sibling worktrees and matching bound custom stores, excluding other repositories", async (t) => {
  const root = await temporary(t);
  const first = join(root, "first");
  const second = join(root, "second");
  const sibling = join(root, "sibling");
  const git = (cwd: string, args: string[]) => promisify(execFile)("git", args, { cwd });
  for (const directory of [first, second]) {
    await mkdir(directory);
    await git(directory, ["init"]);
    await git(directory, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    ]);
  }
  await git(first, ["worktree", "add", "--detach", sibling]);
  const primary = await save(first, "first-run");
  await save(sibling, "sibling-run");
  const unrelated = await save(second, "second-run");
  const custom = await save(first, "custom-run", join(root, "custom"));
  const live = Object.assign(new UiSource({ ...uiState(0), run: "custom-run" }), {
    location: { workspace: first, directory: custom },
  });
  const foreign = Object.assign(new UiSource({ ...uiState(0), run: "second-run" }), {
    location: { workspace: second, directory: unrelated },
  });
  const catalog = projectRuns(sibling, () => [live, foreign]);
  const before = await readFile(join(primary, "run.json"));
  const listed = await catalog.list();
  assert.deepEqual(listed.runs.map((entry) => entry.run).sort(), [
    "custom-run",
    "first-run",
    "sibling-run",
  ]);
  assert.equal(listed.skipped, 0);
  const bound = listed.runs.find((entry) => entry.run === live.run);
  const retained = listed.runs.find((entry) => entry.run === "first-run");
  assert(bound && retained);
  assert.deepEqual(bound.summary, { workers: 0, assignments: 0, unfinished: 0 });
  assert.equal(await catalog.open(bound), live);
  let inspected = "";
  const code = await runCli(["status", "--workspace", sibling, "--latest", "--json"], {
    out: (text) => (inspected += text),
    error() {},
    input: async () => "",
    signal: t.signal,
  });
  assert.equal(code, 0, inspected);
  assert.equal(JSON.parse(inspected).response.result.state.run, "first-run");
  const saved = await catalog.open(retained);
  assert.equal(saved.capabilities.control, false);
  assert.equal(saved.capabilities.recover, false);
  assert.equal(saved.capabilities.live, false);
  assert.deepEqual(await readFile(join(primary, "run.json")), before);
  assert.deepEqual(await saved.request({ method: "recover", input: {} }), {
    status: "error",
    error: {
      code: "unsupported",
      message:
        "Saved run sources cannot wait, recover or acknowledge notifications; use Pi tools or an embedded owning runtime",
    },
  });
  assert.equal(live.calls.length, 0);
  assert.equal(foreign.calls.length, 0);
  await assert.rejects(
    catalog.open({
      run: "second-run",
      directory: unrelated,
      workspace: second,
      live: false,
      control: false,
    }),
    /no longer belongs/,
  );
});

test("non-Git discovery validates manifests and skips unreadable evidence without opening ownership", async (t) => {
  const root = await temporary(t);
  const first = join(root, "first");
  const other = join(root, "other");
  await mkdir(first);
  await mkdir(other);
  const directory = await save(first, "saved-run");
  const foreign = await save(other, "foreign", join(first, ".pinata/runs/foreign"));
  const broken = join(first, ".pinata/runs/broken");
  await mkdir(broken);
  await writeFile(join(broken, "run.json"), "invalid");
  const catalog = projectRuns(first, () => []);
  const listed = await catalog.list();
  assert.deepEqual(
    listed.runs.map((entry) => entry.directory),
    [directory],
  );
  assert.equal(listed.skipped, 1);
  const saved = await catalog.open(listed.runs[0]);
  assert.equal(await catalog.open(listed.runs[0]), saved);
  const manifest = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
  await writeFile(join(directory, "run.json"), JSON.stringify({ ...manifest, workspace: other }));
  await assert.rejects(catalog.open(listed.runs[0]), /no longer belongs/);
  assert.equal((await projectRuns(other, () => []).list()).runs.length, 0);
  assert(foreign.startsWith(first));
});

test("a project reader stays with the selected run across reuse of the same directory", async (t) => {
  const workspace = await temporary(t);
  const directory = await save(workspace, "first");
  const manifest = join(directory, "run.json");
  const original = JSON.parse(await readFile(manifest, "utf8"));
  const catalog = projectRuns(workspace, () => []);
  const [first] = (await catalog.list()).runs;
  const active = await catalog.open(first);
  assert.equal(active.run, first.run);
  await writeFile(manifest, JSON.stringify({ ...original, run: "second" }));
  await assert.rejects(catalog.open(first), { code: "conflict" });
  const [second] = (await catalog.list()).runs;
  const next = await catalog.open(second);
  assert.equal(next.run, "second");
  assert.equal(next.snapshot().snapshot.run, "second");
  assert.equal(active.snapshot().snapshot.run, "first");

  await writeFile(
    manifest,
    JSON.stringify({
      ...original,
      run: "second",
      createdAt: "2026-11-16T00:00:00.000Z",
    }),
  );
  await assert.rejects(catalog.open(second), { code: "conflict" });
  const [replacement] = (await catalog.list()).runs;
  const current = await catalog.open(replacement);
  assert.notEqual(current, next);
  assert.equal(current.run, "second");
  assert.equal(current.capabilities.control, false);
  assert.equal(await catalog.open(replacement), current);
});

test("a manifest change between selection and saved replay cannot populate the project catalog", async (t) => {
  const workspace = await temporary(t);
  const directory = await save(workspace, "selected");
  const manifest = join(directory, "run.json");
  const original = await readFile(manifest);
  const saved = JSON.parse(original.toString("utf8"));
  const catalog = projectRuns(workspace, () => []);
  const [selection] = (await catalog.list()).runs;
  const read = readFile;
  let changed = false;
  const hook = t.mock.method(fs.promises, "readFile", async (path: string) => {
    const bytes = await read(path);
    if (path === manifest && !changed) {
      changed = true;
      await writeFile(manifest, JSON.stringify({ ...saved, workspace: join(workspace, "other") }));
    }
    return bytes;
  });
  try {
    syncBuiltinESMExports();
    await assert.rejects(catalog.open(selection), { code: "conflict" });
    assert(changed);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    await writeFile(manifest, original);
  }
  const source = await catalog.open(selection);
  assert.equal(source.location?.workspace, workspace);
  assert.equal(source.snapshot().snapshot.run, selection.run);
});

test("the catalog preserves active readers across concurrent opens and other histories", async (t) => {
  const workspace = await temporary(t);
  for (let i = 0; i < 12; i++) await save(workspace, "saved-" + i);
  const catalog = projectRuns(workspace, () => []);
  const { runs } = await catalog.list();
  assert.equal(runs.length, 12);
  const [first, ...others] = runs;
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => catalog.open(first)));
  for (const reader of concurrent) assert.equal(reader, concurrent[0]);
  const active = await Promise.all(others.map((run) => catalog.open(run)));
  assert.equal(await catalog.open(first), concurrent[0]);
  for (const [i, run] of others.entries()) {
    assert.equal(await catalog.open(run), active[i]);
    assert.equal(active[i].snapshot().snapshot.run, run.run);
  }
  const second = await projectRuns(workspace, () => []).open(first);
  assert.notEqual(concurrent[0], second);
  assert.notEqual(concurrent[0].capabilities, second.capabilities);
});

test("a project listing checks every store and resolves each workspace again after reading the manifests", async (t) => {
  const root = await temporary(t);
  const first = join(root, "repo-a");
  const other = join(root, "repo-b");
  const linked = join(root, "linked");
  for (const path of [first, other]) await promisify(execFile)("git", ["init", "--quiet", path]);
  await mkdir(linked);
  const marker = join(linked, ".git");
  const pointer = (project: string) => "gitdir: " + join(project, ".git") + "\n";
  await writeFile(marker, pointer(first));
  const names = Array.from({ length: 10 }, (_, i) => "retained-" + i);
  for (const name of names) await save(linked, name);
  const catalog = projectRuns(first, () => []);
  const listed = await catalog.list();
  assert.deepEqual(
    listed.runs.map((run) => run.run),
    names,
  );
  assert.equal(listed.skipped, 0);
  const selected = listed.runs[0];
  await catalog.open(selected);

  // Change the Git pointer between batches, after some folders have been
  // read. No early batch should retain or publish its old membership.
  const read = readFile;
  let manifests = 0;
  let pointers = 0;
  const hook = t.mock.method(fs.promises, "readFile", async (path: string, encoding: "utf8") => {
    const result = await read(path, encoding);
    if (path === marker) pointers++;
    if (path.endsWith("run.json") && ++manifests === names.length)
      await writeFile(marker, pointer(other));
    return result;
  });
  try {
    syncBuiltinESMExports();
    assert.deepEqual(await catalog.list(), { runs: [], skipped: 0 });
    assert.equal(manifests, names.length);
    assert.equal(pointers, 1);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(catalog.open(selected), /no longer belongs/);
  await writeFile(marker, "invalid");
  assert.deepEqual(await catalog.list(), { runs: [], skipped: names.length });
  await writeFile(marker, pointer(first));
  const path = join(selected.directory, "run.json");
  const original = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...original, store: listed.runs[1].directory }));
  const lists = await Promise.all([catalog.list(), catalog.list()]);
  for (const list of lists) assert.deepEqual(list, { runs: listed.runs.slice(1), skipped: 0 });
  await assert.rejects(catalog.open(selected), /no longer belongs/);
});

test("run ordering compares instants, then exact IDs and paths, with undated stores last", () => {
  const saved = { run: "a", directory: "2", workspace: ".", live: false, control: false };
  const dated = { ...saved, createdAt: "2026-01-02T00:00:00Z" };
  const ordered = [
    saved,
    { ...dated, run: "z" },
    { ...saved, run: "older", createdAt: "2026-01-02T01:00:00+02:00" },
    dated,
    { ...dated, directory: "1" },
  ].sort(newestFirst);
  assert.deepEqual(
    ordered.map((r) => [r.run, r.directory]),
    [
      ["a", "1"],
      ["a", "2"],
      ["z", "2"],
      ["older", "2"],
      ["a", "2"],
    ],
  );
});
