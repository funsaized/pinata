import { activeWork } from "../core/indexes.ts";
import { currentAction, renderFleet, type FleetRegions } from "./fleet.ts";
import { actionsPanel, helpPanel } from "./panels.ts";
import { conversationLayout, type ConversationPresentation } from "./conversation.ts";
import { TranscriptRows } from "./viewport.ts";
import { resolveConversationKeys, type ConversationKeys } from "./keys.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  assignmentKey,
  type Assignment,
  type AssignmentRef,
  type AssignmentProgress,
  type CoreState,
} from "../contracts/index.ts";
import {
  assignmentDecisions,
  assignmentDetails,
  executionLabel,
  contextLabel,
  needsAttention,
  isFinished,
  queueLabel,
  resultStatus,
  showsProgress,
  composerHint,
  requestedAccess,
} from "./projection.ts";
import { agentAccent, modelAccent, nativeRows, type Paint } from "./palette.ts";
import { inputAction } from "./actions.ts";
import { inspectRows, recoveryDetails } from "./inspection.ts";
import {
  detailRows,
  displayText,
  fit,
  lines,
  padded,
  uiText,
  productName,
  workerLabel,
  asciiMode,
} from "./text.ts";
import type { ConversationView, ScreenRouter } from "./router.ts";
import { assignmentTree, type TreeNode } from "./tree.ts";
import { workerTrack, type CompletionRows } from "./completion.ts";
import { safePreview } from "../sources/preview.ts";

export type RenderOptions = {
  outerWidth?: number;
  width: number;
  height: number;
  paint: Paint;
  ascii?: boolean;
  hitRows?: Map<number, AssignmentRef>;
  fleetRegions?: FleetRegions;
  projectRuns?: boolean;
  presentation?: ConversationPresentation;
  conversationKeys?: ConversationKeys;
  commandMenu?: boolean;
};
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function content(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return value === undefined ? "" : JSON.stringify(value);
  return value
    .map((part: unknown) => {
      const item = record(part);
      if (!item) return JSON.stringify(part);
      if (item.type === "text") return String(item.text ?? "");
      if (item.type === "thinking") return `[thinking] ${String(item.thinking ?? "")}`;
      if (item.type === "image") return `[image: ${String(item.mimeType ?? "unknown format")}]`;
      if (item.type === "toolCall")
        return `[tool call: ${String(item.name)}] ${JSON.stringify(item.arguments)}`;
      return JSON.stringify(item);
    })
    .join("\n");
}
export function conversationEntry(value: unknown): string {
  const entry = record(value);
  if (!entry) return JSON.stringify(value);
  if (entry.type === "message") {
    const message = record(entry.message);
    if (!message) return "[unavailable message record]";
    const role =
      message.role === "toolResult"
        ? `tool result ${String(message.toolName ?? "")}${message.isError ? " (error)" : ""}`
        : String(message.role ?? "message");
    return `${role}\n${content(message.content)}`;
  }
  if (entry.type === "custom_message")
    return `record ${String(entry.customType ?? "custom")}\n${content(entry.content)}`;
  if (entry.type === "compaction" || entry.type === "branch_summary")
    return `${String(entry.type)}\n${String(entry.summary ?? "")}`;
  return `[${String(entry.type ?? "record")}] ${JSON.stringify(entry)}`;
}
function statusToken(phase: string): "success" | "warning" | "error" | "muted" | "accent" {
  if (phase.includes("completed")) return "success";
  if (phase.includes("failed") || phase.includes("interrupted")) return "error";
  if (phase.includes("cancelled") || phase.includes("stopping")) return "warning";
  if (phase.includes("queued")) return "muted";
  return "accent";
}

