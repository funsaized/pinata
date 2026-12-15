import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  canonicalJson,
  digestValue,
  type WorkspaceEntry,
  type WorkspaceManifest,
  workspacePlanSchema,
  type ArtifactPort,
  type ArtifactRef,
} from "../../engine/contracts/index.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { SupervisedProcess } from "../../engine/backends/supervision/index.ts";
import { verifyArtifact } from "../../engine/storage/journal.ts";
import { WorkspaceLayer } from "../../engine/workspace/index.ts";
import { gitNoticeSchema, gitRequestSchema } from "../../engine/workspace/git-protocol.ts";
import { GitCommands, GitFailure, gitLine, recoverGitCleanup } from "../../engine/workspace/git.ts";
import { captureManifest, readManifest, writeTree } from "../../engine/workspace/capture.ts";
import { manifestAtTree } from "../../engine/workspace/tree.ts";
import {
  discoverWorkspaceStore,
  repository,
  workspaceStore,
} from "../../engine/workspace/location.ts";
import { validateManifestPath, workspacePath } from "../../engine/workspace/paths.ts";

const posix = process.platform !== "win32";
async function fixture(t: TestContext, gitRepository = true) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-new-workspace-")));
  const root = join(directory, "project with spaces");
  await mkdir(root);
  const bytes = new Map<string, Buffer>();
  const artifacts: ArtifactPort = {
    async put(input) {
      const value = Buffer.from(input);
      const digest = digestBytes(value);
      bytes.set(digest, value);
      return { digest, size: value.length };
    },
    async read(ref) {
      const value = bytes.get(ref.digest);
      if (!value || value.length !== ref.size) throw new Error("Missing fixture artifact");
      return Buffer.from(value);
    },
  };
  const git = new GitCommands({
    directory: join(directory, "operations"),
    ownerEpoch: "fixture",
    artifacts,
  });
  t.after(async () => {
    assert.equal((await git.close()).status, "stopped");
    await rm(directory, { recursive: true, force: true });
  });
  const setup = async (...args: string[]) =>
    (await promisify(execFile)("git", ["-C", root, ...args])).stdout.trim();
  if (gitRepository) {
    await setup("init", "-q");
    await writeFile(join(root, "file.txt"), "initial\n");
    await setup("add", ".");
    await setup(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Initial",
    );
  }
  return { directory, root, artifacts, git, setup };
}

test("aborting at Git dispatch stops the live service before it can accept input", async (t) => {
  const { root, git } = await fixture(t);
  const controller = new AbortController();
  const write = SupervisedProcess.prototype.writeInput;
  let accepted = false;
  t.mock.method(
    SupervisedProcess.prototype,
    "writeInput",
    async function (this: SupervisedProcess, text: string) {
      controller.abort(new Error("Cancelled at dispatch"));
      await write.call(this, text);
      accepted = true;
    },
  );
  await assert.rejects(
    git.run(root, ["hash-object", "-w", "--stdin"], {
      input: "never accepted",
      signal: controller.signal,
    }),
    /Supervisor is stopping/,
  );
  assert.equal(accepted, false);
  assert.equal((await git.close()).status, "stopped");
  assert.equal((await readdir(join(git.directory, "requests"))).length, 1);
  assert.deepEqual(await readdir(join(git.directory, "results")), []);
});

test(
  "a Git service exit fails the pending command and stops queued work",
  { timeout: 30_000 },
  async (t) => {
    const { root, git, artifacts, setup } = await fixture(t);
    const head = await git.run(root, ["rev-parse", "HEAD"]);
    const write = t.mock.method(
      SupervisedProcess.prototype,
      "writeInput",
      async function (this: SupervisedProcess) {
        await this.closeInput();
      },
    );
    const [current, queued] = await Promise.allSettled([
      git.run(root, ["rev-parse", "HEAD"]),
      git.run(root, ["rev-parse", "HEAD"]),
    ]);
    assert(current.status === "rejected" && current.reason instanceof GitFailure);
    assert.match(current.reason.message, /before command completion/);
    assert.equal(current.reason.cleanup.status, "stopped");
    assert(queued.status === "rejected");
    assert.match(String(queued.reason), /Git command scope is closed/);
    assert.equal(write.mock.callCount(), 1);
    assert.equal((await readdir(join(git.directory, "requests"))).length, 2);
    assert.equal((await readdir(join(git.directory, "results"))).length, 1);
    const receipt = await git.close();
    assert.equal(receipt.status, "stopped");
    assert(receipt.evidence.length > 0);
    for (const ref of receipt.evidence) await artifacts.read(ref);
    assert.equal(gitLine(head.stdout), await setup("rev-parse", "HEAD"));
  },
);

test(
  "a Git reply delivered before service exit still gets verified",
  { timeout: 30_000 },
  async (t) => {
    const { root, git, setup } = await fixture(t);
    const head = await setup("rev-parse", "HEAD");
    const send = SupervisedProcess.prototype.writeInput;
    t.mock.method(
      SupervisedProcess.prototype,
      "writeInput",
      async function (this: SupervisedProcess, text: string) {
        let output = "";
        const notice = new Promise<void>((resolve) => {
          const remove = this.events((event) => {
            if (event.kind !== "output" || event.stream !== "stdout") return;
            output += Buffer.from(event.data, "base64").toString("utf8");
            if (!output.endsWith("\n")) return;
            remove();
            resolve();
          });
        });
        await send.call(this, text);
        await notice;
        assert.equal(output, text);
        await this.closeInput();
        await this.exit;
      },
    );
    const result = await git.run(root, ["rev-parse", "HEAD"]);
    assert.equal(gitLine(result.stdout), head);
    assert.equal((await git.close()).status, "stopped");
  },
);

