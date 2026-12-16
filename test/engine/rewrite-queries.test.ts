import assert from "node:assert/strict";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { z } from "zod";
import {
  cursorPayload,
  resumeDigest,
  tailSchema,
} from "../../engine/contracts/conversation-cursor.ts";
import {
  canonicalJson,
  definitionSchema,
  DomainError,
  queryResultSchema,
  runtimeQuerySchema,
  surfaceCallSchema,
  type ArtifactPort,
  type AssignmentRef,
  type ArtifactRef,
  type CallerAuthority,
} from "../../engine/contracts/index.ts";
import { processArtifacts } from "../../engine/backends/process-transport.ts";
import { Runtime } from "../../engine/runtime/index.ts";
import { ConversationQueries } from "../../engine/runtime/queries.ts";
import { bindRuntime } from "../../engine/sources/runtime.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { parseConversationManifest, storeConversation } from "../../engine/storage/conversation.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { DurableStore } from "../../engine/storage/index.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { piFixture } from "./rewrite-pi-fixture.ts";
import { UiSource, uiState } from "./rewrite-ui-fixture.ts";

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function conversationArtifacts() {
  const values = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const artifacts: ArtifactPort = {
    async put(bytes) {
      const ref = { digest: digestBytes(bytes), size: bytes.length };
      values.set(ref.digest, bytes);
      return ref;
    },
    async read(ref) {
      reads.push(ref.digest);
      const bytes = values.get(ref.digest);
      assert(bytes, "a cursor can only read retained artifacts");
      assert.equal(bytes.length, ref.size);
      assert.equal(digestBytes(bytes), ref.digest);
      return bytes;
    },
  };
  return { artifacts, values, reads };
}

test("conversation pagination binds an immutable snapshot to its assignment and runtime", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const ref: AssignmentRef = { run: "pagination", worker: "worker", assignment: 1 };
  const entries = Array.from({ length: 205 }, (_, index) => ({
    id: `${index}`,
    text: `Entry ${index}`,
  }));
  const artifact = await artifacts.put(
    Buffer.from(canonicalJson({ schemaVersion: 1, ref, entries })),
  );
  const queries = new ConversationQueries(artifacts);
  const first = await queries.query(
    { kind: "conversation", ref },
    { source: "assignment", artifact },
  );
  assert.equal(first.entries.length, 100);
  assert.equal(first.complete, false);
  assert(first.cursor);
  assert(first.artifact);
  first.ref.worker = "caller-edit";
  first.artifact.size = 0;
  assert.equal(ref.worker, "worker");
  assert(artifact.size > 0);
  const replacement = await artifacts.put(
    Buffer.from(canonicalJson({ schemaVersion: 1, ref, entries: [] })),
  );
  const second = await queries.query(
    { kind: "conversation", ref, cursor: first.cursor },
    { source: "assignment", artifact: replacement },
  );
  assert(second.cursor);
  const last = await queries.query({ kind: "conversation", ref, cursor: second.cursor });
  assert.deepEqual([...first.entries, ...second.entries, ...last.entries], entries);
  assert.equal(last.complete, true);
  assert.equal(last.cursor, undefined);
  assert.equal(reads.length, 1, "One validated artifact serves every retained page");
  const original = structuredClone(second.entries);
  const edited = second.entries[0];
  assert(edited && typeof edited === "object" && !Array.isArray(edited));
  edited.text = "Caller edit must not change the cached snapshot";
  const repeated = await queries.query({ kind: "conversation", ref, cursor: first.cursor });
  assert.deepEqual(repeated.entries, original);
  assert.equal(reads.length, 1);
  for (const request of [
    { kind: "conversation" as const, ref: { ...ref, assignment: 2 }, cursor: first.cursor },
    { kind: "conversation" as const, ref, cursor: `${first.cursor.slice(0, -5)}wrong` },
  ])
    await assert.rejects(
      queries.query(request),
      (error: unknown) => error instanceof DomainError && error.code === "invalid_input",
    );
  await assert.rejects(
    new ConversationQueries(artifacts).query({ kind: "conversation", ref, cursor: first.cursor }),
    /fresh first page/,
  );
  await assert.rejects(
    queries.query(
      { kind: "conversation", ref: { ...ref, assignment: 2 } },
      { source: "assignment", artifact },
    ),
    /another assignment/,
  );
  const incomplete = await artifacts.put(Buffer.from('{"type":"session","id":"fixture"}'));
  await assert.rejects(
    queries.query({ kind: "conversation", ref }, { source: "checkpoint", artifact: incomplete }),
    /incomplete record/,
  );
});

test("conversation cache retains immutable pages and rechecks evidence on a fresh first page", async () => {
  const { artifacts, values, reads } = conversationArtifacts();
  const ref = { run: "pagination", worker: "worker", assignment: 1 };
  const entries = Array.from({ length: 101 }, (_, index) => ({ text: `Entry ${index}` }));
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, ref, entries }));
  const artifact = await artifacts.put(bytes);
  const queries = new ConversationQueries(artifacts);
  const first = await queries.query(
    { kind: "conversation", ref },
    { source: "assignment", artifact: { size: artifact.size, digest: artifact.digest } },
  );
  assert(first.cursor);
  values.set(artifact.digest, Buffer.from("Corrupt retained bytes"));
  const last = await queries.query({ kind: "conversation", ref, cursor: first.cursor });
  assert.deepEqual(last.entries, entries.slice(100));
  assert.equal(reads.length, 1, "Cursor pages retain the previously verified snapshot");
  await assert.rejects(
    queries.query({ kind: "conversation", ref }, { source: "assignment", artifact }),
    /cannot be read/,
  );
  await assert.rejects(
    queries.query({ kind: "conversation", ref, cursor: first.cursor }),
    /cannot be read/,
  );
  values.set(artifact.digest, bytes);
  assert.deepEqual(
    (await queries.query({ kind: "conversation", ref, cursor: first.cursor })).entries,
    entries.slice(100),
    "A failed read does not poison future retries",
  );
});

