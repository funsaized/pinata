import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  type FileHandle,
  truncate,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { digestValue } from "../../engine/contracts/digest.ts";
import { coreStateSchema } from "../../engine/contracts/lifecycle.ts";
import {
  isValidatedTransition,
  StateSnapshots,
  validatedTransition,
} from "../../engine/core/snapshot.ts";
import { CheckpointEncoder } from "../../engine/storage/checkpoint.ts";
import { initialState } from "../../engine/core/state.ts";
import { parseConversationManifest, storeConversation } from "../../engine/storage/conversation.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import {
  inspectSavedStore,
  recheckSavedStore,
  verifyChunkReferences,
} from "../../engine/storage/journal.ts";
import { reconcileSession } from "../../engine/host/recovery.ts";
import { assertNoReconciliation } from "../../engine/storage/owner.ts";
import { DurableStore, inspectStore, reconcileStore } from "../../engine/storage/index.ts";

test("rewrite store: projection replacement retries Windows sharing errors and retains permanent failures", async (t) => {
  const directory = await temporaryStore(t);
  await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/rewrite-projection-retry.ts", import.meta.url)), directory],
    { timeout: 10_000 },
  );
});

async function temporaryStore(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-rewrite-storage-")));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return directory;
}

function manifest(directory: string) {
  return {
    schemaVersion: 1 as const,
    run: "storage-run",
    workspace: directory,
    store: directory,
    createdAt: "2026-11-08T00:00:00.000Z",
  };
}

async function openFreshStore(t: TestContext) {
  const directory = await temporaryStore(t);
  const store = await DurableStore.open({ directory, manifest: manifest(directory) });
  return { directory, store };
}

function entry(requestId = "prepare-request") {
  const transition = {
    kind: "effect_intent" as const,
    effect: {
      id: "prepare-base",
      ref: { run: "storage-run", worker: "base", assignment: 1 },
      kind: "prepare" as const,
    },
  };
  return { requestId, payloadDigest: digestValue(transition), transition };
}

type ChildMessage = { phase: string; [key: string]: unknown };

function launch(t: TestContext, mode: string, directory: string, crashAt = "") {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./fixtures/rewrite-ledger-child.ts", import.meta.url)),
      mode,
      directory,
      crashAt,
    ],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const messages: ChildMessage[] = [];
  const listeners = new Set<() => void>();
  let errors = "";
  let hasExited = false;
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    errors += chunk;
  });
  child.on("message", (value: unknown) => {
    if (
      !value ||
      typeof value !== "object" ||
      !("phase" in value) ||
      typeof value.phase !== "string"
    )
      return;
    messages.push(value as ChildMessage);
    for (const listener of listeners) listener();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        hasExited = true;
        resolve({ code, signal });
        for (const listener of listeners) listener();
      });
    },
  );
  t.after(async () => {
    if (!hasExited) child.kill("SIGKILL");
    await exited;
  });
  function phase(...wanted: string[]): Promise<ChildMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => finish(new Error(`Timed out waiting for ${wanted}: ${errors}`)),
        15_000,
      );
      const check = () => {
        const found = messages.find((message) => wanted.includes(message.phase));
        if (found) finish(undefined, found);
        else if (hasExited) finish(new Error(`Child exited before ${wanted}: ${errors}`));
      };
      const finish = (error?: Error, message?: ChildMessage) => {
        clearTimeout(timer);
        listeners.delete(check);
        if (error) reject(error);
        else if (message) resolve(message);
      };
      listeners.add(check);
      check();
    });
  }
  return { child, messages, exited, phase, errors: () => errors };
}

async function retainedOwner(directory: string) {
  const inspection = await inspectStore(directory);
  assert(inspection.owner);
  return inspection.owner;
}

test(
  "session recovery races real host loss without fencing a live writer or deleting evidence",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const saved = manifest(directory);
    const actor = launch(t, "claim", directory);
    await actor.phase("ready");
    actor.child.send("go");
    await actor.phase("claimed");
    const owner = await retainedOwner(directory);
    const original = await readFile(join(directory, "owner", "claim.json"));
    const history = join(directory, "owners", owner.epoch + ".json");
    await assert.rejects(reconcileSession(saved), { code: "owner_unconfirmed" });
    await assertNoReconciliation(directory);
    actor.child.kill("SIGKILL");
    await actor.exited;
    await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
    const contestants = await Promise.allSettled(
      Array.from({ length: 8 }, async () => {
        await reconcileSession(saved);
        return DurableStore.open({ directory, manifest: saved });
      }),
    );
    const controllers = contestants.filter((entry) => entry.status === "fulfilled");
    assert.equal(controllers.length, 1);
    const store = controllers[0].value;
    try {
      const [name, ...rest] = await readdir(join(directory, "evidence"));
      assert.deepEqual(rest, []);
      const archive = join(directory, "evidence", name);
      assert.deepEqual(await readFile(join(archive, "owner", "claim.json")), original);
      assert.match(
        await readFile(join(archive, "reconciliation.json"), "utf8"),
        /Resume matching session/,
      );
      assert.deepEqual(await readFile(history), original);
      assert.notEqual(store.owner.epoch, owner.epoch);
      const stale = reconcileStore({
        directory,
        expectedOwnerToken: owner.token,
        reason: "Late contender",
      });
      await Promise.all([
        assert.rejects(stale, { code: "owner_unconfirmed" }),
        ...Array.from({ length: 12 }, async () =>
          assert.rejects(reconcileSession(saved), { code: "owner_unconfirmed" }),
        ),
        store.append({
          requestId: "capacity",
          payloadDigest: digestValue(1),
          transition: { kind: "capacity_changed", maxConcurrent: 1 },
        }),
      ]);
      await store.assertOwner();
    } finally {
      await store.close();
    }
    await reconcileSession(saved);
    assert.equal((await inspectStore(directory)).owner, undefined);
  },
);

test(
  "session recovery preserves altered, incomplete and uncertain claims, torn journals and interrupted fences",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const saved = manifest(directory);
    const child = launch(t, "claim", directory);
    await child.phase("ready");
    child.child.send("go");
    await child.phase("claimed");
    child.child.kill("SIGKILL");
    await child.exited;
    const owner = await retainedOwner(directory);
    const path = join(directory, "owner", "claim.json");
    const history = join(directory, "owners", owner.epoch + ".json");
    const original = await readFile(path);
    for (const changed of [
      '{"token":',
      JSON.stringify({ ...owner, token: randomUUID() }),
      JSON.stringify({ ...owner, epoch: randomUUID() }),
      JSON.stringify({ ...owner, host: "remote.invalid" }),
      JSON.stringify({ ...owner, pid: process.pid }),
      JSON.stringify({ ...owner, startIdentity: "unknown" }),
    ]) {
      await writeFile(path, changed);
      await assert.rejects(reconcileSession(saved), { code: "owner_unconfirmed" });
      assert.equal(await readFile(path, "utf8"), changed);
    }
    await rename(path, path + ".partial");
    await assert.rejects(reconcileSession(saved), { code: "owner_unconfirmed" });
    await writeFile(path, original);
    await rename(history, history + ".partial");
    await assert.rejects(reconcileSession(saved), { code: "owner_unconfirmed" });
    await rename(history + ".partial", history);
    await assert.rejects(reconcileSession({ ...saved, run: "other" }), { code: "conflict" });
    const journal = join(directory, "journal.jsonl");
    await writeFile(journal, '{"torn":');
    await assert.rejects(reconcileSession(saved), { code: "conflict" });
    assert.equal(await readFile(journal, "utf8"), '{"torn":');
    await writeFile(journal, "");
    await mkdir(join(directory, "reconciling"));
    await assert.rejects(reconcileSession(saved), { code: "owner_unconfirmed" });
    await assert.rejects(assertNoReconciliation(directory), { code: "owner_unconfirmed" });
    assert.deepEqual(await readFile(path), original);
    assert.deepEqual(await readFile(history), original);
    assert(!(await readdir(directory)).includes("evidence"));
  },
);

test(
  "session recovery requires semantic replay before retiring an abandoned claim",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const child = launch(t, "append", directory);
    await child.phase("ready");
    child.child.send("go");
    await child.phase("receipt");
    child.child.kill("SIGKILL");
    await child.exited;
    // This storage fixture commits a valid frame for a nonexistent assignment.
    const owner = await retainedOwner(directory);
    await assert.rejects(reconcileSession(manifest(directory)), /unknown|assignment/i);
    assert.deepEqual(await retainedOwner(directory), owner);
    assert(!(await readdir(directory)).includes("evidence"));
  },
);

test(
  "rewrite store: independent claim contenders admit one owner and dead ownership needs explicit reconciliation",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const contenders = [launch(t, "claim", directory), launch(t, "claim", directory)];
    await Promise.all(contenders.map((actor) => actor.phase("ready")));
    for (const actor of contenders) actor.child.send("go");
    const outcomes = await Promise.all(
      contenders.map((actor) => actor.phase("claimed", "rejected")),
    );
    assert.equal(outcomes.filter((outcome) => outcome.phase === "claimed").length, 1);
    const index = outcomes.findIndex((outcome) => outcome.phase === "claimed");
    const winner = contenders[index];
    assert(winner);
    const originalOwner = await readFile(join(directory, "owner", "claim.json"));
    const claim = await retainedOwner(directory);
    assert.deepEqual(
      await readFile(join(directory, "owners", `${claim.epoch}.json`)),
      originalOwner,
    );
    await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
    await assert.rejects(
      reconcileStore({
        directory,
        expectedOwnerToken: claim.token,
        reason: "live owner must not be stolen",
      }),
      { code: "owner_unconfirmed" },
    );
    winner.child.kill("SIGKILL");
    await winner.exited;
    await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
    await assert.rejects(
      reconcileStore({ directory, expectedOwnerToken: randomUUID(), reason: "wrong identity" }),
    );
    const reconciliation = await reconcileStore({
      directory,
      expectedOwnerToken: claim.token,
      reason: "fixture child was reaped",
    });
    assert.deepEqual(
      await readFile(join(reconciliation.evidenceDirectory, "owner", "claim.json")),
      originalOwner,
    );
    const recovered = await DurableStore.open({ directory });
    const newOwner = (await inspectStore(directory)).owner;
    assert(newOwner);
    assert.notEqual(newOwner.epoch, claim.epoch);
    await recovered.close();
    assert.deepEqual(
      await readFile(join(directory, "owners", `${claim.epoch}.json`)),
      originalOwner,
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "owners", `${newOwner.epoch}.json`), "utf8")),
      newOwner,
    );
  },
);

