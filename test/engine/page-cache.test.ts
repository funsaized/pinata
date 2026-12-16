import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { type FileHandle, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { processArtifacts } from "../../engine/backends/process-transport.ts";
import { VerifiedPages } from "../../engine/storage/page-cache.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pinata-page-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const port = processArtifacts(directory);
  // Small values deliberately fall outside the retention policy, so each
  // independent verification reaches the decoder.
  const decode = t.mock.fn((bytes: Buffer) => ({ value: bytes.toString(), decodedBytes: 0 }));
  const pages = new VerifiedPages(decode);
  const ref = await port.put(Buffer.from("trusted"));
  return { directory, port, pages, ref, decode };
}

test("only requests already waiting at file open share a cold verification", async (t) => {
  const { directory, port, pages, ref, decode } = await fixture(t);
  const burst = Array.from({ length: 64 }, () => pages.read(port, ref));
  await Promise.resolve();
  const later = pages.read(port, ref);
  const independent = pages.read(processArtifacts(directory), ref);
  assert.deepEqual(await Promise.all([...burst, later, independent]), Array(66).fill("trusted"));
  assert.equal(decode.mock.callCount(), 3);
});

test("cold pages isolate sizes, replaced ports and custom reads", async (t) => {
  const { port, pages, ref } = await fixture(t);
  const correct = pages.read(port, ref);
  const wrong = pages.read(port, { ...ref, size: ref.size + 1 });
  let calls = 0;
  port.read = async function (input) {
    assert.equal(this, port);
    input.size = 0;
    return Buffer.from(++calls === 1 ? "altered" : "trusted");
  };
  const values = await Promise.allSettled([
    correct,
    wrong,
    pages.read(port, ref),
    pages.read(port, ref),
  ]);
  assert.equal(calls, 2);
  assert.deepEqual(values[0], { status: "fulfilled", value: "trusted" });
  assert.deepEqual(values[3], values[0]);
  for (const [index, code] of [
    [1, "conflict"],
    [2, "context_unavailable"],
  ] as const) {
    const value = values[index];
    assert(value.status === "rejected");
    assert.equal(value.reason.code, code);
  }
});

test("a typed array conversion cannot change a cached page between reads", async (t) => {
  const { port, pages, decode } = await fixture(t);
  const view = new Uint8Array(16 * 1024).fill(65);
  const ref = await port.put(view);
  Object.defineProperty(view, "valueOf", { value: () => view.buffer });
  port.read = async () => view;
  assert.equal(await pages.read(port, ref), "A".repeat(view.length));
  view[0] = 66;
  await assert.rejects(pages.read(port, ref), { code: "context_unavailable" });
  view[0] = 65;
  assert.equal(await pages.read(port, ref), "A".repeat(view.length));
  assert.equal(decode.mock.callCount(), 1);
});

test("a failed cold read rejects the group and never masks a repair or a later edit", async (t) => {
  const { directory, port, pages, ref, decode } = await fixture(t);
  const path = join(directory, "artifacts", ref.digest);
  const burst = Array.from({ length: 8 }, () => pages.read(port, ref));
  writeFileSync(path, "altered");
  for (const result of await Promise.allSettled(burst)) {
    assert(result.status === "rejected");
    assert.equal(result.reason.code, "conflict");
  }
  assert.equal(decode.mock.callCount(), 0);
  writeFileSync(path, "trusted");
  assert.equal(await pages.read(port, ref), "trusted");
  writeFileSync(path, "altered");
  await assert.rejects(pages.read(port, ref), { code: "conflict" });
});

test("oversized windows share only requests waiting before open and follow replacements", async (t) => {
  const { port, directory } = await fixture(t);
  const bytes = Buffer.alloc(16 * 1024 * 1024 + 1, 42);
  const ref = await port.put(bytes);
  const index = {
    window: (start: number) => ({ start, end: start + 4 }),
    reopen: (part: Buffer, start = 0) => ({ start, size: part.length }),
  };
  const pages = new VerifiedPages((part) => ({
    value: index.reopen(part),
    decodedBytes: 0,
    index,
  }));
  const whole = { start: 0, size: bytes.length };
  const start = bytes.length - 4;
  const last = { start, size: 4 };
  const read = (offset = start) => pages.read(port, ref, offset);
  assert.deepEqual(await read(), whole);
  const wide = { start: 2, size: bytes.length - 2 };
  assert.deepEqual(await Promise.all([read(), read(2)]), [wide, wide]);
  const near = { start: 31, size: 17 };
  assert.deepEqual(await Promise.all([read(44), read(31), read(32)]), [near, near, near]);
  const path = join(directory, "artifacts", ref.digest);
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe);
  const original = probe.read;
  await probe.close();
  let started = () => {};
  let resume = () => {};
  const opening = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pauseUntilReplaced = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let first = true;
  const pause = t.mock.method(
    prototype,
    "read",
    async function (this: FileHandle, ...args: unknown[]) {
      if (first) {
        first = false;
        started();
        await pauseUntilReplaced;
      }
      return Reflect.apply(original, this, args);
    },
  );
  const before = Promise.all([read(), read()]);
  try {
    await Promise.race([opening, before]);
    assert(!first);
    await rename(path, path + ".saved");
    bytes[0] ^= 1;
    await writeFile(path, bytes);
    await assert.rejects(read(), { code: "conflict" });
  } finally {
    resume();
    pause.mock.restore();
  }
  assert.deepEqual(await before, [last, last]);
  await rename(path + ".saved", path);
  assert.deepEqual(await read(), last);
});
