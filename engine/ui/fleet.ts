import { visibleWidth } from "@earendil-works/pi-tui";
import {
  assignmentKey,
  type Assignment,
  type AssignmentRef,
  type CoreState,
  type StoredWorkerMessage,
  type WorkerProgress,
} from "../contracts/index.ts";
import { queuedCount } from "../core/indexes.ts";
import {
  assignmentDecisions,
  assignmentDetails,
  executionLabel,
  decisionGroups,
  fleetFilters,
  matchesFleetFilter,
  queueLabel,
  modelSelection,
  showsProgress,
  type FleetFilter,
} from "./projection.ts";
import { agentAccent, nativeRows, type Paint } from "./palette.ts";
import type { DependencyRow, ScreenRouter } from "./router.ts";
import { recoveryDetails } from "./inspection.ts";
import { safePreview, safePreviewBlock } from "../sources/preview.ts";
import { welcome } from "./welcome.ts";
import {
  detailRows,
  displayText,
  fit,
  lines,
  padded,
  productName,
  workerLabel,
  searchTail,
  uiText,
  asciiMode,
} from "./text.ts";
import { restingMarker } from "./tree.ts";
import { conversationMarkdown, type ConversationPresentation } from "./conversation.ts";

export type Pane = { x: number; y: number; width: number; height: number };
export type FleetRegions = {
  list?: Pane;
  dependencyRows?: Map<number, DependencyRow>;
  inspector?: Pane;
  filters?: (Pane & { filter: FleetFilter })[];
};
type FleetOptions = {
  width: number;
  outerWidth?: number;
  height: number;
  paint: Paint;
  ascii?: boolean;
  presentation?: ConversationPresentation;
  hitRows?: Map<number, AssignmentRef>;
  fleetRegions?: FleetRegions;
};

type FleetFrame = FleetOptions & { now: number };

const filterLabels: Record<FleetFilter, string> = {
  unfinished: "Unfinished",
  working: "Working",
  queued: "Queued",
  attention: "Attention",
  finished: "Finished",
};

function ellipsis(text: string, width: number, ascii = asciiMode()): string {
  const clean = displayText(text).replace(/\s+/g, " ").trim();
  if (visibleWidth(clean) <= width) return clean;
  return displayText(width > 1 ? fit(clean, width - 1) + (ascii ? "~" : "…") : fit(clean, width));
}

function status(assignment: Assignment): string {
  const label = executionLabel(assignment);
  return (
    label.charAt(0).toUpperCase() +
    label.slice(1) +
    (assignment.execution.phase === "ended" && assignment.execution.cleanup === "unconfirmed"
      ? " !"
      : "")
  );
}

function statusColor(assignment: Assignment): string {
  if (assignment.execution.phase !== "ended")
    return assignment.execution.phase === "queued" ? "muted" : "accent.cyan";
  if (assignment.execution.cleanup === "unconfirmed") return "error";
  switch (assignment.execution.reason) {
    case "completed":
      return "success";
    case "failed":
    case "interrupted":
      return "error";
    default:
      return "warning";
  }
}

function duration(elapsed: number): string {
  return elapsed < 60_000 ? `${(elapsed / 1000).toFixed(1)}s` : `${(elapsed / 60_000).toFixed(1)}m`;
}

function actionDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function actionName({ action, count }: NonNullable<WorkerProgress["current"]>): string {
  if (action.kind === "model") return `Model turn ${action.turn}`;
  if (count > 1) return `Running ${count} tools`;
  return safePreview(action.name);
}

export function currentAction(
  progress?: WorkerProgress,
  ascii = asciiMode(),
  now = Date.now(),
): string | undefined {
  const current = progress?.current;
  if (!current) return;
  const elapsed = actionDuration(Math.max(0, now - current.startedAt));
  const parts = [actionName(current), elapsed];
  if (current.count === 1 && current.lastUpdateAt !== undefined)
    parts.push(`updated ${actionDuration(Math.max(0, now - current.lastUpdateAt))} ago`);
  return parts.join(uiText(" · ", ascii));
}

function excerpt(rows: string[], width: number, limit: number, paint: Paint): string[] {
  if (rows.length <= limit) return rows;
  return [...rows.slice(0, limit), paint("muted", fit("... d to expand", width))];
}

function questionStyle(question: StoredWorkerMessage): { color: string; label: string } {
  return question.decision === "wait"
    ? { color: "warning", label: "Waiting for coordinator" }
    : { color: "accent.cyan", label: "Asked coordinator - still working" };
}

