import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { freezeInstructions } from "../../engine/context/instructions.ts";
import {
  childContextForCommand,
  freezeConversationSeed,
  importConversationSeed,
  initializeConversationSeed,
  readConversationSeed,
} from "../../engine/context/conversation.ts";
import {
  canonicalJson,
  type ArtifactPort,
  type CallerAuthority,
  type SessionCheckpoint,
} from "../../engine/contracts/index.ts";
import { captureSession } from "../../engine/pi/session-capture.ts";
import { parentBranchArtifact, coordinatorSeeds } from "../../engine/pi/parent.ts";
import { processArtifacts } from "../../engine/backends/process-transport.ts";
import { materializeConversation } from "../../engine/storage/conversation.ts";
import { digestBytes } from "../../engine/storage/io.ts";

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-context-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const agentDir = join(directory, "agent");
  await Promise.all([mkdir(workspace), mkdir(agentDir)]);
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
      if (!bytes) throw new Error("Missing fixture artifact");
      return Buffer.from(bytes);
    },
  };
  const snapshot = () => freezeInstructions({ cwd: workspace, agentDir, artifacts });
  const checkpoint = async (
    manager: SessionManager,
    branch = manager.getLeafId(),
  ): Promise<SessionCheckpoint> => {
    assert(branch);
    const bytes = Buffer.from(
      [manager.getHeader(), ...manager.getEntries()]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    return {
      id: manager.getSessionId(),
      worker: "parent",
      branch,
      format: "pi",
      producerVersion: "fixture",
      artifact: await artifacts.put(bytes),
    };
  };
  return { directory, workspace, agentDir, artifacts, snapshot, checkpoint };
}

test("assignment instructions rediscover absent, new, renamed and deleted non-Git candidates", async (t) => {
  const f = await fixture(t);
  const absent = await f.snapshot();
  assert.equal(absent.files.length, 0);
  const path = join(f.workspace, "AGENTS.md");
  assert.equal(
    absent.snapshot.candidates.find((candidate) => candidate.path === path)?.state,
    "missing",
  );
  await writeFile(join(f.directory, "AGENTS.md"), "ancestor guidance");
  await writeFile(join(f.agentDir, "AGENTS.md"), "global guidance");
  await writeFile(path, "first guidance");
  const first = await f.snapshot();
  assert.deepEqual(
    first.files.map((file) => file.content),
    ["global guidance", "ancestor guidance", "first guidance"],
  );
  const frozen = first.snapshot.files.find((file) => file.path === path);
  assert(frozen);
  await writeFile(path, "next assignment guidance");
  const changed = await f.snapshot();
  assert.notEqual(changed.artifact.digest, first.artifact.digest);
  assert.equal(Buffer.from(await f.artifacts.read(frozen.artifact)).toString(), "first guidance");
  await rename(path, join(f.workspace, "AGENTS.override.md"));
  assert.equal((await f.snapshot()).files.at(-1)?.path, join(f.workspace, "AGENTS.override.md"));
  await rm(join(f.workspace, "AGENTS.override.md"));
  assert.deepEqual(
    (await f.snapshot()).files.map((file) => file.content),
    ["global guidance", "ancestor guidance"],
  );
});

test("assignment instructions retain Pi nested-worktree shadowing and fresh worktree content", async (t) => {
  const f = await fixture(t);
  const git = async (...args: string[]) => promisify(execFile)("git", ["-C", f.workspace, ...args]);
  await git("init", "-q");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(f.workspace, "AGENTS.md"), "main checkout guidance");
  await git("add", "AGENTS.md");
  await git("commit", "-qm", "fixture");
  const nested = join(f.workspace, "nested");
  await git("worktree", "add", "--detach", nested, "HEAD");
  await writeFile(join(nested, "AGENTS.md"), "isolated checkout guidance");
  const captured = await freezeInstructions({
    cwd: nested,
    agentDir: f.agentDir,
    artifacts: f.artifacts,
  });
  assert.deepEqual(
    captured.files.map((file) => file.content),
    ["isolated checkout guidance"],
  );
  assert(
    captured.snapshot.candidates.some(
      (candidate) => candidate.path === join(f.workspace, "AGENTS.md"),
    ),
  );
});