test("checkout observation combines repository facts and falls back for ambiguous records", async (t) => {
  const { root, directory, git, setup } = await fixture(t);
  const commands: string[] = [];
  const run = git.run.bind(git);
  git.run = async (cwd, args, options) => {
    commands.push(args[0]);
    return run(cwd, args, options);
  };
  const main = await repository(root, git);
  assert(main);
  assert.deepEqual(commands, ["rev-parse", "symbolic-ref"]);
  assert.equal(main.root, root);
  assert.equal(main.head, await setup("rev-parse", "HEAD"));
  assert.equal(main.branch, await setup("symbolic-ref", "HEAD"));
  assert.equal(main.indexDigest, digestBytes(await readFile(join(root, ".git", "index"))));
  const other = join(directory, posix ? "linked\ncheckout" : "linked checkout");
  await setup("worktree", "add", "--detach", other, "HEAD");
  const linked = await repository(other, git);
  assert(linked);
  assert.equal(linked.root, other);
  assert.equal(linked.head, main.head);
  assert.equal(linked.branch, null);
  assert.equal(linked.commonDirectory, main.commonDirectory);
  assert.notEqual(linked.gitDirectory, main.gitDirectory);
  const empty = join(directory, "empty");
  await setup("init", "--quiet", empty);
  const unborn = await repository(empty, git);
  assert(unborn);
  assert.equal(unborn.head, null);
  assert.equal(unborn.indexDigest, null);
  assert(unborn.branch);
});

test("checkout rechecks require a matching direct HEAD before trusting the joined reply", async (t) => {
  const { root, git, setup } = await fixture(t);
  const current = await repository(root, git);
  assert(current?.branch && current.head);
  const joined =
    [
      current.objectFormat,
      root,
      current.commonDirectory,
      current.gitDirectory,
      "files",
      current.head,
      current.branch,
    ].join("\n") + "\n";
  const run = git.run.bind(git);
  let reply = joined;
  const commands: string[] = [];
  git.run = async (cwd, args, options) => {
    commands.push(args[0]);
    if (args.includes("--symbolic-full-name"))
      return { code: 0, stdout: Buffer.from(reply), stderr: "" };
    return run(cwd, args, options);
  };
  const check = () => repository(root, git, undefined, current);
  const head = join(current.gitDirectory, "HEAD");
  const file = await readFile(head, "utf8");
  assert.deepEqual(await check(), current);
  if (file === "ref: " + current.branch + "\n") assert.deepEqual(commands, ["rev-parse"]);
  for (const variant of [
    joined + "extra\n",
    joined.replace("\nfiles\n", "\nreftable\n"),
    joined.replace("\nfiles\n", "\n--show-ref-format\n"),
  ]) {
    commands.length = 0;
    reply = variant;
    assert.deepEqual(await check(), current);
    assert(commands.includes("symbolic-ref"));
  }
  reply = joined;
  await setup("branch", "other", current.head);
  await setup("symbolic-ref", "HEAD", "refs/heads/other");
  assert.equal((await check())?.branch, "refs/heads/other");
  await setup("symbolic-ref", "refs/heads/redirect", "refs/heads/other");
  await setup("symbolic-ref", "HEAD", "refs/heads/redirect");
  assert.equal((await check())?.branch, "refs/heads/other");
  await setup("symbolic-ref", "HEAD", "refs/heads/unborn");
  await setup("symbolic-ref", "refs/heads/HEAD", current.branch);
  assert.equal((await check())?.branch, "refs/heads/unborn");
});

test("the host captures one worktree base per team and sees an edit in the next command", async (t) => {
  const { root, directory } = await fixture(t);
  const { openHost } = await import("./fixtures/rewrite-cli-factory.ts");
  const host = await openHost({
    workspace: root,
    directory: join(directory, "run"),
    agentDir: join(directory, "agents"),
    config: { run: { execution: { maxConcurrent: 1 } } },
  });
  const isolated = (id: string) => ({ id, agent: "scout", task: "Read.", workspace: "worktree" });
  const start = {
    requestId: "team",
    command: {
      kind: "create",
      workers: [
        { id: "busy", agent: "scout", task: "hold-fixture" },
        isolated("one"),
        isolated("two"),
      ],
    },
  };
  const { runtime, caller } = host;
  try {
    const team = await runtime.execute(start, caller);
    assert.equal(team.status, "accepted", JSON.stringify(team));
    const file = join(root, "file.txt");
    const before = await stat(file);
    await writeFile(file, "changed\n");
    await utimes(file, before.atime, before.mtime);
    assert.deepEqual(await runtime.execute(start, caller), team);
    const later = await runtime.execute(
      { requestId: "later", command: { kind: "add", workers: [isolated("three")] } },
      caller,
    );
    assert.equal(later.status, "accepted", JSON.stringify(later));
    const { workers } = host.source.snapshot().snapshot;
    const load = async (worker: string) => {
      const ref = workers[worker].workspacePlan;
      assert(ref);
      const bytes = await verifyArtifact(host.directory, ref);
      const plan = workspacePlanSchema.parse(JSON.parse(bytes.toString("utf8")));
      assert.equal(plan.worker, worker);
      assert(plan.base && plan.baseTree);
      return plan;
    };
    const first = await load("one");
    const second = await load("two");
    assert.deepEqual(first.base, second.base);
    assert.equal(first.baseTree, second.baseTree);
    assert.notEqual(first.destination, second.destination);
    assert.notEqual(first.baseTree, (await load("three")).baseTree);
  } finally {
    await runtime.execute({ requestId: "stop", command: { kind: "cancel", scope: "run" } }, caller);
    assert.equal((await host.close()).status, "closed");
  }
});

