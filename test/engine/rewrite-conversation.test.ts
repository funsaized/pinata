import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  openConversation,
  checkpointConversation,
  validateConversation,
} from "../../engine/agent/conversation.ts";
import {
  frozenWorkerSchema,
  type ArtifactPort,
  type BackendLaunch,
} from "../../engine/contracts/index.ts";
import {
  isConversationManifest,
  materializeConversation,
  parseConversationManifest,
  readConversationPage,
  readPiSession,
  storeConversation,
  verifyConversation,
  type ConversationManifest,
} from "../../engine/storage/conversation.ts";
import { restoreIndex } from "../../engine/agent/session-index.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { processArtifacts } from "../../engine/backends/process-transport.ts";

function artifactPort(): ArtifactPort {
  const bytesByDigest = new Map<string, Buffer>();
  return {
    async put(input) {
      const bytes = Buffer.from(input);
      const digest = digestBytes(bytes);
      bytesByDigest.set(digest, bytes);
      return { digest, size: bytes.length };
    },
    async read(ref) {
      const bytes = bytesByDigest.get(ref.digest);
      if (!bytes) throw new Error("Missing fixture artifact");
      return Buffer.from(bytes);
    },
  };
}

const worker = frozenWorkerSchema.parse({
  id: "reader",
  agent: "reader",
  definition: { digest: "a".repeat(64), size: 0 },
  fallbacks: [],
  tools: ["read"],
  access: "read",
  workspace: "shared",
  backend: "in-process",
  lifetime: "attached",
  grants: {
    access: "read",
    tools: ["read"],
    workspaces: ["shared"],
    inheritContext: false,
    memory: { scope: "none", access: "read" },
    delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
  },
});

test("replacement conversations restore immutable worker checkpoints without changing the original", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-conversation-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const manager = SessionManager.create(directory, join(directory, "original"));
  manager.appendMessage({ role: "user", content: "First assignment", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("First answer"));
  manager.appendCustomMessageEntry("pinata.input", "A retained message", false, {
    messageId: "message-1",
  });
  const checkpoint = await checkpointConversation(manager, worker.id, artifacts);
  const originalPath = manager.getSessionFile();
  assert(originalPath);
  const before = await readFile(originalPath);
  assert.deepEqual(await artifacts.read(checkpoint.artifact), before);
  const launch: BackendLaunch = {
    ref: { run: "run", worker: worker.id, assignment: 2 },
    attemptId: "attempt-2",
    worker,
    cwd: directory,
    initialMessages: [],
    brief: { task: "Follow-up", context: [], dependencies: [] },
    continuation: checkpoint,
    storeDirectory: directory,
    artifacts,
    ownerEpoch: "epoch",
  };
  const continued = await openConversation(launch);
  assert.equal(continued.getSessionId(), manager.getSessionId());
  assert.equal(continued.getLeafId(), checkpoint.branch);
  assert.match(JSON.stringify(continued.buildSessionContext().messages), /First answer/);
  continued.appendMessage({ role: "user", content: "Second assignment", timestamp: 2 });
  assert.deepEqual(await readFile(originalPath), before);
  assert.notEqual(
    (await checkpointConversation(continued, worker.id, artifacts)).artifact.digest,
    checkpoint.artifact.digest,
  );
  await assert.rejects(
    openConversation({ ...launch, continuation: undefined }),
    /no saved conversation/,
  );
  await assert.rejects(
    openConversation({ ...launch, continuation: { ...checkpoint, worker: "someone-else" } }),
    /different worker/,
  );
  await assert.rejects(
    openConversation({ ...launch, continuation: { ...checkpoint, branch: "missing-entry" } }),
    /branch checkpoint/,
  );
});

test("replacement conversations refuse corrupt or unknown session formats", () => {
  const header = { type: "session", version: 3, id: "fixture", timestamp: "now", cwd: "/fixture" };
  const entry = {
    type: "message",
    id: "entry",
    parentId: null,
    timestamp: "now",
    message: { role: "user", content: "hello", timestamp: 1 },
  };
  const encode = (records: unknown[]) =>
    Buffer.from(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  assert.equal(validateConversation(encode([header, entry])).entries, 1);
  assert.throws(() => validateConversation(encode([header, entry]).subarray(0, -1)), /incomplete/);
  assert.throws(
    () => validateConversation(encode([{ ...header, version: 99 }, entry])),
    /Unsupported/,
  );
  assert.throws(() => validateConversation(encode([header, entry, entry])), /duplicate/);
  assert.throws(
    () => validateConversation(encode([header, { ...entry, parentId: "missing" }])),
    /broken/,
  );
  assert.throws(
    () => validateConversation(Buffer.from(JSON.stringify(header) + "\n{bad}\n")),
    /cannot be restored/,
  );
});

test("repeated checkpoints recheck the file, isolate failed extensions and detect changes across the prefix", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-prefix-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const path = join(directory, "session.jsonl");
  const manager = {
    getSessionFile: () => path,
    getLeafId: () => "m128",
    getSessionId: () => "session",
  };
  const header = { type: "session", version: 3, id: "session", timestamp: "now", cwd: directory };
  const rows = Array.from({ length: 130 }, (_, i) =>
    JSON.stringify({
      type: "message",
      timestamp: "now",
      id: "m" + i,
      parentId: i ? "m" + (i - 1) : null,
    }),
  );
  const original = [JSON.stringify(header), ...rows].join("\n") + "\n";
  const save = async (text: string) => {
    await writeFile(path, text);
    const saved = await checkpointConversation(manager, worker.id, artifacts);
    assert.deepEqual(await materializeConversation(saved.artifact, artifacts), Buffer.from(text));
  };
  await save(original);
  const branch = JSON.stringify({ type: "label", timestamp: "now", id: "branch", parentId: "m3" });
  await assert.rejects(save(original + branch + "\n" + rows[4] + "\n"), /duplicate/);
  await save(original + branch + "\n");
  await assert.rejects(save(original + branch.replace("m3", "xx") + "\n"), /broken/);
  await save(original);
  await assert.rejects(save(original.replace("m129", "m105")), /duplicate/);
  await save(original);
  await assert.rejects(save(original.replace("m20", "x20")), /broken/);
  await save(original);
  await assert.rejects(save(original.replace('"id":"session"', '"id":"another"')), /identity/);
  await save(original);
  await assert.rejects(save(original.slice(0, -1)), /incomplete/);
  await save(original.slice(0, -(rows[129].length + 1)));
  await save(original.replace("now", "new"));
});

