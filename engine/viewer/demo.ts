import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BackendOutcome,
  BackendPort,
  CallerAuthority,
  InboxMessage,
  SessionCheckpoint,
} from "../contracts/index.ts";
import { assignmentKey } from "../contracts/index.ts";
import type { ScreenRouter } from "../ui/router.ts";
import { Runtime } from "../runtime/index.ts";
import { bindRuntime, type RuntimeSource } from "../sources/runtime.ts";
import { storeConversation } from "../storage/conversation.ts";

// Keep instructions out of both the worker prompts and retained transcripts.
// Read the same selection and execution evidence as the surrounding screen.
export function demoHint(router: ScreenRouter): string {
  const { state, selected } = router;
  const first = (worker: string) =>
    state.assignments[assignmentKey({ worker, run: state.run, assignment: 1 })]?.execution;
  const scout = first("scout");
  const review = first("review");
  const conversation = router.screen === "conversation";
  if (
    Object.keys(state.cancelled).length ||
    [scout, review].some((work) => work?.phase === "ended" && work.reason !== "completed")
  )
    return "Demo stopped. Esc to exit. Reopen to restart.";
  if (conversation && router.transcriptFocus) return "Demo   Tab returns to the message box.";
  if (!conversation && router.searching) return "Demo   Esc closes search.";
  if (!conversation && router.search) return "Demo   / then Ctrl+U and Enter clears search.";
  if (!conversation && router.inspectorFocus) return "Demo   Left returns to the worker list.";
  if (conversation && selected && state.latest[selected.worker] > selected.assignment)
    return "Demo   /latest opens the follow-up.";
  if (!conversation && router.focusedDependency && !router.fleetEnterRef)
    return "Demo   Right opens links. Left returns.";
  if (review?.phase === "ended") {
    if (conversation) {
      if ((selected?.assignment ?? 0) > 1) return "Demo   Follow-up. Esc returns to Fleet.";
      return 'Demo 4/4   Send "Suggest a test" or Esc for Fleet.';
    }
    if (router.filter !== "finished") return "Demo 4/4   h shows all results.";
    return "Demo 4/4   Enter opens a result. Esc exits.";
  }
  if (conversation) {
    if (scout?.phase !== "ended")
      return selected?.worker === "scout"
        ? 'Demo 2/4   Send "Trace the HTTP parser"'
        : "Demo   Esc to Fleet. Steer scout first.";
    return selected?.worker === "review"
      ? 'Demo 3/4   Send "Review the finding"'
      : "Demo 3/4   Esc to Fleet. Scout released review.";
  }
  if (
    !selected ||
    router.filter === "finished" ||
    router.filter === "attention" ||
    (router.filter === "queued" && scout?.phase === "ended")
  )
    return "Demo   Tab to Unfinished to find the workers.";
  const target = router.fleetEnterRef?.worker;
  if (router.selectedBranchCollapsed && target !== (scout?.phase === "ended" ? "review" : "scout"))
    return "Demo   Right expands this branch.";
  if (scout?.phase !== "ended" && selected.worker === "scout" && target !== "scout")
    return "Demo 1/4   Left, Enter opens scout.";
  if (scout?.phase !== "ended")
    return target === "scout"
      ? "Demo 1/4   Enter opens scout. Review waits."
      : "Demo 1/4   Right then Enter opens scout.";
  if (target === "review") return "Demo 3/4   Enter opens the released reviewer.";
  if (selected.worker === "review") return "Demo 3/4   Left, Enter opens review.";
  if (selected.assignment > 1) return "Demo   Tab to Working and open review.";
  return "Demo 3/4   Right, Enter opens review.";
}

