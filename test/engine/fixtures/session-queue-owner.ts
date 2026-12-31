import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readOwner } from "../../../engine/storage/owner.ts";
import { deferred } from "../deferred.ts";
import { writeFileSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openHost, type Host } from "../../../engine/host/index.ts";

export async function queueHost(
  directory: string,
  options: { recovery: boolean; respond?: FauxResponseFactory },
): Promise<Host> {
  const workspace = join(directory, "workspace");
  const agentDir = join(directory, "agent");
  await Promise.all([workspace, agentDir].map((path) => mkdir(path, { recursive: true })));
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({
    provider: "queue-fixture",
    models: [{ id: "script", contextWindow: 200000, maxTokens: 4096 }],
  });
  faux.setResponses(
    Array.from({ length: 5 }, () => async (context, request, state, model) => {
      const messages = JSON.stringify(context.messages);
      await appendFile(join(directory, "calls.jsonl"), messages + "\n");
      return options.respond
        ? options.respond(context, request, state, model)
        : fauxAssistantMessage("Finished fixture");
    }),
  );
  runtime.registerNativeProvider(faux.provider);
  return openHost({
    directory: join(directory, "run"),
    run: "held-queue",
    workspace,
    agentDir,
    recovery: options.recovery,
    modelRuntime: runtime,
    parentModel: { provider: "queue-fixture", id: "script", thinking: "off" },
    config: { run: { codemode: false } },
  });
}

export async function crash(directory: string, mode: string, signal: AbortSignal) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), directory, mode], {
    stdio: ["ignore", "ignore", "pipe"],
    signal,
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics += chunk;
  });
  const [code, exitSignal] = await once(child, "exit");
  if (process.platform === "win32") assert.notEqual(code, 0, diagnostics);
  else assert.equal(exitSignal, "SIGKILL", diagnostics);
  assert.equal(
    await readFile(join(directory, mode + ".ready"), "utf8"),
    String(child.pid),
    diagnostics,
  );
  const owner = await readOwner(join(directory, "run"));
  assert.equal(owner?.pid, child.pid, diagnostics);
  return owner;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, mode] = process.argv;
  function terminate() {
    writeFileSync(join(directory, mode + ".ready"), String(process.pid));
    process.kill(process.pid, "SIGKILL");
  }
  const entered = deferred();
  const host = await queueHost(directory, {
    recovery: mode === "reopen" || mode === "recovered_settlement",
    async respond(context, options) {
      if (mode === "provider") terminate();
      if (mode === "bash" && !context.messages.some((message) => message.role === "toolResult"))
        return fauxAssistantMessage([fauxToolCall("bash", { command: "printf shell-ran" })]);
      if (mode === "cancelled") {
        entered.resolve();
        const signal = options?.signal;
        assert(signal);
        if (!signal.aborted) await once(signal, "abort");
        return fauxAssistantMessage("Cancelled", { stopReason: "aborted" });
      }
      return fauxAssistantMessage("Finished fixture");
    },
  });
  if (mode === "recovered_settlement") {
    const waited = await host.runtime.wait(
      { targets: [{ run: host.caller.run, worker: "scout", assignment: 1 }] },
      host.caller,
      AbortSignal.timeout(5000),
    );
    assert.equal(waited.status, "settled", JSON.stringify(host.runtime.diagnostics()));
    terminate();
  } else if (mode === "reopen") {
    await host.runtime.recover({}, host.caller);
    terminate();
  } else {
    host.runtime.subscribe({}, host.caller, (event) => {
      if (event.kind !== "committed") return;
      const transition = event.transition;
      if (
        transition.kind === mode ||
        (mode === "launch" &&
          transition.kind === "settled" &&
          transition.result.ref.worker === "first") ||
        (["bash", "cancelled"].includes(mode) && transition.kind === "attempt_outcome") ||
        (mode === "cleanup_intent" &&
          transition.kind === "effect_intent" &&
          transition.effect.kind === "cleanup") ||
        (mode === "cleanup_effect" &&
          transition.kind === "effect_observed" &&
          transition.effectId.endsWith("/cleanup"))
      )
        terminate();
    });
    const worker = mode === "bash" ? "builder" : "scout";
    const workers =
      mode === "launch"
        ? [
            { id: "first", agent: "scout", task: "fixture-before-crash" },
            { id: "second", agent: "scout", task: "fixture-after-resume", after: ["first"] },
            { id: "third", agent: "scout", task: "fixture-never-run", after: ["first"] },
          ]
        : [{ agent: worker, task: "assignment-before-loss" }];
    const receipt = await host.runtime.execute(
      { requestId: "run", command: { kind: "launch", workers } },
      host.caller,
    );
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    if (mode === "cancelled") {
      await entered.promise;
      const cancelled = await host.runtime.execute(
        { requestId: "stop", command: { kind: "cancel", scope: "worker", worker } },
        host.caller,
      );
      assert.equal(cancelled.status, "accepted", JSON.stringify(cancelled));
    }
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(20000));
    throw new Error("Missed crash barrier " + mode);
  }
}
