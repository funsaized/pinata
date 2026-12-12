// Exercise the Pi completion provider and a real durable send. A scripted
// resolver admits queued workers without starting a backend or model.
import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { digestValue, type CallerAuthority } from "../engine/contracts/index.ts";
import { availableDefinitions } from "../engine/definitions/index.ts";
import { mentionAutocomplete } from "../engine/pi/mention-autocomplete.ts";
import { routeMention } from "../engine/pi/mentions.ts";
import { Runtime } from "../engine/runtime/index.ts";
import { bindRuntime } from "../engine/sources/runtime.ts";

const [root, size = "1024", mode = "quiet"] = process.argv.slice(2);
assert(root, "Pass a fresh directory and optionally a worker count");
assert(mode === "quiet" || mode === "updates");
const count = Number(size);
assert(Number.isSafeInteger(count) && count > 0);
await mkdir(resolve(root));
const workspace = await realpath(root);
const directory = join(workspace, "store");
const agents = resolve("agents");
const caller: CallerAuthority = {
  id: "coordinator",
  kind: "coordinator",
  run: "mentions",
  grants: {
    access: "read",
    tools: ["read"],
    workspaces: ["shared"],
    inheritContext: false,
    memory: { scope: "none", access: "read" },
    delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
  },
};
const names = Array.from({ length: count }, (_, i) => "worker-" + i);
const worker = names[count - 1];
const phases: Record<string, { ms: number; cpuMs: number }> = {};
async function measure<T>(phase: string, operation: () => Promise<T>): Promise<T> {
  const cpu = process.cpuUsage();
  const before = performance.now();
  const value = await operation();
  const elapsed = performance.now() - before;
  const used = process.cpuUsage(cpu);
  phases[phase] = { ms: elapsed, cpuMs: (used.user + used.system) / 1000 };
  return value;
}
let discoveries = 0;
const runtime = await measure("open", () =>
  Runtime.open({
    directory,
    manifest: {
      schemaVersion: 1,
      run: caller.run,
      workspace,
      store: directory,
      createdAt: "2026-12-01T00:00:00Z",
    },
    async resolveWorkers(requests, _caller, artifacts) {
      const definition = await artifacts.putArtifact(await readFile(join(agents, "scout.md")));
      return requests.map(({ id, agent }) => ({
        id,
        agent,
        definition,
        tools: caller.grants.tools,
        access: "read",
        grants: caller.grants,
        workspace: "shared",
        backend: "in-process",
        lifetime: "attached",
        depth: 0,
        fallbacks: [],
      }));
    },
    async discoverDefinitions() {
      discoveries++;
      return (await availableDefinitions([agents])).map(({ definition, path, digest }) => ({
        definition,
        path,
        digest,
      }));
    },
  }),
);
const menus: string[] = [];
try {
  const receipt = await measure("create", () =>
    runtime.execute(
      {
        requestId: "create",
        command: {
          kind: "create",
          workers: names.map((id) => ({ id, agent: "scout", task: `Inspect ${id} 🍭` })),
        },
      },
      caller,
    ),
  );
  assert.equal(receipt.status, "accepted");
  const second = await measure("follow", () =>
    runtime.execute(
      {
        requestId: "follow",
        command: {
          kind: "follow_up",
          worker,
          messageId: "follow",
          text: "Inspect the next change",
        },
      },
      caller,
    ),
  );
  assert.equal(second.status, "accepted");
  const source = bindRuntime(runtime, caller);
  const workers = new Map([[source, new Set(names)]]);
  const menu = mentionAutocomplete(new CombinedAutocompleteProvider([], workspace, null), () => ({
    current: source,
    workers,
  }));
  const signal = new AbortController().signal;
  for (const [phase, prefix] of [
    ["openMenu", "@"],
    ["narrow", "@w"],
    ["prefix", "@worker-"],
    ["exact", "@" + worker],
  ]) {
    if (mode === "updates" && menus.length) {
      const id = "update-" + menus.length;
      const receipt = await measure(id, () =>
        runtime.execute(
          {
            requestId: id,
            command: {
              kind: "send",
              worker: names[0],
              messageId: id,
              text: "Also inspect the changes",
            },
          },
          caller,
        ),
      );
      assert.equal(receipt.status, "accepted");
    }
    const suggestions = await measure(phase, () =>
      menu.getSuggestions([prefix], 0, prefix.length, { signal }),
    );
    assert(suggestions);
    const matching = suggestions.items.filter((item) => item.value.startsWith("@worker-"));
    assert.equal(matching.length, phase === "exact" ? 1 : count);
    const item = matching.find((entry) => entry.value === "@" + worker);
    assert(item && item.description);
    assert(item.description.includes("Worker #1"));
    assert(item.description.includes("Inspect " + worker));
    if (phase === "openMenu") assert(suggestions.items.some((entry) => entry.value === "@scout"));
    menus.push(digestValue(suggestions));
    const completion = menu.applyCompletion([prefix], 0, prefix.length, item, suggestions.prefix);
    assert.deepEqual(completion.lines, ["@" + worker + " "]);
    assert.equal(completion.cursorCol, worker.length + 2);
  }
  assert.equal(discoveries, 1);
  const send = () =>
    routeMention("@" + worker + " Check the parser", [source], source, { requestId: "mention" });
  const result = await measure("send", send);
  assert(result.kind === "receipt" && result.receipt.status === "accepted");
  assert.equal(result.receipt.messageAction, "steer");
  assert.deepEqual(result.receipt.assignments, [{ run: caller.run, worker, assignment: 1 }]);
  const repeated = await measure("retry", send);
  assert(repeated.kind === "receipt");
  assert.deepEqual(repeated.receipt, result.receipt);
} finally {
  assert.equal((await measure("close", () => runtime.close())).status, "closed");
}
console.log(
  JSON.stringify({
    count,
    mode,
    phases,
    menus,
    discoveries,
    peakRssKiB: process.resourceUsage().maxRSS,
  }),
);