test("conversation cache coalesces concurrent reads and releases snapshots when cleared", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const ref = { run: "pagination", worker: "worker", assignment: 1 };
  const artifact = await artifacts.put(
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        ref,
        entries: Array.from({ length: 201 }, (_, id) => id),
      }),
    ),
  );
  let gate = deferred();
  const queries = new ConversationQueries({
    async read(artifact) {
      const bytes = await artifacts.read(artifact);
      await gate.promise;
      return bytes;
    },
  });
  const request = { kind: "conversation" as const, ref };
  const snapshot = { source: "assignment" as const, artifact };
  const first = queries.query(request, snapshot);
  const concurrent = queries.query(request, snapshot);
  assert.equal(reads.length, 1);
  gate.resolve();
  const page = await first;
  assert.deepEqual(await concurrent, page);
  assert(page.cursor);
  queries.clear();
  gate = deferred();
  const pending = queries.query({ ...request, cursor: page.cursor });
  assert.equal(reads.length, 2);
  queries.clear();
  gate.resolve();
  assert.deepEqual(
    (await pending).entries,
    Array.from({ length: 100 }, (_, i) => i + 100),
  );
  await queries.query({ ...request, cursor: page.cursor });
  assert.equal(reads.length, 3, "A read started before clear cannot repopulate the cache");
});

test("conversation cache evicts old snapshots without invalidating signed cursors", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const queries = new ConversationQueries(artifacts);
  const pages = [];
  for (let assignment = 1; assignment <= 9; assignment++) {
    const ref = { run: "pagination", worker: "worker", assignment };
    const entries = Array.from({ length: 101 }, (_, index) => `${assignment}/${index}`);
    const artifact = await artifacts.put(
      Buffer.from(JSON.stringify({ schemaVersion: 1, ref, entries })),
    );
    pages.push(
      await queries.query({ kind: "conversation", ref }, { source: "assignment", artifact }),
    );
  }
  assert.equal(reads.length, 9);
  const latest = pages.at(-1);
  assert(latest?.cursor);
  await queries.query({ kind: "conversation", ref: latest.ref, cursor: latest.cursor });
  assert.equal(reads.length, 9, "Recent snapshots remain available without IO");
  const oldest = pages[0];
  assert(oldest.cursor);
  const final = await queries.query({
    kind: "conversation",
    ref: oldest.ref,
    cursor: oldest.cursor,
  });
  assert.deepEqual(final.entries, ["1/100"]);
  assert.equal(reads.length, 10, "An evicted snapshot is verified again from retained evidence");
});

for (const { corrupt, clear } of [
  { corrupt: false, clear: false },
  { corrupt: true, clear: false },
  { corrupt: false, clear: true },
])
  test(`fresh conversation requests verify fully after joining an evicted cursor load (corrupt=${corrupt}, clear=${clear})`, async () => {
    const { artifacts, values, reads } = conversationArtifacts();
    const ref = { run: "concurrent-pages", worker: "worker", assignment: 1 };
    const entries = Array.from({ length: 600 }, (_, index) => ({
      type: "message",
      id: `entry-${index}`,
      parentId: index ? `entry-${index - 1}` : null,
      message: { content: "x".repeat(1000) },
    }));
    const bytes = Buffer.from(
      [{ type: "session", id: "concurrent-session" }, ...entries]
        .map((value) => JSON.stringify(value))
        .join("\n") + "\n",
    );
    const artifact = await storeConversation(
      bytes,
      { kind: "pi", session: "concurrent-session" },
      artifacts,
    );
    const manifest = parseConversationManifest(await artifacts.read(artifact));
    assert(manifest);
    const last = manifest.chunks.at(-1);
    assert(last && last.firstEntry > 200, "Damage stays outside both requested pages");
    const retained = values.get(last.artifact.digest);
    assert(retained);
    const started = deferred();
    const release = deferred();
    let paused = false;
    const queries = new ConversationQueries({
      async read(reference) {
        if (paused && reference.digest === artifact.digest) {
          started.resolve();
          await release.promise;
        }
        return artifacts.read(reference);
      },
    });
    const request = { kind: "conversation" as const, ref };
    const snapshot = { source: "checkpoint" as const, artifact };
    const first = await queries.query(request, snapshot);
    assert(first.cursor);
    queries.clear();
    reads.length = 0;
    if (corrupt) values.set(last.artifact.digest, Buffer.from("Corrupted later chunk"));
    paused = true;
    const continued = queries.query({ ...request, cursor: first.cursor });
    await started.promise;
    const fresh = queries.query(request, snapshot);
    const concurrent = queries.query(request, snapshot);
    const verified = corrupt
      ? Promise.all([
          assert.rejects(fresh, /cannot be read/),
          assert.rejects(concurrent, /cannot be read/),
        ])
      : Promise.all([fresh, concurrent]).then((pages) => {
          for (const page of pages) assert.deepEqual(page.entries, entries.slice(0, 100));
        });
    if (clear) queries.clear();
    release.resolve();
    assert.deepEqual((await continued).entries, entries.slice(100, 200));
    await verified;
    assert.equal(
      reads.filter((digest) => digest === artifact.digest).length,
      2,
      "Fresh callers share one fully verified load after the cursor load",
    );
    if (clear) {
      await queries.query({ ...request, cursor: first.cursor });
      assert.equal(
        reads.filter((digest) => digest === artifact.digest).length,
        3,
        "A fresh read upgraded after clear cannot repopulate the cache",
      );
    }
    values.set(last.artifact.digest, retained);
    assert.deepEqual((await queries.query(request, snapshot)).entries, entries.slice(0, 100));
  });

test("conversation cache bounds retained source bytes and still pages oversized artifacts", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const queries = new ConversationQueries(artifacts);
  const ref = { run: "pagination", worker: "worker", assignment: 1 };
  const entries = ["x".repeat(17 * 1024 * 1024), ...Array.from({ length: 100 }, (_, i) => i)];
  const artifact = await artifacts.put(
    Buffer.from(JSON.stringify({ schemaVersion: 1, ref, entries })),
  );
  const page = await queries.query(
    { kind: "conversation", ref },
    { source: "assignment", artifact },
  );
  assert(page.cursor);
  const last = await queries.query({ kind: "conversation", ref, cursor: page.cursor });
  assert.deepEqual(last.entries, [99]);
  assert.equal(last.complete, true);
  assert.equal(reads.length, 2, "Oversized snapshots remain readable but are not retained in RAM");
});