test(
  "rewrite store: fresh processes recover receipts after journal write and sync interruption",
  { timeout: 60_000 },
  async (t) => {
    for (const boundary of [
      "journal.write.before",
      "journal.write.after",
      "journal.sync.before",
      "journal.sync.after",
      "journal.directory-sync.before",
      "journal.directory-sync.after",
    ]) {
      const directory = await temporaryStore(t);
      const actor = launch(t, "append", directory, boundary);
      await actor.phase("ready");
      actor.child.send("go");
      await actor.phase("boundary");
      assert(!actor.messages.some((message) => message.phase === "receipt"));
      actor.child.kill("SIGKILL");
      await actor.exited;
      const inspector = launch(t, "inspect", directory);
      await inspector.phase("ready");
      inspector.child.send("go");
      const observed = await inspector.phase("inspected");
      assert(Array.isArray(observed.frames));
      assert.equal(observed.frames.length, boundary === "journal.write.before" ? 0 : 1);
      assert.equal((await inspector.exited).code, 0, inspector.errors());
      const claim = await retainedOwner(directory);
      await reconcileStore({
        directory,
        expectedOwnerToken: claim.token,
        reason: `reaped at ${boundary}`,
      });
      const retry = launch(t, "retry", directory);
      await retry.phase("ready");
      retry.child.send("go");
      const receipt = await retry.phase("receipt");
      assert.equal((await retry.exited).code, 0, retry.errors());
      const replay = await inspectStore(directory);
      assert.equal(replay.frames.length, 1);
      assert.deepEqual(receipt.frame, replay.frames[0]);
      t.diagnostic(
        `${boundary}: no pre-crash receipt; one durable record after fresh-process retry`,
      );
    }
  },
);

test("rewrite store: exact request retries are stable and conflicting payloads are rejected", async (t) => {
  const { directory, store } = await openFreshStore(t);
  try {
    const requests = Array.from({ length: 12 }, (_, index) => entry(`request-${index}`));
    const receipts = await Promise.all(
      requests.flatMap((request) => [store.append(request), store.append(request)]),
    );
    assert.equal((await inspectStore(directory)).frames.length, 12);
    for (let index = 0; index < receipts.length; index += 2)
      assert.deepEqual(receipts[index], receipts[index + 1]);
    await assert.rejects(
      store.append({ ...entry("request-0"), payloadDigest: digestValue("different payload") }),
      { code: "conflict" },
    );
    assert.deepEqual(
      (await inspectStore(directory)).frames.map((frame) => frame.record.revision),
      Array.from({ length: 12 }, (_, index) => index + 1),
    );
  } finally {
    await store.close();
  }
});

test("journal verification matches canonical hashes for flat records and reordered history", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const proof = await store.putArtifact(Buffer.from("extra evidence"));
  const ids = ['quote"\\\t\n', "鳴🪅", "e\u0301", "\ud800", "__proto__", "1"];
  const frames = await store.appendBatch([
    ...ids.map((id, index) => ({
      requestId: id,
      payloadDigest: digestValue(id),
      transition: {
        responseId: id,
        attemptId: "attempt-" + id,
        kind: "response_observed" as const,
        status: (["started", "completed", "interrupted"] as const)[index % 3],
      },
    })),
    ...[1, null, Number.MAX_SAFE_INTEGER].map((maxConcurrent) => ({
      requestId: "limit-" + maxConcurrent,
      payloadDigest: digestValue(maxConcurrent),
      transition: { kind: "capacity_changed" as const, maxConcurrent },
    })),
    {
      requestId: "with-artifact",
      payloadDigest: digestValue(proof),
      transition: { kind: "capacity_changed", maxConcurrent: 3 },
      artifacts: [proof],
    },
    entry(),
  ]);
  await store.close();
  const path = join(directory, "journal.jsonl");
  const lines = frames.map(({ record, digest, commit }) => {
    assert.equal(digest, digestValue(record));
    const reversed: Record<string, unknown> = Object.fromEntries(Object.entries(record).reverse());
    reversed.transition = Object.fromEntries(Object.entries(record.transition).reverse());
    if (!record.artifacts.length) delete reversed.artifacts;
    return JSON.stringify({ commit, digest, record: reversed }) + "\n";
  });
  await writeFile(path, lines.slice(0, 3).join(""));
  const prefix = await inspectSavedStore(directory);
  await appendFile(path, lines.slice(3).join(""));
  assert.deepEqual((await recheckSavedStore(prefix.check))?.frames, frames.slice(3));
  assert.deepEqual((await inspectStore(directory)).frames, frames);
});

test("large team records retain the canonical digest across batches and saved prefixes", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const ids = ['"\\\t\n', "鳴🪅", "e\u0301", "\ud800", "__proto__", "1"];
  const refs = Array.from({ length: 513 }, (_, i) => ({
    run: "storage-run",
    worker: "worker-" + i,
    assignment: i + 1,
  }));
  const resolved = refs.map((ref, i) => ({
    ref,
    workspace: "shared",
    backend: "in-process",
    lifetime: "attached",
    grants: {
      access: "read",
      tools: ids.slice(0, i % ids.length),
      workspaces: ["shared"],
      inheritContext: Boolean(i % 2),
      delegation: {
        maxDepth: 1,
        agents: [],
        tools: [],
        workspaces: [],
        models:
          i % 2 ? [{ provider: "local", id: ids[i % ids.length], thinking: "high" }] : undefined,
      },
    },
  }));
  function request(kind: "accepted" | "control_accepted", revision: number) {
    const requestId = kind + ids[revision];
    const payloadDigest = digestValue(requestId);
    const receipt = { status: "accepted", requestId, revision, assignments: refs, resolved };
    const details =
      kind === "accepted"
        ? {
            workers: [],
            assignments: [],
            messages: [],
            maxConcurrent: null,
            modelLayers: { "10": "project", "2": "personal", constructor: "run" },
          }
        : { action: { kind: "cancel", targets: refs } };
    const transition = validatedTransition({ kind, requestId, payloadDigest, receipt, ...details });
    return { transition, payloadDigest, requestId };
  }
  const [initial] = await store.appendBatch([request("accepted", 1)], { shareTransitions: true });
  const prefix = await inspectSavedStore(directory);
  const control = await store.append(request("control_accepted", 2));
  await store.close();
  for (const frame of [initial, control]) assert.equal(frame.digest, digestValue(frame.record));
  const suffix = await recheckSavedStore(prefix.check);
  assert.equal(suffix?.frames[0].digest, control.digest);
  const path = join(directory, "journal.jsonl");
  const lines = [initial, control].map((frame) =>
    JSON.stringify({
      ...frame,
      record: Object.fromEntries(Object.entries(frame.record).reverse()),
    }),
  );
  await writeFile(path, lines.join("\n") + "\n");
  assert.deepEqual(
    (await inspectStore(directory)).frames.map((frame) => frame.digest),
    [initial.digest, control.digest],
  );
  assert.equal(await recheckSavedStore(prefix.check), undefined);
  lines[0] = JSON.stringify(initial);
  lines[1] = lines[1].replace("worker-512", "worker-513");
  await writeFile(path, lines.join("\n") + "\n");
  await assert.rejects(inspectStore(directory), /Corrupt committed journal frame/);
  await assert.rejects(recheckSavedStore(prefix.check), /Corrupt committed journal frame/);
});

test("full and incremental journal verification reject malformed links and extra fields", async (t) => {
  const { directory, store } = await openFreshStore(t);
  await store.append(entry());
  await store.close();
  const path = join(directory, "journal.jsonl");
  const original = await readFile(path);
  const { check } = await inspectSavedStore(directory);
  const transition = { kind: "capacity_changed", maxConcurrent: 1 };
  const valid = {
    schemaVersion: 1,
    revision: 2,
    requestId: "next",
    previousDigest: check.previousDigest,
    payloadDigest: digestValue(transition),
    transition,
    artifacts: [],
  };
  for (const changes of [
    { previousDigest: "" },
    { previousDigest: "x".repeat(64) },
    { revision: 1.5 },
    { revision: "2" },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { payloadDigest: "?" },
    { transition: { ...transition, extra: true } },
    { extra: true },
  ]) {
    const record = { ...valid, ...changes };
    const frame = { record, digest: digestValue(record), commit: "pinata.commit.v1" };
    await writeFile(path, original);
    await appendFile(path, JSON.stringify(frame) + "\n");
    await assert.rejects(inspectStore(directory), { code: "conflict" });
    await assert.rejects(recheckSavedStore(check), { code: "conflict" });
  }
  assert.equal(await recheckSavedStore({ ...check, previousDigest: "?" }), undefined);
});

test("owner recovery checks request uniqueness across the full journal before serving retries", async (t) => {
  const directory = await temporaryStore(t);
  const path = join(directory, "journal.jsonl");
  const store = await DurableStore.open({ directory, manifest: manifest(directory) });
  const requests = Array.from({ length: 257 }, (_, index) => {
    const requestId = index === 0 ? "__proto__" : "set-" + index;
    const transition = { kind: "capacity_changed" as const, maxConcurrent: index + 1 };
    return { requestId, payloadDigest: digestValue(transition), transition };
  });
  const frames = await store.appendBatch(requests);
  await store.close();
  const original = await readFile(path);
  const reopened = await DurableStore.open({ directory });
  try {
    const order = [256, 128, 0, 127, 1, 256];
    const retried = await reopened.appendBatch(order.map((i) => requests[i]));
    assert.deepEqual(
      retried,
      order.map((i) => frames[i]),
    );
    assert.equal(reopened.restore().state.revision, requests.length);
  } finally {
    await reopened.close();
  }
  assert.deepEqual(await readFile(path), original);

  // The last frame still has a valid revision, link, content and digest.
  const last = frames[frames.length - 1];
  last.record.requestId = frames[0].record.requestId;
  last.digest = digestValue(last.record);
  const offset = original.lastIndexOf(10, original.length - 2) + 1;
  const damaged = Buffer.concat([
    original.subarray(0, offset),
    Buffer.from(JSON.stringify(last) + "\n"),
  ]);
  await writeFile(path, damaged);
  const error = { code: "conflict", message: new RegExp("frame at byte " + offset + ";") };
  await assert.rejects(inspectSavedStore(directory), error);
  await assert.rejects(DurableStore.open({ directory }), error);
  assert.deepEqual(await readFile(path), damaged);
});