test("checkpoint hashes follow a shorter prefix, a longer final record and an append", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-digests-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = artifactPort();
  const path = join(directory, "session.jsonl");
  const manager = {
    getSessionFile: () => path,
    getLeafId: () => "leaf",
    getSessionId: () => "session",
  };
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "now",
    cwd: directory,
  });
  const body = Array.from({ length: 300 }, (_, i) =>
    JSON.stringify({
      type: "custom",
      timestamp: "now",
      id: "m" + i,
      parentId: i ? "m" + (i - 1) : null,
      data: "🍬".repeat(1024),
    }),
  );
  const last = (parentId: string, size: number) =>
    JSON.stringify({
      type: "message",
      id: "leaf",
      parentId,
      timestamp: "now",
      data: "x".repeat(size),
    });
  const save = async (rows: string[]) => {
    const bytes = Buffer.from([header, ...rows].join("\n") + "\n");
    await writeFile(path, bytes);
    const saved = await checkpointConversation(manager, worker.id, files);
    const expected = await storeConversation(bytes, { kind: "pi", session: "session" }, files);
    assert.deepEqual(saved.artifact, expected);
    assert.deepEqual(await materializeConversation(saved.artifact, files), bytes);
  };
  await save([...body, last("m299", 3)]);
  // The old prefix ends inside the new final record.
  const shorter = [...body.slice(0, 135), last("m134", 900_000)];
  await save(shorter);
  await save(shorter);
  await save([
    ...shorter,
    JSON.stringify({ type: "label", timestamp: "now", id: "next", parentId: "leaf" }),
  ]);
  await assert.rejects(
    save([...body.slice(0, 135), last("m299", 900_000)]),
    /broken session branch/,
  );
  await save([...body, last("m299", 4)]);
});

test("concurrent restores and the original manager validate independent branches and edits", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-restore-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const original = SessionManager.create(directory, join(directory, "original"));
  for (let i = 0; i < 150; i++)
    original.appendMessage({ role: "user", content: String(i), timestamp: i });
  original.appendMessage(fauxAssistantMessage("First answer"));
  const save = (manager: SessionManager) => checkpointConversation(manager, worker.id, artifacts);
  const continuation = await save(original);
  const launch: BackendLaunch = {
    ref: { run: "run", worker: worker.id, assignment: 2 },
    attemptId: "next",
    worker,
    cwd: directory,
    initialMessages: [],
    brief: { task: "Continue", context: [], dependencies: [] },
    continuation,
    storeDirectory: directory,
    artifacts,
    ownerEpoch: "epoch",
  };
  const [first, second] = await Promise.all([openConversation(launch), openConversation(launch)]);
  const previous = await readFile(original.getSessionFile()!, "utf8");
  const row = (id: string, parentId: string) =>
    JSON.stringify({ type: "label", id, parentId, timestamp: "now" }) + "\n";
  // Each file can use the same fresh ID. A failed validation cannot leak
  // a partial extension to either sibling, even after reusing a prefix.
  const added = row("shared-id", continuation.branch);
  const duplicate = row("shared-id", "shared-id");
  await writeFile(first.getSessionFile()!, previous + added + duplicate);
  await assert.rejects(save(first), /duplicate ID/);
  for (const [i, manager] of [second, original, first].entries()) {
    const bytes = previous + added + row("new-" + i, "shared-id");
    await writeFile(manager.getSessionFile()!, bytes);
    const saved = await save(manager);
    assert.deepEqual(await materializeConversation(saved.artifact, artifacts), Buffer.from(bytes));
  }
  const restored = await openConversation({ ...launch, continuation: await save(second) });
  const path = restored.getSessionFile()!;
  const bytes = await readFile(path, "utf8");
  await writeFile(path, bytes.replace('"type":"message"', '"type":"unknown"'));
  await assert.rejects(save(restored), /Unknown entry/);
  await writeFile(path, bytes + row("borrowed", "new-0"));
  const valid = await save(restored);
  assert.deepEqual(await materializeConversation(valid.artifact, artifacts), await readFile(path));
});