test("single-file transcripts preserve the effective root array and JSON normalization across pages", async () => {
  const { artifacts } = conversationArtifacts();
  const ref = { run: "pages", worker: "reader", assignment: 1 };
  const request = { kind: "conversation" as const, ref };
  const metadata = '"schemaVersion":1,"ref":' + JSON.stringify(ref);
  const special = [
    JSON.stringify({ text: '}],\\"\\\\"\\\\\\"[,"🍬', other: [{ entries: ["[]"] }] }),
    '{"__proto__":1,"safe":[-0,{"\\u005f_proto__":true,"constructor":"own"}]}',
    '[null,false,"\\u0000",1.0e-3,{"key":2,"key":3}]',
    "[".repeat(135) + "1" + "]".repeat(135),
  ];
  const values = Array.from({ length: 201 }, (_, i) => special[i % special.length]).join(",\n");
  const rows = "[" + " ".repeat(132 * 1024) + values + "]";
  const variants = [
    '{"entries" \r\n :\t' + rows + "," + metadata + "}",
    "{" + metadata + ',"entries":' + rows + ',"entries":[null]}',
    '{"nested":{"entries":[1]},"entries":' + rows + "," + metadata + "}",
    "{" + metadata + ',"\\u0065ntries":' + rows + "}",
    "{" + metadata + ',"entries":' + rows + ',"extra":"' + "x".repeat(65536) + '"}',
  ];
  for (const text of variants) {
    const queries = new ConversationQueries(artifacts);
    const artifact = await artifacts.put(Buffer.from(text));
    const expected = z.array(z.json()).parse(JSON.parse(text).entries);
    let page = await queries.query(request, { source: "assignment", artifact });
    const entries = [...page.entries];
    while (page.cursor) {
      page = await queries.query({ ...request, cursor: page.cursor });
      entries.push(...page.entries);
    }
    assert(page.complete);
    assert.deepEqual(entries, expected);
  }

  for (const last of ["", "1e999", "[}", "not-json", '{"bad":1,}']) {
    const text =
      "{" + metadata + ',"entries":[' + " ".repeat(132 * 1024) + "0,".repeat(200) + last + "]}";
    const artifact = await artifacts.put(Buffer.from(text));
    await assert.rejects(
      new ConversationQueries(artifacts).query(request, { source: "assignment", artifact }),
      { code: "context_unavailable" },
    );
  }
});

test("oversized Pi cursors share only the active read and check corruption outside their page", async () => {
  const ref = { run: "pages", worker: "reader", assignment: 1 };
  const request = { kind: "conversation" as const, ref };
  const records = Array.from({ length: 201 }, (_, i) => ({
    id: "m" + i,
    type: "message",
    parentId: i ? "m" + (i - 1) : null,
    data: { i },
  }));
  const source = Buffer.from(
    '{"type":"session","id":"large"}\r\n' +
      records.map((v) => JSON.stringify(v)).join("\r\n") +
      " ".repeat(16 * 1024 * 1024) +
      "\r\n",
  );
  const artifact = { size: source.length, digest: digestBytes(source) };
  const snapshot = { source: "checkpoint" as const, artifact };
  let reads = 0;
  const queries = new ConversationQueries({
    async read(target) {
      assert.deepEqual(target, artifact);
      reads++;
      return source;
    },
  });
  const first = await queries.query(request, snapshot);
  assert(first.cursor);
  const next = { ...request, cursor: first.cursor };
  const [a, b, again] = await Promise.all([
    queries.query(next),
    queries.query(next),
    queries.query(request, snapshot),
  ]);
  assert.equal(reads, 2);
  assert.deepEqual(a.entries, records.slice(100, 200));
  assert.deepEqual(b.entries, a.entries);
  assert.deepEqual(again.entries, first.entries);
  assert.notEqual(a.entries[0], b.entries[0]);
  source[source.length - 1] = 32;
  await assert.rejects(queries.query(next), { code: "context_unavailable" });
  await assert.rejects(queries.query(request, snapshot), { code: "context_unavailable" });
  source[source.length - 1] = 10;
  assert(a.cursor);
  queries.clear();
  const tail = await queries.query({ ...request, cursor: a.cursor });
  assert(tail.complete);
  assert.deepEqual(tail.entries, records.slice(200));
  await assert.rejects(
    new ConversationQueries({
      async read() {
        return source;
      },
    }).query(next),
    { code: "invalid_input" },
  );
});

test("a later indexed cursor cannot join a read that already captured old bytes", async () => {
  const ref = { run: "pages", worker: "reader", assignment: 1 };
  const request = { kind: "conversation" as const, ref };
  const bytes = Buffer.from(
    '{"entries":[' +
      " ".repeat(16 * 1024 * 1024) +
      "0,".repeat(100) +
      '"end"],"ref":' +
      JSON.stringify(ref) +
      ',"schemaVersion":1}',
  );
  const artifact = { size: bytes.length, digest: digestBytes(bytes) };
  const started = deferred();
  const release = deferred();
  let reads = 0;
  const queries = new ConversationQueries({
    async read() {
      if (++reads === 2) {
        const earlier = Buffer.from(bytes);
        started.resolve();
        await release.promise;
        return earlier;
      }
      return bytes;
    },
  });
  const first = await queries.query(request, { source: "assignment", artifact });
  assert(first.cursor);
  const next = { ...request, cursor: first.cursor };
  const before = queries.query(next);
  await started.promise;
  bytes[1000] = 9;
  const after = assert.rejects(queries.query(next), { code: "context_unavailable" });
  release.resolve();
  assert.deepEqual((await before).entries, ["end"]);
  await after;
  assert.equal(reads, 3);
  bytes[1000] = 32;
  assert.deepEqual((await queries.query(next)).entries, ["end"]);
});

test("indexed file reads check the whole artifact and EOF even when the requested page is unchanged", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-transcript-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = processArtifacts(directory);
  const ref = { run: "pages", worker: "reader", assignment: 1 };
  const bytes = Buffer.from(
    '{"entries":[' +
      " ".repeat(16 * 1024 * 1024) +
      "0,".repeat(100) +
      '"end"],"ref":' +
      JSON.stringify(ref) +
      ',"schemaVersion":1}',
  );
  const artifact = await artifacts.put(bytes);
  const queries = new ConversationQueries(artifacts);
  const page = await queries.query(
    { kind: "conversation", ref },
    { source: "assignment", artifact },
  );
  assert(page.cursor);
  const request = { kind: "conversation" as const, ref, cursor: page.cursor };
  const [tail, fresh] = await Promise.all([
    queries.query(request),
    queries.query({ kind: "conversation", ref }, { source: "assignment", artifact }),
  ]);
  assert.deepEqual(tail.entries, ["end"]);
  assert.deepEqual(fresh.entries, page.entries);
  const file = await open(join(directory, "artifacts", artifact.digest), "r+");
  try {
    await file.write(Buffer.from("\t"), 0, 1, 1024);
    await assert.rejects(queries.query(request), { code: "context_unavailable" });
    await file.write(Buffer.from(" "), 0, 1, 1024);
    await file.write(Buffer.from(" "), 0, 1, bytes.length);
    await assert.rejects(queries.query(request), { code: "context_unavailable" });
    await file.truncate(bytes.length - 1);
    await assert.rejects(queries.query(request), { code: "context_unavailable" });
    await file.write(bytes.subarray(-1), 0, 1, bytes.length - 1);
    assert.deepEqual((await queries.query(request)).entries, ["end"]);
  } finally {
    await file.close();
  }
});

