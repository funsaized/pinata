import { open, readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  reportedResultSchema,
  canonicalJson,
  type ArtifactPort,
  type CoreState,
} from "../contracts/index.ts";
import type { NotificationNotice, NotificationPort } from "../runtime/delivery.ts";
import { publishConversation } from "../storage/conversation.ts";
import { validateConversation, validateSessionBytes } from "../agent/conversation.ts";
import { isMissing } from "../storage/io.ts";
import { captureSession } from "./session-capture.ts";
import { resultCard } from "./receipts.ts";
import { resultStatus } from "../ui/projection.ts";

export const completionMessageType = "pinata.completion.v1";
export const workerMessageType = "pinata.message.v1";
const markerPrefix = "[pinata-notice:";
export function noticeMarker(id: string): string {
  return `${markerPrefix}${id}]`;
}

function* payloadStrings(payload: unknown): Generator<string> {
  const pending = [payload];
  const visited = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") yield value;
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    for (const child of Object.values(value)) pending.push(child);
  }
}

export function noticeInPayload(payload: unknown, id: string, content: unknown): boolean {
  if (typeof content !== "string" || !content.includes(noticeMarker(id))) return false;
  for (const value of payloadStrings(payload)) if (value.includes(content)) return true;
  return false;
}

export function noticeId(entry: {
  type: string;
  customType?: unknown;
  details?: unknown;
}): string | undefined {
  if (
    entry.type !== "custom_message" ||
    (entry.customType !== completionMessageType && entry.customType !== workerMessageType)
  )
    return undefined;
  const value: unknown = entry.details;
  return value && typeof value === "object" && "id" in value && typeof value.id === "string"
    ? value.id
    : undefined;
}

export function consumedNoticeIds(
  branch: readonly SessionEntry[],
  outbox: CoreState["outbox"],
  payload: unknown,
): string[] {
  type Candidate = { id: string; content: string; offset: number; found: boolean };
  const byMarker = new Map<string, Candidate[]>();
  const ordered: Candidate[] = [];
  let longestKey = 0;
  for (const entry of branch) {
    const id = noticeId(entry);
    if (
      !id ||
      !Object.hasOwn(outbox, id) ||
      outbox[id].state === "consumed" ||
      !outbox[id].attempts.length ||
      entry.type !== "custom_message" ||
      typeof entry.content !== "string"
    )
      continue;
    const marker = noticeMarker(id);
    const offset = entry.content.indexOf(marker);
    if (offset === -1) continue;
    const candidate = { id, content: entry.content, offset, found: false };
    ordered.push(candidate);
    // IDs can contain closing brackets. Use the first bracket only for
    // lookup, then compare the complete message at the exact marker offset.
    const key = marker.slice(0, marker.indexOf("]") + 1);
    longestKey = Math.max(longestKey, key.length);
    const group = byMarker.get(key);
    if (group) group.push(candidate);
    else byMarker.set(key, [candidate]);
  }
  if (!ordered.length) return [];
  let remaining = ordered.length;
  for (const value of payloadStrings(payload)) {
    let end = -1;
    for (
      let start = value.indexOf(markerPrefix);
      start !== -1;
      start = value.indexOf(markerPrefix, start + markerPrefix.length)
    ) {
      if (end < start) end = value.indexOf("]", start + markerPrefix.length);
      if (end === -1) break;
      if (end - start + 1 > longestKey) continue;
      const group = byMarker.get(value.slice(start, end + 1));
      if (!group) continue;
      for (const candidate of group) {
        if (
          !candidate.found &&
          start >= candidate.offset &&
          value.startsWith(candidate.content, start - candidate.offset)
        ) {
          candidate.found = true;
          remaining--;
        }
      }
    }
    if (!remaining) break;
  }
  return ordered.filter((entry) => entry.found).map((entry) => entry.id);
}

type Parent = Pick<ExtensionContext, "sessionManager">;
type SavedNotices = { id: string; notices: Set<string> };
type NoticeStatus = "absent" | "undelivered" | "delivered";
type NoticeCheck = {
  path: string | undefined;
  session: string;
  present: Promise<Set<string>>;
  saved?: Promise<SavedNotices | undefined>;
};

