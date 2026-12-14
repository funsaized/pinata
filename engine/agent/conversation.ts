import { randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionLaunch } from "./dependencies.ts";
import { CURRENT_SESSION_VERSION, SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  DomainError,
  type ArtifactPort,
  type ArtifactRef,
  type SessionCheckpoint,
} from "../contracts/index.ts";
import { readPiSession, storeConversation } from "../storage/conversation.ts";
import { digestBytes, syncDirectory, writeSynced } from "../storage/io.ts";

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
type ValidationIndex = {
  prefix?: { id: string; ids: Set<string>; size: number; digest: string };
};
const indexes = new WeakMap<object, ValidationIndex | WeakRef<ValidationIndex>>();
// A restore can reuse the last checkpoint's entry IDs. Never keep a session
// or its index alive for a potential follow-up.
const published = new WeakMap<
  ArtifactPort,
  { worker: string; digest: string; index: WeakRef<ValidationIndex> }
>();

function rememberIndex(manager: object, index: ValidationIndex): void {
  if (!index.prefix) return;
  // Keep the same bound on strongly retained prefixes. For larger files
  // the collector can discard the IDs even while the session is open.
  indexes.set(manager, index.prefix.size <= 16 * 1024 * 1024 ? index : new WeakRef(index));
}

// Pi owns the payload grammar. Validate framing/version/identity before asking its
// supported loader to restore bytes; never silently drop malformed JSONL lines.
export function validateConversation(
  bytes: Uint8Array,
  visit?: EntryVisitor,
): { id: string; entries: number } {
  return validateRecords(Buffer.from(bytes), { visit });
}

function validateRecords(
  bytes: Buffer,
  {
    index,
    verified,
    visit,
  }: { index?: ValidationIndex; verified?: ArtifactRef; visit?: EntryVisitor },
): { id: string; entries: number } {
  if (bytes.at(-1) !== 10)
    throw new DomainError("context_unavailable", "Saved Pi conversation has an incomplete record");
  // Take exclusive ownership of the prior IDs. Failed validation must never
  // leave a partially updated set available for a later checkpoint.
  const prior = index?.prefix;
  if (index) index.prefix = undefined;
  const digestAt = (size: number) =>
    verified?.size === size ? verified.digest : digestBytes(bytes.subarray(0, size));
  const prefix =
    prior && prior.size < bytes.length && digestAt(prior.size) === prior.digest ? prior : undefined;
  try {
    const lines = bytes.toString("utf8", prefix?.size ?? 0, bytes.length - 1).split("\n");
    let id = prefix?.id;
    if (!id) {
      const header = headerSchema.parse(JSON.parse(lines[0]));
      if (header.version !== CURRENT_SESSION_VERSION)
        throw new Error(`Unsupported Pi session version ${header.version}`);
      id = header.id;
    }
    const ids = prefix?.ids ?? new Set<string>();
    let last: string | undefined;
    for (let i = prefix ? 0 : 1; i < lines.length; i++) {
      const entry = entrySchema.parse(JSON.parse(lines[i]));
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
    const entries = ids.size;
    // Reparse the final record even when only its last byte changes.
    if (index && last && entries > 128) {
      const size = verified?.size ?? bytes.lastIndexOf(10, bytes.length - 2) + 1;
      ids.delete(last);
      const digest = size === prefix?.size ? prefix.digest : digestAt(size);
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
  const recent = published.get(launch.artifacts);
  const source =
    recent?.worker === launch.worker.id && recent.digest === checkpoint.artifact.digest
      ? recent.index.deref()
      : undefined;
  const { bytes, prefix } = await readPiSession(checkpoint.artifact, launch.artifacts);
  // Move, never share, the set. Another restore or a save on the original
  // manager can race this one. validateRecords checks the prefix bytes again.
  const index: ValidationIndex = { prefix: source?.prefix };
  if (source) source.prefix = undefined;
  const saved = validateRecords(bytes, { index, verified: prefix });
  if (saved.id !== checkpoint.id)
    throw new DomainError(
      "context_unavailable",
      "Saved conversation identity does not match its checkpoint",
    );
  const path = join(directory, `${launch.ref.assignment}-${randomUUID()}.jsonl`);
  await writeSynced(path, bytes, "session-restore");
  await syncDirectory(directory);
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
  const prior = indexes.get(manager);
  const index = (prior instanceof WeakRef ? prior.deref() : prior) ?? {};
  const saved = validateRecords(bytes, { index });
  if (saved.id !== manager.getSessionId())
    throw new DomainError("context_unavailable", "Saved conversation identity changed");
  const artifact = await storeConversation(bytes, { kind: "pi", session: saved.id }, artifacts);
  if (index.prefix) {
    rememberIndex(manager, index);
    published.set(artifacts, { worker, digest: artifact.digest, index: new WeakRef(index) });
  }
  return { id: saved.id, worker, artifact, format: "pi", branch, producerVersion: VERSION };
}