test("a fresh file query verifies cached entries again and drops them on failure", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pinata-cached-entries-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = processArtifacts(directory);
  const ref = { run: "pages", worker: "reader", assignment: 1 };
  const entries = Array.from({ length: 101 }, (_, id) => ({ id, note: ["original"] }));
  const raw = JSON.stringify({ schemaVersion: 1, ref, entries }) + " ".repeat(2 * 1024 * 1024);
  const artifact = await artifacts.put(Buffer.from(raw));
  const queries = new ConversationQueries(artifacts);
  const request = { kind: "conversation" as const, ref };
  const snapshot = { source: "assignment" as const, artifact };
  const first = await queries.query(request, snapshot);
  assert(first.cursor);
  const head = first.entries[0];
  assert(head && typeof head === "object" && "note" in head && Array.isArray(head.note));
  head.note.push("caller edit");
  assert.deepEqual((await queries.query(request, snapshot)).entries, entries.slice(0, 100));
  const file = await open(join(directory, "artifacts", artifact.digest), "r+");
  try {
    // Still valid JSON with the same entries and length. Only the digest differs.
    await file.write(Buffer.from("\n"), 0, 1, artifact.size - 1);
    await assert.rejects(queries.query(request, snapshot), { code: "context_unavailable" });
    await assert.rejects(queries.query({ ...request, cursor: first.cursor }), {
      code: "context_unavailable",
    });
    await file.write(Buffer.from(" "), 0, 1, artifact.size - 1);
    assert.deepEqual(
      (await queries.query({ ...request, cursor: first.cursor })).entries,
      entries.slice(100),
    );
  } finally {
    await file.close();
  }
});

test("a single-file Pi first page validates late records across page boundaries", async () => {
  const { artifacts } = conversationArtifacts();
  const ref = { run: "pages", worker: "reader", assignment: 1 };
  const header = '{"type":"session","id":"large"}\n';
  const lines = Array.from({ length: 200 }, (_, i) =>
    JSON.stringify({ id: "m" + i, type: "message", parentId: i ? "m" + (i - 1) : null }),
  );
  const prefix = header + lines.join("\n") + "\n" + " ".repeat(132 * 1024);
  for (const tail of [
    '{"id":"m200","type":"message","parentId":"missing"}\n',
    '{"id":"m99","type":"message","parentId":"m199"}\n',
    '{"id":"m200","type":"message","parentId":null}',
    '{"id":"m200","type":"","parentId":null}\n',
    '{"id":"m200","type":"message",\n"parentId":null}\n',
    '{"id":"m200","type":"message","parentId":null,"bad":1e999}\n',
  ]) {
    const artifact = await artifacts.put(Buffer.from(prefix + tail));
    await assert.rejects(
      new ConversationQueries(artifacts).query(
        { kind: "conversation", ref },
        { source: "checkpoint", artifact },
      ),
      { code: "context_unavailable" },
    );
  }
});

test("freshly parsed conversation chunks preserve JSON schema normalization and errors", async () => {
  const { artifacts } = conversationArtifacts();
  const ref = { run: "read", worker: "worker", assignment: 1 };
  const metadata = {
    kind: "assignment" as const,
    ref,
    session: "one",
    fromEntry: null,
    throughEntry: "last",
  };
  const special = [
    '["\\u0000",null,true,-0,1e100,{"constructor":{"nested":false}}]',
    '{"__proto__":1,"value":[{"\\u005f_proto__":{"removed":true},"safe":0}]}',
    "[".repeat(135) + "1" + "]".repeat(135),
    '{"nested":{"own":1,"own":2},"__proto__":1e999}',
  ];
  const query = async (last: string) => {
    const bytes = Buffer.from(special.join("\n") + "\n" + "null\n".repeat(150) + last + "\n");
    const artifact = await storeConversation(bytes, metadata, artifacts);
    return new ConversationQueries(artifacts).query(
      { kind: "conversation", ref },
      { source: "assignment", artifact },
    );
  };
  const page = await query("false");
  assert.deepEqual(
    page.entries.slice(0, special.length),
    special.map((line) => z.json().parse(JSON.parse(line))),
  );
  await assert.rejects(query('{"usage":[{"cost":1e999}]}'), /cannot be read/);
});

test("only the exact published conversation can reuse JSON validation in a bound source", async (t) => {
  const world = await piFixture(t, async () => fauxAssistantMessage("unused"));
  const source = bindRuntime(world.runtime, world.caller);
  const ref = { run: source.run, worker: "worker", assignment: 1 };
  const input = { kind: "conversation" as const, ref };
  const request = { method: "query", input };
  const { artifacts } = conversationArtifacts();
  const bytes = Buffer.from(
    `{"schemaVersion":1,"ref":${JSON.stringify(ref)},"entries":[{"__proto__":1,"child":[-0,{"constructor":"own"}]}]}`,
  );
  const artifact = await artifacts.put(bytes);
  const page = await new ConversationQueries(artifacts).query(
    input,
    { source: "assignment", artifact },
    "frozen",
  );
  assert(Object.isFrozen(page));
  assert(Object.isFrozen(page.entries[0]));
  assert(!Object.isFrozen(ref));
  assert(!Object.isFrozen(artifact));
  let reply = page;
  t.mock.method(world.runtime, "query", async () => reply);
  const first = await source.request(request);
  assert(first.status === "ok" && first.response.method === "query");
  const copy = first.response.result;
  assert(copy.kind === "conversation");
  assert.deepEqual(copy, queryResultSchema.parse(page));
  const row = copy.entries[0];
  assert(row && typeof row === "object" && !Array.isArray(row) && Array.isArray(row.child));
  row.child.splice(0);
  assert.deepEqual(page.entries, [{ child: [-0, { constructor: "own" }] }]);
  assert.deepEqual(await source.request(request), {
    status: "ok",
    response: { method: "query", result: page },
  });

  reply = Object.freeze({ ...page, entries: [{ invalid: Number.POSITIVE_INFINITY }] });
  await assert.rejects(source.request(request), z.ZodError);
  reply = Object.freeze({ ...page, artifact: { ...artifact, size: -1 } });
  await assert.rejects(source.request(request), z.ZodError);
});

