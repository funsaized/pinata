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
import { copyLargeFile } from "../../engine/workspace/copy.ts";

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
