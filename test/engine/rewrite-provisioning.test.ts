import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  definitionSchema,
  digestValue,
  frozenWorkerSchema,
  PreparationFailure,
  resultSchema,
  workspacePlanSchema,
  workspaceSnapshotSchema,
  type ArtifactPort,
  type CleanupReceipt,
  type WorkspaceRequest,
} from "../../engine/contracts/index.ts";
import { artifactReader } from "../../engine/storage/artifact-reader.ts";
import { type FaultHook } from "../../engine/storage/io.ts";
import { WorkspaceLayer } from "../../engine/workspace/index.ts";
import { readManifest } from "../../engine/workspace/capture.ts";
import { prepareWorkspaceFiles } from "../../engine/workspace/paths.ts";
import { ApplicationLock } from "../../engine/application/lock.ts";
import { ApplicationStore } from "../../engine/application/index.ts";
import { workspaceRefPrefix } from "../../engine/workspace/checkpoints.ts";
import { FixtureArtifacts } from "./rewrite-application-fixture.ts";

async function fixture(t: TestContext, options: { git?: boolean; fault?: FaultHook } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-provisioning-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "checkout");
  await mkdir(root);
  const storeDirectory = join(directory, "run");
  await mkdir(storeDirectory);
  const artifacts: ArtifactPort = new FixtureArtifacts(join(directory, "artifacts"));
  const git = async (cwd: string, ...args: string[]) =>
    (await promisify(execFile)("git", ["-C", cwd, ...args])).stdout.trim();
  await writeFile(join(root, "file.txt"), "base\n");
  if (options.git !== false) {
    await git(root, "init", "-q");
    await git(root, "add", ".");
    await git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Base",
    );
  }
  const layer = new WorkspaceLayer({ root, storeDirectory, fault: options.fault });
  const request = async (
    workerId: string,
    mode: "shared" | "worktree",
  ): Promise<WorkspaceRequest> => {
    const definition = await artifacts.put(
      Buffer.from(
        canonicalJson(
          definitionSchema.parse({
            schemaVersion: 1,
            name: "fixture",
            handoffDescription: "Scripted workspace fixture",
            instructions: "Preserve edits.",
          }),
        ),
      ),
    );
    const plan = await layer.freeze({ run: "fixture-run", worker: workerId, mode }, artifacts);
    return {
      ref: { run: "fixture-run", worker: workerId, assignment: 1 },
      ownerEpoch: "fixture-epoch",
      artifacts,
      inputs: [],
      worker: frozenWorkerSchema.parse({
        id: workerId,
        agent: "fixture",
        definition,
        workspacePlan: plan,
        tools: ["read", "write"],
        access: "write",
        workspace: mode,
        backend: "in-process",
        lifetime: "attached",
        fallbacks: [],
        grants: {
          access: "write",
          tools: ["read", "write"],
          workspaces: ["shared", "worktree"],
          inheritContext: false,
          memory: { scope: "none", access: "read" },
          delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
        },
      }),
    };
  };
  const cleanup: CleanupReceipt = {
    status: "stopped",
    ownerEpoch: "fixture-epoch",
    identities: ["scripted-worker"],
    evidence: [await artifacts.put(Buffer.from("fixture stopped before capture"))],
  };
  return { root, directory, storeDirectory, artifacts, layer, request, cleanup, git };
}

// Model metadata written by releases that captured every isolated assignment.
async function legacyCheckpoint(
  world: Awaited<ReturnType<typeof fixture>>,
  request: WorkspaceRequest,
  checkpoint: "completion" | "none" = "completion",
) {
  const path = join(
    world.storeDirectory,
    "workspaces",
    digestValue({ run: request.ref.run, worker: request.ref.worker }),
    "current.json",
  );
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, canonicalJson({ ...record, checkpoint }));
}