test("validation stays with the latest verified checkpoint for each worker on one port", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-index-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const prepare = async (id: string) => {
    const manager = SessionManager.create(directory, join(directory, id));
    for (let i = 0; i < 150; i++)
      manager.appendMessage({ role: "user", content: id + " " + i, timestamp: i });
    manager.appendMessage(fauxAssistantMessage(id));
    const saved = await checkpointConversation(manager, id, artifacts);
    const file = await readPiSession(saved.artifact, artifacts);
    return { manager, saved, file };
  };
  const first = await prepare("one");
  const second = await prepare("two");
  const { saved, file, manager } = first;
  assert.equal(restoreIndex({ ...artifacts }, saved, file).proof, undefined);
  assert.equal(restoreIndex(artifacts, { ...saved, worker: "two" }, file).proof, undefined);
  assert.equal(
    restoreIndex(artifacts, saved, { ...file, prefix: second.file.prefix }).proof,
    undefined,
  );
  assert.equal(
    restoreIndex(artifacts, saved, { ...file, content: second.file.content }).proof,
    undefined,
  );
  // Even after a reader takes the private ID set, another reader can
  // verify the same bytes without borrowing that set from its peer.
  for (const item of [first, second, first]) {
    const { proof } = restoreIndex(artifacts, item.saved, item.file);
    assert(proof);
    assert.equal(proof.id, item.saved.id);
    assert.equal(proof.count + 1, item.manager.getEntryCount());
  }
  manager.appendMessage(fauxAssistantMessage("follow-up"));
  await checkpointConversation(manager, saved.worker, artifacts);
  assert.equal(restoreIndex(artifacts, saved, file).proof, undefined);
  assert.equal(restoreIndex(artifacts, second.saved, second.file).proof?.id, second.saved.id);
});

test("large session restores yield between Pi opens and keep each worker isolated after a failure", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-turns-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const workers = ["first", "second", "third", "last"];
  const launches = await Promise.all(
    workers.map(async (id): Promise<BackendLaunch> => {
      const manager = SessionManager.create(directory, join(directory, id));
      for (let i = 0; i < 512; i++)
        manager.appendMessage({ role: "user", content: id, timestamp: i });
      manager.appendMessage(fauxAssistantMessage(id));
      const continuation = await checkpointConversation(manager, id, artifacts);
      return {
        ref: { run: "run", worker: id, assignment: 2 },
        attemptId: id,
        worker: { ...worker, id },
        cwd: directory,
        initialMessages: [],
        brief: { task: "Continue", context: [], dependencies: [] },
        continuation,
        storeDirectory: directory,
        artifacts,
        ownerEpoch: "epoch",
      };
    }),
  );

  const owner = new AsyncLocalStorage<string>();
  const open = SessionManager.open.bind(SessionManager);
  const failed = new Error("Pi could not open this session");
  let busy = false;
  let attempts = 0;
  t.mock.method(SessionManager, "open", (path: string, dir: string, cwd: string) => {
    const id = owner.getStore();
    assert(id);
    assert.equal(dir, join(directory, "sessions", id));
    assert.equal(busy, false, "input gets a turn before the next synchronous open");
    busy = true;
    void setImmediate().then(() => {
      busy = false;
    });
    attempts++;
    if (id === "second") throw failed;
    return open(path, dir, cwd);
  });
  const results = await Promise.allSettled(
    launches.map((launch) => owner.run(launch.worker.id, () => openConversation(launch))),
  );
  await setImmediate();
  assert.equal(owner.getStore(), undefined);
  assert.equal(attempts, workers.length);
  for (const [i, result] of results.entries()) {
    if (workers[i] === "second") {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason, failed);
      continue;
    }
    assert.equal(result.status, "fulfilled");
    assert.equal(result.value.getLeafId(), launches[i].continuation?.branch);
    assert.equal(result.value.getSessionId(), launches[i].continuation?.id);
  }
});

