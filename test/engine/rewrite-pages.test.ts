import assert from "node:assert/strict";
import {
  appendFile,
  type FileHandle,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { processArtifacts } from "../../engine/backends/process-transport.ts";
import {
  canonicalJson,
  resultSchema,
  surfaceReplySchema,
  toolPageSchema,
  type ArtifactPort,
  type ArtifactRef,
} from "../../engine/contracts/index.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { FileComparison } from "../../engine/storage/artifact-reader.ts";
import { ToolPages, toolContentBytes } from "../../engine/sources/pages.ts";

function artifacts() {
  const values = new Map<string, Buffer>();
  const port: ArtifactPort = {
    async put(value) {
      const bytes = Buffer.from(value);
      const ref = { digest: digestBytes(bytes), size: bytes.length };
      values.set(ref.digest, bytes);
      return ref;
    },
    async read(ref) {
      const bytes = values.get(ref.digest);
      if (!bytes) throw new Error("Missing fixture artifact");
      return bytes;
    },
  };
  return { values, port };
}

test("bounded tool pages retain exact large JSON including Unicode and escape-heavy fragments", async () => {
  const stored = artifacts();
  const pages = new ToolPages({ artifacts: stored.port, scope: "run-one" });
  const small = { status: "accepted", assignments: [{ worker: "a", assignment: 1 }] };
  assert.equal(await pages.format(small), canonicalJson(small));
  assert.equal(stored.values.size, 0);
  const original = {
    status: "ok",
    tasks: Array.from({ length: 80 }, (_, index) => ({
      id: `worker-${index}`,
      text: '👩🏽‍💻 家族 e\u0301\\"\n\r\t'.repeat(300),
    })),
  };
  const first = await pages.format(original);
  assert(Buffer.byteLength(first) <= toolContentBytes);
  let page = toolPageSchema.parse(JSON.parse(first));
  let complete = page.text;
  let count = 1;
  while (!page.complete) {
    assert(page.nextCursor);
    const next = await pages.read(page.nextCursor);
    assert.equal(next.offset, page.nextOffset);
    assert.equal(next.digest, page.digest);
    assert(Buffer.byteLength(canonicalJson(next)) <= toolContentBytes);
    complete += next.text;
    page = next;
    count++;
  }
  assert(count > 2);
  assert.equal(Buffer.byteLength(complete), page.totalBytes);
  assert.equal(complete, canonicalJson(original));
  assert.deepEqual(JSON.parse(complete), original);
});

test("tool page cursors cannot select arbitrary evidence, cross hosts or hide changed retained bytes", async () => {
  const stored = artifacts();
  const pages = new ToolPages({ artifacts: stored.port, scope: "run-one" });
  const first = toolPageSchema.parse(JSON.parse(await pages.format({ text: "x".repeat(100_000) })));
  assert(first.nextCursor);
  const second = await pages.read(first.nextCursor);
  const secret: ArtifactRef = await stored.port.put(Buffer.from("unrelated private evidence"));
  const forgedPayload = Buffer.from(canonicalJson({ artifact: secret, offset: 0 })).toString(
    "base64url",
  );
  const forged = `${forgedPayload}.${first.nextCursor.split(".")[1]}`;
  await assert.rejects(pages.read(forged), /re-query/);
  for (const scope of ["run-one", "run-two"])
    await assert.rejects(
      new ToolPages({ artifacts: stored.port, scope }).read(first.nextCursor),
      /another host/,
    );
  stored.values.set(first.digest, Buffer.from("replaced bytes"));
  await assert.rejects(pages.read(first.nextCursor), /unavailable or changed/);
  assert.equal(second.text, "x".repeat(Buffer.byteLength(second.text)));
});

test("tool continuations detect in-place edits outside their range and can retry after repair", async () => {
  const stored = artifacts();
  const pages = new ToolPages({ artifacts: stored.port, scope: "reader" });
  const first = toolPageSchema.parse(JSON.parse(await pages.format({ text: "🌵".repeat(30000) })));
  assert(first.nextCursor);
  const second = await pages.read(first.nextCursor);
  assert(second.nextCursor);
  const original = stored.values.get(first.digest);
  assert(original);
  original[1] ^= 1;
  await assert.rejects(pages.read(second.nextCursor), { code: "context_unavailable" });
  original[1] ^= 1;
  assert.deepEqual(await pages.read(first.nextCursor), second);
  const replacement = Buffer.from(original);
  replacement[replacement.length - 1] ^= 1;
  stored.values.set(first.digest, replacement);
  await assert.rejects(pages.read(first.nextCursor), { code: "context_unavailable" });
  stored.values.delete(first.digest);
  await assert.rejects(pages.read(first.nextCursor), { code: "context_unavailable" });
});

test("file-backed cursors verify beyond the page even after replacement with restored times", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-page-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const port = processArtifacts(directory);
  const pages = new ToolPages({ artifacts: port, scope: "disk" });
  const first = toolPageSchema.parse(JSON.parse(await pages.format({ text: "é".repeat(50000) })));
  assert(first.nextCursor);
  const page = await pages.read(first.nextCursor);
  const path = join(directory, "artifacts", first.digest);
  const original = await readFile(path);
  const times = await stat(path);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  const replacement = join(directory, "replacement");
  await writeFile(replacement, changed);
  await utimes(replacement, times.atime, times.mtime);
  await rename(replacement, path);
  await assert.rejects(pages.read(first.nextCursor), { code: "context_unavailable" });
  await assert.rejects(port.read({ digest: first.digest, size: first.totalBytes }), /corrupt/);
  await writeFile(path, original);
  assert.deepEqual(await pages.read(first.nextCursor), page);
  const wrapped = new ToolPages({
    artifacts: { ...port, read: async () => changed },
    scope: "wrapped",
  });
  const other = toolPageSchema.parse(JSON.parse(await wrapped.format({ text: "é".repeat(50000) })));
  assert(other.nextCursor);
  await assert.rejects(wrapped.read(other.nextCursor), { code: "context_unavailable" });
});

