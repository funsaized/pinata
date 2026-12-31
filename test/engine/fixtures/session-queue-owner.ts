import { writeFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openHost, type Host } from "../../../engine/host/index.ts";

export async function queueHost(directory: string, options: { recovery: boolean }): Promise<Host> {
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
    Array.from({ length: 5 }, () => async (context) => {
      const messages = JSON.stringify(context.messages);
      await appendFile(join(directory, "calls.jsonl"), messages + "\n");
      return fauxAssistantMessage("Finished fixture");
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, mode] = process.argv;
  function crash() {
    writeFileSync(join(directory, mode + ".ready"), String(process.pid));
    process.kill(process.pid, "SIGKILL");
  }
  const host = await queueHost(directory, { recovery: mode === "reopen" });
  if (mode === "reopen") {
    await host.runtime.recover({}, host.caller);
    crash();
  } else {
    // Stop at the committed settlement before the newly eligible siblings can start.
    host.runtime.subscribe({}, host.caller, (event) => {
      if (
        event.kind === "committed" &&
        event.transition.kind === "settled" &&
        event.transition.result.ref.worker === "first"
      )
        crash();
    });
    const receipt = await host.runtime.execute(
      {
        requestId: "queue",
        command: {
          kind: "launch",
          workers: [
            { id: "first", agent: "scout", task: "fixture-before-crash" },
            { id: "second", agent: "scout", task: "fixture-after-resume", after: ["first"] },
            { id: "third", agent: "scout", task: "fixture-never-run", after: ["first"] },
          ],
        },
      },
      host.caller,
    );
    if (receipt.status !== "accepted") throw new Error(JSON.stringify(receipt));
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(20000));
    throw new Error("First assignment did not reach the crash barrier");
  }
}