test("a large checkpoint rechecks ordered IDs and file bytes after donating its index", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-id-order-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const manager = SessionManager.create(directory, join(directory, "original"));
  const content = "x".repeat(132_000);
  for (let i = 0; i < 130; i++) manager.appendMessage({ role: "user", content, timestamp: i });
  manager.appendMessage(fauxAssistantMessage("Last saved answer"));
  const path = manager.getSessionFile()!;
  const bytes = await readFile(path);
  assert(bytes.length > 16 * 1024 * 1024);
  const save = () => checkpointConversation(manager, worker.id, artifacts);
  const continuation = await save();
  const launch: BackendLaunch = {
    ref: { run: "run", worker: worker.id, assignment: 2 },
    attemptId: "next",
    worker,
    cwd: directory,
    initialMessages: [],
    brief: { task: "Continue", context: [], dependencies: [] },
    continuation,
    storeDirectory: directory,
    artifacts,
    ownerEpoch: "epoch",
  };
  await openConversation(launch);

  const entries = manager.getEntries();
  const getEntries = t.mock.method(manager, "getEntries", () =>
    entries.map((entry, i) => (i ? entry : { ...entry, id: "invented" })),
  );
  const extra = (id: string, parentId: string) =>
    Buffer.from(JSON.stringify({ type: "label", timestamp: "now", id, parentId }) + "\n");
  await writeFile(path, Buffer.concat([bytes, extra("new", "invented")]));
  await assert.rejects(save(), /broken session branch/);
  assert.equal(getEntries.mock.callCount(), 1);
  await writeFile(path, Buffer.concat([bytes, extra(entries[0].id, continuation.branch)]));
  await assert.rejects(save(), /duplicate ID/);
  getEntries.mock.mockImplementation(() => {
    throw new Error("Manager entries unavailable");
  });
  await writeFile(path, bytes);
  assert.deepEqual(await save(), continuation);
  assert.equal(getEntries.mock.callCount(), 3);
  getEntries.mock.restore();
  const edited = Buffer.from(bytes);
  const offset = edited.indexOf('"type":"message"');
  assert(offset > 0);
  edited.write('"type":"unknown"', offset);
  await writeFile(path, edited);
  await assert.rejects(save(), /Unknown entry/);
  const next = Buffer.concat([bytes, extra("new", entries[0].id)]);
  await writeFile(path, next);
  const saved = await save();
  assert.deepEqual(await materializeConversation(saved.artifact, artifacts), next);

  // A publisher can return a different, correctly hashed manifest. This
  // one keeps the entire verified prefix and changes only the last parent.
  const other = await storeConversation(
    Buffer.concat([bytes, extra("new", "unavailable")]),
    { kind: "pi", session: continuation.id },
    artifacts,
  );
  const swapped: ArtifactPort = {
    read: artifacts.read,
    async put(input) {
      return parseConversationManifest(input) ? other : artifacts.put(input);
    },
  };
  const wrong = await checkpointConversation(manager, worker.id, swapped);
  assert.deepEqual(wrong.artifact, other);
  await assert.rejects(
    openConversation({ ...launch, continuation: wrong, artifacts: swapped }),
    /broken session branch/,
  );
  assert.equal(
    (await openConversation({ ...launch, continuation: saved })).getLeafId(),
    saved.branch,
  );
});

test("chunk publication isolates the input and the bytes of later batches", async () => {
  const files = artifactPort();
  const source = Buffer.from(
    '{"type":"session","id":"test"}\n' + ('"' + "x".repeat(270_000) + '"\n').repeat(10),
  );
  const expected = Buffer.from(source);
  const stored = storeConversation(
    source,
    { kind: "pi", session: "test" },
    {
      read: files.read,
      async put(input) {
        await setImmediate();
        const ref = await files.put(input);
        // Changing a buffer after storing it must not affect another chunk.
        if (input.byteLength > 256 * 1024) new Uint8Array(input.buffer).fill(0);
        return ref;
      },
    },
  );
  source.fill(0);
  assert.deepEqual(await materializeConversation(await stored, files), expected);
});

test("chunk publication stays bounded and drains in-flight writes before reporting failure", async () => {
  const artifacts = artifactPort();
  const metadata = { kind: "pi" as const, session: "session" };
  const input = Buffer.from(
    [
      JSON.stringify({ type: "session", id: "session" }),
      ...Array.from({ length: 1300 }, (_, i) => String(i)),
    ].join("\n") + "\n",
  );
  for (const fail of [true, false]) {
    let writing = 0;
    let peak = 0;
    let chunks = 0;
    let manifests = 0;
    const saved = storeConversation(input, metadata, {
      ...artifacts,
      async put(bytes) {
        if (isConversationManifest(Buffer.from(bytes))) {
          assert.equal(writing, 0);
          manifests++;
          return artifacts.put(bytes);
        }
        const index = chunks++;
        peak = Math.max(peak, ++writing);
        try {
          if (index % 2 === 0) await setImmediate();
          if (fail && index < 2) throw new Error("Failed chunk " + index);
          return await artifacts.put(bytes);
        } finally {
          writing--;
        }
      },
    });
    if (fail) {
      await assert.rejects(saved, /Failed chunk 0/);
      assert.equal(manifests, 0);
      assert.equal(chunks, 8);
    } else {
      assert.deepEqual(await materializeConversation(await saved, artifacts), input);
      assert.equal(manifests, 1);
      assert.equal(chunks, 11);
    }
    assert(peak > 1 && peak <= 8);
    assert.equal(writing, 0);
  }
});

test("verified pages only decode selected records and recheck every overlapping file", async (t) => {
  const artifacts = artifactPort();
  const metadata = { kind: "pi" as const, session: "verified" };
  const header = { type: "session", id: metadata.session };
  const rows = Array.from({ length: 512 }, (_, i) => ({
    type: "message",
    id: "m" + i,
    parentId: i ? "m" + (i - 1) : null,
    data: [{ text: "🌲", index: i }],
  }));
  const input = Buffer.from(
    [header, ...rows].map((entry) => JSON.stringify(entry) + "\n").join(""),
  );
  const artifact = await storeConversation(input, metadata, artifacts);
  const manifest = parseConversationManifest(await artifacts.read(artifact));
  assert(manifest);
  let reads = 0;
  let changed = "";
  const reader = {
    async read(ref: { digest: string; size: number }) {
      reads++;
      if (ref.digest === changed) return Buffer.alloc(ref.size);
      return artifacts.read(ref);
    },
  };
  await verifyConversation(manifest, reader);
  reads = 0;
  const parse = t.mock.method(JSON, "parse");
  const page = await readConversationPage(manifest, reader, 126, 4);
  assert.deepEqual(page, rows.slice(126, 130));
  assert.equal(reads, 2);
  assert.equal(parse.mock.callCount(), 4);
  parse.mock.restore();
  const row = page[0];
  assert(row && typeof row === "object" && !Array.isArray(row));
  row.data = [];
  assert.deepEqual(await readConversationPage(manifest, reader, 126, 4), rows.slice(126, 130));
  for (const chunk of manifest.chunks.slice(0, 2)) {
    changed = chunk.artifact.digest;
    await assert.rejects(readConversationPage(manifest, reader, 126, 4), /content changed/);
  }
  changed = "";
  await assert.rejects(
    readConversationPage(
      { ...manifest, metadata: { ...metadata, session: "other" } },
      reader,
      0,
      1,
    ),
    /identity changed/,
  );
  const altered = structuredClone(manifest);
  altered.chunks[0].entries--;
  await assert.rejects(readConversationPage(altered, reader, 0, 1), /count changed/);
});

