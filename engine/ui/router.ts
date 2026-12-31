import type { Inspection } from "./inspection.ts";
import {
  dependencyLinks,
  dependencyRows,
  type DependencyGroup,
  type DependencyRow,
  type FleetLocation,
} from "./dependencies.ts";
import { deliveryFeedback, recoverySummary, type Delivery } from "./feedback.ts";
import { randomUUID } from "node:crypto";
import { resumeConversation } from "../contracts/conversation-cursor.ts";
import {
  activityTail,
  assignmentKey,
  canonicalJson,
  commandEnvelopeSchema,
  type Assignment,
  type AssignmentProgress,
  type AssignmentRef,
  type CommandEnvelope,
  type CommandReceipt,
  type Config,
  type ConversationQueryResult,
  type ConversationPreview,
  conversationPreviewSchema,
  type CoreState,
  type DefinitionSummary,
  type LeavePlan,
  type RecoveryReceipt,
  type RuntimeEvent,
  type Transition,
  type SurfaceReply,
} from "../contracts/index.ts";
import {
  assignmentAttempts,
  assignmentCount,
  assignmentOrder,
  occupiedCount,
  queuedCount,
  firstAssignmentKey,
  firstOutstandingAssignment,
  nestedWorkerIds,
  dependentAssignments,
  outstandingAssignments,
  readinessFor,
} from "../core/indexes.ts";
import { ProjectionCursor } from "../core/state.ts";
import { type RuntimeSource, surfaceError } from "../sources/runtime.ts";
import {
  composerAction,
  decisionGroups,
  fleetFilters,
  matchesFleetFilter,
  isFinished,
  needsAttention,
  projectDecisions,
  showsProgress,
  steerTarget,
  type FleetFilter,
} from "./projection.ts";
import { type PaletteName } from "./palette.ts";
import { buildTree, type TreeNode } from "./tree.ts";
import { CompletionRows } from "./completion.ts";
import { ConversationViewport } from "./viewport.ts";

function matchesSearch(
  state: CoreState,
  assignment: Assignment,
  search: string,
  withinField = !search.includes(" "),
): boolean {
  const { task, ref } = assignment;
  if (task.includes(search)) return true;
  const worker = state.workers[ref.worker];
  // IDs are lowercase ASCII. Only a query with a space can cross
  // the separator between an ID and the task.
  if (withinField)
    return (
      worker.id.includes(search) ||
      worker.agent.includes(search) ||
      task.toLowerCase().includes(search)
    );
  return `${worker.id} ${worker.agent} ${task}`.toLowerCase().includes(search);
}

export type ScreenName = "main" | "fleet" | "conversation";
export type MessageAction = "send" | "steer" | "follow_up" | "continue";
export type { DependencyGroup, DependencyRow };
export class ConversationView extends ConversationViewport {
  page?: ConversationQueryResult;
  canContinue?: boolean;
  loading = false;
  error?: string;
  refreshPending?: boolean;
  follow?: boolean;
  newOutput?: boolean;
}
type PendingMessage = {
  text: string;
  action: MessageAction;
  ref: AssignmentRef;
  envelope: CommandEnvelope;
};
export type RouterOptions = {
  ui?: Partial<Config["ui"]>;
  mode?: Config["mode"];
  changed?(): void;
  accepted?(
    receipt: Extract<CommandReceipt, { status: "accepted" }>,
    messageId?: string,
    action?: string,
  ): void;
  now?(): number;
  project?: string;
};
export type PreviewView = {
  result?: ConversationPreview;
  error?: string;
  loading: boolean;
  revision?: number;
};

// A single router owns selection and drafts across the Pi screen and standalone
// viewer. Sources own authority, execution, reconnect and full retained evidence.
export class ScreenRouter {
  private currentSource: RuntimeSource;
  get source(): RuntimeSource {
    return this.currentSource;
  }
  private cursor: ProjectionCursor;
  screen: ScreenName = "main";
  selected?: AssignmentRef;
  definition?: DefinitionSummary;
  palette: PaletteName;
  mode: Config["mode"];
  motion: Config["ui"]["motion"];
  readonly keys: Record<string, string>;
  private delivery?: Delivery;
  private stopping?: AssignmentRef[];
  recovery?: RecoveryReceipt;
  inspection?: Inspection;
  definitions?: DefinitionSummary[];
  discoveryError?: string;
  private openedFleet = false;
  private noticeText = "";
  private compactNotice?: string;
  noticeTone: "success" | "warning" = "warning";
  fleetScroll = 0;
  fleetPageSize = 1;
  fleetRenderedSelection?: string;
  inspectorFocus = false;
  inspectorScroll = 0;
  inspectorMaxScroll = 0;
  inspectorPageSize = 1;
  inspectorVisible = false;
  connectionAvailable = true;
  help = false;
  helpScroll = 0;
  focusedDependency?: string;
  private lastDependencies?: {
    selection: string;
    prerequisites?: boolean;
    dependents?: boolean;
    focused?: string;
    focusMatters: boolean;
    rows: DependencyRow[];
  };
  private readonly dependencyDisclosure = new Map<string, boolean>();
  private revealedAssignment?: AssignmentRef;
  private readonly dependencyHistory: FleetLocation[] = [];
  private conversationFleetLocation?: FleetLocation;
  private restoredExpandedGroups?: ReadonlySet<DependencyGroup>;
  private readonly workerOrder = new WeakMap<TreeNode[], AssignmentRef[]>();
  private readonly positions = new WeakMap<TreeNode[], Map<Assignment, number>>();
  private openRows?: Assignment[];
  private finishedAlerts?: Set<Assignment>;
  private fleetCache?: {
    decisions: ReturnType<typeof decisionGroups>;
    latest: CoreState["latest"];
    matched: Assignment[] | "finished";
    filter: FleetFilter;
    ascii: boolean;
    completing: number;
    revealed?: AssignmentRef;
    nodes: TreeNode[];
  };
  private beforeSearch?: ScreenRouter["fleetCache"];
  private searchCache?: {
    prior?: { search: string; matched: Assignment[] };
    workers: CoreState["workers"];
    assignments: CoreState["assignments"];
    search: string;
    all?: Assignment[];
    additions?: Assignment[];
    matched: Assignment[];
  };
  actions: boolean | { plan: LeavePlan; scroll: number } = false;
  leaving = false;
  actionIndex = 0;
  search = "";
  searchBeforeEdit = "";
  searchSelected?: AssignmentRef;
  definitionScroll = 0;
  searching = false;
  filter: FleetFilter = "unfinished";
  private filterReturn?: { filter: FleetFilter; selected?: AssignmentRef };
  readonly collapsed = new Set<string>();
  transcriptFocus = false;
  details = false;
  transcriptDetails = false;
  expandedTools = false;
  showThinking = false;
  readonly activity = new Map<string, string>();
  readonly progress = new Map<string, AssignmentProgress>();
  private readonly drafts = new Map<string, string>();
  private readonly conversations = new Map<string, ConversationView>();
  private readonly messages = new Map<string, PendingMessage>();
  private readonly listeners = new Set<() => void>();
  private readonly options: RouterOptions;
  private unsubscribe?: () => void;
  private disconnect?: () => void;
  private alive = true;
  private connected = false;
  private generation = 0;
  private readonly activitySources = new Map<
    string,
    AssignmentRef & { key: string; ordinal: number }
  >();
  private epoch: string;
  private localPalette = false;
  private readonly observedTimes = new Map<string, { start: number; end?: number }>();
  private ticker?: NodeJS.Timeout;
  private tickMs = 0;
  private covered = false;
  readonly completions = new CompletionRows(
    () => this.now(),
    () => this.updateTicker(),
  );
  private lastConversationRead = -Infinity;
  private lastPreviewRead = -Infinity;
  private previewTimer?: NodeJS.Timeout;
  private focusRequest?: AbortController;
  private patchRequest?: AbortController;
  private previewRequest?: AbortController;
  private previewGeneration = 0;
  private readonly previews = new Map<string, PreviewView>();

  constructor(source: RuntimeSource, options: RouterOptions = {}) {
    this.currentSource = source;
    this.options = options;
    const initial = source.snapshot();
    this.cursor = new ProjectionCursor(initial.snapshot);
    this.restoreProgress(initial.progress);
    this.epoch = initial.ownerEpoch;
    this.palette = options.ui?.palette ?? "inherit";
    this.mode = options.mode ?? "lean";
    this.motion = options.ui?.motion ?? "full";
    this.keys = { ...options.ui?.keys };
    this.selected = this.firstAssignment();
  }

  get state(): CoreState {
    return this.cursor.retain();
  }

  // Only for synchronous display. Use state to keep a revision across
  // another event, callback or await.
  get viewState(): CoreState {
    return this.cursor.current;
  }

  get notice(): string {
    return this.noticeText;
  }
  noticeForWidth(width: number): string {
    return this.compactNotice && width < this.noticeText.length
      ? this.compactNotice
      : this.noticeText;
  }
  get project(): string | undefined {
    return this.options.project;
  }
  set notice(text: string) {
    this.delivery = undefined;
    this.stopping = undefined;
    this.noticeText = text;
    this.compactNotice = undefined;
    this.noticeTone = "warning";
  }