test("concurrent pages use block reads only for artifacts larger than one block", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-page-size-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pages = new ToolPages({ artifacts: processArtifacts(directory), scope: "size" });
  const comparisons = t.mock.method(FileComparison.prototype, "matches");
  const block = 512 * 1024;
  for (const size of [block, block + 1]) {
    const first = toolPageSchema.parse(JSON.parse(await pages.format("x".repeat(size - 2))));
    assert.equal(first.totalBytes, size);
    const cursor = first.nextCursor;
    assert(cursor);
    const expected = await pages.read(cursor);
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => pages.read(cursor)));
    for (const page of concurrent) assert.deepEqual(page, expected);
    assert.equal(comparisons.mock.callCount(), size > block ? 8 : 0);
    const path = join(directory, "artifacts", first.digest);
    await appendFile(path, "x");
    await assert.rejects(pages.read(cursor), { code: "context_unavailable" });
    comparisons.mock.resetCalls();
  }
});

test("file-backed cursors verify short reads through EOF with independent, reusable blocks", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-page-block-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const port = processArtifacts(directory);
  const pages = new ToolPages({ artifacts: port, scope: "blocks" });
  const first = toolPageSchema.parse(
    JSON.parse(await pages.format({ text: "🍬ß".repeat(200000) })),
  );
  const cursor = first.nextCursor;
  assert(cursor);
  const second = await pages.read(cursor);
  const path = join(directory, "artifacts", first.digest);
  const original = await readFile(path);
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe);
  const read = probe.read;
  await probe.close();
  const blocks = new Set<Buffer>();
  const active = new Set<Buffer>();
  let bytes = 0;
  const short = t.mock.method(
    prototype,
    "read",
    async function (
      this: FileHandle,
      block: Buffer,
      offset: number,
      length: number,
      position: null,
    ) {
      assert(!active.has(block));
      active.add(block);
      blocks.add(block);
      try {
        const result = await Reflect.apply(read, this, [
          block,
          offset,
          Math.min(length, 8191),
          position,
        ]);
        bytes += result.bytesRead;
        return result;
      } finally {
        active.delete(block);
      }
    },
  );
  try {
    for (let index = 0; index < 2; index++) assert.deepEqual(await pages.read(cursor), second);
    assert.equal(blocks.size, 1);
    for (const block of blocks) assert(block.length <= 512 * 1024);
    assert.deepEqual(await Promise.all([pages.read(cursor), pages.read(cursor)]), [second, second]);
    assert.equal(bytes, 4 * original.length);
    assert.equal(active.size, 0);
  } finally {
    short.mock.restore();
  }
  await appendFile(path, "x");
  await assert.rejects(pages.read(cursor), { code: "context_unavailable" });
  await truncate(path, original.length - 1);
  await assert.rejects(pages.read(cursor), { code: "context_unavailable" });
  await writeFile(path, original);
  assert.deepEqual(await pages.read(cursor), second);
});