test("concurrent shared plans keep distinct identities and recheck a replaced root", async (t) => {
  const { root, directory, artifacts } = await fixture(t, false);
  const layer = new WorkspaceLayer({ root, storeDirectory: directory });
  const plans = () =>
    ["first", "second"].map((worker) =>
      layer.freeze({ run: "fixture", worker, mode: "shared" }, artifacts),
    );
  const refs = await Promise.all(plans());
  assert.notDeepEqual(refs[0], refs[1]);
  await rm(root, { recursive: true });
  await writeFile(root, "replaced");
  const failed = await Promise.allSettled(plans());
  for (const plan of failed) {
    assert(plan.status === "rejected");
    assert.match(plan.reason.message, /must be a directory/);
  }
  await rm(root);
  await mkdir(root);
  assert.deepEqual(await Promise.all(plans()), refs);
});

test(
  "supervised Git scopes retain every fast stdout and stderr record under concurrent filesystem activity",
  { skip: !posix, timeout: 60_000 },
  async (t) => {
    const world = await fixture(t);
    const hook = join(world.directory, "delay-output-open.mjs");
    await writeFile(
      hook,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const original = fs.promises.open;
fs.promises.open = async (...args) => {
  if (String(args[0]).includes("/results/") && String(args[0]).endsWith(".bin"))
    await new Promise((resolve) => setTimeout(resolve, 25));
  return original(...args);
};
syncBuiltinESMExports();
`,
    );
    const nodeCommand = join(world.directory, "delayed-node");
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(
      nodeCommand,
      `#!/bin/sh\nexec ${quote(process.execPath)} --import ${quote(hook)} "$@"\n`,
      { mode: 0o755 },
    );
    const scopes = Array.from(
      { length: 8 },
      () =>
        new GitCommands({
          directory: join(world.directory, "parallel-helpers"),
          ownerEpoch: "fixture",
          artifacts: world.artifacts,
          nodeCommand,
        }),
    );
    try {
      await Promise.all(
        scopes.map(async (scope) => {
          for (let ordinal = 0; ordinal < 16; ordinal++) {
            const success = await scope.run(world.root, ["rev-parse", "--show-toplevel"]);
            assert.equal(success.code, 0);
            assert.equal(gitLine(success.stdout), world.root);
            const failure = await scope.run(
              world.root,
              ["rev-parse", "--verify", "refs/heads/absent-fixture"],
              { allowFailure: true },
            );
            assert.notEqual(failure.code, 0);
            assert.match(failure.stderr, /fatal:/);
          }
        }),
      );
    } finally {
      for (const scope of scopes) assert.equal((await scope.close()).status, "stopped");
    }
  },
);

test(
  "replacement store discovery resolves common Git storage across linked worktrees and rejects broken pointers",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    const sibling = join(world.directory, "linked");
    await world.setup("worktree", "add", "--detach", sibling, "HEAD");
    const nested = join(sibling, "nested");
    await mkdir(nested);
    const main = await discoverWorkspaceStore(world.root);
    const linked = await discoverWorkspaceStore(nested);
    assert.equal(main.commonDirectory, join(world.root, ".git"));
    assert.equal(linked.commonDirectory, main.commonDirectory);
    assert.equal(linked.store, main.store);
    assert.equal(linked.root, nested);
    assert.equal(linked.repositoryRoot, sibling);
    const ordinary = join(world.directory, "ordinary");
    await mkdir(ordinary);
    await mkdir(join(world.directory, ".git"));
    assert.equal((await discoverWorkspaceStore(ordinary)).store, join(ordinary, ".pinata", "runs"));
    await writeFile(join(ordinary, ".git"), "gitdir: absent\n");
    await assert.rejects(discoverWorkspaceStore(ordinary));
    assert(linked.gitDirectory);
    await writeFile(join(linked.gitDirectory, "commondir"), "missing-common-directory\n");
    await assert.rejects(discoverWorkspaceStore(sibling));
  },
);

test(
  "replacement helper recovery refuses a missing bootstrap while live supervisor evidence remains",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    await world.git.run(world.root, ["rev-parse", "HEAD"]);
    const supervisor = join(world.git.directory, "supervisor");
    const path = join(supervisor, "bootstrap.json");
    const bootstrap = await readFile(path);
    const identity = await readFile(join(supervisor, "identity.json"));
    try {
      await rm(path);
      const refused = await recoverGitCleanup(
        world.git.directory,
        world.git.ownerEpoch,
        world.artifacts,
      );
      assert.equal(refused.status, "unconfirmed");
      if (refused.status === "unconfirmed")
        assert.match(refused.reasons.join("; "), /bootstrap is missing/);
      assert.deepEqual(await readFile(join(supervisor, "identity.json")), identity);
      // The refusal neither kills the live helper nor replaces its retained identity.
      assert.equal(
        (await world.git.run(world.root, ["rev-parse", "--is-inside-work-tree"])).stdout
          .toString()
          .trim(),
        "true",
      );
    } finally {
      await writeFile(path, bootstrap);
    }
    assert.equal((await world.git.close()).status, "stopped");
    assert.equal(
      (await recoverGitCleanup(world.git.directory, world.git.ownerEpoch, world.artifacts)).status,
      "stopped",
    );
  },
);

test(
  "replacement capture tracks dirty-to-dirty and untracked content without changing the user's index or HEAD",
  { skip: !posix, timeout: 60_000 },
  async (t) => {
    const world = await fixture(t);
    await writeFile(join(world.root, "file.txt"), "first\n");
    await writeFile(join(world.root, "untracked.txt"), "new\n");
    const head = await world.setup("rev-parse", "HEAD");
    const index = await readFile(join(world.root, ".git", "index"));
    const first = await captureManifest(world.root, world.git, world.artifacts);
    assert.equal(first.observation.status, "stable");
    await writeFile(join(world.root, "file.txt"), "second\n");
    const second = await captureManifest(world.root, world.git, world.artifacts);
    assert.notEqual(first.observation.fingerprint, second.observation.fingerprint);
    assert(second.entries.some((entry) => entry.path === "untracked.txt"));
    const tree = await writeTree(world.root, second, world.git, world.artifacts);
    assert.equal(
      gitLine((await world.git.run(world.root, ["show", `${tree}:file.txt`])).stdout),
      "second",
    );
    assert.equal(await world.setup("rev-parse", "HEAD"), head);
    assert.deepEqual(await readFile(join(world.root, ".git", "index")), index);
    const ref = await world.artifacts.put(Buffer.from(canonicalJson(second)));
    assert.deepEqual(await readManifest(ref, world.artifacts), second);
  },
);

