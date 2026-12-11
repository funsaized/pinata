import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { assignmentKey, surfaceReplySchema, type AssignmentRef } from "../contracts/index.ts";
import { batchMessageType, batchSchema } from "./completion.ts";
import { completionMessageType } from "./notifications.ts";
import { noticeSchema, type ResultCard } from "./receipts.ts";

type Group = ResultCard[];
type Session = ExtensionContext["sessionManager"];

// A custom result may arrive before or after a foreground wait or automatic
// return. Collapse duplicates only when that exact result is already visible.
// An empty group hides the collapsed card. Expanding always shows its evidence.
export function resultGroups(entries: readonly SessionEntry[]): Map<string, Group> {
  const groups = new Map<string, Group>();
  const notices = new Map<string, ResultCard>();
  const launches: AssignmentRef[][] = [];
  for (const entry of entries) {
    if (entry.type === "custom_message" && entry.display) {
      if (entry.customType === batchMessageType) {
        const batch = batchSchema.safeParse(entry.details);
        if (batch.success)
          for (const { ref } of batch.data.results ?? []) groups.set(assignmentKey(ref), []);
      }
      if (entry.customType === completionMessageType) {
        const card = noticeSchema.safeParse(entry.details).data?.result;
        if (card) notices.set(assignmentKey(card.ref), card);
      }
    }
    if (
      entry.type !== "message" ||
      entry.message.role !== "toolResult" ||
      !["pinata_run", "pinata_wait"].includes(entry.message.toolName)
    )
      continue;
    const reply = surfaceReplySchema.safeParse(entry.message.details);
    if (!reply.success || reply.data.status !== "ok") continue;
    const { response } = reply.data;
    if (entry.message.toolName === "pinata_wait" && response.method === "wait") {
      for (const { ref } of response.result.results) groups.set(assignmentKey(ref), []);
    } else if (
      entry.message.toolName === "pinata_run" &&
      response.method === "execute" &&
      response.result.status === "accepted" &&
      response.result.assignments.length > 1
    )
      launches.push(response.result.assignments);
  }
  // Silent launches still have a shared identity in the retained tool receipt.
  for (const launch of launches) {
    const keys = launch.map(assignmentKey);
    if (!keys.every((key) => notices.has(key) || groups.has(key))) continue;
    const remaining = keys.filter((key) => !groups.has(key));
    if (remaining.length < 2) continue;
    const cards = remaining.flatMap((key) => notices.get(key) ?? []);
    for (const key of remaining) groups.set(key, []);
    groups.set(remaining[remaining.length - 1], cards);
  }
  return groups;
}

export function branchGroups(
  session: () => Session | undefined,
): (ref: AssignmentRef) => Group | undefined {
  const branches = new WeakMap<Session, { leaf: string; groups: Map<string, Group> }>();
  return (ref) => {
    const active = session();
    const leaf = active?.getLeafId();
    if (!active || !leaf) return;
    let branch = branches.get(active);
    if (branch?.leaf !== leaf) {
      branch = { leaf, groups: resultGroups(active.getBranch()) };
      branches.set(active, branch);
    }
    return branch.groups.get(assignmentKey(ref));
  };
}
