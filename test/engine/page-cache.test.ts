import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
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