test("instruction discovery distinguishes a missing candidate from an invalid parent", async (t) => {
  const f = await fixture(t);
  const file = join(f.agentDir, "file");
  await writeFile(file, "not a directory");
  const capture = () =>
    freezeInstructions({ cwd: f.workspace, agentDir: file, artifacts: f.artifacts });
  // Some filesystems report ENOENT when a parent is a regular file.
  const path = join(file, "AGENTS.md");
  const error: unknown = await stat(path).catch((cause: unknown) => cause);
  assert(error instanceof Error && "code" in error);
  if (error.code === "ENOENT") {
    const { snapshot } = await capture();
    assert.equal(
      snapshot.candidates.find((candidate) => candidate.path === path)?.state,
      "missing",
    );
  } else await assert.rejects(capture(), { code: error.code });
});

test("instruction discovery checks edits during publication and retries with fresh bytes", async (t) => {
  const f = await fixture(t);
  const file = join(f.workspace, "AGENTS.md");
  await writeFile(file, "before");
  let changed = false;
  await assert.rejects(
    freezeInstructions({
      cwd: f.workspace,
      agentDir: f.agentDir,
      artifacts: {
        async put(bytes) {
          const ref = await f.artifacts.put(bytes);
          if (!changed) {
            changed = true;
            await writeFile(file, "edited");
          }
          return ref;
        },
      },
    }),
    { code: "conflict" },
  );
  assert(changed);
  assert.equal((await f.snapshot()).files.at(-1)?.content, "edited");
});

test("a parent seed reader receives a private copy of the requested reference", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.inMemory(f.workspace);
  manager.appendMessage({ role: "user", content: "First", timestamp: 1 });
  const first = await freezeConversationSeed({
    checkpoint: await f.checkpoint(manager),
    artifacts: f.artifacts,
  });
  manager.appendMessage({ role: "user", content: "Next", timestamp: 2 });
  const second = await freezeConversationSeed({
    checkpoint: await f.checkpoint(manager),
    artifacts: f.artifacts,
  });
  const requested = { ...first.artifact };
  await assert.rejects(
    readConversationSeed(requested, {
      put: (bytes) => f.artifacts.put(bytes),
      async read(ref) {
        Object.assign(ref, second.artifact);
        return f.artifacts.read(ref);
      },
    }),
    { code: "context_unavailable" },
  );
  assert.deepEqual(requested, first.artifact);
});

test("parent projection snapshots redactions, branch and publisher before the first read", async (t) => {
  const f = await fixture(t);
  const source = SessionManager.inMemory(f.workspace);
  const first = source.appendMessage({ role: "user", content: "secret", timestamp: 1 });
  source.appendMessage({ role: "user", content: "second", timestamp: 2 });
  const checkpoint = await f.checkpoint(source);
  const original = structuredClone(checkpoint);
  const options = { checkpoint, artifacts: f.artifacts, redactValues: ["secret"] };
  const pending = freezeConversationSeed(options);
  checkpoint.branch = first;
  checkpoint.artifact.size++;
  options.redactValues.length = 0;
  options.artifacts = {
    ...f.artifacts,
    async put() {
      throw new Error("replaced");
    },
  };
  const { artifact, seed } = await pending;
  assert.deepEqual(seed.source, original);
  assert.equal(seed.messages.length, 2);
  assert.deepEqual(seed.messages[0].content, [{ type: "text", text: "[redacted]" }]);
  assert.equal(Buffer.from(await f.artifacts.read(artifact)).toString(), canonicalJson(seed));
});

