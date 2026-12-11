import { assignmentKey, type AssignmentRef } from "../contracts/index.ts";
import { composerAction } from "./projection.ts";
import type { ScreenRouter } from "./router.ts";

export function inputAction(router: ScreenRouter, ref: AssignmentRef) {
  return composerAction(
    router.state,
    ref,
    router.connectionAvailable && router.source.capabilities.control,
  );
}
export function availableCommand(router: ScreenRouter, ref: AssignmentRef, name: string): boolean {
  const control = router.connectionAvailable && router.source.capabilities.control;
  const action = inputAction(router, ref);
  switch (name) {
    case "inspect":
      return Boolean(router.state.results[assignmentKey(ref)]);
    case "more":
      return Boolean(router.conversation(ref).page?.cursor);
    case "reconnect":
      return Boolean(router.source.reconnect);
    case "latest":
      return ref.assignment !== router.state.latest[ref.worker];
    case "recover":
      return control && router.source.capabilities.recover;
    case "steer":
      return action === "Steer";
    case "follow-up":
      return (
        action === "Follow up" ||
        (action === "Steer" && ref.assignment === router.state.latest[ref.worker])
      );
    case "continue":
      return action === "Continue";
    case "stop-assignment":
      return control && router.state.assignments[assignmentKey(ref)].execution.phase !== "ended";
    case "stop":
      return (
        control &&
        Object.values(router.state.assignments).some(
          (a) => a.ref.worker === ref.worker && a.execution.phase !== "ended",
        )
      );
    case "stop-run":
      return (
        control &&
        Object.values(router.state.assignments).some((a) => a.execution.phase !== "ended")
      );
    case "replace":
    case "background":
      return control;
    default:
      return true;
  }
}

export function fleetStopScope(router: ScreenRouter): string {
  const visible = new Set(router.fleetAssignments().map((a) => a.ref.worker));
  const pending = Object.values(router.state.assignments).filter(
    (a) => a.execution.phase !== "ended",
  );
  const workers = new Set(pending.map((a) => a.ref.worker));
  const queued = pending.filter((a) => a.execution.phase === "queued").length;
  const children = [...workers].filter((id) => router.state.workers[id].parentAssignment).length;
  const hidden = [...workers].filter((id) => !visible.has(id)).length;
  return `${workers.size} workers (${children} child, ${hidden} hidden), ${pending.length} assignments (${queued} queued). Includes all branches and filters.`;
}