test("rewrite store: incomplete tails remain evidence and committed corruption is never skipped", async (t) => {
  const { directory, store } = await openFreshStore(t);
  await store.append(entry());
  await store.close();
  const journalPath = join(directory, "journal.jsonl");
  const original = await readFile(journalPath);
  const tail = Buffer.from('{"record":{"schemaVersion":1');
  await appendFile(journalPath, tail);
  const torn = await readFile(journalPath);
  const inspection = await inspectStore(directory);
  assert.equal(inspection.frames.length, 1);
  assert.deepEqual(inspection.tail, tail);
  await assert.rejects(DurableStore.open({ directory }));
  assert.deepEqual(await readFile(journalPath), torn);
  // A newline is the framing boundary: this now purports to be a complete corrupt frame.
  await appendFile(journalPath, "\n");
  await assert.rejects(inspectStore(directory));
  assert.deepEqual(await readFile(journalPath), Buffer.concat([original, tail, Buffer.from("\n")]));
});

test("rewrite store: hash and revision chains reject complete-frame edits", async (t) => {
  for (const corruption of ["digest", "revision", "previous", "version"]) {
    const { directory, store } = await openFreshStore(t);
    await store.append(entry());
    await store.append(entry("second"));
    await store.close();
    const journalPath = join(directory, "journal.jsonl");
    const lines = (await readFile(journalPath, "utf8")).trimEnd().split("\n");
    const frame = JSON.parse(lines[1]) as {
      digest: string;
      record: { revision: number; previousDigest: string; schemaVersion: number };
    };
    if (corruption === "digest") frame.digest = "0".repeat(64);
    if (corruption === "revision") frame.record.revision = 9;
    if (corruption === "previous") frame.record.previousDigest = "0".repeat(64);
    if (corruption === "version") frame.record.schemaVersion = 999;
    if (corruption !== "digest") frame.digest = digestValue(frame.record);
    lines[1] = JSON.stringify(frame);
    const corrupted = lines.join("\n") + "\n";
    await writeFile(journalPath, corrupted);
    await assert.rejects(inspectStore(directory));
    await assert.rejects(DurableStore.open({ directory }));
    assert.equal(await readFile(journalPath, "utf8"), corrupted);
  }
});

test("rewrite store: referenced immutable artifacts are verified on replay", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const bytes = Buffer.from("durable result bytes");
  const artifact = await store.putArtifact(bytes);
  assert.deepEqual(await store.putArtifact(bytes), artifact);
  await store.append({ ...entry(), artifacts: [artifact] });
  await store.close();
  assert.equal((await inspectStore(directory)).frames.length, 1);
  await writeFile(join(directory, "artifacts", artifact.digest), "changed result bytes");
  await assert.rejects(inspectStore(directory));
  await assert.rejects(DurableStore.open({ directory }));
});

test("rewrite store: IO faults never return a false append acknowledgment", async (t) => {
  for (const boundary of [
    "journal.write.before",
    "journal.write.after",
    "journal.sync.before",
    "journal.sync.after",
    "journal.directory-sync.before",
    "journal.directory-sync.after",
  ]) {
    const directory = await temporaryStore(t);
    const store = await DurableStore.open({
      directory,
      manifest: manifest(directory),
      fault: (point) => {
        if (point === boundary)
          throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
      },
    });
    await assert.rejects(store.append(entry()), { code: "commit_unknown" });
    await assert.rejects(store.close(), { code: "commit_unknown" });
    await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
    const inspection = await inspectStore(directory);
    assert.equal(inspection.frames.length, boundary === "journal.write.before" ? 0 : 1);
  }
});

test("rewrite store: artifact publication faults keep unaccepted bytes inspectable", async (t) => {
  for (const boundary of [
    "artifact.write.before",
    "artifact.write.after",
    "artifact.sync.before",
    "artifact.sync.after",
    "artifact.publish.before",
    "artifact.publish.after",
    "artifact.directory-sync.before",
    "artifact.directory-sync.after",
  ]) {
    const directory = await temporaryStore(t);
    const store = await DurableStore.open({
      directory,
      manifest: manifest(directory),
      fault: (point) => {
        if (point === boundary)
          throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
      },
    });
    await assert.rejects(store.putArtifact(Buffer.from("unaccepted artifact")));
    await assert.rejects(store.close(), { code: "commit_unknown" });
    await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
    assert.equal((await inspectStore(directory)).frames.length, 0);
    if (boundary !== "artifact.write.before")
      assert((await readdir(join(directory, "artifacts"))).length > 0, boundary);
  }
});

test("owner probes distinguish an empty reconciliation fence from a missing one", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const fence = join(directory, "reconciling");
  await store.assertOwner();
  await mkdir(fence);
  try {
    await assert.rejects(store.assertOwner(), { code: "owner_unconfirmed" });
    await assert.rejects(store.append(entry()), { code: "owner_unconfirmed" });
    assert.equal(store.frames.length, 0);
    if (process.platform !== "win32")
      await assert.rejects(assertNoReconciliation(join(directory, "run.json")), {
        code: "ENOTDIR",
      });
  } finally {
    await rename(fence, join(directory, "previous"));
    await store.close();
  }
});

test("rewrite store: an altered claim fences the former owner before further writes", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const claimPath = join(directory, "owner", "claim.json");
  const original = await readFile(claimPath);
  const claim = await retainedOwner(directory);
  await writeFile(claimPath, JSON.stringify({ ...claim, token: randomUUID() }));
  await assert.rejects(store.assertOwner(), { code: "owner_unconfirmed" });
  await assert.rejects(store.append(entry()), { code: "owner_unconfirmed" });
  assert.equal((await inspectStore(directory)).frames.length, 0);
  await writeFile(claimPath, original);
  await store.close();
});

test(
  "rewrite store: explicit torn-tail isolation retains the original journal and exact owner",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const actor = launch(t, "append", directory, "journal.sync.after");
    await actor.phase("ready");
    actor.child.send("go");
    await actor.phase("boundary");
    actor.child.kill("SIGKILL");
    await actor.exited;
    const claim = await retainedOwner(directory);
    const ownerBytes = await readFile(join(directory, "owner", "claim.json"));
    const journalPath = join(directory, "journal.jsonl");
    const committed = await readFile(journalPath);
    const tail = Buffer.from('{"record":{"unfinished":');
    await appendFile(journalPath, tail);
    const original = await readFile(journalPath);
    await assert.rejects(
      reconcileStore({
        directory,
        expectedOwnerToken: claim.token,
        reason: "tail not authorized for isolation",
      }),
      { code: "conflict" },
    );
    assert.deepEqual(await readFile(journalPath), original);
    const reconciliation = await reconcileStore({
      directory,
      expectedOwnerToken: claim.token,
      reason: "reaped child and preserve interrupted bytes",
      isolateTornTail: true,
    });
    assert.deepEqual(
      await readFile(join(reconciliation.evidenceDirectory, "owner", "claim.json")),
      ownerBytes,
    );
    assert.deepEqual(
      await readFile(join(reconciliation.evidenceDirectory, "journal.before.jsonl")),
      original,
    );
    assert.deepEqual(await readFile(join(reconciliation.evidenceDirectory, "torn-tail.bin")), tail);
    assert.deepEqual(await readFile(journalPath), committed);
    const store = await DurableStore.open({ directory });
    assert.equal((await inspectStore(directory)).frames.length, 1);
    await store.close();
  },
);

test("rewrite store: a complete commit marker without its newline is not discarded as an uncommitted tail", async (t) => {
  const { directory, store } = await openFreshStore(t);
  await store.append(entry());
  await store.close();
  const journalPath = join(directory, "journal.jsonl");
  const bytes = await readFile(journalPath);
  const withoutNewline = bytes.subarray(0, bytes.length - 1);
  await writeFile(journalPath, withoutNewline);
  await assert.rejects(inspectStore(directory), /commit marker/);
  await assert.rejects(DurableStore.open({ directory }));
  assert.deepEqual(await readFile(journalPath), withoutNewline);
});

test("rewrite store: remote, malformed and mismatched process identities cannot grant ownership", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const path = join(directory, "owner", "claim.json");
  const original = await readFile(path);
  const claim = await retainedOwner(directory);
  try {
    for (const altered of [
      JSON.stringify({ ...claim, host: "unknown-remote-host" }),
      JSON.stringify({ ...claim, startIdentity: "another-process-generation" }),
      '{"token":',
    ]) {
      await writeFile(path, altered);
      await assert.rejects(store.assertOwner(), { code: "owner_unconfirmed" });
      await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
      await assert.rejects(
        reconcileStore({
          directory,
          expectedOwnerToken: claim.token,
          reason: "cannot establish exclusive dead identity",
        }),
        { code: "owner_unconfirmed" },
      );
      assert.equal(await readFile(path, "utf8"), altered);
    }
  } finally {
    await writeFile(path, original);
    await store.close();
  }
});

test("rewrite store: interrupted claim publication leaves its exclusive claim evidence", async (t) => {
  for (const boundary of [
    "owner.write.before",
    "owner.write.after",
    "owner.sync.before",
    "owner.sync.after",
    "owner.publish.before",
    "owner.publish.after",
    "owner.directory-sync.before",
    "owner.directory-sync.after",
  ]) {
    const directory = await temporaryStore(t);
    await assert.rejects(
      DurableStore.open({
        directory,
        manifest: manifest(directory),
        fault: (point) => {
          if (point === boundary)
            throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
        },
      }),
    );
    const ownerDirectory = join(directory, "owner");
    const names = (await readdir(ownerDirectory)).sort();
    const retained = await Promise.all(names.map((name) => readFile(join(ownerDirectory, name))));
    assert(names.length > 0);
    assert.equal(
      names.includes("claim.json"),
      ["owner.publish.after", "owner.directory-sync.before", "owner.directory-sync.after"].includes(
        boundary,
      ),
    );
    if (
      boundary.endsWith("before") ||
      boundary === "owner.write.after" ||
      boundary === "owner.sync.after"
    )
      assert(names.some((name) => name.startsWith(".unaccepted-")));
    await assert.rejects(DurableStore.open({ directory, manifest: manifest(directory) }), {
      code: "owner_unconfirmed",
    });
    assert.deepEqual((await readdir(ownerDirectory)).sort(), names);
    assert.deepEqual(
      await Promise.all(names.map((name) => readFile(join(ownerDirectory, name)))),
      retained,
    );
  }
});

