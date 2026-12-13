import {
  assignmentKey,
  type Assignment,
  type AssignmentRef,
  type Config,
  type CoreState,
  type Transition,
} from "../contracts/index.ts";
import { assignmentDecisions } from "./projection.ts";
import type { Paint } from "./palette.ts";
import { activityIndicator, activityStepMs, paintActivity, restingMarker } from "./tree.ts";

type Motion = Config["ui"]["motion"];
type Effect = keyof typeof durations;
const durations = {
  unfold: 160,
  wake: 200,
  tool: 120,
  question: 300,
  finish: 440,
  release: 440,
  burst: 600,
};
type Accent = { effect: Effect; at: number; until: number };
type Batch = { pending: Set<string>; size: number };

function success(state: CoreState, key: string): boolean {
  const result = state.results[key]?.result;
  const execution = result?.execution;
  const questions = result && assignmentDecisions(state, result.ref);
  return (
    execution?.phase === "ended" &&
    execution.reason === "completed" &&
    execution.cleanup === "confirmed" &&
    !execution.outputTruncated &&
    !result.reportingError &&
    !result.finalizationErrors?.length &&
    !Object.hasOwn(state.cancelled, key) &&
    !questions?.open.length &&
    !questions?.closed.some((message) => !message.answer)
  );
}

// Keep only presentation timestamps and identities. Every frame uses the current
// assignment, never a captured line or a count of frames that happened to paint.
export class CompletionRows {
  private readonly now: () => number;
  private readonly reschedule: () => void;
  private readonly visible = new Set<string>();
  private readonly accents = new Map<string, Accent>();
  private readonly batches = new Map<string, Batch>();
  private scope?: string;
  private frame = 0;
  private mode: Motion = "off";
  private running = false;
  private passing = false;
  private burst?: Accent & { count: number };
  private release?: { from: AssignmentRef; targets: AssignmentRef[]; at: number };

  constructor(now: () => number, reschedule: () => void) {
    this.now = now;
    this.reschedule = reschedule;
  }

  get size(): number {
    let count = 0;
    for (const { effect } of this.accents.values()) if (effect === "finish") count++;
    return count;
  }

  *finishing() {
    for (const [key, accent] of this.accents) if (accent.effect === "finish") yield key;
  }
  has(key: string): boolean {
    return this.accents.get(key)?.effect === "finish";
  }

  // Until the first frame, we don't know which rows can show progress.
  mayShow(key: string): boolean {
    return !this.scope || this.visible.has(key);
  }

  clear(): void {
    this.visible.clear();
    this.accents.clear();
    this.burst = undefined;
    this.running = false;
    this.passing = false;
    this.scope = undefined;
    this.reschedule();
  }

  reset(): void {
    this.release = undefined;
    this.batches.clear();
    this.clear();
  }

  begin(scope: string, mode: Motion): void {
    if (this.scope !== scope || this.mode !== mode) this.clear();
    this.scope = scope;
    this.mode = mode;
    this.frame = this.now();
    this.expire();
    this.visible.clear();
    this.running = false;
    this.passing = false;
  }

  end(): void {
    for (const key of this.accents.keys()) if (!this.visible.has(key)) this.accents.delete(key);
    this.reschedule();
  }

  expire(): void {
    const now = this.now();
    for (const [key, { until }] of this.accents) if (now >= until) this.accents.delete(key);
    if (this.burst && now >= this.burst.until) this.burst = undefined;
    if (this.release && now - this.release.at >= durations.release) this.release = undefined;
  }

  get delay(): number | undefined {
    if (this.scope && (this.burst || this.accents.size || (this.release && this.passing))) {
      if (this.mode === "full") return 40;
      const until = Math.min(
        this.burst?.until ?? Infinity,
        ...Array.from(this.accents.values(), (accent) => accent.until),
      );
      return Math.max(1, Math.ceil(until - this.now()));
    }
    if (this.running) return this.mode === "full" ? activityStepMs : 1000;
    return undefined;
  }

  private accent(effect: Effect): Accent {
    const at = this.now();
    return { effect, at, until: at + (this.mode === "full" ? durations[effect] : 160) };
  }

  private change(key: string, effect: Effect): void {
    if (this.mode === "off" || !this.scope) return;
    if (effect !== "unfold" && !this.visible.has(key)) return;
    this.accents.set(key, this.accent(effect));
  }

  toolChanged(key: string): void {
    this.change(key, "tool");
  }

  observe(transition: Transition, state: CoreState): void {
    const accepted = transition.kind === "schedule_occurrence" ? transition.acceptance : transition;
    if (accepted?.kind === "accepted") {
      const keys = accepted.assignments.map((assignment) => assignmentKey(assignment.ref));
      if (keys.length > 1) {
        // One accepted worker batch, even when several requests settle together.
        const batch = { size: keys.length, pending: new Set(keys) };
        for (const key of keys) this.batches.set(key, batch);
      }
      for (const key of keys) this.change(key, "unfold");
    } else if (transition.kind === "message_sent" && transition.message.decision)
      this.change(assignmentKey(transition.message.from), "question");
    else if (transition.kind === "assignment_state" && transition.execution.phase === "running")
      this.change(assignmentKey(transition.ref), "wake");
    else if (transition.kind === "settled") {
      const key = assignmentKey(transition.result.ref);
      if (this.release) {
        this.release.targets = this.release.targets.filter((ref) => assignmentKey(ref) !== key);
        if (!this.release.targets.length) this.release = undefined;
      }
      const completed = success(state, key);
      this.accents.delete(key);
      if (completed) this.change(key, "finish");
      const batch = this.batches.get(key);
      if (!batch) return;
      this.batches.delete(key);
      batch.pending.delete(key);
      if (!completed) {
        for (const other of batch.pending) this.batches.delete(other);
      } else if (!batch.pending.size && this.scope && this.mode !== "off")
        this.burst = { ...this.accent("burst"), count: batch.size };
    }
  }

