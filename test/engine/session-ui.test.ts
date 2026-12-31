import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { availableCommand } from "../../engine/ui/actions.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { renderScreen } from "../../engine/ui/render.ts";
import { startRouter } from "./rewrite-router-fixture.ts";
import { conversationReply, tick, UiSource, uiState } from "./rewrite-ui-fixture.ts";

test("Fleet keeps interrupted evidence readable and switches subscriptions once on reconnect", async (t) => {
  const state = uiState(1);
  const [assignment] = Object.values(state.assignments);
  const { ref } = assignment;
  assignment.execution = { phase: "stopping" };
  state.attempts.original = {
    attempt: { id: "original", ref, ordinal: 1, ownerEpoch: "old", backend: "in-process" },
    enrollmentEvidence: [],
    usageObservations: [],
    responses: {},
    outcome: {
      reason: "cancelled",
      summary: "stopped",
      artifacts: [],
      usage: { complete: false, expectedAttempts: ["original"], observations: [] },
    },
  };
  const live = new UiSource(structuredClone(state));
  const saved = Object.assign(new UiSource(state), {
    readOnlyReason: "Previous owner unconfirmed",
    readOnlyDetail: "Incomplete claim",
    reconnect: async () => live,
  });
  Object.assign(saved.capabilities, { live: false, control: false, recover: false });
  saved.respond = async () => {
    const reply = conversationReply(ref, "A saved exchange");
    assert(
      reply.status === "ok" &&
        reply.response.method === "query" &&
        reply.response.result.kind === "conversation",
    );
    reply.response.result.partial = true;
    return reply;
  };
  const router = await startRouter(t, saved);
  router.navigate("fleet");
  router.details = true;
  const frame = (width: number) => {
    const rows = renderScreen(router, {
      width,
      height: 44,
      ascii: false,
      paint: createPaint("terminal-default", { enabled: false }),
    });
    assert(rows.every((row) => visibleWidth(row) <= width));
    return rows.join("\n");
  };
  for (const width of [28, 60, 120]) {
    const output = frame(width);
    assert.match(output, /Read only · Previous/);
    assert.match(output, /Cleanup unconfirmed/);
    assert.match(output, /Incomplete claim/);
  }
  assert.match(frame(120), /Attempt +original/);
  router.navigate("conversation", ref);
  await tick();
  assert.match(frame(60), /Saved before cleanup finished/);
  assert.match(frame(60), /A saved exchange/);
  assert(!availableCommand(router, ref, "continue"));
  router.setDraft("draft");
  await Promise.all([router.reconnect(), router.reconnect()]);
  assert.equal(router.draft, "draft");
  assert.equal(saved.listeners.size, 0);
  assert.equal(saved.connections.size, 0);
  assert.equal(live.listeners.size, 1);
  assert.equal(live.connections.size, 1);
  assert.doesNotMatch(frame(60), /Saved before cleanup finished|read-only/);
  assert(!availableCommand(router, ref, "continue"));
  assert(!availableCommand(router, ref, "steer"));
  assert(availableCommand(router, ref, "recover"));
});

test("a stopped worker needs a restorable checkpoint before Fleet offers continuation", async (t) => {
  const state = uiState(1);
  const [assignment] = Object.values(state.assignments);
  const { ref } = assignment;
  assignment.execution = { phase: "ended", reason: "cancelled", cleanup: "confirmed" };
  state.sessions[ref.worker] = {
    worker: ref.worker,
    format: "scripted",
    branch: "saved",
    id: "id",
    artifact: { digest: "a".repeat(64), size: 0 },
  };
  let canContinue = false;
  const source = Object.assign(new UiSource(state), { canContinue: async () => canContinue });
  const router = await startRouter(t, source);
  router.navigate("conversation", ref);
  await tick();
  assert(!availableCommand(router, ref, "continue"));
  canContinue = true;
  await router.loadConversation();
  assert(availableCommand(router, ref, "continue"));
  source.capabilities.control = false;
  assert(!availableCommand(router, ref, "continue"));
});