test("large parent imports stop before another append after cancellation or a file edit", async (t) => {
  const f = await fixture(t);
  const parent = SessionManager.inMemory(f.workspace);
  parent.appendMessage({ role: "user", content: "large", timestamp: 1 });
  const source = await f.checkpoint(parent);
  const part = { type: "text", text: "x".repeat(24 * 1024) };
  const messages = Array.from({ length: 384 }, (_, i) => ({
    role: "user",
    source: "item-" + i,
    content: [part],
  }));
  const ref = await f.artifacts.put(
    Buffer.from(
      canonicalJson({ schemaVersion: 1, source, messages, summaries: [], omissions: [] }),
    ),
  );
  assert(ref.size > 8 * 1024 * 1024);
  let clock = performance.now();
  t.mock.method(performance, "now", () => (clock += 10));
  for (const action of ["edit", "cancel"]) {
    const manager = SessionManager.create(f.workspace, join(f.directory, "sessions"));
    const path = manager.getSessionFile();
    assert(path);
    const controller = new AbortController();
    let interruptedAt = 0;
    const append = manager.appendMessage.bind(manager);
    t.mock.method(manager, "appendMessage", (message: Parameters<typeof append>[0]) => {
      const id = append(message);
      if (manager.getEntryCount() === 1)
        setImmediate(() => {
          interruptedAt = manager.getEntryCount();
          if (action === "cancel") controller.abort();
          else writeFileSync(path, "keep my edit");
        });
      return id;
    });
    await assert.rejects(
      initializeConversationSeed(manager, {
        ref,
        artifacts: f.artifacts,
        model: { api: "openai-responses", provider: "local", id: "child" },
        signal: controller.signal,
      }),
      action === "cancel" ? { name: "AbortError" } : { code: "context_unavailable" },
    );
    assert(interruptedAt > 0 && interruptedAt < messages.length);
    assert.equal(manager.getEntryCount(), interruptedAt);
    if (action === "edit") assert.equal(await readFile(path, "utf8"), "keep my edit");
  }
});

test("siblings project one parent checkpoint per command and verify the seed on every import", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.inMemory(f.workspace);
  manager.appendMessage({ role: "user", content: "First inspection", timestamp: 1 });
  const parent = await f.checkpoint(manager);
  let puts = 0;
  let reads = 0;
  let corrupt = false;
  const artifacts: ArtifactPort = {
    put(bytes) {
      puts++;
      return f.artifacts.put(bytes);
    },
    async read(ref) {
      reads++;
      if (corrupt) return Buffer.alloc(ref.size);
      return f.artifacts.read(ref);
    },
  };
  const capture = childContextForCommand(parent, artifacts);
  assert.equal(reads, 0);
  const [first, second] = await Promise.all([capture(), capture()]);
  assert.equal(reads, 1);
  assert.equal(puts, 1);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.deepEqual(await capture(), first);
  assert.equal(reads, 1);
  assert.equal((await readConversationSeed(first, artifacts)).messages.length, 1);
  corrupt = true;
  await assert.rejects(readConversationSeed(second, artifacts), { code: "context_unavailable" });
  await assert.rejects(childContextForCommand(parent, artifacts)(), {
    code: "context_unavailable",
  });
  await assert.rejects(childContextForCommand(undefined, artifacts)(), /no captured conversation/);
  assert.equal(puts, 1);
  corrupt = false;
  manager.appendMessage({ role: "user", content: "Follow-up", timestamp: 2 });
  const later = await childContextForCommand(await f.checkpoint(manager), artifacts)();
  assert.notEqual(later.digest, first.digest);
  assert.equal((await readConversationSeed(later, artifacts)).messages.length, 2);
  assert.equal(puts, 2);
});

