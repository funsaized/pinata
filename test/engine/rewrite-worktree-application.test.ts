import { worktreePreviews } from "../../engine/host/patch.ts";
import { assignmentKey } from "../../engine/contracts/index.ts";
import { UiSource, uiState } from "./rewrite-ui-fixture.ts";
import assert from "node:assert/strict";
import { readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { applicationFixture } from "./rewrite-application-fixture.ts";
import { GitCommands } from "../../engine/workspace/git.ts";
import { digestBytes, type FaultHook } from "../../engine/storage/io.ts";

const ref = { run: "application-fixture", worker: "worker", assignment: 1 };

async function fixture(t: TestContext, fault?: FaultHook) {
  const f = await applicationFixture(fault);
  const worktree = await f.worktree();
  t.after(async () => {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  });
  return { ...f, worktree };
}

test("explicit application selects current worktree edits and supports repeat applications without new assignments", async (t) => {
  const f = await fixture(t);
  const index = await readFile(join(f.repo.gitDirectory, "index"));
  await writeFile(join(f.root, "unrelated.txt"), "user edit\n");
  await writeFile(join(f.worktree.path, "file.txt"), "first\n");
  await writeFile(join(f.worktree.path, "new.txt"), "untracked\n");
  const first = await f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "first" });
  assert.equal(first.snapshot, undefined);
  assert(first.tree);
  assert.equal(await readFile(join(f.root, "new.txt"), "utf8"), "untracked\n");
  await writeFile(join(f.worktree.path, "file.txt"), "second\n");
  await f.git.run(f.worktree.path, ["add", "file.txt", "new.txt"]);
  await f.git.run(f.worktree.path, ["commit", "-qm", "Manual isolated commit"]);
  const head = (await f.git.run(f.worktree.path, ["rev-parse", "HEAD"])).stdout.toString();
  const repeated = await f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "first" });
  assert.equal(repeated.status, "already_recorded");
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "first\n");
  const second = await f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "second" });
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "second\n");
  assert.notEqual(first.tree, second.tree);
  await f.store.rollback(second.operationId);
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "first\n");
  await f.store.applyWorktree({ ref, worktree: f.worktree });
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "second\n");
  assert.equal(await readFile(join(f.root, "unrelated.txt"), "utf8"), "user edit\n");
  assert.deepEqual(await readFile(join(f.repo.gitDirectory, "index")), index);
  assert.equal(
    (await f.git.run(f.root, ["rev-parse", "HEAD"])).stdout.toString().trim(),
    f.repo.head,
  );
  assert.equal((await f.git.run(f.worktree.path, ["rev-parse", "HEAD"])).stdout.toString(), head);
  assert(
    (await f.store.inspect()).operations.every(
      (operation) => !operation.snapshot && operation.worktree,
    ),
  );
});

test("worktree application and rollback refuse conflicting user edits", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.worktree.path, "file.txt"), "worker edit\n");
  await writeFile(join(f.root, "file.txt"), "user edit\n");
  await assert.rejects(f.store.applyWorktree({ ref, worktree: f.worktree }), /conflicting changes/);
  assert.equal((await f.store.inspect()).operations.length, 0);
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "user edit\n");
  await writeFile(join(f.root, "file.txt"), "base\n");
  const receipt = await f.store.applyWorktree({ ref, worktree: f.worktree });
  await writeFile(join(f.root, "file.txt"), "later user edit\n");
  await assert.rejects(f.store.rollback(receipt.operationId), /later edits/);
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "later user edit\n");
});

test("worktree handoff uses current edits without creating checkout gates", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.worktree.path, "file.txt"), "handoff output\n");
  assert.equal((await f.store.applyWorktree({ ref, worktree: f.worktree })).status, "applied");
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "handoff output\n");
  for (const root of [f.root, f.worktree.path])
    await assert.rejects(readFile(join(root, ".pinata", "checkout-gate", "manifest.json")), {
      code: "ENOENT",
    });
});