test("verified chunks recheck identity, counts and links across reordered or damaged files", async () => {
  const artifacts = artifactPort();
  const metadata = { kind: "pi" as const, session: "verified" };
  const header = JSON.stringify({ type: "session", id: metadata.session });
  const rows = Array.from({ length: 1024 }, (_, i) =>
    JSON.stringify({ type: "message", id: "m" + i, parentId: i ? "m" + (i - 1) : null }),
  );
  async function store(lines: string[]) {
    const bytes = Buffer.from([header, ...lines].join("\n") + "\n");
    const ref = await storeConversation(bytes, metadata, artifacts);
    const manifest = parseConversationManifest(await artifacts.read(ref));
    assert(manifest);
    return manifest;
  }
  const manifest = await store(rows);
  let damaged = "";
  let active = 0;
  let peak = 0;
  let reads = 0;
  const reader = {
    async read(ref: { digest: string; size: number }) {
      reads++;
      peak = Math.max(peak, ++active);
      try {
        if (ref.digest === damaged) return Buffer.alloc(ref.size);
        await setImmediate();
        return await artifacts.read(ref);
      } finally {
        active--;
      }
    },
  };
  await verifyConversation(manifest, reader);
  assert(peak > 1 && peak <= 4);
  await verifyConversation(manifest, reader);
  assert.equal(reads, manifest.chunks.length * 2);
  damaged = manifest.chunks[1].artifact.digest;
  await assert.rejects(verifyConversation(manifest, reader), /content changed/);
  assert.equal(active, 0);
  damaged = "";
  await assert.rejects(
    verifyConversation({ ...manifest, metadata: { ...metadata, session: "other" } }, reader),
    /identity changed/,
  );
  const altered = structuredClone(manifest);
  altered.chunks[2].entries--;
  await assert.rejects(verifyConversation(altered, reader), /count changed/);
  const swapped = await store([
    ...rows.slice(0, 128),
    ...rows.slice(256, 384),
    ...rows.slice(128, 256),
    ...rows.slice(384),
  ]);
  await assert.rejects(verifyConversation(swapped, reader), /broken entry chain/);
  const changed = [...rows];
  changed[127] = changed[127].replace("m127", "x127");
  await assert.rejects(verifyConversation(await store(changed), reader), /broken entry chain/);
  await verifyConversation(manifest, reader);
});

test("conversation reads trust only private bytes for the requested file and reference", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-conversation-reader-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = processArtifacts(directory);
  const original = Buffer.from('{"type":"session","id":"one"}\n');
  const other = Buffer.from('{"type":"session","id":"two"}\n');
  const first = await files.put(original);
  const second = await files.put(other);

  const target = { ...first };
  const pending = materializeConversation(target, files);
  target.digest = second.digest;
  await assert.rejects(pending, /content changed/);
  const result = await materializeConversation(first, files);
  result.fill(0);
  assert.deepEqual(await materializeConversation(first, files), original);

  const shared = await files.read(first);
  const reader = {
    shared,
    async read(ref: typeof first) {
      assert.deepEqual(ref, first);
      return this.shared;
    },
  };
  const copy = await materializeConversation(first, reader);
  shared.set(other);
  assert.deepEqual(copy, original);
  await assert.rejects(materializeConversation(first, reader), /content changed/);

  const view = new Uint8Array(original);
  Object.defineProperty(view, "valueOf", { value: () => view.buffer });
  const restored = await materializeConversation(first, {
    async read() {
      return view;
    },
  });
  view.fill(0);
  assert.deepEqual(restored, original);

  const port = { ...files };
  port.read = async (ref) => {
    port.read = files.read;
    ref.digest = second.digest;
    return files.read(ref);
  };
  await assert.rejects(materializeConversation(first, port), /content changed/);
  assert.deepEqual(await materializeConversation(first, port), original);
  await writeFile(join(directory, "artifacts", first.digest), other);
  await assert.rejects(materializeConversation(first, port), /corrupt/);
});

test("a short borrowed Pi chunk cannot use the zero-filled end of the restore buffer", async () => {
  const artifacts = artifactPort();
  const content = Buffer.from('{"type":"session","id":"one"}\n\0');
  const chunk = await artifacts.put(content);
  const manifest: ConversationManifest = {
    schemaVersion: 1,
    metadata: { kind: "pi", session: "one" },
    content: chunk,
    entries: 0,
    chunks: [{ artifact: chunk, offset: 0, firstEntry: 0, entries: 0 }],
  };
  const artifact = await artifacts.put(
    Buffer.from("pinata.conversation.chunks.v1\n" + JSON.stringify(manifest)),
  );
  const short = new Uint8Array(content.subarray(0, -1));
  Object.defineProperties(short, {
    length: { value: content.length },
    byteLength: { value: content.length },
  });
  await assert.rejects(
    readPiSession(artifact, {
      async read(ref) {
        if (ref.digest === chunk.digest) return short;
        return artifacts.read(ref);
      },
    }),
    /content changed/,
  );
});