function decisionRows(
  router: ScreenRouter,
  ref: AssignmentRef,
  width: number,
  options: FleetOptions,
): string[] {
  const decisions = assignmentDecisions(router.viewState, ref);
  if (!decisions) return [];
  const { open, closed } = decisions;
  const { paint, ascii } = options;
  const rows: string[] = [];
  const limit = router.details ? Infinity : 3;
  function appendText(text: string) {
    for (const line of excerpt(lines(text, width), width, limit, paint)) rows.push(line);
  }
  for (const question of router.details ? open : open.slice(0, 1)) {
    const { color, label } = questionStyle(question);
    const alsoAsked = question.decision === "continue" && open[0].decision === "wait";
    const heading = alsoAsked ? "Also asked the coordinator" : label;
    rows.push(...lines("? " + heading, width).map((line) => paint(color, line)));
    appendText(router.details ? question.text : safePreview(question.text));
  }
  if (!router.details && open.length) {
    if (open.length > 1)
      rows.push(paint("muted", fit(`+${open.length - 1} more open - d to expand`, width)));
    return rows;
  }
  for (const question of router.details ? closed : closed.slice(0, 1)) {
    const label = question.answer ? "Coordinator answered" : "Closed without an answer";
    rows.push(paint("muted", fit(label, width)));
    appendText(router.details ? question.text : safePreview(question.text));
    if (question.answer)
      appendText(
        `${ascii ? ">" : "↳"} ${router.details ? question.answer.text : safePreview(question.answer.text)}`,
      );
  }
  return rows;
}

