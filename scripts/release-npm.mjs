import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { checkStagedFiles, stagePackage } from "./stage-package.mjs";

const REGISTRY = "https://registry.npmjs.org";
const NAME = "pi-pinata";
const REPOSITORY = "git+https://github.com/funsaized/pinata.git";
const VISIBILITY_MINUTES = 20;
const npm = (args, cwd) =>
  execFileSync("npm", [...args, "--registry", REGISTRY], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

// Stable versions publish to `latest`; prereleases (X.Y.Z-next.N) only to `next`.
export function distTag(version) {
  return /^\d+\.\d+\.\d+-next\.\d+$/.test(version) ? "next" : "latest";
}

export function validateRelease(tag, manifest, lock, packed) {
  assert.match(
    tag,
    /^v\d+\.\d+\.\d+(?:-next\.\d+)?$/,
    "Release an exact vX.Y.Z or vX.Y.Z-next.N tag",
  );
  assert.equal(manifest.name, NAME);
  assert.equal(manifest.version, tag.slice(1), "Tag and package version differ");
  assert.equal(manifest.repository?.url, REPOSITORY);
  assert(!manifest.private && !manifest.publishConfig, "Unexpected publication settings");
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  assert.equal(packed.name, NAME);
  assert.equal(packed.version, manifest.version);
  assert.equal(packed.filename, `${NAME}-${manifest.version}.tgz`);
  const allowed =
    /^(?:package\.json|README\.md|LICENSE|(?:bin|engine|agents|skills|prompts|docs|examples)\/.+)$/;
  for (const { path: file } of packed.files) {
    assert(allowed.test(file), `Unexpected packed file: ${file}`);
    assert(!file.split("/").some((part) => part.startsWith(".") || part === "node_modules"));
  }
  for (const required of [
    "engine/index.ts",
    "engine/pi/extension.ts",
    "engine/backends/supervision/PinataJobLauncher.cs",
    "engine/backends/supervision/windows-helper.ts",
    "engine/backends/supervision/windows-job.ts",
    "bin/pinata.mjs",
    "skills/subagents/SKILL.md",
    "agents/scout.md",
    "agents/builder.md",
    "agents/reviewer.md",
    "examples/agents/delegator.md",
    "docs/reference/catalog.json",
  ])
    assert(
      packed.files.some((file) => file.path === required),
      `Missing ${required}`,
    );
}

function published(version, runNpm) {
  try {
    return JSON.parse(runNpm(["view", `${NAME}@${version}`, "--json", "--prefer-online"]));
  } catch (error) {
    let code;
    try {
      code = JSON.parse(error.stdout).error?.code;
    } catch {
      throw error;
    }
    if (code !== "E404") throw error;
    return undefined;
  }
}

function requireTrustedWorkflow(version, env) {
  assert(
    env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_REPOSITORY === "funsaized/pinata" &&
      env.GITHUB_WORKFLOW_REF ===
        `funsaized/pinata/.github/workflows/release.yml@${env.GITHUB_REF}` &&
      (env.GITHUB_EVENT_NAME === "workflow_dispatch" ||
        (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === `refs/tags/v${version}`)),
    "Only the Piñata release workflow can publish to npm",
  );
  assert(
    env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    "The npm release job needs id-token: write for trusted publishing",
  );
}

export async function publishAndVerify(
  packed,
  tarball,
  { runNpm = npm, env = process.env, now = () => performance.now(), wait = sleep } = {},
) {
  const { version, integrity } = packed;
  let remote = published(version, runNpm);
  if (remote === undefined) {
    requireTrustedWorkflow(version, env);
    console.log(
      `Publishing ${NAME}@${version} (${distTag(version)}): ${packed.files.length} inspected files`,
    );
    runNpm([
      "publish",
      tarball,
      "--access",
      "public",
      "--provenance",
      "--ignore-scripts",
      "--tag",
      distTag(version),
    ]);
    // npm scans new versions before making them visible. Always read once at the deadline.
    const deadline = now() + VISIBILITY_MINUTES * 60_000;
    console.log(`Waiting up to ${VISIBILITY_MINUTES} minutes for ${NAME}@${version} on npm`);
    for (;;) {
      const lastAttempt = now() >= deadline;
      remote = published(version, runNpm);
      if (remote !== undefined) break;
      if (lastAttempt) {
        throw new Error(
          `${NAME}@${version} still missing after ${VISIBILITY_MINUTES} minutes. Inspect npm before retrying this tag.`,
        );
      }
      const remaining = deadline - now();
      if (remaining > 0) await wait(Math.min(5000, remaining));
    }
  }
  // A retry can only accept the exact tarball already on npm, never another build.
  assert.equal(remote.name, NAME);
  assert.equal(remote.version, version);
  assert.equal(remote.repository?.url, REPOSITORY);
  assert.equal(
    remote.dist?.integrity,
    integrity,
    "Registry artifact differs from inspected tarball",
  );
}

export async function release(tag) {
  const manifest = JSON.parse(await fs.readFile("package.json", "utf8"));
  const lock = JSON.parse(await fs.readFile("package-lock.json", "utf8"));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pinata-release-"));
  try {
    const [preview] = JSON.parse(npm(["pack", "--ignore-scripts", "--json", "--dry-run"]));
    validateRelease(tag, manifest, lock, preview);
    const source = await stagePackage(process.cwd(), dir, preview.files);
    const [packed] = JSON.parse(
      npm(["pack", "--ignore-scripts", "--json", "--pack-destination", dir], source),
    );
    validateRelease(tag, manifest, lock, packed);
    checkStagedFiles(preview, packed);
    const tarball = path.join(dir, packed.filename);
    const integrity =
      "sha512-" +
      createHash("sha512")
        .update(await fs.readFile(tarball))
        .digest("base64");
    assert.equal(integrity, packed.integrity);
    await publishAndVerify(packed, tarball);
    console.log(
      JSON.stringify({ package: NAME, version: manifest.version, integrity, verified: true }),
    );
    if (process.env.GITHUB_OUTPUT)
      await fs.appendFile(process.env.GITHUB_OUTPUT, `version=${manifest.version}\n`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await release(process.argv[2]);