type TreeOptions = {
  width: number;
  paint: Paint;
  ascii?: boolean;
  mode?: "lean" | "observe";
  activity?: ReadonlyMap<string, string>;
  progress?: ReadonlyMap<string, AssignmentProgress>;
  elapsed?(ref: AssignmentRef): number | undefined;
  selected?: AssignmentRef;
  motion?: "full" | "reduced" | "off";
  collapsed?: ReadonlySet<string>;
  dependencies?: boolean;
  showModels?: boolean;
  completions?: CompletionRows;
};
function treeLines(state: CoreState, nodes: TreeNode[], options: TreeOptions): string[] {
  const output: string[] = [];
  const { ascii = false, paint, width } = options;
  const separator = ascii ? " | " : " · ";
  const models = options.showModels
    ? Object.values(state.workers).flatMap((worker) =>
        worker.model ? [`${worker.model.provider}/${worker.model.id}`] : [],
      )
    : [];
  // Static rows shouldn't create gaps in the staggered wave.
  const activeNodes = nodes.filter(
    ({ assignment }) =>
      !["ended", "queued"].includes(assignment.execution.phase) &&
      !assignmentDecisions(state, assignment.ref)?.open.length,
  );
  const cycle = Math.max(
    1,
    ...activeNodes.map((node, row) => row + (width < 45 ? 0 : Math.min(node.prefix.length, 3)) + 5),
  );
  let activeRow = 0;
  const now = performance.now();
  for (const node of nodes) {
    const assignment = node.assignment;
    const key = assignmentKey(assignment.ref);
    const worker = state.workers[assignment.ref.worker];
    const question = assignmentDecisions(state, assignment.ref)?.open[0];
    const status = executionLabel(assignment);
    const active = !["ended", "queued"].includes(assignment.execution.phase);
    const uncertain =
      assignment.execution.phase === "ended" && assignment.execution.cleanup === "unconfirmed";
    const color = uncertain ? "error" : statusToken(status);
    const track = {
      paint,
      ascii,
      row: active && !question ? activeRow++ : 0,
      cycle,
      prefix: width < 45 ? "" : node.prefix,
      color: active ? "accent.cyan" : color,
    };
    const marker =
      options.completions?.track(state, assignment, track) ??
      workerTrack(state, assignment, track, options.motion ?? "off", now);
    const elapsed = options.elapsed?.(assignment.ref);
    const action = showsProgress(assignment)
      ? currentAction(options.progress?.get(key), ascii)
      : undefined;
    const duration =
      elapsed === undefined || width < 60
        ? ""
        : separator +
          (elapsed < 60_000
            ? (elapsed / 1000).toFixed(1) + "s"
            : (elapsed / 60_000).toFixed(1) + "m") +
          " observed";
    const isSelected = options.selected && assignmentKey(options.selected) === key;
    const name = `${displayText(worker.id)}/${assignment.ref.assignment}`;
    const accent = worker.color ?? agentAccent(worker.agent);
    const identity =
      width >= 45 && worker.agent !== worker.id
        ? paint("strong", paint(accent, displayText(worker.agent))) + paint("muted", " " + name)
        : paint("strong", paint(accent, name));
    let modelLabel = "";
    if (options.showModels)
      modelLabel = worker.model
        ? paint(
            modelAccent(`${worker.model.provider}/${worker.model.id}`, models),
            ` [${displayText(worker.model.id)}${separator}${worker.model.thinking}]`,
          )
        : paint("muted", " [model unknown]");
    const prefix =
      marker +
      paint("marker." + color, isSelected ? " > " : width < 45 ? " " : "   ") +
      paint(
        "border",
        node.hasChildren && width >= 45 ? (options.collapsed?.has(key) ? "[+] " : "[-] ") : "",
      ) +
      identity +
      modelLabel;
    const label = question?.decision === "wait" ? "waiting" : status;
    const suffix =
      paint(question ? "warning" : color, separator + label) +
      (uncertain ? paint("error", width >= 60 ? separator + "cleanup unconfirmed" : " !") : "");
    const identityWidth = Math.max(1, width - visibleWidth(suffix));
    const context = question ? safePreview(question.text) : action;
    const detail = options.mode !== "observe" && context ? separator + context : duration;
    output.push(fit(prefix, identityWidth) + suffix + paint("muted", detail));
    if (options.dependencies && assignment.after.length) {
      const dependencyText =
        "Depends on " + assignment.after.map((ref) => `${ref.worker}/${ref.assignment}`).join(", ");
      for (const line of lines(
        dependencyText,
        Math.max(1, width - visibleWidth(node.continuation)),
      ))
        output.push(paint("muted", node.continuation + line));
    }
    if (assignment.execution.phase === "queued")
      output.push(
        paint("muted", node.continuation + queueLabel(state, assignment, { compact: true })),
      );
    if (options.mode === "observe") {
      const activity = safePreview(displayText(options.activity?.get(key) ?? ""));
      let detail = action || activity || contextLabel(state, assignment.ref, ascii);
      if (question) detail = safePreview(displayText(question.text));
      if (assignment.execution.phase === "ended")
        detail =
          safePreview(displayText(state.results[key]?.result.summary ?? "")) ||
          "Cleanup " + assignment.execution.cleanup;
      const branch = node.hasChildren ? (ascii ? "|- " : "├─ ") : ascii ? "`- " : "└─ ";
      output.push(
        paint("border", node.continuation + branch) + paint("muted", displayText(detail)),
      );
    }
  }
  return output;
}
export function fleetWidget(state: CoreState, settings: TreeOptions): string[] {
  return widgetRows(state, settings).map((line) =>
    settings.paint("background", padded(line, settings.width)),
  );
}