test("checkpoint pagination validates the full entry chain before serving cached pages", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const queries = new ConversationQueries(artifacts);
  const ref = { run: "pagination", worker: "worker", assignment: 1 };
  const entries = Array.from({ length: 201 }, (_, index) => ({
    type: "message",
    id: `entry-${index}`,
    parentId: index ? `entry-${index - 1}` : null,
    message: { content: `Entry ${index}` },
  }));
  const checkpoint = (values: typeof entries) =>
    Buffer.from(
      [{ type: "session", id: "checkpoint" }, ...values]
        .map((value) => JSON.stringify(value))
        .join("\n") + "\n",
    );
  const artifact = await artifacts.put(checkpoint(entries));
  let page = await queries.query({ kind: "conversation", ref }, { source: "checkpoint", artifact });
  const found = [...page.entries];
  while (page.cursor) {
    page = await queries.query({ kind: "conversation", ref, cursor: page.cursor });
    found.push(...page.entries);
  }
  assert.deepEqual(found, entries);
  assert.equal(reads.length, 1);
  entries[200].parentId = "missing";
  const corrupt = await artifacts.put(checkpoint(entries));
  await assert.rejects(
    queries.query({ kind: "conversation", ref }, { source: "checkpoint", artifact: corrupt }),
    /broken entry chain/,
  );
});