test("large conversation pages reuse checked IDs but recheck every file and external parent", async (t) => {
  const artifacts = artifactPort();
  const metadata = { kind: "pi" as const, session: "large" };
  const header = { type: "session", id: metadata.session };
  const special = ["__proto__", "\0", "\ud800", "🍬"];
  const id = (i: number) => special[i] ?? "m" + i;
  const rows = Array.from({ length: 385 }, (_, i) => ({
    type: "message",
    id: id(i),
    parentId: i === 0 ? null : id(i - 1),
  }));
  rows[128].parentId = id(2);
  rows[129].parentId = id(127);
  const lines = (records: object[]) =>
    Buffer.from(records.map((record) => JSON.stringify(record) + "\n").join(""));
  const input = Buffer.concat([
    lines([header, ...rows.slice(0, 384)]),
    Buffer.alloc(16 * 1024 * 1024, 32),
    lines(rows.slice(384)),
  ]);
  const artifact = await storeConversation(input, metadata, artifacts);
  const manifest = parseConversationManifest(await artifacts.read(artifact));
  assert(manifest && manifest.content.size > 16 * 1024 * 1024);
  let reads = 0;
  let damaged = "";
  const reader = {
    async read(ref: { digest: string; size: number }) {
      reads++;
      return ref.digest === damaged ? Buffer.alloc(ref.size) : artifacts.read(ref);
    },
  };
  await verifyConversation(manifest, reader);
  await verifyConversation(manifest, reader);
  assert.equal(reads, 2 * manifest.chunks.length);
  const parse = t.mock.method(JSON, "parse");
  const page = await readConversationPage(manifest, reader, 126, 5);
  assert.equal(parse.mock.callCount(), 5);
  parse.mock.restore();
  assert.deepEqual(page, rows.slice(126, 131));

  for (const duplicate of [false, true]) {
    const prefix = structuredClone(rows.slice(0, 128));
    if (duplicate) {
      prefix[126].id = id(130);
      prefix[127].parentId = id(130);
    } else prefix[127].id = "x127";
    const changed: ConversationManifest = structuredClone(manifest);
    changed.chunks[0].artifact = await artifacts.put(lines([header, ...prefix]));
    assert.equal(changed.chunks[0].artifact.size, manifest.chunks[0].artifact.size);
    await assert.rejects(verifyConversation(changed, reader), /broken entry chain/);
  }
  damaged = manifest.chunks[2].artifact.digest;
  await assert.rejects(verifyConversation(manifest, reader), /content changed/);
  damaged = "";
  await verifyConversation(manifest, reader);
});

test("a changed Pi chain checks repeated names, missing parents and new branches", async () => {
  const artifacts = artifactPort();
  const message = (id: string, parentId: string | null) => ({ type: "message", id, parentId });
  const header = Buffer.concat([
    Buffer.alloc(16 * 1024 * 1024, 32),
    Buffer.from('{"type":"session","id":"large"}\n'),
  ]);
  const start = { artifact: await artifacts.put(header), offset: 0, firstEntry: 0, entries: 0 };
  const hash = createHash("sha256").update(header);
  const first = [message("root", null), message("named", "root"), message("leaf", "named")];
  async function save(tail: typeof first): Promise<ConversationManifest> {
    const chunks = [start];
    let entries = 0;
    let offset = header.byteLength;
    const digest = hash.copy();
    for (const group of [first, tail]) {
      const bytes = Buffer.from(group.map((entry) => JSON.stringify(entry) + "\n").join(""));
      chunks.push({
        artifact: await artifacts.put(bytes),
        offset,
        firstEntry: entries,
        entries: group.length,
      });
      digest.update(bytes);
      offset += bytes.length;
      entries += group.length;
    }
    return {
      schemaVersion: 1,
      metadata: { kind: "pi", session: "large" },
      content: { size: offset, digest: digest.digest("hex") },
      chunks,
      entries,
    };
  }
  const last = [message("a", "root"), message("b", "a")];
  const original = await save(last);
  await verifyConversation(original, artifacts);
  // A comma occurs between adjacent quoted names, but is not itself an ID.
  await assert.rejects(
    verifyConversation(await save([...last, message("c", ",")]), artifacts),
    /broken entry chain/,
  );

  first[2].parentId = "root";
  const next = [...last, message(",", "named")];
  const branch = await save(next);
  await verifyConversation(branch, artifacts);
  assert.deepEqual(await readConversationPage(branch, artifacts, 3, 3), next);
  for (const tail of [
    [...next, message(",", "b")],
    [...last, message("leaf", "b")],
    [...last, message("c", ",")],
    [message("a", "b"), message("b", "root")],
    [
      message("a", "root"),
      ...Array.from({ length: 8 }, (_, i) => message("m" + i, "a")),
      message("leaf", "a"),
    ],
  ]) {
    await assert.rejects(verifyConversation(await save(tail), artifacts), /broken entry chain/);
  }
  // A reader growing the manifest after the last lookup was planned
  // must not make a sparse set look like the entire prefix.
  const growing = await save([...next, message("added", "a")]);
  const extra = Buffer.from(JSON.stringify(message("leaf", "added")) + "\n");
  const artifact = await artifacts.put(extra);
  const changing = {
    async read(ref: typeof artifact) {
      if (ref.digest === start.artifact.digest)
        growing.chunks.push({
          artifact,
          offset: growing.content.size,
          firstEntry: growing.entries,
          entries: 1,
        });
      return artifacts.read(ref);
    },
  };
  await assert.rejects(
    verifyConversation(growing, changing, artifacts),
    /changed during verification|broken entry chain/,
  );
  first[1].id = "renamed";
  await assert.rejects(verifyConversation(await save(next), artifacts), /broken entry chain/);
  await verifyConversation(original, artifacts);
});