test(
  "replacement capture reports concurrent changes as unstable and includes byte content in non-Git observations",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t, false);
    await writeFile(join(world.root, "plain.txt"), "before");
    const unstable = await captureManifest(world.root, world.git, world.artifacts, {
      betweenScans: () => writeFile(join(world.root, "plain.txt"), "after"),
    });
    assert.equal(unstable.observation.status, "unstable");
    const stable = await captureManifest(world.root, world.git, world.artifacts);
    assert.equal(stable.observation.status, "stable");
    const entry = stable.entries[0];
    assert(entry.mode !== "160000");
    assert.equal(Buffer.from(await world.artifacts.read(entry.blob)).toString(), "after");
    const location = await workspaceStore(world.root, world.git);
    assert.equal(location.store, join(world.root, ".pinata", "runs"));
    assert.equal(location.repository, undefined);
  },
);

test("non-Git discovery preserves explicit paths and exclusions on both scans", async (t) => {
  const { root, git, artifacts } = await fixture(t, false);
  for (const dir of ["src/deep", "src/.git", "src/.pinata", "src/node_modules", "skip"]) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, "a"), dir);
  }
  await writeFile(join(root, "src", "\uFFFD"), "valid replacement character");
  await writeFile(join(root, "first"), "before");
  const manifest = await captureManifest(root, git, artifacts, {
    paths: [".", "src", "src/deep/a"],
    excludePaths: ["skip"],
    betweenScans: () => writeFile(join(root, "first"), "second"),
  });
  assert.equal(manifest.observation.status, "unstable");
  assert.deepEqual(
    manifest.entries.map((entry) => entry.path),
    ["first", "src/deep/a", "src/\uFFFD"],
  );
  const explicit = await captureManifest(root, git, artifacts, { paths: ["src/node_modules"] });
  assert.deepEqual(
    explicit.entries.map((entry) => entry.path),
    ["src/node_modules/a"],
  );
});

test(
  "non-Git discovery refuses ambiguous filenames before publication",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { root, git, artifacts } = await fixture(t, false);
    const path = Buffer.concat([Buffer.from(join(root, "bad-")), Buffer.from([0xff])]);
    await writeFile(path, "unrepresentable");
    try {
      await assert.rejects(captureManifest(root, git, artifacts), { code: "ENOENT" });
    } finally {
      await rm(path);
    }
  },
);

test(
  "non-Git discovery observes a directory replaced with a link between scans",
  { skip: !posix },
  async (t) => {
    const { root, directory, git, artifacts } = await fixture(t, false);
    const dir = join(root, "src");
    const other = join(directory, "other");
    await mkdir(dir);
    await mkdir(other);
    await writeFile(join(dir, "inside"), "inside");
    await writeFile(join(other, "outside"), "outside");
    const manifest = await captureManifest(root, git, artifacts, {
      async betweenScans() {
        await rm(dir, { recursive: true });
        await symlink(other, dir);
      },
    });
    assert.equal(manifest.observation.status, "unstable");
    assert.deepEqual(
      manifest.entries.map(({ path, mode }) => [path, mode]),
      [["src", "120000"]],
    );
    await assert.rejects(
      captureManifest(root, git, artifacts, { paths: ["src/outside"] }),
      /traverses a link/,
    );
  },
);

test(
  "replacement capture retains modes and link objects without traversing links or accepting unsafe paths",
  { skip: !posix, timeout: 40_000 },
  async (t) => {
    const world = await fixture(t);
    await chmod(join(world.root, "file.txt"), 0o755);
    await symlink("file.txt", join(world.root, "alias"));
    const manifest = await captureManifest(world.root, world.git, world.artifacts);
    assert.equal(manifest.entries.find((entry) => entry.path === "file.txt")?.mode, "100755");
    assert.equal(manifest.entries.find((entry) => entry.path === "alias")?.mode, "120000");
    await assert.rejects(workspacePath(world.root, "alias"), /link/);
    for (const path of [
      "../outside",
      "/absolute",
      "x/../../bad",
      ".git/config",
      "x/.PiNaTa/control",
      "x\\y",
      "C:/x",
    ])
      assert(validateManifestPath(path), path);
  },
);

test("large capture keeps Git and artifact hashes distinct across a mutable port", async (t) => {
  const { root, git, artifacts, setup } = await fixture(t);
  const payload = Buffer.alloc(2 * 1024 * 1024 + 17, 31);
  payload[payload.length - 1] = 0;
  for (const path of ["first.bin", "second.bin"]) await writeFile(join(root, path), payload);
  const expected = await setup("hash-object", "--no-filters", "first.bin");
  let puts = 0;
  const manifest = await captureManifest(root, git, {
    ...artifacts,
    async put(bytes) {
      const result = await artifacts.put(bytes);
      if (payload.equals(bytes)) {
        puts++;
        bytes.fill(0);
      }
      return result;
    },
  });
  assert.equal(manifest.observation.status, "stable");
  assert.equal(puts, 1);
  const tree = await writeTree(root, manifest, git, artifacts);
  for (const path of ["first.bin", "second.bin"]) {
    const entry = manifest.entries.find((file) => file.path === path);
    assert(entry && entry.mode !== "160000");
    assert.equal(entry.blob.digest, digestBytes(payload));
    assert.equal(entry.objectId, expected);
    assert.equal(await setup("rev-parse", tree + ":" + path), expected);
  }
});