test("shared workspaces prepare and release independently without checkout metadata", async (t) => {
  const world = await fixture(t, { git: false });
  const requests = await Promise.all([
    world.request("first", "shared"),
    world.request("second", "shared"),
  ]);
  const prepared = await Promise.all(
    requests.map((request) => world.layer.prepare(request, new AbortController().signal)),
  );
  for (const [index, workspace] of prepared.entries()) {
    assert.equal(workspace.cwd, world.root);
    assert.equal(workspace.lease, undefined);
    await world.layer.release({
      ref: requests[index].ref,
      prepared: workspace,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
  }
  await assert.rejects(readFile(join(world.root, ".pinata", "checkout-gate", "manifest.json")), {
    code: "ENOENT",
  });
  assert.equal(await readFile(join(world.root, "file.txt"), "utf8"), "base\n");
});

test(
  "replacement shared non-Git preparation and explicit capture preserve edits without writer registration",
  { skip: process.platform === "win32", timeout: 30_000 },
  async (t) => {
    const world = await fixture(t, { git: false });
    const request = await world.request("shared", "shared");
    const prepared = await world.layer.prepare(request, new AbortController().signal);
    assert.equal(prepared.cwd, world.root);
    await writeFile(join(world.root, "file.txt"), "worker edit\n");
    await writeFile(join(world.root, "user.txt"), "unrelated user edit\n");
    const capture = await world.layer.capture(
      {
        prepared,
        ref: request.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "cancelled",
      },
      new AbortController().signal,
    );
    assert(capture.snapshot);
    const snapshot = workspaceSnapshotSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(capture.snapshot)).toString()),
    );
    assert.equal(snapshot.mode, "shared");
    assert.equal(snapshot.tree, undefined);
    assert.equal((await readManifest(snapshot.manifest, world.artifacts)).entries.length, 2);
    await world.layer.release({
      ref: request.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    assert.equal(await readFile(join(world.root, "file.txt"), "utf8"), "worker edit\n");
    assert.equal(await readFile(join(world.root, "user.txt"), "utf8"), "unrelated user edit\n");
    await assert.rejects(readFile(join(world.root, ".git")), { code: "ENOENT" });
  },
);

test(
  "replacement isolated preparation freezes dirty content and reuses manual commits without touching the source index",
  { skip: process.platform === "win32", timeout: 40_000 },
  async (t) => {
    const world = await fixture(t);
    await writeFile(join(world.root, "file.txt"), "frozen dirty\n");
    await writeFile(join(world.root, "initial.txt"), "initial untracked\n");
    const sourceHead = await world.git(world.root, "rev-parse", "HEAD");
    const sourceIndex = await readFile(join(world.root, ".git", "index"));
    const request = await world.request("isolated", "worktree");
    await writeFile(join(world.root, "file.txt"), "later source edit\n");
    const prepared = await world.layer.prepare(request, new AbortController().signal);
    assert.notEqual(prepared.cwd, world.root);
    assert.equal(await readFile(join(prepared.cwd, "file.txt"), "utf8"), "frozen dirty\n");
    assert.equal(await readFile(join(prepared.cwd, "initial.txt"), "utf8"), "initial untracked\n");
    await writeFile(join(prepared.cwd, "file.txt"), "first isolated change\n");
    await world.git(prepared.cwd, "add", ".");
    await world.git(
      prepared.cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Manual worker commit",
    );
    const manualHead = await world.git(prepared.cwd, "rev-parse", "HEAD");
    assert(prepared.worktree);
    assert.equal(prepared.worktree.path, prepared.cwd);
    assert.equal(prepared.worktree.plan.digest, request.worker.workspacePlan?.digest);
    const recovered = await world.layer.recover(
      { ...request, prepared },
      new AbortController().signal,
    );
    assert.deepEqual(recovered.prepared?.worktree, prepared.worktree);
    await assert.rejects(
      world.git(
        prepared.cwd,
        "rev-parse",
        "--verify",
        `${workspaceRefPrefix(request.ref)}/assignments/1`,
      ),
    );
    await world.layer.release({
      ref: request.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    const next = { ...request, ref: { ...request.ref, assignment: 2 } };
    const continued = await world.layer.prepare(next, new AbortController().signal);
    assert.equal(continued.cwd, prepared.cwd);
    assert.equal(await world.git(continued.cwd, "rev-parse", "HEAD"), manualHead);
    assert.equal(
      await readFile(join(continued.cwd, "file.txt"), "utf8"),
      "first isolated change\n",
    );
    assert.equal(await world.git(world.root, "rev-parse", "HEAD"), sourceHead);
    assert.deepEqual(await readFile(join(world.root, ".git", "index")), sourceIndex);
    assert.deepEqual(continued.worktree, prepared.worktree);
    await world.layer.release({
      ref: request.ref,
      prepared: continued,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
  },
);

test(
  "replacement explicit snapshot inputs compose through the application journal and retain failed partial work",
  { skip: process.platform === "win32", timeout: 40_000 },
  async (t) => {
    const world = await fixture(t);
    const first = await world.request("first", "worktree");
    const second = await world.request("second", "worktree");
    const prepared = await world.layer.prepare(first, new AbortController().signal);
    await writeFile(join(prepared.cwd, "file.txt"), "upstream partial output\n");
    const capture = await world.layer.capture(
      {
        prepared,
        ref: first.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "failed",
      },
      new AbortController().signal,
    );
    assert(capture.snapshot);
    await world.layer.release({
      ref: first.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    const result = resultSchema.parse({
      ref: first.ref,
      summary: "Reported failure, useful changes retained",
      execution: { phase: "ended", reason: "failed", cleanup: "confirmed" },
      artifacts: [],
      snapshot: capture.snapshot,
      usage: { expectedAttempts: [], observations: [], complete: false },
    });
    second.inputs.push({
      ref: first.ref,
      result,
      artifact: await world.artifacts.put(Buffer.from(canonicalJson(result))),
    });
    const composed = await world.layer.prepare(second, new AbortController().signal);
    assert.equal(
      await readFile(join(composed.cwd, "file.txt"), "utf8"),
      "upstream partial output\n",
    );
    const application = await ApplicationStore.open({
      destination: composed.cwd,
      artifacts: world.artifacts,
    });
    assert.equal((await application.inspect()).operations.length, 1);
    await application.close();
    await world.layer.capture(
      { prepared: composed, ref: second.ref, cleanup: world.cleanup, artifacts: world.artifacts },
      new AbortController().signal,
    );
    await world.layer.release({
      ref: second.ref,
      prepared: composed,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
  },
);

test(
  "replacement provisioning failures preserve partial files and never silently rebuild the worktree",
  { skip: process.platform === "win32", timeout: 30_000 },
  async (t) => {
    let inject = true;
    const world = await fixture(t, {
      fault(point) {
        if (inject && point === "workspace.file.file.txt.after") {
          inject = false;
          throw new Error("fixture interrupted provisioning");
        }
      },
    });
    const request = await world.request("partial", "worktree");
    let failure: PreparationFailure | undefined;
    try {
      await world.layer.prepare(request, new AbortController().signal);
    } catch (error) {
      assert(error instanceof PreparationFailure);
      failure = error;
    }
    assert(failure?.prepared);
    assert.equal(await readFile(join(failure.prepared.cwd, "file.txt"), "utf8"), "base\n");
    const capture = await world.layer.capture(
      {
        prepared: failure.prepared,
        ref: request.ref,
        cleanup: failure.cleanup,
        artifacts: world.artifacts,
      },
      new AbortController().signal,
    );
    assert.equal(capture.snapshot, undefined);
    assert(capture.artifacts.length > 0);
    await world.layer.release({
      ref: request.ref,
      prepared: failure.prepared,
      cleanup: failure.cleanup,
      artifacts: world.artifacts,
    });
    await assert.rejects(
      world.layer.prepare(
        { ...request, ref: { ...request.ref, assignment: 2 } },
        new AbortController().signal,
      ),
      /incomplete/,
    );
    assert.equal(await readFile(join(failure.prepared.cwd, "file.txt"), "utf8"), "base\n");
  },
);

test(
  "replacement capture retries retain separate helper evidence after an uncommitted prior capture",
  { skip: process.platform === "win32", timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    const request = await world.request("recapture", "worktree");
    const prepared = await world.layer.prepare(request, new AbortController().signal);
    await writeFile(join(prepared.cwd, "file.txt"), "first capture\n");
    const first = await world.layer.capture(
      { prepared, ref: request.ref, cleanup: world.cleanup, artifacts: world.artifacts },
      new AbortController().signal,
    );
    assert(first.snapshot);
    // A fresh runtime may have lost the first capture's journal acknowledgement.
    const replacement = new WorkspaceLayer({
      root: world.root,
      storeDirectory: world.storeDirectory,
    });
    await writeFile(join(prepared.cwd, "file.txt"), "later retained edit\n");
    const second = await replacement.capture(
      { prepared, ref: request.ref, cleanup: world.cleanup, artifacts: world.artifacts },
      new AbortController().signal,
    );
    assert(second.snapshot);
    assert.notEqual(first.snapshot.digest, second.snapshot.digest);
    assert(await world.artifacts.read(first.snapshot));
    await replacement.release({
      ref: request.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    assert.equal(await readFile(join(prepared.cwd, "file.txt"), "utf8"), "later retained edit\n");
  },
);

for (const boundary of [
  "workspace.provision.metadata.after",
  "workspace.file.file.txt.after",
  "workspace.provision.index.after",
]) {
  test(
    `replacement workspace recovery recovers helper activity after ${boundary}`,
    { skip: process.platform === "win32", timeout: 40_000 },
    async (t) => {
      const world = await fixture(t);
      const request = await world.request("interrupted", "worktree");
      const input = join(world.directory, "crash.json");
      await writeFile(
        input,
        canonicalJson({
          root: world.root,
          storeDirectory: world.storeDirectory,
          artifactDirectory: join(world.directory, "artifacts"),
          boundary,
          request: { ref: request.ref, worker: request.worker, ownerEpoch: request.ownerEpoch },
        }),
      );
      await assert.rejects(
        promisify(execFile)(process.execPath, [
          fileURLToPath(new URL("./fixtures/rewrite-workspace-child.ts", import.meta.url)),
          input,
        ]),
        (error: unknown) => error instanceof Error && "code" in error && error.code === 86,
      );
      if (boundary === "workspace.provision.metadata.after") {
        const operationDirectory = join(
          world.storeDirectory,
          "workspaces",
          digestValue({ run: request.ref.run, worker: request.ref.worker }),
          "1-operations",
        );
        await rename(operationDirectory, `${operationDirectory}-retained`);
        await assert.rejects(
          world.layer.recover(request, new AbortController().signal),
          /no retained authorization/,
        );
        await rename(`${operationDirectory}-retained`, operationDirectory);
      }
      const recovery = await world.layer.recover(request, new AbortController().signal);
      assert.equal(recovery.cleanup.status, "stopped");
      assert(recovery.prepared);
      assert(recovery.cleanup.evidence.length > 0);
      if (boundary !== "workspace.provision.metadata.after")
        assert.equal(await readFile(join(recovery.prepared.cwd, "file.txt"), "utf8"), "base\n");
      const capture = await world.layer.capture(
        {
          prepared: recovery.prepared,
          ref: request.ref,
          cleanup: recovery.cleanup,
          artifacts: world.artifacts,
        },
        new AbortController().signal,
      );
      assert.equal(capture.snapshot, undefined);
      await world.layer.release({
        ref: request.ref,
        prepared: recovery.prepared,
        cleanup: recovery.cleanup,
        artifacts: world.artifacts,
      });
      assert.equal(await readFile(join(world.root, "file.txt"), "utf8"), "base\n");
      await assert.rejects(
        world.layer.prepare(
          { ...request, ref: { ...request.ref, assignment: 2 } },
          new AbortController().signal,
        ),
        /incomplete/,
      );
    },
  );
}

test(
  "legacy isolated completion checkpoints retain manual HEADs and chain private commits without moving checkout state",
  { skip: process.platform === "win32", timeout: 60_000 },
  async (t) => {
    const world = await fixture(t);
    const request = await world.request("checkpoints", "worktree");
    const prepared = await world.layer.prepare(request, new AbortController().signal);
    await legacyCheckpoint(world, request);
    const sourceHead = await world.git(world.root, "rev-parse", "HEAD");
    const sourceIndex = await readFile(join(world.root, ".git", "index"));
    const gitDirectory = await world.git(prepared.cwd, "rev-parse", "--absolute-git-dir");
    await writeFile(join(prepared.cwd, "file.txt"), "manual commit\n");
    await world.git(prepared.cwd, "add", "file.txt");
    await world.git(
      prepared.cwd,
      "-c",
      "user.name=Worker",
      "-c",
      "user.email=worker@example.invalid",
      "commit",
      "-qm",
      "Manual worker commit",
    );
    const manualHead = await world.git(prepared.cwd, "rev-parse", "HEAD");
    await writeFile(join(prepared.cwd, "file.txt"), "completed changes\n");
    const worktreeIndex = await readFile(join(gitDirectory, "index"));
    const firstCapture = await world.layer.capture(
      {
        prepared,
        ref: request.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert.equal(firstCapture.errors, undefined);
    assert(firstCapture.snapshot);
    const first = workspaceSnapshotSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(firstCapture.snapshot)).toString()),
    );
    assert(first.checkpoint);
    assert.equal(first.checkpoint.status, "created");
    assert.equal(first.head?.commit, manualHead);
    assert(first.head);
    assert.equal(await world.git(prepared.cwd, "rev-parse", first.head.ref), manualHead);
    assert.equal(
      await world.git(prepared.cwd, "rev-parse", `${first.checkpoint.commit}^`),
      first.checkpoint.previous.commit,
    );
    assert.equal(await world.git(prepared.cwd, "rev-parse", "HEAD"), manualHead);
    assert.deepEqual(await readFile(join(gitDirectory, "index")), worktreeIndex);
    await world.layer.release({
      ref: request.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    const secondRequest = { ...request, ref: { ...request.ref, assignment: 2 } };
    const secondPrepared = await world.layer.prepare(secondRequest, new AbortController().signal);
    await world.git(secondPrepared.cwd, "add", "file.txt");
    await world.git(
      secondPrepared.cwd,
      "-c",
      "user.name=Worker",
      "-c",
      "user.email=worker@example.invalid",
      "commit",
      "-qm",
      "Manual completion commit",
    );
    const secondHead = await world.git(secondPrepared.cwd, "rev-parse", "HEAD");
    const secondCapture = await world.layer.capture(
      {
        prepared: secondPrepared,
        ref: secondRequest.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert(secondCapture.snapshot);
    const second = workspaceSnapshotSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(secondCapture.snapshot)).toString()),
    );
    assert.equal(second.checkpoint?.status, "unchanged");
    assert.equal(second.checkpoint?.commit, first.checkpoint.commit);
    assert.equal(second.checkpoint?.ref, first.checkpoint.ref);
    assert.deepEqual(second.checkpoint?.previous, {
      tree: first.checkpoint.tree,
      commit: first.checkpoint.commit,
      ref: first.checkpoint.ref,
    });
    assert.equal(second.head?.commit, secondHead);
    assert.notEqual(secondHead, manualHead);
    await world.layer.release({
      ref: secondRequest.ref,
      prepared: secondPrepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    const thirdRequest = { ...request, ref: { ...request.ref, assignment: 3 } };
    const thirdPrepared = await world.layer.prepare(thirdRequest, new AbortController().signal);
    await writeFile(join(thirdPrepared.cwd, "file.txt"), "third assignment changes\n");
    const thirdCapture = await world.layer.capture(
      {
        prepared: thirdPrepared,
        ref: thirdRequest.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert(thirdCapture.snapshot);
    const third = workspaceSnapshotSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(thirdCapture.snapshot)).toString()),
    );
    assert(third.checkpoint);
    assert.equal(
      await world.git(thirdPrepared.cwd, "rev-parse", `${third.checkpoint.commit}^`),
      first.checkpoint.commit,
    );
    assert.equal(await world.git(thirdPrepared.cwd, "rev-parse", "HEAD"), secondHead);
    await world.layer.release({
      ref: thirdRequest.ref,
      prepared: thirdPrepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    assert.equal(await world.git(world.root, "rev-parse", "HEAD"), sourceHead);
    assert.deepEqual(await readFile(join(world.root, ".git", "index")), sourceIndex);
  },
);

test(
  "interrupted explicit input recovery retains its journal and refuses later user edits before resuming",
  { skip: process.platform === "win32", timeout: 50_000 },
  async (t) => {
    const world = await fixture(t);
    const producer = await world.request("producer", "worktree");
    const consumer = await world.request("consumer", "worktree");
    const prepared = await world.layer.prepare(producer, new AbortController().signal);
    await writeFile(join(prepared.cwd, "file.txt"), "retained upstream input\n");
    const captured = await world.layer.capture(
      {
        prepared,
        ref: producer.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "failed",
      },
      new AbortController().signal,
    );
    assert(captured.snapshot);
    await world.layer.release({
      ref: producer.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    const result = resultSchema.parse({
      ref: producer.ref,
      summary: "Partial upstream work",
      execution: { phase: "ended", reason: "failed", cleanup: "confirmed" },
      snapshot: captured.snapshot,
      artifacts: [],
      usage: { expectedAttempts: [], observations: [], complete: false },
    });
    consumer.inputs.push({
      ref: producer.ref,
      result,
      artifact: await world.artifacts.put(Buffer.from(canonicalJson(result))),
    });
    const path = join(world.directory, "input-crash.json");
    await writeFile(
      path,
      canonicalJson({
        root: world.root,
        storeDirectory: world.storeDirectory,
        artifactDirectory: join(world.directory, "artifacts"),
        boundary: "application.file.file.txt.rename.after",
        request: {
          ref: consumer.ref,
          worker: consumer.worker,
          ownerEpoch: consumer.ownerEpoch,
          inputs: consumer.inputs,
        },
      }),
    );
    await assert.rejects(
      promisify(execFile)(process.execPath, [
        fileURLToPath(new URL("./fixtures/rewrite-workspace-child.ts", import.meta.url)),
        path,
      ]),
      (error: unknown) => error instanceof Error && "code" in error && error.code === 86,
    );
    assert(consumer.worker.workspacePlan);
    const plan = JSON.parse(
      Buffer.from(await world.artifacts.read(consumer.worker.workspacePlan)).toString(),
    ) as { destination: string };
    await writeFile(join(plan.destination, "file.txt"), "later user edit\n");
    await assert.rejects(
      world.layer.recover(consumer, new AbortController().signal),
      /later edits/,
    );
    assert.equal(await readFile(join(plan.destination, "file.txt"), "utf8"), "later user edit\n");
    assert(await (await ApplicationLock.open(plan.destination)).inspect());
    // An explicit resolution restores the journal's intended bytes before retry.
    await writeFile(join(plan.destination, "file.txt"), "retained upstream input\n");
    const recovery = await world.layer.recover(consumer, new AbortController().signal);
    assert.equal(recovery.cleanup.status, "stopped");
    assert(recovery.prepared);
    const observation = await world.layer.capture(
      {
        prepared: recovery.prepared,
        ref: consumer.ref,
        cleanup: recovery.cleanup,
        artifacts: world.artifacts,
        reason: "failed",
      },
      new AbortController().signal,
    );
    assert(observation.snapshot);
    await world.layer.release({
      ref: consumer.ref,
      prepared: recovery.prepared,
      cleanup: recovery.cleanup,
      artifacts: world.artifacts,
    });
    assert.equal(await (await ApplicationLock.open(plan.destination)).inspect(), undefined);
    assert.equal(
      await readFile(join(plan.destination, "file.txt"), "utf8"),
      "retained upstream input\n",
    );
    assert.equal(await readFile(join(world.root, "file.txt"), "utf8"), "base\n");
  },
);

test(
  "legacy completion checkpoint policy preserves base reuse and never commits failed, cancelled, disabled or shared work",
  { skip: process.platform === "win32", timeout: 60_000 },
  async (t) => {
    const world = await fixture(t);
    for (const [id, mode, reason, disabled] of [
      ["unchanged", "worktree", "completed", false],
      ["failed", "worktree", "failed", false],
      ["cancelled", "worktree", "cancelled", false],
      ["disabled", "worktree", "completed", true],
      ["shared", "shared", "completed", false],
    ] as const) {
      const request = await world.request(id, mode);
      const prepared = await world.layer.prepare(request, new AbortController().signal);
      if (mode === "worktree")
        await legacyCheckpoint(world, request, disabled ? "none" : "completion");
      if (id !== "unchanged")
        await writeFile(join(prepared.cwd, "file.txt"), `${id} partial content\n`);
      const capture = await world.layer.capture(
        { prepared, ref: request.ref, cleanup: world.cleanup, artifacts: world.artifacts, reason },
        new AbortController().signal,
      );
      assert.equal(capture.errors, undefined);
      assert(capture.snapshot);
      const snapshot = workspaceSnapshotSchema.parse(
        JSON.parse(Buffer.from(await world.artifacts.read(capture.snapshot)).toString()),
      );
      if (id === "unchanged") {
        assert.equal(snapshot.checkpoint?.status, "unchanged");
        assert.equal(snapshot.checkpoint?.ref, `${workspaceRefPrefix(request.ref)}/base`);
        assert.equal(snapshot.checkpoint?.commit, snapshot.checkpoint?.previous.commit);
      } else assert.equal(snapshot.checkpoint, undefined);
      await assert.rejects(
        world.git(
          prepared.cwd,
          "rev-parse",
          "--verify",
          `${workspaceRefPrefix(request.ref)}/assignments/1`,
        ),
      );
      await world.layer.release({
        ref: request.ref,
        prepared,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
      });
    }
  },
);

test(
  "legacy checkpoint publication recovery reuses its retained intent and reports later changed capture without hiding files",
  { skip: process.platform === "win32", timeout: 40_000 },
  async (t) => {
    let fail = true;
    const world = await fixture(t, {
      fault(point) {
        if (fail && point === "workspace.checkpoint.ref.after") {
          fail = false;
          throw new Error("Interrupted checkpoint publication");
        }
      },
    });
    const request = await world.request("checkpoint-retry", "worktree");
    const prepared = await world.layer.prepare(request, new AbortController().signal);
    await legacyCheckpoint(world, request);
    await writeFile(join(prepared.cwd, "file.txt"), "checkpoint content\n");
    const first = await world.layer.capture(
      {
        prepared,
        ref: request.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert(first.snapshot);
    assert.match(first.errors?.join("; ") ?? "", /Interrupted checkpoint/);
    const ref = `${workspaceRefPrefix(request.ref)}/assignments/1`;
    const firstCommit = await world.git(prepared.cwd, "rev-parse", ref);
    const replacement = new WorkspaceLayer({
      root: world.root,
      storeDirectory: world.storeDirectory,
    });
    const recovered = await replacement.capture(
      {
        prepared,
        ref: request.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert.equal(recovered.errors, undefined);
    assert(recovered.snapshot);
    const snapshot = workspaceSnapshotSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(recovered.snapshot)).toString()),
    );
    assert.equal(snapshot.checkpoint?.commit, firstCommit);
    await writeFile(join(prepared.cwd, "file.txt"), "edit after retained checkpoint\n");
    const later = await replacement.capture(
      {
        prepared,
        ref: request.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert(later.snapshot);
    assert.match(later.errors?.join("; ") ?? "", /different captured content/);
    const changed = workspaceSnapshotSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(later.snapshot)).toString()),
    );
    assert.equal(changed.checkpoint, undefined);
    const manifest = await readManifest(changed.manifest, world.artifacts);
    const file = manifest.entries.find((entry) => entry.path === "file.txt");
    assert(file && file.mode !== "160000");
    assert.equal(
      Buffer.from(await world.artifacts.read(file.blob)).toString(),
      "edit after retained checkpoint\n",
    );
    assert.equal(await world.git(prepared.cwd, "rev-parse", ref), firstCommit);
    const checkpointPath = join(
      world.storeDirectory,
      "workspaces",
      digestValue({ run: request.ref.run, worker: request.ref.worker }),
      "checkpoints",
      "1.json",
    );
    const checkpointBytes = await readFile(checkpointPath);
    await writeFile(join(prepared.cwd, "file.txt"), "checkpoint content\n");
    const redirected = {
      ...JSON.parse(checkpointBytes.toString()),
      ref: "refs/heads/redirected-by-data",
    };
    await writeFile(checkpointPath, canonicalJson(redirected));
    const refused = await replacement.capture(
      {
        prepared,
        ref: request.ref,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
        reason: "completed",
      },
      new AbortController().signal,
    );
    assert(refused.snapshot);
    assert.match(refused.errors?.join("; ") ?? "", /immutable worker refs/);
    await assert.rejects(
      world.git(prepared.cwd, "rev-parse", "--verify", "refs/heads/redirected-by-data"),
    );
    await writeFile(checkpointPath, checkpointBytes);
    await replacement.release({
      ref: request.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
  },
);

test(
  "shared workspace activity does not gate worktree handoff; conflicting edits still fail",
  { timeout: 30000 },
  async (t) => {
    const world = await fixture(t);
    const shared = await world.request("shared-writer", "shared");
    const isolated = await world.request("isolated-writer", "worktree");
    const sharedWorkspace = await world.layer.prepare(shared, new AbortController().signal);
    const isolatedWorkspace = await world.layer.prepare(isolated, new AbortController().signal);
    assert(isolatedWorkspace.worktree);
    await writeFile(join(sharedWorkspace.cwd, "user.txt"), "shared worker edit\n");
    await writeFile(join(isolatedWorkspace.cwd, "file.txt"), "isolated edit\n");
    await world.layer.release({
      ref: isolated.ref,
      prepared: isolatedWorkspace,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    const application = await ApplicationStore.open({
      destination: world.root,
      artifacts: world.artifacts,
    });
    t.after(() => application.close());
    const first = await application.applyWorktree({
      ref: isolated.ref,
      worktree: isolatedWorkspace.worktree,
    });
    assert.equal(first.status, "applied");
    assert.equal(await readFile(join(world.root, "user.txt"), "utf8"), "shared worker edit\n");
    await writeFile(join(sharedWorkspace.cwd, "file.txt"), "conflicting shared edit\n");
    await writeFile(join(isolatedWorkspace.cwd, "file.txt"), "next isolated edit\n");
    await assert.rejects(
      application.applyWorktree({ ref: isolated.ref, worktree: isolatedWorkspace.worktree }),
      /conflicting changes/,
    );
    assert.equal(await readFile(join(world.root, "file.txt"), "utf8"), "conflicting shared edit\n");
    await world.layer.release({
      ref: shared.ref,
      prepared: sharedWorkspace,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
  },
);

test(
  "workspace release checks retained helper evidence without a writer lease",
  { timeout: 30000 },
  async (t) => {
    const world = await fixture(t);
    const request = await world.request("helpers", "worktree");
    const prepared = await world.layer.prepare(request, new AbortController().signal);
    assert.equal(prepared.lease, undefined);
    const directory = join(
      world.storeDirectory,
      "workspaces",
      digestValue({ run: request.ref.run, worker: request.ref.worker }),
      "1-operations",
    );
    await rename(directory, `${directory}-retained`);
    await assert.rejects(
      world.layer.release({
        ref: request.ref,
        prepared,
        cleanup: world.cleanup,
        artifacts: world.artifacts,
      }),
      /retained authorization/,
    );
    await rename(`${directory}-retained`, directory);
    await world.layer.release({
      ref: request.ref,
      prepared,
      cleanup: world.cleanup,
      artifacts: world.artifacts,
    });
    assert.equal(await readFile(join(prepared.cwd, "file.txt"), "utf8"), "base\n");
  },
);

test(
  "a failed file write drains the group before handing partial work back for recovery",
  { timeout: 30000 },
  async (t) => {
    let unblock = () => {};
    const failure = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const finished: string[] = [];
    const world = await fixture(t, {
      async fault(point) {
        if (point === "workspace.file.file.txt.before") {
          unblock();
          throw new Error("interrupted before writing");
        }
        if (point === "workspace.file.another.txt.before") await failure;
        if (point.startsWith("workspace.file.") && point.endsWith(".after")) finished.push(point);
      },
    });
    await writeFile(join(world.root, "another.txt"), "second\n");
    const request = await world.request("partial-batch", "worktree");
    const signal = new AbortController().signal;
    const error = await world.layer.prepare(request, signal).catch((error: unknown) => error);
    assert(error instanceof PreparationFailure && error.prepared);
    assert.equal(error.cleanup.status, "stopped");
    assert.deepEqual(finished, ["workspace.file.another.txt.after"]);
    assert.equal(await readFile(join(error.prepared.cwd, "another.txt"), "utf8"), "second\n");
    await assert.rejects(readFile(join(error.prepared.cwd, "file.txt")), { code: "ENOENT" });
    await world.layer.release({
      ref: request.ref,
      prepared: error.prepared,
      cleanup: error.cleanup,
      artifacts: world.artifacts,
    });
    await assert.rejects(
      world.layer.prepare({ ...request, ref: { ...request.ref, assignment: 2 } }, signal),
      /incomplete/,
    );
  },
);

test(
  "worktree preparation refuses a parent link installed just before a small file write",
  { skip: process.platform === "win32", timeout: 30_000 },
  async (t) => {
    let replaced = false;
    const world = await fixture(t, {
      async fault(point) {
        if (point !== "workspace.file.src/value.txt.before") return;
        await rename(parent, join(world.directory, "saved"));
        await symlink(other, parent, "dir");
        replaced = true;
      },
    });
    const other = join(world.directory, "other");
    await mkdir(other);
    await writeFile(join(other, "user.txt"), "user\n");
    await mkdir(join(world.root, "src"));
    await writeFile(join(world.root, "src", "value.txt"), "new\n");
    const request = await world.request("replace-parent", "worktree");
    assert(request.worker.workspacePlan);
    const plan = workspacePlanSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(request.worker.workspacePlan)).toString()),
    );
    const parent = join(plan.destination, "src");
    const signal = new AbortController().signal;
    const error = await world.layer.prepare(request, signal).catch((error: unknown) => error);
    assert(replaced);
    assert(error instanceof PreparationFailure && error.prepared);
    assert.match(error.message, /traverses a link/);
    assert.equal(error.cleanup.status, "stopped");
    await assert.rejects(readFile(join(other, "value.txt")), { code: "ENOENT" });
    assert.equal(await readFile(join(other, "user.txt"), "utf8"), "user\n");
    await world.layer.release({
      ref: request.ref,
      prepared: error.prepared,
      cleanup: error.cleanup,
      artifacts: world.artifacts,
    });
    await assert.rejects(
      world.layer.prepare({ ...request, ref: { ...request.ref, assignment: 2 } }, signal),
      /incomplete/,
    );
  },
);

for (const conversion of [false, true]) {
  test(
    "worktree preparation owns the verified bytes across a delayed write" +
      (conversion ? " with a custom valueOf" : ""),
    { timeout: 30_000 },
    async (t) => {
      const returned = conversion ? Buffer.alloc(5, "base\n") : Buffer.from("base\n");
      if (conversion) Object.defineProperty(returned, "valueOf", { value: () => returned.buffer });
      let provided = false;
      const world = await fixture(t, {
        fault(point) {
          if (point === "workspace.file.file.txt.before") {
            assert(provided);
            returned.fill(0);
          }
        },
      });
      const request = await world.request("reader-reuse", "worktree");
      const artifacts: ArtifactPort = {
        put: world.artifacts.put.bind(world.artifacts),
        async read(ref) {
          const bytes = await world.artifacts.read(ref);
          if (!returned.equals(bytes)) return bytes;
          provided = true;
          return returned;
        },
      };
      const prepared = await world.layer.prepare(
        { ...request, artifacts },
        new AbortController().signal,
      );
      await world.layer.release({ ref: request.ref, prepared, cleanup: world.cleanup, artifacts });
      assert.deepEqual(returned, Buffer.alloc(5));
      assert.equal(await readFile(join(prepared.cwd, "file.txt"), "utf8"), "base\n");
    },
  );
}

test(
  "worktree preparation verifies large files and respects a wrapped reader",
  { timeout: 30000 },
  async (t) => {
    const events: string[] = [];
    const world = await fixture(t, {
      fault(point) {
        if (point.startsWith("workspace.file.large.bin.")) events.push(point);
      },
    });
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 31, 65);
    await writeFile(join(world.root, "large.bin"), bytes);
    const signal = new AbortController().signal;
    const request = await world.request("large", "worktree");
    const read = artifactReader(world.directory);
    const artifacts = { read, put: world.artifacts.put.bind(world.artifacts) };
    const prepared = await world.layer.prepare({ ...request, artifacts }, signal);
    await world.layer.release({ ref: request.ref, prepared, cleanup: world.cleanup, artifacts });
    assert.deepEqual(events, ["workspace.file.large.bin.before", "workspace.file.large.bin.after"]);
    assert.deepEqual(await readFile(join(prepared.cwd, "large.bin")), bytes);
    await writeFile(join(prepared.cwd, "large.bin"), "worker edit");
    assert.deepEqual(await readFile(join(world.root, "large.bin")), bytes);
    const next = await world.request("wrapped", "worktree");
    let reads = 0;
    const wrapped: ArtifactPort = {
      ...artifacts,
      async read(ref) {
        if (ref.size === bytes.length && ++reads === 2) throw new Error("Reader denied checkout");
        return read(ref);
      },
    };
    const error = await world.layer
      .prepare({ ...next, artifacts: wrapped }, signal)
      .catch((e: unknown) => e);
    assert(error instanceof PreparationFailure && error.prepared);
    assert.match(error.message, /Reader denied checkout/);
    assert.equal(reads, 2);
    await assert.rejects(readFile(join(error.prepared.cwd, "large.bin")), { code: "ENOENT" });
    await world.layer.release({
      ref: next.ref,
      prepared: error.prepared,
      cleanup: error.cleanup,
      artifacts: wrapped,
    });
  },
);

test("materialization drains independent writes and reports failures in manifest order", async (t) => {
  const world = await fixture(t, { git: false });
  const entries = [{ path: "a/first" }, { path: "file.txt/child" }, { path: "b/last" }];
  const firstError = new Error("write failed");
  const signal = new AbortController().signal;
  await assert.rejects(
    prepareWorkspaceFiles(world.root, entries, signal, async (entry, path) => {
      if (entry === entries[0]) {
        assert.equal(await realpath(join(world.root, "b")), join(world.root, "b"));
        throw firstError;
      }
      await writeFile(path, "written", { flag: "wx" });
    }),
    (error) => error === firstError,
  );
  assert.equal(await readFile(join(world.root, "b", "last"), "utf8"), "written");
  assert.equal(await readFile(join(world.root, "file.txt"), "utf8"), "base\n");
  await assert.rejects(
    prepareWorkspaceFiles(world.root, entries.slice(1, 2), signal, async () => assert.fail()),
    /Workspace parent is not a directory/,
  );
});

test(
  "materialization rechecks parents after a completed batch is moved",
  { skip: process.platform === "win32", timeout: 30_000 },
  async (t) => {
    let complete = 0;
    let moved = false;
    const world = await fixture(t, {
      async fault(point) {
        if (!point.startsWith("workspace.file.batch/") || !point.endsWith(".after")) return;
        if (++complete !== 32) return;
        await rename(parent, saved);
        await symlink(other, parent, "dir");
        moved = true;
      },
    });
    const saved = join(world.directory, "saved");
    const other = join(world.directory, "other");
    await mkdir(other);
    await writeFile(join(other, "personal"), "keep\n");
    await mkdir(join(world.root, "batch"));
    for (let i = 0; i < 33; i++) {
      const name = String(i).padStart(2, "0");
      await writeFile(join(world.root, "batch", name), name);
    }
    const request = await world.request("recheck-batch", "worktree");
    assert(request.worker.workspacePlan);
    const plan = workspacePlanSchema.parse(
      JSON.parse(Buffer.from(await world.artifacts.read(request.worker.workspacePlan)).toString()),
    );
    const parent = join(plan.destination, "batch");
    const signal = new AbortController().signal;
    const error = await world.layer.prepare(request, signal).catch((error: unknown) => error);
    assert(moved);
    assert(error instanceof PreparationFailure && error.prepared);
    assert.equal(error.cleanup.status, "stopped");
    assert.match(error.message, /traverses a link/);
    assert.equal(complete, 32);
    assert.equal(await readFile(join(saved, "31"), "utf8"), "31");
    assert.equal(await readFile(join(other, "personal"), "utf8"), "keep\n");
    await assert.rejects(readFile(join(other, "32")), { code: "ENOENT" });
    await world.layer.release({
      ref: request.ref,
      prepared: error.prepared,
      cleanup: error.cleanup,
      artifacts: world.artifacts,
    });
  },
);
