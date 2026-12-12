// Hold one ordinary Pi request open until its steering burst is queued.
// Charge that interval to the run and report it separately. Other workers
// stream through the same offline provider, host, writer and subscription.
import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openHost } from "../engine/host/index.ts";
import { openSavedSource } from "../engine/sources/saved.ts";
import { materializeConversation } from "../engine/storage/conversation.ts";
import { verifyArtifact } from "../engine/storage/journal.ts";
import { prepareFixture } from "./engine.ts";
import { retainedBytes, stat } from "./metrics.ts";

const [location, size = "8", count = "8", mode = "on", streams = "launch"] = process.argv.slice(2);
const workers = Number(size),
  messages = Number(count);
assert(Number.isSafeInteger(workers) && workers > 0);
assert(Number.isSafeInteger(messages) && messages > 0);
assert(mode === "on" || mode === "off");
assert(streams === "launch" || streams === "together");
const start = performance.now();
await mkdir(resolve(location));
const root = await realpath(location);
const { repository, agentDir, definitions } = await prepareFixture(root);
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: join(agentDir, "models.json"),
  allowModelNetwork: false,
  refreshOnCreate: false,
});
const provider = fauxProvider({
  provider: "local-steering",
  models: [{ id: "script", contextWindow: 500_000, maxTokens: 4096 }],
  tokenSize: { min: 4, max: 4 },
  tokensPerSecond: 2000,
});

function latch() {
  let signal = () => {};
  const ready = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { ready, signal };
}
const leader = latch(),
  peer = latch(),
  allPeers = latch(),
  queued = latch(),
  release = latch();
if (workers === 1) peer.signal();
const peers = Array.from({ length: workers - 1 }, (_, i) => ({
  id: "peer-" + i,
  agent: "scout",
  task: "Describe the repository layout.",
}));
const burst = Array.from({ length: messages }, (_, i) => {
  const id = `instruction-${i}`;
  return {
    requestId: id,
    command: { kind: "send", worker: "lead", messageId: id, text: "Review 🍬 " + id },
  };
});
const visible = new Map<string, number>();
const peerRequests: number[] = [];
const peerWaits: number[] = [];
let firstRequest = 0,
  peersAtSend = 0;
const respond: FauxResponseFactory = async (context) => {
  const at = performance.now();
  const last = JSON.stringify(context.messages.at(-1));
  if (last.includes("Hold for steering.")) {
    firstRequest = at;
    leader.signal();
    await release.ready;
    return fauxAssistantMessage("Ready.");
  }
  const id = /instruction-\d+/.exec(last)?.[0];
  if (id) {
    visible.set(id, at);
    return fauxAssistantMessage("Received.");
  }
  peerRequests.push(at);
  if (peerRequests.length === peers.length) allPeers.signal();
  await leader.ready;
  // To isolate steady traffic from launch contention, also measure a
  // coordinated release after every peer has reached the provider.
  if (streams === "together") await allPeers.ready;
  peerWaits.push(performance.now() - at);
  return fauxAssistantMessage("A module contains one exported value. ".repeat(48));
};
provider.setResponses(Array.from({ length: workers + messages }, () => respond));
modelRuntime.registerNativeProvider(provider.provider);
const host = await openHost({
  workspace: repository,
  directory: join(root, "run"),
  agentDir,
  definitionDirectories: [definitions],
  modelRuntime,
  config: {
    run: {
      backend: "in-process",
      codemode: mode === "on",
      setup: false,
      models: { default: { provider: "local-steering", id: "script", thinking: "off" } },
    },
  },
});
const { runtime, caller } = host;
const transport = new Map<string, number>(),
  consumed = new Map<string, number>();
let activity = 0,
  during = 0,
  sending = false;
const detach = runtime.subscribe({}, caller, (event) => {
  if (event.kind === "activity" && event.ref.worker !== "lead") {
    peer.signal();
    activity++;
    if (sending) during++;
  }
  if (event.kind !== "committed" || event.transition.kind !== "inbox_state") return;
  const { messageId, state } = event.transition;
  if (!messageId.startsWith("instruction-")) return;
  if (state === "transport_queued") {
    transport.set(messageId, performance.now());
    if (transport.size === messages) queued.signal();
  }
  if (state === "consumed") consumed.set(messageId, performance.now());
});
const launched = performance.now();
let sent = 0,
  freed = 0,
  settled = 0,
  closing = 0,
  revision = 0;
