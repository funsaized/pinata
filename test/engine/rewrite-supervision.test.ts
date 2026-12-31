import assert from "node:assert/strict";
import { ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { supervisedSessionProcesses } from "../../engine/agent/processes.ts";
import { digestBytes } from "../../engine/storage/io.ts";
import { cleanupReceiptSchema } from "../../engine/contracts/backend.ts";
import {
  attachSupervisor,
  launchSupervised,
  observeProcess,
  publicSupervisorId,
  reconcileSupervisor,
  stopSupervisor,
  SupervisorLaunchError,
  type LaunchOptions,
  type SupervisedProcess,
  type SupervisorEvent,
  type SupervisorIdentity,
} from "../../engine/backends/supervision/index.ts";
import { supervisorIdentitySchema } from "../../engine/backends/supervision/contracts.ts";
import { writeEnrollment } from "../../engine/backends/supervision/evidence.ts";
import {
  observeProcesses,
  observeScope,
  remainingActivity,
  StopObservations,
} from "../../engine/backends/supervision/processes.ts";
import { ControlClient } from "../../engine/backends/supervision/client.ts";
import { ProcessSignals } from "../../engine/backends/process-signals.ts";
import {
  ControlReader,
  processCommandSchema,
  writeRecord,
} from "../../engine/backends/process-transport.ts";

const fixtureFile = fileURLToPath(
  new URL("./fixtures/rewrite-supervision-child.ts", import.meta.url),
);
const posix = process.platform === "linux" || process.platform === "darwin";
const supported = posix || process.platform === "win32";
const executeFile = promisify(execFile);

async function temporaryDirectory(
  t: TestContext,
  beforeRemove?: () => Promise<void>,
): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-rewrite-supervision-")));
  t.after(async () => {
    await beforeRemove?.();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return directory;
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await predicate())) {
    if (performance.now() >= deadline) throw new Error(`Timed out: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function stopped(pid: number): Promise<boolean> {
  const observed = await observeProcess(pid);
  return !observed || observed.state.startsWith("Z");
}

async function retainFixtureCleanup(t: TestContext, pid: number): Promise<void> {
  const original = await observeProcess(pid);
  if (!original) return;
  t.after(async () => {
    const current = await observeProcess(pid);
    if (
      !current ||
      current.startIdentity !== original.startIdentity ||
      current.state.startsWith("Z")
    )
      return;
    // This is explicit cleanup of the test's deliberately escaped fixture, never
    // the production supervisor's recovery algorithm or a historical group kill.
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  });
}

async function launch(t: TestContext, mode: string, options: Partial<LaunchOptions> = {}) {
  let handle: SupervisedProcess | undefined;
  // Windows keeps the worker's current directory locked until the worker exits.
  const directory = await temporaryDirectory(t, async () => {
    await handle?.stop({ reason: "Fixture cleanup", graceMs: 10, confirmationMs: 1000 });
  });
  const events: SupervisorEvent[] = [];
  let enrolled = false;
  handle = await launchSupervised({
    directory,
    command: process.execPath,
    args: [fixtureFile, mode],
    cwd: directory,
    ownerEpoch: "test-owner",
    lifetime: "attached",
    async onEnrolled() {
      enrolled = true;
    },
    onEvent(event) {
      assert(enrolled, "payload output preceded durable host enrollment");
      events.push(event);
    },
    ...options,
  });
  return { directory, handle, events };
}

function output(events: SupervisorEvent[], stream: "stdout" | "stderr" = "stdout"): string {
  return events
    .flatMap((event) =>
      event.kind === "output" && event.stream === stream
        ? [Buffer.from(event.data, "base64").toString("utf8")]
        : [],
    )
    .join("");
}

test(
  "inspections recheck bytes and repair replaced enrollment files",
  { skip: process.platform !== "linux" },
  async (t) => {
    const directory = await temporaryDirectory(t);
    const path = join(directory, "enrollment.json");
    const other = join(directory, "other");
    const value = { supervisor: randomUUID(), enrolled: [] };
    const expected = JSON.stringify(value);
    const inspect = () => writeEnrollment(directory, value, true);
    const metadata = () => fs.promises.lstat(path, { bigint: true });
    await writeEnrollment(directory, value, false);
    const original = await metadata();
    await inspect();
    assert.equal((await metadata()).ino, original.ino);
    await writeFile(path, expected.replace("enrolled", "overrode"));
    await inspect();
    assert.equal(await readFile(path, "utf8"), expected);
    assert.notEqual((await metadata()).ino, original.ino);
    await fs.promises.link(path, other);
    await inspect();
    assert.equal((await metadata()).nlink, 1n);
    await fs.promises.unlink(path);
    await fs.promises.symlink(other, path);
    await inspect();
    assert((await metadata()).isFile());
    await fs.promises.chmod(path, 0o644);
    await inspect();
    assert.equal((await metadata()).mode & 0o777n, 0o600n);
    await fs.promises.unlink(path);
    await inspect();
    assert.equal(await readFile(path, "utf8"), expected);
    assert.equal(await readFile(other, "utf8"), expected);
  },
);

test(
  "an unchanged enrollment still needs both successful syncs",
  { skip: process.platform !== "linux" },
  async (t) => {
    const directory = await temporaryDirectory(t);
    const path = join(directory, "enrollment.json");
    const value = { supervisor: randomUUID(), enrolled: [] };
    await writeEnrollment(directory, value, false);
    const open = fs.promises.open;
    for (const failed of [path, directory]) {
      const failure = new Error("Lost enrollment sync");
      const mock = t.mock.method(
        fs.promises,
        "open",
        async (target: string, flags: string | number) => {
          const file = await open(target, flags);
          if (target === failed)
            t.mock.method(file, "sync", async () => {
              throw failure;
            });
          return file;
        },
      );
      try {
        syncBuiltinESMExports();
        await assert.rejects(writeEnrollment(directory, value, true), (error) => error === failure);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      await writeEnrollment(directory, value, true);
    }
  },
);

test(
  "a replacement during enrollment sync cannot satisfy the inspection",
  { skip: process.platform !== "linux" },
  async (t) => {
    const directory = await temporaryDirectory(t);
    const path = join(directory, "enrollment.json");
    const value = { supervisor: randomUUID(), enrolled: [] };
    await writeEnrollment(directory, value, false);
    const original = await readFile(path, "utf8");
    const replacement = join(directory, "replacement");
    await writeFile(replacement, original.replace("enrolled", "overrode"), { mode: 0o600 });
    const open = fs.promises.open;
    const mock = t.mock.method(
      fs.promises,
      "open",
      async (target: string, flags: string | number, mode?: number) => {
        const file = await open(target, flags, mode);
        if (target === path) {
          const sync = file.sync.bind(file);
          t.mock.method(file, "sync", async () => {
            await sync();
            await fs.promises.rename(replacement, path);
          });
        }
        return file;
      },
    );
    try {
      syncBuiltinESMExports();
      await writeEnrollment(directory, value, true);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    await assert.rejects(fs.promises.stat(replacement), { code: "ENOENT" });
    assert.equal(await readFile(path, "utf8"), original);
  },
);

test(
  "a guardian serializes inspect and fresh enrollment, including after an unsuccessful write",
  { skip: !posix, timeout: 20_000 },
  async (t) => {
    const { handle, events } = await launch(t, "hold");
    await until(() => output(events).endsWith("\n"), "payload ready");
    const path = join(handle.identity.directory, "enrollment.json");
    await fs.promises.unlink(path);
    await fs.promises.mkdir(path);
    await assert.rejects(handle.inspect());
    await fs.promises.rmdir(path);
    const pid = JSON.parse(output(events)).payload;
    await Promise.all([handle.inspect(), handle.enroll(pid), handle.inspect()]);
    const record = JSON.parse(await readFile(path, "utf8"));
    assert.equal(record.supervisor, handle.identity.id);
    assert(record.enrolled.some((entry: { pid: number }) => entry.pid === pid));
    const receipt = await handle.stop({
      reason: "Checked enrollment",
      graceMs: 10,
      confirmationMs: 2000,
    });
    assert.equal(receipt.status, "stopped");
  },
);

test(
  "a supervised process with ignored stdin gets EOF without a writer",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "stdin-eof", { stdin: "ignore" });
    assert.deepEqual(await handle.exit, { code: 0, signal: null });
    await handle.outputDrained;
    assert.equal(output(events), "");
    assert.equal((await handle.stop({ graceMs: 10 })).status, "stopped");
  },
);

test(
  "worker shells use null stdin and keep explicit pipelines working",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const storeDirectory = await temporaryDirectory(t);
    const cwd = await temporaryDirectory(t);
    const scope = supervisedSessionProcesses({
      attemptId: "shell-input",
      ownerEpoch: randomUUID(),
      storeDirectory,
      artifacts: {
        async put(bytes) {
          return { digest: digestBytes(bytes), size: bytes.length };
        },
        async read() {
          throw new Error("Unexpected artifact read");
        },
      },
    });
    try {
      const run = async (command: string) => {
        let output = "";
        const result = await scope.bash.exec(command, cwd, {
          signal: t.signal,
          timeout: 10,
          onData(data) {
            output += data.toString();
          },
        });
        assert.equal(result.exitCode, 0, output);
        return output.trim();
      };
      assert.equal(
        await run("cat && printf piped | cat && cat <<'EOF'\n-input\nEOF"),
        "piped-input",
      );
      if (!spawnSync("rg", ["--version"]).error) {
        await writeFile(join(cwd, "sample.ts"), "preparePick");
        assert.match(await run("rg 'preparePick' -g'*.{ts,mjs,cjs}'"), /sample.ts:preparePick/);
      }
    } finally {
      assert.equal((await scope.stop()).status, "stopped");
    }
  },
);

test(
  "a session stops independent shell guardians together and drains failed evidence imports",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const storeDirectory = await temporaryDirectory(t);
    const owners: SupervisorIdentity[] = [];
    const imports = new Set<string>();
    let resume = () => {};
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let missing: string | undefined;
    let waiting = 0;
    const scope = supervisedSessionProcesses({
      attemptId: "session",
      ownerEpoch: randomUUID(),
      storeDirectory,
      artifacts: {
        async put(bytes) {
          const digest = digestBytes(bytes);
          const record = JSON.parse(Buffer.from(bytes).toString("utf8"));
          if (record.identity) owners.push(supervisorIdentitySchema.parse(record.identity));
          else {
            imports.add(record.supervisor);
            if (!missing && record.supervisor === owners.at(-1)?.id) {
              missing = digest;
              throw new Error("Failed to save one shell observation");
            }
            waiting++;
            await held;
            waiting--;
          }
          return { digest, size: bytes.length };
        },
        async read() {
          throw new Error("Unexpected artifact read");
        },
      },
    });
    try {
      for (let i = 0; i < 2; i++) {
        const outcome = await scope.bash.exec("true", storeDirectory, { onData() {} });
        assert.equal(outcome.exitCode, 0);
      }
      const stopping = scope.stop();
      assert.equal(scope.stop(), stopping);
      await until(() => imports.size === 2 && waiting === 5, "both sets of shell evidence");
      assert.equal(await Promise.race([stopping, setImmediate("waiting")]), "waiting");
      resume();
      const receipt = cleanupReceiptSchema.parse(await stopping);
      assert.equal(waiting, 0);
      assert.equal(receipt.status, "unconfirmed");
      assert.deepEqual(receipt.reasons, ["Failed to save one shell observation"]);
      assert.deepEqual(receipt.identities, owners.map(publicSupervisorId));
      const saved = await Promise.all(
        owners.map(async ({ directory }) => {
          const file = await readFile(join(directory, "cleanup.json"), "utf8");
          return cleanupReceiptSchema.parse(JSON.parse(file).receipt);
        }),
      );
      assert.deepEqual(
        receipt.evidence,
        saved.flatMap((record) => record.evidence).filter((ref) => ref.digest !== missing),
      );
      await assert.rejects(scope.bash.exec("true", storeDirectory, { onData() {} }), /stopping/);
    } finally {
      resume();
      await scope.stop();
    }
  },
);

test(
  "failure to import a partial shell launch cannot confirm cleanup",
  { skip: !posix, timeout: 30_000 },
  async (t) => {
    const storeDirectory = await temporaryDirectory(t);
    const scope = supervisedSessionProcesses({
      attemptId: "partial",
      ownerEpoch: randomUUID(),
      storeDirectory,
      artifacts: {
        async put() {
          throw new Error("Artifact store unavailable");
        },
        async read() {
          throw new Error("Unexpected artifact read");
        },
      },
    });
    try {
      await assert.rejects(
        scope.bash.exec("true", storeDirectory, { onData() {} }),
        /Artifact store unavailable/,
      );
    } finally {
      const receipt = cleanupReceiptSchema.parse(await scope.stop());
      assert.equal(receipt.status, "unconfirmed");
      assert.equal(receipt.identities.length, 1);
      assert.match(receipt.identities[0], /^guardian:/);
      assert(receipt.reasons.includes("Artifact store unavailable"));
    }
  },
);

test(
  "control file changes wake a reader without relay traffic and missing directories still allow relay",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle } = await launch(t, "hold");
    const incoming = await temporaryDirectory(t);
    const reader = new ProcessSignals(handle.identity, "worker", incoming);
    const publisher = new ProcessSignals(handle.identity, "coordinator", join(incoming, "missing"));
    try {
      assert(publisher.diagnostic);
      // A new watcher can miss the first write on macOS. Probe before connecting
      // the relay and let duplicate events drain before measuring the real write.
      const probe = join(incoming, "ready.json");
      await until(async () => {
        assert.equal(reader.diagnostic, undefined);
        if (reader.version === 0) await writeFile(probe, "{}");
        const observed = reader.version;
        await delay(100);
        return observed > 0 && reader.version === observed;
      }, "control file watcher readiness");

      const file = join(incoming, "0000000000000001.json");
      const before = reader.version;
      await writeFile(file, "{}");
      await until(() => reader.version !== before, "incoming file");
      await assert.rejects(new ControlReader().read(file, processCommandSchema));
      await Promise.all([reader.connect(), publisher.connect()]);
      const connected = publisher.version;
      reader.notify();
      await reader.flush();
      await until(() => publisher.version !== connected, "relay without a directory");
      const waiting = reader.wait(reader.version);
      reader.close();
      await waiting;
      const closed = reader.version;
      reader.close();
      await writeFile(file, "{}");
      await setImmediate();
      assert.equal(reader.version, closed);
    } finally {
      publisher.close();
      reader.close();
    }
    assert.equal((await handle.stop({ graceMs: 10 })).status, "stopped");
  },
);

test(
  "a visible control record must survive the reader's directory barrier",
  { skip: !posix },
  async (t) => {
    const dir = await temporaryDirectory(t);
    const path = join(dir, "0000000000000001.json");
    const command = {
      schemaVersion: 1,
      id: "stop",
      runtimeOwnerEpoch: "owner",
      ordinal: 1,
      command: { action: "stop", reason: "Cancel fixture" },
    };
    const reader = new ControlReader();
    assert.equal(await reader.read(path, processCommandSchema), undefined);
    await writeRecord(path, command);
    const failure = new Error("Injected sync failure");
    let closed = false;
    const mock = t.mock.method(fs.promises, "open", async (target: string) => {
      assert.equal(target, dir);
      return {
        async sync() {
          throw failure;
        },
        async close() {
          closed = true;
        },
      };
    });
    try {
      syncBuiltinESMExports();
      await assert.rejects(reader.read(path, processCommandSchema), (error) => error === failure);
      assert(closed);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await reader.read(path, processCommandSchema), command);
  },
);

test(
  "only an exact control retry can reuse a completed directory sync",
  { skip: !posix },
  async (t) => {
    const directory = await temporaryDirectory(t);
    const path = join(directory, "0000000000000001.json");
    const other = join(directory, "other.json");
    const command = {
      schemaVersion: 1,
      id: "inspect",
      runtimeOwnerEpoch: "owner",
      ordinal: 1,
      command: { action: "checkpoint" },
    };
    await writeRecord(path, command);
    await writeRecord(other, command);
    const replacement = { ...command, id: "changed" };
    const changed = join(directory, "changed.json");
    await writeRecord(changed, replacement);
    const original = await readFile(path, "utf8");
    const reader = new ControlReader();
    const read = () => reader.read(path, processCommandSchema);
    let barriers = 0;
    const open = fs.promises.open;
    const mock = t.mock.method(fs.promises, "open", async (target: string, flags: string) => {
      if (target === directory) barriers++;
      return open(target, flags);
    });
    try {
      syncBuiltinESMExports();
      assert.deepEqual(await read(), command);
      assert.deepEqual(await read(), command);
      assert.equal(barriers, 1);
      await reader.read(other, processCommandSchema);
      await read();
      assert.equal(barriers, 3);
      await writeFile(path, original.replace("inspect", "changed"));
      await assert.rejects(read(), /digest/);
      await writeFile(path, original);
      await read();
      assert.equal(barriers, 4);
      await rm(path);
      assert.equal(await read(), undefined);
      await writeFile(path, original);
      await read();
      assert.equal(barriers, 5);
      await writeFile(path, await readFile(changed));
      assert.deepEqual(await read(), replacement);
      assert.equal(barriers, 6);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  "a durable wake bypasses the display timer and a final flush drains in-flight work",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle } = await launch(t, "hold");
    const publisher = new ProcessSignals(handle.identity, "worker");
    const observer = new ProcessSignals(handle.identity, "coordinator");
    await Promise.all([publisher.connect(), observer.connect()]);
    const relayed: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = ControlClient.prototype.request;
    const mocked = t.mock.method(
      ControlClient.prototype,
      "request",
      async function (this: ControlClient, command: Parameters<ControlClient["request"]>[0]) {
        if (command.action === "relay") {
          relayed.push(command.topic);
          if (relayed.length === 1) await held;
        }
        return request.call(this, command);
      },
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      publisher.publishActivity({ kind: "activity", source: "test", ordinal: 1, text: "one" });
      publisher.notify();
      publisher.notify();
      await setImmediate();
      assert.deepEqual(relayed, ["worker"]);
      t.mock.timers.tick(15);
      publisher.publishActivity({ kind: "activity", source: "test", ordinal: 2, text: " two" });
      publisher.notify();
      const flushed = publisher.flush();
      await setImmediate();
      assert.deepEqual(relayed, ["worker"]);
      release();
      await flushed;
      assert.deepEqual(relayed, ["worker", "activity", "worker"]);
      t.mock.timers.reset();
      await until(() => observer.activity?.ordinal === 2, "final snapshot");
      assert.equal(observer.activity?.text, "one two");
    } finally {
      release();
      t.mock.timers.reset();
      mocked.mock.restore();
      publisher.close();
      observer.close();
    }
    assert.equal((await handle.stop({ graceMs: 10 })).status, "stopped");
  },
);

test(
  "supervisor relay coalesces activity and supplies a bounded snapshot after reconnect",
  {
    skip: !supported,
    timeout: 15_000,
  },
  async (t) => {
    const { handle, directory } = await launch(t, "hold");
    const publisher = new ProcessSignals(handle.identity, "worker");
    t.after(() => publisher.close());
    await publisher.connect();
    for (let ordinal = 1; ordinal <= 1000; ordinal++)
      publisher.publishActivity({ kind: "activity", source: "fixture", ordinal, text: "token" });
    const progress = {
      kind: "progress",
      ordinal: 7,
      current: { action: { kind: "tool", name: "read" }, startedAt: 123, count: 2 },
    } as const;
    publisher.publishProgress(progress);
    await publisher.flush();
    for (let connection = 0; connection < 2; connection++) {
      const observer = new ProcessSignals(handle.identity, "coordinator");
      try {
        await observer.connect();
        assert.deepEqual(observer.progress, progress);
        assert.deepEqual(observer.activity, {
          source: "fixture",
          ordinal: 1000,
          offset: 5000,
          text: "token".repeat(1000).slice(-4096),
        });
        const version = observer.version;
        const controller = new AbortController();
        const waiting = observer.wait(version, controller.signal);
        controller.abort(new Error("Cancelled relay wait"));
        await assert.rejects(waiting, /Cancelled relay wait/);
      } finally {
        observer.close();
      }
    }
    const large = "x".repeat(128 * 1024) + "🍬" + "z".repeat(4095);
    publisher.publishActivity({ kind: "activity", source: "fixture", ordinal: 1001, text: large });
    await publisher.flush();
    const reconnected = new ProcessSignals(handle.identity, "coordinator");
    try {
      await reconnected.connect();
      assert.deepEqual(reconnected.activity, {
        source: "fixture",
        ordinal: 1001,
        offset: 5000 + large.length,
        text: large.slice(-4096),
      });
    } finally {
      reconnected.close();
    }
    assert.doesNotMatch(await readFile(join(directory, "events.jsonl"), "utf8"), /token/);
    const client = await ControlClient.open(handle.identity, () => {});
    try {
      await assert.rejects(
        client.request({ action: "relay", topic: "large", value: "x".repeat(33 * 1024) }),
        /exceeded/,
      );
      assert.deepEqual(await client.request({ action: "relay", topic: "hint", value: null }), {
        relayed: true,
      });
    } finally {
      client.close();
    }
    const receipt = await handle.stop({ reason: "Relay complete", graceMs: 10 });
    assert.equal(receipt.status, "stopped", JSON.stringify(receipt));
  },
);

for (const disconnectedStops of [1, 2])
  test(
    `supervisor cleanup retries once after ${disconnectedStops} dropped control connections`,
    {
      skip: !supported,
      timeout: 15_000,
    },
    async (t) => {
      const { handle } = await launch(t, "hold");
      const request = ControlClient.prototype.request;
      let stops = 0;
      let pings = 0;
      const mocked = t.mock.method(
        ControlClient.prototype,
        "request",
        function (this: ControlClient, command: Parameters<ControlClient["request"]>[0]) {
          if (command.action === "ping") pings++;
          if (command.action === "stop" && ++stops <= disconnectedStops) this.close();
          return request.call(this, command);
        },
      );
      try {
        const receipt = await handle.stop({ reason: "Dropped connection regression", graceMs: 10 });
        assert.equal(
          receipt.status,
          disconnectedStops === 1 ? "stopped" : "unconfirmed",
          JSON.stringify(receipt),
        );
        assert.equal(stops, 2);
        assert.equal(pings, 1, "the replacement connection must authenticate the guardian");
        assert.equal(await stopped(handle.identity.process.pid), disconnectedStops === 1);
      } finally {
        mocked.mock.restore();
        await stopSupervisor(handle.identity, { reason: "Regression cleanup", graceMs: 10 });
      }
    },
  );

test(
  "stop checks share only a pending enumeration and recover from an earlier scan failure",
  { skip: process.platform !== "linux", timeout: 15_000 },
  async (t) => {
    const observations = new StopObservations();
    let started = () => {};
    let release = () => {};
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let scans = 0;
    const mock = t.mock.method(fs.promises, "readdir", async (path: string) => {
      assert.equal(path, "/proc");
      if (++scans === 1) {
        started();
        await held;
        throw new Error("process table unavailable");
      }
      return fs.readdirSync(path);
    });
    syncBuiltinESMExports();
    try {
      const early = Promise.allSettled([observations.scan(), observations.scan()]);
      await reading;
      const late = Promise.all([observations.scan(), observations.scan()]);
      await setImmediate();
      await setImmediate();
      assert.equal(scans, 1);
      release();
      for (const result of await early) {
        assert(result.status === "rejected");
        assert.match(result.reason.message, /process table unavailable/);
      }
      const [first, second] = await late;
      assert.equal(scans, 2);
      assert.equal(first, second);
      assert(first.some((row) => row.pid === process.pid));
      assert.notEqual(await observations.scan(), first);
      assert.equal(scans, 3);
    } finally {
      release();
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  "an acknowledged stop and closed guardian still require independent process evidence",
  { skip: process.platform !== "linux", timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "hold");
    await until(() => output(events).includes("payload"), "payload readiness");
    const mock = t.mock.method(fs.promises, "readdir", async (path: string) => {
      if (path === "/proc") throw new Error("blocked final scan");
      return fs.readdirSync(path);
    });
    syncBuiltinESMExports();
    try {
      const receipt = await handle.stop({ graceMs: 10 });
      await handle.closed;
      assert(receipt.status === "unconfirmed");
      assert.match(receipt.reasons.join(" "), /blocked final scan/);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    await until(() => stopped(handle.identity.process.pid), "guardian shutdown");
    const recovered = await reconcileSupervisor(handle.identity, { reason: "Repeat final scan" });
    assert.equal(recovered.status, "stopped", JSON.stringify(recovered));
  },
);

test(
  "Linux identifies one process without enumerating the host and keeps full scans for membership",
  { skip: process.platform !== "linux" },
  async (t) => {
    const children: ChildProcess[] = [];
    const collect = (event: unknown) => {
      if (
        event &&
        typeof event === "object" &&
        "process" in event &&
        event.process instanceof ChildProcess
      )
        children.push(event.process);
    };
    const launches = channel("child_process");
    launches.subscribe(collect);
    const scans = t.mock.method(fs.promises, "readdir");
    syncBuiltinESMExports();
    try {
      const current = await observeProcess(process.pid);
      assert(current);
      assert.match(current.startIdentity, /^linux:[^:]+:\d+$/);
      assert.equal(scans.mock.callCount(), 0);
      assert.equal(children.length, 0);
      const all = await observeProcesses();
      assert.equal(scans.mock.callCount(), 1);
      assert.equal(scans.mock.calls[0].arguments[0], "/proc");
      const self = all.find((identity) => identity.pid === process.pid);
      assert(self);
      assert.equal(current.parent, self.parent);
      assert.equal(current.group, self.group);
      if (children.length) assert.equal(children[0].spawnargs[1], "-axo");
      else assert.equal(current.startIdentity, self.startIdentity);
      const previous = { ...current, group: 42, startIdentity: "linux:historical start" };
      assert.deepEqual(remainingActivity([current], 42, [previous]), [current]);
      const prior = children.length;
      assert.equal(await observeProcess(2_147_483_647), undefined);
      assert.equal(scans.mock.callCount(), 1);
      assert.equal(children.length, prior);
    } finally {
      scans.mock.restore();
      syncBuiltinESMExports();
      launches.unsubscribe(collect);
    }
  },
);

test(
  "Linux membership reads every stat, tolerates exits and discards incomplete scans",
  { skip: process.platform !== "linux" },
  async (t) => {
    const leader = process.pid;
    const pids = Array.from({ length: 48 }, (_, index) => leader + index);
    const exited = leader + 40;
    const escaped = leader + 10;
    const zombie = leader + 12;
    let fault = "ESRCH";
    const names = t.mock.method(fs.promises, "readdir", async () => [
      ...pids
        .filter((pid) => fault !== "hidden" || pid !== leader)
        .map(String)
        .reverse(),
      "self",
      "cpuinfo",
    ]);
    const seen: number[] = [];
    const stats = t.mock.method(fs, "readFileSync", (path: string) => {
      const pid = Number(path.split("/")[2]);
      seen.push(pid);
      if (pid === exited && fault !== "hidden") {
        if (fault === "short") return pid + " (torn) R 39 1";
        throw Object.assign(new Error("Process disappeared or became inaccessible"), {
          code: fault,
        });
      }
      const state = pid === zombie ? "Z" : "S";
      const group = pid === escaped || pid === zombie ? pid : leader;
      const parent = pid === escaped + 1 ? escaped : Math.min(pid - 1, leader);
      return [
        pid,
        "(odd ) name\n) )",
        state,
        parent,
        group,
        ...Array(16).fill("0"),
        "99999999999999999",
        "0",
      ].join(" ");
    });
    syncBuiltinESMExports();
    try {
      const observed = await observeProcesses();
      assert.deepEqual(seen, pids);
      assert.equal(observed.length, 47);
      assert(!observed.some((row) => row.pid === exited));
      assert(observed.every((row) => row.startIdentity.endsWith(":99999999999999999")));
      const membership = observeScope(observed, leader, []);
      assert.deepEqual(
        membership.escaped.map((row) => row.pid),
        [escaped],
      );
      assert(membership.enrolled.some((row) => row.pid === escaped + 1 && row.parent === escaped));
      fault = "hidden";
      await assert.rejects(observeProcesses(), /omits its observer/);
      fault = "short";
      await assert.rejects(observeProcesses(), /incomplete/);
      fault = "EIO";
      await assert.rejects(observeProcesses(), { code: "EIO" });
      fault = "EACCES";
      const fresh = await observeProcesses();
      assert(fresh.some((row) => row.pid === process.pid));
      assert(!fresh.some((row) => row.startIdentity.endsWith(":99999999999999999")));
    } finally {
      names.mock.restore();
      stats.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  "Linux rechecks a missing process group before deciding membership or identity",
  { skip: process.platform !== "linux" },
  async (t) => {
    const leader = process.pid;
    const child = leader + 1;
    const row = (pid: number, group: number) =>
      [pid, "(exiting)", "R", leader, group, ...Array(16).fill("0"), "123"].join(" ");
    const exiting = [child, "(exiting)", "X", 0, -1, -1, ...Array(15).fill("0"), "123"].join(" ");
    let retry = "gone";
    let reads = 0;
    const read = (path: string) => {
      if (path === "/proc/sys/kernel/random/boot_id") return "boot";
      if (path === "/proc/" + leader + "/stat") return row(leader, leader);
      assert.equal(path, "/proc/" + child + "/stat");
      reads++;
      if (reads % 2 === 1 || retry === "missing") return exiting;
      if (retry === "member") return row(child, leader);
      if (retry === "escaped") return row(child, child);
      const code = retry === "gone" ? "ENOENT" : retry;
      throw Object.assign(new Error("Cannot read stat"), { code });
    };
    const names = t.mock.method(fs.promises, "readdir", async () => [
      String(leader),
      String(child),
    ]);
    const stats = t.mock.method(fs, "readFileSync", read);
    const single = t.mock.method(fs.promises, "readFile", async (path: string) => read(path));
    syncBuiltinESMExports();
    try {
      assert.deepEqual(
        (await observeProcesses()).map((row) => row.pid),
        [leader],
      );
      retry = "ESRCH";
      assert.equal(await observeProcess(child), undefined);
      retry = "member";
      assert.equal((await observeProcesses()).find((row) => row.pid === child)?.group, leader);
      assert.equal((await observeProcess(child))?.group, leader);
      retry = "escaped";
      const scope = observeScope(await observeProcesses(), leader, []);
      assert.deepEqual(
        scope.escaped.map((row) => row.pid),
        [child],
      );
      retry = "missing";
      await assert.rejects(observeProcesses(), /group/);
      await assert.rejects(observeProcess(child), /group/);
      retry = "EIO";
      await assert.rejects(observeProcesses(), { code: "EIO" });
      await assert.rejects(observeProcess(child), { code: "EIO" });
      assert.equal(reads, 18);
    } finally {
      single.mock.restore();
      stats.mock.restore();
      names.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  "rewrite supervisor: Linux PID stat disappearance is absent while other observation errors propagate",
  { skip: process.platform !== "linux", timeout: 15_000 },
  async () => {
    const module = new URL("../../engine/backends/supervision/processes.ts", import.meta.url);
    const script = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { observeProcess } from ${JSON.stringify(module.href)};
const original = fs.promises.readFile;
const cases = [
  { stat: "ENOENT" },
  { stat: "ESRCH" },
  { stat: "EACCES", fails: "stat" },
  { stat: "EIO", fails: "stat" },
  { boot: "ENOENT", fails: "boot" },
  { boot: "ESRCH", fails: "boot" },
  { boot: "EACCES", fails: "boot" },
  { boot: "EIO", fails: "boot" },
  { stat: "ENOENT", boot: "EIO", fails: "boot" },
  { stat: "ESRCH", boot: "ENOENT", fails: "boot" },
];
try {
  for (const scenario of cases) {
    const errors = Object.fromEntries(
      ["stat", "boot"].map((kind) => [kind, Object.assign(new Error(kind), { code: scenario[kind] })]),
    );
    const reads = { stat: 0, boot: 0 };
    fs.promises.readFile = async (...args) => {
      const kind = args[0] === "/proc/" + process.pid + "/stat" ? "stat"
        : args[0] === "/proc/sys/kernel/random/boot_id" ? "boot" : undefined;
      if (kind) {
        reads[kind]++;
        if (scenario[kind]) throw errors[kind];
      }
      return original(...args);
    };
    syncBuiltinESMExports();
    // A disappearing PID cannot mask a failed boot identity read.
    if (scenario.fails) {
      await assert.rejects(observeProcess(process.pid), (error) => error === errors[scenario.fails]);
    } else {
      assert.equal(await observeProcess(process.pid), undefined);
    }
    assert.deepEqual(reads, { stat: 1, boot: 1 });
  }
} finally {
  fs.promises.readFile = original;
  syncBuiltinESMExports();
}
`;
    await executeFile(process.execPath, ["--input-type=module", "--eval", script], {
      timeout: 10_000,
    });
  },
);

test(
  "rewrite supervisor: explicit input EOF completes a supervised command",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "stdin-eof");
    assert.equal((await handle.observedStatus()).phase, "running");
    await handle.writeInput("one\0two\n");
    await handle.closeInput();
    assert.deepEqual(await handle.exit, { code: 0, signal: null });
    assert.deepEqual((await handle.observedStatus()).exit, { code: 0, signal: null });
    await handle.outputDrained;
    assert.equal(output(events), "one\0two\n");
    assert.equal((await handle.stop({ graceMs: 10 })).status, "stopped");
  },
);