test(
  "capture publishes identical contents once per batch with independent modes and refs",
  { timeout: 30000 },
  async (t) => {
    const { root, git, artifacts } = await fixture(t);
    const value = Buffer.from("shared bytes\n");
    const paths = Array.from({ length: 65 }, (_, i) => "copy-" + String(i).padStart(2, "0"));
    for (const path of paths) await writeFile(join(root, path), value);
    if (posix) {
      await chmod(join(root, paths[0]), 0o755);
      await symlink(value.toString(), join(root, "copy-link"));
    }
    let calls = 0,
      observations = 0;
    const port: ArtifactPort = {
      ...artifacts,
      async put(bytes) {
        if (!value.equals(bytes)) return artifacts.put(bytes);
        calls++;
        const result = await artifacts.put(bytes);
        bytes.fill(0);
        return result;
      },
    };
    const capture = () =>
      captureManifest(root, git, port, {
        beforeRead: async (path) => {
          if (path.startsWith("copy-")) observations++;
        },
      });
    for (let round = 1; round <= 2; round++) {
      const manifest = await capture();
      assert.equal(manifest.observation.status, "stable");
      const copies = manifest.entries.filter((e) => e.path.startsWith("copy-"));
      assert.equal(copies.length, paths.length + Number(posix));
      assert.equal(observations, round * 2 * copies.length);
      assert.equal(calls, round * 3);
      const refs = new Set<ArtifactRef>();
      for (const entry of copies) {
        assert(entry.mode !== "160000");
        assert.equal(entry.blob.digest, digestBytes(value));
        refs.add(entry.blob);
      }
      assert.equal(refs.size, copies.length);
      if (posix) {
        assert.equal(copies[0].mode, "100755");
        assert.equal(copies[1].mode, "100644");
        assert.equal(copies.at(-1)?.mode, "120000");
      }
      const tree = await writeTree(root, manifest, git, artifacts);
      assert.equal(
        (await git.run(root, ["show", tree + ":" + paths[0]])).stdout.toString(),
        value.toString(),
      );
    }
  },
);

test(
  "a duplicate publication failure drains distinct content and prevents later batches",
  { timeout: 30000 },
  async (t) => {
    const { root, git, artifacts } = await fixture(t, false);
    for (let i = 0; i < 33; i++) {
      const path = "file-" + String(i).padStart(2, "0");
      const content = i % 2 ? "other" : "same";
      await writeFile(join(root, path), i === 32 ? "later" : content);
    }
    const calls: string[] = [];
    let complete = false;
    await assert.rejects(
      captureManifest(root, git, {
        ...artifacts,
        async put(bytes) {
          const key = Buffer.from(bytes).toString();
          calls.push(key);
          if (key === "same") throw new Error("batch failure");
          const result = await artifacts.put(bytes);
          complete = true;
          return result;
        },
      }),
      /batch failure/,
    );
    assert.deepEqual(calls, ["same", "other"]);
    assert(complete);
    const next = await captureManifest(root, git, artifacts);
    assert.equal(next.observation.status, "stable");
    assert.equal(next.entries.length, 33);
  },
);

test(
  "replacement capture does not turn artifact-store failure into an empty stable snapshot",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t, false);
    await writeFile(join(world.root, "plain.txt"), "retained content");
    await assert.rejects(
      captureManifest(world.root, world.git, {
        ...world.artifacts,
        async put() {
          throw Object.assign(new Error("artifact directory disappeared"), { code: "ENOENT" });
        },
      }),
      /artifact directory disappeared/,
    );
  },
);

test("two identical short reads cannot make a workspace capture stable", async (t) => {
  const { root, git, artifacts } = await fixture(t, false);
  await writeFile(join(root, "plain.txt"), "complete");
  const original = fs.readFile;
  let reads = 0;
  const short = t.mock.method(fs, "readFile", (...args: unknown[]) => {
    const [fd, done] = args;
    if (typeof fd !== "number" || typeof done !== "function")
      return Reflect.apply(original, fs, args);
    reads++;
    queueMicrotask(() => done(null, Buffer.from("comp")));
  });
  try {
    // Capture binds the descriptor reader once when the module loads.
    syncBuiltinESMExports();
    const source = new URL("../../engine/workspace/capture.ts?short", import.meta.url);
    const isolated: typeof import("../../engine/workspace/capture.ts") = await import(source.href);
    const observed = await isolated.captureManifest(root, git, artifacts);
    assert.equal(reads, 2);
    assert.equal(observed.observation.status, "unstable");
    assert.deepEqual(observed.entries, []);
  } finally {
    short.mock.restore();
    syncBuiltinESMExports();
  }
  const complete = await captureManifest(root, git, artifacts);
  assert.equal(complete.observation.status, "stable");
  assert.equal(complete.entries.length, 1);
});

test(
  "replacement capture marks disappearance after file inspection as unstable",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    let removed = false;
    const manifest = await captureManifest(world.root, world.git, world.artifacts, {
      beforeRead: async (path) => {
        if (path !== "file.txt" || removed) return;
        removed = true;
        await rm(join(world.root, path));
      },
    });
    assert.equal(manifest.observation.status, "unstable");
    assert.equal(manifest.entries.length, 0);
    assert.equal(
      (await captureManifest(world.root, world.git, world.artifacts)).observation.status,
      "stable",
    );
  },
);

test(
  "replacement capture never reads outside bytes after a file becomes a symlink",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    const external = join(world.directory, "outside-secret.txt");
    const secret = "outside content must not enter retained artifacts";
    await writeFile(external, secret);
    const retained: Buffer[] = [];
    let swapped = false;
    const manifest = await captureManifest(
      world.root,
      world.git,
      {
        ...world.artifacts,
        async put(bytes) {
          retained.push(Buffer.from(bytes));
          return world.artifacts.put(bytes);
        },
      },
      {
        beforeRead: async (path) => {
          if (path !== "file.txt" || swapped) return;
          swapped = true;
          await rm(join(world.root, path));
          await symlink(external, join(world.root, path));
        },
      },
    );
    assert.equal(manifest.observation.status, "unstable");
    assert.equal(manifest.entries[0]?.mode, "120000");
    assert(!retained.some((bytes) => bytes.toString("utf8").includes(secret)));
  },
);

