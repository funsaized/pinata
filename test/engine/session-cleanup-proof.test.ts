import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifySessionCleanup } from "../../engine/backends/in-process-recovery.ts";
import { processArtifacts } from "../../engine/backends/process-transport.ts";
import { digestValue, type CleanupVerification } from "../../engine/contracts/index.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { crash } from "./fixtures/session-queue-owner.ts";

test(
  "interrupted in-process proof requires the original attempt, all enrolled supervisors and output drains",
  { timeout: 30000, skip: process.platform === "win32" },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-coverage-")));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await crash(directory, "bash", t.signal);
    const storeDirectory = join(directory, "run");
    const state = (await openSavedSource(storeDirectory)).snapshot().snapshot;
    const [{ attempt, identity, enrollmentEvidence, outcome }] = Object.values(state.attempts);
    assert(identity && outcome);
    const request: CleanupVerification = {
      storeDirectory,
      artifacts: processArtifacts(storeDirectory),
      runtimeOwnerEpoch: "new-owner",
      ownerEpoch: attempt.ownerEpoch,
      ref: attempt.ref,
      attemptId: attempt.id,
      identity,
      enrollmentEvidence,
      outcome,
    };
    const confirmed = await verifySessionCleanup(request);
    assert.equal(confirmed.status, "stopped", JSON.stringify(confirmed));
    assert.equal(confirmed.identities.length, 2);
    const refuse = async (override: Partial<CleanupVerification> = {}) => {
      const receipt = await verifySessionCleanup({ ...request, ...override });
      assert.equal(receipt.status, "unconfirmed", JSON.stringify(receipt));
    };
    await refuse({ ref: { ...attempt.ref, assignment: 2 } });
    await refuse({ identity: { ...identity, id: "replacement" } });
    await refuse({ attemptId: "another-attempt" });
    await refuse({ runtimeOwnerEpoch: attempt.ownerEpoch });
    await refuse({ enrollmentEvidence: [] });
    await refuse({ outcome: undefined });
    await refuse({ outcome: { ...outcome, summary: "another outcome" } });
    await refuse({ outcome: { ...outcome, artifacts: outcome.artifacts.slice(0, -1) } });
    const root = join(storeDirectory, "processes", digestValue(attempt.id));
    const [name] = await readdir(root);
    const directoryPath = join(root, name);
    const statusPath = join(directoryPath, "status.json");
    const status = await readFile(statusPath, "utf8");
    await writeFile(statusPath, JSON.stringify({ ...JSON.parse(status), outputDrained: false }));
    await refuse();
    await writeFile(statusPath, status);
    for (const path of [
      join(directoryPath, "cleanup.json"),
      join(directoryPath, "identity.json"),
      join(storeDirectory, "owners", attempt.ownerEpoch + ".json"),
      directoryPath,
    ]) {
      await rename(path, path + ".missing");
      await refuse();
      await rename(path + ".missing", path);
    }
    assert.deepEqual(await verifySessionCleanup(request), confirmed);
    await mkdir(join(root, "unknown"));
    await refuse();
  },
);
