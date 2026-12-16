import assert from "node:assert/strict";
import { open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  decodeApplicationJournal,
  encodeApplicationJournal,
} from "../../engine/application/journal.ts";
import type { ApplicationStore } from "../../engine/application/index.ts";
import { applicationJournalSchema } from "../../engine/contracts/application.ts";
import { canonicalJson } from "../../engine/contracts/digest.ts";
import { finishReplay } from "../../engine/storage/replay.ts";
import { applicationFixture } from "./rewrite-application-fixture.ts";

async function history(t: TestContext) {
  const fixture = await applicationFixture();
  t.after(async () => {
    await fixture.store.close();
    await rm(fixture.directory, { recursive: true, force: true });
  });
  const snapshot = await fixture.snapshot(1, [
    { path: "file.txt", content: 'new },{"afterCursors":\n' },
    fixture.baseline[1],
  ]);
  const applied = await fixture.store.apply({ snapshot });
  await fixture.store.rollback(applied.operationId);
  const template = await fixture.store.inspect();
  const journal = { ...template, operations: template.operations.slice(0, 0) };
  for (let i = 0; i < 64; i++) {
    const [apply, rollback] = structuredClone(template.operations);
    apply.id = "apply-" + i;
    apply.lease.operationId = apply.id;
    rollback.id = "rollback-" + i;
    rollback.lease.operationId = rollback.id;
    rollback.rollbackOf = apply.id;
    for (const cursor of Object.values(apply.afterCursors)) cursor.operationId = apply.id;
    for (const cursor of Object.values(rollback.beforeCursors)) cursor.operationId = apply.id;
    journal.operations.push(apply, rollback);
  }
  journal.revision *= 64;
  const path = join(fixture.store.directory, "journal.json");
  const encoded = Buffer.from(canonicalJson(journal));
  await writeFile(path, encoded);
  return { fixture, snapshot, journal, path, encoded };
}

test("large application journals preserve exact bytes, alternate encodings and error paths", async (t) => {
  const { journal, encoded } = await history(t);
  const steps = decodeApplicationJournal(encoded);
  assert.equal(steps.next().done, false);
  const decoded = await finishReplay(steps);
  assert.deepEqual(decoded, journal);
  const initial = await finishReplay(encodeApplicationJournal(decoded));
  assert(Array.isArray(initial.bytes));
  assert.deepEqual(Buffer.concat(initial.bytes), encoded);
  assert(initial.history);
  const last = decoded.operations.at(-1);
  assert(last);
  const updated = {
    ...decoded,
    revision: decoded.revision + 1,
    operations: [...decoded.operations.slice(0, -1), { ...last }],
  };
  const result = await finishReplay(encodeApplicationJournal(updated, initial.history));
  assert(Array.isArray(result.bytes));
  assert.deepEqual(Buffer.concat(result.bytes), Buffer.from(canonicalJson(updated)));
  await assert.rejects(
    finishReplay(encodeApplicationJournal(structuredClone(updated), initial.history)),
    /history changed/,
  );

  const wire = encoded.toString("utf8");
  for (const text of [
    JSON.stringify(journal, null, 1),
    wire.replace('],"revision":', '],"operations":[],"revision":'),
    wire.replace('],"revision":', '],"revision":42,"operations":[],"revision":'),
    wire.replace('"operations":[', '"operations":[],"operations":['),
    wire.replace(',"schemaVersion":1', ',"schemaVersion":1,"schemaVersion":1'),
    wire.replace('"mode":"delivery",', ""),
  ]) {
    assert.deepEqual(
      await finishReplay(decodeApplicationJournal(Buffer.from(text))),
      applicationJournalSchema.parse(JSON.parse(text)),
    );
  }
  const malformed = wire.replace('},{"afterCursors":', '},,{"afterCursors":');
  assert.notEqual(malformed, wire);
  await assert.rejects(finishReplay(decodeApplicationJournal(Buffer.from(malformed))), SyntaxError);
  const bad = structuredClone(journal);
  Object.assign(bad.operations[100], { extra: true });
  await assert.rejects(finishReplay(decodeApplicationJournal(Buffer.from(canonicalJson(bad)))), {
    code: "context_unavailable",
  });
});