test("parent context matches unique tool IDs and names within one contiguous result group", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.inMemory(f.workspace);
  const calls = (...ids: string[]) =>
    manager.appendMessage(
      fauxAssistantMessage(
        ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })),
        { stopReason: "toolUse" },
      ),
    );
  const result = (id: string, name = "read") =>
    manager.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text: id }],
      isError: false,
      details: {},
      timestamp: 1,
    });
  calls("a", "b", "b", "c", "d", "e", "late");
  result("e");
  result("a", "other");
  result("c");
  result("b");
  result("a");
  result("c");
  result("d", "wrong");
  manager.appendMessage({ role: "user", content: "New question", timestamp: 2 });
  result("late");
  calls("a", "d");
  result("a");
  result("d");
  const { seed } = await freezeConversationSeed({
    checkpoint: await f.checkpoint(manager),
    artifacts: f.artifacts,
  });
  const turns = seed.messages.map((message) => {
    if (message.role === "toolResult") return message.toolCallId;
    if (message.role === "user") return "user";
    return message.content.map((part) => (part.type === "toolCall" ? part.id : part.type));
  });
  assert.deepEqual(turns, [["a", "e"], "e", "a", "user", ["d"], "d"]);
  assert.equal(seed.omissions.length, 13);
  for (const malformed of [
    { ...seed, messages: seed.messages.slice(0, -1) },
    {
      ...seed,
      messages: [...seed.messages, { role: "assistant" as const, source: "empty", content: [] }],
    },
  ]) {
    const ref = await f.artifacts.put(Buffer.from(canonicalJson(malformed)));
    await assert.rejects(readConversationSeed(ref, f.artifacts), /incomplete tool pairs/);
    const target = SessionManager.inMemory(f.workspace);
    assert.throws(
      () =>
        importConversationSeed(target, malformed, {
          api: "openai-responses",
          provider: "local",
          id: "child",
        }),
      /incomplete tool pairs/,
    );
    assert.equal(target.getEntryCount(), 0);
  }
});

test("staged inheritance preserves the fresh Pi identity, every entry and the next parent link", async (t) => {
  const f = await fixture(t);
  const source = SessionManager.inMemory(f.workspace);
  for (let i = 0; i < 300; i++)
    source.appendMessage({ role: "user", content: "Review 🍬 " + i, timestamp: i + 1 });
  source.appendMessage(fauxAssistantMessage("Observed"));
  const { artifact: ref } = await freezeConversationSeed({
    checkpoint: await f.checkpoint(source),
    artifacts: f.artifacts,
  });
  const options = {
    ref,
    artifacts: f.artifacts,
    model: { api: "openai-responses", provider: "local", id: "child" } as const,
  };
  const create = () => SessionManager.create(f.workspace, join(f.directory, "sessions"));
  const fresh = create();
  const imported = await initializeConversationSeed(fresh, options);
  assert.notEqual(imported, fresh);
  assert.notEqual(imported.getSessionId(), source.getSessionId());
  assert.equal(imported.getSessionFile(), fresh.getSessionFile());
  assert.equal(imported.getSessionId(), fresh.getSessionId());
  assert.equal(imported.getEntryCount(), 301);
  const messages = imported.buildSessionProjection().messages;
  assert.equal(messages.length, 301);
  const last = messages.at(-1);
  assert(last?.role === "assistant");
  assert.equal(last.model, "child");
  assert.equal(last.usage.totalTokens, 0);
  const parentId = imported.getLeafId();
  const childId = imported.appendMessage({ role: "user", content: "Continue", timestamp: 302 });
  const path = imported.getSessionFile();
  assert(path);
  const reopened = SessionManager.open(path);
  assert.equal(reopened.getEntryCount(), 302);
  assert.equal(reopened.getEntry(childId)?.parentId, parentId);
  assert.deepEqual(reopened.getEntries(), imported.getEntries());

  const occupied = create();
  const occupiedPath = occupied.getSessionFile();
  assert(occupiedPath);
  await writeFile(occupiedPath, "keep me");
  await assert.rejects(initializeConversationSeed(occupied, options), { code: "EEXIST" });
  assert.equal(await readFile(occupiedPath, "utf8"), "keep me");

  const open = SessionManager.open.bind(SessionManager);
  t.mock.method(SessionManager, "open", (path: string, dir: string, cwd: string) => {
    writeFileSync(path, readFileSync(path, "utf8").replace("Review 🍬 27", "Edited 🍬 27"));
    return open(path, dir, cwd);
  });
  await assert.rejects(initializeConversationSeed(create(), options), /changed on disk/);
});

