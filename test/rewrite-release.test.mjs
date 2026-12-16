import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { distTag, publishAndVerify, validateRelease } from "../scripts/release-npm.mjs";

const manifest = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url)));
const lock = JSON.parse(await fs.readFile(new URL("../package-lock.json", import.meta.url)));
const required = [
  "package.json",
  "README.md",
  "LICENSE",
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
];
const packed = {
  name: manifest.name,
  version: manifest.version,
  filename: `${manifest.name}-${manifest.version}.tgz`,
  integrity: "sha512-inspected",
  files: required.map((path) => ({ path })),
};
const tag = `v${manifest.version}`;

test("replacement release validates the new public surface without retired example roles", () => {
  validateRelease(tag, manifest, lock, packed);
  for (const path of [
    "engine/index.ts",
    "engine/backends/supervision/PinataJobLauncher.cs",
    "examples/agents/delegator.md",
    "docs/reference/catalog.json",
  ])
    assert.throws(
      () =>
        validateRelease(tag, manifest, lock, {
          ...packed,
          files: packed.files.filter((file) => file.path !== path),
        }),
      new RegExp(`Missing ${path.replaceAll(".", "\\.")}`),
    );
});

test("replacement release preserves publication metadata, hidden-file and exact-version checks", () => {
  for (const invalid of ["master", "v99.99.99", `${tag}-preview`, "v1.0.0-beta.1"])
    assert.throws(() => validateRelease(invalid, manifest, lock, packed));
  for (const changed of [{ name: "another-package" }, { publishConfig: {} }, { private: true }])
    assert.throws(() => validateRelease(tag, { ...manifest, ...changed }, lock, packed));
  assert.throws(() => validateRelease(tag, manifest, { ...lock, version: "0.0.0" }, packed));
  for (const path of [
    ".npmrc",
    "test/leak.mjs",
    "media/demo.mp4",
    "engine/.env",
    "engine/node_modules/x",
  ])
    assert.throws(() =>
      validateRelease(tag, manifest, lock, { ...packed, files: [...packed.files, { path }] }),
    );
  assert.equal(distTag("1.0.0-next.12"), "next");
  assert.equal(distTag("1.0.0"), "latest");
});

const workflow = "funsaized/pinata/.github/workflows/release.yml";
const releaseJob = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "funsaized/pinata",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: `refs/tags/${tag}`,
  GITHUB_WORKFLOW_REF: `${workflow}@refs/tags/${tag}`,
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
};
const remote = {
  name: packed.name,
  version: packed.version,
  repository: manifest.repository,
  dist: { integrity: packed.integrity },
};

function registryError(code) {
  return Object.assign(new Error(code), { stdout: JSON.stringify({ error: { code } }) });
}

test("trusted publishing uploads once and checks visibility at the 20-minute deadline", async () => {
  let elapsed = 0;
  let uploads = 0;
  const deadline = 20 * 60_000;
  await publishAndVerify(packed, packed.filename, {
    env: releaseJob,
    now: () => elapsed,
    wait: async (ms) => {
      assert(ms > 0 && ms <= 5000);
      elapsed += ms;
    },
    runNpm(args) {
      if (args[0] === "publish") {
        uploads++;
        assert.deepEqual(args, [
          "publish",
          packed.filename,
          "--access",
          "public",
          "--provenance",
          "--ignore-scripts",
          "--tag",
          distTag(packed.version),
        ]);
        return;
      }
      assert.deepEqual(args, ["view", `pi-pinata@${packed.version}`, "--json", "--prefer-online"]);
      if (elapsed === deadline) return JSON.stringify(remote);
      assert(elapsed < deadline);
      if (uploads) elapsed += 37;
      throw registryError("E404");
    },
  });
  assert.equal(uploads, 1);
  assert.equal(elapsed, deadline);
});

test("a manual release stops after the final missing-version lookup without re-uploading", async () => {
  let elapsed = 0;
  let uploads = 0;
  let lastRead;
  await assert.rejects(
    publishAndVerify(packed, packed.filename, {
      env: {
        ...releaseJob,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/master",
        GITHUB_WORKFLOW_REF: `${workflow}@refs/heads/master`,
      },
      now: () => elapsed,
      wait: async (ms) => {
        elapsed += ms;
      },
      runNpm([command]) {
        if (command === "publish") return uploads++;
        assert.equal(command, "view");
        lastRead = elapsed;
        throw registryError("E404");
      },
    }),
    /20 minutes.*before retrying/,
  );
  assert.equal(uploads, 1);
  assert.equal(lastRead, 20 * 60_000);
  assert.equal(elapsed, lastRead);
});

test("new uploads require the release workflow and GitHub OIDC", async () => {
  for (const change of [
    { GITHUB_ACTIONS: undefined },
    { GITHUB_REPOSITORY: "someone/pinata" },
    { GITHUB_WORKFLOW_REF: "other.yml" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/tags/v1", GITHUB_WORKFLOW_REF: `${workflow}@refs/tags/v1` },
    { ACTIONS_ID_TOKEN_REQUEST_URL: undefined },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined },
  ]) {
    await assert.rejects(
      publishAndVerify(packed, packed.filename, {
        env: { ...releaseJob, ...change },
        runNpm([command]) {
          assert.equal(command, "view");
          throw registryError("E404");
        },
      }),
      /release workflow|id-token: write/,
    );
  }
});

test("retries verify the exact existing artifact without publishing credentials", async () => {
  const verify = (metadata) =>
    publishAndVerify(packed, packed.filename, {
      env: {},
      runNpm([command]) {
        assert.equal(command, "view");
        return JSON.stringify(metadata);
      },
    });
  await verify(remote);
  for (const change of [{ name: "other" }, { version: "0.0.0" }, { repository: {} }, { dist: {} }])
    await assert.rejects(verify({ ...remote, ...change }), assert.AssertionError);
});

test("registry and authorization errors never trigger a retry or another upload", async () => {
  for (const [failure, code] of [
    [0, "E401"],
    [1, "E403"],
    [2, "E401"],
    [2, "EAI_AGAIN"],
  ]) {
    const calls = [];
    await assert.rejects(
      publishAndVerify(packed, packed.filename, {
        env: releaseJob,
        wait: () => assert.fail("unexpected retry"),
        runNpm([command]) {
          calls.push(command);
          if (calls.length === failure + 1) throw registryError(code);
          if (command === "view") throw registryError("E404");
        },
      }),
      new RegExp(code),
    );
    assert.deepEqual(calls, ["view", "publish", "view"].slice(0, failure + 1));
  }
});