test("worktree identity and frozen destination cannot be substituted", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.store.applyWorktree({ ref, worktree: { ...f.worktree, path: f.root } }),
    /accepted plan/,
  );
  await assert.rejects(
    f.store.applyWorktree({ ref: { ...ref, worker: "other" }, worktree: f.worktree }),
    /accepted plan/,
  );
  await assert.rejects(
    f.store.applyWorktree({ ref, worktree: { ...f.worktree, gitDirectory: f.repo.gitDirectory } }),
    /Git identity/,
  );
  assert.equal((await f.store.inspect()).operations.length, 0);
});

test("worktree application recovers selected bytes after the source is removed", async (t) => {
  let fail = true;
  const f = await fixture(t, (point) => {
    if (fail && point === "application.file.file.txt.rename.after") {
      fail = false;
      throw new Error("Interrupted file application");
    }
  });
  await writeFile(join(f.worktree.path, "file.txt"), "selected bytes\n");
  await writeFile(join(f.worktree.path, "new.txt"), "selected addition\n");
  await assert.rejects(
    f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "recover" }),
    /Interrupted/,
  );
  await f.store.close();
  await rm(f.worktree.path, { recursive: true });
  const recovered = await f.reopen();
  try {
    assert.equal((await recovered.reconcile())?.status, "applied");
    assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "selected bytes\n");
    assert.equal(await readFile(join(f.root, "new.txt"), "utf8"), "selected addition\n");
    assert.equal(
      (await recovered.applyWorktree({ ref, worktree: f.worktree, operationId: "recover" })).status,
      "already_recorded",
    );
    await recovered.rollback("recover");
    assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "base\n");
  } finally {
    await recovered.close();
  }
});

test("an unpublished worktree selection can retry the same operation without changing destination files", async (t) => {
  let fail = true;
  const f = await fixture(t, (point) => {
    if (fail && point === "application.journal.intent.write.before") {
      fail = false;
      throw new Error("Interrupted before journal");
    }
  });
  await writeFile(join(f.worktree.path, "file.txt"), "first selection\n");
  await assert.rejects(
    f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "retry" }),
    /Interrupted/,
  );
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "base\n");
  await f.store.close();
  const recovered = await f.reopen();
  try {
    assert.equal(await recovered.reconcile(), null);
    await writeFile(join(f.worktree.path, "file.txt"), "new selection\n");
    await recovered.applyWorktree({ ref, worktree: f.worktree, operationId: "retry" });
    assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "new selection\n");
  } finally {
    await recovered.close();
  }
});

test("fleet patch preview shows current tracked and untracked work without applying it", async (t) => {
  const f = await fixture(t);
  const previews = previewFor(t, f);
  const index = await readFile(join(f.worktree.gitDirectory, "index"));
  await writeFile(join(f.worktree.path, "file.txt"), "current edit\n");
  await writeFile(join(f.worktree.path, "new.txt"), "new evidence\n");
  const patch = await previews.inspect(ref, new AbortController().signal);
  assert.match(patch, /\+current edit/);
  assert.match(patch, /\+new evidence/);
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "base\n");
  assert.deepEqual(await readFile(join(f.worktree.gitDirectory, "index")), index);
});

function previewFor(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const state = uiState(1);
  state.run = ref.run;
  state.workers.worker = {
    ...state.workers["worker-1"],
    id: "worker",
    workspacePlan: f.worktree.plan,
  };
  state.results[assignmentKey(ref)] = {
    artifact: f.worktree.plan,
    result: {
      ref,
      summary: "Complete",
      execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
      worktree: f.worktree,
      artifacts: [],
      usage: { complete: true, expectedAttempts: [], observations: [] },
    },
  };
  const previews = worktreePreviews(new UiSource(state), f.directory);
  t.after(() => previews.close());
  return previews;
}

