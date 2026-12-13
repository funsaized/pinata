import assert from "node:assert/strict";
import childProcess, { ChildProcess, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { getEventListeners, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { guarded, runSearch } from "../../engine/agent/ripgrep.ts";
import { SearchGroup } from "../../engine/agent/search-host.ts";

const root = await mkdtemp(join(tmpdir(), "pinata-search-group-"));
const agent = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
const { searchTool } = await import("../../engine/agent/search.ts");
test.after(async () => {
  if (agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = agent;
  await rm(root, { recursive: true, force: true });
});

const linux = process.platform === "linux";
const supported = linux && spawnSync("/usr/bin/setpriv", guarded("/usr/bin/true", [])).status === 0;

test("directory search keeps embedded CRs and looks past the last allowed match", async (t) => {
  if (spawnSync("rg", ["--version"]).error) return t.skip("ripgrep unavailable");
  const cwd = await mkdtemp(join(root, "search here "));
  const path = join(cwd, "target.txt");
  const args = ["--no-config", "--json", "--line-number", "--", "value", "."];
  const request = { args, cwd, limit: 1, legacy: false };
  for (const supervised of supported ? [true, false] : [false]) {
    await writeFile(path, "value\rmiddle\r\n");
    const exact = await runSearch(request, undefined, { supervised });
    assert.equal(exact?.count, 1);
    assert.equal(exact.lines.length, 1);
    assert.equal(exact.lines[0].text, "value\rmiddle");
    await writeFile(path, "value\rmiddle\r\nvalue again\n");
    const extra = await runSearch(request, undefined, { supervised });
    assert.deepEqual(extra, { count: 2, lines: exact.lines });
  }
});

test("a streaming search can abort while the reader yields", async (t) => {
  if (spawnSync("rg", ["--version"]).error) return t.skip("ripgrep unavailable");
  const cwd = await mkdtemp(join(root, "busy-"));
  await writeFile(join(cwd, "busy.txt"), "match\n".repeat(20_000));
  const args = ["--no-config", "--json", "--line-number", "--", "match", "."];
  const controller = new AbortController();
  const search = runSearch({ args, cwd, limit: 20_000, legacy: false }, controller.signal, {
    onMatch(match) {
      if (match.line === 512) queueMicrotask(() => controller.abort());
    },
  });
  await assert.rejects(search, /aborted/i);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});

test("a stopped search never delivers a second buffered match", async (t) => {
  if (spawnSync("rg", ["--version"]).error) return t.skip("ripgrep unavailable");
  const cwd = await mkdtemp(join(root, "buffered-"));
  await writeFile(join(cwd, "busy.txt"), "hit\n".repeat(2000));
  const args = ["--no-config", "--json", "--line-number", "--", "hit", "."];
  for (const abort of [true, false]) {
    const controller = new AbortController();
    let calls = 0;
    const search = runSearch({ args, cwd, limit: 2000, legacy: true }, controller.signal, {
      onMatch() {
        calls++;
        if (abort) controller.abort();
        else throw new Error("formatter stopped");
      },
    });
    await assert.rejects(search, abort ? /aborted/i : /formatter stopped/);
    assert.equal(calls, 1);
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  }
});

async function searches(t: TestContext) {
  const dir = await mkdtemp(join(root, "checkout-"));
  const original = { ...process.env };
  const group = new SearchGroup();
  const children: ChildProcess[] = [];
  const launches = channel("child_process");
  const ready = new Set<ChildProcess>();
  const collect = (event: unknown) => {
    if (
      event &&
      typeof event === "object" &&
      "process" in event &&
      event.process instanceof ChildProcess
    ) {
      const child = event.process;
      children.push(child);
      child.on("message", (message) => {
        if (message === "ready") ready.add(child);
      });
    }
  };
  launches.subscribe(collect);
  process.env.PATH = dir + delimiter + original.PATH;
  delete process.env.NODE_OPTIONS;
  delete process.env.PINATA_SEARCH_TEST;
  const scopes = Array.from({ length: 12 }, () => {
    const scope = group.join("owner", dir);
    assert(scope);
    return scope;
  });
  t.after(async () => {
    await Promise.all(scopes.map((s) => s.stop()));
    launches.unsubscribe(collect);
    for (const key of ["PATH", "NODE_OPTIONS", "PINATA_SEARCH_TEST"]) {
      const saved = original[key];
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  });
  const script = `#!/usr/bin/env node
const {writeFileSync,renameSync}=require("node:fs");
const pattern=process.argv.at(-2);
const path=process.argv.at(-1)+"/"+pattern;
writeFileSync(path+".tmp",JSON.stringify({pid:process.pid,ppid:process.ppid}));
renameSync(path+".tmp",path);
if(pattern.startsWith("hold"))setTimeout(()=>process.exit(1),15000)
else if(pattern==="fail"){console.error("expected test error");process.exitCode=2}
else console.log(JSON.stringify({type:"match",data:{path:{text:path},line_number:1,lines:{text:process.env.PINATA_SEARCH_TEST??pattern}}}))
`;
  await writeFile(join(dir, "package.json"), '{"type":"commonjs"}');
  await writeFile(join(dir, "rg"), script, { mode: 0o700 });
  const entered = async (pattern: string): Promise<{ pid: number; ppid: number }> => {
    for (let i = 0; i < 500; i++) {
      try {
        return JSON.parse(await readFile(join(dir, pattern), "utf8"));
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      await delay(10);
    }
    throw new Error("Search did not start: " + pattern);
  };
  const run = (index: number, pattern: string, signal?: AbortSignal, limit?: number) =>
    searchTool(dir, scopes[index]).execute("call-" + index, { pattern, limit }, signal, undefined, {
      cwd: dir,
    } as ExtensionToolContext);
  const hosts = () => children.filter((child) => child.spawnfile === "/usr/bin/setpriv");
  const start = async () => {
    await run(10, "cold");
    assert.equal(
      (await entered("cold")).ppid,
      process.pid,
      "the first overlap does not wait for startup",
    );
    const [host] = hosts();
    assert(host?.pid);
    if (!ready.has(host)) await once(host, "message", { signal: AbortSignal.timeout(5000) });
    return host;
  };
  return { run, entered, scopes, hosts, dir, group, start, children };
}

test("abort during spawn still stops and reaps the search", { skip: !linux }, async (t) => {
  const { run, children } = await searches(t);
  const launches = channel("child_process");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  launches.subscribe(cancel);
  try {
    await assert.rejects(run(0, "hold-at-spawn", controller.signal, 1001), /aborted/);
    assert.equal(children.length, 1);
    assert.equal(children[0].signalCode, "SIGKILL");
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  } finally {
    launches.unsubscribe(cancel);
  }
});

test("a team with no overlapping searches starts no helper", { skip: !linux }, async (t) => {
  const { run, hosts, dir, group, scopes } = await searches(t);
  assert.equal(group.join("other", dir), undefined);
  assert.equal(group.join("owner", tmpdir()), undefined);
  await run(0, "ordinary");
  await run(1, "other");
  assert.deepEqual(hosts(), []);
  await Promise.all(scopes.map((s) => s.stop()));
  await assert.rejects(run(1, "closed"), /aborted/);
  const next = group.join("other", tmpdir());
  assert(next);
  await next.stop();
});

test(
  "an unavailable launcher falls back before accepting searches",
  { skip: !linux },
  async (t) => {
    const { run, entered, scopes, dir } = await searches(t);
    const spawn = childProcess.spawn;
    let denied = true;
    const stub = t.mock.method(
      childProcess,
      "spawn",
      (file: string, args: string[], options: childProcess.SpawnOptions) => {
        if (file !== "/usr/bin/setpriv") return spawn(file, args, options);
        if (denied) throw new Error("synchronous spawn failure");
        return spawn(join(dir, "missing"), args, options);
      },
    );
    syncBuiltinESMExports();
    try {
      const direct = assert.rejects(run(0, "hold-first"), /aborted/);
      await entered("hold-first");
      assert.deepEqual((await run(1, "second")).content, [
        { type: "text", text: "second:1: second" },
      ]);
      assert.equal((await entered("second")).ppid, process.pid);
      denied = false;
      await run(2, "third");
      assert.equal((await entered("third")).ppid, process.pid);
      assert.equal(stub.mock.callCount(), 5);
      await scopes[0].stop();
      await direct;
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  "overlapping searches have independent output, errors, abort and confirmed stop",
  { skip: !supported, timeout: 20000 },
  async (t) => {
    const { run, entered, scopes, hosts, start } = await searches(t);
    const a = new AbortController();
    const b = new AbortController();
    const held = assert.rejects(run(0, "hold-first", a.signal), /aborted/);
    const first = await entered("hold-first");
    assert.equal(first.ppid, process.pid);
    const helper = await start();
    const next = assert.rejects(run(1, "hold-second", b.signal), /aborted/);
    const second = await entered("hold-second");

    assert.equal(second.ppid, helper.pid);
    await assert.rejects(run(2, "fail"), /expected test error/);
    assert.deepEqual((await run(3, "third")).content, [{ type: "text", text: "third:1: third" }]);
    assert.equal((await entered("third")).ppid, second.ppid);
    await run(4, "large", undefined, 1001);
    assert.equal((await entered("large")).ppid, process.pid);
    process.env.PINATA_SEARCH_TEST = "changed";
    assert.deepEqual((await run(4, "fourth")).content, [
      { type: "text", text: "fourth:1: changed" },
    ]);
    assert.equal((await entered("fourth")).ppid, process.pid);
    b.abort();
    await next;
    assert.throws(() => process.kill(second.pid, 0), { code: "ESRCH" });
    process.kill(first.pid, 0);
    assert.equal(await scopes[0].stop(), undefined);
    await held;
    assert.throws(() => process.kill(first.pid, 0), { code: "ESRCH" });
    for (const signal of [a.signal, b.signal])
      assert.deepEqual(getEventListeners(signal, "abort"), []);
    for (const scope of scopes) assert.equal(await scope.stop(), undefined);
    assert.equal(helper.exitCode, 0);
    assert.equal(hosts().length, 1);
  },
);

test(
  "launcher loss stops its searches without claiming their missing exit receipts",
  { skip: !supported, timeout: 20000 },
  async (t) => {
    const { run, entered, scopes, start } = await searches(t);
    const direct = assert.rejects(run(0, "hold-direct"), /aborted/);
    await entered("hold-direct");
    const helper = await start();
    const jobs = ["hold-one", "hold-two"];
    const stopped = jobs.map((pattern, i) =>
      assert.rejects(run(i + 1, pattern), /before confirming/),
    );
    const searchesInFlight = await Promise.all(jobs.map(entered));
    assert(helper?.pid && searchesInFlight.every((p) => p.ppid === helper.pid));
    assert(helper.kill("SIGKILL"));
    await Promise.all(stopped);
    await run(3, "after");
    assert.equal((await entered("after")).ppid, process.pid);
    for (const i of [1, 2]) assert.match((await scopes[i].stop()) ?? "", /before confirming/);
    for (const { pid } of searchesInFlight) {
      for (let i = 0; i < 300; i++) {
        const stat = await readFile("/proc/" + pid + "/stat", "utf8").catch((error) => {
          if (error.code === "ENOENT") return;
          throw error;
        });
        if (!stat || stat.includes(") Z ")) break;
        assert(i < 299, "live search after launcher exit");
        await delay(10);
      }
    }
    assert.equal(await scopes[0].stop(), undefined);
    await direct;
  },
);

test(
  "an idle launcher exits while its registered sessions stay open",
  { skip: !supported, timeout: 20000 },
  async (t) => {
    const { run, entered, hosts, start } = await searches(t);
    const first = new AbortController();
    const other = new AbortController();
    const direct = assert.rejects(run(0, "hold-first", first.signal), /aborted/);
    await entered("hold-first");
    const helper = await start();
    const child = assert.rejects(run(1, "hold-other", other.signal), /aborted/);
    await entered("hold-other");

    const stopped = once(helper, "exit", { signal: AbortSignal.timeout(5000) });
    first.abort();
    other.abort();
    await Promise.all([direct, child]);
    assert.deepEqual(await stopped, [0, null]);
    await run(2, "again");
    assert.equal((await entered("again")).ppid, process.pid);
    assert.equal(hosts().length, 1);
  },
);
