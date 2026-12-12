// Run with a fresh output directory, file count, unique blob count and pass count.
// Include supervised Git startup and cleanup. Verify every retained byte afterwards.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { processArtifacts } from "../engine/backends/process-transport.ts";
import type { ArtifactPort } from "../engine/contracts/backend.ts";
import { GitCommands, type GitReply } from "../engine/workspace/git.ts";
import { manifestAtTree } from "../engine/workspace/tree.ts";

const directory = resolve(process.argv[2]);
const count = Number(process.argv[3] ?? 201);
const unique = Number(process.argv[4] ?? count);
const passes = Number(process.argv[5] ?? 1);
assert([count, unique, passes].every((n) => Number.isSafeInteger(n) && n > 0) && unique <= count);
await mkdir(directory);
await mkdir(join(directory, "artifacts"));
const repository = join(await realpath(directory), "repo");
await mkdir(repository);
const content = (index: number) => Buffer.from(`export const value = ${index % unique};\n`);
const paths = Array.from({ length: count }, (_, i) => `module-${String(i).padStart(8, "0")}.ts`);
for (let i = 0; i < count; i += 64)
  await Promise.all(
    paths.slice(i, i + 64).map((path, j) => writeFile(join(repository, path), content(i + j))),
  );
const setup = async (...args: string[]) =>
  (await promisify(execFile)("git", ["-C", repository, ...args])).stdout.trim();
await setup("init", "-q");
await setup("-c", "core.autocrlf=false", "add", "-A");
const tree = await setup("write-tree");
const disk = processArtifacts(directory);
class CountingGit extends GitCommands {
  readonly counts: Record<string, number> = {};
  override run(
    cwd: string,
    args: readonly string[],
    options?: Parameters<GitCommands["run"]>[2],
  ): Promise<GitReply> {
    this.counts[args[0]] = (this.counts[args[0]] ?? 0) + 1;
    return super.run(cwd, args, options);
  }
}
for (let pass = 1; pass <= passes; pass++) {
  let publications = 0;
  let bytes = 0;
  const artifacts: ArtifactPort = {
    read: disk.read,
    async put(input) {
      publications++;
      bytes += input.length;
      return disk.put(input);
    },
  };
  const usage = process.cpuUsage();
  const start = performance.now();
  const git = new CountingGit({
    directory: join(directory, "helpers"),
    ownerEpoch: "tree-benchmark",
    artifacts: disk,
  });
  let manifest;
  let captured;
  let cleanup;
  try {
    manifest = await manifestAtTree(repository, tree, git, artifacts);
    captured = performance.now();
  } finally {
    cleanup = await git.close();
  }
  const end = performance.now();
  const cpu = process.cpuUsage(usage);
  const peakRssKiB = process.resourceUsage().maxRSS;
  assert.equal(cleanup.status, "stopped");
  assert.equal(manifest.observation.status, "stable");
  assert.equal(manifest.entries.length, count);
  for (const [i, entry] of manifest.entries.entries()) {
    assert.equal(entry.path, paths[i]);
    assert.equal(entry.mode, "100644");
    assert.deepEqual(await disk.read(entry.blob), content(i));
  }
  console.log(
    JSON.stringify({
      pass,
      count,
      unique,
      tree,
      commands: git.counts,
      publications,
      bytes,
      captureMs: captured - start,
      cleanupMs: end - captured,
      wallMs: end - start,
      cpuMs: (cpu.user + cpu.system) / 1000,
      peakRssKiB,
      cleanup: cleanup.status,
    }),
  );
}