const backend: BackendPort = {
  kind: "in-process",
  capabilities: {
    available: true,
    steer: true,
    continuation: true,
    conversationSeed: false,
    surviving: false,
    cleanup: "confirmed",
  },
  async start(launch, observe, signal) {
    signal.throwIfAborted();
    const { ref, attemptId, artifacts } = launch;
    const identity = { id: attemptId, ownerEpoch: launch.ownerEpoch, kind: "in-process" as const };
    const evidence = await artifacts.put(Buffer.from(JSON.stringify(identity)));
    await observe({ kind: "enrolled", identity, evidence: [evidence] });
    const sessionId = launch.continuation?.id ?? attemptId;
    const fromEntry = launch.continuation?.branch ?? null;
    const prefix = launch.continuation
      ? await artifacts.read(launch.continuation.artifact)
      : Buffer.from(JSON.stringify({ type: "session", id: sessionId }) + "\n");
    const entries: {
      type: string;
      id: string;
      parentId: string | null;
      message: { role: string; content: string };
    }[] = [];
    function append(role: string, content: string) {
      entries.push({
        type: "message",
        id: String(Number(fromEntry) + entries.length + 1),
        parentId: entries.at(-1)?.id ?? fromEntry,
        message: { role, content },
      });
    }
    append("user", launch.brief.task);
    const blocked = launch.brief.dependencies.some(
      ({ result }) => result.execution.phase !== "ended" || result.execution.reason !== "completed",
    );
    const scout = launch.worker.agent === "scout";
    if (blocked) append("assistant", "The prerequisite stopped without a completed result.");
    else if (launch.continuation)
      append("assistant", "Test an empty HTTP request body and check the parser's response.");
    else if (scout) append("assistant", "I'm tracing the old CLI parser in bin/parse.ts.");
    else
      append("assistant", "The scout found server/parser.ts. I'm checking the HTTP entry point.");
    async function checkpoint(): Promise<SessionCheckpoint> {
      const branch = String(Number(fromEntry) + entries.length);
      const records = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      const artifact = await artifacts.put(Buffer.concat([prefix, Buffer.from(records)]));
      const transcript = await storeConversation(
        Buffer.from(records),
        { kind: "assignment", ref, session: sessionId, fromEntry, throughEntry: branch },
        artifacts,
      );
      return {
        format: "scripted",
        id: sessionId,
        worker: ref.worker,
        branch,
        artifact,
        transcript,
      };
    }
    let finish: (value: BackendOutcome) => void = () => {};
    const done = new Promise<BackendOutcome>((resolve) => {
      finish = resolve;
    });
    async function outcome(
      reason: BackendOutcome["reason"],
      summary: string,
    ): Promise<BackendOutcome> {
      const session = await checkpoint();
      return {
        reason,
        summary,
        session,
        transcript: session.transcript,
        artifacts: [],
        usage: {
          expectedAttempts: [attemptId],
          observations: [
            {
              attempt: attemptId,
              source: attemptId,
              kind: "attempt_total",
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
            },
          ],
          complete: true,
        },
      };
    }
    async function steer(message: InboxMessage) {
      append("user", message.text);
      const summary = scout
        ? "Correction received. The HTTP parser is in server/parser.ts."
        : "Review complete. server/http.ts calls parseRequest from server/parser.ts. Empty request bodies lack a test.";
      append("assistant", summary);
      const completed = await outcome("completed", summary);
      if (completed.session)
        await observe({
          kind: "input_consumed",
          messageId: message.id,
          checkpoint: completed.session.artifact,
          entryId: completed.session.branch,
        });
      finish(completed);
    }
    const initial = await checkpoint();
    for (const message of launch.initialMessages) {
      if (!blocked && !launch.continuation && message.kind === "steer") await steer(message);
      else
        await observe({
          kind: "input_consumed",
          messageId: message.id,
          checkpoint: initial.artifact,
          entryId: initial.branch,
        });
    }
    if (blocked || launch.continuation) {
      const summary = entries.at(-1)?.message.content ?? "";
      finish(await outcome(blocked ? "failed" : "completed", summary));
    }
    return {
      identity,
      done,
      checkpoint,
      async input(message) {
        await steer(message);
        return { status: "transport_handled" };
      },
      async stop(reason) {
        finish(await outcome("cancelled", reason));
        return {
          cleanup: {
            status: "stopped",
            ownerEpoch: launch.ownerEpoch,
            identities: [identity.id],
            evidence: [evidence],
          },
        };
      },
    };
  },
};

export async function withDemoFleet(view: (source: RuntimeSource) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-demo-")));
  const caller: CallerAuthority = {
    id: "coordinator",
    kind: "coordinator",
    run: "offline-demo",
    grants: {
      access: "read",
      tools: [],
      workspaces: ["shared"],
      inheritContext: false,
      memory: { scope: "none", access: "read" },
      delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
    },
  };
  const runtime = await Runtime.open({
    directory,
    manifest: {
      schemaVersion: 1,
      run: caller.run,
      workspace: directory,
      store: directory,
      createdAt: new Date().toISOString(),
    },
    async resolveWorkers(requests, _authority, artifacts) {
      const definition = await artifacts.putArtifact(Buffer.from("Offline parser walkthrough"));
      return requests.map(({ id, agent }) => ({
        id,
        agent,
        definition,
        fallbacks: [],
        tools: [],
        access: "read",
        workspace: "shared",
        backend: "in-process",
        lifetime: "attached",
        depth: 0,
        grants: caller.grants,
      }));
    },
    execution: {
      backends: { "in-process": backend },
      workspace: {
        async prepare({ ref }) {
          return { identity: ref.worker, cwd: directory, artifacts: [] };
        },
        async release() {},
      },
    },
  });
  async function closeDemo() {
    const closed = await runtime.close({ reason: "Demo closed" });
    if (closed.status !== "closed")
      throw new Error("Demo cleanup unconfirmed. Retained evidence in " + directory);
    await rm(directory, { recursive: true, force: true });
  }
  try {
    const receipt = await runtime.execute(
      {
        requestId: "start-demo",
        command: {
          kind: "create",
          workers: [
            {
              id: "review",
              agent: "reviewer",
              task: "Review the parser entry point identified by the scout.",
              after: ["scout"],
            },
            { id: "scout", agent: "scout", task: "Locate the parser entry point." },
          ],
        },
      },
      caller,
    );
    if (receipt.status === "rejected") throw new Error(receipt.error.message);
    await view(bindRuntime(runtime, caller));
  } finally {
    await closeDemo();
  }
}
