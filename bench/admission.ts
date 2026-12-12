// Isolate the real (nonempty) graph, acceptance and reducer paths. These
// timings overlap and are not components to add to a v1 wall time.
import assert from "node:assert/strict";
import {
  commandEnvelopeSchema,
  digestValue,
  frozenWorkerSchema,
  type CallerAuthority,
} from "../engine/contracts/index.ts";
import { prepareCommand } from "../engine/core/accept.ts";
import { validateAssignmentGraph } from "../engine/core/graph.ts";
import { indexSnapshot, readyAssignments } from "../engine/core/indexes.ts";
import { validateAcceptance } from "../engine/core/invariants.ts";
import { initialState, reduce } from "../engine/core/state.ts";

const caller: CallerAuthority = {
  id: "coordinator",
  kind: "coordinator",
  run: "admission",
  grants: {
    access: "write",
    tools: ["read", "write"],
    workspaces: ["shared"],
    inheritContext: false,
    memory: { scope: "none", access: "read" },
    delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
  },
};

function sample(count: number, shape: "diamond" | "independent") {
  const state = initialState(caller.run);
  const names = Array.from({ length: count }, (_, index) => "worker-" + index);
  const requests = names.map((id, index) => {
    const after: string[] = [];
    if (shape === "diamond" && index > 0) {
      if (index === count - 1) after.push(...names.slice(1, -1));
      else after.push(names[0]);
    }
    return { id, agent: "builder", task: "Check " + id, after };
  });
  const command = commandEnvelopeSchema.parse({
    requestId: "create",
    command: { kind: "create", workers: requests },
  });
  const definition = { digest: digestValue("definition"), size: 12 };
  const workers = names.toReversed().map((id) =>
    frozenWorkerSchema.parse({
      id,
      agent: "builder",
      definition,
      tools: caller.grants.tools,
      fallbacks: [],
      access: "write",
      workspace: "shared",
      backend: "in-process",
      lifetime: "attached",
      grants: caller.grants,
    }),
  );
  const start = performance.now();
  const accepted = prepareCommand(state, command, caller, { workers });
  const prepared = performance.now();
  const committed = reduce(state, accepted, 1);
  const reduced = performance.now();
  const first = readyAssignments(committed, 8);
  const selected = performance.now();
  validateAssignmentGraph(state, accepted.assignments);
  const graph = performance.now();
  validateAcceptance(state, accepted, 1);
  const checked = performance.now();
  const snapshot = structuredClone(committed);
  const copied = performance.now();
  const indexed = indexSnapshot(snapshot);
  const rebuilt = performance.now();
  assert.deepEqual(first, readyAssignments(indexed, 8));
  assert.deepEqual(
    first.map((entry) => entry.ref.worker),
    names.slice(0, shape === "diamond" ? 1 : 8),
  );
  return {
    count,
    shape,
    edges: requests.reduce((sum, request) => sum + request.after.length, 0),
    prepareMs: prepared - start,
    reduceMs: reduced - prepared,
    admitMs: reduced - start,
    selectMs: selected - reduced,
    graphMs: graph - selected,
    validateMs: checked - graph,
    rebuildMs: rebuilt - copied,
    peakRssKiB: process.resourceUsage().maxRSS,
  };
}
const sizes =
  process.argv.length > 2 ? process.argv.slice(2).map(Number) : [8, 64, 128, 256, 512, 1024, 2048];
for (const count of sizes) {
  if (!Number.isSafeInteger(count) || count < 3) throw new Error("Choose at least three workers");
  for (const shape of ["independent", "diamond"] as const)
    console.log(JSON.stringify(sample(count, shape)));
}
