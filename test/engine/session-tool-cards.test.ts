import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  type AssignmentRef,
  DomainError,
  surfaceReplySchema,
} from "../../engine/contracts/index.ts";
import { invokeCoordinatorTool, registerCoordinatorTools } from "../../engine/pi/tools.ts";
import { UiSource } from "./rewrite-ui-fixture.ts";

function statusTool(source: Parameters<typeof registerCoordinatorTools>[1]) {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
  } as ExtensionAPI;
  const pages = test.mock.fn(async () => {
    throw new Error("token=untrusted");
  });
  const record = test.mock.fn();
  registerCoordinatorTools(pi, source, pages, record);
  const status = tools.get("pinata_status");
  assert(status?.renderResult);
  const render = status.renderResult;
  const theme = { fg: (_name: string, value: string) => value } as Parameters<typeof render>[2];
  const context = { args: {} } as Parameters<typeof render>[3];
  return {
    pages,
    record,
    execute: () => status.execute("status", {}, undefined, undefined, {} as ExtensionToolContext),
    render(result: Parameters<typeof render>[0], expanded = false) {
      const rows = render(result, { expanded, isPartial: false }, theme, context).render(23);
      assert(rows.every((row) => visibleWidth(row) <= 23));
      return rows.join(" ").replace(/\s+/g, " ").trim();
    },
  };
}

test("initialization failures keep their code and cause without showing paging or stack traces", async () => {
  const tool = statusTool(async () => {
    throw new DomainError("owner_unconfirmed", "Claim is incomplete");
  });
  const output = await tool.execute();
  assert(output.isError);
  const reply = surfaceReplySchema.parse(output.details);
  assert(reply.status === "error");
  assert.equal(reply.error.code, "owner_unconfirmed");
  assert.match(tool.render(output), /Couldn't open run .*Previous owner unconfirmed/);
  assert.match(tool.render(output, true), /Claim is incomplete/);
  for (const details of [undefined, {}]) {
    const text = tool.render(
      {
        isError: true,
        details,
        content: [{ type: "text", text: "Run unavailable token=untrusted\n at open()" }],
      },
      true,
    );
    assert.match(text, /Run unavailable/);
    assert.doesNotMatch(text, /page|untrusted|open\(\)|\{\}/);
  }
  const pageFailure = statusTool(async () => new UiSource());
  const failed = await pageFailure.execute();
  assert(failed.isError);
  assert.doesNotMatch(JSON.stringify(failed), /untrusted|Previous owner/);
});

test("saved status keeps attempt evidence in details without live pages or watch registration", async () => {
  const source = Object.assign(new UiSource(), {
    readOnlyReason: "Previous owner unconfirmed",
    readOnlyDetail: "Owner claim is incomplete",
  });
  source.capabilities = {
    live: false,
    control: false,
    recover: false,
    notifications: false,
    wait: false,
    snapshots: true,
  };
  const { state } = source;
  const { ref } = Object.values(state.assignments)[0];
  state.attempts.one = {
    attempt: { id: "one", ownerEpoch: "previous", ordinal: 1, backend: "in-process", ref },
    enrollmentEvidence: [],
    usageObservations: [],
    responses: {},
    cleanup: {
      status: "unconfirmed",
      ownerEpoch: "previous",
      identities: [],
      reasons: ["Missing proof"],
      evidence: [],
    },
  };
  source.respond = async () => ({
    status: "ok",
    response: { method: "query", result: { kind: "status", state } },
  });
  const tool = statusTool(async () => source);
  const output = await tool.execute();
  const reply = surfaceReplySchema.parse(output.details);
  assert(
    reply.status === "ok" &&
      reply.response.method === "query" &&
      reply.response.result.kind === "status",
  );
  assert.equal(reply.response.result.inspection?.detail, source.readOnlyDetail);
  assert.deepEqual(reply.response.result.state, state);
  assert.match(JSON.stringify(output.content), /Read only .*Cleanup unconfirmed for worker-1\/1/);
  assert.doesNotMatch(JSON.stringify(output.content), /Missing proof|Inspect worker/);
  assert.equal(tool.pages.mock.callCount(), 0);
  assert.equal(tool.record.mock.callCount(), 0);
});

test("Pi guards both indefinite wait paths and allows timed inspection during recovery", async () => {
  const source = Object.assign(new UiSource(), {
    dispatchHeld: () => true,
    recoveryBlocker: (ref: AssignmentRef) =>
      ref.worker === "worker-1" ? { ref, status: "uncertain" as const } : undefined,
  });
  Object.values(source.state.assignments)[0].execution = { phase: "stopping" };
  for (const name of ["pinata_wait", "pinata_status"]) {
    for (const worker of ["worker-1", "worker-2"]) {
      const wait = { workers: [worker] };
      const value = name === "pinata_wait" ? wait : { query: { kind: "wait", wait } };
      const reply = await invokeCoordinatorTool(name, value, "inspect", source);
      assert(reply.status === "error");
      assert.match(
        reply.error.message,
        worker === "worker-1" ? /Cleanup unconfirmed/ : /Dispatch paused/,
      );
    }
  }
  assert.equal(source.calls.length, 0);
  await invokeCoordinatorTool("pinata_wait", { timeoutMs: 100 }, "inspect", source);
  assert.equal(source.calls.length, 1);
});
