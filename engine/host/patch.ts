import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { selectWorktree } from "../application/worktree.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import { digestFileBytes, publishImmutable } from "../storage/io.ts";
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

const maxBufferedBytes = 16 * 1024 * 1024;
const maxBufferedFiles = 16_384;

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
    let largest: { bytes: Buffer; digest: string } | undefined;
    let smallOverflows = 0;
    let moving: Promise<void> | undefined;

    // Only capture publishes here. Its private bytes and computed
    // digest stay together when the preview spills to disk.
    function spill(bytes: Uint8Array, digest: string) {
      return publishImmutable(join(scratch, "artifacts", digest), bytes, "process-artifact");
    }

    // Move at most one large file per preview. It still counts against
    // both limits until we have an independent copy in scratch storage.
    async function spillLarge(file: { bytes: Buffer; digest: string }): Promise<void> {
      const { digest, bytes } = file;
      await spill(bytes, digest);
      buffered.delete(digest);
      spilled.add(digest);
      bufferedFiles--;
      bufferedBytes -= bytes.length;
      privateBytes -= bytes.length;
      largest = undefined;
    }

    const artifacts: ArtifactPort = {
      async put(bytes) {
        const digest = await digestFileBytes(bytes);
        // Wait for a batch's worth of small overflows before displacing a
        // large file. A single extra edit should only spill its own bytes.
        if (
          largest &&
          bytes.length <= 32 * 1024 &&
          bufferedBytes + bytes.length > maxBufferedBytes &&
          bufferedFiles < maxBufferedFiles &&
          !spilled.has(digest) &&
          !buffered.has(digest)
        ) {
          smallOverflows++;
          if (smallOverflows >= 32) {
            moving ??= spillLarge(largest);
            await moving;
          }
        }
        const existing = buffered.get(digest);
        if (existing) {
          if (!existing.equals(bytes))
            throw new DomainError("conflict", "Preview contents differ for the same digest");
        } else if (
          !spilled.has(digest) &&
          bufferedFiles < maxBufferedFiles &&
          bufferedBytes + bytes.length <= maxBufferedBytes
        ) {
          const copy = Buffer.from(bytes);
          buffered.set(digest, copy);
          if (!moving && copy.length > (largest?.bytes.length ?? 1024 * 1024))
            largest = { digest, bytes: copy };
          bufferedFiles++;
          bufferedBytes += bytes.length;
          privateBytes += bytes.length;
        } else {
          spilled.add(digest);
          await spill(bytes, digest);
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
        let failure: string | undefined;
        for (const batch of fileBatches(buffered.values(), {
          maxFiles: 32,
          sizeOf: (bytes) => bytes.length,
        })) {
          try {
            await mapFileBatch(batch, (bytes) => local.put(bytes));
          } catch (error) {
            // Keep trying later files even when one digest is already corrupt.
            failure ??= String(error);
          }
        }
        if (failure !== undefined) reason += ". Retaining preview bytes failed: " + failure;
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