function widgetRows(state: CoreState, settings: TreeOptions): string[] {
  const options = { ...settings, ascii: settings.ascii ?? asciiMode() };
  const completing = options.completions;
  completing?.begin("main/" + options.width, options.motion ?? "off");
  const { queued, occupied: rows } = activeWork(state);
  // Only running or preparing workers can have an open question.
  // Ended rows still occupying a slot need cleanup.
  const attention = rows.filter((assignment) => needsAttention(state, assignment));
  const cleanup = attention.some((assignment) => assignment.execution.phase === "ended");
  const visibleCount = rows.length + (completing?.size ?? 0);
  if (!visibleCount && !queued && !completing?.batchCount) {
    completing?.end();
    return [];
  }
  // A successful settlement leaves the scheduling index before its
  // animation ends. Include only those finishing rows for this frame.
  if (completing?.size)
    for (const key of completing.finishing()) {
      const done = state.assignments[key];
      if (done && isFinished(done)) rows.push(done);
    }
  const nodes = assignmentTree(state, {
    ascii: options.ascii,
    activeOnly: true,
    completing,
    finished: false,
    attention: true,
    limit: 4,
    trailing: queued > 0 || visibleCount > 4,
    rows: completing?.size || rows.length <= 4 ? rows : rows.slice(0, 4),
  }).slice(0, 8);
  const heading = completing?.batchCount
    ? completing.heading(Boolean(options.ascii), options.paint) +
      options.paint("success", `Fleet  ${completing.batchCount} completed`)
    : options.paint("accent.cyan", `${options.ascii ? "*" : "●"} Fleet`);
  const output = [heading, ...treeLines(state, nodes, options)];
  completing?.end();
  if (attention.length)
    output.push(
      options.paint(
        cleanup ? "error" : "warning",
        `${attention.length} ${attention.length === 1 ? "needs" : "need"} attention`,
      ),
    );
  if (visibleCount > 4) {
    const count = visibleCount - 4;
    const more = `${options.ascii ? "|-" : "├─"} ${count} more`;
    const command = `${options.ascii ? "|" : "·"} /pinata`;
    // Keep the command intact when the description no longer fits.
    const hints = [
      `${more} ${count === 1 ? "assignment" : "assignments"} ${command}`,
      `${more} ${command}`,
      `+${count} /pinata`,
      "/pinata",
    ];
    const hint = hints.find((text) => visibleWidth(text) <= options.width);
    output.push(options.paint("muted", hint ?? `+${count}`));
  }
  if (queued)
    output.push(options.paint("muted", `${options.ascii ? "`- o" : "└─ ○"} ${queued} queued`));
  output.push("");
  return output;
}

type Shortcut = [key: string, label: string];

function shortcutLine(
  primary: Shortcut[],
  extra: Shortcut[],
  width: number,
  paint: Paint,
  ascii: boolean,
  router: ScreenRouter,
): string {
  const format = ([key, label]: Shortcut): Shortcut => [uiText(key, ascii), uiText(label, ascii)];
  const pinned = primary.map(format);
  const separator = width < 42 ? " " : uiText(" · ", ascii);
  const plain = (items: Shortcut[]) =>
    items.map(([key, label]) => key + (label ? " " + label : "")).join(separator);
  for (let index = pinned.length - 1; index >= 0 && visibleWidth(plain(pinned)) > width; index--)
    pinned[index][1] = "";
  const chosen: Shortcut[] = [];
  for (const hint of extra.map(format))
    if (visibleWidth(plain([...chosen, hint, ...pinned])) <= width) chosen.push(hint);
  return fit(
    [...chosen, ...pinned]
      .map(([key, label]) => paint("accent.cyan", key) + (label ? paint("muted", " " + label) : ""))
      .join(paint("border", separator)),
    width,
    router,
  );
}

function fleetEnterLabel(router: ScreenRouter, width: number): string {
  const ref = router.fleetEnterRef;
  if (!ref) return "toggle";
  const herdr = router.canFocusWorkspace(ref);
  if (router.focusedDependency) return `${herdr ? "Herdr " : ""}${ref.worker}/${ref.assignment}`;
  if (herdr) return width < 45 ? "Herdr" : "Herdr workspace";
  return width < 45 ? "open" : "conversation";
}

function conversationHeader(
  router: ScreenRouter,
  assignment: Assignment,
  options: { width: number; paint: Paint; ascii: boolean; color: string },
): string[] {
  const { width, paint, ascii, color } = options;
  const { ref, execution } = assignment;
  const worker = router.viewState.workers[ref.worker];
  const latest = router.viewState.latest[ref.worker];
  const status = executionLabel(assignment);
  const position = latest > 1 ? " of " + latest : "";
  const badge = router.source.capabilities.control ? "" : "read-only";
  const sep = uiText(" · ", ascii);
  const brand = width >= 60 ? paint("accent.pink", productName(ascii) + sep) : "";
  const name = `${ref.worker}/${ref.assignment}`;
  const fixed = visibleWidth(brand) + position.length + badge.length;
  const dividers = badge ? 2 : 1;
  const compact = fixed + name.length + status.length + dividers * sep.length > width;
  const gap = compact ? " " : sep;
  const budget = width - fixed - gap.length * dividers;
  const label = status === "completed" && name.length + status.length > budget ? "done" : status;
  // Move the status down before hiding the worker's name or clipping the
  // control badge. Leave room for both ends of long, similar worker IDs.
  const split =
    budget - label.length < Math.min(name.length, 8 + String(ref.assignment).length + 1);
  const nameWidth = split ? width - visibleWidth(brand) - position.length : budget - label.length;
  const identity =
    brand +
    paint("strong", paint(color, workerLabel(ref, nameWidth, ascii))) +
    paint("muted", position);
  const phase = paint(statusToken(status), split ? status : label);
  const access = badge ? paint("warning", (split ? sep : gap) + badge) : "";
  const rows = split
    ? [identity, phase + access]
    : [identity + paint("muted", gap) + phase + access];
  const last = rows.length - 1;
  if (execution.phase === "queued") {
    const reason = displayText(
      queueLabel(router.viewState, assignment, {
        header: { width, label: (parent, space) => workerLabel(parent, space, ascii) },
      }),
    );
    if (visibleWidth(rows[last] + sep + reason) <= width)
      rows[last] += paint("muted", sep + reason);
    else rows.push(paint("muted", reason));
  }
  if (execution.phase === "ended" && execution.cleanup === "unconfirmed") {
    const warning = paint("error", "cleanup unconfirmed");
    if (visibleWidth(rows[last] + sep + warning) <= width) rows[last] += sep + warning;
    else rows.push(warning);
  }

  if (router.conversation(ref).page?.partial)
    rows.push(paint("warning", "Saved before cleanup finished"));
  else if (router.interruptedCleanup(assignment)) rows.push(paint("error", "Cleanup unconfirmed"));

  const context = router.viewState.contextUsage[assignmentKey(ref)];
  const workspace = paint("accent.purple", worker.workspace);
  const rights = paint("accent.yellow", worker.access);
  let line =
    width < 50
      ? workspace + paint("muted", sep) + rights
      : paint("muted", "Workspace ") + workspace + paint("muted", sep + "Access ") + rights;
  if (context?.percent != null) {
    const percent = paint("accent.cyan", `${context.percent.toFixed(1)}%`);
    // Shorten the label before truncating a number at a resize boundary.
    const remaining = width - visibleWidth(line + percent);
    const prefix = [sep + "Context ", sep + "Ctx ", "  Ctx ", sep, " "].find(
      (value) => value.length <= remaining,
    );
    if (prefix) line += paint("muted", prefix) + percent;
    else line = workspace + " " + rights + " " + percent;
  }
  rows.push(line);
  return rows.map((row) => fit(row, width, router));
}

function conversationFocus(
  router: ScreenRouter,
  ref: AssignmentRef,
  view: ConversationView,
  options: { width: number; paint: Paint; ascii: boolean; color: string },
): string {
  const { width, paint, ascii, color } = options;
  const sep = uiText(" · ", ascii);
  const focus = paint("focus", router.transcriptFocus ? " TRANSCRIPT " : " MESSAGE ");
  const name = width >= 55 ? paint(color, " " + ref.worker + sep.trimEnd()) : "";
  const action = inputAction(router, ref);
  const hint = uiText(router.transcriptFocus ? "↑↓ scroll" : composerHint(action), ascii);
  const tone = view.follow ? "success" : view.newOutput ? "warning" : "accent.cyan";
  const progress = view.follow
    ? "following latest"
    : view.newOutput
      ? uiText("new output · scroll to bottom", ascii)
      : "reading history";
  const full =
    focus + name + paint("strong", " " + hint) + paint("muted", sep) + paint(tone, progress);
  if (visibleWidth(full) <= width) return full;

  const state = view.follow ? "latest" : view.newOutput ? "new output" : "history";
  const short = router.transcriptFocus
    ? uiText("↑↓", ascii)
    : action === "Inspect"
      ? "Commands"
      : action === "Replace"
        ? "Use /replace"
        : hint;
  for (const label of [hint, short]) {
    const left = focus + paint("strong", label);
    const gap = width - visibleWidth(left + state);
    if (gap > 0) return left + " ".repeat(gap) + paint(tone, state);
  }
  if (router.transcriptFocus) return fit(focus + paint(tone, state), width, router);
  return fit(focus + paint("strong", hint), width, router);
}

export function renderScreen(router: ScreenRouter, options: RenderOptions): string[] {
  const width = Math.max(1, options.width);
  return screenRows(router, options).map((line) =>
    options.paint("background", padded(line, width, router)),
  );
}

// The overlay adds its own margins and editor before painting the background.
export function screenRows(router: ScreenRouter, options: RenderOptions): string[] {
  const width = Math.max(1, options.width);
  const height = Math.max(1, options.height);
  const { paint } = options;
  const conversationKeys = options.conversationKeys ?? resolveConversationKeys(router.keys);
  options.hitRows?.clear();
  if (options.fleetRegions) {
    options.fleetRegions.dependencyRows = new Map();
    options.fleetRegions.list = undefined;
    options.fleetRegions.inspector = undefined;
    options.fleetRegions.filters = [];
  }
  if (router.inspection)
    return inspectRows(router.viewState, router.inspection, width, height, paint);
  if (router.actions || router.help) {
    router.completions.clear();
    return router.actions
      ? actionsPanel(router, width, height, paint)
      : helpPanel(router, width, height, paint, conversationKeys);
  }

  const ascii = options.ascii ?? asciiMode();
  const sep = uiText(" · ", ascii);
  const output: string[] = [];
  if (!router.selected && router.screen === "conversation")
    output.push(paint("accent.pink", productName(ascii) + sep + "Agents"));
  const footer: string[] = [];
  if (router.screen === "main")
    return widgetRows(router.viewState, {
      ...options,
      width,
      mode: router.mode,
      motion: router.source.capabilities.live && router.connectionAvailable ? router.motion : "off",
      completions: router.source.capabilities.live ? router.completions : undefined,
      activity: router.activity,
      progress: router.progress,
      elapsed: (ref) => router.observedElapsed(ref),
    }).slice(0, height);
  if (router.screen === "fleet") {
    output.splice(
      0,
      output.length,
      ...renderFleet(router, {
        ...options,
        ascii,
        width,
        height: Math.max(0, height - (router.notice ? 2 : 1)),
      }),
    );
  } else {
    const selected = router.selected;
    const assignment = selected ? router.viewState.assignments[assignmentKey(selected)] : undefined;
    if (!assignment && router.definition) {
      const { definition, path, digest } = router.definition;
      const body = [
        `Definition @${definition.name}`,
        definition.handoffDescription,
        `${requestedAccess(definition)}${sep}${definition.pinata.workspace}${sep}tools: ${definition.tools.join(", ") || "none"}`,
        `Return to main and send @${definition.name} <task> to start a worker.`,
        `Source: ${path}${sep}${digest}`,
        "",
        definition.instructions,
      ].flatMap((line) => lines(line, width));
      const available = Math.max(0, height - output.length - 2);
      router.definitionScroll = Math.min(
        router.definitionScroll,
        Math.max(0, body.length - available),
      );
      output.push(...body.slice(router.definitionScroll, router.definitionScroll + available));
    } else if (!assignment)
      output.push(fit("Select a worker in the fleet to browse its assignments.", width));
    else {
      const view = router.conversation();
      const worker = router.viewState.workers[assignment.ref.worker];
      const color = worker.color ?? agentAccent(worker.agent);
      const layout = { width, paint, ascii, color };
      output.push(...conversationHeader(router, assignment, layout));
      const result = router.viewState.results[assignmentKey(assignment.ref)]?.result;
      const recovery = router.recovery;
      const body = [
        ...(router.transcriptDetails
          ? [router.mode + sep + displayText(router.viewState.run)]
          : []),
        ...(result &&
        result.execution.phase === "ended" &&
        (result.execution.reason !== "completed" || !view.page?.entries.length)
          ? [
              `Result${sep}${resultStatus(result.execution)}`,
              ...(result.summary && result.summary !== result.execution.reason
                ? [result.summary]
                : []),
              "",
            ]
          : []),
        ...(router.transcriptDetails
          ? [detailRows(assignmentDetails(router.viewState, assignment, ascii), width, paint)]
          : []),
        ...(router.transcriptDetails || !view.page?.entries.length
          ? [`Task: ${assignment.task}`, ""]
          : []),
        ...(view.loading && !view.page ? [uiText("Loading retained conversation…", ascii)] : []),
        ...(view.error ? [`Conversation unavailable: ${view.error}`] : []),
        ...(view.page && router.transcriptDetails
          ? [
              `${view.page.source === "assignment" ? "Saved assignment transcript" : view.page.source === "checkpoint" ? "Live or saved session checkpoint" : "Conversation unavailable"}${view.page.artifact ? `${sep}${view.page.artifact.digest.slice(0, 12)}` : ""}`,
            ]
          : []),
        ...(view.page
          ? [
              conversationLayout(view.page.entries, {
                width,
                paint,
                layoutOwner: router,
                expanded: router.expandedTools,
                showThinking: router.showThinking,
                details: router.transcriptDetails,
                toolShortcut: conversationKeys.expandTools.join(" / "),
                thinkingShortcut: conversationKeys.toggleThinking.join(" / "),
                presentation: options.presentation,
              }),
            ]
          : []),
        ...(view.page && !view.page.complete
          ? [router.transcriptFocus ? "m load older entries" : "/more loads older entries"]
          : []),
        ...(router.mode === "observe" && router.activity.get(assignmentKey(assignment.ref))
          ? [
              "Live activity (transient excerpt)",
              safePreview(router.activity.get(assignmentKey(assignment.ref)) ?? ""),
            ]
          : []),
        ...(!view.loading && (!view.page || view.page.source === "unavailable" || view.error)
          ? [
              router.source.capabilities.control
                ? "Use /help for inspection and recovery options."
                : "Use /help for inspection options.",
            ]
          : []),
        ...(router.transcriptDetails &&
        recovery &&
        assignmentKey(recovery.ref) === assignmentKey(assignment.ref)
          ? [recoveryDetails(recovery, width, paint)]
          : []),
      ].map((line) =>
        line instanceof TranscriptRows || Array.isArray(line)
          ? line
          : conversationLines(view, line, width),
      );
      // Reserve the focus, feedback and shortcut rows even when feedback is empty.
      const available = Math.max(0, height - output.length - 3);
      const visible = view.visible(body, available, !!view.follow);
      output.push(
        ...Array.from({ length: available - visible.length }, () => ""),
        ...(options.presentation ? nativeRows(visible, paint) : visible),
      );
      footer.push(conversationFocus(router, assignment.ref, view, layout));
    }
  }
  if (router.notice || router.screen === "conversation")
    footer.push(
      fit(paint(router.noticeTone, safePreview(router.noticeForWidth(width))), width, router),
    );
  const inspectorFocus = router.screen === "fleet" && router.inspectorFocus;
  const dependencyFocus = router.focusedDependency;
  const focusedGroup = dependencyFocus === "prerequisites" || dependencyFocus === "dependents";
  const horizontal: Shortcut[] = [];
  if (router.screen === "fleet") {
    if (inspectorFocus) horizontal.push(["←", "list"]);
    else if (dependencyFocus)
      horizontal.push(["←", "fold group"], ["→", focusedGroup ? "enter group" : "show in fleet"]);
    else if (router.selectedBranchCollapsed) horizontal.push(["→", "expand branch"]);
    else if (router.selectedHasChildren) horizontal.push(["→", "first child"]);
    else if (router.hasDependencies) horizontal.push(["→", "dependencies"]);
    else if (options.fleetRegions?.inspector) horizontal.push(["→", "focus"]);
  }
  const preview = router.screen === "conversation" && !router.selected;
  const messageAction =
    router.screen === "conversation" && router.selected
      ? inputAction(router, router.selected)
      : undefined;
  const primary: Shortcut[] = router.searching
    ? [
        ["Enter", "apply"],
        ["Esc", "cancel"],
      ]
    : router.screen === "fleet"
      ? [
          ...(router.selected ? [["Enter", fleetEnterLabel(router, width)] as Shortcut] : []),
          ...(!router.selected && router.hasWorkers ? [["a", "actions"] as Shortcut] : []),
          ...(router.selected && width >= 24
            ? [["↑↓", inspectorFocus ? "scroll" : "select"] as Shortcut]
            : []),
          ["?", "help"],
          ["Esc", "back"],
        ]
      : preview
        ? [
            ["?", "help"],
            ["Esc", "back"],
          ]
        : router.transcriptFocus
          ? [
              ["Tab", "message"],
              ["?", "help"],
              ["Esc", "back"],
            ]
          : options.commandMenu
            ? [
                ["↑↓", "choose"],
                ["Tab", "insert"],
                ["Esc", "close list"],
              ]
            : [
                [
                  "Enter",
                  messageAction &&
                  !router.draft.startsWith("/") &&
                  ["Steer", "Follow up"].includes(messageAction)
                    ? messageAction.toLowerCase()
                    : "command",
                ],
                ["Tab", "transcript"],
                ["?", "help (empty message)"],
                ["Esc", "back"],
              ];
  const extra: Shortcut[] = router.searching
    ? [
        ["Ctrl+U", "clear"],
        ["Backspace", "delete"],
      ]
    : router.screen === "fleet"
      ? [
          ...(router.selected && !router.focusedDependency ? [["a", "actions"] as Shortcut] : []),
          ...horizontal,
          ...(router.canReturnToDependencyOrigin ? [["Backspace", "previous"] as Shortcut] : []),
          ...(router.selected && !router.focusedDependency
            ? [["d", router.details ? "less" : "details"] as Shortcut]
            : []),
          ...(router.hasWorkers ? [["/", "search"] as Shortcut] : []),
          ...(options.projectRuns ? [["r", "runs"] as Shortcut] : []),
        ]
      : preview
        ? [
            ["↑↓", "scroll"],
            ["PageUp/PageDown", "page"],
          ]
        : [
            ...(router.transcriptFocus
              ? ([
                  ["↑↓", "scroll"],
                  ["a", "actions"],
                  ["d", "details"],
                  ["m", "older"],
                ] as Shortcut[])
              : []),
            [conversationKeys.expandTools.join(" / "), "tools"],
            [conversationKeys.toggleThinking.join(" / "), "thinking"],
          ];
  footer.push(shortcutLine(primary, extra, width, paint, ascii, router));
  const bodyHeight = Math.max(0, height - footer.length);
  return [
    ...output.slice(0, bodyHeight),
    ...Array.from({ length: Math.max(0, bodyHeight - output.length) }, () => ""),
    ...footer,
  ].slice(0, height);
}

// Cache wrapping per view, not globally across sessions. Eviction bounds retained text.
const wrapping = new WeakMap<ConversationView, { width: number; entries: Map<string, string[]> }>();
function conversationLines(view: ConversationView, text: string, width: number): string[] {
  let cache = wrapping.get(view);
  if (!cache || cache.width !== width) {
    cache = { width, entries: new Map() };
    wrapping.set(view, cache);
  }
  const existing = cache.entries.get(text);
  if (existing) return existing;
  const result = lines(text, width);
  if (cache.entries.size >= 256) cache.entries.delete(cache.entries.keys().next().value ?? "");
  cache.entries.set(text, result);
  return result;
}