test("definition queries expose validated discovery metadata without mutating returned objects", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-query-definitions-")));
  const definition = definitionSchema.parse({
    schemaVersion: 1,
    name: "fixture",
    handoffDescription: "Scripted fixture",
    instructions: "Read the task.",
  });
  const summary = {
    definition,
    path: join(directory, "fixture.md"),
    digest: digestBytes(Buffer.from("fixture")),
  };
  const caller: CallerAuthority = {
    id: "viewer",
    kind: "viewer",
    run: "definitions",
    grants: {
      access: "read",
      tools: [],
      workspaces: ["shared"],
      inheritContext: false,
      memory: { scope: "none", access: "read" },
      delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
    },
  };
  const runtime = await Runtime.open({
    directory,
    manifest: {
      schemaVersion: 1,
      run: caller.run,
      workspace: directory,
      store: directory,
      createdAt: new Date().toISOString(),
    },
    discoverDefinitions: async () => [summary],
  });
  t.after(async () => {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  const result = await runtime.query({ kind: "definitions" }, caller);
  assert.deepEqual(result, { kind: "definitions", definitions: [summary] });
  queryResultSchema.parse(result);
  assert.equal(result.kind, "definitions");
  if (result.kind !== "definitions") return;
  assert.throws(() => {
    result.definitions[0].definition.instructions = "Changed";
  }, TypeError);
  assert.equal(summary.definition.instructions, "Read the task.");
});

test(
  "conversation queries read live checkpoints and preserve exact assignment transcripts across continuation",
  { timeout: 30_000 },
  async (t) => {
    const entered = deferred();
    const release = deferred();
    const world = await piFixture(t, async (_context, _options, state) => {
      if (state.callCount === 1) {
        entered.resolve();
        await release.promise;
      }
      return fauxAssistantMessage(`Scripted reply ${state.callCount}`);
    });
    const created = await world.runtime.execute(
      {
        requestId: "create",
        command: {
          kind: "create",
          workers: [{ id: "worker", agent: "fixture", task: "First assignment" }],
        },
      },
      world.caller,
    );
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const ref: AssignmentRef = { run: world.caller.run, worker: "worker", assignment: 1 };
    try {
      await entered.promise;
      let live = await world.runtime.query({ kind: "conversation", ref }, world.caller);
      for (
        let retry = 0;
        retry < 100 && live.kind === "conversation" && live.source === "unavailable";
        retry++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        live = await world.runtime.query({ kind: "conversation", ref }, world.caller);
      }
      assert.equal(live.kind, "conversation");
      if (live.kind !== "conversation") throw new Error("Expected a conversation response");
      assert.equal(live.source, "checkpoint");
      assert(live.artifact);
      assert(live.entries.length > 0);
      const readArtifact = DurableStore.prototype.readArtifact;
      const previewReads: string[] = [];
      const read = t.mock.method(
        DurableStore.prototype,
        "readArtifact",
        async function (this: DurableStore, artifact: ArtifactRef) {
          previewReads.push(artifact.digest);
          return readArtifact.call(this, artifact);
        },
      );
      const preview = await world.runtime.query(
        { kind: "conversation_preview", ref },
        world.caller,
      );
      read.mock.restore();
      assert.equal(
        previewReads.includes(live.artifact.digest),
        false,
        "a preview must not scan the whole worker checkpoint",
      );
      assert.equal(preview.kind, "conversation_preview");
      if (preview.kind !== "conversation_preview") throw new Error("Expected a preview");
      assert.equal(preview.source, "assignment", "live previews carry an assignment transcript");
      assert(preview.artifact && previewReads.includes(preview.artifact.digest));
      assert.equal(
        preview.message,
        undefined,
        "an unanswered assignment must not borrow earlier context",
      );
      assert.equal((await world.runtime.query({ kind: "status" }, world.caller)).kind, "status");
    } finally {
      release.resolve();
    }
    assert.equal(
      (await world.runtime.wait({ workers: ["worker"] }, world.caller, AbortSignal.timeout(10_000)))
        .status,
      "settled",
    );
    const first = await world.runtime.query({ kind: "conversation", ref }, world.caller);
    assert.equal(first.kind, "conversation");
    if (first.kind !== "conversation") throw new Error("Expected a conversation response");
    assert.equal(first.source, "assignment");
    assert.match(JSON.stringify(first.entries), /Scripted reply 1/);
    const followed = await world.runtime.execute(
      {
        requestId: "follow",
        command: {
          kind: "follow_up",
          worker: "worker",
          messageId: "follow",
          text: "Second assignment",
        },
      },
      world.caller,
    );
    assert.equal(followed.status, "accepted", JSON.stringify(followed));
    assert.equal(
      (await world.runtime.wait({ workers: ["worker"] }, world.caller, AbortSignal.timeout(10_000)))
        .status,
      "settled",
    );
    assert.deepEqual(await world.runtime.query({ kind: "conversation", ref }, world.caller), first);
    const second = await world.runtime.query(
      { kind: "conversation", ref: { ...ref, assignment: 2 } },
      world.caller,
    );
    assert.equal(second.kind, "conversation");
    if (second.kind !== "conversation") throw new Error("Expected a conversation response");
    assert.match(JSON.stringify(second.entries), /Scripted reply 2/);
    const firstIds = new Set(
      first.entries.map((entry) =>
        entry && typeof entry === "object" && !Array.isArray(entry) ? entry.id : undefined,
      ),
    );
    for (const entry of second.entries) {
      assert(entry && typeof entry === "object" && !Array.isArray(entry));
      assert.equal(firstIds.has(entry.id), false, "follow-up transcript contains only new entries");
    }
    const saved = await openSavedSource(world.storeDirectory);
    const direct = bindRuntime(world.runtime, { ...world.caller, kind: "viewer" });
    const request = { method: "query", input: { kind: "conversation", ref } };
    const retained = await saved.request(request);
    const attached = await direct.request(request);
    assert.deepEqual(retained, attached);
    for (const reply of [retained, attached]) {
      assert(reply.status === "ok" && reply.response.method === "query");
      const page = reply.response.result;
      assert(page.kind === "conversation" && page.artifact);
      page.artifact.size = 0;
      page.entries.length = 0;
    }
    const expected = { status: "ok", response: { method: "query", result: first } };
    assert.deepEqual(await saved.request(request), expected);
    assert.deepEqual(await direct.request(request), expected);
    for (const [assignment, text] of [
      [1, "Scripted reply 1"],
      [2, "Scripted reply 2"],
    ] as const) {
      const previewRequest = {
        method: "query",
        input: { kind: "conversation_preview", ref: { ...ref, assignment } },
      };
      const livePreview = await direct.request(previewRequest);
      assert.deepEqual(await saved.request(previewRequest), livePreview);
      assert.equal(livePreview.status, "ok");
      if (
        livePreview.status !== "ok" ||
        livePreview.response.method !== "query" ||
        livePreview.response.result.kind !== "conversation_preview"
      )
        throw new Error("Expected a preview");
      assert.equal(livePreview.response.result.message?.text, text);
    }
    await assert.rejects(
      world.runtime.query(
        { kind: "conversation", ref: { ...ref, run: "elsewhere" } },
        world.caller,
      ),
      /Unknown conversation assignment/,
    );
  },
);

test("large chunked conversations page only overlapping chunks after cache eviction and detect changed evidence", async () => {
  const { artifacts, reads, values } = conversationArtifacts();
  const ref = { run: "chunk-pages", worker: "reader", assignment: 1 };
  const entries = Array.from({ length: 1000 }, (_, index) => ({ index, text: "x".repeat(17_000) }));
  const artifact = await storeConversation(
    Buffer.from(entries.map((entry) => JSON.stringify(entry) + "\n").join("")),
    { kind: "assignment", ref, session: "session", fromEntry: null, throughEntry: "last" },
    artifacts,
  );
  const manifest = parseConversationManifest(await artifacts.read(artifact));
  assert(manifest && manifest.content.size > 16 * 1024 * 1024);
  const queries = new ConversationQueries(artifacts);
  const first = await queries.query(
    { kind: "conversation", ref },
    { source: "assignment", artifact },
  );
  assert.deepEqual(first.entries, entries.slice(0, 100));
  assert(first.cursor);
  queries.clear();
  reads.length = 0;
  const second = await queries.query({ kind: "conversation", ref, cursor: first.cursor });
  assert.deepEqual(second.entries, entries.slice(100, 200));
  const readBytes = reads.reduce((total, digest) => total + values.get(digest)!.length, 0);
  assert(readBytes < 3 * 1024 * 1024, `Read only the page's chunks: ${readBytes}`);
  assert(reads.length < 20);
  assert(second.cursor);
  const damaged = manifest.chunks.find(
    (chunk) => chunk.firstEntry <= 200 && chunk.firstEntry + chunk.entries > 200,
  )!;
  const original = values.get(damaged.artifact.digest)!;
  values.set(damaged.artifact.digest, new Uint8Array(original.length));
  await assert.rejects(
    queries.query({ kind: "conversation", ref, cursor: second.cursor }),
    /cannot be read/,
  );
  values.delete(damaged.artifact.digest);
  await assert.rejects(
    queries.query({ kind: "conversation", ref }, { source: "assignment", artifact }),
    /cannot be read/,
  );
  values.set(damaged.artifact.digest, original);
  await assert.rejects(
    queries.query({
      kind: "conversation",
      ref: { ...ref, worker: "other" },
      cursor: second.cursor,
    }),
    /invalid for this runtime/,
  );
});

test("following a verified transcript skips only shared chunks with an independently signed cursor", async (t) => {
  const { artifacts, values, reads } = conversationArtifacts();
  const queries = new ConversationQueries(artifacts);
  const source = new UiSource(uiState(1));
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  const ref = router.selected;
  assert(ref);
  const rows = Array.from({ length: 650 }, (_, i) => ({
    message: { role: "user", content: "🍭" + i },
  }));
  const store = () =>
    storeConversation(
      Buffer.from(rows.map((row) => JSON.stringify(row) + "\n").join("")),
      { kind: "assignment", ref, session: "one", fromEntry: null, throughEntry: "last" },
      artifacts,
    );
  const snapshot = { source: "assignment" as const, artifact: await store() };
  let first: string | undefined;
  let resumed: string | undefined;
  source.respond = async (input) => {
    const call = surfaceCallSchema.parse(input);
    assert(call.method === "query");
    const request = runtimeQuerySchema.parse(call.input);
    assert(request.kind === "conversation");
    const result = await queries.query(request, snapshot);
    if (!request.cursor) first = result.cursor;
    else resumed = request.cursor;
    return { status: "ok", response: { method: "query", result: structuredClone(result) } };
  };
  async function refresh(calls: number) {
    source.calls.length = 0;
    await router.loadConversation();
    const view = router.conversation();
    assert(!view.error, view.error);
    assert(view.page?.complete);
    assert.deepEqual(view.page.entries, rows);
    assert.equal(source.calls.length, calls);
  }
  await refresh(7);
  rows[649].message.content += "x";
  snapshot.artifact = await store();
  const manifest = parseConversationManifest(await artifacts.read(snapshot.artifact));
  assert(manifest);
  reads.length = 0;
  await refresh(2);
  for (const chunk of manifest.chunks) assert(reads.includes(chunk.artifact.digest));
  assert(first && resumed && first !== resumed);
  const page = (cursor: string) => ({ kind: "conversation" as const, ref, cursor });
  assert.deepEqual((await queries.query(page(first))).entries, rows.slice(100, 200));
  assert.deepEqual((await queries.query(page(resumed))).entries, rows.slice(640));
  await assert.rejects(queries.query(page(resumed + "!")), /invalid for this runtime/);
  await assert.rejects(
    queries.query(page(resumed.slice(0, -8) + "modified")),
    /invalid for this runtime/,
  );
  await assert.rejects(
    queries.query({ ...page(resumed), ref: { ...ref, assignment: 2 } }),
    /invalid for this runtime/,
  );
  await assert.rejects(
    new ConversationQueries(artifacts).query(page(resumed)),
    /invalid for this runtime/,
  );
  const end = manifest.chunks.at(-1);
  assert(end);
  const damaged = end.artifact.digest;
  const retained = values.get(damaged);
  assert(retained);
  values.set(damaged, Buffer.alloc(retained.length));
  await assert.rejects(queries.query(page(resumed)), /cannot be read/);
  values.set(damaged, retained);
  await refresh(1);
  rows[0].message.content = "other";
  snapshot.artifact = await store();
  await refresh(7);
  rows[649].message.content += "y";
  snapshot.artifact = await store();
  queries.clear();
  await refresh(7);
  rows[257].message.content = "middle";
  snapshot.artifact = await store();
  await refresh(5);
});

test("following a verified suffix rechecks the complete file chain and signs both boundaries", async (t) => {
  const { artifacts, values, reads } = conversationArtifacts();
  const queries = new ConversationQueries(artifacts);
  const source = new UiSource(uiState(1));
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  const ref = router.selected;
  assert(ref);
  const rows = Array.from({ length: 2050 }, (_, i) => ({ id: i, text: "candy " + i }));
  const store = () =>
    storeConversation(
      Buffer.from(rows.map((row) => JSON.stringify(row) + "\n").join("")),
      { kind: "assignment", ref, session: "one", fromEntry: null, throughEntry: "last" },
      artifacts,
    );
  const snapshot = { source: "assignment" as const, artifact: await store() };
  const original = snapshot.artifact;
  let forge = false;
  let disconnect = false;
  let first: string | undefined;
  let resumed: string | undefined;
  source.respond = async (input) => {
    const call = surfaceCallSchema.parse(input);
    assert(call.method === "query");
    const request = runtimeQuerySchema.parse(call.input);
    assert(request.kind === "conversation");
    const result = await queries.query(request, snapshot);
    if (!request.cursor) {
      first = result.cursor;
      if (forge) {
        assert(first);
        const [payload, signature] = first.split(".");
        const decoded = z
          .looseObject({ tail: tailSchema })
          .parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
        assert.equal(decoded.tail.from, 128);
        decoded.tail.from = 1;
        decoded.tail.prefix = resumeDigest(original.digest, snapshot.artifact.digest, 1);
        result.cursor = cursorPayload(decoded) + "." + signature;
      }
    } else {
      if (disconnect && result.complete)
        throw new DomainError("context_unavailable", "Viewer disconnected");
      resumed = request.cursor;
    }
    return { status: "ok", response: { method: "query", result: structuredClone(result) } };
  };
  async function refresh(calls: number) {
    source.calls.length = 0;
    await router.loadConversation();
    const view = router.conversation();
    assert(!view.error, view.error);
    assert(view.page?.complete);
    assert.deepEqual(view.page.entries, rows);
    assert.equal(source.calls.length, calls);
  }
  await refresh(21);
  const prior = router.conversation().page;
  rows[117].text = "changed beyond page one";
  snapshot.artifact = await store();
  const manifest = parseConversationManifest(await artifacts.read(snapshot.artifact));
  assert(manifest);
  const middle = manifest.chunks[9].artifact;
  const bytes = values.get(middle.digest);
  assert(bytes);
  values.set(middle.digest, Buffer.alloc(bytes.length));
  await router.loadConversation();
  assert.match(router.conversation().error ?? "", /cannot be read/);
  assert.equal(router.conversation().page, prior);
  values.set(middle.digest, bytes);

  forge = true;
  await router.loadConversation();
  assert.match(router.conversation().error ?? "", /invalid for this runtime/);
  assert.equal(router.conversation().page, prior);
  forge = false;
  reads.length = 0;
  await refresh(3);
  for (const chunk of manifest.chunks) assert(reads.includes(chunk.artifact.digest));
  assert(first && resumed && first !== resumed);
  const page = (cursor: string) => ({ kind: "conversation" as const, ref, cursor });
  assert.deepEqual((await queries.query(page(first))).entries, rows.slice(100, 200));
  const end = await queries.query(page(resumed));
  assert(end.complete);
  assert.deepEqual(end.entries, []);
  await assert.rejects(queries.query(page(resumed + "!")), /invalid for this runtime/);
  await assert.rejects(
    queries.query({ ...page(resumed), ref: { ...ref, worker: "someone-else" } }),
    /invalid for this runtime/,
  );
  await assert.rejects(
    new ConversationQueries(artifacts).query(page(resumed)),
    /invalid for this runtime/,
  );
  const displayed = router.conversation().page;
  rows[531].text = "middle beyond an unchanged prefix";
  snapshot.artifact = await store();
  disconnect = true;
  await router.loadConversation();
  assert.match(router.conversation().error ?? "", /Viewer disconnected/);
  assert.equal(router.conversation().page, displayed);
  disconnect = false;
  await refresh(4);
  rows[0].text = "new beginning";
  rows[2049].text = "new end";
  snapshot.artifact = await store();
  await refresh(21);
  rows[0].text = "another beginning";
  rows.push({ id: rows.length, text: "longer" });
  snapshot.artifact = await store();
  await refresh(21);
});

test("chunked first pages validate Pi parent links beyond the requested page", async () => {
  const { artifacts } = conversationArtifacts();
  const header = { type: "session", id: "session", version: 3 };
  const entries = Array.from({ length: 300 }, (_, index) => ({
    type: "message",
    id: String(index),
    parentId: index === 250 ? "missing" : index ? String(index - 1) : null,
  }));
  const bytes = Buffer.from(
    [header, ...entries].map((entry) => JSON.stringify(entry) + "\n").join(""),
  );
  const artifact = await storeConversation(bytes, { kind: "pi", session: "session" }, artifacts);
  const queries = new ConversationQueries(artifacts);
  await assert.rejects(
    queries.query(
      { kind: "conversation", ref: { run: "run", worker: "reader", assignment: 1 } },
      { source: "checkpoint", artifact },
    ),
    /broken entry chain/,
  );
});

test("conversation pages and previews decode the exact bytes checked for a custom reader", async () => {
  const ref = { run: "read", worker: "worker", assignment: 1 };
  const entry = (content: string) => ({ type: "message", message: { role: "assistant", content } });
  const encode = (text: string) =>
    Buffer.from(JSON.stringify({ schemaVersion: 1, ref, entries: [entry(text)] }));
  const original = encode("right");
  const wrong = encode("wrong");
  const artifact = { digest: digestBytes(original), size: original.length };
  const snapshot = { source: "assignment" as const, artifact };
  const view = new Uint8Array(original);
  Object.defineProperty(view, "valueOf", { value: () => wrong });
  const queries = new ConversationQueries({
    async read() {
      return view;
    },
  });
  const request = { kind: "conversation" as const, ref };
  assert.deepEqual((await queries.query(request, snapshot)).entries, [entry("right")]);
  assert.equal((await queries.preview(ref, snapshot)).message?.text, "right");

  view.set(wrong);
  await assert.rejects(queries.query(request, snapshot), { code: "context_unavailable" });
  queries.clear();
  await assert.rejects(queries.preview(ref, snapshot), { code: "context_unavailable" });
});

test("a custom conversation reader cannot substitute the requested artifact", async () => {
  const ref = { run: "read", worker: "worker", assignment: 1 };
  const bytes = (text: string) =>
    Buffer.from(JSON.stringify({ schemaVersion: 1, ref, entries: [text] }));
  const { artifacts } = conversationArtifacts();
  const original = await artifacts.put(bytes("initial"));
  const other = await artifacts.put(bytes("changed"));
  const snapshot = { source: "assignment" as const, artifact: { ...original } };
  const queries = new ConversationQueries({
    async read(target) {
      Object.assign(target, other);
      return artifacts.read(target);
    },
  });
  await assert.rejects(queries.query({ kind: "conversation", ref }, snapshot), {
    code: "context_unavailable",
  });
  await assert.rejects(queries.preview(ref, snapshot), { code: "context_unavailable" });
  assert.deepEqual(snapshot.artifact, original);
});

test("a preview retains its requested assignment and reference across a delayed read", async () => {
  const ref = { run: "read", worker: "worker", assignment: 1 };
  const { artifacts } = conversationArtifacts();
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, ref, entries: [] }));
  const artifact = await artifacts.put(bytes);
  const snapshot = { source: "assignment" as const, artifact: { ...artifact } };
  const queries = new ConversationQueries(artifacts);
  const target = { ...ref };
  const pending = queries.preview(target, snapshot);
  target.worker = "other";
  snapshot.artifact.digest = "a".repeat(64);
  const preview = await pending;
  assert.deepEqual(preview.ref, ref);
  assert.deepEqual(preview.artifact, artifact);
  assert(preview.complete);
});