test(
  "preview buffers small edits privately, checks them again and spills large files",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const previews = previewFor(t, f);
    const signal = new AbortController().signal;
    const path = join(f.worktree.path, "file.txt");
    await writeFile(path, "first\n");
    const version = await stat(path);
    assert.match(await previews.inspect(ref, signal), /\+first/);
    await writeFile(path, "later\n");
    await utimes(path, version.atime, version.mtime);
    const large = Buffer.alloc(16 * 1024 * 1024 + 1);
    await writeFile(join(f.worktree.path, "many.bin"), large);
    const smallDigest = digestBytes(Buffer.from("later\n"));
    const largeDigest = digestBytes(large);
    const close = GitCommands.prototype.close;
    let seen = false;
    const hook = t.mock.method(GitCommands.prototype, "close", async function (this: GitCommands) {
      const receipt = await close.call(this);
      const files = await readdir(join(dirname(this.directory), "artifacts"));
      assert(!files.includes(smallDigest));
      assert(files.includes(largeDigest));
      seen = true;
      return receipt;
    });
    const patch = await previews.inspect(ref, signal);
    hook.mock.restore();
    assert(seen);
    assert.match(patch, /\+later/);
    assert.doesNotMatch(patch, /\+first/);
    assert.match(patch, /many.bin/);
    assert(!(await readdir(f.directory)).some((name) => name.startsWith("patch-preview-")));
    assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "base\n");
  },
);

test(
  "unconfirmed preview cleanup preserves helper and file evidence",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const previews = previewFor(t, f);
    const bytes = Buffer.from("inspect me\n");
    await writeFile(join(f.worktree.path, "file.txt"), bytes);
    const close = GitCommands.prototype.close;
    let scratch = "";
    const hook = t.mock.method(GitCommands.prototype, "close", async function (this: GitCommands) {
      const receipt = await close.call(this);
      scratch = dirname(this.directory);
      return { ...receipt, status: "unconfirmed" as const, reasons: ["fixture"] };
    });
    await assert.rejects(previews.inspect(ref, new AbortController().signal), {
      code: "owner_unconfirmed",
    });
    hook.mock.restore();
    assert(scratch);
    const files = await readdir(join(scratch, "artifacts"));
    assert(files.length > 1);
    assert.deepEqual(await readFile(join(scratch, "artifacts", digestBytes(bytes))), bytes);
  },
);

test(
  "unconfirmed preview cleanup preserves independent files after retention conflicts",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const previews = previewFor(t, f);
    const files = Array.from({ length: 65 }, (_, index) => Buffer.from(`evidence ${index}\n`));
    for (const [index, bytes] of files.entries())
      await writeFile(join(f.worktree.path, `batch-${String(index).padStart(2, "0")}.txt`), bytes);

    const conflicts = new Set([0, 34]);
    const other = Buffer.from("existing evidence\n");
    const close = GitCommands.prototype.close;
    let directory = "";
    const hook = t.mock.method(GitCommands.prototype, "close", async function (this: GitCommands) {
      const receipt = await close.call(this);
      directory = join(dirname(this.directory), "artifacts");
      for (const index of conflicts)
        await writeFile(join(directory, digestBytes(files[index])), other, { flag: "wx" });
      return { ...receipt, status: "unconfirmed" as const, reasons: ["fixture"] };
    });
    await assert.rejects(previews.inspect(ref, new AbortController().signal), {
      code: "owner_unconfirmed",
      message: /Retaining preview bytes failed.*Immutable bytes differ/,
    });
    hook.mock.restore();
    assert(directory);
    for (const [index, bytes] of files.entries()) {
      const retained = await readFile(join(directory, digestBytes(bytes)));
      assert.deepEqual(retained, conflicts.has(index) ? other : bytes);
    }
  },
);