function inspector(router: ScreenRouter, pane: Pane, options: FleetFrame): string[] {
  const ref = router.selected;
  if (!ref) return [];
  const assignment = router.viewState.assignments[assignmentKey(ref)];
  if (!assignment) return [];
  const { paint, ascii, presentation } = options;
  const { width, height } = pane;
  const worker = router.viewState.workers[ref.worker];
  const color = worker.color ?? agentAccent(worker.agent);
  const progress = router.progress.get(assignmentKey(ref));
  const view = router.preview();
  const message = view.result?.message;
  const sep = uiText(" · ", ascii);
  const elapsed = router.observedElapsed(ref);
  const result = router.viewState.results[assignmentKey(ref)]?.result;
  const duplicate = Boolean(result && result.summary.trim() === message?.text.trim());
  let preview = message && !duplicate ? safePreviewBlock(message.text) : undefined;
  if (message?.truncated && preview) preview += uiText("…", ascii);
  if (!preview && !duplicate && assignment.execution.phase !== "queued") {
    const enterHint = router.canFocusWorkspace(ref)
      ? "Enter opens the Herdr workspace."
      : "Enter opens the conversation.";
    if (view.loading && !view.result && !view.error)
      preview = uiText("Loading last message…", ascii);
    else if (view.error) preview = `Preview unavailable. ${enterHint}`;
    else if (view.result?.source === "checkpoint")
      preview = "Only a whole-worker checkpoint is available.";
    else if (view.result?.source === "assignment" && !view.result.complete)
      preview = `Preview incomplete. ${enterHint}`;
  }
  const sectionLimit = Math.max(1, Math.floor((height - 8) / 2));
  const markdown = (value: string) => {
    const rows = conversationMarkdown(value, width, paint, presentation);
    return presentation ? nativeRows(rows, paint) : rows;
  };
  const waiting = assignmentDecisions(router.viewState, ref)?.open[0]?.decision === "wait";
  const agent = worker.agent === worker.id ? "" : worker.agent;
  const { model, source } = modelSelection(worker, ascii);
  let caption = [agent, model].filter(Boolean).join(sep);
  if (source && !router.details && visibleWidth(caption + sep + source) <= width)
    caption += sep + source;
  if (worker.model && visibleWidth(caption) > width)
    caption = [agent, safePreview(worker.model.id), worker.model.thinking]
      .filter(Boolean)
      .join(sep);
  const interrupted = router.interruptedCleanup(assignment);
  const header = [
    paint(
      router.inspectorFocus ? "focus" : "strong",
      paint(color, padded(workerLabel(ref, width, ascii), width)),
    ),
    fit(
      paint(
        interrupted ? "error" : waiting ? "warning" : statusColor(assignment),
        interrupted ? "Cleanup unconfirmed" : waiting ? "Waiting" : status(assignment),
      ) + (elapsed === undefined ? "" : paint("muted", sep + "Observed here " + duration(elapsed))),
      width,
    ),
    paint("muted", ellipsis(caption, width, ascii)),
  ];
  // Large results can exceed the argument limit of push(...rows).
  const sections: (string | string[])[] = [];
  if (router.recovery && assignmentKey(router.recovery.ref) === assignmentKey(ref))
    sections.push(
      recoveryDetails(router.recovery, width, paint).slice(0, router.details ? Infinity : 3),
    );
  if (height <= 6) {
    sections.push(header.splice(1));
  }

  if (header.length >= 3 && !visibleWidth(header[2])) {
    const handoff = router.handoff(Boolean(ascii));
    if (handoff) header[2] = paint("accent.pink", fit(handoff, width));
  }
  if (assignment.execution.phase === "queued") {
    const limit = router.details ? Infinity : 2;
    const reason = queueLabel(router.viewState, assignment, { previewCells: width * limit });
    sections.push(excerpt(lines(reason, width), width, limit, paint));
  }
  if (assignment.execution.phase === "ended" && assignment.execution.cleanup === "unconfirmed")
    sections.push(lines("Cleanup unconfirmed", width).map((line) => paint("error", line)));

  if (router.details) {
    const blocker = router.source.recoveryBlocker?.(ref);
    if (blocker?.detail) sections.push(lines(safePreviewBlock(blocker.detail), width));
    if (router.source.readOnlyDetail)
      sections.push(lines(safePreviewBlock(router.source.readOnlyDetail), width));
    if (
      interrupted ||
      (assignment.execution.phase === "ended" && assignment.execution.cleanup === "unconfirmed")
    ) {
      const next = router.source.capabilities.recover
        ? "Recover from Actions"
        : router.source.reconnect
          ? "Refresh to reconnect"
          : "Open the owning session";
      sections.push(lines("Can't continue" + sep + "Cleanup unconfirmed" + sep + next, width));
    }
  }

  if (result && assignment.execution.phase === "ended") {
    sections.push(
      "",
      assignment.execution.outputTruncated
        ? lines("Partial output - model output limit reached", width).map((line) =>
            paint("warning", line),
          )
        : [paint("strong", result.report ? "Worker report" : "Result")],
      excerpt(
        markdown(
          safePreviewBlock(result.summary) ||
            "No summary. Open the conversation for retained output.",
        ),
        width,
        router.details ? Infinity : 4,
        paint,
      ),
    );
    if (result.reportingError && !router.details)
      sections.push(
        lines(safePreviewBlock(result.reportingError), width).map((line) => paint("error", line)),
      );
    if (
      assignment.execution.reason === "interrupted" ||
      assignment.execution.cleanup === "unconfirmed"
    )
      sections.push(
        lines(
          `Evidence${sep}${result.artifacts.length} retained artifacts${router.source.capabilities.recover ? sep + "recover from Actions" : ""}`,
          width,
        ),
      );
    if (worker.workspace === "worktree") sections.push(paint("accent.cyan", "p inspect changes"));
  }
  sections.push(decisionRows(router, ref, width, options));
  const current = showsProgress(assignment) && currentAction(progress, ascii, options.now);
  if (current) sections.push(lines(current, width).map((line) => paint("strong", line)));
  if (progress?.last) {
    const { action, durationMs, failed } = progress.last;
    const name = action.kind === "model" ? `Model turn ${action.turn}` : safePreview(action.name);
    sections.push(
      lines(
        `Last action${sep}${name} ${failed ? "failed" : "finished"} in ${actionDuration(durationMs)}`,
        width,
      ),
    );
  }
  if (message && !duplicate) sections.push("", paint("strong", paint(color, "Last message")));
  if (!router.connectionAvailable || (view.error && message))
    sections.push(paint("warning", "Retained preview" + sep + "connection unavailable"));
  if (preview) {
    const previewRows = message
      ? markdown(preview)
      : lines(preview, width).map((line) => paint("muted", line));
    sections.push(
      excerpt(previewRows, width, router.details ? Infinity : Math.min(4, sectionLimit), paint),
    );
  }
  if (router.details || assignment.execution.phase !== "ended")
    sections.push(
      "",
      paint("strong", paint(color, "Prompt")),
      excerpt(
        lines(safePreviewBlock(assignment.task), width).map((line) => paint("text", line)),
        width,
        router.details ? Infinity : Math.min(8, sectionLimit),
        paint,
      ),
    );
  if (router.details)
    sections.push(
      "",
      detailRows(assignmentDetails(router.viewState, assignment, ascii), width, paint),
      lines("Observed time starts when this viewer sees execution begin.", width).map((line) =>
        paint("muted", line),
      ),
    );
  const content = sections.flat();
  router.inspectorPageSize = Math.max(1, height - header.length - 1);
  router.inspectorMaxScroll = Math.max(0, content.length - router.inspectorPageSize);
  router.inspectorScroll = Math.min(router.inspectorScroll, router.inspectorMaxScroll);
  const visibleLines = content.slice(
    router.inspectorScroll,
    router.inspectorScroll + router.inspectorPageSize,
  );
  if (router.inspectorMaxScroll > 0) {
    while (visibleLines.length < router.inspectorPageSize) visibleLines.push("");
    visibleLines.push(
      paint(
        "muted",
        fit(
          `${router.inspectorScroll + 1}/${content.length}${sep}${router.inspectorFocus ? uiText("↑↓ scroll · ← list", ascii) : "Wheel scroll"}`,
          width,
        ),
      ),
    );
  }
  return [...header, ...visibleLines].slice(0, height);
}

