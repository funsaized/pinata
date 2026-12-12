import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { selectWorktree } from "../application/worktree.ts";
import { digestBytes } from "../storage/io.ts";
import { GitCommands } from "../workspace/git.ts";
import { processArtifacts } from "../backends/process-transport.ts";
import {
  assignmentKey,
  workspacePlanSchema,
  DomainError,
  type AssignmentRef,
  type ArtifactPort,
} from "../contracts/index.ts";
import type { RuntimeSource } from "../sources/runtime.ts";

// Use the same frozen base, included-file exclusions and repository identity
// checks as apply. Review compares trees without touching HEAD or the index.
export function worktreePreviews(source: RuntimeSource, directory: string, nodeCommand?: string) {
  const lifetime = new AbortController();
  const active = new Set<Promise<string>>();

  // Only this preview's selection uses the working bytes. Nothing durable
  // refers to them. Share the space limit across concurrent previews and
  // spill to private scratch storage when either limit would be exceeded.
  let bufferedBytes = 0;
  let bufferedFiles = 0;
  async function read(ref: AssignmentRef, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const { snapshot: state, ownerEpoch } = source.snapshot();
    const worker = state.workers[ref.worker];
    const worktree = state.results[assignmentKey(ref)]?.result.worktree;
    if (state.run !== ref.run || !worktree || worker.workspacePlan?.digest !== worktree.plan.digest)
      throw new DomainError("context_unavailable", "This assignment has no matching worktree");
    const retained = processArtifacts(directory);
    const plan = workspacePlanSchema.parse(
      JSON.parse(Buffer.from(await retained.read(worktree.plan)).toString("utf8")),
    );
    const scratch = await mkdtemp(join(directory, "patch-preview-"));
    const local = processArtifacts(scratch);
    const buffered = new Map<string, Buffer>();
    let privateBytes = 0;
    const spilled = new Set<string>();
    const artifacts: ArtifactPort = {
      async put(bytes) {
        const digest = digestBytes(bytes);
        const existing = buffered.get(digest);
        if (existing) {
          if (!existing.equals(bytes))
            throw new DomainError("conflict", "Preview contents differ for the same digest");
        } else if (
          !spilled.has(digest) &&
          bufferedFiles < 16384 &&
          bufferedBytes + bytes.length <= 16 * 1024 * 1024
        ) {
          buffered.set(digest, Buffer.from(bytes));
          bufferedFiles++;
          bufferedBytes += bytes.length;
          privateBytes += bytes.length;
        } else {
          spilled.add(digest);
          return local.put(bytes);
        }
        return { digest, size: bytes.length };
      },
      async read(ref) {
        const bytes = buffered.get(ref.digest);
        if (!bytes) return (spilled.has(ref.digest) ? local : retained).read(ref);
        if (bytes.length !== ref.size)
          throw new DomainError("conflict", "Unexpected preview file size");
        return Buffer.from(bytes);
      },
    };
    // Guardian identity, request records and cleanup evidence stay on disk.
    const git = new GitCommands({ directory: scratch, ownerEpoch, artifacts: local, nodeCommand });
    async function release() {
      const cleanup = await git.close();
      if (cleanup.status !== "stopped") {
        // Retain the same scratch evidence for inspection if a helper could
        // still be active. A failed spill must not obscure the cleanup status.
        let reason = "Patch preview cleanup unconfirmed. Inspect " + git.directory;
        try {
          for (const bytes of buffered.values()) await local.put(bytes);
        } catch (error) {
          reason += ". Retaining preview bytes failed: " + String(error);
        }
        throw new DomainError("owner_unconfirmed", reason);
      }
      await rm(scratch, { recursive: true, force: true });
    }
    try {
      const { tree, baseTree } = await selectWorktree({
        ref,
        worktree,
        destination: plan.source,
        artifacts,
        git,
        signal,
      });
      const patch = await git.run(
        worktree.path,
        [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          baseTree,
          tree,
          "--",
        ],
        { signal },
      );
      const limit = 32 * 1024;
      return (
        patch.stdout.subarray(0, limit).toString("utf8") +
          (patch.stdout.length > limit ? "\n[Preview limited to 32 KiB]" : "") ||
        "No changes from the frozen base"
      );
    } finally {
      try {
        await release();
      } finally {
        bufferedBytes -= privateBytes;
        bufferedFiles -= buffered.size;
      }
    }
  }
  return {
    async inspect(ref: AssignmentRef, signal: AbortSignal) {
      const operation = read(ref, AbortSignal.any([signal, lifetime.signal]));
      active.add(operation);
      try {
        return await operation;
      } finally {
        active.delete(operation);
      }
    },
    async close() {
      lifetime.abort();
      await Promise.allSettled(active);
    },
  };
}