test("rewrite store: checkpoint publication failures preserve authoritative replay", async (t) => {
  for (const boundary of [
    "checkpoint.write.before",
    "checkpoint.write.after",
    "checkpoint.sync.before",
    "checkpoint.sync.after",
    "checkpoint.publish.before",
    "checkpoint.publish.after",
    "checkpoint.directory-sync.before",
    "checkpoint.directory-sync.after",
  ]) {
    const directory = await temporaryStore(t);
    let failureEnabled = false;
    const store = await DurableStore.open({
      directory,
      manifest: manifest(directory),
      fault: (point) => {
        if (failureEnabled && point === boundary)
          throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
      },
    });
    await store.append(entry());
    await store.checkpoint();
    await store.append(entry("second"));
    failureEnabled = true;
    await assert.rejects(store.checkpoint(), /injected/);
    const expectedFrames = store.frames;
    await store.close();
    const recovered = await DurableStore.open({ directory });
    assert.deepEqual(recovered.frames, expectedFrames);
    await recovered.close();
  }
});

test("rewrite store: checkpoint captures validated state before queued publication", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const state = initialState(store.manifest.run);
  const expected = structuredClone(state);
  const pending = store.checkpoint(state);
  state.maxConcurrent = 99;
  await pending;
  const checkpoint = JSON.parse(
    await readFile(join(directory, "checkpoints", "latest.json"), "utf8"),
  );
  assert.deepEqual(checkpoint.snapshot, expected);
  await assert.rejects(store.checkpoint({ ...state, run: "another-run" }), /run revision/);
  await assert.rejects(store.checkpoint({ ...state, revision: 1 }), /run revision/);
  assert.throws(() => store.checkpoint({ ...state, maxConcurrent: -1 }));
  await store.close();
  const recovered = await DurableStore.open({ directory });
  assert.equal(recovered.replayWarnings.length, 0);
  assert.deepEqual(recovered.replayState, expected);
  await recovered.close();
});

test("rewrite store: invalid checkpoint projections cannot overwrite journal authority", async (t) => {
  const { directory, store } = await openFreshStore(t);
  await store.append(entry());
  await store.checkpoint();
  const expectedFrames = store.frames;
  await store.close();
  const path = join(directory, "checkpoints", "latest.json");
  for (const corrupted of ['{"schemaVersion":999}', '{"partial":']) {
    await writeFile(path, corrupted);
    const recovered = await DurableStore.open({ directory });
    assert.deepEqual(recovered.frames, expectedFrames);
    assert.equal(recovered.replayWarnings.length, 1);
    assert.equal(await readFile(path, "utf8"), corrupted);
    await recovered.close();
  }
});

test("rewrite store: unavailable or mismatched artifact references reject before committing a frame", async (t) => {
  const { directory, store } = await openFreshStore(t);
  try {
    await assert.rejects(
      store.append({ ...entry(), artifacts: [{ digest: "0".repeat(64), size: 20 }] }),
      { code: "conflict" },
    );
    const artifact = await store.putArtifact(Buffer.from("published artifact"));
    await assert.rejects(
      store.append({ ...entry(), artifacts: [{ ...artifact, size: artifact.size + 1 }] }),
      { code: "conflict" },
    );
    await rm(join(directory, "artifacts", artifact.digest));
    await assert.rejects(store.append({ ...entry(), artifacts: [artifact] }), { code: "conflict" });
    assert.equal((await inspectStore(directory)).frames.length, 0);
    await store.append(entry());
    assert.equal((await inspectStore(directory)).frames.length, 1);
  } finally {
    await store.close();
  }
});

test("rewrite store: retrying existing artifact bytes resyncs their file and directory before returning", async (t) => {
  for (const boundary of [
    "artifact.sync.before",
    "artifact.sync.after",
    "artifact.directory-sync.before",
    "artifact.directory-sync.after",
  ]) {
    const directory = await temporaryStore(t);
    const bytes = Buffer.from("artifact from an interrupted publication");
    const seed = await DurableStore.open({ directory, manifest: manifest(directory) });
    const reference = await seed.putArtifact(bytes);
    await seed.close();
    const retry = await DurableStore.open({
      directory,
      fault: (point) => {
        if (point === boundary)
          throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
      },
    });
    await assert.rejects(retry.putArtifact(bytes), { code: "commit_unknown" });
    assert.deepEqual(await readFile(join(directory, "artifacts", reference.digest)), bytes);
    await assert.rejects(retry.close(), { code: "commit_unknown" });
    assert.equal((await inspectStore(directory)).frames.length, 0);
  }
});

test("a closed store serves verified history but never publishes again", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const bytes = Buffer.from("recorded bytes");
  const artifact = await store.putArtifact(bytes);
  const request = entry();
  const frame = await store.append({ ...request, artifacts: [artifact] });
  const identity = store.requestIdentity(request.requestId);
  assert(identity);
  const checkpoint = store.checkpoint();
  const closing = store.close();
  const late = store.checkpoint();
  await Promise.all([
    checkpoint,
    closing,
    assert.rejects(late, { code: "owner_unconfirmed" }),
    assert.rejects(store.putArtifact(bytes), { code: "owner_unconfirmed" }),
  ]);
  assert.deepEqual(store.framesSince(0), [frame]);
  assert.deepEqual(store.requestIdentity(request.requestId), identity);
  assert.deepEqual(await store.readArtifact(artifact), bytes);
  const reader = await DurableStore.open({ directory });
  try {
    assert.deepEqual(reader.frames, [frame]);
    assert.deepEqual(reader.replayWarnings, []);
  } finally {
    await reader.close();
  }
  await writeFile(join(directory, "artifacts", artifact.digest), Buffer.alloc(bytes.length));
  await assert.rejects(store.readArtifact(artifact), { code: "conflict" });
});

test("queued publication owns the caller's typed array before returning", async (t) => {
  const { store } = await openFreshStore(t);
  try {
    const view = new Uint8Array([1, 2, 3]);
    Object.defineProperty(view, "valueOf", { value: () => view.buffer });
    const published = store.putArtifact(view);
    view.fill(0);
    assert.deepEqual(await store.readArtifact(await published), Buffer.from([1, 2, 3]));
  } finally {
    await store.close();
  }
});

test("rewrite store: repeated bytes reuse only this owner's completed durable publication", async (t) => {
  const directory = await temporaryStore(t);
  const phases: string[] = [];
  const store = await DurableStore.open({
    directory,
    manifest: manifest(directory),
    fault: (point) => {
      phases.push(point);
    },
  });
  const bytes = Buffer.from("repeated immutable workspace bytes");
  try {
    const artifacts = await Promise.all(Array.from({ length: 8 }, () => store.putArtifact(bytes)));
    const first = artifacts[0];
    assert(first);
    for (const artifact of artifacts) assert.deepEqual(artifact, first);
    const publications = process.platform === "win32" ? artifacts.length : 1;
    assert.equal(phases.filter((point) => point === "artifact.sync.after").length, publications);
    assert.equal(
      phases.filter((point) => point === "artifact.directory-sync.after").length,
      publications,
    );
    first.size = 0;
    const repeated = await store.putArtifact(bytes);
    assert.equal(repeated.size, bytes.length);
    assert.deepEqual(await store.readArtifact(repeated), bytes);
    await store.append({ ...entry(), artifacts: [repeated] });
    assert.equal((await inspectStore(directory)).frames.length, 1);
  } finally {
    await store.close();
  }
});

test("rewrite store: repeated durable bytes detect same-size artifact edits and replacements", async (t) => {
  for (const replace of [false, true]) {
    const { directory, store } = await openFreshStore(t);
    const bytes = Buffer.from("immutable workspace bytes");
    const artifact = await store.putArtifact(bytes);
    const path = join(directory, "artifacts", artifact.digest);
    const replacement = join(directory, "same-size-replacement");
    await writeFile(replace ? replacement : path, Buffer.alloc(bytes.length));
    if (replace) await rename(replacement, path);
    await assert.rejects(store.readArtifact(artifact), { code: "conflict" });
    await assert.rejects(store.append({ ...entry(), artifacts: [artifact] }), { code: "conflict" });
    await assert.rejects(store.putArtifact(bytes), { code: "commit_unknown" });
    await assert.rejects(store.append(entry()), { code: "commit_unknown" });
    assert.equal((await inspectStore(directory)).frames.length, 0);
    await assert.rejects(store.close(), { code: "commit_unknown" });
  }
});

test("rewrite store: an artifact edit before publication returns cannot seed the durable cache", async (t) => {
  const directory = await temporaryStore(t);
  const bytes = Buffer.from("publication boundary edit");
  const path = join(directory, "artifacts", digestBytes(bytes));
  const store = await DurableStore.open({
    directory,
    manifest: manifest(directory),
    fault: async (point) => {
      if (point === "artifact.directory-sync.after")
        await writeFile(path, Buffer.alloc(bytes.length));
    },
  });
  await assert.rejects(store.putArtifact(bytes), { code: "commit_unknown" });
  await assert.rejects(store.putArtifact(bytes), { code: "commit_unknown" });
  assert.deepEqual(await readFile(path), Buffer.alloc(bytes.length));
  assert.equal((await inspectStore(directory)).frames.length, 0);
  await assert.rejects(store.close(), { code: "commit_unknown" });
});

test("rewrite store: same-byte artifact replacement requires a new durability sync", async (t) => {
  const directory = await temporaryStore(t);
  let artifactSyncs = 0;
  const store = await DurableStore.open({
    directory,
    manifest: manifest(directory),
    fault: (point) => {
      if (point === "artifact.sync.after") artifactSyncs++;
    },
  });
  try {
    const bytes = Buffer.from("identical replacement bytes");
    const artifact = await store.putArtifact(bytes);
    const replacement = join(directory, "same-byte-replacement");
    await writeFile(replacement, bytes);
    await rename(replacement, join(directory, "artifacts", artifact.digest));
    assert.deepEqual(await store.putArtifact(bytes), artifact);
    assert.equal(artifactSyncs, 2);
  } finally {
    await store.close();
  }
});