test("parent seeds keep selected completed pairs and omit control, credential and unfinished data", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.inMemory(f.workspace);
  manager.appendMessage({ role: "user", content: "Inspect SECRET_VALUE", timestamp: 1 });
  manager.appendMessage(
    fauxAssistantMessage(
      [
        {
          type: "thinking",
          thinking: "private internal thought",
          thinkingSignature: "private signature",
        },
        {
          type: "toolCall",
          id: "call-1",
          name: "read",
          arguments: { path: "README.md", credentials: { apiKey: "SECRET_VALUE" } },
          thoughtSignature: "private signature",
        },
      ],
      { stopReason: "toolUse" },
    ),
  );
  const branch = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text: "Saved contents" }],
    details: { delegationToken: "hidden-token" },
    isError: false,
    timestamp: 2,
  });
  manager.appendMessage(fauxAssistantMessage("Future branch answer"));
  const selected = await freezeConversationSeed({
    checkpoint: await f.checkpoint(manager, branch),
    artifacts: f.artifacts,
    redactValues: ["SECRET_VALUE"],
  });
  assert.equal(selected.seed.messages.length, 3);
  const selectedText = canonicalJson(selected.seed);
  for (const forbidden of [
    "SECRET_VALUE",
    "credentials",
    "apiKey",
    "private signature",
    "hidden-token",
    "Future branch answer",
    "private internal thought",
  ])
    assert(!selectedText.includes(forbidden), forbidden);
  assert(selectedText.includes("[redacted]"));
  manager.appendCustomEntry("host.control", { credential: "host-secret" });
  manager.appendCustomMessageEntry("pinata.host", "delegation capability", false, {
    token: "host-secret",
  });
  manager.appendMessage(
    fauxAssistantMessage(
      [{ type: "toolCall", id: "pending", name: "edit", arguments: { path: "do-not-run" } }],
      { stopReason: "toolUse" },
    ),
  );
  manager.appendMessage({ role: "user", content: "Move on", timestamp: 3 });
  manager.appendMessage(fauxAssistantMessage("Aborted response", { stopReason: "aborted" }));
  const seed = (
    await freezeConversationSeed({
      checkpoint: await f.checkpoint(manager),
      artifacts: f.artifacts,
      redactValues: ["SECRET_VALUE"],
    })
  ).seed;
  assert(seed.omissions.some((omission) => omission.reason.includes("unique result")));
  assert(seed.omissions.some((omission) => omission.reason.includes("Host entry")));
  assert(seed.omissions.some((omission) => omission.reason.includes("Incomplete assistant")));
  const json = canonicalJson(seed);
  assert(!json.includes("do-not-run"));
  assert(!json.includes("host-secret"));
  assert(!json.includes("Aborted response"));
  const imported = SessionManager.inMemory(f.workspace);
  importConversationSeed(imported, seed, {
    api: "openai-responses",
    provider: "child-provider",
    id: "child-model",
  });
  const history = imported.buildSessionProjection();
  assert.equal(history.messages.length, seed.messages.length);
  const assistant = history.messages.find((message) => message.role === "assistant");
  assert(assistant?.role === "assistant");
  assert.equal(assistant.provider, "child-provider");
  assert.equal(assistant.usage.totalTokens, 0);
  assert(imported.getEntries().every((entry) => entry.type === "message"));
  assert.deepEqual(await readConversationSeed(selected.artifact, f.artifacts), selected.seed);
});