test(
  "capture checks a common ancestor again after every group and between scans",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    const parent = join(world.root, "dir");
    const outside = join(world.directory, "outside");
    await mkdir(outside);
    for (const phase of ["group", "scan"]) {
      await mkdir(parent);
      for (let i = 0; i < 33; i++) {
        await writeFile(join(parent, String(i)), "inside");
        await writeFile(join(outside, String(i)), "outside");
      }
      await world.setup("add", "dir");
      const replace = async () => {
        await rm(parent, { recursive: true });
        await symlink(outside, parent);
      };
      const retained: string[] = [];
      await assert.rejects(
        captureManifest(
          world.root,
          world.git,
          {
            ...world.artifacts,
            async put(bytes) {
              retained.push(Buffer.from(bytes).toString());
              return world.artifacts.put(bytes);
            },
          },
          {
            beforeRead: async (path) => {
              if (phase === "group" && path === "dir/0") await replace();
            },
            betweenScans: async () => {
              if (phase === "scan") await replace();
            },
          },
        ),
        /Workspace path traverses a link: dir\//,
      );
      assert(!retained.includes("outside"));
      await rm(parent);
    }
  },
);

test(
  "replacement capture refuses a tracked submodule root replaced by a symlink",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const world = await fixture(t);
    const head = await world.setup("rev-parse", "HEAD");
    await world.setup("update-index", "--add", "--cacheinfo", `160000,${head},module`);
    const external = join(world.directory, "outside-module");
    await mkdir(external);
    await symlink(external, join(world.root, "module"));
    await assert.rejects(
      captureManifest(world.root, world.git, world.artifacts),
      /Submodule root is not a real directory/,
    );
  },
);

test(
  "supervised Git tree batches preserve binary contents, odd paths, modes, duplicates and gitlinks",
  { timeout: 30000 },
  async (t) => {
    const world = await fixture(t);
    const name = posix ? "line\nbreak\t☃" : "spaces ☃";
    const body = Buffer.from([0, 10, 9, 255, 65, 10, 0, 10]);
    await writeFile(join(world.root, name), body);
    await writeFile(join(world.root, "executable"), body);
    await writeFile(join(world.root, "empty"), "");
    if (posix) await symlink("file.txt", join(world.root, "link"));
    await world.setup("add", "-A");
    await world.setup("update-index", "--chmod=+x", "executable");
    const head = await world.setup("rev-parse", "HEAD");
    await world.setup("update-index", "--add", "--cacheinfo", `160000,${head},sub`);
    const tree = await world.setup("write-tree");
    const original = world.git.run.bind(world.git);
    const requests: string[][] = [];
    world.git.run = (cwd, args, options) => {
      if (args[0] === "cat-file") {
        assert.equal(args[1], "--batch");
        requests.push(options?.input?.trimEnd().split("\n") ?? []);
      }
      return original(cwd, args, options);
    };
    const manifest = await manifestAtTree(world.root, tree, world.git, world.artifacts);
    assert.equal(manifest.observation.status, "stable");
    assert.equal(manifest.entries.length, posix ? 6 : 5);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].length, posix ? 4 : 3);
    assert.equal(new Set(requests[0]).size, requests[0].length);
    const files = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    for (const path of [name, "executable"]) {
      const entry = files.get(path);
      assert(entry && entry.mode !== "160000");
      assert.equal(entry.mode, path === name ? "100644" : "100755");
      assert.deepEqual(await world.artifacts.read(entry.blob), body);
    }
    assert.deepEqual(files.get("sub"), { path: "sub", mode: "160000", objectId: head });
    assert.equal(files.get("link")?.mode, posix ? "120000" : undefined);
    assert.equal(await writeTree(world.root, manifest, world.git, world.artifacts), tree);
  },
);