test(
  "rewrite supervisor: stopping interrupts a blocked payload input write",
  { skip: !supported, timeout: 30_000 },
  async (t) => {
    const { handle, events } = await launch(t, "hold");
    await until(() => output(events).includes("payload"), "payload is running");
    let settled = false;
    const write = handle.writeInput("x".repeat(1024 * 1024)).then(
      () => {
        settled = true;
        return "accepted";
      },
      () => {
        settled = true;
        return "interrupted";
      },
    );
    await delay(100);
    assert.equal(settled, false, "the unread pipe must fill before stopping");
    const cleanup = await handle.stop({ graceMs: 10 });
    assert.equal(cleanup.status, "stopped", JSON.stringify(cleanup));
    assert.equal(await write, "interrupted");
  },
);

test(
  "rewrite supervisor: enrollment precedes effects and byte-indexed output survives leader completion",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "stdio");
    await until(() => output(events, "stderr").includes("stderr-ready"), "stderr stream");
    await handle.writeInput("hello\n");
    await until(() => output(events).includes("hello"), "stdin reaches payload");
    await handle.writeInput("finish\n");
    assert.deepEqual(await handle.exit, { code: 0, signal: null });
    await handle.outputDrained;
    const bytes = await handle.readOutput({ stream: "stdout", offset: 0 });
    assert.equal(bytes.bytes.toString("utf8"), "hello\nfinish\n");
    const streams = new Map<string, number>();
    let ordinal = 0;
    for (const event of events) {
      assert(event.ordinal > ordinal);
      ordinal = event.ordinal;
      if (event.kind !== "output") continue;
      assert.equal(event.offset, streams.get(event.stream) ?? 0);
      assert.equal(Buffer.from(event.data, "base64").length, event.length);
      streams.set(event.stream, event.offset + event.length);
    }
    const receipt = await handle.stop({ graceMs: 20 });
    assert.equal(receipt.status, "stopped");
    cleanupReceiptSchema.parse(receipt);
    assert(receipt.evidence.length);
    for (const reference of receipt.evidence) assert((await handle.readEvidence(reference)).length);
    assert.deepEqual(await handle.stop(), receipt);
    assert.deepEqual(await stopSupervisor(handle.identity), receipt);
    assert(await stopped(handle.identity.process.pid));
  },
);

