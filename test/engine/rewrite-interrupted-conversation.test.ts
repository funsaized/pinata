import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { runCli } from "../../engine/headless/main.ts";
import { bindPiEvents } from "../../engine/pi/events.ts";
import { request } from "../../examples/integrations/rpc-client.ts";
import { startRouter } from "./rewrite-router-fixture.ts";
import {
  assignmentKey,
  type AssignmentRef,
  type BackendPort,
  type SessionCheckpoint,
} from "../../engine/contracts/index.ts";
import { ConversationQueries, savedConversation } from "../../engine/runtime/queries.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { storeConversation } from "../../engine/storage/conversation.ts";
import { artifactReader } from "../../engine/storage/artifact-reader.ts";
import { readOwner } from "../../engine/storage/owner.ts";
import { deferred } from "./deferred.ts";
import { surfaceFixture } from "./rewrite-surface-fixture.ts";

test(
  "TARD interruption keeps four exact conversations readable while three cleanup receipts are missing",
  { timeout: 15000 },
  async (t) => {
    const entered = deferred();
    const release = deferred();
    const starts: string[] = [];
    let pending = 0;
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
      async start({ ref, attemptId, ownerEpoch, artifacts }, observe) {
        starts.push(attemptId);
        const identity = { kind: "in-process" as const, id: attemptId, ownerEpoch };
        const evidence = [await artifacts.put(Buffer.from(JSON.stringify(identity)))];
        await observe({ kind: "enrolled", identity, evidence });
        const id = ref.worker;
        const count = id === "ui" ? 201 : 24;
        const entries = Array.from(
          { length: count },
          (_, i) =>
            JSON.stringify({
              type: "message",
              id: String(i + 1),
              parentId: i ? String(i) : null,
              message: { role: "assistant", content: id },
            }) + "\n",
        ).join("");
        const branch = String(count);
        const artifact = await storeConversation(
          Buffer.from(JSON.stringify({ type: "session", id }) + "\n" + entries),
          { kind: "pi", session: id },
          artifacts,
        );
        const transcript =
          id === "architect"
            ? undefined
            : await storeConversation(
                Buffer.from(entries),
                { kind: "assignment", ref, session: id, fromEntry: null, throughEntry: branch },
                artifacts,
              );
        const session: SessionCheckpoint = {
          id,
          worker: id,
          format: "pi",
          producerVersion: "fixture",
          branch,
          artifact,
          ...(transcript ? { transcript } : {}),
        };
        return {
          identity,
          done: Promise.resolve({
            summary: "Cancelled",
            reason: "cancelled",
            artifacts: [],
            session,
            ...(id === "sf-engineer" || !transcript ? {} : { transcript }),
            usage: { expectedAttempts: [attemptId], observations: [], complete: false },
          }),
          input: async () => ({ status: "undelivered" }),
          checkpoint: async () => session,
          async stop() {
            if (id !== "release") {
              if (++pending === 3) entered.resolve();
              await release.promise;
            }
            return {
              cleanup: { status: "stopped", ownerEpoch, identities: [identity.id], evidence },
            };
          },
        };
      },
    };
    const { directory, runtime, caller, run } = await surfaceFixture(t, {
      execution: true,
      backend,
    });
    const ref = (worker: string): AssignmentRef => ({ worker, run, assignment: 1 });
    const names = ["architect", "sf-engineer", "ui", "release"];
    try {
      const receipt = await runtime.execute(
        {
          requestId: "tard",
          command: {
            kind: "launch",
            workers: names.map((id) => ({ id, agent: "fixture", task: id })),
          },
        },
        caller,
      );
      assert.equal(receipt.status, "accepted");
      await entered.promise;
      await runtime.wait({ targets: [ref("release")] }, caller);
      const owner = await readOwner(directory);
      assert(owner);
      const saved = await openSavedSource(directory);
      const state = saved.snapshot().snapshot;
      assert.deepEqual(Object.keys(state.results), [assignmentKey(ref("release"))]);
      assert.equal(Object.values(state.attempts).filter((entry) => !entry.cleanup).length, 3);
      for (const worker of names) {
        let cursor: string | undefined;
        let count = 0;
        do {
          const input = { kind: "conversation" as const, ref: ref(worker), cursor };
          const reply = await saved.request({ method: "query", input });
          assert(
            reply.status === "ok" &&
              reply.response.method === "query" &&
              reply.response.result.kind === "conversation",
          );
          const page = reply.response.result;
          assert.equal(page.partial, worker === "release" ? undefined : true);
          assert.equal(page.source, worker === "architect" ? "checkpoint" : "assignment");
          if (!cursor) {
            const live = await runtime.query(input, caller);
            assert(live.kind === "conversation");
            assert.deepEqual(live.entries, page.entries);
            assert.equal(live.partial, page.partial);
          }
          for (const row of page.entries) assert.match(JSON.stringify(row), new RegExp(worker));
          count += page.entries.length;
          cursor = page.cursor;
          assert.equal(page.complete, !cursor);
        } while (cursor);
        assert.equal(count, worker === "ui" ? 201 : 24);
      }
      const target = ref("architect");
      const input = { kind: "conversation" as const, ref: target };
      const expected = await saved.request({ method: "query", input });
      assert(
        expected.status === "ok" &&
          expected.response.method === "query" &&
          expected.response.result.kind === "conversation",
      );
      const bus = createEventBus();
      const events = await bindPiEvents({ bus, sessionId: "tard", source: saved });
      t.after(() => events.close());
      const rpc = await request(
        bus,
        { protocolVersion: 1, id: "inspect", sessionId: "tard", run, operation: "query", input },
        t.signal,
      );
      assert.deepEqual(rpc.reply, expected);
      let output = "";
      assert.equal(
        await runCli(["conversation", directory, target.worker, "1", "--json"], {
          out(text) {
            output += text;
          },
          error: assert.fail,
          input: async () => "",
          signal: t.signal,
        }),
        0,
      );
      assert.deepEqual(JSON.parse(output), JSON.parse(JSON.stringify(expected)));
      const router = await startRouter(t, saved);
      router.selected = target;
      await router.loadConversation();
      assert.deepEqual(router.conversation(target).page?.entries, expected.response.result.entries);
      const queries = new ConversationQueries({ read: artifactReader(directory) });
      for (const worker of ["architect", "ui"]) {
        const target = ref(worker);
        const snapshot = savedConversation(state, target);
        assert(snapshot?.checkpoint);
        snapshot.checkpoint.branch = "missing";
        await assert.rejects(
          queries.query({ kind: "conversation", ref: target }, snapshot),
          /checkpoint/,
        );
      }
      const copy = structuredClone(state);
      const first = Object.values(copy.attempts).find(
        (entry) => entry.attempt.ref.worker === "architect",
      );
      assert(first && copy.sessions.architect);
      delete first.outcome;
      assert.equal(savedConversation(copy, ref("architect")), undefined);
      assert.deepEqual(await readOwner(directory), owner);
      assert.equal(starts.length, 4);
    } finally {
      release.resolve();
    }
  },
);