test(
  "previews move one large file only after repeated small spills and recover from a failed move",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const previews = previewFor(t, f);
    const signal = new AbortController().signal;
    const large = Buffer.alloc(16 * 1024 * 1024 - 1024);
    const bigDigest = digestBytes(large);
    await writeFile(join(f.worktree.path, "early-media.bin"), large);
    const small = Array.from({ length: 70 }, (_, index) => {
      const bytes = Buffer.alloc(2048);
      bytes[1] = index + 1;
      return bytes;
    });
    const add = async (index: number) => {
      const name = `tiny-${String(index).padStart(2, "0")}.bin`;
      await writeFile(join(f.worktree.path, name), small[index]);
    };
    await add(0);
    const close = GitCommands.prototype.close;
    let files: string[] = [];
    const observe = t.mock.method(
      GitCommands.prototype,
      "close",
      async function (this: GitCommands) {
        const receipt = await close.call(this);
        files = await readdir(join(dirname(this.directory), "artifacts"));
        return receipt;
      },
    );
    await previews.inspect(ref, signal);
    assert(!files.includes(bigDigest));
    assert(files.includes(digestBytes(small[0])));

    for (let index = 1; index < small.length; index++) await add(index);
    const run = GitCommands.prototype.run;
    let seeded = false;
    const conflict = t.mock.method(
      GitCommands.prototype,
      "run",
      async function (this: GitCommands, ...args: Parameters<GitCommands["run"]>) {
        if (!seeded && args[1].includes("--others")) {
          const path = join(dirname(this.directory), "artifacts", bigDigest);
          await writeFile(path, "conflict", { flag: "wx" });
          seeded = true;
        }
        return run.apply(this, args);
      },
    );
    await assert.rejects(previews.inspect(ref, signal), {
      code: "conflict",
      message: /Immutable bytes differ/,
    });
    conflict.mock.restore();
    assert(seeded);
    assert(!(await readdir(f.directory)).some((name) => name.startsWith("patch-preview-")));

    const patch = await previews.inspect(ref, signal);
    observe.mock.restore();
    assert(files.includes(bigDigest));
    assert(files.includes(digestBytes(small[0])));
    assert(!files.includes(digestBytes(small[69])));
    assert.match(patch, /early-media.bin/);
    assert.match(patch, /tiny-69.bin/);
    assert(!(await readdir(f.directory)).some((name) => name.startsWith("patch-preview-")));
    assert.deepEqual(await readFile(join(f.worktree.path, "early-media.bin")), large);
  },
);

test("worktree application retains the complete delta without copying unrelated files into the checkout journal", async (t) => {
  const f = await fixture(t);
  const current = Buffer.from("hand off\n");
  await writeFile(join(f.worktree.path, "file.txt"), current);
  const unchanged = digestBytes(Buffer.from("untouched\n"));
  const retained = join(f.store.directory, "artifacts");
  await f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "delta" });
  const copies = await readdir(retained);
  for (const bytes of [current, Buffer.from("base\n")]) {
    assert.deepEqual(await readFile(join(retained, digestBytes(bytes))), bytes);
  }
  assert(!copies.includes(unchanged));
  assert.equal(await readFile(join(f.artifacts.directory, unchanged), "utf8"), "untouched\n");
  await writeFile(join(retained, unchanged), "tampered\n");
  await assert.rejects(
    f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "tampered" }),
    /Application artifact is corrupt/,
  );
  assert.equal((await f.store.inspect()).operations.length, 1);
  assert.deepEqual(await readFile(join(f.root, "file.txt")), current);
  await f.store.rollback("delta");
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "base\n");
});

test("changed run evidence cannot cross the application intent boundary", async (t) => {
  const current = Buffer.from("hand off\n");
  const f = await fixture(t, async (point) => {
    if (point === "application.validation.after") {
      await writeFile(join(f.artifacts.directory, digestBytes(current)), "replaced\n");
    }
  });
  await writeFile(join(f.worktree.path, "file.txt"), current);
  await assert.rejects(
    f.store.applyWorktree({ ref, worktree: f.worktree, operationId: "tampered" }),
    /does not match its immutable reference/,
  );
  assert.deepEqual((await f.store.inspect()).operations, []);
  assert.equal(await readFile(join(f.root, "file.txt"), "utf8"), "base\n");
});