test(
  "rewrite supervisor: a supervisor stops resistant descendants after payload-first exit",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "payload-first");
    await until(() => output(events).includes("leaf"), "descendant readiness");
    const tree = JSON.parse(output(events)) as { payload: number; leaf: number };
    await retainFixtureCleanup(t, tree.leaf);
    assert.deepEqual(await handle.exit, { code: 0, signal: null });
    assert(await observeProcess(tree.leaf));
    const receipt = await handle.stop({ graceMs: 20 });
    assert.equal(receipt.status, "stopped", JSON.stringify(receipt));
    assert(await stopped(tree.leaf));
    assert(await stopped(handle.identity.process.pid));
  },
);

test(
  "rewrite supervisor: wrong nonce, host and process generation cannot signal a live scope",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "hold");
    await until(() => output(events).includes("payload"), "payload readiness");
    const { payload } = JSON.parse(output(events)) as { payload: number };
    for (const identity of [
      { ...handle.identity, nonce: "00000000-0000-4000-8000-000000000000" },
      { ...handle.identity, host: "different-host" },
      {
        ...handle.identity,
        process: { ...handle.identity.process, startIdentity: "another-generation" },
      },
    ]) {
      const receipt = await stopSupervisor(identity, { graceMs: 1 });
      assert.equal(receipt.status, "unconfirmed");
      assert(!(await stopped(payload)));
      assert(!(await stopped(handle.identity.process.pid)));
    }
    const wrongNonce = await ControlClient.open(
      { ...handle.identity, nonce: "00000000-0000-4000-8000-000000000000" },
      () => {},
    );
    await assert.rejects(
      wrongNonce.request({ action: "stop", reason: "unauthenticated test request", graceMs: 0 }),
      /nonce/,
    );
    wrongNonce.close();
    assert(!(await stopped(payload)));
    assert.equal((await handle.stop({ graceMs: 20 })).status, "stopped");
  },
);