test("journal blocks match canonical bytes across both workspace sources and legacy keys", async (t) => {
  const { fixture, path } = await history(t);
  const worktree = await fixture.worktree();
  await writeFile(join(worktree.path, "file.txt"), "another change\n");
  const result = await fixture.store.applyWorktree({
    ref: { run: "application-fixture", worker: "worker", assignment: 1 },
    worktree,
  });
  await fixture.store.rollback(result.operationId);
  const journal = await fixture.store.inspect();
  assert.equal(await readFile(path, "utf8"), canonicalJson(journal));
  const applied = journal.operations.at(-2);
  assert(applied?.worktree && applied.tree);
  const cursor = Object.values(applied.afterCursors)[0];

  // Exercise serialization separately from the reader's authority checks.
  applied.mode = "input";
  applied.repository.branch = null;
  applied.changes.push({
    path: 'odd/"x\n🍬\ud800',
    before: null,
    after: { blob: { digest: "a".repeat(64), size: -0 }, mode: "100755" },
  });
  for (const keys of [
    ['["second","worker"]', '["first","worker"]'],
    ["2", "11", "constructor", "__proto__"],
  ]) {
    applied.beforeCursors = Object.fromEntries(keys.map((key) => [key, cursor]));
    const { bytes } = await finishReplay(encodeApplicationJournal(journal));
    assert(Array.isArray(bytes));
    assert.equal(Buffer.concat(bytes).toString(), canonicalJson(journal));
  }
});

async function filePrototype(path: string): Promise<FileHandle> {
  const file = await open(path);
  try {
    return Object.getPrototypeOf(file);
  } finally {
    await file.close();
  }
}

test("short vector writes finish the exact journal from the first missing byte", async (t) => {
  const { fixture, snapshot, path, journal } = await history(t);
  const prototype = await filePrototype(path);
  const write = prototype.writev;
  let calls = 0;
  t.mock.method(prototype, "writev", async function (this: FileHandle, blocks: Buffer[]) {
    assert(blocks.length > 1);
    const lengths = [0, blocks[0].length, blocks[0].length + 7, blocks[0].length - 1];
    const length = lengths[calls++];
    if (!length) return { bytesWritten: 0, buffers: blocks };
    return write.call(this, [Buffer.concat(blocks).subarray(0, length)]);
  });
  const applied = await fixture.store.apply({ snapshot });
  for (const phase of ["applied", "rolled_back"]) {
    if (phase === "rolled_back") await fixture.store.rollback(applied.operationId);
    const current = await fixture.store.inspect();
    assert.equal(current.operations.at(-1)?.phase, phase);
    assert.deepEqual(current.operations.slice(0, journal.operations.length), journal.operations);
    assert.equal(await readFile(path, "utf8"), canonicalJson(current));
  }
  assert.equal(calls, 4);
});

for (const interruption of [
  "partial",
  "intent.sync.before",
  "intent.sync.after",
  "terminal.sync.after",
]) {
  test(`a large journal recovers after ${interruption} during staged publication`, async (t) => {
    const { fixture, snapshot, journal, encoded, path } = await history(t);
    const target = join(fixture.root, "file.txt");
    await fixture.store.close();
    const owner = await fixture.reopen((point) => {
      if (point === "application.journal." + interruption) throw new Error("Sync failed");
    });
    try {
      if (interruption === "partial") {
        const prototype = await filePrototype(path);
        const write = prototype.writev;
        t.mock.method(
          prototype,
          "writev",
          async function (this: FileHandle, blocks: Buffer[]) {
            await write.call(this, blocks.slice(0, 2));
            throw new Error("Partial write");
          },
          { times: 1 },
        );
      }
      await assert.rejects(
        owner.apply({ snapshot }),
        interruption === "partial" ? /Partial write/ : /Sync failed/,
      );
    } finally {
      await owner.close();
    }
    const recovery = await fixture.reopen();
    try {
      const pending = interruption === "terminal.sync.after";
      if (pending) assert.equal((await recovery.inspect()).operations.at(-1)?.phase, "pending");
      else assert.deepEqual(await readFile(path), encoded);
      assert.equal(await readFile(target, "utf8"), pending ? 'new },{"afterCursors":\n' : "base\n");
      const receipt = await recovery.reconcile();
      if (pending) assert.equal(receipt?.status, "applied");
      else assert.equal(receipt, null);
      const applied = receipt ?? (await recovery.apply({ snapshot }));
      await recovery.rollback(applied.operationId);
      const current = await recovery.inspect();
      assert.deepEqual(current.operations.slice(0, journal.operations.length), journal.operations);
      assert.deepEqual(current.cursors, journal.cursors);
      assert.equal(await readFile(path, "utf8"), canonicalJson(current));
      assert.equal(await readFile(target, "utf8"), "base\n");
    } finally {
      await recovery.close();
    }
  });
}