test("a bounded link index never treats an omitted chunk as a complete chain", async () => {
  const artifacts = artifactPort();
  const metadata = { kind: "pi" as const, session: "bounded" };
  const line = (id: string, parentId: string | null) =>
    JSON.stringify({ type: "message", id, parentId }) + "\n";
  const first = Buffer.from(
    '{"type":"session","id":"bounded"}\n' +
      Array.from({ length: 128 }, (_, i) => line("m" + i, null)).join(""),
  );
  const middle = Buffer.concat([
    Buffer.from(line("needed", "m127")),
    Buffer.alloc(15 * 1024 * 1024, 32),
    Buffer.from(line("x".repeat(2 * 1024 * 1024 + 1), "needed")),
  ]);
  const last = Buffer.from(line("last", "needed"));
  const save = async (chunks: Buffer[]) => {
    const ref = await storeConversation(Buffer.concat(chunks), metadata, artifacts);
    const manifest = parseConversationManifest(await artifacts.read(ref));
    assert(manifest);
    return manifest;
  };
  const valid = await save([first, middle, last]);
  const missing = await save([first, last]);
  assert.equal(valid.chunks.length, 3);
  assert.deepEqual(
    missing.chunks.map((c) => c.artifact),
    [valid.chunks[0].artifact, valid.chunks[2].artifact],
  );
  await verifyConversation(valid, artifacts);
  await assert.rejects(verifyConversation(missing, artifacts), /broken entry chain/);
  await assert.rejects(
    verifyConversation({ ...missing, content: valid.content }, artifacts),
    /broken entry chain/,
  );
  await verifyConversation(valid, artifacts);
});

test("an unchanged order must match the files actually read by each batch", async () => {
  const artifacts = artifactPort();
  const save = async (lastParent: string) => {
    const entries = Array.from({ length: 513 }, (_, i) =>
      JSON.stringify({ type: "message", id: "m" + i, parentId: i === 512 ? lastParent : null }),
    );
    const ref = await storeConversation(
      Buffer.from(['{"type":"session","id":"a"}', ...entries].join("\n") + "\n"),
      { kind: "pi", session: "a" },
      artifacts,
    );
    const manifest = parseConversationManifest(await artifacts.read(ref));
    assert(manifest);
    assert.equal(manifest.chunks.length, 5);
    return manifest;
  };
  const valid = await save("m123");
  const broken = await save("m999");
  const owner = {};
  await verifyConversation(valid, artifacts, owner);
  const changed = structuredClone(valid);
  const swapping = {
    async read(ref: typeof valid.content) {
      changed.chunks[4] = broken.chunks[4];
      changed.content = broken.content;
      return artifacts.read(ref);
    },
  };
  await assert.rejects(verifyConversation(changed, swapping, owner), /changed during verification/);
  await assert.rejects(verifyConversation(broken, artifacts, owner), /broken entry chain/);
  await verifyConversation(valid, artifacts, owner);
});

test("session assembly preserves byte order, split records and serial custom reads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-session-assembly-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = processArtifacts(directory);
  const header = '{"type":"session","id":"test"}\n';
  const rows = Array.from({ length: 640 }, (_, index) => JSON.stringify({ index }) + "\n");
  const last = JSON.stringify({ text: "final 🍬 entry" }) + "\n";
  const source = Buffer.from(header + rows.join("") + last);
  const ref = await storeConversation(source, { kind: "pi", session: "test" }, files);
  const manifest = parseConversationManifest(await files.read(ref));
  assert(manifest && manifest.chunks.length > 4);
  const prefix = source.subarray(0, source.length - Buffer.byteLength(last));
  const expected = {
    bytes: source,
    prefix: { size: prefix.length, digest: digestBytes(prefix) },
    content: { size: source.length, digest: digestBytes(source) },
  };
  assert.deepEqual(await readPiSession(ref, files), expected);
  let active = 0;
  let accesses = 0;
  const calls: string[] = [];
  const reader = {
    get read() {
      accesses++;
      return async function (this: object, artifact: typeof ref) {
        assert.equal(this, reader);
        calls.push(artifact.digest);
        assert.equal(++active, 1);
        await setImmediate();
        const bytes = await files.read(artifact);
        active--;
        return bytes;
      };
    },
  };
  assert.deepEqual(await readPiSession(ref, reader), expected);
  assert.deepEqual(calls, [ref.digest, ...manifest.chunks.map(({ artifact }) => artifact.digest)]);
  assert.equal(accesses, calls.length);

  const scratch = new Uint8Array(source.length);
  const restored = await readPiSession(ref, {
    async read(artifact) {
      scratch.fill(0);
      scratch.set(await files.read(artifact));
      return scratch.subarray(0, artifact.size);
    },
  });
  scratch.fill(0);
  assert.deepEqual(restored, expected);

  // Older manifests can cut the last record before the final chunk.
  const split = prefix.length + 6;
  const chunks = [
    {
      offset: 0,
      firstEntry: 0,
      entries: rows.length,
      artifact: await files.put(source.subarray(0, split)),
    },
    {
      offset: split,
      firstEntry: rows.length,
      entries: 1,
      artifact: await files.put(source.subarray(split)),
    },
  ];
  const unusual = await files.put(
    Buffer.from("pinata.conversation.chunks.v1\n" + JSON.stringify({ ...manifest, chunks })),
  );
  assert.deepEqual(await readPiSession(unusual, files), expected);
  const [first, second] = manifest.chunks.map(({ artifact }) => artifact);
  const path = (digest: string) => join(directory, "artifacts", digest);
  const original = await readFile(path(first.digest));
  await writeFile(path(first.digest), Buffer.alloc(original.length));
  await rm(path(second.digest));
  await assert.rejects(readPiSession(ref, files), new RegExp(first.digest));
  await writeFile(path(first.digest), original);
  await assert.rejects(readPiSession(ref, files), new RegExp(second.digest));
});