test("assistant previews exclude thinking, tool data and other assignments and cache immutable excerpts", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const ref: AssignmentRef = { run: "preview", worker: "reader", assignment: 2 };
  const entries = [
    { type: "message", message: { role: "assistant", content: "Earlier response" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Private reasoning" },
          { type: "text", text: "Latest answer" },
          { type: "toolCall", name: "bash", arguments: { command: "private tool input" } },
        ],
      },
    },
    { type: "message", message: { role: "toolResult", content: "Tool output" } },
    { type: "custom_message", customType: "pinata.input", content: "Coordinator instruction" },
  ];
  const artifact = await artifacts.put(
    Buffer.from(canonicalJson({ schemaVersion: 1, ref, entries })),
  );
  const queries = new ConversationQueries(artifacts);
  const snapshot = { source: "assignment" as const, artifact };
  const preview = await queries.preview(ref, snapshot);
  queryResultSchema.parse(preview);
  assert.deepEqual(preview.message, { text: "Latest answer", truncated: false });
  assert.equal(preview.complete, true);
  const count = reads.length;
  preview.message!.text = "Caller mutation";
  assert.equal((await queries.preview(ref, snapshot)).message?.text, "Latest answer");
  assert.equal(reads.length, count, "the same immutable artifact reuses its bounded excerpt");
  await assert.rejects(queries.preview({ ...ref, assignment: 1 }, snapshot), /another assignment/);
  const checkpoint = await queries.preview(ref, { source: "checkpoint", artifact });
  assert.equal(checkpoint.message, undefined);
  assert.equal(checkpoint.complete, false);
  queries.clear();
  await queries.preview(ref, snapshot);
  assert(reads.length > count);
});

