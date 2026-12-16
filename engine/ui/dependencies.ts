import {
  assignmentKey,
  type Assignment,
  type AssignmentRef,
  type CoreState,
} from "../contracts/index.ts";
import { dependentAssignments } from "../core/indexes.ts";
import { needsAttention } from "./projection.ts";
export type DependencyGroup = "prerequisites" | "dependents";
type DependencyLink = {
  kind: "link";
  key: string;
  group: DependencyGroup;
  assignment: Assignment;
};
export type DependencyRow =
  | DependencyLink
  | {
      kind: "group";
      key: DependencyGroup;
      group: DependencyGroup;
      expanded: boolean;
      total: number;
      completed: number;
      attention: number;
    };
export type FleetLocation = {
  ref: AssignmentRef;
  focusedDependency?: string;
  revealedAssignment?: AssignmentRef;
  expandedGroups: ReadonlySet<DependencyGroup>;
  scroll: number;
  renderedSelection?: string;
  inspectorFocus: boolean;
  inspectorScroll: number;
};
export function dependencyLinks(
  state: CoreState,
  ref: AssignmentRef | undefined,
): DependencyLink[] {
  const selected = ref && state.assignments[assignmentKey(ref)];
  if (!selected) return [];
  const links: DependencyLink[] = [];
  for (const ref of selected.after) {
    const key = assignmentKey(ref);
    const assignment = state.assignments[key];
    if (assignment) links.push({ kind: "link", group: "prerequisites", key, assignment });
  }
  for (const assignment of dependentAssignments(state, assignmentKey(selected.ref))) {
    links.push({
      kind: "link",
      group: "dependents",
      key: assignmentKey(assignment.ref),
      assignment,
    });
  }
  return links;
}
export function dependencyRows(
  state: CoreState,
  links: DependencyLink[],
  disclosure: (group: DependencyGroup) => boolean | undefined,
  focused?: string,
): DependencyRow[] {
  const rows: DependencyRow[] = [];
  for (const group of ["prerequisites", "dependents"] as const) {
    const related = links.filter((link) => link.group === group);
    if (!related.length) continue;
    const completed: DependencyLink[] = [];
    const attention: DependencyLink[] = [];
    const pending: DependencyLink[] = [];
    for (const link of related) {
      if (needsAttention(state, link.assignment)) attention.push(link);
      else if (
        link.assignment.execution.phase === "ended" &&
        link.assignment.execution.reason === "completed"
      )
        completed.push(link);
      else pending.push(link);
    }
    const expanded =
      disclosure(group) ??
      (completed.length !== related.length || completed.some((link) => link.key === focused));
    rows.push({
      kind: "group",
      key: group,
      group,
      expanded,
      total: related.length,
      completed: completed.length,
      attention: attention.length,
    });
    if (expanded)
      for (const ordered of [attention, pending, completed])
        for (const link of ordered) rows.push(link);
  }
  return rows;
}
