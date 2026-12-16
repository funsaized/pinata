import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalJson, digestValue } from "../../engine/contracts/digest.ts";
import { ChangeQueries } from "../../engine/runtime/changes.ts";
import { digestBytes } from "../../engine/storage/io.ts";

const ref = { run: "test", worker: "reader", assignment: 1 };
const blob = { digest: "1".repeat(64), size: 12 };
const file = (path: string) => ({ path, mode: "100644", blob });

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pinata-changes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "artifacts");
  await mkdir(directory);
  const query = new ChangeQueries(root);
  t.after(() => query.close());
  async function put(data: unknown) {
    const bytes = Buffer.from(canonicalJson(data));
    const digest = digestBytes(bytes);
    await writeFile(join(directory, digest), bytes);
    return { digest, size: bytes.length };
  }
  function manifest(entries: unknown[]) {
    const time = "2026-01-01T00:00:00Z";
    return put({
      schemaVersion: 1,
      entries,
      observation: {
        startedAt: time,
        endedAt: time,
        scope: [],
        status: "stable",
        fingerprint: digestValue({ entries, repository: null }),
      },
    });
  }
  async function save(before: unknown[], after: unknown[]) {
    const base = await manifest(before);
    const current = await manifest(after);
    const snapshot = await put({
      schemaVersion: 1,
      kind: "workspace-snapshot",
      ref,
      mode: "shared",
      root,
      base,
      manifest: current,
    });
    return { base, current, snapshot };
  }
  return { directory, query, save };
}

test("changes preserves path ordering, last duplicate and each manifest field", async (t) => {
  const { query, save } = await fixture(t);
  const link = { path: "z", mode: "160000", objectId: "b".repeat(40) };
  const changed = [
    { ...file("a"), objectId: "a".repeat(40) },
    { ...file("b"), blob: { ...blob, size: 11 } },
    { ...file("c"), blob: { ...blob, digest: "2".repeat(64) } },
    { ...file("d"), mode: "120000" },
    { ...link, objectId: "c".repeat(40) },
  ];
  const before = [file("a"), file("b"), file("c"), file("d"), link];
  const { snapshot } = await save(
    [file("lost"), file("unchanged"), ...before],
    [file("b"), file("🪅"), ...changed, file("unchanged")],
  );
  const rows: { path: string; before: unknown; after: unknown }[] = changed.map((after, i) => ({
    path: after.path,
    before: before[i],
    after,
  }));
  rows.splice(4, 0, { path: "lost", before: file("lost"), after: null });
  rows.push({ path: "🪅", before: null, after: file("🪅") });
  assert.deepEqual((await query.query(ref, snapshot)).changes, rows);
  await assert.rejects(query.query({ ...ref, assignment: 2 }, snapshot), {
    code: "context_unavailable",
  });
});

test("simultaneous inspections detach saved replies and verify every artifact again", async (t) => {
  const { directory, query, save } = await fixture(t);
  const before = Array.from({ length: 2048 }, (_, i) => file(String(i).padStart(4, "0")));
  const changed = { ...file("last"), mode: "100755" };
  const { base, current, snapshot } = await save(before, [...before, changed]);
  const other = await save(before, before);
  const live = () => query.query(ref, snapshot, "frozen");
  const [first, second, third] = await Promise.all([
    live(),
    query.query(ref, snapshot),
    query.query(ref, snapshot),
  ]);
  assert(Object.isFrozen(first.changes));
  assert(Object.isFrozen(first.changes[0].after));
  assert.deepEqual(first.changes, [{ path: "last", before: null, after: changed }]);
  assert.deepEqual(first, second);
  const item = second.changes[0].after;
  assert(item?.mode === "100755" && second.snapshot);
  const frozen = first.changes[0].after;
  assert(frozen?.mode === "100755" && Object.isFrozen(frozen.blob));
  item.blob.size = 0;
  second.changes.length = 0;
  Object.assign(second.snapshot, other.snapshot);
  assert.deepEqual(third, first);
  assert.deepEqual((await query.query(ref, other.snapshot)).changes, []);
  assert.deepEqual(await live(), first);
  for (const artifact of [base, current, snapshot]) {
    const path = join(directory, artifact.digest);
    const bytes = await readFile(path);
    const edited = Buffer.from(bytes);
    edited[edited.length - 1] ^= 1;
    for (const invalid of [edited, bytes.subarray(1), Buffer.concat([bytes, Buffer.from(" ")])]) {
      await writeFile(path, invalid);
      await assert.rejects(live(), { code: "conflict" });
      await writeFile(path, bytes);
      assert.deepEqual(await live(), first);
    }
  }
  const pending = live();
  query.close();
  assert.deepEqual(await pending, first);
});

test("a live large diff shares only frozen rows and still rejects damage", async (t) => {
  const { query, save, directory } = await fixture(t);
  const files = Array.from({ length: 1024 }, (_, i) => file(String(i).padStart(4, "0")));
  const { snapshot, current } = await save([], files);
  const live = () => query.query(ref, snapshot, "frozen");
  const first = await live();
  assert.equal(first.changes.length, files.length);
  const repeated = await live();
  assert.equal(repeated.changes, first.changes);
  assert(Object.isFrozen(repeated.changes.at(-1)?.after));
  const saved = await query.query(ref, snapshot);
  saved.changes.pop();
  assert.deepEqual(await live(), first);
  const path = join(directory, current.digest);
  const content = await readFile(path);
  const edited = Buffer.from(content);
  edited[edited.length - 2] ^= 1;
  await writeFile(path, edited);
  await assert.rejects(live(), { code: "conflict" });
  await writeFile(path, content);
  assert.deepEqual(await live(), first);
  const other = await save(files, files);
  assert.deepEqual((await query.query(ref, other.snapshot)).changes, []);
  assert.deepEqual(await live(), first);
});

test("matching manifest digests still require valid records", async (t) => {
  const { query, save } = await fixture(t);
  const invalid = [{ ...file("entry"), extra: "not allowed" }];
  const { snapshot } = await save(invalid, invalid);
  await assert.rejects(query.query(ref, snapshot), { name: "ZodError" });
});