test("oversized tool continuations preserve byte offsets and verify short reads through EOF", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-tool-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pages = new ToolPages({ artifacts: processArtifacts(directory), scope: "large" });
  const input = { text: '🍬"é'.repeat(30000) + "x".repeat(16 * 1024 * 1024) };
  const first = toolPageSchema.parse(JSON.parse(await pages.format(input)));
  const cursor = first.nextCursor;
  assert(cursor);
  const second = await pages.read(cursor);
  const next = second.nextCursor;
  assert(next);
  const path = join(directory, "artifacts", first.digest);
  const bytes = await readFile(path);
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe);
  const read = probe.read;
  await probe.close();
  let total = 0;
  let eof = 0;
  const short = t.mock.method(
    prototype,
    "read",
    async function (
      this: FileHandle,
      block: Buffer,
      offset: number,
      length: number,
      position: null,
    ) {
      const result = await Reflect.apply(read, this, [
        block,
        offset,
        Math.min(length, 65537),
        position,
      ]);
      total += result.bytesRead;
      if (!result.bytesRead) eof++;
      return result;
    },
  );
  try {
    const [third, repeated] = await Promise.all([pages.read(next), pages.read(next)]);
    assert.deepEqual(third, repeated);
    assert.equal(total, bytes.length);
    assert.equal(eof, 1);
    assert.equal(third.offset, second.nextOffset);
    assert.equal(third.totalBytes, bytes.length);
    assert.equal(third.text, bytes.toString("utf8", third.offset, third.nextOffset));
    assert(!third.text.includes("�"));
    assert.deepEqual(await Promise.all([pages.read(cursor), pages.read(next)]), [second, third]);
    assert.equal(total, bytes.length * 2);
    assert.equal(eof, 2);
  } finally {
    short.mock.restore();
  }
  bytes[bytes.length - 1] ^= 1;
  await writeFile(path, bytes);
  await assert.rejects(pages.read(cursor), { code: "context_unavailable" });
  await truncate(path, bytes.length - 1);
  await assert.rejects(pages.read(next), { code: "context_unavailable" });
  bytes[bytes.length - 1] ^= 1;
  await writeFile(path, bytes);
  assert.deepEqual(await pages.read(cursor), second);
});

test("paging failures provide bounded recovery queries for receipts, results and unknown output", async (t) => {
  const stored = artifacts();
  const pages = new ToolPages({
    artifacts: {
      ...stored.port,
      async put() {
        throw new Error("fixture disk full");
      },
    },
    scope: "run-one",
  });
  const receipt = {
    status: "accepted",
    requestId: "retain-this-request",
    revision: 1,
    assignments: Array.from({ length: 1000 }, (_, index) => ({
      run: "run-one",
      worker: `worker-${index}`,
      assignment: 1,
    })),
    resolved: [],
  };
  const result = resultSchema.parse({
    ref: { run: "run-one", worker: "worker", assignment: 1 },
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
    summary: "Retained worker result. ".repeat(4000),
    artifacts: [],
    usage: { expectedAttempts: [], observations: [], complete: true },
  });
  for (const { name, value, query } of [
    {
      name: "receipt",
      value: receipt,
      query: { kind: "receipt", requestId: receipt.requestId },
    },
    {
      name: "tool receipt",
      value: { status: "ok", response: { method: "execute", result: receipt } },
      query: { kind: "receipt", requestId: receipt.requestId },
    },
    {
      name: "exact result",
      value: { status: "ok", response: { method: "query", result: { kind: "result", result } } },
      query: { kind: "result", ref: result.ref },
    },
    {
      name: "oversized request identity",
      value: { ...receipt, requestId: "r".repeat(toolContentBytes) },
      query: { kind: "status" },
    },
    {
      name: "unknown output",
      value: { text: "x".repeat(toolContentBytes) },
      query: { kind: "status" },
    },
  ]) {
    await t.test(name, async () => {
      const content = await pages.format(value);
      assert(Buffer.byteLength(content) <= toolContentBytes);
      const response = surfaceReplySchema.parse(JSON.parse(content));
      assert(response.status === "error");
      assert.equal(response.error.code, "context_unavailable");
      assert.match(response.error.message, /original reply remains in tool details/);
      assert.match(response.error.message, /do not repeat a mutation under a new request ID/);
      assert.match(response.error.message, /display failure, not an execution outcome/);
      assert(response.error.message.includes(canonicalJson({ query })));
    });
  }
});
