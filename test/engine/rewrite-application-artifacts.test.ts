import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { applicationArtifacts } from "../../engine/application/artifacts.ts";
import type { ArtifactPort } from "../../engine/contracts/backend.ts";
import { digestBytes, type FaultHook } from "../../engine/storage/io.ts";
import { applicationFixture } from "./rewrite-application-fixture.ts";

async function checkout(t: TestContext, read: ArtifactPort["read"], fault?: FaultHook) {
  const directory = await mkdtemp(join(tmpdir(), "pinata-retained-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = applicationArtifacts(
    directory,
    {
      read,
      async put() {
        throw new Error("Unexpected publication to the source run");
      },
    },
    fault,
  );
  return { artifacts, files: join(directory, "artifacts") };
}

function reference(value: number) {
  const bytes = Buffer.alloc(16, value);
  return { digest: digestBytes(bytes), size: bytes.length };
}

test("snapshot copies stay private when a serial source reuses its buffer", async (t) => {
  const refs = Array.from({ length: 40 }, (_, i) => reference(i));
  const shared = Buffer.alloc(16);
  let reading = false;
  let calls = 0;
  const { artifacts, files } = await checkout(t, async (ref) => {
    assert(!reading);
    reading = true;
    assert.deepEqual(ref, refs[calls]);
    if (calls === 32)
      assert.deepEqual(await readFile(join(files, refs[31].digest)), Buffer.alloc(16, 31));
    await setImmediate();
    shared.fill(calls++);
    reading = false;
    return shared;
  });
  await artifacts.retainAll([...refs, refs[39]]);
  shared.fill(255);
  assert.equal(calls, refs.length);
  for (const [i, ref] of refs.entries())
    assert.deepEqual(await readFile(join(files, ref.digest)), Buffer.alloc(16, i));
  await artifacts.retainAll(refs);
  assert.equal(calls, refs.length);
  await writeFile(join(files, refs[35].digest), shared);
  await assert.rejects(artifacts.retainAll(refs), /artifact is corrupt/);
  assert.equal(calls, refs.length);
});

test("typed array conversion cannot keep a pending checkout copy in the reader's storage", async (t) => {
  const shared = new Uint8Array(16);
  Object.defineProperty(shared, "valueOf", { value: () => shared.buffer });
  let reads = 0;
  const { artifacts } = await checkout(t, async () => shared.fill(++reads));
  await artifacts.retainAll([reference(1), reference(2)]);
  shared.fill(0);
  assert.deepEqual(await artifacts.read(reference(1)), Buffer.alloc(16, 1));
  assert.deepEqual(await artifacts.read(reference(2)), Buffer.alloc(16, 2));
  assert.equal(reads, 2);
});

test("a selected change keeps its verified bytes while the checkout write is pending", async (t) => {
  const shared = Buffer.alloc(16, 1);
  const { artifacts } = await checkout(
    t,
    async () => shared,
    (point) => {
      if (point === "application.artifact.write.before") shared.fill(0);
    },
  );
  await artifacts
    .selection()
    .retainChanges([
      { path: "changed", before: null, after: { mode: "100644", blob: reference(1) } },
    ]);
  assert.deepEqual(shared, Buffer.alloc(16));
  assert.deepEqual(await artifacts.read(reference(1)), Buffer.alloc(16, 1));
});

test("retention checks the original identity and finishes the verified prefix on failure", async (t) => {
  const refs = [reference(1), reference(2), reference(3)];
  let calls = 0;
  const { artifacts, files } = await checkout(t, async (ref) => {
    if (++calls === 1) return Buffer.alloc(16, 1);
    ref.digest = refs[2].digest;
    return Buffer.alloc(16, 3);
  });
  await assert.rejects(artifacts.retainAll(refs), /artifact is unavailable/);
  assert.equal(calls, 2);
  assert.deepEqual(refs[1], reference(2));
  assert.deepEqual(await readdir(files), [refs[0].digest]);
  assert.deepEqual(await artifacts.read(refs[0]), Buffer.alloc(16, 1));
  await assert.rejects(
    artifacts.retainAll([refs[0], { ...refs[0], size: 15 }]),
    /artifact is corrupt/,
  );
});

test("cancellation midway through snapshot retention stops new reads and drains pending writes", async (t) => {
  const controller = new AbortController();
  let calls = 0;
  const { artifacts, files } = await checkout(t, async () => {
    if (++calls === 2) controller.abort(new Error("Stop snapshot retention"));
    return Buffer.alloc(16, calls);
  });
  const refs = [reference(1), reference(2), reference(3)];
  await assert.rejects(artifacts.retainAll(refs, controller.signal), /Stop snapshot retention/);
  assert.equal(calls, 2);
  assert.deepEqual(
    (await readdir(files)).sort(),
    refs
      .slice(0, 2)
      .map((r) => r.digest)
      .sort(),
  );
});

test(
  "a failed snapshot sync waits for sibling writes before returning",
  { timeout: 10000 },
  async (t) => {
    let resume: () => void = () => {};
    let entered: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let calls = 0;
    let syncs = 0;
    const { artifacts, files } = await checkout(
      t,
      async () => Buffer.alloc(16, calls++),
      async (point) => {
        if (point !== "application.artifact.sync.before") return;
        if (++syncs === 1) throw new Error("Injected snapshot sync failure");
        if (syncs === 2) {
          entered();
          await gate;
        }
      },
    );
    const refs = Array.from({ length: 40 }, (_, i) => reference(i));
    let settled = false;
    const failure = assert
      .rejects(artifacts.retainAll(refs), /Injected snapshot sync failure/)
      .then(() => {
        settled = true;
      });
    try {
      await Promise.race([paused, failure]);
      await setImmediate();
      assert(!settled);
    } finally {
      resume();
    }
    await failure;
    assert.equal(calls, 32);
    assert.equal(syncs, 32);
    const retained = await readdir(files);
    assert.equal(retained.filter((file) => !file.startsWith(".")).length, 31);
    assert(retained.some((file) => file.startsWith(".unaccepted-")));
  },
);

test("failed snapshot copies leave the checkout untouched and retryable before intent", async (t) => {
  let syncs = 0;
  const f = await applicationFixture((point) => {
    if (point === "application.artifact.sync.before" && ++syncs === 3)
      throw new Error("Failed base copy");
  });
  t.after(async () => {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  });
  const target = join(f.root, "file.txt");
  const snapshot = await f.snapshot(1, [
    { path: "file.txt", content: "saved change\n" },
    f.baseline[1],
  ]);
  await assert.rejects(f.store.apply({ snapshot }), /Failed base copy/);
  assert.equal(await readFile(target, "utf8"), "base\n");
  assert.equal((await f.store.inspect()).operations.length, 0);
  await f.store.close();
  const recovered = await f.reopen();
  try {
    await recovered.reconcile();
    const receipt = await recovered.apply({ snapshot });
    assert.equal(receipt.status, "applied");
    assert.equal(await readFile(target, "utf8"), "saved change\n");
    await rm(f.artifacts.directory, { recursive: true });
    await recovered.rollback(receipt.operationId);
    assert.equal(await readFile(target, "utf8"), "base\n");
  } finally {
    await recovered.close();
  }
});