// Decisions and dependent work can change without adding a search hit.
// Check the sequence too. The live cursor may reuse the latest table.
const countsByMatch = new WeakMap<
  Assignment[],
  {
    decisions: ReturnType<typeof decisionGroups>;
    nextSequence: number;
    counts: Record<FleetFilter, number>;
  }
>();
function filterCounts(state: CoreState, matched: Assignment[]): Record<FleetFilter, number> {
  const decisions = decisionGroups(state);
  const { nextSequence } = state;
  const cached = countsByMatch.get(matched);
  if (cached && cached.decisions === decisions && cached.nextSequence === nextSequence)
    return cached.counts;
  const counts = { unfinished: 0, working: 0, queued: 0, attention: 0, finished: 0 };
  for (const assignment of matched) {
    if (matchesFleetFilter(state, assignment, "finished")) counts.finished++;
    else counts.unfinished++;
    if (assignment.execution.phase === "queued") counts.queued++;
    else if (assignment.execution.phase !== "ended") counts.working++;
    if (
      (decisions.bySender.size || assignment.execution.phase === "ended") &&
      matchesFleetFilter(state, assignment, "attention")
    )
      counts.attention++;
  }

  countsByMatch.set(matched, { decisions, nextSequence, counts });
  return counts;
}
function fleetCounts(router: ScreenRouter): Record<FleetFilter, number> {
  const state = router.viewState;
  if (router.search) return filterCounts(state, router.matchingAssignments());
  const size = router.assignmentCount;
  if (queuedCount(state) === size && !decisionGroups(state).bySender.size)
    return { queued: size, working: 0, unfinished: size, attention: 0, finished: 0 };

  const open = router.unfinishedAssignments();
  const counts = { ...filterCounts(state, open), finished: size - open.length };
  if (counts.finished) counts.attention += router.finishedAttentionCount;
  return counts;
}

function filterStrip(router: ScreenRouter, options: FleetOptions, row: number): string {
  const { width, paint } = options;
  const counts = fleetCounts(router);
  const labels = fleetFilters.map((filter) => ({
    filter,
    text: `${filterLabels[filter]} ${counts[filter]}`,
  }));
  const selected = labels.find((label) => label.filter === router.filter);
  const total = labels.reduce((sum, label) => sum + label.text.length + 2, 0);
  const compact = total > width;
  const short = ["Open", "Work", "Queue", "Attention", "Done"];
  if (compact)
    labels.forEach((label, i) => {
      label.text = short[i] + " " + counts[label.filter];
    });
  const chosen =
    labels.reduce((sum, label) => sum + label.text.length + 2, 0) <= width
      ? labels
      : labels.filter((label) => label === selected || label.filter === "attention");
  if (chosen.length < labels.length) {
    chosen.sort((a, b) => Number(b === selected) - Number(a === selected));
    for (const label of chosen)
      label.text =
        (label === selected ? filterLabels[label.filter] : "!") + " " + counts[label.filter];
  }
  let output = "";
  const regions = options.fleetRegions;
  if (regions) regions.filters = [];
  for (const label of chosen) {
    const text = label.filter === router.filter ? `[${label.text}]` : ` ${label.text} `;
    const x = visibleWidth(output);
    if (x + visibleWidth(text) > width) break;
    regions?.filters?.push({
      x,
      y: row,
      width: visibleWidth(text),
      height: 1,
      filter: label.filter,
    });
    output += paint(
      label.filter === router.filter
        ? "focus"
        : label.filter === "attention" && counts.attention > 0
          ? "warning"
          : counts[label.filter]
            ? "text"
            : "muted",
      text,
    );
  }
  const remaining = width - visibleWidth(output);
  const hint = remaining >= 16 ? " Tab next status" : " Tab";
  if (hint.length <= remaining) output += paint("muted", hint);
  return fit(output, width);
}