test("each journal inspection checks retained bytes, repeated sizes and rollback authority anew", async (t) => {
  const { fixture, journal, path, encoded } = await history(t);
  const view = await fixture.store.inspect();
  assert.deepEqual(view, journal);
  view.operations[0].changes[0].path = "other.txt";
  assert.deepEqual(await fixture.store.inspect(), journal);
  const last = journal.operations.at(-1);
  const before = last?.changes[0].before;
  assert(last && before);
  before.blob.size++;
  await writeFile(path, canonicalJson(journal));
  await assert.rejects(fixture.store.inspect(), /artifact is corrupt/);
  before.blob.size--;
  last.rollbackOf = "missing";
  await writeFile(path, canonicalJson(journal));
  await assert.rejects(fixture.store.inspect(), /original application/);
  last.id = journal.operations[0].id;
  last.lease.operationId = last.id;
  await writeFile(path, canonicalJson(journal));
  await assert.rejects(fixture.store.inspect(), /inconsistent authority/);
  await writeFile(path, encoded);
  const retained = join(fixture.store.directory, "artifacts", before.blob.digest);
  const bytes = await readFile(retained);
  await writeFile(retained, Buffer.alloc(bytes.length));
  await assert.rejects(fixture.store.inspect(), /artifact is corrupt/);
  await writeFile(retained, bytes);
  assert.deepEqual(
    await fixture.store.inspect(),
    applicationJournalSchema.parse(JSON.parse(encoded.toString())),
  );
});

test("checkout journal comparisons preserve numeric equality and check both directions", async (t) => {
  const { fixture, journal, path } = await history(t);
  const [apply, rollback] = journal.operations;
  assert(apply.snapshot && rollback.snapshot);
  apply.snapshot.size = rollback.snapshot.size = 0;
  const encoded = canonicalJson(journal).replace('"size":0', '"size":-0');
  await writeFile(path, encoded);
  const view = await fixture.store.inspect();
  assert(Object.is(view.operations[0].snapshot?.size, -0));
  assert.equal(canonicalJson(view), canonicalJson(journal));

  const changed = rollback.changes[0];
  const { before, after } = changed;
  assert(before && after);
  for (const alteration of [
    { path: "unrelated.txt" },
    { before: null },
    { after: null },
    { before: { ...before, mode: "100755" } },
    { after: { ...after, mode: "100755" } },
    { before: after, after: before },
  ] as const) {
    rollback.changes = [{ ...changed, ...alteration }];
    await writeFile(path, canonicalJson(journal));
    await assert.rejects(fixture.store.inspect(), /original application/);
  }
  rollback.changes = [];
  await writeFile(path, canonicalJson(journal));
  await assert.rejects(fixture.store.inspect(), /original application/);
  rollback.changes = [changed];
  const cursor = Object.values(rollback.beforeCursors)[0];
  cursor.ref.assignment++;
  await writeFile(path, canonicalJson(journal));
  await assert.rejects(fixture.store.inspect(), /inconsistent authority/);
});

test(
  "a long checkout journal survives interruptions before and after file replacement",
  { timeout: 30000 },
  async (t) => {
    const { fixture, snapshot, journal, path } = await history(t);
    const target = join(fixture.root, "file.txt");
    const intact = async (owner: ApplicationStore) => {
      const current = await owner.inspect();
      assert.deepEqual(current.operations.slice(0, journal.operations.length), journal.operations);
      assert.equal(await readFile(path, "utf8"), canonicalJson(current));
    };
    await fixture.store.close();
    const next = await fixture.reopen((point) => {
      if (point === "application.journal.intent.rename.after") throw new Error("After intent");
    });
    try {
      await assert.rejects(next.apply({ snapshot }), /After intent/);
      assert.equal(await readFile(target, "utf8"), "base\n");
      await intact(next);
    } finally {
      await next.close();
    }
    const second = await fixture.reopen((point) => {
      if (point === "application.journal.terminal.rename.before")
        throw new Error("Before terminal");
    });
    try {
      await assert.rejects(second.reconcile(), /Before terminal/);
      assert.equal(await readFile(target, "utf8"), 'new },{"afterCursors":\n');
      await intact(second);
    } finally {
      await second.close();
    }
    const recovered = await fixture.reopen();
    try {
      const receipt = await recovered.reconcile();
      assert(receipt);
      assert.equal(receipt.status, "applied");
      await intact(recovered);
      await recovered.rollback(receipt.operationId);
      await intact(recovered);
      assert.equal(await readFile(target, "utf8"), "base\n");
    } finally {
      await recovered.close();
    }
  },
);