const replies: number[] = [],
  starts: number[] = [];
try {
  const receipt = await runtime.execute(
    {
      requestId: "launch",
      command: {
        kind: "create",
        workers: [{ id: "lead", agent: "scout", task: "Hold for steering." }, ...peers],
      },
    },
    caller,
  );
  assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
  const completion = runtime.wait({}, caller, AbortSignal.timeout(120_000));
  const early = completion.then((result) => {
    throw new Error(JSON.stringify(result));
  });
  await Promise.race([Promise.all([leader.ready, peer.ready]), early]);
  peersAtSend = peerRequests.length;
  if (streams === "together") assert.equal(peersAtSend, peers.length);
  sent = performance.now();
  sending = true;
  const receipts = await Promise.all(
    burst.map(async (input, i) => {
      starts[i] = performance.now();
      const result = await runtime.execute(input, caller);
      replies[i] = performance.now() - starts[i];
      assert.equal(result.status, "accepted", JSON.stringify(result));
      assert.equal(result.messageAction, "steer");
      return result;
    }),
  );
  await Promise.race([queued.ready, early]);
  sending = false;
  freed = performance.now();
  release.signal();
  const done = await completion;
  settled = performance.now();
  assert.equal(done.status, "settled");
  assert.equal(done.results.length, workers);
  for (const result of done.results) {
    assert.equal(result.execution.phase, "ended");
    assert.equal(result.execution.reason, "completed");
    assert.equal(result.execution.cleanup, "confirmed");
    assert(result.usage.complete);
  }
  assert.equal(peerRequests.length, workers - 1);
  assert.equal(peerWaits.length, peerRequests.length);
  assert.equal(provider.state.callCount, workers + messages);
  assert.deepEqual(await runtime.execute(burst[0], caller), receipts[0]);
} finally {
  release.signal();
  leader.signal();
  allPeers.signal();
  detach();
  closing = performance.now();
  const closed = await host.close();
  assert.equal(closed.status, "closed");
  revision = closed.revision;
}
const closed = performance.now();
const ids = burst.map((input) => input.requestId);
const distribution = (times: Map<string, number>) => {
  assert.deepEqual([...times.keys()], ids);
  return stat([...times.values()].map((at, i) => at - starts[i]));
};
const saved = (await openSavedSource(host.directory)).snapshot().snapshot;
assert.equal(saved.revision, revision);
const reopened = performance.now();
let previous = "",
  evidence = "";
for (const id of ids) {
  const message = saved.inbox[id];
  assert.equal(message.state, "consumed");
  assert.equal(message.attempts.filter((a) => a.state === "dispatch_intent").length, 1);
  const proof = message.attempts.at(-1)?.checkpoint;
  assert(proof);
  if (previous !== proof.digest) {
    evidence = (
      await materializeConversation(proof, { read: (ref) => verifyArtifact(host.directory, ref) })
    ).toString("utf8");
    previous = proof.digest;
  }
  assert(evidence.includes(`"messageId":"${id}"`));
}
console.log(
  JSON.stringify({
    workers,
    messages,
    codemode: mode === "on",
    streams,
    peersAtSend,
    peerRequestMs: stat(peerRequests.map((at) => at - launched)),
    peerWaitMs: stat(peerWaits),
    revision,
    calls: provider.state.callCount,
    activity,
    during,
    setupMs: launched - start,
    firstMs: firstRequest - launched,
    sendAtMs: sent - launched,
    heldMs: freed - firstRequest,
    replyMs: stat(replies),
    transportMs: distribution(transport),
    visibleMs: distribution(visible),
    consumedMs: distribution(consumed),
    settleMs: settled - freed,
    closeMs: closed - closing,
    runMs: closed - launched,
    reopenMs: reopened - closed,
    verifyMs: performance.now() - reopened,
    retained: await retainedBytes(host.directory),
  }),
);