test(
  "rewrite store: fresh recovery after artifact publication death never invents acceptance",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const actor = launch(t, "artifact", directory, "artifact.publish.after");
    await actor.phase("ready");
    actor.child.send("go");
    await actor.phase("boundary");
    actor.child.kill("SIGKILL");
    await actor.exited;
    assert(!actor.messages.some((message) => message.phase === "receipt"));
    const claim = await retainedOwner(directory);
    assert.equal((await inspectStore(directory)).frames.length, 0);
    await reconcileStore({
      directory,
      expectedOwnerToken: claim.token,
      reason: "artifact publisher was reaped before acknowledgment",
    });
    const recovered = await DurableStore.open({ directory });
    const bytes = Buffer.from("immutable fixture artifact");
    const artifact = await recovered.putArtifact(bytes);
    assert.deepEqual(await recovered.readArtifact(artifact), bytes);
    assert.equal(recovered.frames.length, 0);
    await recovered.append({ ...entry(), artifacts: [artifact] });
    assert.equal((await inspectStore(directory)).frames.length, 1);
    await recovered.close();
  },
);

test("rewrite store: manifest publication faults retain an exclusive unpublished or published run claim", async (t) => {
  for (const boundary of [
    "manifest.write.before",
    "manifest.write.after",
    "manifest.sync.before",
    "manifest.sync.after",
    "manifest.publish.before",
    "manifest.publish.after",
    "manifest.directory-sync.before",
    "manifest.directory-sync.after",
  ]) {
    const directory = await temporaryStore(t);
    await assert.rejects(
      DurableStore.open({
        directory,
        manifest: manifest(directory),
        fault: (point) => {
          if (point === boundary)
            throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
        },
      }),
    );
    const path = join(directory, "owner", "claim.json");
    const owner = await readFile(path);
    await assert.rejects(DurableStore.open({ directory, manifest: manifest(directory) }), {
      code: "owner_unconfirmed",
    });
    assert.deepEqual(await readFile(path), owner);
    assert(
      (await readdir(directory)).some(
        (filename) => filename.startsWith(".unaccepted-") || filename === "run.json",
      ),
    );
  }
});

test(
  "rewrite store: interrupted reconciliation retains its fence and all original evidence",
  { timeout: 60_000 },
  async (t) => {
    for (const boundary of [
      "reconciliation.write.before",
      "reconciliation.write.after",
      "reconciliation.sync.before",
      "reconciliation.sync.after",
      "reconciliation.truncate.before",
      "reconciliation.truncate.after",
      "reconciliation.release.before",
      "reconciliation.release.after",
    ]) {
      const directory = await temporaryStore(t);
      const actor = launch(t, "append", directory, "journal.sync.after");
      await actor.phase("ready");
      actor.child.send("go");
      await actor.phase("boundary");
      actor.child.kill("SIGKILL");
      await actor.exited;
      const ownerBytes = await readFile(join(directory, "owner", "claim.json"));
      const claim = await retainedOwner(directory);
      const journalPath = join(directory, "journal.jsonl");
      await appendFile(journalPath, '{"unfinished":');
      const originalJournal = await readFile(journalPath);
      await assert.rejects(
        reconcileStore({
          directory,
          expectedOwnerToken: claim.token,
          reason: "exercise interrupted offline recovery",
          isolateTornTail: true,
          fault: (point) => {
            if (point === boundary)
              throw Object.assign(new Error(`injected ${boundary}`), { code: "EIO" });
          },
        }),
        /injected/,
      );
      await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
      await assert.rejects(
        reconcileStore({
          directory,
          expectedOwnerToken: claim.token,
          reason: "cannot silently resume incomplete reconciliation",
          isolateTornTail: true,
        }),
        { code: "owner_unconfirmed" },
      );
      const evidenceDirectories = await readdir(join(directory, "evidence"));
      assert.equal(evidenceDirectories.length, 1);
      const evidenceDirectory = join(directory, "evidence", evidenceDirectories[0]);
      const evidence = await readdir(evidenceDirectory);
      const claimPath = evidence.includes("owner")
        ? join(evidenceDirectory, "owner", "claim.json")
        : join(directory, "owner", "claim.json");
      assert.deepEqual(await readFile(claimPath), ownerBytes);
      const journalEvidence = evidence.includes("journal.before.jsonl")
        ? join(evidenceDirectory, "journal.before.jsonl")
        : journalPath;
      assert.deepEqual(await readFile(journalEvidence), originalJournal);
      assert((await readdir(directory)).includes("reconciling"));
    }
  },
);

test(
  "rewrite store: reconciler process death after owner archival cannot authorize another owner",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryStore(t);
    const owner = launch(t, "append", directory, "journal.sync.after");
    await owner.phase("ready");
    owner.child.send("go");
    await owner.phase("boundary");
    owner.child.kill("SIGKILL");
    await owner.exited;
    const originalOwner = await readFile(join(directory, "owner", "claim.json"));
    const journal = await readFile(join(directory, "journal.jsonl"));
    const reconciler = launch(t, "reconcile", directory, "reconciliation.release.after");
    await reconciler.phase("ready");
    reconciler.child.send("go");
    await reconciler.phase("boundary");
    assert(!reconciler.messages.some((message) => message.phase === "receipt"));
    reconciler.child.kill("SIGKILL");
    await reconciler.exited;
    await assert.rejects(DurableStore.open({ directory }), { code: "owner_unconfirmed" });
    const evidence = await readdir(join(directory, "evidence"));
    assert.equal(evidence.length, 1);
    assert.deepEqual(
      await readFile(join(directory, "evidence", evidence[0], "owner", "claim.json")),
      originalOwner,
    );
    assert.deepEqual(await readFile(join(directory, "journal.jsonl")), journal);
  },
);

test("journal groups retain exact request identities and wait for a shared sync before acknowledging", async (t) => {
  const directory = await temporaryStore(t);
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let syncs = 0;
  const store = await DurableStore.open({
    directory,
    manifest: manifest(directory),
    fault: async (point) => {
      if (point === "journal.sync.before") {
        syncs++;
        reached();
        await blocked;
      }
    },
  });
  const requests = [entry("first"), entry("second"), entry("third")];
  let acknowledged = false;
  const pending = store.appendBatch(requests).then((frames) => {
    acknowledged = true;
    return frames;
  });
  await entered;
  assert.equal(acknowledged, false);
  assert.equal(store.frames.length, 0);
  release();
  const frames = await pending;
  assert.equal(syncs, 1);
  assert.deepEqual(
    frames.map((frame) => frame.record.revision),
    [1, 2, 3],
  );
  assert.deepEqual(await store.appendBatch([requests[2], requests[0], requests[1]]), [
    frames[2],
    frames[0],
    frames[1],
  ]);
  assert.equal(syncs, 1);
  await assert.rejects(
    store.appendBatch([
      entry("fourth"),
      { ...requests[0], payloadDigest: digestValue("conflict") },
    ]),
    { code: "conflict" },
  );
  assert.equal(store.frames.length, 3);
  const [fourth, duplicate, fifth] = await store.appendBatch([
    entry("fourth"),
    requests[0],
    entry("fifth"),
  ]);
  assert.equal(fourth.record.revision, 4);
  assert.equal(duplicate.record.revision, 1);
  assert.equal(fifth.record.previousDigest, fourth.digest);
  await store.close();
  assert.equal((await inspectStore(directory)).frames.length, 5);
});

test("journal group failures retain complete prefixes without acknowledging any staged frame", async (t) => {
  for (const boundary of [
    "journal.write.before",
    "journal.write.after",
    "journal.sync.before",
    "journal.sync.after",
    "journal.directory-sync.before",
    "journal.directory-sync.after",
    "owner-loss",
  ]) {
    const directory = await temporaryStore(t);
    const store = await DurableStore.open({
      directory,
      manifest: manifest(directory),
      fault: async (point) => {
        if (point === boundary) throw new Error(`injected ${boundary}`);
        if (boundary === "owner-loss" && point === "journal.sync.after") {
          const path = join(directory, "owner", "claim.json");
          const claim = JSON.parse(await readFile(path, "utf8"));
          await writeFile(path, JSON.stringify({ ...claim, token: randomUUID() }));
        }
      },
    });
    await assert.rejects(store.appendBatch([entry("first"), entry("second")]), {
      code: "commit_unknown",
    });
    assert.equal(store.frames.length, 0);
    await assert.rejects(store.close(), { code: "commit_unknown" });
    const frames = (await inspectStore(directory)).frames;
    const count =
      boundary === "journal.write.before" ? 0 : boundary === "journal.write.after" ? 1 : 2;
    assert.deepEqual(
      frames.map((frame) => frame.record.requestId),
      ["first", "second"].slice(0, count),
    );
  }
});

test("persistent journal handles fence external edits and replacements without overwriting evidence", async (t) => {
  for (const replacement of [false, true]) {
    const { directory, store } = await openFreshStore(t);
    await store.append(entry("first"));
    const path = join(directory, "journal.jsonl");
    const original = await readFile(path);
    if (replacement) await rename(path, join(directory, "original.jsonl"));
    const edited = replacement ? original : Buffer.from("user edited journal");
    await writeFile(path, edited);
    await assert.rejects(store.append(entry("second")), { code: "commit_unknown" });
    await assert.rejects(store.close(), { code: "commit_unknown" });
    assert.deepEqual(await readFile(path), edited);
    if (replacement) assert.deepEqual(await readFile(join(directory, "original.jsonl")), original);
  }
});

test("shared artifact verification ends with the journal group and checks each size", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const bytes = Buffer.from("one checkpoint");
  const artifact = await store.putArtifact(bytes);
  const requests = (prefix: string) =>
    ["first", "second"].map((key) => ({
      ...entry(prefix + key),
      artifacts: [{ ...artifact }],
    }));
  try {
    const invalid = requests("bad");
    invalid[1].artifacts[0].size++;
    await assert.rejects(store.appendBatch(invalid), { code: "conflict" });
    assert.equal(store.frames.length, 0);
    const frames = await store.appendBatch(requests("accepted"));
    assert.deepEqual(
      frames.map((frame) => frame.record.artifacts),
      [[artifact], [artifact]],
    );
    await writeFile(join(directory, "artifacts", artifact.digest), Buffer.alloc(bytes.length));
    await assert.rejects(store.appendBatch(requests("changed")), { code: "conflict" });
    assert.deepEqual(store.frames, frames);
  } finally {
    await store.close();
  }
});