function cursor(paint: Paint, selected: boolean, ascii?: boolean): string {
  return selected ? paint("accent", ascii ? "> " : "› ") : "  ";
}

function renderDependencyRow(
  state: CoreState,
  row: DependencyRow,
  branch: string,
  options: Pick<FleetOptions, "paint" | "ascii" | "width"> & {
    selected: boolean;
    track?: string;
  },
): string {
  const { paint, width, selected, ascii } = options;
  const prefix = cursor(paint, selected, ascii);
  const connector = paint("border", width < 50 ? branch.slice(-3) : branch);
  let text: string;
  if (row.kind === "group") {
    const disclosure = row.expanded ? (ascii ? "-" : "▾") : ascii ? "+" : "▸";
    const title = row.group === "prerequisites" ? "Depends on" : "Needed by";
    const complete = row.completed === row.total ? row.total : `${row.completed}/${row.total}`;
    let attention = "";
    if (row.attention)
      attention =
        width < 50
          ? ` ! ${row.attention}`
          : `${uiText(" · ", ascii)}${row.attention} ${row.attention === 1 ? "needs" : "need"} attention`;
    text =
      prefix +
      (width < 50 ? " " : "       ") +
      connector +
      paint("strong", disclosure + " " + title) +
      paint("muted", width < 40 ? ` ${complete}` : `   ${complete} complete`) +
      paint("warning", attention);
  } else {
    const { assignment } = row;
    const question = assignmentDecisions(state, assignment.ref)?.open[0];
    const style = question && questionStyle(question);
    const color = statusColor(assignment);
    const lead = prefix + (options.track ?? "") + (width < 50 ? "" : "  ") + connector;
    const gap = width < 50 ? " " : "   ";
    const room = width - visibleWidth(lead) - gap.length;
    let label = status(assignment);
    if (assignment.execution.phase === "ended" && assignment.execution.cleanup === "unconfirmed")
      label = room >= "Cleanup unconfirmed".length + 6 ? "Cleanup unconfirmed" : "Cleanup !";
    const name = paint("text", workerLabel(assignment.ref, room - label.length, ascii));
    text =
      lead +
      (selected ? paint("strong", name) : name) +
      gap +
      paint(color, label) +
      (style ? paint(style.color, uiText(" · ? ", ascii) + style.label) : "");
  }
  const line = fit(text, width);
  return selected ? paint("selection", padded(line, width)) : line;
}

function activityLabel(
  router: ScreenRouter,
  assignment: Assignment,
  now: number,
  question?: StoredWorkerMessage,
  ascii = false,
): string {
  const key = assignmentKey(assignment.ref);
  const execution = assignment.execution;
  if (question) return safePreview(question.text);
  switch (execution.phase) {
    case "ended":
      if (execution.cleanup === "unconfirmed") return "Cleanup unconfirmed";
      if (execution.outputTruncated) return "Partial output - model limit";
      return (
        safePreview(router.viewState.results[key]?.result.summary ?? "") || "Enter for transcript"
      );
    case "queued":
      return queueLabel(router.viewState, assignment, { compact: true });
    case "preparing": {
      // The first model turn can precede the running revision. Show
      // its name now and keep the live timer in the inspector.
      const current = router.progress.get(key)?.current;
      return current ? actionName(current) : "Preparing workspace";
    }
    case "finalizing":
      return "Saving result";
    case "stopping":
      return "Waiting for cleanup";
    case "running":
      return currentAction(router.progress.get(key), ascii, now) ?? "In progress";
  }
}

type FleetNodes = ReturnType<ScreenRouter["fleetNodes"]>;
const widths = new WeakMap<FleetNodes, number>();
function widestName(nodes: FleetNodes): number {
  const prior = widths.get(nodes);
  if (prior !== undefined) return prior;
  let width = 6;
  for (const { assignment, prefix } of nodes) {
    const ref = assignment.ref;
    width = Math.max(
      width,
      // Worker IDs and ordinals only contain single-column ASCII.
      Math.max(0, prefix.length - 3) + ref.worker.length + 1 + String(ref.assignment).length,
    );
  }
  widths.set(nodes, width);
  return width;
}

