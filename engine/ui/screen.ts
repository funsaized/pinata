import {
  Editor,
  CURSOR_MARKER,
  matchesKey,
  type Component,
  type Focusable,
  type KeyId,
  type KeybindingsManager,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { assignmentKey, type AssignmentRef, type SurfaceReply } from "../contracts/index.ts";
import { createPaint, readPalette, type Paint, type PaletteName } from "./palette.ts";
import { palettePicker } from "./name-picker.ts";
import { screenRows } from "./render.ts";
import { ScreenRouter } from "./router.ts";
import { conversationAutocomplete, parseConversationCommand } from "./conversation-commands.ts";
import type { ConversationPresentation } from "./conversation.ts";
import { agentActions } from "./panels.ts";
import { availableCommand, inputAction } from "./actions.ts";
import { composerHint } from "./projection.ts";
import { lines, padded, asciiMode, withoutLastGrapheme } from "./text.ts";
import type { FleetRegions, Pane } from "./fleet.ts";
import type { ProjectRunCatalog } from "../sources/project.ts";
import type { RuntimeSource } from "../sources/runtime.ts";
import { renderRuns, type RunPicker } from "./runs.ts";
import { surfaceError } from "../sources/runtime.ts";

import { resolveKeys, resolveConversationKeys, type UiKeys } from "./keys.ts";
export { resolveKeys } from "./keys.ts";
export type ScreenOptions = {
  tui: TUI;
  router: ScreenRouter;
  main(): void;
  paint?(name: PaletteName): Paint;
  presentation?(): ConversationPresentation | undefined;
  keybindings?: Pick<KeybindingsManager, "getKeys">;
  ascii?: boolean;
  tutorial?(router: ScreenRouter): string;
  error?(error: unknown): void;
  runs?: ProjectRunCatalog;
  openRun?(source: RuntimeSource): void | Promise<void>;
};

export class PinataScreen implements Component, Focusable {
  readonly router: ScreenRouter;
  readonly editor: Editor;
  readonly capturesViewportInput = true;
  private readonly options: ScreenOptions;
  private keys: UiKeys;
  private readonly unsubscribe: () => void;
  private syncedAssignment?: string;
  private syncedDraft = "";
  private alive = true;
  private pendingRender = false;
  private sending = false;
  private focus = true;
  private editorTop = 0;
  private editorOffset = 0;
  private readonly hitRows = new Map<number, AssignmentRef>();
  private readonly fleetRegions: FleetRegions = {};
  private runPicker?: RunPicker;
  private palettePicker?: ReturnType<typeof palettePicker>;

  constructor(options: ScreenOptions) {
    this.options = options;
    this.router = options.router;
    this.keys = resolveKeys(this.router.keys);
    const paint = (token: Parameters<Paint>[0], text: string) => this.paint()(token, text);
    const ascii = options.ascii ?? asciiMode();
    this.editor = new Editor(options.tui, {
      borderColor: (text) =>
        paint(
          this.router.transcriptFocus ? "border" : "accent",
          ascii ? text.replaceAll("─", "-").replaceAll("↑", "^").replaceAll("↓", "v") : text,
        ),
      selectList: {
        selectedPrefix: (text) => paint("accent", text),
        selectedText: (text) => paint("text", ascii ? text.replace(/^→ /, "> ") : text),
        description: (text) => paint("muted", text),
        scrollInfo: (text) => paint("muted", text),
        noMatch: (text) => paint("warning", text),
      },
    });
    // The SDK editor clears before onSubmit. Intercept submit keys ourselves so
    // a rejected/uncertain control never destroys the user's draft.
    this.editor.disableSubmit = true;
    this.editor.setAutocompleteProvider(conversationAutocomplete(this.router));
    this.editor.onChange = () => {
      this.syncedDraft = this.editor.getExpandedText();
      if (this.syncedDraft !== this.router.draft) this.router.setDraft(this.syncedDraft);
    };
    this.unsubscribe = this.router.onChange(() => this.requestRender());
  }
  get focused(): boolean {
    return this.focus;
  }
  set focused(value: boolean) {
    this.focus = value;
    this.editor.focused =
      value && this.router.screen === "conversation" && !this.router.transcriptFocus;
  }
  private paint(name = this.router.palette): Paint {
    return this.options.paint?.(name) ?? createPaint(name);
  }
  private requestRender(): void {
    if (!this.alive || this.pendingRender) return;
    this.pendingRender = true;
    queueMicrotask(() => {
      this.pendingRender = false;
      if (this.alive) this.options.tui.requestRender();
    });
  }
  private syncEditor(): void {
    this.keys = resolveKeys(this.router.keys);
    const ref = this.router.screen === "conversation" && this.router.selected;
    const key = ref ? assignmentKey(ref) : undefined;
    if (this.syncedAssignment !== key || this.syncedDraft !== this.router.draft) {
      this.editor.setText(this.router.draft);
      this.syncedAssignment = key;
    }
    this.editor.focused =
      this.focus && this.router.screen === "conversation" && !this.router.transcriptFocus;
  }
  render(width: number): string[] {
    this.syncEditor();
    const height = Math.max(1, this.options.tui.terminal.rows);
    const covered = Boolean(
      this.palettePicker ||
      this.runPicker ||
      this.router.help ||
      this.router.actions ||
      this.router.inspection,
    );
    this.router.setCovered(covered || height < 2);
    if (covered) this.router.setInspectorVisible(false);
    if (this.palettePicker) return this.palettePicker.render(width);
    const paint = this.paint();
    const innerWidth = Math.max(1, width - 2);
    if (this.runPicker && this.options.runs) {
      this.router.setInspectorVisible(false);
      return renderRuns(this.runPicker, {
        width: innerWidth,
        height,
        workspace: this.options.runs.workspace,
        current: this.router.source.location?.directory,
        paint,
      }).map((line) => paint("background", padded(" " + line, width)));
    }
    const conversation = this.router.screen === "conversation" && this.router.selected && !covered;
    const renderedEditor = conversation ? this.editor.render(Math.max(1, width)) : [];
    const editorBudget = Math.max(0, height - 3);
    const cursor = renderedEditor.findIndex((line) => line.includes(CURSOR_MARKER));
    this.editorOffset = Math.max(
      0,
      Math.min(renderedEditor.length - editorBudget, cursor - editorBudget + 1),
    );
    const editor = renderedEditor.slice(this.editorOffset, this.editorOffset + editorBudget);
    const hint = !covered && height >= 10 ? this.options.tutorial?.(this.router) : undefined;
    const tutorial = hint
      ? lines(hint, width - 2)
          .slice(0, 2)
          .map((row) => paint("accent.yellow", row))
      : [];
    const available = Math.max(0, height - editor.length - 1 - tutorial.length);
    const rows = available
      ? screenRows(this.router, {
          outerWidth: width,
          width: innerWidth,
          height: available,
          presentation:
            conversation || (!covered && this.router.screen === "fleet")
              ? this.options.presentation?.()
              : undefined,
          conversationKeys: resolveConversationKeys(this.router.keys, this.options.keybindings),
          commandMenu: this.editor.isShowingAutocomplete() && !this.router.transcriptFocus,
          paint,
          ascii: this.options.ascii ?? asciiMode(),
          hitRows: this.hitRows,
          fleetRegions: this.fleetRegions,
          projectRuns: Boolean(this.options.runs),
        })
      : [];
    this.router.setInspectorVisible(Boolean(available && this.fleetRegions.inspector));
    // Normal screens own their footer layout; pad shorter help and action panels.
    rows.splice(
      Math.max(0, rows.length - 1),
      0,
      ...Array.from({ length: Math.max(0, available - rows.length) }, () => ""),
    );
    rows.splice(Math.max(0, rows.length - 1), 0, ...tutorial);
    const frame = rows.map((line) =>
      paint(
        "background",
        width > 2 ? " " + padded(line, innerWidth, this.router) + " " : padded(" " + line, width),
      ),
    );
    frame.push(paint("background", padded("", width)));
    this.editorTop = frame.length;
    for (const line of editor) frame.push(paint("background", padded(line, width)));
    return frame;
  }
  invalidate(): void {
    this.editor.invalidate();
  }
  private run(operation: () => Promise<unknown>): void {
    void operation().catch((error: unknown) => {
      this.options.error?.(error);
      this.router.notice = error instanceof Error ? error.message : String(error);
      this.requestRender();
    });
  }
  handleInput(data: string): void {
    if (!this.alive || this.router.leaving) return;
    if (this.palettePicker) {
      this.palettePicker.handleInput?.(data);
      this.requestRender();
      return;
    }
    if (this.runPicker) {
      if (matchesKey(data, "escape")) this.runPicker = undefined;
      else if (data === "r") this.run(() => this.openRunPicker());
      else if (matchesKey(data, "up"))
        this.runPicker.selected = Math.max(0, this.runPicker.selected - 1);
      else if (matchesKey(data, "down"))
        this.runPicker.selected = Math.min(
          this.runPicker.runs.length - 1,
          this.runPicker.selected + 1,
        );
      else if (matchesKey(data, "pageUp"))
        this.runPicker.selected = Math.max(
          0,
          this.runPicker.selected -
            Math.max(1, Math.floor((this.options.tui.terminal.rows - 6) / 2)),
        );
      else if (matchesKey(data, "pageDown"))
        this.runPicker.selected = Math.min(
          this.runPicker.runs.length - 1,
          this.runPicker.selected +
            Math.max(1, Math.floor((this.options.tui.terminal.rows - 6) / 2)),
        );
      else if (matchesKey(data, "enter")) this.run(() => this.selectRun());
      this.requestRender();
      return;
    }
    if (this.router.inspection) {
      const page = Math.max(1, this.options.tui.terminal.rows - 3);
      if (matchesKey(data, "escape") || matchesKey(data, this.keys.parentScreen))
        this.router.inspection = undefined;
      else if (matchesKey(data, "up")) this.router.inspection.scroll--;
      else if (matchesKey(data, "down")) this.router.inspection.scroll++;
      else if (matchesKey(data, "pageUp")) this.router.inspection.scroll -= page;
      else if (matchesKey(data, "pageDown")) this.router.inspection.scroll += page;
      this.requestRender();
      return;
    }
    if (typeof this.router.actions === "object") {
      const review = this.router.actions;
      const page = Math.max(1, this.options.tui.terminal.rows - 3);
      if (matchesKey(data, "escape") || matchesKey(data, "n")) this.router.actions = false;
      else if (matchesKey(data, "up")) review.scroll--;
      else if (matchesKey(data, "down")) review.scroll++;
      else if (matchesKey(data, "pageUp")) review.scroll -= page;
      else if (matchesKey(data, "pageDown")) review.scroll += page;
      else if (matchesKey(data, "y")) {
        this.router.actions = false;
        this.run(() => this.router.leaveRunning(review.plan));
      }
      this.requestRender();
      return;
    }
    if (this.router.actions) {
      if (matchesKey(data, "escape")) this.router.actions = false;
      else if (matchesKey(data, "up"))
        this.router.actionIndex = Math.max(0, this.router.actionIndex - 1);
      else if (matchesKey(data, "down"))
        this.router.actionIndex = Math.min(
          agentActions(this.router).length - 1,
          this.router.actionIndex + 1,
        );
      else if (matchesKey(data, "enter")) {
        const action = agentActions(this.router)[this.router.actionIndex];
        if (!action || action.unavailable) {
          this.requestRender();
          return;
        }
        const { kind, scope } = action;
        if (kind === "leave") {
          const plan = this.router.leavePlan();
          if (plan) this.router.actions = { plan: structuredClone(plan), scroll: 0 };
        } else {
          this.router.actions = false;
          this.run(() => this.router.control(kind, scope));
        }
      }
      this.requestRender();
      return;
    }
    if (this.router.help) {
      const page = Math.max(1, this.options.tui.terminal.rows - 5);
      if (matchesKey(data, "down")) this.router.helpScroll++;
      if (matchesKey(data, "pageDown")) this.router.helpScroll += page;
      if (matchesKey(data, "up")) this.router.helpScroll = Math.max(0, this.router.helpScroll - 1);
      if (matchesKey(data, "pageUp"))
        this.router.helpScroll = Math.max(0, this.router.helpScroll - page);
      this.requestRender();
      if (matchesKey(data, "escape") || data === "?") {
        this.router.help = false;
        this.requestRender();
      }
      return;
    }
    if (this.router.searching) {
      if (matchesKey(data, "escape")) {
        this.router.search = this.router.searchBeforeEdit;
        this.router.searching = false;
      } else if (matchesKey(data, "enter")) this.router.searching = false;
      else if (matchesKey(data, "ctrl+u")) this.router.search = "";
      else if (matchesKey(data, "backspace"))
        this.router.search = withoutLastGrapheme(this.router.search);
      else if (
        [...data].every(
          (character) => character.codePointAt(0)! >= 32 && character.codePointAt(0)! !== 127,
        )
      )
        this.router.search += data;
      this.router.refreshView();
      const previous = this.router.searchSelected;
      if (matchesKey(data, "escape") && previous && this.router.fleetIndex(previous) >= 0)
        this.router.navigate("fleet", previous);
      return;
    }
    const composing =
      this.router.screen === "conversation" &&
      Boolean(this.router.selected) &&
      !this.router.transcriptFocus;
    if (composing) this.syncEditor();
    if (composing && this.editor.isShowingAutocomplete() && matchesKey(data, "enter")) {
      const typed = this.editor.getExpandedText();
      this.editor.handleInput(data);
      const completed = this.editor.getExpandedText();
      // Enter may fill a different command. Only execute a command the user has already seen in the draft.
      if (typed.trimEnd() !== completed.trimEnd()) {
        this.syncedDraft = completed;
        this.router.setDraft(completed);
        return;
      }
    }
    if (
      composing &&
      this.editor.isShowingAutocomplete() &&
      (["up", "down", "pageUp", "pageDown", "tab", "escape"] as const).some((key) =>
        matchesKey(data, key),
      )
    ) {
      this.editor.handleInput(data);
      this.requestRender();
      return;
    }
    if (this.router.screen === "conversation" && matchesKey(data, "tab")) {
      this.router.transcriptFocus = !this.router.transcriptFocus;
      this.requestRender();
      return;
    }
    if (this.router.screen === "conversation") {
      const keys = resolveConversationKeys(this.router.keys, this.options.keybindings);
      if (keys.expandTools.some((key) => matchesKey(data, key))) {
        this.router.expandedTools = !this.router.expandedTools;
        this.requestRender();
        return;
      }
      if (keys.toggleThinking.some((key) => matchesKey(data, key))) {
        this.router.showThinking = !this.router.showThinking;
        this.requestRender();
        return;
      }
    }
    if (
      composing &&
      ["ctrl+left", "ctrl+right", "ctrl+b", "ctrl+r"].some((key) => matchesKey(data, key as KeyId))
    ) {
      this.editor.handleInput(data);
      return;
    }
    if (!composing && !this.router.focusedDependency && data === "a") {
      this.router.actionIndex = 0;
      this.router.actions = true;
      this.requestRender();
      return;
    }
    if (data === "?" && (!composing || !this.router.draft)) {
      this.router.help = true;
      this.router.helpScroll = 0;
      this.requestRender();
      return;
    }
    if (matchesKey(data, this.keys.openFleet)) {
      this.router.navigate("fleet");
      return;
    }
    if (matchesKey(data, this.keys.previousWorker)) return this.router.cycleWorker(-1);
    if (matchesKey(data, this.keys.nextWorker)) return this.router.cycleWorker(1);
    if (matchesKey(data, this.keys.previousAssignment)) return this.router.cycleAssignment(-1);
    if (matchesKey(data, this.keys.nextAssignment)) return this.router.cycleAssignment(1);
    if (matchesKey(data, "escape") || matchesKey(data, this.keys.parentScreen)) {
      if (this.router.cancelPatch()) {
        this.requestRender();
        return;
      }
      if (this.router.screen === "conversation") this.router.navigate("fleet");
      else {
        this.router.navigate("main");
        this.options.main();
      }
      return;
    }
    if (!this.router.focusedDependency && matchesKey(data, this.keys.stop))
      return this.run(() => this.router.control("cancel"));
    if (matchesKey(data, this.keys.background))
      return this.run(() => this.router.control("background"));
    if (!this.router.focusedDependency && matchesKey(data, this.keys.recover))
      return this.run(() => this.router.control("recover"));
    if (matchesKey(data, this.keys.refresh)) return this.run(() => this.router.refresh());
    if (
      matchesKey(data, "pageUp") ||
      matchesKey(data, "pageDown") ||
      matchesKey(data, this.keys.scrollUp) ||
      matchesKey(data, this.keys.scrollDown)
    ) {
      const direction = matchesKey(data, "pageUp") || matchesKey(data, this.keys.scrollUp) ? -1 : 1;
      const page =
        this.router.screen === "fleet"
          ? this.router.inspectorFocus
            ? this.router.inspectorPageSize
            : this.router.fleetPageSize
          : Math.max(1, this.options.tui.terminal.rows - 10);
      this.router.scroll(direction * page);
      return;
    }
    if (this.router.screen === "fleet") {
      if (matchesKey(data, "tab")) return this.router.cycleFilter();
      if (matchesKey(data, "backspace")) return this.router.returnToDependencyOrigin();
      if (data === "p" && !this.router.focusedDependency && this.router.selected) {
        const ref = this.router.selected;
        if (
          this.router.state.workers[ref.worker].workspace === "worktree" &&
          this.router.state.results[assignmentKey(ref)]
        ) {
          this.run(() => this.router.inspectPatch());
        }
        return;
      }
      if (data === "r" && this.options.runs) {
        this.run(() => this.openRunPicker());
        return;
      }
      if (data === "q") {
        this.router.navigate("main");
        this.options.main();
        return;
      }
      if (data === "w") return this.router.toggleQueued();
      if (data === "d" && !this.router.focusedDependency) {
        this.router.details = !this.router.details;
        this.router.inspectorFocus = this.router.details && Boolean(this.router.selected);
        this.router.inspectorScroll = 0;
        this.requestRender();
        return;
      }
      if (data === "/") {
        this.router.clearDependencyNavigation();
        this.router.inspectorFocus = false;
        this.router.searchBeforeEdit = this.router.search;
        this.router.searchSelected = this.router.selected;
        this.router.searching = true;
        this.requestRender();
        return;
      }
      if (data === "h") {
        this.router.toggleFilter("finished");
        return;
      }
      if (this.router.inspectorFocus) {
        if (matchesKey(data, "left")) {
          this.router.inspectorFocus = false;
          this.requestRender();
          return;
        }
        if (matchesKey(data, "right")) return;
        if (matchesKey(data, "up")) return this.router.scroll(-1);
        if (matchesKey(data, "down")) return this.router.scroll(1);
      }
      if (matchesKey(data, "left")) return this.router.moveFleetBranch("left");
      if (matchesKey(data, "right")) return this.router.moveFleetBranch("right");
      if (matchesKey(data, "up")) this.router.moveFleetSelection(-1);
      else if (matchesKey(data, "down")) this.router.moveFleetSelection(1);
      else if (matchesKey(data, "enter") && this.router.selected)
        this.run(() => this.router.openFleetSelection());
      return;
    }
    if (this.router.screen === "conversation" && this.router.definition && !this.router.selected) {
      if (matchesKey(data, "up")) this.router.scroll(-1);
      if (matchesKey(data, "down")) this.router.scroll(1);
      return;
    }
    if (this.router.screen !== "conversation" || !this.router.selected) return;
    if (this.router.transcriptFocus) {
      if (data === "d") {
        this.router.transcriptDetails = !this.router.transcriptDetails;
        this.requestRender();
      }
      if (data === "m") this.run(() => this.router.loadConversation(true));
      if (matchesKey(data, "up")) this.router.scroll(-1);
      if (matchesKey(data, "down")) this.router.scroll(1);
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "ctrl+enter")) {
      if (!this.sending) this.run(() => this.submit());
      return;
    }
    this.editor.handleInput(data);
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.alive) return undefined;
    if (this.router.leaving) return { handled: true };
    if (typeof this.router.actions === "object" && event.type === "wheel") {
      this.router.actions.scroll += event.wheelDelta ?? 0;
      return { handled: true, render: true };
    }
    if (this.palettePicker) return this.palettePicker.handleMouse?.(event) ?? { handled: true };
    if (this.runPicker) {
      const index = this.runPicker.hitRows.get(event.y);
      if (event.type === "click" && index !== undefined) {
        this.runPicker.selected = index;
        if ((event.clickCount ?? 1) > 1) this.run(() => this.selectRun());
      } else if (event.type === "wheel" && event.wheelDelta)
        this.runPicker.selected = Math.max(
          0,
          Math.min(this.runPicker.runs.length - 1, this.runPicker.selected + event.wheelDelta),
        );
      return { handled: true, render: true };
    }
    if (this.router.inspection) {
      if (event.type === "wheel") this.router.inspection.scroll += event.wheelDelta ?? 0;
      return { handled: true, render: true };
    }
    if (this.router.help || this.router.actions || this.router.searching)
      return { handled: true, render: false };
    const inside = (pane: Pane | undefined) =>
      Boolean(
        pane &&
        event.x - 1 >= pane.x &&
        event.x - 1 < pane.x + pane.width &&
        event.y >= pane.y &&
        event.y < pane.y + pane.height,
      );
    if (this.router.screen === "fleet" && event.type === "click") {
      const dependency =
        inside(this.fleetRegions.list) && this.fleetRegions.dependencyRows?.get(event.y);
      if (dependency) {
        this.router.inspectorFocus = false;
        this.router.activateDependency(dependency.key);
        return { handled: true, focus: true, render: true };
      }
      const filter = this.fleetRegions.filters?.find(inside);
      if (filter) {
        this.router.setFilter(filter.filter);
        return { handled: true, focus: true, render: true };
      }
      if (inside(this.fleetRegions.inspector)) {
        this.router.focusedDependency = undefined;
        this.router.inspectorFocus = true;
        return { handled: true, focus: true, render: true };
      }
    }
    if (
      this.router.screen === "conversation" &&
      event.y >= this.editorTop &&
      (event.type !== "wheel" || this.editor.isShowingAutocomplete())
    )
      return this.editor.handleMouse({
        ...event,
        y: event.y - this.editorTop + this.editorOffset,
        height: event.height - this.editorTop,
      });
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.router.screen === "fleet") {
        if (!inside(this.fleetRegions.list) && !inside(this.fleetRegions.inspector))
          return undefined;
        this.router.inspectorFocus = inside(this.fleetRegions.inspector);
        if (this.router.inspectorFocus) this.router.focusedDependency = undefined;
      }
      this.router.scroll(event.wheelDelta);
      return { handled: true, render: true };
    }
    if (this.router.screen === "fleet" && event.type === "click") {
      const ref = inside(this.fleetRegions.list) ? this.hitRows.get(event.y) : undefined;
      if (ref) {
        this.router.inspectorFocus = false;
        this.router.navigate("fleet", ref);
        if ((event.clickCount ?? 1) > 1) this.run(() => this.router.openFleetSelection());
        return { handled: true, focus: true, render: true };
      }
    }
    return undefined;
  }
  private async openRunPicker(): Promise<void> {
    if (!this.options.runs) return;
    const picker: RunPicker = {
      runs: [],
      selected: 0,
      scroll: 0,
      loading: true,
      skipped: 0,
      hitRows: new Map(),
    };
    this.runPicker = picker;
    this.router.setInspectorVisible(false);
    this.requestRender();
    try {
      const result = await this.options.runs.list();
      if (!this.alive || this.runPicker !== picker) return;
      picker.runs = result.runs;
      picker.skipped = result.skipped;
      picker.selected = Math.max(
        0,
        result.runs.findIndex((run) => run.directory === this.router.source.location?.directory),
      );
    } catch (error) {
      picker.error = surfaceError(error).message;
    } finally {
      picker.loading = false;
      this.requestRender();
    }
  }
  private async selectRun(): Promise<void> {
    const picker = this.runPicker;
    const run = picker?.runs[picker.selected];
    if (!picker || !run || picker.loading || !this.options.runs) return;
    picker.loading = true;
    this.requestRender();
    try {
      const source = await this.options.runs.open(run);
      if (!this.alive || this.runPicker !== picker) return;
      this.runPicker = undefined;
      this.requestRender();
      await this.options.openRun?.(source);
    } catch (error) {
      if (this.alive) this.runPicker = picker;
      picker.error = surfaceError(error).message;
    } finally {
      picker.loading = false;
      this.requestRender();
    }
  }
  private async submit(): Promise<void> {
    const text = this.editor.getExpandedText();
    const ref = this.router.selected;
    if (!ref) return;
    this.router.setDraft(text);
    this.sending = true;
    try {
      const local = parseConversationCommand(text, ref);
      let reply: SurfaceReply | undefined;
      if (local) {
        const { name, argument } = local;
        if (
          ["steer", "continue", "follow-up"].includes(name) &&
          !this.router.hasPendingInput(ref) &&
          !availableCommand(this.router, ref, name)
        ) {
          if (name === "continue" && inputAction(this.router, ref) === "Recover") {
            this.router.notice = "Can't continue · Cleanup unconfirmed";
            return;
          }
          this.router.notice =
            "Cannot " +
            name +
            " here. " +
            composerHint(inputAction(this.router, ref)) +
            ". Draft retained.";
          return;
        }
        switch (name) {
          case "stop":
            reply = await this.router.control("cancel");
            break;
          case "stop-assignment":
            reply = await this.router.control("cancel", "assignment");
            break;
          case "stop-run":
            this.router.actionIndex = agentActions(this.router).findIndex(
              (action) => action.scope === "run",
            );
            this.router.actions = true;
            break;
          case "background":
            reply = await this.router.control("background");
            break;
          case "recover":
            reply = await this.router.control("recover");
            break;
          case "reconnect":
            await this.router.reconnect();
            break;
          case "inspect":
            reply = await this.router.control("inspect");
            break;
          case "more":
            await this.router.loadConversation(true);
            break;
          case "refresh":
            await this.router.refresh();
            break;
          case "main":
            this.router.navigate("main");
            this.options.main();
            break;
          case "fleet":
            this.router.navigate("fleet");
            break;
          case "queued":
            this.router.toggleQueued();
            this.router.navigate("fleet");
            break;
          case "worker": {
            const [id, ordinal, extra] = argument.trim().split(/\s+/);
            if (!id || extra || (ordinal !== undefined && !/^[1-9]\d*$/.test(ordinal)))
              throw new Error("Use /worker <id> [positive assignment number]");
            if (
              !this.router.navigate("conversation", {
                run: this.router.state.run,
                worker: id,
                assignment: ordinal ? Number(ordinal) : this.router.state.latest[id],
              })
            )
              return;
            break;
          }
          case "latest":
            this.router.navigate("conversation", {
              ...ref,
              assignment: this.router.state.latest[ref.worker],
            });
            break;
          case "assignment":
            if (!/^[1-9]\d*$/.test(argument.trim()))
              throw new Error("Use /assignment <positive number>");
            if (
              this.router.selected &&
              !this.router.navigate("conversation", {
                ...this.router.selected,
                assignment: Number(argument),
              })
            )
              return;
            break;
          case "scroll": {
            const amount = argument === "up" ? -10 : argument === "down" ? 10 : Number(argument);
            if (!Number.isFinite(amount))
              throw new Error("Use /scroll up, down or a number of lines");
            this.router.scroll(Math.trunc(amount));
            break;
          }
          case "palette":
            if (argument.trim()) this.router.setPalette(readPalette(argument.trim(), "/palette"));
            else
              this.palettePicker = palettePicker({
                paint: (name) => this.paint(name),
                current: this.router.palette,
                ascii: this.options.ascii,
                motion: () => this.router.motion,
                requestRender: () => this.requestRender(),
                height: () => this.options.tui.terminal.rows,
                done: (name) => {
                  this.palettePicker = undefined;
                  if (name) this.router.setPalette(name);
                  this.requestRender();
                },
              });
            break;
          case "replace": {
            const replacement = /^(\S+)\s+([\s\S]+)$/.exec(argument.trim());
            if (!replacement) throw new Error("Use /replace <new-worker-id> <task>");
            reply = await this.router.replace(replacement[1], replacement[2]);
            break;
          }
          case "continue":
          case "follow-up":
          case "steer":
            reply = await this.router.submit(name === "follow-up" ? "follow_up" : name, argument);
            break;
          case "help":
            this.router.help = true;
            break;
        }
        if (
          !reply ||
          (reply.status === "ok" &&
            !(reply.response.method === "execute" && reply.response.result.status === "rejected"))
        )
          this.router.clearDraft(ref.worker, text);
      } else {
        const action = inputAction(this.router, ref);
        if (!this.router.hasPendingInput(ref) && action !== "Steer" && action !== "Follow up") {
          this.router.notice = composerHint(action) + ". Draft retained.";
          return;
        }
        await this.router.submit();
      }
    } finally {
      this.sending = false;
      this.syncEditor();
      this.requestRender();
    }
  }
  dispose(): void {
    if (!this.alive) return;
    this.alive = false;
    this.router.setInspectorVisible(false);
    this.palettePicker?.dispose();
    this.unsubscribe();
    this.router.setCovered(false);
  }
}