test("journal checks shared chunks by size and drains siblings in failure order", async () => {
  const first = { digest: digestBytes(Buffer.from("a")), size: 1 };
  const last = { digest: digestBytes(Buffer.from("b")), size: 1 };
  const verified = new Set<string>();
  const calls: string[] = [];
  const check = async (ref: typeof first) => {
    calls.push(ref.digest);
  };
  await verifyChunkReferences([first, first], verified, check);
  await verifyChunkReferences([first, last], verified, check);
  assert.deepEqual(calls, [first.digest, last.digest]);
  await verifyChunkReferences([{ ...first, size: 2 }], verified, check);
  assert.equal(calls.length, 3);
  verified.clear();
  let drained = false;
  await assert.rejects(
    verifyChunkReferences([first, last, { ...last, size: 2 }], verified, async (ref) => {
      if (ref.size === 2) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        drained = true;
        return;
      }
      if (ref === first) await Promise.resolve();
      throw new Error(ref.digest);
    }),
    { message: first.digest },
  );
  assert(drained);
  assert.equal(verified.size, 0);
});

test("journal batches recheck shared conversation chunks after publication and repair", async (t) => {
  const { directory, store } = await openFreshStore(t);
  try {
    const publish = (length: number) =>
      storeConversation(
        Buffer.from(
          Array.from({ length }, (_, index) => JSON.stringify({ index }) + "\n").join(""),
        ),
        { kind: "pi", session: "same" },
        { put: (bytes) => store.putArtifact(bytes), read: (ref) => store.readArtifact(ref) },
      );
    const refs = [await publish(550), await publish(560)];
    const group = (prefix: string) =>
      refs.map((ref, index) => ({
        ...entry(prefix + index),
        artifacts: [ref],
      }));
    await store.appendBatch(group("original"));
    const saved = parseConversationManifest(await store.readArtifact(refs[0]));
    assert(saved);
    const [early, late] = saved.chunks.slice(1, 3).map(({ artifact }) => artifact);
    const path = (digest: string) => join(directory, "artifacts", digest);
    const a = await readFile(path(early.digest));
    const b = await readFile(path(late.digest));
    await writeFile(path(early.digest), Buffer.alloc(a.length));
    await truncate(path(late.digest));
    await assert.rejects(store.appendBatch(group("retry")), new RegExp(early.digest));
    assert.equal(store.frames.length, 2);
    await writeFile(path(early.digest), a);
    await assert.rejects(store.appendBatch(group("retry")), new RegExp(late.digest));
    assert.equal(store.frames.length, 2);
    await writeFile(path(late.digest), b);
    await store.appendBatch(group("retry"));
    assert.equal(store.frames.length, 4);
  } finally {
    await store.close();
  }
  assert.equal((await inspectStore(directory)).frames.length, 4);
});

test("journal replay verifies chunks referenced by conversation manifests", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const artifacts = {
    put: (bytes: Uint8Array) => store.putArtifact(bytes),
    read: (ref: { digest: string; size: number }) => store.readArtifact(ref),
  };
  const artifact = await storeConversation(
    Buffer.from(
      Array.from({ length: 300 }, (_, index) => JSON.stringify({ index }) + "\n").join(""),
    ),
    {
      kind: "assignment",
      ref: { run: "storage-run", worker: "base", assignment: 1 },
      session: "session",
      fromEntry: null,
      throughEntry: "last",
    },
    artifacts,
  );
  await store.append({ ...entry(), artifacts: [artifact] });
  const saved = parseConversationManifest(await artifacts.read(artifact));
  assert(saved);
  const chunk = saved.chunks[1].artifact;
  const path = join(directory, "artifacts", chunk.digest);
  const original = await readFile(path);
  await writeFile(path, Buffer.alloc(original.length));
  await assert.rejects(
    store.appendBatch(
      ["one", "two"].map((id) => ({
        ...entry(id),
        artifacts: [artifact],
      })),
    ),
    { code: "conflict" },
  );
  assert.equal(store.frames.length, 1);
  await writeFile(path, original);
  await store.close();
  await rm(join(directory, "artifacts", saved.chunks[1].artifact.digest));
  await assert.rejects(inspectStore(directory), /Corrupt committed journal frame/);
});

for (const fail of [false, true]) {
  test(
    "distinct artifact publications drain every sync before acknowledging or closing (failure=" +
      fail +
      ")",
    { timeout: 8000 },
    async (t) => {
      const directory = await temporaryStore(t);
      let release = () => {};
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = () => {};
      const concurrent = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let calls = 0;
      let directories = 0;
      const store = await DurableStore.open({
        directory,
        manifest: manifest(directory),
        async fault(point) {
          if (point === "artifact.sync.before") {
            if (++calls === 1) await barrier;
            else {
              reached();
              if (fail) throw new Error("Interrupted second publication");
            }
          }
          if (point === "artifact.directory-sync.after") directories++;
        },
      });
      let completed = false;
      const first = Buffer.from("first");
      const second = Buffer.from("second");
      const writes = Promise.allSettled([
        store.putArtifact(first),
        store.putArtifact(second),
        store.close(),
      ]).then((results) => {
        completed = true;
        return results;
      });
      first.fill(0);
      second.fill(1);
      await concurrent;
      try {
        assert.equal(completed, false);
        assert.equal(calls, 2);
      } finally {
        release();
      }
      const results = await writes;
      assert.equal(directories, fail ? 1 : 2);
      const inspection = await inspectStore(directory);
      if (fail) {
        for (const result of results) {
          assert(result.status === "rejected");
          assert.equal(result.reason.code, "commit_unknown");
        }
        assert(inspection.owner);
      } else {
        assert(results.every((result) => result.status === "fulfilled"));
        assert.equal(inspection.owner, undefined);
        for (const value of ["first", "second"]) {
          const expected = Buffer.from(value);
          assert.deepEqual(
            await readFile(join(directory, "artifacts", digestBytes(expected))),
            expected,
          );
        }
      }
    },
  );
}

test("a late sync failure fences the entire publication group and later puts", async (t) => {
  const directory = await temporaryStore(t);
  let started = 0;
  let synced = 0;
  const store = await DurableStore.open({
    directory,
    manifest: manifest(directory),
    fault(point) {
      if (point === "artifact.sync.before" && ++started === 32)
        throw new Error("Interrupted final publication");
      if (point === "artifact.directory-sync.after") synced++;
    },
  });
  const writes = Array.from({ length: 33 }, (_, i) => store.putArtifact(Buffer.from("entry-" + i)));
  for (const result of await Promise.allSettled([...writes, store.close()])) {
    assert(result.status === "rejected");
    assert.equal(result.reason.code, "commit_unknown");
  }
  assert.equal(started, 32);
  assert.equal(synced, 31);
  assert((await inspectStore(directory)).owner);
});

test("a large standalone artifact does not pull a later publication into its failure", async (t) => {
  const directory = await temporaryStore(t);
  let started = 0;
  const store = await DurableStore.open({
    directory,
    manifest: manifest(directory),
    fault(point) {
      if (point === "artifact.sync.before" && ++started === 2)
        throw new Error("Interrupted second publication");
    },
  });
  const bytes = Buffer.alloc(8 * 1024 * 1024, 42);
  const first = store.putArtifact(bytes);
  const second = store.putArtifact(Buffer.from("second"));
  const failed = assert.rejects(second, { code: "commit_unknown" });
  const ref = await first;
  await failed;
  assert.equal(ref.digest, digestBytes(bytes));
  assert.deepEqual(await store.readArtifact(ref), bytes);
  await assert.rejects(store.close(), { code: "commit_unknown" });
});

test("request identity and replay use the durable records across a checkpoint and a tail", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const capacity = (requestId: string, maxConcurrent: number) => {
    const transition = { kind: "capacity_changed" as const, maxConcurrent };
    return { requestId, payloadDigest: digestValue(requestId), transition };
  };
  const first = capacity("__proto__", 2);
  const second = capacity("tail", 3);
  try {
    assert.equal(store.requestIdentity(first.requestId), undefined);
    await store.append(first);
    await store.checkpoint(store.restore().state);
    const returned = await store.append(second);
    returned.record.transition = first.transition;
    assert.deepEqual(store.requestIdentity(second.requestId), {
      payloadDigest: second.payloadDigest,
      transitionDigest: digestValue(second.transition),
    });
  } finally {
    await store.close();
  }
  const reopened = await DurableStore.open({ directory });
  try {
    const restored = reopened.restore();
    assert.equal(restored.checkpointRevision, 1);
    assert.equal(restored.state.revision, 2);
    assert.equal(restored.state.maxConcurrent, 3);
    restored.state.maxConcurrent = 100;
    assert.equal(reopened.replayState?.maxConcurrent, 2);
    assert.equal(reopened.restore().state.maxConcurrent, 3);
    for (const input of [first, second]) {
      const identity = reopened.requestIdentity(input.requestId);
      assert(identity);
      identity.transitionDigest = "edited";
      assert.equal(
        reopened.requestIdentity(input.requestId)?.transitionDigest,
        digestValue(input.transition),
      );
      await assert.rejects(
        reopened.append({ ...input, transition: { kind: "capacity_changed", maxConcurrent: 4 } }),
        /different content/,
      );
      assert.deepEqual((await reopened.append(input)).record.transition, input.transition);
    }
    assert.equal(reopened.frames.length, 2);
  } finally {
    await reopened.close();
  }
});

test("journal inspection preserves split Unicode frames, byte offsets and oversized tails", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const block = 1024 * 1024;
  const first = await store.append(entry("🪅" + "a".repeat(2 * block)));
  const second = await store.append(entry("second"));
  await store.close();
  const path = join(directory, "journal.jsonl");
  const original = await readFile(path);
  // Place two bytes of the four-byte character on each side of the first split.
  const padding = Buffer.alloc(block - original.indexOf("🪅") - 2, 32);
  const committed = Buffer.concat([padding, original]);
  const tail = Buffer.from('{"partial":"' + "あ".repeat(block));
  await writeFile(path, Buffer.concat([committed, tail]));
  const saved = await inspectStore(directory);
  assert.deepEqual(saved.frames, [first, second]);
  assert.deepEqual(saved.tail, tail);
  await appendFile(path, "\n");
  await assert.rejects(inspectStore(directory), new RegExp(`frame at byte ${committed.length};`));
  const split = block - (committed.length % block) + block - 8;
  await writeFile(
    path,
    Buffer.concat([committed, Buffer.alloc(split, 32), Buffer.from('"pinata.commit.v1"')]),
  );
  await assert.rejects(inspectStore(directory), /commit marker/);
});