function emptyList(router: ScreenRouter, width: number): string {
  if (router.search) {
    const message = "No matching assignments.";
    if (!router.searching) return message + (width < 40 ? "\n" : " ") + "/ change search";
    // At 30 columns only Apply and Cancel fit in the footer.
    return width < "Ctrl+U clear Enter apply Esc cancel".length
      ? message + "\nCtrl+U clear"
      : message;
  }
  if (router.filter === "unfinished") return "No unfinished work. h show finished";
  return `No ${filterLabels[router.filter].toLowerCase()} work. Tab for next status`;
}

function list(
  router: ScreenRouter,
  pane: Pane,
  options: FleetFrame,
  nodes: FleetNodes,
  dependencies: readonly DependencyRow[],
): string[] {
  const { paint, ascii } = options;
  const { width, height } = pane;
  if (!height) return [];
  const compact = (options.outerWidth ?? options.width) < 60;
  const statusWidth = 13;
  // Two cells for focus, five for motion, two for the gutter and two for disclosure.
  const nameColumn = 11;
  const identityWidth = compact
    ? 0
    : Math.min(
        nameColumn + widestName(nodes),
        Math.min(40, Math.max(nameColumn + 6, Math.floor(width * 0.45))),
      );
  const infoWidth = compact ? 0 : width - identityWidth - statusWidth - 3;
  const output: string[] = [];
  if (nodes.length && !compact && height >= 3) {
    const heading =
      padded(" ".repeat(nameColumn) + "Worker", identityWidth) +
      " " +
      padded("Status", statusWidth) +
      (infoWidth >= 8 ? "  Activity" : "");
    output.push(fit(paint("muted", heading), width));
  }
  const selection = router.selected && assignmentKey(router.selected);
  const anchor = router.fleetIndex(router.selected, nodes);
  const dependencyCount = anchor < 0 ? 0 : dependencies.length;
  const rowCount = nodes.length + dependencyCount;
  const room = height - output.length;
  const double = compact && room >= rowCount + nodes.length;
  const available = Math.max(1, room - (rowCount > room && room > 1 ? 1 : 0));
  const resized = router.fleetPageSize !== available;
  router.fleetPageSize = available;
  let first = Math.min(router.fleetScroll, Math.max(0, rowCount - available));
  const focusedRow =
    router.focusedDependency === undefined
      ? -1
      : dependencies.findIndex((row) => row.key === router.focusedDependency);
  const index = anchor < 0 ? -1 : anchor + focusedRow + 1;
  const focusKey = selection && `${selection}:${router.focusedDependency ?? ""}:${index}`;
  if (focusKey !== router.fleetRenderedSelection || resized) {
    if (index >= 0 && index < first) first = index;
    if (index >= first + available) first = index - available + 1;
    router.fleetRenderedSelection = focusKey;
  }
  router.fleetScroll = first;
  const visible = Array.from({ length: Math.min(available, rowCount - first) }, (_, offset) => {
    const index = first + offset;
    const dependencyIndex = index - anchor - 1;
    if (dependencyIndex >= 0 && dependencyIndex < dependencyCount)
      return { dependency: dependencies[dependencyIndex], dependencyIndex };
    return { node: nodes[index > anchor ? index - dependencyCount : index] };
  });
  const active = visible.filter(
    ({ node }) =>
      node &&
      matchesFleetFilter(router.viewState, node.assignment, "working") &&
      !assignmentDecisions(router.viewState, node.assignment.ref)?.open.length,
  ).length;
  let row = 0;
  function track(assignment: Assignment): string {
    const running =
      matchesFleetFilter(router.viewState, assignment, "working") &&
      !assignmentDecisions(router.viewState, assignment.ref)?.open.length;
    return router.completions.track(router.viewState, assignment, {
      paint,
      ascii: Boolean(ascii),
      row: running ? row++ : 0,
      cycle: active + 4,
      color: statusColor(assignment),
    });
  }
  for (const { node, dependency, dependencyIndex } of visible) {
    if (dependency && dependencyIndex !== undefined) {
      const parent = nodes[anchor];
      const hasVisibleChildren = nodes[anchor + 1]?.prefix.length > parent.prefix.length;
      const hasNextBranch = hasVisibleChildren || dependencies.at(-1)?.group !== dependency.group;
      let indent = parent.continuation.slice(3);
      let last = !hasNextBranch;
      if (dependency.kind === "link") {
        indent += hasNextBranch ? (ascii ? "|  " : "│  ") : "   ";
        last = dependencies[dependencyIndex + 1]?.group !== dependency.group;
      }
      const connector = last ? (ascii ? "`- " : "└─ ") : ascii ? "|- " : "├─ ";
      options.fleetRegions?.dependencyRows?.set(pane.y + output.length, dependency);
      output.push(
        renderDependencyRow(router.viewState, dependency, indent + connector, {
          width,
          paint,
          ascii,
          selected: dependencyIndex === focusedRow,
          track:
            dependency.kind === "link"
              ? paint(
                  "marker." + statusColor(dependency.assignment),
                  restingMarker(dependency.assignment, Boolean(ascii), router.viewState) + "  ",
                )
              : undefined,
        }),
      );
      continue;
    }
    if (!node) continue;
    const assignment = node.assignment;
    const key = assignmentKey(assignment.ref);
    const worker = router.viewState.workers[assignment.ref.worker];
    const color = worker.color ?? agentAccent(worker.agent);
    const selected = key === selection;
    const question = assignmentDecisions(router.viewState, assignment.ref)?.open[0];
    const questionColor = question && questionStyle(question).color;
    const marker = track(assignment);
    const branch = compact ? "" : node.prefix.slice(3);
    const hasBranch = node.hasChildren || (selected && router.hasDependencies);
    let disclosure = "  ";
    if (hasBranch)
      disclosure = router.collapsed.has(key) ? (ascii ? "+ " : "▸ ") : ascii ? "- " : "▾ ";
    const identity =
      cursor(paint, selected && focusedRow < 0, ascii) +
      marker +
      (compact ? "" : "  ") +
      paint("border", compact ? disclosure.trim() || " " : branch + disclosure);
    // In compact mode, align statuses at the right edge. Give each
    // identity the space left by its own status and keep the ordinal.
    const interrupted = router.interruptedCleanup(assignment);
    const rowStatus = interrupted
      ? !compact || width >= 40
        ? "Cleanup unconfirmed"
        : "Cleanup !"
      : question?.decision === "wait"
        ? "Waiting"
        : status(assignment);
    const statusCells = compact
      ? Math.min(rowStatus.length, Math.floor(width / 2))
      : Math.max(statusWidth, rowStatus.length);
    const nameCells = compact ? Math.max(1, width - statusCells - 1) : identityWidth;
    const nameWidth = Math.max(1, nameCells - visibleWidth(identity));
    const name = paint(color, workerLabel(assignment.ref, nameWidth, ascii));
    const context = interrupted
      ? "Can't continue"
      : double || infoWidth >= 8
        ? activityLabel(router, assignment, options.now, question, ascii)
        : "";
    const text =
      padded(identity + (selected ? paint("strong", name) : name), nameCells, router) +
      " " +
      paint(
        interrupted ? "error" : (questionColor ?? statusColor(assignment)),
        padded(rowStatus, statusCells),
      ) +
      (!interrupted && infoWidth >= 8
        ? "  " + paint(questionColor ?? "text", ellipsis(context, infoWidth, ascii))
        : "");
    const line = fit(text, width, router);
    if (
      !router.completions.has(key) ||
      matchesFleetFilter(router.viewState, assignment, router.filter)
    ) {
      options.hitRows?.set(pane.y + output.length, assignment.ref);
      if (double) options.hitRows?.set(pane.y + output.length + 1, assignment.ref);
    }
    output.push(
      selected && focusedRow < 0 && !router.inspectorFocus
        ? paint("selection", padded(line, width))
        : line,
    );
    if (double)
      output.push(paint(questionColor ?? "muted", "   " + ellipsis(context, width - 3, ascii)));
  }
  if (!nodes.length)
    output.push(
      ...lines(emptyList(router, width), width)
        .slice(0, available)
        .map((line) => paint("muted", line)),
    );
  if (rowCount > available)
    output.push(
      paint(
        "muted",
        fit(`${first + 1}-${Math.min(rowCount, first + available)} of ${rowCount} rows`, width),
      ),
    );
  return output.slice(0, height);
}