test(
  "rewrite supervisor: guardian death yields unconfirmed cleanup and never signals its historical group",
  { skip: !posix, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "hold");
    await until(() => output(events).includes("payload"), "payload readiness");
    const { payload } = JSON.parse(output(events)) as { payload: number };
    await retainFixtureCleanup(t, payload);
    process.kill(handle.identity.process.pid, "SIGKILL");
    await until(() => stopped(handle.identity.process.pid), "guardian death");
    const receipt = await handle.stop({ graceMs: 20, confirmationMs: 200 });
    assert.equal(receipt.status, "unconfirmed");
    assert.equal(
      (await reconcileSupervisor(handle.identity, { reason: "Inspect unexpected guardian death" }))
        .status,
      "unconfirmed",
    );
    assert(
      !(await stopped(payload)),
      "production stop must not kill after the live guardian identity is lost",
    );
  },
);

test(
  "rewrite supervisor: escaped enrolled activity remains unconfirmed and unsignalled",
  { skip: !posix, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "escaped");
    await until(() => output(events).includes("leaf"), "escaped fixture readiness");
    const { leaf } = JSON.parse(output(events)) as { leaf: number };
    await retainFixtureCleanup(t, leaf);
    const status = await handle.enroll(leaf);
    assert(status.escaped.some((identity) => identity.pid === leaf));
    const receipt = await handle.stop({ graceMs: 20, confirmationMs: 150 });
    assert.equal(receipt.status, "unconfirmed");
    assert(!(await stopped(leaf)));
    assert(await stopped(handle.identity.process.pid));
  },
);