test("earlier missing conversation chunks take precedence over later broken references and frames", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const path = join(directory, "journal.jsonl");
  await store.append(entry("é"));
  const offset = (await readFile(path)).length;
  const manifestRef = await storeConversation(
    Buffer.from(
      Array.from({ length: 260 }, (_, index) => JSON.stringify({ index }) + "\n").join(""),
    ),
    {
      kind: "assignment",
      ref: { run: "storage-run", worker: "base", assignment: 1 },
      session: "session",
      fromEntry: null,
      throughEntry: "last",
    },
    { put: (bytes) => store.putArtifact(bytes), read: (ref) => store.readArtifact(ref) },
  );
  const conversation = parseConversationManifest(await store.readArtifact(manifestRef));
  assert(conversation);
  const last = await store.putArtifact(Buffer.from("unrelated"));
  await store.append({ ...entry("earlier"), artifacts: [manifestRef] });
  await store.append({ ...entry("later"), artifacts: [last] });
  await store.close();
  const chunk = conversation.chunks[1].artifact;
  await rm(join(directory, "artifacts", chunk.digest));
  await rm(join(directory, "artifacts", last.digest));
  await appendFile(path, "invalid\n");
  await assert.rejects(inspectStore(directory), (error: unknown) => {
    assert(error instanceof Error && error.cause instanceof Error);
    assert.match(error.message, new RegExp(`frame at byte ${offset};`));
    assert.match(error.cause.message, new RegExp(chunk.digest));
    return true;
  });
});

test("snapshot copies preserve aliases and detach nested response edits between publications", () => {
  const snapshots = new StateSnapshots();
  const state = initialState("storage-run");
  const effect = entry().transition.effect;
  state.effects[effect.id] = { effect, status: "completed" };
  const config = { digest: "a".repeat(64), size: 0 };
  state.config = config;
  state.attempts.first = {
    attempt: { id: "first", ref: effect.ref, ordinal: 1, backend: "in-process", ownerEpoch: "one" },
    enrollmentEvidence: [config],
    usageObservations: [],
    responses: { ["__proto__"]: "started" },
  };
  const first = snapshots.capture(state);
  assert.deepEqual(first, state);
  const attempt = first.attempts.first;
  assert.equal(attempt.attempt.ref, first.effects[effect.id].effect.ref);
  assert.notEqual(attempt.attempt.ref, effect.ref);
  assert.equal(attempt.enrollmentEvidence[0], first.config);
  assert.notEqual(first.config, config);
  assert.throws(() => attempt.enrollmentEvidence.push(config), TypeError);
  assert.throws(() => (attempt.responses["__proto__"] = "completed"), TypeError);
  assert.throws(() => (attempt.attempt.ref.worker = "changed"), TypeError);

  state.attempts.first.responses["__proto__"] = "completed";
  state.attempts.first = { ...state.attempts.first };
  state.latest.base = 2;
  const next = snapshots.capture(state);
  assert.deepEqual(next, state);
  assert.equal(next.effects[effect.id], first.effects[effect.id]);
  assert.equal(next.attempts.first.responses["__proto__"], "completed");
  assert.equal(attempt.responses["__proto__"], "started");
  assert.deepEqual(first.latest, {});
});

test("incremental checkpoints preserve validated v1 bytes across changed, shared and reordered rows", () => {
  const encoder = new CheckpointEncoder();
  const snapshots = new StateSnapshots();
  const state = initialState("run");
  const effect = { effect: entry().transition.effect, status: "intent" as const };
  state.effects = {
    ['end"🪅']: effect,
    "10": effect,
    ["__proto__"]: effect,
    "2": effect,
    constructor: effect,
  };
  const header = {
    schemaVersion: 1 as const,
    revision: 0,
    digest: "",
    projection: "core" as const,
  };
  for (let index = 0; index < 8; index++) {
    state.effects.change = { ...effect, detail: "é " + index };
    if (index === 4) delete state.effects["2"];
    const snapshot = snapshots.capture(state);
    assert(Object.hasOwn(snapshot.effects, "__proto__"));
    const expected = Buffer.from(
      JSON.stringify({ ...header, snapshot: coreStateSchema.parse(state) }),
    );
    const saved = encoder.capture(snapshot);
    const bytes = saved.encode(header);
    assert.deepEqual(bytes, expected);
    bytes.fill(0);
    assert.deepEqual(saved.encode(header), expected);
  }
  const changed = { ...effect, detail: "bad" };
  Object.assign(changed, { status: "invalid" });
  state.effects.change = changed;
  assert.throws(() => encoder.capture(snapshots.capture(state)));
});

test("sliced checkpoints yield between batches and keep exact v1 bytes after edits", async (t) => {
  const encoder = new CheckpointEncoder();
  const snapshots = new StateSnapshots();
  const state = initialState("storage-run");
  const header = {
    schemaVersion: 1 as const,
    revision: 0,
    digest: "",
    projection: "core" as const,
  };
  for (let index = 0; index < 257; index++) {
    state.effects[`key-"${index}🪅`] = {
      effect: entry().transition.effect,
      status: "intent",
      detail: "é" + index,
    };
  }
  const shared = state.effects['key-"63🪅'];
  state.effects["3"] = shared;
  state.effects["constructor"] = shared;
  Object.defineProperty(state.effects, "__proto__", { value: shared, enumerable: true });
  const first = snapshots.capture(state);
  const expected = Buffer.from(
    JSON.stringify({ ...header, snapshot: coreStateSchema.parse(first) }),
  );
  // Force every slice to reach its time limit without a timing assertion.
  let clock = 0;
  const now = t.mock.method(performance, "now", () => (clock += 10));
  let yielded = false;
  const turn = setImmediate(() => {
    yielded = true;
  });
  try {
    const pending = encoder.captureForWrite(first);
    state.effects["3"] = { ...shared, status: "completed" };
    delete state.effects['key-"128🪅'];
    const saved = await pending;
    assert(yielded);
    assert.deepEqual(saved.encode(header), expected);
    const changed = snapshots.capture(state);
    const next = await encoder.captureForWrite(changed);
    assert.deepEqual(
      next.encode(header),
      Buffer.from(JSON.stringify({ ...header, snapshot: coreStateSchema.parse(state) })),
    );
    assert.deepEqual(saved.encode(header), expected);
    const bad = { ...shared };
    Object.assign(bad, { status: "invalid" });
    state.effects.last = bad;
    await assert.rejects(encoder.captureForWrite(snapshots.capture(state)), /status/);
  } finally {
    clearImmediate(turn);
    now.mock.restore();
  }
});

test("a new projection owner cannot inherit proof for a changed row", async () => {
  const encoder = new CheckpointEncoder();
  const header = {
    schemaVersion: 1 as const,
    revision: 0,
    digest: "",
    projection: "core" as const,
  };
  const state = initialState("storage-run");
  state.effects.shared = { effect: entry().transition.effect, status: "intent" };
  const first = await encoder.captureForWrite(state, new StateSnapshots(state));
  const original = first.encode(header);

  state.effects.shared.status = "completed";
  const next = await encoder.captureForWrite(state, new StateSnapshots(state));
  assert.deepEqual(next.encode(header), encoder.capture(state).encode(header));
  assert.notDeepEqual(next.encode(header), original);
  assert.deepEqual(first.encode(header), original);
  Object.assign(state.effects.shared, { status: "invalid" });
  await assert.rejects(encoder.captureForWrite(state, new StateSnapshots(state)), {
    name: "ZodError",
  });
});

test("checkpoint vectors finish short writes and preserve the old file on a failed retry", async (t) => {
  const directory = await temporaryStore(t);
  const path = join(directory, "latest.json");
  const state = initialState("storage-run");
  for (let i = 0; i < 4100; i++) state.latest[`id-${i}🪅`] = i + 1;
  const header = {
    schemaVersion: 1 as const,
    revision: 0,
    digest: "",
    projection: "core" as const,
  };
  const expected = () =>
    Buffer.from(JSON.stringify({ ...header, snapshot: coreStateSchema.parse(state) }));
  const encoder = new CheckpointEncoder();
  const snapshots = new StateSnapshots();
  const first = await encoder.captureForWrite(snapshots.capture(state));
  const original = expected();
  const handle = await open(path, "w");
  const prototype: FileHandle = Object.getPrototypeOf(handle);
  await handle.close();
  const write = prototype.writev;
  let fail = false;
  let calls = 0;
  t.mock.method(prototype, "writev", async function (this: FileHandle, blocks: Buffer[]) {
    if (++calls === 1) return { bytesWritten: 0, buffers: blocks };
    const result = await write.call(this, [blocks[0], blocks[1].subarray(0, 1)]);
    if (fail) throw Object.assign(new Error("partial checkpoint"), { code: "EIO" });
    return result;
  });

  await first.publish(header, path);
  assert(calls >= 2);
  assert.deepEqual(await readFile(path), original);
  state.latest["id-63🪅"]++;
  state.latest["id-64🪅"]++;
  state.latest["id-4099🪅"]++;
  const next = await encoder.captureForWrite(snapshots.capture(state));
  fail = true;
  await assert.rejects(next.publish(header, path), /partial checkpoint/);
  assert.deepEqual(await readFile(path), original);
  fail = false;
  await assert.rejects(
    next.publish(header, path, (point) => {
      if (point === "checkpoint.sync.before") throw new Error("checkpoint sync");
    }),
    /checkpoint sync/,
  );
  assert.deepEqual(await readFile(path), original);
  next.encode(header).fill(0);
  await next.publish(header, path);
  assert.deepEqual(await readFile(path), expected());
  assert.deepEqual(first.encode(header), original);
  state.latest.invalid = 0;
  await assert.rejects(encoder.captureForWrite(snapshots.capture(state)), { name: "ZodError" });
  delete state.latest.invalid;
  state.latest["2"] = 3;
  assert.deepEqual(encoder.capture(snapshots.capture(state)).encode(header), expected());
  Object.assign(state, { latest: [] });
  assert.throws(() => encoder.capture(snapshots.capture(state)), { name: "ZodError" });
});

