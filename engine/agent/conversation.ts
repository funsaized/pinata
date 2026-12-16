import { createHash, randomUUID, type Hash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { SessionLaunch } from "./dependencies.ts";
import { CURRENT_SESSION_VERSION, SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  DomainError,
  type ArtifactPort,
  type ArtifactRef,
  type SessionCheckpoint,
} from "../contracts/index.ts";
import { readPiSession, publishConversation } from "../storage/conversation.ts";
import { SerialQueue } from "../storage/serial-queue.ts";
import { finishReplay } from "../storage/replay.ts";
import {
  checkpointIndex,
  rememberIndex,
  restoreIndex,
  type ValidationIndex,
} from "./session-index.ts";
import { syncDirectory, writeSynced } from "../storage/io.ts";

const entryTypes = new Set([
  "message",
  "thinking_level_change",
  "model_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "label",
  "session_info",
  "custom_message",
  "context_edit",
]);
const headerSchema = z.looseObject({
  type: z.literal("session"),
  version: z.number().int(),
  id: z.string().min(1),
  cwd: z.string(),
  timestamp: z.string(),
});
const entrySchema = z.looseObject({
  type: z.string(),
  id: z.string().min(1),
  parentId: z.string().nullable(),
  timestamp: z.string(),
});

type EntryVisitor = (entry: z.infer<typeof entrySchema>) => void;

// Pi owns the payload grammar. Validate framing, version and identity before
// using its loader. A malformed JSONL record must never be silently dropped.
export function validateConversation(
  bytes: Uint8Array,
  visit?: EntryVisitor,
): { id: string; entries: number } {
  const steps = validateRecords(Buffer.from(bytes), { visit });
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

// Only for a private buffer that cannot change while validating it.
export function validateSessionBytes(
  bytes: Buffer,
  visit?: EntryVisitor,
): Promise<{ id: string; entries: number }> {
  return finishReplay(validateRecords(bytes, { visit }));
}

// All three digests refer to one private read. An append can extend the
// previous prefix through the new prefix and then the complete file.
// An edit can also move the final record backwards.
function sessionHashes(bytes: Buffer, verified?: ArtifactRef) {
  let hash: Hash | undefined;
  let offset = 0;
  return function* digestAt(size: number): Generator<void, string> {
    if (verified?.size === size) return verified.digest;
    if (!hash || size < offset) {
      hash = createHash("sha256");
      offset = 0;
    }
    const block = 512 * 1024;
    while (offset < size) {
      const end = Math.min(offset + block, size);
      hash.update(bytes.subarray(offset, end));
      offset = end;
      if (end < size) yield;
    }
    return hash.copy().digest("hex");
  };
}

function* validateRecords(
  bytes: Buffer,
  {
    index,
    verified,
    digestAt = sessionHashes(bytes, verified),
    visit,
  }: {
    index?: ValidationIndex;
    verified?: ArtifactRef;
    digestAt?: ReturnType<typeof sessionHashes>;
    visit?: EntryVisitor;
  },
): Generator<void, { id: string; entries: number }> {
  if (bytes.at(-1) !== 10)
    throw new DomainError("context_unavailable", "Saved Pi conversation has an incomplete record");
  const prior = index?.prefix;
  if (index) index.prefix = undefined;
  const prefix =
    prior && prior.size < bytes.length && (yield* digestAt(prior.size)) === prior.digest
      ? prior
      : undefined;
  try {
    let start = prefix?.size ?? bytes.indexOf(10) + 1;
    let id = prefix?.id;
    if (!id) {
      const header = headerSchema.parse(JSON.parse(bytes.toString("utf8", 0, start - 1)));
      if (header.version !== CURRENT_SESSION_VERSION)
        throw new Error(`Unsupported Pi session version ${header.version}`);
      id = header.id;
    }
    const ids = prefix?.ids ?? new Set<string>();
    let last: string | undefined;
    // Stop only on a record boundary. A single long record stays intact.
    while (start < bytes.length) {
      const end = bytes.indexOf(10, Math.min(bytes.length - 1, start + 256 * 1024));
      for (const line of bytes.toString("utf8", start, end).split("\n")) {
        const entry = entrySchema.parse(JSON.parse(line));
        if (
          !entryTypes.has(entry.type) ||
          ids.has(entry.id) ||
          (entry.parentId !== null && !ids.has(entry.parentId))
        )
          throw new Error("Unknown entry, duplicate ID or broken session branch");
        ids.add(entry.id);
        last = entry.id;
        visit?.(entry);
      }
      start = end + 1;
      if (start < bytes.length) yield;
    }
    const entries = ids.size;
    // Reparse the final record even when only its last byte changes.
    if (index && last && entries > 128) {
      const size = verified?.size ?? bytes.lastIndexOf(10, bytes.length - 2) + 1;
      ids.delete(last);
      const digest = size === prefix?.size ? prefix.digest : yield* digestAt(size);
      index.prefix = { id, ids, size, digest };
    }
    return { id, entries };
  } catch (cause) {
    throw new DomainError(
      "context_unavailable",
      `Saved Pi conversation cannot be restored: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

// SessionManager.open parses the entire file synchronously. Give input
// a turn between large parses, including when many reads finish together.
// Only schedule the yield here. Each worker opens its own private file.
const restoreTurns = new SerialQueue();

export async function openConversation(launch: SessionLaunch): Promise<SessionManager> {
  const directory = join(launch.storeDirectory, "sessions", launch.worker.id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!launch.continuation) {
    if (launch.ref.assignment > 1)
      throw new DomainError(
        "context_unavailable",
        "This follow-up has no saved conversation; restore its checkpoint or create a replacement worker",
      );
    return SessionManager.create(launch.cwd, directory);
  }
  const checkpoint = launch.continuation;
  if (checkpoint.format !== "pi" || checkpoint.worker !== launch.worker.id)
    throw new DomainError(
      "context_unavailable",
      "The saved conversation belongs to a different worker or backend format",
    );
  const verified = await readPiSession(checkpoint.artifact, launch.artifacts);
  const { bytes, prefix } = verified;
  const index = restoreIndex(launch.artifacts, checkpoint, verified);
  // The prefix omits the last entry so later saves can still edit it.
  // Only an exact whole-file match accounts for that entry too.
  const saved = index.proof
    ? { id: index.proof.id, entries: index.proof.count + 1 }
    : await finishReplay(validateRecords(bytes, { index, verified: prefix }));
  if (saved.id !== checkpoint.id)
    throw new DomainError(
      "context_unavailable",
      "Saved conversation identity does not match its checkpoint",
    );
  const path = join(directory, `${launch.ref.assignment}-${randomUUID()}.jsonl`);
  await writeSynced(path, bytes, "session-restore");
  await syncDirectory(directory);
  if (saved.entries >= 512 || bytes.length >= 1024 * 1024)
    await restoreTurns.run(() => setImmediate());
  const manager = SessionManager.open(path, directory, launch.cwd);
  if (manager.getEntryCount() !== saved.entries || !manager.getEntry(checkpoint.branch))
    throw new DomainError(
      "context_unavailable",
      "Saved conversation entries or branch checkpoint are unavailable",
    );
  manager.branch(checkpoint.branch);
  rememberIndex(manager, index);
  return manager;
}

export async function checkpointConversation(
  manager: Pick<SessionManager, "getSessionFile" | "getLeafId" | "getSessionId">,
  worker: string,
  artifacts: ArtifactPort,
): Promise<SessionCheckpoint> {
  const path = manager.getSessionFile();
  const branch = manager.getLeafId();
  if (!path || !branch)
    throw new DomainError(
      "context_unavailable",
      "The worker has not saved a conversation checkpoint",
    );
  const file = await open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
  const bytes = await readFile(path);
  const index = await finishReplay(checkpointIndex(manager));
  const digestAt = sessionHashes(bytes);
  const saved = await finishReplay(validateRecords(bytes, { index, digestAt }));
  if (saved.id !== manager.getSessionId())
    throw new DomainError("context_unavailable", "Saved conversation identity changed");
  const digest = index.prefix ? await finishReplay(digestAt(bytes.length)) : undefined;
  const artifact = await publishConversation(
    bytes,
    { kind: "pi", session: saved.id },
    artifacts,
    digest,
  );
  rememberIndex(manager, index, {
    artifacts,
    worker,
    digest: artifact.digest,
    content: digest ? { digest, size: bytes.length } : undefined,
  });
  return { id: saved.id, worker, artifact, format: "pi", branch, producerVersion: VERSION };
}