test("parent compaction projection preserves summary provenance and fails missing or corrupt checkpoints", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.inMemory(f.workspace);
  manager.appendMessage({ role: "user", content: "Old request", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Old answer"));
  const kept = manager.appendMessage({ role: "user", content: "Recent request", timestamp: 2 });
  manager.appendMessage(fauxAssistantMessage("Recent answer"));
  const compaction = manager.appendCompaction("Summary of old work", kept, 500, {
    credentials: "private details",
  });
  const saved = await f.checkpoint(manager);
  const { seed } = await freezeConversationSeed({ checkpoint: saved, artifacts: f.artifacts });
  assert.deepEqual(seed.summaries, [{ source: compaction, kind: "compaction" }]);
  const text = canonicalJson(seed);
  assert(text.includes("Summary of old work"));
  assert(text.includes("Recent request"));
  assert(!text.includes("Old answer"));
  assert(!text.includes("private details"));
  await assert.rejects(
    freezeConversationSeed({ checkpoint: { ...saved, branch: "absent" }, artifacts: f.artifacts }),
    { code: "context_unavailable" },
  );
  await assert.rejects(
    freezeConversationSeed({
      checkpoint: { ...saved, artifact: { digest: "0".repeat(64), size: 0 } },
      artifacts: f.artifacts,
    }),
    { code: "context_unavailable" },
  );
  const corrupt = await f.artifacts.put(Buffer.from("broken\n"));
  await assert.rejects(
    freezeConversationSeed({ checkpoint: { ...saved, artifact: corrupt }, artifacts: f.artifacts }),
    { code: "context_unavailable" },
  );
});

test("coordinator inheritance verifies the live branch and republishes the exact seed", async (t) => {
  const { directory, workspace } = await fixture(t);
  const sessionManager = SessionManager.inMemory(workspace);
  const context = { sessionManager };
  const caller: CallerAuthority = {
    id: "test",
    kind: "coordinator",
    run: "test",
    grants: {
      access: "read",
      tools: ["read"],
      workspaces: ["shared"],
      inheritContext: true,
      memory: { scope: "none", access: "read" },
      delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
    },
  };
  const first = sessionManager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
  for (let i = 0; i < 256; i++) sessionManager.appendCustomEntry("history", i);
  const branch = sessionManager.appendMessage({ role: "user", content: "original", timestamp: 2 });
  const inherit = coordinatorSeeds();
  const reference = await inherit(context, caller, directory);
  const path = join(directory, "artifacts", reference.digest);
  const seed = await readConversationSeed(reference, processArtifacts(directory));
  assert.equal(seed.source.branch, branch);
  const parent = join(directory, "artifacts", seed.source.artifact.digest);
  const prior = await readFile(parent);
  const again = await inherit(context, caller, directory);
  assert.deepEqual(again, reference);
  again.digest = "0".repeat(64);
  await rm(path);
  await rm(parent);
  assert.deepEqual(await inherit(context, caller, directory), reference);
  assert.deepEqual(await readFile(parent), prior);
  assert.equal(digestBytes(await readFile(path)), reference.digest);
  const current = sessionManager.getEntries().at(-1);
  assert(current?.type === "message" && current.message.role === "user");
  current.message.content = "modified";
  const changed = await inherit(context, caller, directory);
  assert.notEqual(changed.digest, reference.digest);
  const updated = await readConversationSeed(changed, processArtifacts(directory));
  assert.equal(updated.source.branch, branch);
  assert.deepEqual(updated.messages.at(-1)?.content, [{ type: "text", text: "modified" }]);
  sessionManager.branch(first);
  const switched = await inherit(context, caller, directory);
  const selected = await readConversationSeed(switched, processArtifacts(directory));
  assert.equal(selected.source.branch, first);
  assert.equal(selected.messages.length, 1);
  const conflict = join(directory, "artifacts", switched.digest);
  const broken = Buffer.alloc(switched.size, 0);
  await writeFile(conflict, broken);
  await assert.rejects(inherit(context, caller, directory), { code: "context_unavailable" });
  assert.deepEqual(await readFile(conflict), broken);
});

test("parent capture preserves field order, array holes and line boundaries across blocks", async () => {
  const entries = Array.from({ length: 257 }, (_, n) => ({
    n,
    extra: n === 126 ? "x".repeat(134_000) : null,
    data: {
      nested: [{ b: "π", a: n / -2, unused: undefined }],
      primitive: [-0, NaN, Infinity, undefined] as unknown[],
    },
  }));
  await assert.rejects(captureSession(entries), /Value is not JSON data/);
  for (const row of entries) {
    const { primitive } = row.data;
    delete primitive[3];
    primitive[4] = row.n % 2 === 0 ? ["😀", "\ud800"] : [];
  }
  const expected = Buffer.from(entries.map(canonicalJson).join("\n") + "\n");
  const captured = captureSession(entries);
  for (const row of entries) {
    row.data.primitive[3] = "changed";
    row.data.nested[0].b = "changed";
  }
  assert.deepEqual(await captured, expected);
  const invalid = [...entries, { bad: BigInt(1) }];
  await assert.rejects(captureSession(invalid), TypeError);
});

test("parent capture keeps the exact live branch even if Pi edits it before publication", async (t) => {
  const { artifacts, workspace } = await fixture(t);
  const sessionManager = SessionManager.inMemory(workspace);
  const context = { sessionManager };
  await assert.rejects(parentBranchArtifact(context, artifacts), /no saved conversation/);
  for (let i = 0; i < 256; i++) sessionManager.appendCustomEntry("history", { index: i });
  let reads = 0;
  const data = {
    words: ["old", "🪅", "\ud800"],
    metadata: JSON.parse('{"2":"two","11":"eleven","__proto__":true}'),
    mapped: new Proxy([1, 2], {
      get(target, key, receiver) {
        if (key === "map") return (encode: (value: number) => string) => [encode(target[1]) + "0"];
        return Reflect.get(target, key, receiver);
      },
      getPrototypeOf() {
        throw new Error("canonical encoding doesn't inspect the prototype");
      },
    }),
    get z() {
      return ++reads;
    },
    get a() {
      return ++reads;
    },
    omitted: undefined,
  };
  const branch = sessionManager.appendCustomEntry("current", data);
  function expected() {
    reads = 0;
    const records = [sessionManager.getHeader(), ...sessionManager.getEntries()];
    const bytes = Buffer.from(records.map(canonicalJson).join("\n") + "\n");
    reads = 0;
    return bytes;
  }
  const original = expected();
  const pending = parentBranchArtifact(context, artifacts);
  data.words[0] = "edited";
  data.mapped[1] = 3;
  const next = sessionManager.appendCustomEntry("next", null);
  const captured = await pending;
  assert.equal(reads, 2);
  assert.equal(captured.branch, branch);
  assert.equal(captured.id, sessionManager.getSessionId());
  assert.deepEqual(await materializeConversation(captured.artifact, artifacts), original);
  const later = expected();
  const checkpoint = await parentBranchArtifact(context, artifacts);
  assert.equal(checkpoint.branch, next);
  assert.deepEqual(await materializeConversation(checkpoint.artifact, artifacts), later);
});

test("parent capture rejects malformed entries before publishing even the first chunk", async (t) => {
  const { artifacts, workspace } = await fixture(t);
  const sessionManager = SessionManager.inMemory(workspace);
  for (let i = 0; i < 256; i++) sessionManager.appendCustomEntry("history", i);
  const last = sessionManager.getEntries().at(-1);
  assert(last);
  last.id = "";
  const port: ArtifactPort = {
    ...artifacts,
    async put() {
      assert.fail("unexpected publication");
    },
  };
  await assert.rejects(parentBranchArtifact({ sessionManager }, port), {
    code: "context_unavailable",
  });
});
