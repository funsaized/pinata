import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, digestValue } from "../../engine/contracts/digest.ts";
import {
  workspaceManifestSchema,
  type WorkspaceEntry,
  type WorkspaceManifest,
} from "../../engine/contracts/workspace.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { finishReplay } from "../../engine/storage/replay.ts";
import {
  decodeManifest,
  manifestBytes,
  observedManifest,
  readManifest,
  treeInput,
  validateManifest,
} from "../../engine/workspace/manifest.ts";

function fixture(count = 800): WorkspaceManifest {
  const entries: WorkspaceEntry[] = [];
  for (let index = 0; index < count; index++) {
    const path = "files/🍬-" + index + ".ts";
    const objectId = (index % 2 ? "a" : "b").repeat(index % 3 ? 40 : 64);
    if (index % 97 === 0) {
      entries.push({ path, mode: "160000", objectId });
      continue;
    }
    const modes = ["100644", "100755", "120000"] as const;
    entries.push({
      mode: modes[index % modes.length],
      path,
      blob: { digest: digestValue(path), size: index },
      ...(index % 5 ? { objectId } : {}),
    });
  }
  const stamp = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    entries,
    observation: {
      startedAt: stamp,
      endedAt: stamp,
      status: "stable",
      scope: ['},{"entries":[', "π", "\ud800"],
      fingerprint: digestValue({ entries, repository: null }),
    },
  };
}

async function read(bytes: Buffer): Promise<WorkspaceManifest> {
  const ref = { size: bytes.length, digest: digestBytes(bytes) };
  return readManifest(ref, {
    async put() {
      throw new Error("Unexpected publication");
    },
    async read(input) {
      assert.deepEqual(input, ref);
      return bytes;
    },
  });
}

test("a different valid manifest cannot replace the referenced bytes", async () => {
  const original = fixture(400);
  const alternate = structuredClone(original);
  alternate.entries[1].path = "files/🍬-x.ts";
  alternate.observation.fingerprint = digestValue({ entries: alternate.entries, repository: null });
  const bytes = Buffer.from(canonicalJson(original));
  const replacement = Buffer.from(canonicalJson(alternate));
  assert.equal(replacement.length, bytes.length);
  assert.deepEqual(await read(replacement), alternate);
  const ref = { size: bytes.length, digest: digestBytes(bytes) };
  const expected = { ...ref };
  await assert.rejects(
    readManifest(ref, {
      async put() {
        throw new Error("Unexpected write");
      },
      async read(input) {
        input.digest = digestBytes(replacement);
        return replacement;
      },
    }),
    { code: "conflict" },
  );
  assert.deepEqual(ref, expected);
});

test("large manifest blocks preserve canonical bytes and detach every trusted field", async () => {
  for (const count of [0, 255, 256, 257, 800]) {
    const input = fixture(count);
    const original = structuredClone(input);
    const bytes = Buffer.from(canonicalJson(input));
    const checked = treeInput(input);
    assert.notEqual(checked, input);
    input.observation.scope.length = 0;
    input.entries.splice(0);
    assert.deepEqual(checked, original);
    assert.deepEqual(await manifestBytes(checked), bytes);
    const saved = await read(bytes);
    assert.deepEqual(saved, original);
    assert.deepEqual(await manifestBytes(saved), bytes);
    if (count < 256) continue;
    const entry = saved.entries[1];
    assert(entry.mode !== "160000");
    assert.throws(() => entry.blob.size++, TypeError);
    assert.throws(() => saved.observation.scope.push("unsafe"), TypeError);
    assert.throws(() => saved.entries.reverse(), TypeError);
    const copy = structuredClone(saved);
    copy.entries[3].path = "substituted";
    Object.freeze(copy);
    assert.throws(() => treeInput(copy), /fingerprint/);
  }
});

test("large manifest decoding preserves legacy values and rejects malformed late entries", async () => {
  const input = fixture();
  const wire = canonicalJson(input);
  const steps = decodeManifest(Buffer.from(wire));
  assert.equal(steps.next().done, false);
  assert.deepEqual(await finishReplay(steps), input);
  for (const value of [
    JSON.stringify(input, null, 2),
    wire.replace('{"entries":[', '{"entries":[],"entries":['),
    wire.replace('],"observation":', '],"entries":[],"observation":'),
    wire.replace('"entries":[', '"\\u0065ntries":['),
    wire.replace('"size":1}', '"size":-0}'),
  ]) {
    assert.deepEqual(
      await finishReplay(decodeManifest(Buffer.from(value))),
      workspaceManifestSchema.parse(JSON.parse(value)),
    );
  }
  await assert.rejects(read(Buffer.from(wire.slice(0, -3))), SyntaxError);
  for (const path of ["../outside", input.entries[0].path, input.entries[1].path + "/nested"]) {
    const changed = structuredClone(input);
    changed.entries[799].path = path;
    await assert.rejects(read(Buffer.from(canonicalJson(changed))), { code: "invalid_input" });
  }
  Object.assign(input.entries[799], { unknown: true });
  await assert.rejects(read(Buffer.from(canonicalJson(input))), { name: "ZodError" });
});

test("large manifests detect edits in the last observation block", async () => {
  const original = fixture();
  const current = structuredClone(original);
  const { startedAt, endedAt, status, scope } = current.observation;
  const observation = { startedAt, endedAt, status, scope };
  const unchanged = await observedManifest(current, observation, original);
  assert.deepEqual(unchanged, original);
  const last = current.entries[799];
  assert(last.mode !== "160000");
  last.blob.digest = digestValue("later");
  const changed = await observedManifest(current, observation, original);
  assert.equal(changed.observation.status, "unstable");
  assert.deepEqual(validateManifest(changed), changed);
  assert.notEqual(changed.observation.fingerprint, original.observation.fingerprint);
  assert.deepEqual(unchanged, original);
});