test("preview scans are bounded, read only tail chunks and distinguish incomplete from empty", async () => {
  const { artifacts, reads } = conversationArtifacts();
  const ref: AssignmentRef = { run: "preview", worker: "reader", assignment: 1 };
  const queries = new ConversationQueries(artifacts);
  const store = (entries: unknown[]) =>
    storeConversation(
      Buffer.from(entries.map((entry) => JSON.stringify(entry) + "\n").join("")),
      { kind: "assignment", ref, session: "session", fromEntry: null, throughEntry: "last" },
      artifacts,
    );
  const tool = { type: "message", message: { role: "toolResult", content: "tool text" } };
  const assistant = { type: "message", message: { role: "assistant", content: "Final text" } };
  const artifact = await store([...Array.from({ length: 2_000 }, () => tool), assistant]);
  const preview = await queries.preview(ref, { source: "assignment", artifact });
  assert.equal(preview.message?.text, "Final text");
  assert.equal(reads.length, 2, "preview reads the manifest and the last chunk only");
  const noRecentText = await store([assistant, ...Array.from({ length: 2_000 }, () => tool)]);
  reads.length = 0;
  const incomplete = await queries.preview(ref, { source: "assignment", artifact: noRecentText });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.message, undefined);
  assert(reads.length <= 6, "a preview does not page the full transcript looking for old text");
  const empty = await queries.preview(ref, { source: "assignment", artifact: await store([tool]) });
  assert.equal(empty.complete, true);
  assert.equal(empty.message, undefined);
  const huge = { digest: "a".repeat(64), size: 3 * 1024 * 1024 };
  reads.length = 0;
  assert.equal(
    (await queries.preview(ref, { source: "assignment", artifact: huge })).complete,
    false,
  );
  assert.equal(reads.length, 0, "oversized monolithic evidence is not read for a preview");
  const long = await store([
    { type: "message", message: { role: "assistant", content: "🪅".repeat(5_000) } },
  ]);
  const clipped = await queries.preview(ref, { source: "assignment", artifact: long });
  assert.equal(clipped.message?.truncated, true);
  assert.equal(Array.from(clipped.message?.text ?? "").length, 4096);
});
