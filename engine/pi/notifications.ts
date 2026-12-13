import { open, readFile } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  reportedResultSchema,
  canonicalJson,
  type ArtifactPort,
  type CoreState,
} from "../contracts/index.ts";
import { type NotificationPort } from "../runtime/delivery.ts";
import { storeConversation } from "../storage/conversation.ts";
import { validateConversation } from "../agent/conversation.ts";
import { isMissing } from "../storage/io.ts";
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

export function noticeId(entry: SessionEntry): string | undefined {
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

async function savedNotice(context: ExtensionContext, id: string): Promise<boolean> {
  const path = context.sessionManager.getSessionFile();
  if (!path || !context.sessionManager.getEntries().some((entry) => noticeId(entry) === id))
    return false;
  try {
    const file = await open(path, process.platform === "win32" ? "r+" : "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    const bytes = await readFile(path);
    if (validateConversation(bytes).id !== context.sessionManager.getSessionId()) return false;
    return bytes
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .some((line) => {
        const entry: unknown = JSON.parse(line);
        return Boolean(
          entry &&
          typeof entry === "object" &&
          "type" in entry &&
          entry.type === "custom_message" &&
          "customType" in entry &&
          (entry.customType === completionMessageType || entry.customType === workerMessageType) &&
          "details" in entry &&
          entry.details &&
          typeof entry.details === "object" &&
          "id" in entry.details &&
          entry.details.id === id,
        );
      });
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export function piNotifications(
  pi: ExtensionAPI,
  context: () => ExtensionContext | undefined,
): NotificationPort {
  const pending = new Set<string>();
  return {
    deduplicates: true,
    async deliver(notice, { artifacts, signal }) {
      signal.throwIfAborted();
      const parent = context();
      if (!parent) return { status: "undelivered" };
      const key = `${parent.sessionManager.getSessionId()}/${notice.id}`;
      if (await savedNotice(parent, notice.id)) {
        pending.delete(key);
        return { status: "delivered" };
      }
      if (!pending.has(key)) {
        pending.add(key);
        try {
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
            if (worktree)
              evidence.push("Current worktree · " + worktree.path, "Base · " + worktree.base);
            if (execution.phase === "ended") evidence.push("Cleanup · " + execution.cleanup);
            evidence.push(
              ...(finalizationErrors ?? []),
              "Result artifact · " + notice.artifact.digest,
            );
          }
          signal.throwIfAborted();
          pi.sendMessage(
            {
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
            },
            { triggerTurn: false },
          );
        } catch (error) {
          pending.delete(key);
          throw error;
        }
      }
      // Pi may have queued the message while its parent streams. Only the saved
      // custom entry acknowledges delivery; queueing alone remains uncertain.
      return { status: (await savedNotice(parent, notice.id)) ? "delivered" : "undelivered" };
    },
  };
}

export async function parentBranchArtifact(
  context: ExtensionContext,
  artifacts: ArtifactPort,
): Promise<{
  branch: string;
  id: string;
  artifact: Awaited<ReturnType<ArtifactPort["put"]>>;
}> {
  const branch = context.sessionManager.getLeafId();
  if (!branch) throw new Error("The parent has no saved conversation branch yet");
  const bytes = Buffer.from(
    [context.sessionManager.getHeader(), ...context.sessionManager.getEntries()]
      .map((entry) => canonicalJson(entry))
      .join("\n") + "\n",
  );
  const saved = validateConversation(bytes);
  return {
    id: saved.id,
    branch,
    artifact: await storeConversation(bytes, { kind: "pi", session: saved.id }, artifacts),
  };
}
