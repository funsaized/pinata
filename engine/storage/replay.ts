import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { digestValue } from "../contracts/digest.ts";
import type { CoreState } from "../contracts/lifecycle.ts";
import { checkpointSchema, journalFrameSchema, type JournalFrame } from "../contracts/storage.ts";
import { replayForOwner } from "../core/state.ts";
import { checkpointCursor, matchesCheckpoint } from "./checkpoint.ts";
import { verifyArtifact } from "./journal.ts";

// A partially replayed state belongs to this reader until the last step.
export async function finishReplay<T>(steps: Generator<void, T>, sliceMs = 2): Promise<T> {
  for (;;) {
    const until = performance.now() + sliceMs;
    do {
      const next = steps.next();
      if (next.done) return next.value;
    } while (performance.now() < until);
    await setImmediate();
  }
}

function compareSnapshot(saved: unknown, expected: unknown): void {
  if (!isDeepStrictEqual(saved, expected) && digestValue(saved) !== digestValue(expected))
    throw new Error("Checkpoint state does not match journal");
}

export type VerifiedCheckpoint = {
  state: CoreState;
  file?: { revision: number; size: number; digest: string };
};

export async function verifyCheckpoint(
  directory: string,
  run: string,
  frames: readonly JournalFrame[],
  bytes: Buffer,
): Promise<VerifiedCheckpoint | undefined> {
  // Always replay the authoritative journal. For large current-format
  // projections, prove an exact match without allocating a second state.
  let expected: CoreState | undefined;
  const cursor = checkpointCursor(bytes, frames);
  if (cursor) {
    try {
      expected = await finishReplay(replayForOwner(run, frames, { through: cursor.revision }));
      // Remember only the digest of a complete match at the tip. It can
      // save encoding the same file on close if the owner never wrote.
      const fingerprint =
        process.platform === "linux" && cursor.revision === frames.length
          ? createHash("sha256")
          : undefined;
      if (await finishReplay(matchesCheckpoint(bytes, cursor, expected, fingerprint))) {
        const file = fingerprint && {
          revision: cursor.revision,
          size: bytes.length,
          digest: fingerprint.digest("hex"),
        };
        return { state: expected, file };
      }
    } catch {
      // Let the full decoder distinguish a bad projection from a bad
      // journal and report the same failure as for other v1 encodings.
    }
  }
  const checkpoint = checkpointSchema.parse(JSON.parse(bytes.toString("utf8")));
  const digest = checkpoint.revision ? frames[checkpoint.revision - 1]?.digest : "";
  if (checkpoint.digest !== digest) throw new Error("Checkpoint does not match the journal chain");
  if (checkpoint.projection === "core") {
    if (!checkpoint.snapshot) throw new Error("Checkpoint projection is missing its snapshot");
    if (expected?.revision !== checkpoint.revision)
      expected = await finishReplay(replayForOwner(run, frames, { through: checkpoint.revision }));
    compareSnapshot(checkpoint.snapshot, expected);
    return { state: expected };
  }
  if (checkpoint.state) {
    const snapshot = await verifyArtifact(directory, checkpoint.state);
    const saved = journalFrameSchema.array().parse(JSON.parse(snapshot.toString("utf8")));
    compareSnapshot(saved, frames.slice(0, checkpoint.revision));
  }
  return undefined;
}