test("a checkpoint cannot mix rows from two publications across a yield", async (t) => {
  const state = initialState("storage-run");
  state.effects.original = { effect: entry().transition.effect, status: "intent" };
  const snapshots = new StateSnapshots();
  const change = { kind: "capacity_changed" as const, maxConcurrent: 3 };
  snapshots.published(state, change);
  const encoder = new CheckpointEncoder();
  let clock = 0;
  const now = t.mock.method(performance, "now", () => (clock += 10));
  try {
    const pending = encoder.captureForWrite(state, snapshots);
    const later = { ...state, revision: 1, maxConcurrent: 3 };
    snapshots.published(later, change);
    await assert.rejects(pending, { code: "conflict" });
    await assert.rejects(encoder.captureForWrite(state, snapshots), { code: "conflict" });
    const saved = await encoder.captureForWrite(later, snapshots);
    const header = { schemaVersion: 1 as const, revision: 1, digest: digestValue(change) };
    assert.deepEqual(saved.encode(header), encoder.capture(later).encode(header));
  } finally {
    now.mock.restore();
  }
});

test("recovery checks the owner's claim after yielding during tail replay", async (t) => {
  const { directory, store: writer } = await openFreshStore(t);
  const requests = Array.from({ length: 129 }, (_, i) => {
    const transition = { kind: "capacity_changed" as const, maxConcurrent: i + 1 };
    return { requestId: "change-" + i, payloadDigest: digestValue(transition), transition };
  });
  await writer.appendBatch(requests);
  await writer.close();
  const store = await DurableStore.open({ directory });
  const path = join(directory, "owner", "claim.json");
  const original = await readFile(path);
  const claim = await retainedOwner(directory);
  const replacement = JSON.stringify({ ...claim, token: randomUUID() });
  let clock = 0;
  const now = t.mock.method(performance, "now", () => (clock += 10));
  const turn = setImmediate(() => writeFileSync(path, replacement));
  try {
    await assert.rejects(store.resume(), { code: "owner_unconfirmed" });
    assert.equal(await readFile(path, "utf8"), replacement);
    assert.deepEqual(
      store.frames.map((frame) => frame.record.requestId),
      requests.map((r) => r.requestId),
    );
  } finally {
    clearImmediate(turn);
    now.mock.restore();
    await writeFile(path, original);
    await store.close();
  }
});

test("the writer checks its claim after cooperative encoding before replacing the projection", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const path = join(directory, "owner", "claim.json");
  const original = await readFile(path);
  const claim = await retainedOwner(directory);
  const capture = CheckpointEncoder.prototype.captureForWrite;
  const swap = t.mock.method(
    CheckpointEncoder.prototype,
    "captureForWrite",
    async function (this: CheckpointEncoder, state: ReturnType<typeof initialState>) {
      const encoded = await capture.call(this, state);
      await writeFile(path, JSON.stringify({ ...claim, token: randomUUID() }));
      return encoded;
    },
  );
  try {
    const state = new StateSnapshots().capture(initialState("storage-run"));
    await assert.rejects(store.checkpoint(state), { code: "owner_unconfirmed" });
    await assert.rejects(readFile(join(directory, "checkpoints", "latest.json")), {
      code: "ENOENT",
    });
  } finally {
    swap.mock.restore();
    await writeFile(path, original);
    await store.close();
  }
});

test("checkpoint caching never trusts mutable input or a shallow freeze", () => {
  const encoder = new CheckpointEncoder();
  const state = initialState("run");
  state.effects.original = { effect: entry().transition.effect, status: "intent" };
  const header = {
    schemaVersion: 1 as const,
    revision: 0,
    digest: "",
    projection: "core" as const,
  };
  const source = Object.freeze(state);
  const snapshot = encoder.capture(source);
  const expected = Buffer.from(
    JSON.stringify({ ...header, snapshot: coreStateSchema.parse(source) }),
  );
  state.effects.original.status = "failed";
  assert.deepEqual(snapshot.encode(header), expected);
  assert.notDeepEqual(encoder.capture(source).encode(header), expected);
  Object.assign(state.effects.original, { status: "invalid" });
  assert.throws(() => encoder.capture(source));
});

test("every byte cut of a grouped journal preserves its complete prefix and exact tail", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const entries = [entry("first-🪅"), entry("second-あ")];
  const frames = await store.appendBatch(entries);
  await store.close();
  const path = join(directory, "journal.jsonl");
  const bytes = await readFile(path);
  const lines = frames.map((frame) => Buffer.from(JSON.stringify(frame) + "\n"));
  assert.deepEqual(bytes, Buffer.concat(lines));
  for (let cut = bytes.length; cut >= 0; cut--) {
    await truncate(path, cut);
    const complete = cut === bytes.length ? 2 : cut >= lines[0].length ? 1 : 0;
    const start = complete === 2 ? bytes.length : complete * lines[0].length;
    const tail = bytes.subarray(start, cut);
    if (tail.includes('"pinata.commit.v1"')) {
      await assert.rejects(inspectStore(directory), /commit marker/);
      continue;
    }
    const saved = await inspectStore(directory);
    assert.deepEqual(saved.frames, frames.slice(0, complete));
    assert.deepEqual(saved.tail, tail);
  }
});

test("a failed combined journal write fences the writer before any acknowledgment", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const path = join(directory, "journal.jsonl");
  const file = await open(path, "r");
  const prototype = Object.getPrototypeOf(file);
  await file.close();
  const write = t.mock.method(
    prototype,
    "writeFile",
    async function (this: FileHandle, bytes: Buffer) {
      const first = bytes.indexOf(10) + 1;
      await this.write(bytes.subarray(0, first + 8));
      throw Object.assign(new Error("short journal write"), { code: "EIO" });
    },
  );
  try {
    await assert.rejects(store.appendBatch([entry("first"), entry("second")]), {
      code: "commit_unknown",
    });
  } finally {
    write.mock.restore();
  }
  assert.equal(store.frames.length, 0);
  await assert.rejects(store.append(entry("third")), { code: "commit_unknown" });
  await assert.rejects(store.close(), { code: "commit_unknown" });
  const saved = await inspectStore(directory);
  assert(saved.owner);
  assert.deepEqual(
    saved.frames.map((frame) => frame.record.requestId),
    ["first"],
  );
  assert.deepEqual(saved.tail, Buffer.from('{"record'));
});

test("a committed transition cannot expose a mutable journal row", async (t) => {
  const { store } = await openFreshStore(t);
  try {
    const input = entry();
    Object.freeze(input.transition);
    const appended = await store.append(input);
    const read = store.committedTransition(1);
    assert.equal(read.digest, appended.digest);
    assert.deepEqual(read.transition, appended.record.transition);
    assert(read.transition.kind === "effect_intent");
    const ref = read.transition.effect.ref;
    assert.throws(() => {
      ref.assignment = 9;
    }, TypeError);
    input.transition.effect.ref.assignment = 7;
    const [copy] = store.framesSince(0);
    assert(copy.record.transition.kind === "effect_intent");
    copy.record.transition.effect.ref.assignment = 3;
    assert.equal(ref.assignment, 1);
    assert.deepEqual(store.frames, [appended]);
    assert.equal(store.committedTransition(1).transition, read.transition);
  } finally {
    await store.close();
  }
});

test("shared journal inputs retain only a validated and deeply frozen transition", async (t) => {
  const { directory, store } = await openFreshStore(t);
  const shared = { shareTransitions: true };
  try {
    const input = entry();
    const artifact = await store.putArtifact(Buffer.from("evidence"));
    const raw = { ...input.transition, effect: { ...input.transition.effect, input: artifact } };
    const transition = validatedTransition(raw);
    assert(transition.kind === "effect_intent");
    assert(isValidatedTransition(transition));
    assert(!isValidatedTransition(Object.freeze(structuredClone(transition))));
    assert(Object.isFrozen(transition.effect.ref));
    assert(Object.isFrozen(transition.effect.input));
    raw.effect.ref.assignment = 3;
    assert.equal(transition.effect.ref.assignment, 1);
    const request = { ...input, transition };
    await assert.rejects(store.appendBatch([request], shared), /Missing referenced artifact/);
    await assert.rejects(
      store.appendBatch([{ ...request, artifacts: [artifact, { ...artifact, size: 0 }] }], shared),
      /Conflicting sizes/,
    );
    const receipt = {
      status: "accepted",
      requestId: input.requestId,
      revision: 2,
      assignments: [],
      resolved: [],
    };
    const mismatched = validatedTransition({
      kind: "control_accepted",
      requestId: input.requestId,
      payloadDigest: input.payloadDigest,
      receipt,
      action: { kind: "background" },
    });
    await assert.rejects(
      store.appendBatch([{ ...request, transition: mismatched }], shared),
      /receipt and journal identity disagree/,
    );
    const invalid = entry();
    Object.freeze(invalid.transition);
    invalid.transition.effect.ref.assignment = 0;
    await assert.rejects(store.appendBatch([invalid], shared), /assignment/);
    assert.equal(store.frames.length, 0);
    const submitted = { ...request, artifacts: [artifact] };
    const pending = store.appendBatch([submitted], shared);
    submitted.artifacts.length = 0;
    const [frame] = await pending;
    assert.equal(frame.record.transition, transition);
    frame.record.artifacts[0].size = 1;
    assert.deepEqual(store.frames[0].record.artifacts, [artifact]);
    const [retry] = await store.appendBatch([{ ...request, artifacts: [artifact] }]);
    assert.deepEqual(retry, store.frames[0]);
    assert(retry.record.transition.kind === "effect_intent");
    retry.record.transition.effect.ref.assignment = 9;
    assert.deepEqual(store.frames[0].record.transition, transition);
    await assert.rejects(
      store.appendBatch([{ ...request, transition: validatedTransition(raw) }], shared),
      /different content/,
    );
  } finally {
    await store.close();
  }
  const inspection = await inspectStore(directory);
  assert.equal(inspection.frames.length, 1);
  assert.equal(inspection.tail.length, 0);
  assert(!inspection.owner);
});