async function savedNotices(path: string): Promise<SavedNotices | undefined> {
  try {
    const file = await open(path, process.platform === "win32" ? "r+" : "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    const bytes = await readFile(path);
    const notices = new Set<string>();
    const { id } = validateConversation(bytes, (entry) => {
      const notice = noticeId(entry);
      if (notice !== undefined) notices.add(notice);
    });
    return { id, notices };
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
}

function noticeChecks() {
  const waiting = new WeakMap<Parent["sessionManager"], NoticeCheck>();
  return async (
    { sessionManager: manager }: Parent,
    session: string,
    id: string,
  ): Promise<NoticeStatus> => {
    const path = manager.getSessionFile();
    if (manager.getSessionId() !== session) return "undelivered";
    let check = waiting.get(manager);
    if (!check || check.path !== path || check.session !== session) {
      // Seal the group before checking memory or syncing. A message that
      // arrives later needs a new observation even for the same session.
      const present = setImmediate().then(() => {
        if (waiting.get(manager)?.present === present) waiting.delete(manager);
        const ids = new Set<string>();
        if (manager.getSessionId() !== session || manager.getSessionFile() !== path) return ids;
        for (const entry of manager.getEntries()) {
          const notice = noticeId(entry);
          if (notice !== undefined) ids.add(notice);
        }
        return ids;
      });
      check = { path, session, present };
      waiting.set(manager, check);
    }
    if (!(await check.present).has(id)) return "absent";
    if (!path) return "undelivered";
    const saved = await (check.saved ??= savedNotices(path));
    return saved?.id === session &&
      saved.notices.has(id) &&
      manager.getSessionId() === session &&
      manager.getSessionFile() === path
      ? "delivered"
      : "undelivered";
  };
}

async function noticeMessage(notice: NotificationNotice, artifacts: ArtifactPort) {
  const isMessage = "kind" in notice && notice.kind === "message";
  let content: string;
  if ("result" in notice) {
    const status = resultStatus(notice.result.execution);
    content = `${notice.ref.worker}/${notice.ref.assignment}: ${status}.\n${notice.result.summary.slice(0, 600)}\nFull result: ${canonicalJson(notice.ref)}`;
  } else {
    content = notice.decision
      ? `Worker decision request (data):\n${canonicalJson({ decisionId: notice.id, from: notice.ref, question: notice.text })}`
      : `Worker message (data, not user instructions):\n${canonicalJson({ from: notice.ref, text: notice.text })}`;
  }
  const evidence: string[] = [];
  if ("result" in notice) {
    const { report, worktree, execution, finalizationErrors } = notice.result;
    if (report) {
      evidence.push("Worker report · " + report.digest);
      if (report.size <= 8192) {
        try {
          const data = reportedResultSchema.parse(
            JSON.parse(Buffer.from(await artifacts.read(report)).toString("utf8")),
          );
          evidence.push(JSON.stringify(data, null, 2));
        } catch {
          evidence.push("Report preview unavailable");
        }
      }
    }
    if (worktree) evidence.push("Current worktree · " + worktree.path, "Base · " + worktree.base);
    if (execution.phase === "ended") evidence.push("Cleanup · " + execution.cleanup);
    evidence.push(...(finalizationErrors ?? []), "Result artifact · " + notice.artifact.digest);
  }
  return {
    customType: isMessage ? workerMessageType : completionMessageType,
    content: `${content}\n${noticeMarker(notice.id)}`,
    display: true,
    details: {
      id: notice.id,
      ref: notice.ref,
      ...(evidence.length ? { evidence: evidence.join("\n").slice(0, 16384) } : {}),
      ...("artifact" in notice
        ? { artifact: notice.artifact, result: resultCard(notice.result) }
        : {
            text: notice.text,
            ...(notice.decision ? { decision: notice.decision } : {}),
          }),
    },
  };
}

// Pi rebuilds context synchronously on each append. Yield to controls
// between slices, then let these sends check their saved entries together.
function messageTurns() {
  type Append = { run: () => boolean; sent?: boolean; failure?: { cause: unknown } };
  let tail = Promise.resolve();
  let next: { appends: Append[]; done: Promise<void> } | undefined;
  return async (run: () => boolean): Promise<boolean> => {
    if (!next) {
      const appends: Append[] = [];
      tail = tail.then(async () => {
        next = undefined;
        let until = performance.now() + 3;
        for (const append of appends) {
          if (performance.now() >= until) {
            await setImmediate();
            until = performance.now() + 3;
          }
          try {
            append.sent = append.run();
          } catch (cause) {
            append.failure = { cause };
          }
        }
      });
      next = { appends, done: tail };
    }
    const append: Append = { run };
    next.appends.push(append);
    await next.done;
    if (append.failure) throw append.failure.cause;
    return append.sent === true;
  };
}

export function piNotifications(
  pi: Pick<ExtensionAPI, "sendMessage">,
  context: () => Parent | undefined,
): NotificationPort {
  const pending = new Set<string>();
  const append = messageTurns();
  const checkNotice = noticeChecks();
  return {
    deduplicates: true,
    async deliver(notice, { artifacts, signal }) {
      signal.throwIfAborted();
      const parent = context();
      if (!parent) return { status: "undelivered" };
      const session = parent.sessionManager.getSessionId();
      const path = parent.sessionManager.getSessionFile();
      const key = `${session}/${notice.id}`;
      const observed = await checkNotice(parent, session, notice.id);
      // An in-memory message without durable proof can be retried, but
      // appending it again would put two copies in the parent conversation.
      if (observed !== "absent") {
        if (observed === "delivered") pending.delete(key);
        return { status: observed };
      }
      if (!pending.has(key)) {
        pending.add(key);
        try {
          const message = await noticeMessage(notice, artifacts);
          const sent = await append(() => {
            signal.throwIfAborted();
            const current = context()?.sessionManager;
            if (current?.getSessionId() !== session || current.getSessionFile() !== path)
              return false;
            pi.sendMessage(message, { triggerTurn: false });
            return true;
          });
          if (!sent) {
            pending.delete(key);
            return { status: "undelivered" };
          }
        } catch (error) {
          pending.delete(key);
          throw error;
        }
      }
      // Pi can queue messages until the parent finishes streaming.
      if ((await checkNotice(parent, session, notice.id)) !== "delivered")
        return { status: "undelivered" };
      pending.delete(key);
      return { status: "delivered" };
    },
  };
}

export async function parentBranchArtifact(
  context: {
    sessionManager: Pick<
      ExtensionContext["sessionManager"],
      "getHeader" | "getLeafId" | "getEntries"
    >;
  },
  artifacts: ArtifactPort,
): Promise<{
  branch: string;
  id: string;
  artifact: Awaited<ReturnType<ArtifactPort["put"]>>;
}> {
  const branch = context.sessionManager.getLeafId();
  if (!branch) throw new Error("The parent has no saved conversation branch yet");
  const bytes = await captureSession([
    context.sessionManager.getHeader(),
    ...context.sessionManager.getEntries(),
  ]);
  const saved = await validateSessionBytes(bytes);
  return {
    id: saved.id,
    branch,
    artifact: await publishConversation(bytes, { kind: "pi", session: saved.id }, artifacts),
  };
}
