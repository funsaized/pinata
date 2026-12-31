import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
  canonicalJson,
  digestValue,
  type ArtifactRef,
  type BackendLaunch,
  type CleanupReceipt,
} from "../contracts/index.ts";
import {
  launchSupervised,
  SupervisorLaunchError,
  type SupervisedProcess,
} from "../backends/supervision/index.ts";
import { readEvidence } from "../backends/supervision/evidence.ts";
import type { SessionProcesses } from "../backends/in-process.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";

function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replaceAll("\0", "�") || "Shell process cleanup failed";
}

export function supervisedSessionProcesses(
  launch: Pick<BackendLaunch, "attemptId" | "ownerEpoch" | "artifacts" | "storeDirectory">,
  options: {
    nodeCommand?: string;
    bashCommand?: string;
    powershellCommand?: string;
  } = {},
): SessionProcesses {
  const handles = new Set<SupervisedProcess>();
  const starting = new Set<Promise<SupervisedProcess>>();
  const controllers = new Set<AbortController>();
  const launchFailures: CleanupReceipt[] = [];
  const enrollments = new Map<string, ArtifactRef>();
  const drained = new Set<string>();
  const stoppedShells: { enrollment: ArtifactRef; receipt: string }[] = [];
  let closing = false;
  let stopped: Promise<CleanupReceipt> | undefined;

  const importEvidence = async (
    directory: string,
    cleanup: CleanupReceipt,
  ): Promise<CleanupReceipt> => {
    const imports = await Promise.allSettled(
      cleanup.evidence.map(async (ref) => launch.artifacts.put(await readEvidence(directory, ref))),
    );
    const evidence: ArtifactRef[] = [];
    const reasons = cleanup.status === "unconfirmed" ? [...cleanup.reasons] : [];
    for (const result of imports) {
      if (result.status === "fulfilled") evidence.push(result.value);
      else reasons.push(failureReason(result.reason));
    }
    // A failed import must still contribute its identity to the session
    // receipt, including when the guardian never authorized a payload.
    return reasons.length
      ? { ...cleanup, status: "unconfirmed", reasons, evidence }
      : { ...cleanup, evidence };
  };

  const stopProcess = async (handle: SupervisedProcess): Promise<CleanupReceipt> => {
    try {
      const cleanup = await handle.stop({ reason: "Worker cleanup" });
      const enrollment = enrollments.get(handle.identity.id);
      if (enrollment && drained.has(handle.identity.id) && cleanup.status === "stopped")
        stoppedShells.push({ enrollment, receipt: digestValue(cleanup) });
      return await importEvidence(handle.identity.directory, cleanup);
    } catch (error) {
      return {
        status: "unconfirmed",
        ownerEpoch: launch.ownerEpoch,
        identities: [handle.identity.id],
        evidence: [],
        reasons: [failureReason(error)],
      };
    }
  };

  const operation = (executable: string, args: (command: string) => string[]): BashOperations => ({
    async exec(command, cwd, request) {
      if (closing) throw new Error("The worker process scope is stopping");
      request.signal?.throwIfAborted();
      const controller = new AbortController();
      controllers.add(controller);
      const abort = () => controller.abort(request.signal?.reason);
      request.signal?.addEventListener("abort", abort, { once: true });
      const timeout =
        request.timeout === undefined
          ? undefined
          : setTimeout(
              () => controller.abort(new Error("Requested shell tool timeout elapsed")),
              request.timeout * 1000,
            );
      const directory = join(
        launch.storeDirectory,
        "processes",
        digestValue(launch.attemptId),
        randomUUID(),
      );
      const env = Object.fromEntries(
        Object.entries(request.env ?? process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      );
      env.PINATA_AGENT = "1";
      delete env.PINATA_AGENT_OPTIONS;
      delete env.PINATA_AGENT_OPTIONS_FILE;
      const spawning = launchSupervised({
        directory,
        command: executable,
        stdin: "ignore",
        args: args(command),
        cwd,
        env,
        ownerEpoch: launch.ownerEpoch,
        lifetime: "attached",
        nodeCommand: options.nodeCommand,
        signal: controller.signal,
        async onEnrolled(identity) {
          const enrollment = await launch.artifacts.put(
            Buffer.from(canonicalJson({ schemaVersion: 1, attemptId: launch.attemptId, identity })),
          );
          enrollments.set(identity.id, enrollment);
        },
        onEvent(event) {
          if (event.kind === "output") request.onData(Buffer.from(event.data, "base64"));
        },
      }).then(
        (handle) => {
          handles.add(handle);
          return handle;
        },
        async (error: unknown) => {
          if (error instanceof SupervisorLaunchError)
            launchFailures.push(await importEvidence(directory, error.cleanup));
          else
            launchFailures.push({
              status: "unconfirmed",
              ownerEpoch: launch.ownerEpoch,
              identities: [],
              evidence: [],
              reasons: [failureReason(error)],
            });
          throw error;
        },
      );
      starting.add(spawning);
      try {
        const handle = await spawning;
        const outcome = await Promise.race([
          handle.exit,
          handle.closed.then(() => {
            throw new Error("The shell guardian connection ended without a payload outcome");
          }),
        ]);
        await handle.outputDrained;
        drained.add(handle.identity.id);
        controller.signal.throwIfAborted();
        return { exitCode: outcome.code ?? (outcome.signal ? 128 : null) };
      } finally {
        starting.delete(spawning);
        controllers.delete(controller);
        request.signal?.removeEventListener("abort", abort);
        if (timeout) clearTimeout(timeout);
      }
    },
  });

  return {
    bash: operation(options.bashCommand ?? "bash", (command) => ["-lc", command]),
    ...(options.powershellCommand
      ? {
          powershell: operation(options.powershellCommand, (command) => [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            command,
          ]),
        }
      : {}),
    drainedEnrollments() {
      if (
        launchFailures.length ||
        starting.size ||
        handles.size ||
        controllers.size ||
        stoppedShells.length !== enrollments.size
      )
        return;
      return stoppedShells;
    },
    stop() {
      if (stopped) return stopped;
      closing = true;
      for (const controller of controllers)
        controller.abort(new Error("Worker process scope stopped"));
      stopped = (async (): Promise<CleanupReceipt> => {
        // Launch failures are retained by exec(); this wait only ensures every
        // registered spawn has reached a handle or a typed cleanup result.
        await Promise.allSettled(starting);
        const receipts = [...launchFailures];
        // Overlap independent grace periods. Bound concurrent evidence
        // reads and keep receipts in enrollment order even on failure.
        for (const batch of fileBatches(handles, { maxFiles: 16 }))
          receipts.push(...(await mapFileBatch(batch, stopProcess)));
        handles.clear();
        const evidence = receipts.flatMap((receipt) => receipt.evidence);
        const identities = receipts.flatMap((receipt) => receipt.identities);
        const reasons = receipts.flatMap((receipt) =>
          receipt.status === "unconfirmed" ? receipt.reasons : [],
        );
        return reasons.length
          ? { status: "unconfirmed", ownerEpoch: launch.ownerEpoch, identities, evidence, reasons }
          : { status: "stopped", ownerEpoch: launch.ownerEpoch, identities, evidence };
      })();
      return stopped;
    },
  };
}
