import { assignmentKey, type Assignment, type AssignmentRef } from "../contracts/index.ts";
import { steerTarget } from "../core/accept.ts";
import { hasQueuedAssignments, nestedWorkerIds, queuedCount } from "../core/indexes.ts";
import type { TreeNode } from "./tree.ts";
import { composerAction } from "./projection.ts";
import type { ScreenRouter } from "./router.ts";

export function inputAction(router: ScreenRouter, ref: AssignmentRef) {
  const action = composerAction(
    router.viewState,
    ref,
    router.connectionAvailable && router.source.capabilities.control,
  );
  if (action === "Continue" && !router.conversation(ref).canContinue) return "Replace";
  if (
    action !== "Inspect" &&
    action !== "History" &&
    router.interruptedCleanup(router.viewState.assignments[assignmentKey(ref)])
  )
    return "Recover";
  return action;
}
export function availableCommand(router: ScreenRouter, ref: AssignmentRef, name: string): boolean {
  const state = router.viewState;
  const control = router.connectionAvailable && router.source.capabilities.control;
  switch (name) {
    case "inspect":
      return Boolean(state.results[assignmentKey(ref)]);
    case "more":
      return Boolean(router.conversation(ref).page?.cursor);
    case "reconnect":
      return Boolean(router.source.reconnect);
    case "latest":
      return ref.assignment !== state.latest[ref.worker];
    case "recover":
      return control && router.source.capabilities.recover;
    case "steer":
      return inputAction(router, ref) === "Steer";
    case "follow-up": {
      const action = inputAction(router, ref);
      return (
        action === "Follow up" ||
        (action === "Steer" && ref.assignment === state.latest[ref.worker])
      );
    }
    case "continue":
      return inputAction(router, ref) === "Continue";
    case "stop-assignment":
      return control && state.assignments[assignmentKey(ref)].execution.phase !== "ended";
    case "stop":
      return control && Boolean(steerTarget(state, ref.worker));
    case "stop-run":
      return (
        control &&
        (hasQueuedAssignments(state) ||
          router.unfinishedAssignments().some((row) => row.execution.phase !== "ended"))
      );
    case "replace":
    case "background":
      return control;
    default:
      return true;
  }
}

// Rows change on admissions, execution updates and snapshots.
// A filter, search or collapsed branch also changes the visible tree.
const descriptions = new WeakMap<readonly Assignment[], WeakMap<readonly TreeNode[], string>>();

export function fleetStopScope(router: ScreenRouter): string {
  const state = router.viewState;
  const rows = router.unfinishedAssignments();
  const visible = router.visibleFleet();
  let byTree = descriptions.get(rows);
  const previous = byTree?.get(visible);
  if (previous) return previous;
  if (!byTree) {
    byTree = new WeakMap();
    descriptions.set(rows, byTree);
  }
  const queued = queuedCount(state);
  let total = rows.length;
  let workerCount = total;
  let hidden = workerCount - visible.length;
  let children = 0;
  // With a single pending assignment per worker, a flat tree
  // already tells us how many of those workers are visible.
  if (
    total !== router.assignmentCount ||
    nestedWorkerIds(state).length > 0 ||
    rows.some((row) => row.ref.assignment !== 1 || row.execution.phase === "ended")
  ) {
    const workers = new Set<string>();
    for (const row of rows) {
      // Unconfirmed cleanup still occupies a slot after execution ends.
      if (row.execution.phase === "ended") {
        total--;
        continue;
      }
      const worker = row.ref.worker;
      if (state.workers[worker].parentAssignment && !workers.has(worker)) children++;
      workers.add(worker);
    }
    workerCount = workers.size;
    for (const node of visible) workers.delete(node.assignment.ref.worker);
    hidden = workers.size;
  }
  const description = `${workerCount} workers (${children} child, ${hidden} hidden), ${total} assignments (${queued} queued). Includes all branches and filters.`;
  byTree.set(visible, description);
  return description;
}