  released(from: AssignmentRef, targets: AssignmentRef[], mode: Motion = this.mode): void {
    this.release = mode === "full" ? { from, targets, at: this.now() } : undefined;
    if (mode === "reduced") for (const ref of targets) this.change(assignmentKey(ref), "release");
  }

  handoff(selected: AssignmentRef | undefined, ascii: boolean, mode: Motion): string | undefined {
    const release = this.release;
    if (mode !== "full" || !release || !selected || this.now() - release.at >= durations.release)
      return;
    const key = assignmentKey(selected);
    const target =
      release.targets.find((ref) => assignmentKey(ref) === key) ??
      (assignmentKey(release.from) === key ? release.targets[0] : undefined);
    if (!target) return;
    this.passing = true;
    const step = Math.min(3, Math.floor((this.now() - release.at) / 110));
    const trail = ascii ? "->" : "─".repeat(step) + "◆" + "─".repeat(3 - step);
    return `${release.from.worker} ${trail} ${target.worker} ready`;
  }

  get batchCount(): number | undefined {
    return this.burst?.count;
  }

  heading(ascii: boolean, paint: Paint): string {
    if (!this.burst) return paint("accent.pink", ascii ? "* " : "✦ ");
    if (this.mode === "reduced") return paint("strong", paint("success", ascii ? "+ " : "✓ "));
    const frame = Math.floor((this.frame - this.burst.at) / 100);
    const stars = ascii
      ? ["+.", "**", ".*", "*.", "+*", "+ "]
      : ["✦·", "✧✦", "·✧", "✦·", "✓✦", "✓ "];
    return paint(frame < 4 ? "accent.yellow" : "success", stars[frame] ?? stars[5]);
  }

  track(state: CoreState, assignment: Assignment, options: TrackOptions): string {
    const key = assignmentKey(assignment.ref);
    this.visible.add(key);
    const accent = this.accents.get(key);
    const elapsed = this.frame - (accent?.at ?? 0);
    const { paint, ascii, prefix = "" } = options;
    const question = Boolean(assignmentDecisions(state, assignment.ref)?.open.length);
    const active = !["queued", "ended"].includes(assignment.execution.phase);
    if (active && !question) this.running = true;
    const marker = () => workerTrack(state, assignment, options, this.mode, this.frame);
    if (this.mode !== "full") return accent ? paint("strong", marker()) : marker();
    if (question) {
      if (accent?.effect === "question" && elapsed >= 60 && elapsed < 220)
        return paint("marker.warning", prefix + (ascii ? ". ? ." : "· ? ·"));
      return marker();
    }
    if (accent?.effect === "finish") {
      if (elapsed < 240)
        return paintActivity(
          prefix + activityIndicator("full", elapsed * 5, "", 0, 5, ascii),
          paint,
        );
      if (elapsed < 360) return paint("marker.success", prefix + (ascii ? "* + *" : "✦ ✓ ✦"));
      return marker();
    }
    if (assignment.execution.phase === "ended") return marker();
    if (this.release?.targets.some((ref) => assignmentKey(ref) === key)) {
      this.passing = true;
      const step = Math.floor((this.frame - this.release.at) / 88);
      const rail = ascii ? "-" : "─";
      return paint(
        "marker.accent.pink",
        prefix + rail.repeat(step) + (ascii ? "*" : "◆") + rail.repeat(4 - step),
      );
    }
    if (accent?.effect === "unfold") {
      const rail = ascii ? "-" : "─";
      return paint("marker.muted", prefix + rail.repeat(1 + Math.floor(elapsed / 40)).padEnd(5));
    }
    if (accent?.effect === "wake")
      return paintActivity(prefix + (elapsed < 100 ? "  c  " : ascii ? " C  o" : " C  ·"), paint);
    if (accent?.effect === "tool") return paint("strong", marker());
    return marker();
  }
}

type TrackOptions = {
  paint: Paint;
  ascii: boolean;
  row: number;
  cycle: number;
  prefix?: string;
  color: string;
};

export function workerTrack(
  state: CoreState,
  assignment: Assignment,
  options: TrackOptions,
  motion: Motion,
  now: number,
): string {
  const { prefix = "", paint, ascii, row, cycle, color } = options;
  if (assignmentDecisions(state, assignment.ref)?.open.length)
    return paint("marker.warning", prefix + "  ?  ");
  if (["queued", "ended"].includes(assignment.execution.phase))
    return paint("marker." + color, prefix + `  ${restingMarker(assignment, ascii, state)}  `);
  const track = activityIndicator(motion, now, prefix, row, cycle, ascii);
  return motion === "full" ? paintActivity(track, paint) : paint("marker." + color, track);
}
