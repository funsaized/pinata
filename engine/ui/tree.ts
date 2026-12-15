import {
  assignmentKey,
  type Assignment,
  type AssignmentRef,
  type CoreState,
} from "../contracts/index.ts";
import { nestedWorkerIds } from "../core/indexes.ts";
import { readinessFor } from "../core/readiness.ts";
import { assignments, isFinished, needsAttention } from "./projection.ts";
import type { Paint } from "./palette.ts";
import type { CompletionRows } from "./completion.ts";

export function restingMarker(assignment: Assignment, ascii: boolean, state?: CoreState): string {
  const { execution } = assignment;
  if (execution.phase === "queued") {
    if (state && readinessFor(state, assignmentKey(assignment.ref)) === "dependency")
      return ascii ? "=" : "◇";
    return ascii ? "o" : "○";
  }
  if (execution.phase !== "ended") return ascii ? "*" : "●";
  if (execution.cleanup === "unconfirmed") return "!";
  switch (execution.reason) {
    case "completed":
      return ascii ? "+" : "✓";
    case "failed":
      return ascii ? "x" : "×";
    case "cancelled":
      return ascii ? "-" : "−";
    case "interrupted":
      return "!";
  }
}

export const activityStepMs = 80;

export function activityMouth(frame: number): string {
  return frame % 3 === 1 ? "c" : "C";
}

export function paintActivity(track: string, paint: Paint): string {
  const head = track.search(/[cC]/);
  if (head < 0) return paint("marker.muted", track);
  return (
    paint("marker.muted", track.slice(0, head)) +
    paint("marker.accent.cyan", track[head]) +
    paint("marker.muted", track.slice(head + 1))
  );
}

export function activityIndicator(
  motion: "full" | "reduced" | "off",
  now: number,
  prefix = "",
  row = 0,
  cycle = row + Math.min(prefix.length, 3) + 5,
  ascii = true,
): string {
  const pellet = ascii ? "o" : "·";
  const rail = ascii ? "-" : "─";
  const branch = prefix.replace(/[-─] $/, rail + rail) + rail.repeat(5);
  if (motion !== "full") return branch;
  const frame = Math.floor(now / activityStepMs);
  const position = (Math.floor(frame / 3) % cycle) - row;
  return Array.from(branch, (character, column) => {
    if (character === " ") return character;
    // Indentation does not add empty travel frames before a connected branch.
    const distance = column - Math.max(0, prefix.length - 3);
    if (distance < 0) return character;
    if (position === distance) return activityMouth(frame);
    if (position < distance) return column % 2 === 0 ? pellet : " ";
    if (character !== rail) return character;
    if (ascii) return distance % 2 === 0 ? "-" : " ";
    return "╌";
  }).join("");
}

export type TreeNode = {
  assignment: Assignment;
  prefix: string;
  continuation: string;
  hasChildren: boolean;
};

// Nest only under the recorded parent assignment. Dependencies and repeated
// assignments are separate branches, never inferred parent/child relationships.
export function assignmentTree(
  state: CoreState,
  options: {
    ascii?: boolean;
    selected?: AssignmentRef;
    queued?: boolean;
    finished?: boolean;
    activeOnly?: boolean;
    attention?: boolean;
    limit?: number;
    trailing?: boolean;
    include?: ReadonlySet<string>;
    completing?: CompletionRows;
    rows?: readonly Assignment[];
  } = {},
): TreeNode[] {
  const all = options.rows ?? assignments(state);
  const selected = options.selected ? assignmentKey(options.selected) : undefined;
  let chosen = all.filter((assignment) => {
    if (options.completing?.has(assignmentKey(assignment.ref))) return true;
    if (options.include) return options.include.has(assignmentKey(assignment.ref));
    const phase = assignment.execution.phase;
    if (options.finished === false && isFinished(assignment)) return false;
    if (selected && assignmentKey(assignment.ref) === selected) return true;
    if (options.activeOnly)
      return (
        (phase !== "queued" && phase !== "ended") ||
        Boolean(options.attention && needsAttention(state, assignment))
      );
    return options.queued || phase !== "queued";
  });

  if (options.rows) chosen.sort((a, b) => a.sequence - b.sequence);
  if (options.limit) {
    let remaining = options.limit - (options.completing?.size ?? 0);
    chosen = options.completing?.size
      ? chosen.filter(
          (assignment) => options.completing?.has(assignmentKey(assignment.ref)) || remaining-- > 0,
        )
      : chosen.slice(0, options.limit);
  }
  return buildTree(state, chosen, options);
}
// Both callers supply unique rows in sequence order. A filter may omit
// parents, but the path back to the first matching child must remain visible.
export function buildTree(
  state: CoreState,
  chosen: Assignment[],
  options: { ascii?: boolean; trailing?: boolean },
): TreeNode[] {
  const branch = options.ascii ? "|- " : "├─ ";
  const corner = options.ascii ? "`- " : "└─ ";
  const rail = options.ascii ? "|  " : "│  ";
  const isLastRoot = (index: number, count: number) => index === count - 1 && !options.trailing;
  function parentOf(assignment: Assignment): Assignment | undefined {
    const ref = state.workers[assignment.ref.worker]?.parentAssignment;
    return ref && state.assignments[assignmentKey(ref)];
  }
  // A long list of roots is common in Fleet. Keep short widget
  // projections cheap even on a snapshot without an index.
  if ((chosen.length > 128 && !nestedWorkerIds(state).length) || !chosen.some(parentOf)) {
    return chosen.map((assignment, index) => {
      const last = isLastRoot(index, chosen.length);
      return {
        assignment,
        prefix: last ? corner : branch,
        continuation: last ? "   " : rail,
        hasChildren: false,
      };
    });
  }

  // Set iteration also visits inserted ancestors. Walk each path once,
  // including when many siblings share the same missing parents.
  const members = new Set(chosen);
  for (const assignment of members) {
    const parent = parentOf(assignment);
    if (parent) members.add(parent);
  }
  const ordered =
    members.size === chosen.length ? chosen : [...members].sort((a, b) => a.sequence - b.sequence);
  const children = new Map<Assignment, Assignment[]>();
  const roots: Assignment[] = [];
  for (const assignment of ordered) {
    const parent = parentOf(assignment);
    if (!parent || parent === assignment) {
      roots.push(assignment);
      continue;
    }
    const siblings = children.get(parent) ?? [];
    siblings.push(assignment);
    children.set(parent, siblings);
  }
  const result: TreeNode[] = [];
  const stack = roots
    .map((assignment, index) => ({
      assignment,
      ancestors: "",
      last: isLastRoot(index, roots.length),
    }))
    .reverse();
  const seen = new Set<Assignment>();
  while (stack.length) {
    const entry = stack.pop();
    if (!entry) continue;
    if (seen.has(entry.assignment)) continue;
    seen.add(entry.assignment);
    const descendants = children.get(entry.assignment) ?? [];
    const continuation = entry.ancestors + (entry.last ? "   " : rail);
    result.push({
      assignment: entry.assignment,
      prefix: entry.ancestors + (entry.last ? corner : branch),
      continuation,
      hasChildren: descendants.length > 0,
    });
    for (let index = descendants.length - 1; index >= 0; index--)
      stack.push({
        assignment: descendants[index],
        ancestors: continuation,
        last: index === descendants.length - 1,
      });
  }
  return result;
}