export function renderFleet(router: ScreenRouter, settings: FleetOptions): string[] {
  const options = { ...settings, now: Date.now() };
  const { width, height, paint, ascii } = options;
  if (height < 1) {
    router.completions.clear();
    return [];
  }
  router.completions.begin(
    JSON.stringify(["fleet", router.filter, router.search, width, height, ascii]),
    router.source.capabilities.live && router.connectionAvailable ? router.motion : "off",
  );
  const project = router.project?.replaceAll("\\", "/").replace(/\/$/, "").split("/").at(-1);
  const sep = uiText(" · ", ascii);
  const title = productName(ascii) + sep + "Fleet";
  const connection = router.connectionAvailable
    ? router.source.capabilities.live
      ? "Live"
      : "Saved"
    : "Disconnected";
  const run = router.viewState.run.replace(/^([0-9a-f]{8})-[0-9a-f-]{27}$/i, "$1");
  const scope =
    width < 46
      ? router.source.capabilities.control || router.source.readOnlyReason
        ? connection
        : "read-only"
      : [
          connection,
          router.source.capabilities.control || router.source.readOnlyReason ? "" : "read-only",
          project,
          "Run " + displayText(run),
        ]
          .filter(Boolean)
          .join(sep);
  const output = [
    fit(
      router.completions.heading(Boolean(ascii), paint) +
        paint("strong", paint("accent.pink", title)) +
        paint("muted", sep + ellipsis(scope, width, ascii)),
      width,
    ),
  ];
  if (router.source.dispatchHeld?.() && height >= 2)
    output.push(
      paint(
        "warning",
        ellipsis("Dispatch paused" + sep + "Resume queued work with pinata_recover", width, ascii),
      ),
    );
  if (router.source.readOnlyReason && height >= 2)
    output.push(
      paint(
        "warning",
        ellipsis("Read only" + sep + safePreview(router.source.readOnlyReason), width, ascii),
      ),
    );
  if (!router.searching && !router.search && !router.assignmentCount) {
    router.completions.end();
    return [
      ...output,
      "",
      ...welcome(router, width, height - output.length - 1, paint, Boolean(ascii)),
    ].slice(0, height);
  }
  if (height >= 3) output.push(filterStrip(router, options, output.length));
  if (router.search || router.searching) {
    const label = width < 12 ? "" : "Search: ";
    const cursor = router.searching ? "_" : "";
    const query = searchTail(
      displayText(router.search),
      width - label.length - cursor.length,
      ascii,
    );
    output.push(fit(paint("accent.cyan", label + query + cursor), width));
  }
  if (height >= 5) output.push(paint("border", (ascii ? "-" : "─").repeat(width)));
  const available = Math.max(0, height - output.length);
  const outerWidth = options.outerWidth ?? width;
  const wide = outerWidth >= 120 && available >= 8 && Boolean(router.selected);
  const inspectorWidth = wide ? Math.min(64, Math.max(40, Math.floor(width * 0.39))) : width;
  const nodes = router.fleetNodes(ascii, true);
  const dependencies = router.dependencyRows();
  const stacked = !wide && Boolean(router.selected) && available >= 12;
  if (!wide && !stacked && router.selected && router.inspectorFocus) {
    const pane = { x: 0, y: 1, width, height: Math.max(1, height - 1) };
    if (options.fleetRegions) {
      options.fleetRegions.inspector = pane;
      options.fleetRegions.filters = [];
    }
    const details = inspector(router, pane, options);
    router.completions.end();
    return [output[0], ...details];
  }
  const listHeight = stacked
    ? Math.min(
        Math.max(
          3,
          nodes.length * (outerWidth < 60 ? 2 : 1) +
            dependencies.length +
            (outerWidth < 60 ? 0 : 1),
        ),
        Math.max(
          3,
          Math.min(
            Math.floor((height - 1) / 2) - output.length - 1,
            Math.floor(available / (outerWidth < 60 ? 2 : 3)),
          ),
        ),
      )
    : available;
  const listPane = {
    x: 0,
    y: output.length,
    width: wide ? width - inspectorWidth - 3 : width,
    height: listHeight,
  };
  const inspectorPane = wide
    ? { x: listPane.width + 3, y: output.length, width: inspectorWidth, height: available }
    : stacked
      ? { x: 0, y: output.length + listHeight + 1, width, height: available - listHeight - 1 }
      : undefined;
  if (!inspectorPane) router.inspectorFocus = false;
  if (options.fleetRegions) {
    options.fleetRegions.list = listPane;
    options.fleetRegions.inspector = inspectorPane;
  }
  const rows = list(router, listPane, options, nodes, dependencies);
  const details = inspectorPane ? inspector(router, inspectorPane, options) : [];
  router.completions.end();
  if (wide) {
    for (let index = 0; index < available; index++)
      output.push(
        padded(rows[index] ?? "", listPane.width, router) +
          paint("border", ascii ? " | " : " │ ") +
          (details[index] ?? ""),
      );
  } else {
    output.push(...rows);
    if (inspectorPane) {
      while (output.length < inspectorPane.y - 1) output.push("");
      output.push(paint("border", (ascii ? "-" : "─").repeat(width)), ...details);
    }
  }
  return output.slice(0, height);
}
