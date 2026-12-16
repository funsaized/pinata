import assert from "node:assert/strict";
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { readApplicationFile, writeApplicationFile } from "../../engine/application/files.ts";
import { applicationArtifacts, verifiedArtifact } from "../../engine/application/artifacts.ts";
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
  return { root: directory, artifacts, files: join(directory, "artifacts") };
}

function reference(value: number) {
  const bytes = Buffer.alloc(16, value);
  return { digest: digestBytes(bytes), size: bytes.length };
}

test("staging writes the verified bytes even if a reader reuses its array", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pinata-apply-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pinata"));
  const bytes = new Uint8Array(16).fill(77);
  const after = { mode: "100644" as const, blob: reference(77) };
  const path = "entry.txt";
  await writeApplicationFile({
    root,
    operationId: "write",
    change: { path, before: null, after },
    artifacts: {
      async read() {
        return bytes;
      },
      async put() {
        throw new Error("Unexpected write");
      },
    },
    async assertRepository() {},
    fault(point) {
      if (point === "application.file.entry.txt.write.before") bytes.fill(33);
    },
  });
  assert.equal(bytes[0], 33);
  assert.deepEqual(await readFile(join(root, path)), Buffer.alloc(16, 77));
});

for (const change of ["append", "link", "mode", "directory", "cancel"]) {
  const requiresPosix = change === "mode" || change === "directory" || change === "link";
  test(
    `staging refuses publication after ${change}`,
    { skip: requiresPosix && process.platform === "win32" },
    async (t) => {
      const bytes = Buffer.alloc(16, 7);
      const { root, artifacts } = await checkout(t, async () => bytes);
      await mkdir(join(root, ".pinata"));
      const controller = new AbortController();
      const path = "new.txt";
      const staging = join(root, ".pinata", "application-staging");
      const moved = join(root, "moved");
      let reached = false;
      await assert.rejects(
        writeApplicationFile({
          root,
          artifacts,
          operationId: "staging",
          change: { path, before: null, after: { mode: "100644", blob: reference(7) } },
          signal: controller.signal,
          async assertRepository() {},
          async fault(point) {
            if (point !== "application.file.new.txt.rename.before") return;
            const [name] = await readdir(staging);
            const file = join(staging, name);
            reached = true;
            if (change === "cancel") controller.abort(new Error("Stop before replacement"));
            if (change === "link") await link(file, moved);
            if (change === "append") await appendFile(file, "!");
            if (change === "mode") await chmod(file, 0o755);
            if (change === "directory") {
              await rename(staging, moved);
              await symlink(moved, staging, "dir");
            }
          },
        }),
        change === "cancel" ? /Stop before replacement/ : { code: "conflict" },
      );
      assert(reached);
      await assert.rejects(readFile(join(root, path)), { code: "ENOENT" });
      assert.equal((await readdir(staging)).length, 1);
    },
  );
}

test("a cancelled removal leaves an applied empty file intact", async (t) => {
  const empty = Buffer.alloc(0);
  const { root, artifacts } = await checkout(t, async () => empty);
  await mkdir(join(root, ".pinata"));
  const path = "empty.txt";
  const file = { mode: "100644" as const, blob: { digest: digestBytes(empty), size: 0 } };
  const options = { root, artifacts, async assertRepository() {} };
  await writeApplicationFile({
    ...options,
    operationId: "create",
    change: { path, before: null, after: file },
  });
  const controller = new AbortController();
  await assert.rejects(
    writeApplicationFile({
      ...options,
      operationId: "remove",
      signal: controller.signal,
      change: { path, before: file, after: null },
      fault(point) {
        if (point === "application.file.empty.txt.unlink.before")
          controller.abort(new Error("Stop before removal"));
      },
    }),
    /Stop before removal/,
  );
  assert.deepEqual(await readFile(join(root, path)), empty);
});

test("only the original checkout reader can supply verified bytes directly", async (t) => {
  const { artifacts } = await checkout(t, async () => Buffer.alloc(16, 1));
  const ref = reference(1);
  const original = artifacts.read;
  await artifacts.retainAll([ref]);
  let calls = 0;
  artifacts.read = async function (input) {
    assert.equal(this, artifacts);
    const bytes = await original(input);
    Object.assign(input, reference(2));
    calls++;
    return Uint8Array.from(bytes).fill(2);
  };
  await assert.rejects(verifiedArtifact(artifacts, ref), { code: "conflict" });
  assert.equal(calls, 1);
  assert.deepEqual(ref, reference(1));
});

test("checking a repeated selection cannot change the identity returned to the caller", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pinata-select-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.alloc(16, 1);
  let reads = 0;
  const selected = applicationArtifacts(root, {
    async put() {
      return reference(1);
    },
    async read(ref) {
      Object.assign(ref, reference(2));
      reads++;
      return bytes;
    },
  }).selection();
  assert.deepEqual(await selected.put(bytes), reference(1));
  assert.deepEqual(await selected.put(bytes), reference(1));
  assert.equal(reads, 1);
});

test("checkout reads check the final byte of large artifacts and edited destinations", async (t) => {
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 3);
  const ref = { digest: digestBytes(bytes), size: bytes.length };
  let reads = 0;
  const { root, artifacts, files } = await checkout(t, async () => {
    reads++;
    return bytes;
  });
  await artifacts.retainAll([ref]);
  const path = "original.txt";
  const target = join(root, path);
  await writeFile(target, bytes);
  const before = await readApplicationFile(root, path);
  assert.deepEqual(before?.blob, ref);
  bytes[bytes.length - 1] = 4;
  const retained = await verifiedArtifact(artifacts, ref);
  assert.equal(retained.at(-1), 3);
  await writeFile(join(files, ref.digest), bytes);
  await assert.rejects(verifiedArtifact(artifacts, ref), /Application artifact is corrupt/);
  assert.equal(reads, 1);
  await assert.rejects(
    writeApplicationFile({
      root,
      operationId: "remove",
      change: { path, before, after: null },
      artifacts,
      async assertRepository() {},
      async fault(point) {
        if (point === "application.file.original.txt.unlink.before") await writeFile(target, bytes);
      },
    }),
    /target changed before removal/,
  );
  assert.deepEqual(await readFile(target), bytes);
});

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
