import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { artifactReader } from "../../engine/storage/artifact-reader.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { CheckoutBuffer, copyLargeFile } from "../../engine/workspace/copy.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pinata-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "artifacts"));
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 13, 51);
  const blob = { digest: digestBytes(bytes), size: bytes.length };
  const source = join(root, "artifacts", blob.digest);
  await writeFile(source, bytes, { flag: "wx", mode: 0o600 });
  const stage = async () => {
    const name = (await readdir(root)).find((name) => name.startsWith(".pinata-copy-"));
    assert(name);
    return join(root, name, "file");
  };
  const options = {
    read: artifactReader(root),
    blob,
    path: join(root, "checkout"),
    mode: 0o755,
    signal: new AbortController().signal,
    async beforeWrite() {},
  };
  return { root, bytes, source, options, stage };
}

test("a wrapped artifact reader cannot supply a file path for native copying", async (t) => {
  const { options, root } = await fixture(t);
  assert.equal(await copyLargeFile({ ...options, read: (ref) => options.read(ref) }), false);
  assert.deepEqual(await readdir(root), ["artifacts"]);
});

test("whole large artifact reads check EOF, digest and the original reference", async (t) => {
  const {
    bytes,
    source,
    options: { blob, read },
  } = await fixture(t);
  assert.deepEqual(await read(blob), bytes);
  const changed = { ...blob };
  const pending = read(changed);
  changed.digest = "0".repeat(64);
  await assert.rejects(pending, { code: "conflict" });
  for (const edit of [
    bytes.subarray(1),
    Buffer.concat([bytes, Buffer.from("!")]),
    Buffer.from(bytes),
  ]) {
    edit[edit.length - 1] ^= 1;
    await writeFile(source, edit);
    await assert.rejects(read(blob), { code: "conflict" });
  }
});

test("large checkout snapshots own the exact slice through a yielding digest", async () => {
  const copies = new CheckoutBuffer();
  const materializationBytes = (options: Parameters<CheckoutBuffer["snapshot"]>[0]) => {
    copies.beginBatch(options.blob.size);
    return copies.snapshot(options);
  };
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 5, 51);
  const signal = new AbortController().signal;
  for (const size of [bytes.length, bytes.length - 513]) {
    const input = new Uint8Array(size + 7).subarray(3, 3 + size);
    const expected = bytes.subarray(0, size);
    input.set(expected);
    const blob = { digest: digestBytes(expected), size };
    const artifacts = {
      async read() {
        setImmediate(() => input.fill(0));
        return input;
      },
      async put(): Promise<never> {
        throw new Error("Unexpected publication");
      },
    };
    const options = { artifacts, blob, signal, path: "large.bin" };
    const snapshot = await materializationBytes(options);
    assert.equal(input[size - 1], 0);
    assert.equal(Buffer.compare(snapshot, expected), 0);
    // A short read must not get credit for the last byte of the previous file.
    const short = expected.subarray(0, size - 1);
    Object.defineProperty(short, "byteLength", { value: size });
    await assert.rejects(
      materializationBytes({
        ...options,
        artifacts: {
          ...artifacts,
          async read() {
            return short;
          },
        },
      }),
      { code: "conflict" },
    );
    input.set(expected);
    input[size - 1] ^= 1;
    await assert.rejects(materializationBytes(options), { code: "conflict" });
    await assert.rejects(
      materializationBytes({
        ...options,
        artifacts: {
          ...artifacts,
          async read() {
            return input.subarray(1);
          },
        },
      }),
      { code: "conflict" },
    );
  }
});