test("chunked Pi checkpoints share immutable prefixes and restore exact bytes through branching and compaction", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-chunked-session-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = artifactPort();
  const manager = SessionManager.create(directory, join(directory, "source"));
  for (let index = 0; index < 300; index++)
    manager.appendMessage({ role: "user", content: `Message ${index} 🌲`, timestamp: index });
  manager.appendMessage(fauxAssistantMessage("Retained answer"));
  const first = await checkpointConversation(manager, worker.id, artifacts);
  const firstManifest = parseConversationManifest(await artifacts.read(first.artifact));
  assert(firstManifest && firstManifest.chunks.length >= 3);
  const firstBytes = await materializeConversation(first.artifact, artifacts);
  const beforeLast = firstBytes.subarray(0, firstBytes.lastIndexOf(10, firstBytes.length - 2) + 1);
  const restoredPrefix = await readPiSession(first.artifact, artifacts);
  assert.deepEqual(restoredPrefix.prefix, {
    size: beforeLast.length,
    digest: digestBytes(beforeLast),
  });
  const entry = manager.getEntries()[100];
  manager.branch(entry.id);
  manager.appendMessage({ role: "user", content: "Branched question", timestamp: 500 });
  manager.appendMessage(fauxAssistantMessage("Branched answer"));
  manager.appendCompaction("Retained branch summary", entry.id, 1000);
  const second = await checkpointConversation(manager, worker.id, artifacts);
  const secondManifest = parseConversationManifest(await artifacts.read(second.artifact));
  assert(secondManifest);
  assert.deepEqual(secondManifest.chunks.slice(0, -1), firstManifest.chunks.slice(0, -1));
  assert.deepEqual(await materializeConversation(first.artifact, artifacts), firstBytes);
  const original = await readFile(manager.getSessionFile()!);
  const launch: BackendLaunch = {
    ref: { run: "run", worker: worker.id, assignment: 2 },
    attemptId: "next",
    worker,
    cwd: directory,
    initialMessages: [],
    brief: { task: "Continue", context: [], dependencies: [] },
    continuation: second,
    storeDirectory: directory,
    artifacts,
    ownerEpoch: "epoch",
  };
  const restored = await openConversation(launch);
  assert.deepEqual(await readFile(restored.getSessionFile()!), original);
  assert.equal(restored.getLeafId(), second.branch);
  assert.deepEqual(restored.getEntries(), JSON.parse(JSON.stringify(manager.getEntries())));
  const legacy = await artifacts.put(original);
  assert.deepEqual(await readPiSession(legacy, artifacts), { bytes: original });
  const oldFormat = await openConversation({
    ...launch,
    continuation: { ...second, artifact: legacy },
  });
  assert.deepEqual(oldFormat.getEntries(), restored.getEntries());
  // All chunk hashes remain valid. A matching prefix cannot vouch for the
  // complete content named by the manifest.
  const manifest = Buffer.from(await artifacts.read(second.artifact)).toString("utf8");
  const changed = await artifacts.put(
    Buffer.from(manifest.replace(secondManifest.content.digest, "0".repeat(64))),
  );
  await assert.rejects(
    openConversation({ ...launch, continuation: { ...second, artifact: changed } }),
    /content digest/,
  );
  const broken = secondManifest.chunks[1].artifact;
  for (const missing of [false, true]) {
    const damaged: ArtifactPort = {
      ...artifacts,
      async read(reference) {
        if (reference.digest !== broken.digest) return artifacts.read(reference);
        if (missing) throw new Error("Missing retained chunk");
        return Buffer.alloc(reference.size);
      },
    };
    await assert.rejects(
      openConversation({ ...launch, artifacts: damaged }),
      /Missing retained chunk|content changed/,
    );
  }
  let publications = 0;
  await assert.rejects(
    storeConversation(
      original,
      { kind: "pi", session: second.id },
      {
        ...artifacts,
        async put(bytes) {
          if (++publications === 2) throw new Error("Interrupted publication");
          return artifacts.put(bytes);
        },
      },
    ),
    /Interrupted/,
  );
  assert.deepEqual(await materializeConversation(first.artifact, artifacts), firstBytes);
});