test(
  "rewrite supervisor: rejected enrollment, aborted authorization and failed spawn clean their owned setup",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    for (const failure of ["enrollment", "abort", "spawn"]) {
      const directory = await temporaryDirectory(t);
      const controller = new AbortController();
      let identity: SupervisorIdentity | undefined;
      let output = false;
      await assert.rejects(
        launchSupervised({
          directory,
          command: failure === "spawn" ? join(directory, "missing-program") : process.execPath,
          args: [fixtureFile, "hold"],
          cwd: directory,
          ownerEpoch: "setup-owner",
          lifetime: "attached",
          signal: controller.signal,
          async onEnrolled(value) {
            identity = value;
            if (failure === "enrollment") throw new Error("Host enrollment failed");
            if (failure === "abort") controller.abort();
          },
          onEvent(event) {
            if (event.kind === "output") output = true;
          },
        }),
        (error: unknown) => {
          assert(error instanceof SupervisorLaunchError);
          assert.equal(error.cleanup.status, "stopped", JSON.stringify(error.cleanup));
          return true;
        },
      );
      assert(identity);
      assert(!output);
      assert(await stopped(identity.process.pid));
    }
  },
);

test(
  "rewrite supervisor: pre-aborted launch starts no guardian or payload",
  { skip: !supported },
  async (t) => {
    const directory = await temporaryDirectory(t);
    const controller = new AbortController();
    controller.abort();
    let enrolled = false;
    await assert.rejects(
      launchSupervised({
        directory,
        command: process.execPath,
        args: [fixtureFile, "hold"],
        cwd: directory,
        ownerEpoch: "test",
        lifetime: "attached",
        signal: controller.signal,
        async onEnrolled() {
          enrolled = true;
        },
      }),
      (error: unknown) => {
        assert(error instanceof SupervisorLaunchError);
        assert.equal(error.cleanup.status, "stopped");
        assert.deepEqual(error.cleanup.identities, []);
        return true;
      },
    );
    assert(!enrolled);
  },
);