test("checkout batches keep uneven files separate when readers finish out of order", async () => {
  const copies = new CheckoutBuffer();
  const signal = new AbortController().signal;
  const sizes = [2 * 1024 * 1024 + 17, 19, 0, 3 * 1024 * 1024 + 1];
  for (let round = 1; round <= 2; round++) {
    const inputs = sizes.map((size, index) => Buffer.alloc(size, round * 10 + index));
    const expected = inputs.map((bytes) => ({ size: bytes.length, digest: digestBytes(bytes) }));
    copies.beginBatch(sizes.reduce((sum, size) => sum + size, 0));
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshots = await Promise.all(
      inputs.map((input, index) =>
        copies.snapshot({
          path: "file-" + index,
          blob: expected[index],
          signal,
          artifacts: {
            async read() {
              if (index === 0) await ready;
              if (index === inputs.length - 1) release();
              return input;
            },
            async put(): Promise<never> {
              throw new Error("Unexpected publication");
            },
          },
        }),
      ),
    );
    for (const bytes of inputs) bytes.fill(0);
    for (const [index, bytes] of snapshots.entries()) {
      assert.equal(bytes.length, expected[index].size);
      assert.equal(digestBytes(bytes), expected[index].digest);
    }
    sizes.reverse();
  }
});

test("cancelling large checkout buffer preparation leaves the reader untouched", async () => {
  const controller = new AbortController();
  let reads = 0;
  const copies = new CheckoutBuffer();
  copies.beginBatch(9 * 1024 * 1024);
  const pending = copies.snapshot({
    path: "large.bin",
    signal: controller.signal,
    blob: { digest: "a".repeat(64), size: 9 * 1024 * 1024 },
    artifacts: {
      async read() {
        reads++;
        return Buffer.alloc(0);
      },
      async put(): Promise<never> {
        throw new Error("Unexpected publication");
      },
    },
  });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(reads, 0);
});

const linux = { skip: process.platform !== "linux" };
test(
  "a verified copy has its own bytes, descriptor identity and checkout mode",
  linux,
  async (t) => {
    const { options, root, source, bytes } = await fixture(t);
    const regular = join(root, "regular");
    await writeFile(regular, bytes, { mode: options.mode, flag: "wx" });
    assert(await copyLargeFile(options));
    const info = await stat(options.path);
    assert.notEqual(info.ino, (await stat(source)).ino);
    assert.equal(info.mode, (await stat(regular)).mode);
    assert.equal(info.nlink, 1);
    assert.deepEqual(await readFile(options.path), bytes);
    const file = await open(options.path, "r+");
    try {
      await file.write(Buffer.from("user edit"), 0, 9, 513 * 1024);
    } finally {
      await file.close();
    }
    assert.deepEqual(await readFile(source), bytes);
    assert.deepEqual((await readdir(root)).sort(), ["artifacts", "checkout", "regular"]);
  },
);

test("a corrupt final byte cannot be exposed as a prepared file", linux, async (t) => {
  const { options, source, bytes, root } = await fixture(t);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(source, bytes);
  let before = false;
  await assert.rejects(
    copyLargeFile({
      ...options,
      async beforeWrite() {
        before = true;
      },
    }),
    /corrupt/,
  );
  assert.equal(before, false);
  assert.deepEqual(await readdir(root), ["artifacts"]);
});

test(
  "cancellation and an intervening destination creation both drain the private copy",
  linux,
  async (t) => {
    const { options, root } = await fixture(t);
    const controller = new AbortController();
    await assert.rejects(
      copyLargeFile({
        ...options,
        signal: controller.signal,
        async beforeWrite() {
          controller.abort();
        },
      }),
      { name: "AbortError" },
    );
    assert.deepEqual(await readdir(root), ["artifacts"]);
    await assert.rejects(
      copyLargeFile({
        ...options,
        async beforeWrite() {
          await writeFile(options.path, "user edit", { flag: "wx" });
        },
      }),
      { code: "EEXIST" },
    );
    assert.equal(await readFile(options.path, "utf8"), "user edit");
    assert.deepEqual((await readdir(root)).sort(), ["artifacts", "checkout"]);
  },
);

test(
  "a replacement in the staging directory is neither published nor removed",
  linux,
  async (t) => {
    const { options, stage, root } = await fixture(t);
    await assert.rejects(
      copyLargeFile({
        ...options,
        async beforeWrite() {
          const path = await stage();
          await rename(path, join(root, "saved"));
          await writeFile(path, "user edit", { flag: "wx" });
        },
      }),
      /changed/,
    );
    await assert.rejects(stat(options.path), { code: "ENOENT" });
    assert.equal(await readFile(await stage(), "utf8"), "user edit");
  },
);