async function treeFixture(t: TestContext, count: number) {
  const world = await fixture(t);
  const blobs = new Map<string, Buffer>();
  const listing: string[] = [];
  for (let index = 0; index < count; index++) {
    const bytes = Buffer.from(`file ${index}\n`);
    const id = createHash("sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    listing.push(`100644 blob ${id}  ${bytes.length}\tfile-${index}\0`);
    blobs.set(
      id,
      Buffer.concat([Buffer.from(`${id} blob ${bytes.length}\n`), bytes, Buffer.from("\n")]),
    );
  }
  const batches: number[] = [];
  const hook = { reply: (bytes: Buffer) => bytes };
  const original = world.git.run.bind(world.git);
  world.git.run = async (cwd, args, options) => {
    options?.signal?.throwIfAborted();
    const reply = (stdout: Buffer) => ({ stdout, code: 0, stderr: "" });
    if (args[1] === "--show-object-format") return reply(Buffer.from("sha256\n"));
    if (args[0] === "ls-tree") return reply(Buffer.from(listing.join("")));
    if (args[0] !== "cat-file") return original(cwd, args, options);
    assert.equal(args[1], "--batch");
    assert(options && options.input && options.input.endsWith("\n"));
    const ids = options.input.trimEnd().split("\n");
    batches.push(ids.length);
    return reply(
      hook.reply(
        Buffer.concat(
          ids.map((id) => {
            const blob = blobs.get(id);
            assert(blob);
            return blob;
          }),
        ),
      ),
    );
  };
  return { ...world, batches, hook };
}

test(
  "Git blob work scales with bounded object batches and drains cancellation",
  { timeout: 30000 },
  async (t) => {
    const world = await treeFixture(t, 4097);
    const manifest = await manifestAtTree(world.root, "HEAD", world.git, world.artifacts);
    assert.equal(manifest.entries.length, 4097);
    assert.deepEqual(world.batches, [2048, 2048, 1]);
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(
      manifestAtTree(
        world.root,
        "HEAD",
        world.git,
        {
          ...world.artifacts,
          async put(bytes) {
            calls++;
            controller.abort(new Error("Stop publishing"));
            return world.artifacts.put(bytes);
          },
        },
        controller.signal,
      ),
      /Stop publishing/,
    );
    assert.equal(calls, 1);
    assert.deepEqual(world.batches, [2048, 2048, 1, 2048]);
  },
);

test(
  "Git blob batches reject reordered, corrupt and truncated evidence before any publication",
  { timeout: 30000 },
  async (t) => {
    const world = await treeFixture(t, 2);
    let publications = 0;
    const mutations: Array<(bytes: Buffer) => Buffer> = [
      (bytes) => bytes.subarray(1),
      (bytes) => bytes.subarray(0, -1),
      (bytes) => Buffer.concat([bytes, Buffer.from("\n")]),
      (bytes) =>
        Buffer.concat([bytes.subarray(bytes.length / 2), bytes.subarray(0, bytes.length / 2)]),
      (bytes) => Buffer.from(bytes.toString().replace("blob", "tree")),
      (bytes) => Buffer.from(bytes.toString().replace("blob 7", "blob 8")),
      (bytes) => Buffer.from(bytes.toString().replace("file 1", "File 1")),
      (bytes) => Buffer.from(bytes.toString().replace("file 0\n\n", "file 0\nX")),
    ];
    for (const mutate of mutations) {
      world.hook.reply = mutate;
      await assert.rejects(
        manifestAtTree(world.root, "HEAD", world.git, {
          ...world.artifacts,
          async put(bytes) {
            publications++;
            return world.artifacts.put(bytes);
          },
        }),
        /Git batch|Git object content/,
      );
    }
    assert.equal(publications, 0);
  },
);

test(
  "writing an existing tree verifies every artifact and stages only missing blobs",
  { timeout: 30000 },
  async (t) => {
    const world = await fixture(t);
    for (let i = 0; i < 48; i++) await writeFile(join(world.root, `tracked-${i}`), `file ${i}\n`);
    await world.setup("add", "-A");
    const originalTree = await world.setup("write-tree");
    const index = await readFile(join(world.root, ".git", "index"));
    const base = await manifestAtTree(world.root, originalTree, world.git, world.artifacts);
    const staged: number[] = [];
    const run = world.git.run.bind(world.git);
    world.git.run = (cwd, args, options) => {
      if (args[0] === "hash-object") staged.push(options?.input?.trimEnd().split("\n").length ?? 0);
      return run(cwd, args, options);
    };
    let reads = 0;
    const retained = {
      ...world.artifacts,
      async read(ref: Parameters<ArtifactPort["read"]>[0]) {
        reads++;
        return world.artifacts.read(ref);
      },
    };
    assert.equal(await writeTree(world.root, base, world.git, retained), originalTree);
    assert.equal(reads, base.entries.length);
    assert.deepEqual(staged, []);
    const corrupt = base.entries.at(-1);
    assert(corrupt && corrupt.mode !== "160000");
    await assert.rejects(
      writeTree(world.root, base, world.git, {
        ...retained,
        async read(ref) {
          const bytes = Buffer.from(await retained.read(ref));
          if (ref.digest === corrupt.blob.digest) bytes[0] ^= 1;
          return bytes;
        },
      }),
      /does not match/,
    );
    assert.deepEqual(staged, []);
    await writeFile(join(world.root, "file.txt"), "uncommitted\n");
    await writeFile(join(world.root, "also.txt"), "uncommitted\n");
    const changed = await captureManifest(world.root, world.git, world.artifacts);
    const updated = await writeTree(world.root, changed, world.git, retained);
    assert.notEqual(updated, originalTree);
    assert.deepEqual(staged, [1]);
    assert.equal(await writeTree(world.root, changed, world.git, retained), updated);
    assert.deepEqual(staged, [1]);
    assert.deepEqual(await readFile(join(world.root, ".git", "index")), index);
    assert.equal(await world.setup("show", updated + ":file.txt"), "uncommitted");
  },
);

test(
  "capture drains sibling publications on failure and stops before a later group",
  { timeout: 30000 },
  async (t) => {
    const world = await fixture(t, false);
    for (let index = 0; index < 40; index++) {
      const file = index.toString().padStart(2, "0");
      await writeFile(join(world.root, file), file);
    }
    let unblock = () => {};
    const failure = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const puts = new Set<string>();
    let finished = false;
    await assert.rejects(
      captureManifest(world.root, world.git, {
        read: world.artifacts.read,
        async put(bytes) {
          const name = Buffer.from(bytes).toString();
          puts.add(name);
          if (name === "01") {
            unblock();
            throw new Error("failed write");
          }
          if (name === "00") {
            await failure;
            await new Promise<void>((resolve) => setImmediate(resolve));
            finished = true;
            throw new Error("earlier file");
          }
          return world.artifacts.put(bytes);
        },
      }),
      /earlier file/,
    );
    assert(finished);
    assert.deepEqual(
      [...puts].sort(),
      Array.from({ length: 32 }, (_, index) => index.toString().padStart(2, "0")),
    );
    const abort = new AbortController();
    let inspected = 0;
    await assert.rejects(
      captureManifest(world.root, world.git, world.artifacts, {
        signal: abort.signal,
        beforeRead: async () => {
          if (++inspected === 1) abort.abort();
        },
      }),
      { name: "AbortError" },
    );
    assert.equal(inspected, 1);
  },
);

test(
  "capture fingerprints both reads but retains only the final files, even with restored timestamps",
  { timeout: 30000 },
  async (t) => {
    const world = await fixture(t, false);
    const path = join(world.root, "changed.txt");
    await writeFile(path, "same size A");
    const before = await stat(path);
    const retained: string[] = [];
    const current = await captureManifest(
      world.root,
      world.git,
      {
        read: world.artifacts.read,
        async put(bytes) {
          retained.push(Buffer.from(bytes).toString());
          return world.artifacts.put(bytes);
        },
      },
      {
        async betweenScans() {
          assert.deepEqual(retained, []);
          await writeFile(path, "same size B");
          await utimes(path, before.atime, before.mtime);
        },
      },
    );
    assert.equal(current.observation.status, "unstable");
    assert.deepEqual(retained, ["same size B"]);
    const entry = current.entries[0];
    assert(entry.mode !== "160000");
    assert.equal(Buffer.from(await world.artifacts.read(entry.blob)).toString(), "same size B");
  },
);

async function untrackedBlobs(t: TestContext) {
  const world = await fixture(t);
  const { root, git, artifacts } = world;
  const repo = await repository(root, git);
  assert(repo?.head);
  const entries: WorkspaceEntry[] = [];
  const marker = "reset refs/heads/forbidden";
  for (let i = 0; i < 288; i++) {
    const payload = Buffer.from(
      "file " + i + " π\0\n" + marker + "\nfrom " + repo.head + "\n\ndone\n",
    );
    const bytes =
      i === 0 ? Buffer.alloc(0) : Buffer.concat([payload, Buffer.alloc(i === 1 ? 20000 : 1, 255)]);
    const blob = await artifacts.put(bytes);
    const objectId = createHash(repo.objectFormat)
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");
    entries.push({ path: "file-" + String(i).padStart(3, "0"), mode: "100644", objectId, blob });
  }
  const stamp = new Date().toISOString();
  const manifest: WorkspaceManifest = {
    schemaVersion: 1,
    repository: repo,
    entries,
    observation: {
      startedAt: stamp,
      endedAt: stamp,
      status: "stable",
      scope: ["."],
      fingerprint: digestValue({ entries, repository: repo }),
    },
  };
  return { ...world, manifest, marker };
}

test(
  "Git imports binary files as data and keeps their contents out of command requests",
  { timeout: 30000 },
  async (t) => {
    const { root, git, artifacts, setup, manifest, marker } = await untrackedBlobs(t);
    const before = await setup("show-ref");
    const index = await readFile(join(root, ".git", "index"));
    const tree = await writeTree(root, manifest, git, artifacts);
    assert.equal(
      await setup("ls-tree", "-r", tree),
      manifest.entries.map((e) => e.mode + " blob " + e.objectId + "\t" + e.path).join("\n"),
    );
    assert.equal(await setup("show-ref"), before);
    assert.deepEqual(await readFile(join(root, ".git", "index")), index);
    assert.equal(await writeTree(root, manifest, git, artifacts), tree);
    const requests = join(git.directory, "requests");
    let imports = 0,
      individual = 0;
    for (const name of await readdir(requests)) {
      const text = await readFile(join(requests, name), "utf8");
      assert(!text.includes(marker));
      const request = gitRequestSchema.parse(JSON.parse(text));
      if (request.blobs) imports++;
      if (request.args.includes("hash-object")) individual++;
    }
    const help = await git.run(root, ["fast-import", "-h"], { allowFailure: true });
    const supports =
      (help.code === 0 || help.code === 129) &&
      (help.stdout.includes("--done") || help.stderr.includes("--done"));
    assert.equal(imports, supports ? 1 : 0);
    assert.equal(individual, 1);
    assert(!(await readdir(git.directory)).some((name) => name.startsWith("tree-")));
  },
);

for (const damage of ["stream", "request"]) {
  test(
    "Git rejects a changed blob " + damage + " before dispatch and retains the failed stage",
    async (t) => {
      const { root, git, artifacts, setup, manifest } = await untrackedBlobs(t);
      const before = await setup("show-ref");
      // Force the staged path even on a minimal Git installation. The
      // damaged request must fail before the helper invokes fast-import.
      const run = GitCommands.prototype.run;
      t.mock.method(
        GitCommands.prototype,
        "run",
        function (this: GitCommands, ...args: Parameters<typeof run>) {
          if (args[1][0] === "fast-import" && args[1].includes("-h"))
            return Promise.resolve({ code: 0, stderr: "", stdout: Buffer.from("--done") });
          return run.apply(this, args);
        },
      );
      const write = SupervisedProcess.prototype.writeInput;
      let damaged = false;
      t.mock.method(
        SupervisedProcess.prototype,
        "writeInput",
        async function (this: SupervisedProcess, line: string) {
          const notice = gitNoticeSchema.parse(JSON.parse(line));
          if (typeof notice !== "string") {
            const path = join(git.directory, "requests", notice.id + ".json");
            const request = gitRequestSchema.parse(JSON.parse(await readFile(path, "utf8")));
            assert(request.blobs);
            const { stage, digest } = request.blobs;
            const body = join(git.directory, "tree-" + stage, "blobs-" + digest);
            const bytes = await readFile(body);
            bytes[0] ^= 1;
            if (damage === "stream") await writeFile(body, bytes);
            else
              await writeFile(
                path,
                canonicalJson({ ...request, args: [...request.args, "--force"] }),
              );
            damaged = true;
          }
          await write.call(this, line);
        },
      );
      await assert.rejects(writeTree(root, manifest, git, artifacts), /before command completion/);
      assert(damaged);
      assert.equal((await git.close()).status, "stopped");
      assert.equal(
        (await readdir(git.directory)).filter((name) => name.startsWith("tree-")).length,
        1,
      );
      assert.equal(await setup("show-ref"), before);
      const object = manifest.entries[3].objectId;
      assert(object);
      await assert.rejects(setup("cat-file", "-t", object));
    },
  );
}