  async start(): Promise<void> {
    if (this.connected || !this.alive) return;
    this.connected = true;
    const source = this.source;
    this.disconnect = source.onConnectionChange?.((connected) => {
      if (!this.alive || this.source !== source) return;
      this.connectionAvailable = connected;
      if (!connected) {
        this.cancelWorkspaceFocus();
        this.cancelPatch();
        this.actions = false;
        this.clearTiming();
        this.progress.clear();
      }
      this.cancelPreview();
      if (connected) this.notice = "Reconnected. Drafts kept.";
      else {
        const retry = this.source.reconnect ? " /reconnect refreshes access." : "";
        this.notice = "Disconnected." + retry + " Drafts and pending receipt IDs are retained.";
        this.compactNotice = this.source.reconnect
          ? "Disconnected. /reconnect"
          : "Disconnected. Drafts kept.";
      }
      this.changed();
      if (connected) {
        this.receive(this.source.snapshot());
        if (this.selected) this.preview().revision = undefined;
        this.schedulePreview();
      }
    });
    const unsubscribe = await source.subscribe((event) => {
      if (this.source === source) this.receive(event);
    });
    if (!this.alive || this.source !== source) {
      unsubscribe();
      return;
    }
    this.unsubscribe = unsubscribe;
    await this.loadSettings();
    if (this.alive && this.source.capabilities.control && !this.hasWorkers) {
      try {
        const reply = await this.source.request({
          method: "query",
          input: { kind: "definitions" },
        });
        if (reply.status === "error") this.discoveryError = reply.error.message;
        else if (reply.response.method === "query" && reply.response.result.kind === "definitions")
          this.definitions = reply.response.result.definitions;
      } catch (error) {
        this.discoveryError = surfaceError(error).message;
      }
      this.changed();
    }
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    this.updateTicker();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.completions.clear();
      this.updateTicker();
    };
  }
  private changed(): void {
    if (!this.alive) return;
    this.options.changed?.();
    for (const listener of this.listeners) listener();
  }
  private restoreProgress(progress: readonly AssignmentProgress[] = []): void {
    this.progress.clear();
    for (const item of progress) this.progress.set(assignmentKey(item.ref), item);
  }
  private receive(event: RuntimeEvent): void {
    if (!this.alive) return;
    const changedOwner = event.ownerEpoch !== this.epoch;
    if (event.kind === "progress" && changedOwner) return;
    if (changedOwner) {
      this.epoch = event.ownerEpoch;
      this.clearDependencyNavigation();
      this.dependencyDisclosure.clear();
      this.cancelPatch();
      this.generation++;
      this.activity.clear();
      this.progress.clear();
      this.activitySources.clear();
      this.cancelPreview();
      this.previews.clear();
      this.clearTiming();
      for (const conversation of this.conversations.values())
        if (conversation.page) conversation.page.cursor = undefined;
    }
    if (event.kind === "progress") {
      const key = assignmentKey(event.ref);
      const assignment = this.viewState.assignments[key];
      if (
        !this.connectionAvailable ||
        !assignment ||
        assignment.execution.phase === "ended" ||
        event.ordinal <= (this.progress.get(key)?.ordinal ?? -1)
      )
        return;
      const current = event.current?.action;
      const previous = this.progress.get(key)?.current;
      const changedTool =
        current?.kind === "tool" &&
        (previous?.action.kind !== "tool" ||
          previous.action.name !== current.name ||
          previous.startedAt !== event.current?.startedAt);
      this.progress.set(key, event);
      if (changedTool && this.source.capabilities.live) this.completions.toolChanged(key);
      if (this.screen === "conversation" || this.covered) return;
      if (
        this.completions.mayShow(key) ||
        (this.screen === "fleet" && this.selected && assignmentKey(this.selected) === key)
      )
        this.changed();
      return;
    }
    if (event.kind === "activity") {
      if (this.mode === "lean") return;
      // Owner changes clear the whole table. A source's ordinal spans
      // assignments, but its encoded key is reusable only for the same ref.
      const { source, ref, ordinal } = event;
      const previous = this.activitySources.get(source);
      if (previous && previous.ordinal >= ordinal) return;
      let key: string;
      if (
        previous &&
        previous.run === ref.run &&
        previous.worker === ref.worker &&
        previous.assignment === ref.assignment
      ) {
        key = previous.key;
        previous.ordinal = ordinal;
      } else {
        key = assignmentKey(ref);
        this.activitySources.set(source, { ...ref, key, ordinal });
        if (this.activitySources.size > 256)
          this.activitySources.delete(this.activitySources.keys().next().value ?? "");
      }
      this.activity.set(
        key,
        activityTail(event.snapshot ? "" : (this.activity.get(key) ?? ""), event.text),
      );
      const evicted = this.activity.size > 64 ? this.activity.keys().next().value : undefined;
      if (evicted !== undefined) this.activity.delete(evicted);
      // Only the Pi widget and transcript render transient excerpts. Fleet uses
      // structured progress and retained message previews instead.
      if (this.covered || this.screen === "fleet") return;
      if (changedOwner || this.showsActivity(key) || (evicted && this.showsActivity(evicted)))
        this.changed();
      return;
    }
    const previous = this.viewState;
    let edited: Assignment | undefined;
    let blocked: AssignmentRef[] = [];
    if (event.kind === "snapshot") {
      if (!changedOwner && event.revision < this.viewState.revision) return;
      if (event.revision !== this.viewState.revision) this.clearTiming();
      this.cursor = new ProjectionCursor(event.snapshot);
      this.restoreProgress(event.progress);
    } else if (!changedOwner && event.revision <= this.viewState.revision) return;
    else if (!changedOwner && event.revision === this.viewState.revision + 1) {
      // The cursor may reuse its private tables. Read readiness before advancing.
      const { transition } = event;
      if (transition.kind === "settled") {
        const key = assignmentKey(transition.result.ref);
        blocked = dependentAssignments(previous, key)
          .filter((row) => readinessFor(previous, assignmentKey(row.ref)) === "dependency")
          .map((row) => row.ref);
      }
      edited = this.cursor.advance(transition, event.revision);
      projectDecisions(previous, this.viewState, transition);
    } else {
      // A gap or a new owner requires an authoritative reset. Ordinary commits
      // use the shared reducer without copying the full retained run state.
      this.clearTiming();
      this.receive(this.source.snapshot());
      return;
    }
    // Questions and control events can reorder links even when
    // the cursor reuses its assignment table.
    this.lastDependencies = undefined;
    // Single additions can reuse the cursor's private assignment table.
    // The sequence counter still advances on every admission.
    const added = previous.nextSequence !== this.viewState.nextSequence;
    const assignmentsChanged =
      added || edited !== undefined || previous.assignments !== this.viewState.assignments;
    if (assignmentsChanged || event.kind === "snapshot") {
      const admitted =
        event.kind === "committed" && event.transition.kind === "accepted" && added
          ? event.transition.assignments
          : undefined;
      this.refreshFleetRows(edited, admitted);
    }
    if (event.kind === "committed" && !this.affectsView(event.transition, edited)) return;
    if (event.kind === "committed" && this.source.capabilities.live && this.connectionAvailable)
      this.completions.observe(event.transition, this.viewState);
    if (event.kind === "committed" && event.transition.kind === "assignment_state") {
      const key = assignmentKey(event.transition.ref);
      if (edited?.execution.phase === "queued") this.observedTimes.set(key, { start: this.now() });
    }
    if (event.kind === "committed" && event.transition.kind === "settled") {
      const from = event.transition.result.ref;
      const key = assignmentKey(from);
      const timing = this.observedTimes.get(key);
      if (timing && timing.end === undefined) timing.end = this.now();
      this.progress.delete(key);
      const targets = blocked.filter(
        (ref) => readinessFor(this.viewState, assignmentKey(ref)) === "ready",
      );
      if (targets.length && this.source.capabilities.live && this.connectionAvailable)
        this.completions.released(from, targets, this.motion);
    }
    if (event.kind === "snapshot" || assignmentsChanged) this.updateTicker();
    // Never retarget an open stop menu when the selected assignment settles
    // or the affected workers change while the user is choosing a scope.
    if (this.actions && assignmentsChanged) {
      const changed = edited
        ? (edited.execution.phase === "ended") !==
          (this.viewState.assignments[assignmentKey(edited.ref)].execution.phase === "ended")
        : added ||
          Object.keys(previous.assignments).length !==
            Object.keys(this.viewState.assignments).length ||
          Object.entries(previous.assignments).some(
            ([key, assignment]) =>
              (assignment.execution.phase === "ended") !==
              (this.viewState.assignments[key]?.execution.phase === "ended"),
          );
      if (changed) {
        this.actions = false;
        this.notice = "Fleet changed. Reopen actions to check the stop scope.";
      }
    }
    if (previous.config?.digest !== this.viewState.config?.digest)
      void this.loadSettings().catch((error: unknown) => this.fail(error));
    this.refreshFeedback();
    if (!this.selected && !this.definition) this.selected = this.firstAssignment();
    const previousSelection = this.selected && assignmentKey(this.selected);
    if (this.screen === "fleet") {
      this.reconcileSelection(previousSelection);
      if (previousSelection !== (this.selected && assignmentKey(this.selected))) {
        this.cancelWorkspaceFocus();
        this.cancelPatch();
        this.actions = false;
        this.cancelPreview();
        this.inspectorScroll = 0;
        this.focusedDependency = undefined;
        this.restoredExpandedGroups = undefined;
      }
    }
    this.changed();
    const selected = this.selected && assignmentKey(this.selected);
    const changed = event.kind === "snapshot" || this.transcriptChanged(event.transition, selected);
    if (changed || previousSelection !== selected) this.schedulePreview();
    if (this.screen === "conversation" && changed)
      void this.loadConversation().catch((error: unknown) => this.fail(error));
  }

  interruptedCleanup(assignment: Assignment): boolean {
    if (assignment.execution.phase === "ended" || assignment.execution.phase === "queued")
      return false;
    if (this.source.recoveryBlocker?.(assignment.ref)) return true;
    const attempt = assignmentAttempts(this.viewState, assignmentKey(assignment.ref)).at(-1);
    if (!attempt || attempt.cleanup?.status === "stopped") return false;
    return (
      attempt.cleanup?.status === "unconfirmed" ||
      (!!attempt.outcome &&
        (!this.source.capabilities.live || attempt.attempt.ownerEpoch !== this.epoch))
    );
  }

  private showsActivity(key: string): boolean {
    if (this.screen === "conversation")
      return this.selected !== undefined && assignmentKey(this.selected) === key;
    // In the widget a running action takes precedence over its excerpt.
    // Keep the text current for the first frame after that action ends.
    return (
      this.completions.mayShow(key) &&
      !(this.progress.get(key)?.current && showsProgress(this.viewState.assignments[key]))
    );
  }

  // Always reduce the committed event. Skip selection, preview and paint work
  // only when its fields cannot change this screen, its actions or feedback.
  private affectsView(transition: Transition, edited: Assignment | undefined): boolean {
    const details =
      this.screen === "fleet"
        ? this.details
        : this.screen === "conversation" && this.transcriptDetails;
    const selected = (ref: AssignmentRef) =>
      this.selected !== undefined && assignmentKey(this.selected) === assignmentKey(ref);
    switch (transition.kind) {
      case "effect_intent":
      case "effect_observed": {
        // An unresolved effect can change the readiness of a queued row.
        const effect =
          transition.kind === "effect_intent"
            ? transition.effect
            : this.viewState.effects[transition.effectId].effect;
        return this.viewState.assignments[assignmentKey(effect.ref)].execution.phase === "queued";
      }
      case "workspace_prepared":
      case "workspace_recovered":
      case "workspace_captured":
      case "backend_enrolled":
        return false;
      case "cleanup_observed":
        if (edited || transition.receipt.status === "unconfirmed") return true;
      // falls through
      case "attempt_outcome": {
        const { attempt } = this.viewState.attempts[transition.attemptId];
        return attempt.ownerEpoch !== this.epoch || (details && selected(attempt.ref));
      }
      case "inbox_not_delivered":
      case "inbox_state":
        return this.delivery?.id === transition.messageId;
      case "notification_acknowledged":
      case "outbox_state":
        return details;
      case "attempt_started":
        return details && selected(transition.attempt.ref);
      case "model_observed":
      case "usage_observed":
        return details && selected(this.viewState.attempts[transition.attemptId].attempt.ref);
      case "context_observed":
        return (
          this.screen === "main" ||
          ((details || this.screen === "conversation") &&
            selected(this.viewState.attempts[transition.attemptId].attempt.ref))
        );
      case "response_observed":
        return (
          this.screen !== "main" &&
          selected(this.viewState.attempts[transition.attemptId].attempt.ref)
        );
      case "session_checkpoint":
        return this.selected?.worker === transition.worker;
      default:
        return true;
    }
  }

  private transcriptChanged(transition: Transition, selected?: string): boolean {
    if (!selected) return false;
    if (transition.kind === "settled") return assignmentKey(transition.result.ref) === selected;
    if (
      transition.kind !== "response_observed" &&
      transition.kind !== "attempt_outcome" &&
      transition.kind !== "cleanup_observed"
    )
      return false;
    const { attempt } = this.viewState.attempts[transition.attemptId];
    return assignmentKey(attempt.ref) === selected;
  }

  get hasDependencies(): boolean {
    const selected = this.selected && this.viewState.assignments[assignmentKey(this.selected)];
    return Boolean(
      selected &&
      (selected.after.length ||
        dependentAssignments(this.viewState, assignmentKey(selected.ref)).length),
    );
  }
  dependencyRows(): readonly DependencyRow[] {
    const ref = this.selected;
    if (!ref || this.selectedBranchCollapsed) return [];
    const state = this.viewState;
    const selection = assignmentKey(ref);
    const disclosure = (group: DependencyGroup) =>
      this.dependencyDisclosure.get(this.disclosureKey(ref, group)) ??
      (this.restoredExpandedGroups?.has(group) || undefined);
    const prerequisites = disclosure("prerequisites");
    const dependents = disclosure("dependents");
    const focused = this.focusedDependency;
    const previous = this.lastDependencies;
    if (
      previous?.selection === selection &&
      previous.prerequisites === prerequisites &&
      previous.dependents === dependents &&
      (!previous.focusMatters || previous.focused === focused)
    )
      return previous.rows;
    const rows = dependencyRows(state, dependencyLinks(state, ref), disclosure, focused);
    // Focus only changes default disclosure for a fully completed group.
    const focusMatters = rows.some(
      (row) =>
        row.kind === "group" && row.total === row.completed && disclosure(row.group) === undefined,
    );
    this.lastDependencies = { selection, prerequisites, dependents, focused, focusMatters, rows };
    return rows;
  }
  private disclosureKey(ref: AssignmentRef, group: DependencyGroup): string {
    return group + assignmentKey(ref);
  }
  private toggleDependencyGroup(group: DependencyGroup, expanded?: boolean): void {
    if (!this.selected) return;
    const row = this.dependencyRows().find((row) => row.kind === "group" && row.group === group);
    if (row?.kind !== "group") return;
    this.dependencyDisclosure.set(
      this.disclosureKey(this.selected, group),
      expanded ?? !row.expanded,
    );
    this.focusDependency(group);
  }
  private cancelWorkspaceFocus(): void {
    this.focusRequest?.abort();
    this.focusRequest = undefined;
  }
  private focusDependency(key?: string): void {
    this.cancelWorkspaceFocus();
    this.focusedDependency = key;
    this.changed();
  }
  get fleetEnterRef(): AssignmentRef | undefined {
    if (!this.focusedDependency) return this.selected;
    return this.viewState.assignments[this.focusedDependency]?.ref;
  }
  canFocusWorkspace(ref: AssignmentRef | undefined): boolean {
    return Boolean(
      ref &&
      this.connectionAvailable &&
      this.source.capabilities.live &&
      this.source.focusWorkspace &&
      this.viewState.workers[ref.worker]?.backend === "herdr-pi" &&
      this.viewState.assignments[assignmentKey(ref)]?.execution.phase === "running",
    );
  }
  async openFleetSelection(): Promise<void> {
    const ref = this.fleetEnterRef;
    if (!ref) {
      if (this.focusedDependency) this.activateDependency();
      return;
    }
    if (!this.canFocusWorkspace(ref) || !this.source.focusWorkspace) {
      this.navigate("conversation", ref);
      return;
    }
    if (this.focusRequest) return;
    const request = new AbortController();
    this.focusRequest = request;
    try {
      if (
        await this.source.focusWorkspace(
          ref,
          AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
        )
      )
        return;
    } catch {
      // A worker may close its workspace while Enter is being handled.
    } finally {
      if (this.focusRequest === request) this.focusRequest = undefined;
    }
    if (!request.signal.aborted) {
      this.navigate("conversation", ref);
      this.notice = "Herdr workspace unavailable. Opened the assignment conversation.";
      this.changed();
    }
  }
  activateDependency(key = this.focusedDependency): void {
    const row = this.dependencyRows().find((row) => row.key === key);
    if (!row) return;
    if (row.kind === "group") this.toggleDependencyGroup(row.group);
    else {
      this.focusedDependency = row.key;
      this.navigate("conversation", row.assignment.ref);
    }
  }
  get selectedHasChildren(): boolean {
    const nodes = this.fleetNodes(this.fleetCache?.ascii);
    return nodes[this.fleetIndex(this.selected, nodes)]?.hasChildren ?? false;
  }
  moveFleetBranch(direction: "left" | "right"): void {
    if (!this.selected) return;
    const parent = this.viewState.workers[this.selected.worker]?.parentAssignment;
    if (direction === "left") {
      if (this.focusedDependency) {
        const focused = this.dependencyRows().find((row) => row.key === this.focusedDependency);
        if (focused)
          this.dependencyDisclosure.set(this.disclosureKey(this.selected, focused.group), false);
        this.focusDependency();
      } else if (parent && this.fleetIndex(parent) >= 0) {
        this.revealedAssignment = undefined;
        const key = assignmentKey(parent);
        this.collapsed.add(key);
        this.clearFleetTree();
        if (this.fleetIndex(parent) < 0) this.revealedAssignment = parent;
        this.navigate("fleet", parent);
      } else if (
        !this.selectedBranchCollapsed &&
        (this.selectedHasChildren || this.hasDependencies)
      ) {
        this.collapse(true);
      }
      return;
    }
    if (this.selectedBranchCollapsed) return this.collapse(false);
    if (!this.focusedDependency && this.selectedHasChildren) {
      const key = assignmentKey(this.selected);
      const child = this.fleetNodes().find(({ assignment }) => {
        const childParent = this.viewState.workers[assignment.ref.worker]?.parentAssignment;
        return childParent && assignmentKey(childParent) === key;
      });
      if (child) {
        this.navigate("fleet", child.assignment.ref);
        return;
      }
    }
    const rows = this.dependencyRows();
    const focused = rows.find((row) => row.key === this.focusedDependency);
    if (focused?.kind === "link") {
      this.followDependency(focused.key);
      return;
    }
    const groups = rows.filter((row) => row.kind === "group");
    const group = focused ?? (groups.length === 1 ? groups[0] : undefined);
    if (!group) {
      if (groups.length) this.focusDependency(groups[0].key);
      else if (this.inspectorVisible) {
        this.inspectorFocus = true;
        this.changed();
      }
      return;
    }
    if (!group.expanded) this.toggleDependencyGroup(group.key, true);
    const links = group.expanded ? rows : this.dependencyRows();
    const first = links.find((row) => row.kind === "link" && row.group === group.group);
    this.focusDependency(first?.key ?? group.key);
  }
  private captureFleetLocation(): FleetLocation | undefined {
    if (!this.selected) return undefined;
    const expandedGroups = this.dependencyRows().flatMap((row) =>
      row.kind === "group" && row.expanded ? [row.group] : [],
    );
    return {
      ref: this.selected,
      focusedDependency: this.focusedDependency,
      revealedAssignment: this.revealedAssignment,
      expandedGroups: new Set(expandedGroups),
      scroll: this.fleetScroll,
      renderedSelection: this.fleetRenderedSelection,
      inspectorFocus: this.inspectorFocus,
      inspectorScroll: this.inspectorScroll,
    };
  }
  followDependency(key = this.focusedDependency): void {
    const target = dependencyLinks(this.viewState, this.selected).find((link) => link.key === key);
    if (!target) return;
    const origin = this.captureFleetLocation();
    if (!origin) return;
    this.dependencyHistory.push(origin);
    this.revealedAssignment = target.assignment.ref;
    this.navigate("fleet", target.assignment.ref);
  }
  get canReturnToDependencyOrigin(): boolean {
    return this.dependencyHistory.length > 0;
  }
  returnToDependencyOrigin(): void {
    const origin = this.dependencyHistory.pop();
    if (origin) this.navigate("fleet", undefined, origin);
  }
  clearDependencyNavigation(): void {
    this.cancelWorkspaceFocus();
    this.focusedDependency = undefined;
    this.revealedAssignment = undefined;
    this.dependencyHistory.length = 0;
    this.conversationFleetLocation = undefined;
    this.restoredExpandedGroups = undefined;
  }
  handoff(ascii: boolean): string | undefined {
    return this.completions.handoff(this.selected, ascii, this.motion);
  }
  private fail(error: unknown): void {
    this.notice = surfaceError(error).message;
    this.changed();
  }

  navigate(screen: ScreenName, ref?: AssignmentRef, location?: FleetLocation): boolean {
    if (screen === "fleet" && this.screen === "conversation" && !ref)
      location ??= this.conversationFleetLocation;
    if (location && !Object.hasOwn(this.viewState.assignments, assignmentKey(location.ref)))
      location = undefined;
    if (location) ref = location.ref;
    if (
      ref &&
      (ref.run !== this.viewState.run ||
        !Object.hasOwn(this.viewState.assignments, assignmentKey(ref)))
    ) {
      this.notice = "That assignment is unavailable in this run";
      this.changed();
      return false;
    }
    this.cancelWorkspaceFocus();
    this.cancelPatch();
    this.inspection = undefined;
    if (screen === "conversation" && this.screen === "fleet")
      this.conversationFleetLocation = this.captureFleetLocation();
    else if (screen !== "conversation") this.conversationFleetLocation = undefined;
    this.focusedDependency = undefined;
    this.restoredExpandedGroups = location?.expandedGroups;
    const previous = this.selected && assignmentKey(this.selected);
    if (this.noticeTone === "success" || (ref && previous !== assignmentKey(ref) && this.delivery))
      this.notice = "";
    if (ref) {
      this.selected = { ...ref };
      this.definition = undefined;
    }
    if (screen === "fleet") {
      if (!this.openedFleet) {
        if (
          !this.search &&
          this.filter === "unfinished" &&
          this.assignmentCount &&
          !this.unfinishedAssignments().length
        )
          this.filter = "finished";
        this.openedFleet = true;
      }
      if (location) {
        this.revealedAssignment = location.revealedAssignment;
        if (this.fleetIndex(location.ref) < 0) this.revealedAssignment = location.ref;
      } else if (
        ref &&
        this.revealedAssignment &&
        assignmentKey(ref) !== assignmentKey(this.revealedAssignment)
      ) {
        const wasVisible = this.fleetIndex(ref) >= 0;
        this.revealedAssignment = undefined;
        if (wasVisible && this.fleetIndex(ref) < 0) this.revealedAssignment = ref;
      }
      this.definition = undefined;
      this.selectVisible();
    }
    if (this.screen !== screen) this.completions.clear();
    this.screen = screen;
    if (location) {
      this.focusedDependency = location.focusedDependency;
      if (
        this.focusedDependency &&
        !this.dependencyRows().some((row) => row.key === this.focusedDependency)
      )
        this.focusedDependency = undefined;
      this.fleetScroll = location.scroll;
      this.fleetRenderedSelection = location.renderedSelection;
      this.inspectorFocus = location.inspectorFocus;
      this.inspectorScroll = location.inspectorScroll;
    } else if (previous !== (this.selected && assignmentKey(this.selected)))
      this.inspectorScroll = 0;
    this.cancelPreview();
    if (screen === "conversation" && this.selected) {
      const view = this.conversation();
      view.follow = true;
      view.newOutput = false;
    }
    this.generation++;
    this.updateTicker();
    this.changed();
    if (screen === "fleet") this.schedulePreview();
    if (screen === "conversation" && this.selected)
      void this.loadConversation().catch((error: unknown) => this.fail(error));
    return true;
  }
  cycleWorker(direction: number): void {
    if (this.screen === "fleet") {
      const nodes = this.fleetNodes(this.fleetCache?.ascii);
      let visible = this.workerOrder.get(nodes);
      if (!visible) {
        // Preserve the first appearance of each worker in the tree but
        // visit its last visible assignment. New filters produce new nodes.
        const last = new Map<string, AssignmentRef>();
        for (const { assignment } of nodes) last.set(assignment.ref.worker, assignment.ref);
        visible = [...last.values()];
        this.workerOrder.set(nodes, visible);
      }
      if (!visible.length) return;
      const index = this.selected
        ? visible.findIndex((ref) => ref.worker === this.selected?.worker)
        : 0;
      this.navigate(this.screen, visible[(index + direction + visible.length) % visible.length]);
      return;
    }
    const workers = Object.keys(this.viewState.workers);
    if (!workers.length) return;
    const selected = this.selected ? workers.indexOf(this.selected.worker) : 0;
    const worker = workers[(selected + direction + workers.length) % workers.length];
    this.navigate(this.screen, {
      run: this.viewState.run,
      worker,
      assignment: this.viewState.latest[worker],
    });
  }
  cycleAssignment(direction: number): void {
    if (!this.selected) return;
    const { worker, assignment } = this.selected;
    // The reducer accepts exactly latest + 1 and never renumbers history.
    const latest = this.viewState.latest[worker];
    if (!latest) return;
    const next = (assignment - 1 + direction) % latest;
    this.navigate("conversation", {
      ...this.selected,
      assignment: (next < 0 ? next + latest : next) + 1,
    });
  }
  // A reveal, collapse or filter creates new nodes. Within that projection
  // the same lookup drives navigation, selection and the visible row window.
  fleetIndex(
    ref: AssignmentRef | undefined,
    nodes = this.fleetNodes(this.fleetCache?.ascii),
  ): number {
    if (!ref) return -1;
    const assignment = this.viewState.assignments[assignmentKey(ref)];
    if (!assignment) return -1;
    let positions = this.positions.get(nodes);
    if (!positions) {
      // A new team usually keeps focus in the first few rows. Finished
      // also uses the complete index to track edits outside the filter.
      if (this.filter !== "finished") {
        const end = Math.min(24, nodes.length);
        for (let i = 0; i < end; i++) if (nodes[i].assignment === assignment) return i;
      }
      positions = new Map();
      for (let i = 0; i < nodes.length; i++) positions.set(nodes[i].assignment, i);
      this.positions.set(nodes, positions);
    }
    return positions.get(assignment) ?? -1;
  }
  // Commits often arrive between frames. A direct match stays visible
  // unless a collapsed ancestor can hide it.
  private reconcileSelection(key: string | undefined): void {
    const state = this.viewState;
    const row = key && state.assignments[key];
    if (
      row &&
      !(this.collapsed.size && state.workers[row.ref.worker].parentAssignment) &&
      matchesFleetFilter(state, row, this.filter) &&
      (!this.search || matchesSearch(state, row, this.search.toLowerCase()))
    )
      return;
    // When focus leaves a flat queue we only need its first remaining
    // row. Branches, reveals and searches need the actual tree.
    if (
      (this.filter === "unfinished" || this.filter === "queued") &&
      !this.search &&
      !this.searching &&
      !this.revealedAssignment &&
      !nestedWorkerIds(state).length
    ) {
      this.selected = firstOutstandingAssignment(state, this.filter)?.ref;
      return;
    }
    this.selectVisible();
  }
  // The next admission can still change the counters even while no
  // row can appear in this filter. A revealed dependency can bypass it.
  private mayHaveFleetRows(): boolean {
    if (this.revealedAssignment) return true;
    const state = this.viewState;
    switch (this.filter) {
      case "working":
        return occupiedCount(state) > 0;
      case "finished":
        return queuedCount(state) + occupiedCount(state) < this.assignmentCount;
      case "attention":
        return queuedCount(state) < this.assignmentCount || decisionGroups(state).bySender.size > 0;
      case "queued":
        return queuedCount(state) > 0;
      case "unfinished":
        return queuedCount(state) + occupiedCount(state) > 0;
    }
  }
  private selectVisible(): void {
    const nodes = this.fleetNodes(this.fleetCache?.ascii);
    if (!nodes.length) {
      this.selected = undefined;
      return;
    }
    if (this.fleetIndex(this.selected, nodes) >= 0) return;
    // Ancestors are included for context, prefer an actual match.
    const matches = this.search ? new Set(this.matchingAssignments()) : undefined;
    const first = nodes.find(
      ({ assignment }) =>
        (!matches || matches.has(assignment)) &&
        matchesFleetFilter(this.viewState, assignment, this.filter),
    );
    this.selected = (first ?? nodes[0])?.assignment.ref;
  }
  fleetAssignments(): Assignment[] {
    return this.visibleFleet().map((node) => node.assignment);
  }
  visibleFleet(): readonly TreeNode[] {
    return this.fleetNodes(this.fleetCache?.ascii);
  }
  private firstAssignment(): AssignmentRef | undefined {
    const first = firstAssignmentKey(this.viewState);
    return first ? this.viewState.assignments[first].ref : undefined;
  }
  get hasWorkers(): boolean {
    return this.assignmentCount > 0 || Object.keys(this.viewState.workers).length > 0;
  }
  get assignmentCount(): number {
    return assignmentCount(this.viewState);
  }
  unfinishedAssignments(): Assignment[] {
    return (this.openRows ??= outstandingAssignments(this.viewState));
  }
  get finishedAttentionCount(): number {
    return this.finishedAttention().size;
  }
  private finishedAttention(): ReadonlySet<Assignment> {
    if (!this.finishedAlerts) {
      this.finishedAlerts = new Set();
      const state = this.viewState;
      for (const key of assignmentOrder(state)) {
        const row = state.assignments[key];
        if (isFinished(row) && needsAttention(state, row)) this.finishedAlerts.add(row);
      }
    }
    return this.finishedAlerts;
  }
  private clearFleetTree(): void {
    this.fleetCache = undefined;
    this.beforeSearch = undefined;
  }
  // A change to execution leaves all searchable fields intact. Refresh
  // a match so the caller sees the new row. A snapshot replaces all rows.
  private refreshSearch(added?: readonly Assignment[], edited?: Assignment): void {
    const cached = this.searchCache;
    const state = this.viewState;
    if (
      !cached?.search ||
      !this.search ||
      (!added && !edited) ||
      (edited && matchesSearch(state, edited, cached.search))
    ) {
      this.searchCache = undefined;
      return;
    }
    if (!edited || (cached.prior && matchesSearch(state, edited, cached.prior.search)))
      cached.prior = undefined;
    cached.all = undefined;
    cached.assignments = state.assignments;
    cached.workers = state.workers;
    // Admission appends in sequence order. Collect hits until a frame
    // needs them, without mutating results already returned to a caller.
    if (!added) return;
    for (const assignment of added) {
      const row = state.assignments[assignmentKey(assignment.ref)];
      if (matchesSearch(state, row, cached.search)) {
        cached.additions ??= [];
        cached.additions.push(row);
      }
    }
  }

  private refreshFleetRows(edited?: Assignment, added?: readonly Assignment[]): void {
    this.refreshSearch(added, edited);
    // An active worker can appear on Finished as a parent or a revealed
    // dependency. Keep the tree only if we know the edited row was absent
    // and it still doesn't belong. New assignments and snapshots reset it.
    const cached = this.fleetCache;
    if (
      edited &&
      cached?.matched === "finished" &&
      !isFinished(this.viewState.assignments[assignmentKey(edited.ref)]) &&
      this.positions.get(cached.nodes)?.has(edited) === false
    )
      this.beforeSearch = undefined;
    else this.clearFleetTree();
    this.openRows = undefined;
    if (!edited) {
      this.finishedAlerts = undefined;
      return;
    }
    if (!this.finishedAlerts) return;
    const state = this.viewState;
    const alerts = this.finishedAlerts;
    function update(ref: AssignmentRef) {
      const row = state.assignments[assignmentKey(ref)];
      if (!row || !isFinished(row)) return;
      if (needsAttention(state, row)) alerts.add(row);
      else alerts.delete(row);
    }
    alerts.delete(edited);
    update(edited.ref);
    // A historical failure stops needing attention when its last queued
    // dependent starts or settles. Admission and snapshots reset the set.
    if (edited.execution.phase === "queued") for (const ref of edited.after) update(ref);
  }
  fleetNodes(ascii = false, showCompletions = false): TreeNode[] {
    const completing = showCompletions && this.filter !== "finished" ? this.completions.size : 0;
    if (!completing && !this.mayHaveFleetRows()) return [];
    const matched = this.search
      ? this.matchingAssignments()
      : this.filter === "finished"
        ? "finished"
        : this.unfinishedAssignments();
    // Keep the tree Esc can restore only while editing. Both trees expire
    // on a new snapshot, assignment change or branch toggle.
    if (this.searching) this.beforeSearch ??= this.fleetCache;
    else if (this.beforeSearch) {
      if (this.beforeSearch.matched === matched) this.fleetCache = this.beforeSearch;
      this.beforeSearch = undefined;
    }
    const cached = this.fleetCache;
    const decisions = decisionGroups(this.viewState);
    const { latest } = this.viewState;
    if (
      cached?.matched === matched &&
      (this.filter !== "attention" ||
        (cached.decisions === decisions && cached.latest === latest)) &&
      cached.completing === completing &&
      cached.filter === this.filter &&
      cached.revealed === this.revealedAssignment &&
      cached.ascii === ascii
    )
      return cached.nodes;
    const source = matched === "finished" ? this.matchingAssignments() : matched;
    const include =
      this.filter === "unfinished" &&
      !completing &&
      !this.revealedAssignment &&
      (!this.search ||
        queuedCount(this.viewState) + occupiedCount(this.viewState) === this.assignmentCount)
        ? source
        : source.filter(
            (assignment) =>
              matchesFleetFilter(this.viewState, assignment, this.filter) ||
              (this.search &&
                completing > 0 &&
                this.completions.has(assignmentKey(assignment.ref))),
          );
    // Without a search only two kinds of finished rows belong alongside
    // active work. A clean success can animate but never needs attention.
    if (!this.search && (completing || this.filter === "attention")) {
      const size = include.length;
      if (this.filter === "attention")
        for (const row of this.finishedAttention()) include.push(row);
      if (completing)
        for (const key of this.completions.finishing())
          include.push(this.viewState.assignments[key]);
      if (include.length !== size) include.sort((a, b) => a.sequence - b.sequence);
    }
    // The query may have removed rows only from other filters. Reuse
    // the layout and navigation indexes when every visible row is identical.
    if (
      cached?.ascii === ascii &&
      cached.filter === this.filter &&
      !this.revealedAssignment &&
      !cached.revealed &&
      !this.collapsed.size &&
      cached.nodes.length === include.length &&
      include.every((row, index) => row === cached.nodes[index].assignment)
    ) {
      this.fleetCache = { ...cached, decisions, latest, matched, completing };
      return cached.nodes;
    }
    const revealedPath = new Set<string>();
    let revealed = this.revealedAssignment;
    if (revealed) {
      const extra = this.viewState.assignments[assignmentKey(revealed)];
      if (extra && !include.includes(extra)) {
        include.push(extra);
        include.sort((a, b) => a.sequence - b.sequence);
      }
    }
    while (revealed) {
      const key = assignmentKey(revealed);
      if (revealedPath.has(key)) break;
      revealedPath.add(key);
      revealed = this.viewState.workers[revealed.worker]?.parentAssignment;
    }
    const nodes = buildTree(this.viewState, include, { ascii });
    const hidden = new Set<string>();
    const visible = this.collapsed.size
      ? nodes.filter((node) => {
          const assignment = node.assignment;
          const parent = this.viewState.workers[assignment.ref.worker].parentAssignment;
          if (!parent) return true;
          const key = assignmentKey(assignment.ref);
          const parentKey = assignmentKey(parent);
          if (!revealedPath.has(key) && (hidden.has(parentKey) || this.collapsed.has(parentKey))) {
            hidden.add(key);
            return false;
          }
          return true;
        })
      : nodes;
    this.fleetCache = {
      completing,
      decisions,
      latest,
      matched,
      filter: this.filter,
      ascii,
      revealed: this.revealedAssignment,
      nodes: visible,
    };
    return visible;
  }
  moveFleetSelection(amount: number): void {
    if (this.focusedDependency || amount > 0) {
      const dependencies = this.dependencyRows();
      const index = !this.focusedDependency
        ? -1
        : dependencies.findIndex((row) => row.key === this.focusedDependency);
      const next = dependencies[index + amount];
      if (next) return this.focusDependency(next.key);
      if (index >= 0 && amount < 0) return this.focusDependency();
    }
    const rows = this.fleetNodes(this.fleetCache?.ascii);
    const index = this.fleetIndex(this.selected, rows);
    const next = rows[index < 0 ? 0 : index + amount];
    if (next) this.navigate("fleet", next.assignment.ref);
  }
  matchingAssignments(): Assignment[] {
    const previous = this.searchCache;
    const cached =
      previous?.assignments === this.viewState.assignments &&
      previous.workers === this.viewState.workers
        ? previous
        : undefined;
    const search = this.search.toLowerCase();
    if (cached?.additions) {
      cached.matched = cached.matched.concat(cached.additions);
      cached.additions = undefined;
    }
    if (cached?.search === search) return cached.matched;
    // An extension of a miss still misses. Keep the shorter prefix so
    // backspace can reuse it too. Admissions above may add new matches.
    if (cached && !cached.matched.length && search.startsWith(cached.search)) return cached.matched;
    if (cached?.prior?.search === search) {
      const { matched } = cached.prior;
      this.searchCache = { ...cached, search, matched, prior: undefined };
      return matched;
    }
    // Only a prefix extension after case folding can narrow the last result.
    // Reuse its identity when all rows match so typing keeps the same tree.
    const narrower = cached && search.startsWith(cached.search);
    const source = narrower
      ? cached.matched
      : (cached?.all ??
        assignmentOrder(this.viewState).map((key) => this.viewState.assignments[key]));
    const withinField = !search.includes(" ");
    const filtered = search
      ? source.filter((assignment) =>
          matchesSearch(this.viewState, assignment, search, withinField),
        )
      : source;
    const matched = filtered.length === source.length ? source : filtered;
    this.searchCache = {
      prior:
        this.searching && narrower ? { search: cached.search, matched: cached.matched } : undefined,
      assignments: this.viewState.assignments,
      workers: this.viewState.workers,
      search,
      matched,
      all: narrower ? cached.all : source,
    };
    return matched;
  }
  setFilter(filter: FleetFilter): void {
    this.openedFleet = true;
    this.clearDependencyNavigation();
    this.filter = filter;
    this.fleetScroll = 0;
    this.inspectorFocus = false;
    this.inspectorScroll = 0;
    this.refreshView();
  }
  cycleFilter(): void {
    this.filterReturn = undefined;
    this.setFilter(fleetFilters[(fleetFilters.indexOf(this.filter) + 1) % fleetFilters.length]);
  }
  toggleFilter(filter: "queued" | "finished"): void {
    if (this.filter === filter) {
      const previous = this.filterReturn;
      this.filterReturn = undefined;
      this.setFilter(previous?.filter ?? "unfinished");
      const selected = previous?.selected;
      if (selected && this.fleetIndex(selected) >= 0) this.navigate("fleet", selected);
      return;
    }
    this.filterReturn = { filter: this.filter, selected: this.selected };
    this.setFilter(filter);
  }
  refreshView(): void {
    this.focusedDependency = undefined;
    const previous = this.selected && assignmentKey(this.selected);
    this.selectVisible();
    if (previous !== (this.selected && assignmentKey(this.selected))) {
      this.inspectorScroll = 0;
      this.restoredExpandedGroups = undefined;
      this.cancelPatch();
      this.cancelPreview();
    }
    this.fleetRenderedSelection = undefined;
    this.changed();
    this.schedulePreview();
  }
  get selectedBranchCollapsed(): boolean {
    return Boolean(this.selected && this.collapsed.has(assignmentKey(this.selected)));
  }
  collapse(value: boolean): void {
    if (!this.selected) return;
    const key = assignmentKey(this.selected);
    this.clearFleetTree();
    if (value) this.collapsed.add(key);
    else this.collapsed.delete(key);
    this.refreshView();
  }
  toggleQueued(): void {
    this.toggleFilter("queued");
  }
  private now(): number {
    return this.options.now?.() ?? performance.now();
  }
  observedElapsed(ref: AssignmentRef): number | undefined {
    const timing = this.observedTimes.get(assignmentKey(ref));
    return timing ? Math.max(0, (timing.end ?? this.now()) - timing.start) : undefined;
  }
  setCovered(covered: boolean): void {
    if (this.covered === covered) return;
    this.covered = covered;
    if (covered) this.completions.clear();
    this.updateTicker();
  }
  private nextRenderDelay(): number | undefined {
    if (
      !this.alive ||
      !this.listeners.size ||
      !this.source.capabilities.live ||
      !this.connectionAvailable ||
      this.help ||
      this.actions ||
      this.covered
    )
      return;
    if (this.screen !== "conversation") return this.completions.delay;
    if (!this.selected || !this.conversation().follow) return;
    const assignment = this.viewState.assignments[assignmentKey(this.selected)];
    if (assignment && !["queued", "ended"].includes(assignment.execution.phase)) return 1000;
    return;
  }
  private updateTicker(): void {
    const interval = this.nextRenderDelay();
    if (this.ticker && interval !== this.tickMs) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
    if (interval && !this.ticker) {
      this.tickMs = interval;
      this.ticker = setInterval(() => {
        this.completions.expire();
        this.updateTicker();
        if (this.screen === "conversation") this.refreshFollowingConversation();
        else {
          this.changed();
          if (this.now() - this.lastPreviewRead >= 1000) this.schedulePreview();
        }
      }, interval);
      this.ticker.unref();
    }
  }
  private refreshFollowingConversation(): void {
    if (
      !this.alive ||
      !this.source.capabilities.live ||
      this.screen !== "conversation" ||
      !this.selected ||
      this.help ||
      this.actions
    )
      return;
    const assignment = this.viewState.assignments[assignmentKey(this.selected)];
    const view = this.conversation();
    // Retained messages can change without a response event (for example tool
    // output). Refresh only the visible follower, at most once per second.
    if (
      !assignment ||
      ["queued", "ended"].includes(assignment.execution.phase) ||
      !view.follow ||
      view.loading ||
      this.now() - this.lastConversationRead < 1000
    )
      return;
    void this.loadConversation().catch((error: unknown) => this.fail(error));
  }
  private clearTiming(): void {
    this.completions.reset();
    this.observedTimes.clear();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
  }
  setPalette(name: PaletteName): void {
    this.localPalette = true;
    this.palette = name;
    this.changed();
  }
  private async loadSettings(): Promise<void> {
    const reply = await this.source.request({ method: "query", input: { kind: "config" } });
    if (
      !this.alive ||
      reply.status !== "ok" ||
      reply.response.method !== "query" ||
      reply.response.result.kind !== "config" ||
      !reply.response.result.config
    )
      return;
    const config = reply.response.result.config;
    this.mode = config.mode;
    if (this.motion !== config.ui.motion) this.completions.reset();
    this.motion = config.ui.motion;
    this.updateTicker();
    if (!this.localPalette) this.palette = config.ui.palette;
    Object.assign(this.keys, config.ui.keys);
    this.changed();
  }
  async showDefinition(name: string): Promise<void> {
    const reply = await this.source.request({ method: "query", input: { kind: "definitions" } });
    if (reply.status === "error") {
      this.notice = reply.error.message;
      this.changed();
      return;
    }
    if (reply.response.method !== "query" || reply.response.result.kind !== "definitions") return;
    const definition = reply.response.result.definitions.find(
      (entry) => entry.definition.name === name,
    );
    if (!definition) {
      this.notice = `No definition named ${name}`;
      this.changed();
      return;
    }
    this.definition = definition;
    this.definitionScroll = 0;
    this.selected = undefined;
    this.screen = "conversation";
    this.generation++;
    this.changed();
  }
  get draft(): string {
    return this.selected ? (this.drafts.get(this.selected.worker) ?? "") : "";
  }
  setDraft(text: string): void {
    if (text !== this.draft && this.noticeTone === "success") this.notice = "";
    if (this.selected) this.drafts.set(this.selected.worker, text);
    this.changed();
  }
  clearDraft(worker: string, expected: string): void {
    if (this.drafts.get(worker) !== expected) return;
    this.drafts.set(worker, "");
    this.changed();
  }
  conversation(ref = this.selected): ConversationView {
    if (!ref) return new ConversationView();
    const key = assignmentKey(ref);
    let view = this.conversations.get(key);
    if (!view) {
      view = new ConversationView();
      view.follow = true;
      this.conversations.set(key, view);
    }
    return view;
  }
  preview(ref = this.selected): PreviewView {
    if (!ref) return { loading: false };
    const key = assignmentKey(ref);
    let view = this.previews.get(key);
    if (!view) {
      view = { loading: false };
      if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value ?? "");
      this.previews.set(key, view);
    }
    return view;
  }
  setInspectorVisible(visible: boolean): void {
    if (this.inspectorVisible === visible) return;
    this.inspectorVisible = visible;
    if (visible) this.schedulePreview();
    else this.cancelPreview();
  }
  private cancelPreview(): void {
    this.previewGeneration++;
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.previewTimer = undefined;
    this.previewRequest?.abort();
    this.previewRequest = undefined;
    for (const view of this.previews.values()) view.loading = false;
  }
  private schedulePreview(): void {
    if (
      !this.alive ||
      this.screen !== "fleet" ||
      !this.inspectorVisible ||
      !this.selected ||
      !this.connectionAvailable ||
      this.help ||
      this.actions ||
      this.previewTimer ||
      this.previewRequest
    )
      return;
    const assignment = this.viewState.assignments[assignmentKey(this.selected)];
    if (!assignment || assignment.execution.phase === "queued") return;
    const view = this.preview();
    if (
      (view.result || view.error) &&
      view.revision === this.viewState.revision &&
      (!this.source.capabilities.live || assignment.execution.phase === "ended")
    )
      return;
    const delay =
      assignment.execution.phase === "ended"
        ? 75
        : Math.max(75, 1000 - (this.now() - this.lastPreviewRead));
    this.previewTimer = setTimeout(() => {
      this.previewTimer = undefined;
      void this.loadPreview();
    }, delay);
    this.previewTimer.unref();
  }
  async loadPreview(): Promise<void> {
    const ref = this.selected;
    if (
      !ref ||
      !this.alive ||
      this.screen !== "fleet" ||
      !this.inspectorVisible ||
      !this.connectionAvailable ||
      this.previewRequest
    )
      return;
    const view = this.preview(ref);
    const generation = this.previewGeneration;
    const revision = this.viewState.revision;
    const request = new AbortController();
    this.previewRequest = request;
    view.loading = true;
    this.lastPreviewRead = this.now();
    this.changed();
    try {
      const reply = await this.source.request(
        { method: "query", input: { kind: "conversation_preview", ref } },
        request.signal,
      );
      if (
        !this.alive ||
        generation !== this.previewGeneration ||
        !this.selected ||
        assignmentKey(this.selected) !== assignmentKey(ref)
      )
        return;
      view.revision = revision;
      if (reply.status === "error") {
        view.error = reply.error.message;
        return;
      }
      const parsed =
        reply.response.method === "query"
          ? conversationPreviewSchema.safeParse(reply.response.result)
          : undefined;
      if (!parsed?.success || assignmentKey(parsed.data.ref) !== assignmentKey(ref)) {
        view.error = "Source returned an incompatible conversation preview";
        return;
      }
      view.result = parsed.data;
      view.error = undefined;
    } catch (error) {
      if (generation === this.previewGeneration) {
        view.error = surfaceError(error).message;
        view.revision = revision;
      }
    } finally {
      if (this.previewRequest === request) this.previewRequest = undefined;
      if (generation === this.previewGeneration) view.loading = false;
      this.changed();
    }
  }
  scroll(lines: number): void {
    if (this.screen === "conversation" && this.definition && !this.selected) {
      this.definitionScroll = Math.max(0, this.definitionScroll + lines);
      this.changed();
      return;
    }
    if (this.screen === "fleet") {
      if (this.inspectorFocus)
        this.inspectorScroll = Math.max(
          0,
          Math.min(this.inspectorMaxScroll, this.inspectorScroll + lines),
        );
      else this.fleetScroll = Math.max(0, this.fleetScroll + lines);
      this.changed();
      return;
    }
    const view = this.conversation();
    const { moved, atBottom } = view.move(lines);
    const resume = !view.follow && lines > 0 && atBottom;
    if (!moved && !resume) return;
    view.follow = atBottom;
    this.updateTicker();
    if (resume) {
      view.newOutput = false;
      void this.loadConversation().catch((error: unknown) => this.fail(error));
    }
    this.changed();
  }
  async loadConversation(more = false): Promise<void> {
    const ref = this.selected;
    if (!ref || !this.alive) return;
    const view = this.conversation(ref);
    if (view.loading) {
      if (!more) view.refreshPending = true;
      return;
    }
    if (more && (!view.page?.cursor || view.page.complete)) return;
    const generation = this.generation;
    const key = assignmentKey(ref);
    view.loading = true;
    this.lastConversationRead = this.now();
    view.refreshPending = false;
    this.changed();
    try {
      if (
        !more &&
        composerAction(this.viewState, ref, this.source.capabilities.control) === "Continue"
      ) {
        view.canContinue = false;
        const available = await this.source.canContinue?.(ref);
        if (!this.alive || generation !== this.generation) return;
        view.canContinue = available === true;
      }
      // Keep the displayed transcript stable while collecting immutable pages.
      let cursor = more ? view.page?.cursor : undefined;
      let entries = more ? [...(view.page?.entries ?? [])] : [];
      let page: ConversationQueryResult;
      let resume: ReturnType<typeof resumeConversation>;
      do {
        const reply = await this.source.request({
          method: "query",
          input: { kind: "conversation", ref, ...(cursor ? { cursor } : {}) },
        });
        if (
          !this.alive ||
          this.generation !== generation ||
          !this.selected ||
          assignmentKey(this.selected) !== key
        )
          return;
        if (reply.status === "error") {
          view.error = reply.error.message;
          return;
        }
        if (reply.response.method !== "query" || reply.response.result.kind !== "conversation") {
          view.error = "Source returned an incompatible conversation";
          return;
        }
        page = reply.response.result;
        if (assignmentKey(page.ref) !== key) {
          view.error = "Source returned a conversation for a different assignment";
          return;
        }
        if (!more && view.page && !view.follow) {
          view.error = undefined;
          if (page.artifact?.digest !== view.page.artifact?.digest) view.newOutput = true;
          return;
        }
        // Every fresh first page verifies the complete artifact. If it is
        // still the displayed snapshot, keep the entries and their layout.
        if (
          !cursor &&
          page.artifact &&
          view.page?.complete &&
          view.page.source === page.source &&
          view.page.partial === page.partial &&
          view.page.artifact?.digest === page.artifact.digest &&
          view.page.artifact.size === page.artifact.size
        ) {
          view.newOutput = false;
          view.error = undefined;
          return;
        }
        if (!cursor && view.follow && view.page) {
          resume = resumeConversation(view.page, page);
          if (resume?.start) {
            entries = view.page.entries.slice(0, resume.start.offset);
            cursor = resume.start.cursor;
            continue;
          }
        }
        for (const entry of page.entries) entries.push(entry);
        cursor = page.cursor;
        // Read through the changed chunks first. The final request checks
        // the signed range before replacing anything on screen.
        if (
          view.follow &&
          view.page &&
          cursor &&
          !page.complete &&
          resume?.tail &&
          entries.length >= resume.tail.from &&
          entries.length < resume.tail.offset
        ) {
          entries = entries.concat(view.page.entries.slice(entries.length, resume.tail.offset));
          cursor = resume.tail.cursor;
          resume = undefined;
        }
      } while (view.follow && !page.complete && cursor);
      view.page = { ...page, entries };
      if (view.follow) view.newOutput = false;
      view.error = undefined;
    } catch (error) {
      if (this.generation === generation) view.error = surfaceError(error).message;
    } finally {
      view.loading = false;
      this.changed();
      if (view.refreshPending && this.alive && this.generation === generation) {
        view.refreshPending = false;
        void this.loadConversation().catch((error: unknown) => this.fail(error));
      }
      if (
        this.alive &&
        this.generation !== generation &&
        this.screen === "conversation" &&
        this.selected &&
        assignmentKey(this.selected) === key
      )
        void this.loadConversation().catch((error: unknown) => this.fail(error));
    }
  }

  async refresh(): Promise<void> {
    if (!this.source.capabilities.live && this.source.reconnect) {
      await this.reconnect();
      return;
    }
    this.receive(this.source.snapshot());
    if (this.screen === "conversation" && this.selected) await this.loadConversation();
    if (this.screen === "fleet") await this.loadPreview();
    else this.refreshView();
  }

  leavePlan(): LeavePlan | undefined {
    if (
      this.screen !== "fleet" ||
      this.leaving ||
      !this.connectionAvailable ||
      !this.source.capabilities.control ||
      !this.source.capabilities.live ||
      !this.source.leaveRunning
    )
      return;
    const plan = this.source.leavePlan?.();
    return plan?.keep.length ? plan : undefined;
  }

  async leaveRunning(plan: LeavePlan): Promise<void> {
    const source = this.source;
    const current = this.leavePlan();
    if (!current || !source.leaveRunning || canonicalJson(current) !== canonicalJson(plan)) {
      this.notice = "Fleet changed. Review Leave running again.";
      this.changed();
      return;
    }
    this.leaving = true;
    this.notice = "Disconnecting workers…";
    this.changed();
    try {
      const saved = await source.leaveRunning(plan);
      if (this.source === source) await this.rebind(saved);
    } catch (error) {
      this.fail(error);
    } finally {
      this.leaving = false;
      this.changed();
    }
  }

  async rebind(source: RuntimeSource): Promise<void> {
    if (!this.alive || source === this.source) return;
    if (
      source.run !== this.source.run ||
      source.location?.directory !== this.source.location?.directory
    )
      throw new Error("Cannot reconnect to a different run");
    this.unsubscribe?.();
    this.disconnect?.();
    this.connected = false;
    this.connectionAvailable = true;
    this.currentSource = source;
    this.actions = false;
    this.clearTiming();
    this.activity.clear();
    this.activitySources.clear();
    this.generation++;
    this.cancelPreview();
    this.previews.clear();
    this.conversations.clear();
    this.notice = "";
    await this.start();
  }

  async reconnect(): Promise<void> {
    const source = this.source;
    if (!source.reconnect) {
      this.notice =
        "This saved source has no live attachment. Open the owning runtime to reconnect";
      this.changed();
      return;
    }
    try {
      const replacement = await source.reconnect();
      if (!this.alive || this.source !== source) return;
      if (replacement && replacement !== source) await this.rebind(replacement);
      else this.receive(this.source.snapshot());
    } catch (error) {
      this.fail(error);
    }
  }

  private refreshFeedback(): void {
    if (this.recovery && ["active", "reattached", "finalizing"].includes(this.recovery.status)) {
      const current = this.viewState.assignments[assignmentKey(this.recovery.ref)];
      if (current?.execution.phase === "ended") {
        if (this.notice === recoverySummary(this.recovery)) this.notice = "";
        this.recovery = undefined;
      }
    }
    if (this.delivery) {
      const feedback = deliveryFeedback(this.viewState, this.delivery);
      this.noticeText = feedback.text;
      this.noticeTone = feedback.tone;
    }
    if (
      this.stopping?.every(
        (ref) => this.viewState.assignments[assignmentKey(ref)]?.execution.phase === "ended",
      )
    )
      this.notice = "";
  }
  private unavailable(message: string): SurfaceReply {
    this.notice = message;
    this.changed();
    return { status: "error", error: { code: "conflict", message } };
  }
  hasPendingInput(ref: AssignmentRef): boolean {
    const pending = this.messages.get(ref.worker);
    return pending !== undefined && assignmentKey(pending.ref) === assignmentKey(ref);
  }
  async submit(action: MessageAction = "send", text = this.draft): Promise<SurfaceReply> {
    const ref = this.selected;
    const submittedDraft = this.draft;
    if (!ref || !text.trim()) return this.unavailable("Select an assignment and enter a message");
    if (!this.source.capabilities.control)
      return this.unavailable("This source is read-only; attach to the owning runtime for control");
    let pending = this.messages.get(ref.worker);
    if (
      pending &&
      (pending.text !== text ||
        pending.action !== action ||
        assignmentKey(pending.ref) !== assignmentKey(ref))
    )
      return this.unavailable(
        "A previous message has an uncertain receipt. Restore its draft and retry before sending a different message",
      );
    if (!pending) {
      const latest = { ...ref, assignment: this.viewState.latest[ref.worker] };
      const target =
        action === "steer" || action === "send"
          ? (steerTarget(this.viewState, ref.worker) ?? (action === "send" ? latest : undefined))
          : latest;
      if (!target || assignmentKey(target) !== assignmentKey(ref))
        return this.unavailable(
          "The visible assignment is not the current control target. Select its active or latest assignment; your draft is retained",
        );
      const id = randomUUID();
      pending = {
        text,
        action,
        ref,
        envelope: commandEnvelopeSchema.parse({
          requestId: `ui/${id}`,
          expectedRevision: this.viewState.revision,
          command: {
            kind: action,
            worker: ref.worker,
            messageId: `ui/message/${id}`,
            text,
            ...(action === "follow_up" ? { after: [] } : {}),
          },
        }),
      };
      this.messages.set(ref.worker, pending);
    }
    const reply = await this.source
      .request({ method: "execute", input: pending.envelope })
      .catch((error: unknown): SurfaceReply => ({ status: "error", error: surfaceError(error) }));
    if (!this.alive || this.messages.get(ref.worker) !== pending) return reply;
    if (
      reply.status === "ok" &&
      reply.response.method === "execute" &&
      reply.response.result.status === "accepted"
    ) {
      this.messages.delete(ref.worker);
      this.clearDraft(ref.worker, submittedDraft);
      const receipt = reply.response.result;
      const target = receipt.assignments[0];
      const messageId =
        "messageId" in pending.envelope.command ? pending.envelope.command.messageId : undefined;
      this.options.accepted?.(receipt, messageId, action);
      if (
        target &&
        target.assignment !== ref.assignment &&
        !this.viewState.assignments[assignmentKey(target)]
      )
        this.receive(this.source.snapshot());
      if (
        target &&
        target.assignment !== ref.assignment &&
        this.selected &&
        assignmentKey(this.selected) === assignmentKey(ref)
      )
        this.navigate(this.screen, target);
      const deliveredTo = target ?? ref;

      if (
        messageId &&
        this.selected &&
        assignmentKey(this.selected) === assignmentKey(deliveredTo) &&
        !this.draft &&
        this.connectionAvailable
      ) {
        this.notice = "";
        this.delivery = { id: messageId, ref: deliveredTo };
        this.refreshFeedback();
      }
    } else {
      const error =
        reply.status === "error"
          ? reply.error
          : reply.response.method === "execute" && reply.response.result.status === "rejected"
            ? reply.response.result.error
            : undefined;
      this.notice = error?.message ?? "Source did not return a command receipt";
      if (error && !["commit_unknown", "transport_closed", "internal_error"].includes(error.code))
        this.messages.delete(ref.worker);
      else this.notice = "Receipt uncertain. Retry the unchanged draft with Enter. " + this.notice;
    }
    this.changed();
    return reply;
  }
  cancelPatch(): boolean {
    if (!this.patchRequest) return false;
    this.patchRequest.abort();
    this.patchRequest = undefined;
    if (this.notice === "Reading current worktree patch...") this.notice = "";
    return true;
  }
  async inspectPatch(): Promise<void> {
    const ref = this.selected;
    if (!ref) return;
    const result = this.viewState.results[assignmentKey(ref)]?.result;
    if (!result) return;
    this.inspection = undefined;
    if (result.snapshot) {
      await this.control("changes");
      return;
    }
    const worktree = result.worktree;
    if (!worktree) {
      this.notice = "No worktree evidence available";
      this.changed();
      return;
    }
    if (!this.source.inspectWorktree) {
      this.inspection = {
        ref,
        scroll: 0,
        content: {
          kind: "patch",
          patch: `Open the worktree at ${worktree.path}
Run git diff ${worktree.base} and git status --short to inspect current files.`,
        },
      };
      this.changed();
      return;
    }
    this.cancelPatch();
    const request = new AbortController();
    this.patchRequest = request;
    this.notice = "Reading current worktree patch...";
    this.changed();
    try {
      const patch = await this.source.inspectWorktree(ref, request.signal);
      if (
        !request.signal.aborted &&
        this.selected &&
        assignmentKey(this.selected) === assignmentKey(ref)
      ) {
        this.inspection = { ref, scroll: 0, content: { kind: "patch", patch } };
        this.notice = "";
      }
    } catch (error) {
      if (!request.signal.aborted) this.fail(error);
    } finally {
      if (this.patchRequest === request) this.patchRequest = undefined;
      this.changed();
    }
  }
  async control(
    kind: "cancel" | "background" | "recover" | "inspect" | "changes",
    scope: "assignment" | "worker" | "run" = "worker",
  ): Promise<SurfaceReply> {
    const ref = this.selected;
    if (!ref && kind !== "background" && !(kind === "cancel" && scope === "run"))
      return this.unavailable("Select an assignment first");
    if (kind !== "inspect" && kind !== "changes" && !this.source.capabilities.control)
      return this.unavailable("This source is read-only; control requires the owning runtime");
    if (kind === "recover" && !this.source.capabilities.recover)
      return this.unavailable("Recovery is unavailable from this source");
    const call =
      kind === "inspect" || kind === "changes"
        ? { method: "query", input: { kind: kind === "inspect" ? "result" : "changes", ref } }
        : kind === "recover"
          ? { method: "recover", input: { targets: [ref] } }
          : {
              method: "execute",
              input: {
                requestId: randomUUID(),
                // The explicit target/scope fixes intent. New observations must
                // not invalidate a stop or release of the foreground wait.
                command:
                  kind === "background"
                    ? { kind }
                    : {
                        kind,
                        scope,
                        ...(scope !== "run" && ref ? { worker: ref.worker } : {}),
                        ...(scope === "assignment" && ref ? { assignment: ref.assignment } : {}),
                      },
              },
            };
    const generation = this.generation;
    if (kind === "recover") {
      this.notice = "Checking cleanup";
      this.changed();
    }
    const reply = await this.source.request(call).finally(() => {
      if (kind === "recover" && this.notice === "Checking cleanup") {
        this.notice = "";
        this.changed();
      }
    });
    if (
      !this.alive ||
      (kind !== "cancel" && kind !== "background" && generation !== this.generation)
    )
      return reply;
    if (reply.status === "error") this.notice = reply.error.message;
    else if (reply.response.method === "query") {
      if (!ref || !this.selected || assignmentKey(ref) !== assignmentKey(this.selected))
        return reply;
      const content = reply.response.result;
      if (content.kind === "changes" || content.kind === "result")
        this.inspection = { ref, scroll: 0, content };
    } else if (reply.response.method === "execute") {
      const receipt = reply.response.result;
      if (receipt.status !== "accepted") this.notice = receipt.error.message;
      else if (kind === "background")
        this.notice = "Foreground wait released. Workers keep working.";
      else {
        const target = {
          assignment: `${ref?.worker}/${ref?.assignment}`,
          worker: `worker ${ref?.worker}`,
          run: "the entire fleet",
        }[scope];
        this.notice = `Stop requested for ${target}; cleanup may take time`;
        this.stopping = Object.values(this.viewState.assignments)
          .filter(
            (a) =>
              scope === "run" ||
              (a.ref.worker === ref?.worker &&
                (scope === "worker" || a.ref.assignment === ref.assignment)),
          )
          .map((a) => a.ref);
        this.refreshFeedback();
      }
      if (receipt.status === "accepted") this.options.accepted?.(receipt, undefined, kind);
    } else if (
      reply.response.method === "recover" &&
      ref &&
      this.selected &&
      assignmentKey(this.selected) === assignmentKey(ref)
    ) {
      this.recovery = reply.response.result.find(
        (r) => assignmentKey(r.ref) === assignmentKey(ref),
      );
      if (this.recovery)
        this.inspection = { ref, scroll: 0, content: { kind: "recovery", receipt: this.recovery } };
      this.notice = this.recovery
        ? recoverySummary(this.recovery)
        : "No recovery evidence for this assignment";
      this.refreshFeedback();
    }
    this.changed();
    return reply;
  }
  async replace(worker: string, task: string): Promise<SurfaceReply> {
    const selected = this.selected ? this.viewState.workers[this.selected.worker] : undefined;
    if (!selected || !this.source.capabilities.control)
      return this.unavailable(
        "Select a worker in a controllable runtime before creating a replacement",
      );
    const reply = await this.source.request({
      method: "execute",
      input: {
        requestId: randomUUID(),
        expectedRevision: this.viewState.revision,
        command: {
          kind: "add",
          workers: [
            {
              id: worker,
              agent: selected.agent,
              task,
              origin: this.selected,
              workspace: selected.workspace,
              backend: selected.backend,
              lifetime: selected.lifetime,
            },
          ],
        },
      },
    });
    if (
      reply.status === "ok" &&
      reply.response.method === "execute" &&
      reply.response.result.status === "accepted"
    ) {
      this.options.accepted?.(reply.response.result, undefined, "add");
      this.navigate("conversation", reply.response.result.assignments[0]);
    } else
      this.notice =
        reply.status === "error"
          ? reply.error.message
          : "Replacement was not accepted; inspect its receipt";
    this.changed();
    return reply;
  }
  dispose(): void {
    this.cancelWorkspaceFocus();
    this.cancelPatch();
    if (!this.alive) return;
    this.alive = false;
    this.cancelPreview();
    this.generation++;
    this.unsubscribe?.();
    this.disconnect?.();
    this.clearTiming();
    this.lastDependencies = undefined;
    this.listeners.clear();
  }
}