test(
  "rewrite supervisor: surviving lifetime reconnects to the same guardian and retained output",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "hold", { lifetime: "surviving" });
    await until(() => output(events).includes("payload"), "surviving readiness");
    const identity = handle.identity;
    handle.detach();
    const attached = await attachSupervisor(identity);
    assert.equal((await attached.inspect()).phase, "running");
    assert.match(
      (await attached.readOutput({ stream: "stdout", offset: 0 })).bytes.toString("utf8"),
      /payload/,
    );
    const receipt = await attached.stop({ graceMs: 20 });
    assert.equal(receipt.status, "stopped");
  },
);

test(
  "rewrite supervisor: attached host loss stops its scope while surviving host loss preserves reconnectable activity",
  { skip: !supported, timeout: 25_000 },
  async (t) => {
    for (const lifetime of ["attached", "surviving"] as const) {
      const directory = await temporaryDirectory(t);
      const host = spawn(process.execPath, [fixtureFile, "host", directory, lifetime], {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const messages: unknown[] = [];
      host.on("message", (message) => messages.push(message));
      let stderr = "";
      host.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exited = once(host, "exit");
      t.after(() => {
        if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
      });
      await until(
        () =>
          messages.some(
            (value) =>
              value && typeof value === "object" && "phase" in value && value.phase === "started",
          ),
        `host startup: ${stderr}`,
      );
      const persisted = supervisorIdentitySchema.parse(
        JSON.parse(await readFile(join(directory, "identity.json"), "utf8")),
      );
      t.after(async () => {
        await stopSupervisor(persisted, { graceMs: 10, confirmationMs: 1000 });
      });
      host.send("exit");
      await exited;
      if (lifetime === "attached") {
        await until(
          () => stopped(persisted.process.pid),
          "attached guardian stops after host loss",
        );
        const stop = JSON.parse(await readFile(join(directory, "stop.json"), "utf8"));
        for (const process of stop.record.enrolled as Array<{ pid: number }>)
          assert(await stopped(process.pid));
        assert.equal(
          (await stopSupervisor(persisted)).status,
          "unconfirmed",
          "a new host cannot invent the departed host's final cleanup receipt",
        );
        await writeFile(
          join(directory, "stop.json"),
          JSON.stringify({ ...stop, record: { ...stop.record, id: randomUUID() } }),
        );
        assert.equal(
          (await reconcileSupervisor(persisted, { reason: "Inspect interrupted host cleanup" }))
            .status,
          "unconfirmed",
        );
        await writeFile(join(directory, "stop.json"), JSON.stringify(stop));
        const reconciled = await reconcileSupervisor(persisted, {
          reason: "Confirm stopped activity after host loss",
        });
        assert.equal(reconciled.status, "stopped", JSON.stringify(reconciled));
        assert.deepEqual(
          await reconcileSupervisor(persisted, { reason: "Repeated explicit inspection" }),
          reconciled,
        );
      } else {
        assert(!(await stopped(persisted.process.pid)));
        const attached = await attachSupervisor(persisted);
        assert.equal((await attached.stop({ graceMs: 20 })).status, "stopped");
      }
    }
  },
);

test(
  "rewrite supervisor: large output remains bounded in events and complete in its durable file",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const { handle, events } = await launch(t, "flood");
    await handle.exit;
    assert.deepEqual(await handle.outputDrained, { stdout: 256 * 1024, stderr: 0 });
    const receipt = await handle.stop({ graceMs: 20 });
    assert.equal(receipt.status, "stopped");
    const read = await handle.readOutput({ stream: "stdout", offset: 0, maxBytes: 512 * 1024 });
    assert.equal(read.bytes.length, 256 * 1024);
    assert.equal(read.bytes.toString("utf8"), "x".repeat(256 * 1024));
    for (const event of events) if (event.kind === "output") assert(event.length <= 64 * 1024);
  },
);

test(
  "rewrite supervisor: payload exit does not claim drained output while descendants retain pipes",
  { skip: !posix, timeout: 15_000 },
  async (t) => {
    const { handle } = await launch(t, "inherited-pipes");
    await handle.exit;
    assert.equal((await handle.inspect()).outputDrained, false);
    const drained = handle.outputDrained.then(
      () => "drained",
      () => "unconfirmed",
    );
    assert.equal(
      await Promise.race([
        drained,
        new Promise((resolve) => setTimeout(() => resolve("pending"), 50)),
      ]),
      "pending",
    );
    assert.equal((await handle.stop({ graceMs: 20 })).status, "stopped");
    assert.equal(await drained, "unconfirmed");
  },
);

test(
  "rewrite supervisor: changing a saved cleanup status cannot fabricate stopped evidence",
  { skip: !posix, timeout: 15_000 },
  async (t) => {
    const { handle, events, directory } = await launch(t, "hold");
    await until(() => output(events).includes("payload"), "payload readiness");
    const { payload } = JSON.parse(output(events)) as { payload: number };
    await retainFixtureCleanup(t, payload);
    process.kill(handle.identity.process.pid, "SIGKILL");
    await until(() => stopped(handle.identity.process.pid), "guardian death");
    assert.equal((await handle.stop({ confirmationMs: 100 })).status, "unconfirmed");
    const path = join(directory, "cleanup.json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    saved.receipt.status = "stopped";
    delete saved.receipt.reasons;
    const corrupt = JSON.stringify(saved);
    await writeFile(path, corrupt);
    assert.equal((await stopSupervisor(handle.identity)).status, "unconfirmed");
    assert.equal(await readFile(path, "utf8"), corrupt);
    assert(!(await stopped(payload)));
  },
);

test(
  "rewrite supervisor: active cancellation is idempotent and prevents another payload start",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const controller = new AbortController();
    const { handle } = await launch(t, "hold", { signal: controller.signal });
    controller.abort();
    await assert.rejects(
      handle.start({
        command: process.execPath,
        args: [fixtureFile, "hold"],
        cwd: handle.identity.directory,
      }),
      /cancelled|stopping/,
    );
    const [first, second] = await Promise.all([handle.stop(), handle.stop()]);
    assert.equal(first.status, "stopped");
    assert.deepEqual(second, first);
    assert(await stopped(handle.identity.process.pid));
  },
);

test(
  "rewrite supervisor: a missing Node launcher confirms that no payload was authorized",
  { skip: !supported, timeout: 15_000 },
  async (t) => {
    const directory = await temporaryDirectory(t);
    let enrolled = false;
    await assert.rejects(
      launchSupervised({
        directory,
        command: process.execPath,
        args: [fixtureFile, "hold"],
        cwd: directory,
        nodeCommand: join(directory, "missing-node"),
        ownerEpoch: "test-owner",
        lifetime: "attached",
        async onEnrolled() {
          enrolled = true;
        },
      }),
      (error: unknown) => {
        assert(error instanceof SupervisorLaunchError);
        assert.equal(error.cleanup.status, "stopped");
        return true;
      },
    );
    assert(!enrolled);
  },
);

test(
  "rewrite supervisor: attached host loss before enrollment still cleans the bootstrap guardian",
  { skip: !posix, timeout: 15_000 },
  async (t) => {
    const directory = await temporaryDirectory(t);
    await writeFile(
      join(directory, "bootstrap.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: randomUUID(),
        nonce: randomUUID(),
        ownerEpoch: "early-host-loss",
        directory,
        lifetime: "attached",
      }),
      { mode: 0o600 },
    );
    const guardianFile = fileURLToPath(
      new URL("../../engine/backends/supervision/guardian.ts", import.meta.url),
    );
    const guardian = spawn(process.execPath, [guardianFile, directory], {
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let errors = "";
    guardian.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      errors += chunk;
    });
    const exit = once(guardian, "exit");
    t.after(() => {
      if (guardian.exitCode === null && guardian.signalCode === null) guardian.kill("SIGKILL");
    });
    guardian.disconnect();
    const [code, signal] = await exit;
    assert.equal(code, null, errors);
    assert.equal(signal, "SIGKILL", errors);
    const stop = JSON.parse(await readFile(join(directory, "stop.json"), "utf8"));
    assert.equal(stop.record.phase, "armed");
    assert.match(stop.record.reason, /Attached host/);
  },
);
