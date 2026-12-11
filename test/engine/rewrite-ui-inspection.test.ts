import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { assignmentKey, type ApplicationIntent } from "../../engine/contracts/index.ts";
import { inspectRows, patchRows, type Inspection } from "../../engine/ui/inspection.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { uiState } from "./rewrite-ui-fixture.ts";

const plain = createPaint("terminal-default");
const patch = [
  "diff --git a/relay  file.md b/relay  file.md",
  "@@ -1 +1 @@",
  "-old",
  "+new 🍬",
  "diff --git a/added b/added",
  "+another file",
].join("\n");

function fixture() {
  const state = uiState(1);
  const [assignment] = Object.values(state.assignments);
  const { ref } = assignment;
  assignment.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  const artifact = { digest: "a".repeat(64), size: 1 };
  const worktree = {
    path: "/tmp/tree  1",
    base: "b".repeat(40),
    gitDirectory: "/tmp/git",
    plan: artifact,
  };
  state.results[assignmentKey(ref)] = {
    artifact,
    result: {
      ref,
      worktree,
      execution: assignment.execution,
      summary: "Done",
      artifacts: [],
      usage: { expectedAttempts: [], observations: [], complete: false, total: null },
    },
  };
  return { state, ref, worktree };
}

test("patch preview highlights current files separately from conflicts and historical receipts", () => {
  const { state, ref, worktree } = fixture();
  const destination = join("project  directory", "source");
  const intent: ApplicationIntent = {
    ref,
    worktree,
    destination,
    id: "review",
    requestId: "first",
    ownerEpoch: "epoch",
    command: { kind: "apply", ref, destination },
  };
  state.applications.review = {
    intent,
    status: "uncertain",
    error: { code: "conflict", message: "Destination has conflicting changes: relay  file.md" },
  };
  state.applications.retry = {
    intent: { ...intent, id: "retry", requestId: "next" },
    status: "completed",
    receipt: {
      destination,
      worktree,
      status: "applied",
      operationId: "retry",
      revision: 2,
      tree: "c".repeat(40),
      freshness: "matching",
    },
  };
  state.applications.other = {
    intent: { ...intent, id: "other", ref: { ...ref, assignment: 2 } },
    status: "pending",
  };
  const paint = createPaint("pinata", { mode: "truecolor" });
  const rows = patchRows(state, ref, patch, 100, paint);
  const text = rows.map(stripTerminalSequences).join("\n");
  assert.match(text, /Current worktree .* frozen base/);
  assert(text.includes(worktree.path));
  assert(text.includes(worktree.base));
  assert(text.includes("2 files in preview\nrelay  file.md\nadded"));
  assert.match(text, /Application uncertain .* review/);
  assert.match(text, /\nDestination has conflicting changes: relay  file.md/);
  assert.match(text, /Receipt applied .* retry/);
  assert.match(text, /Destination at receipt: matching/);
  assert.match(text, /Later edits can change this diff/);
  assert(text.includes(join(destination, ".pinata", "applications", "journal.json")));
  assert.equal(text.match(/journal\.json/g)?.length, 1);
  assert.doesNotMatch(text, /Retained snapshot|pending/);
  assert(rows.includes(paint("success", "+new 🍬")));
  assert(rows.includes(paint("error", "-old")));
  assert(rows.includes(paint("accent.cyan", "@@ -1 +1 @@")));
});

test("headings, truncation and navigation survive narrow patch views and scrolling", () => {
  const { state, ref } = fixture();
  const inspection: Inspection = {
    ref,
    scroll: 0,
    content: { kind: "patch", patch: patch + "\n[Preview limited to 32 KiB]" },
  };
  const top = inspectRows(state, inspection, 28, 18, plain);
  assert(top.every((row) => visibleWidth(row) <= 28));
  const text = top.join(" ").replaceAll(/\s+/g, " ");
  assert.match(text, /Current worktree .* changes since frozen base/);
  assert.match(text, /Preview limited to 32 KiB. File list may be incomplete./);
  assert.match(text, /Esc back/);
  inspection.scroll = 1000;
  const end = inspectRows(state, inspection, 28, 8, plain);
  assert.equal(end.length, 8);
  assert(end.includes("+another file"));
  assert(inspection.scroll > 0 && inspection.scroll < 1000);
  const saved = inspectRows(
    state,
    { ref, scroll: 0, content: { kind: "changes", ref, source: "unavailable", changes: [] } },
    28,
    8,
    plain,
  );
  assert(saved.includes("No retained snapshot"));
  assert(!saved.join("\n").includes("Current worktree"));
});

test("sensitive multiline patch content cannot leak into the summary or diff", () => {
  const { state, ref } = fixture();
  const injected =
    patch +
    "\n+\u001b[32mPASSWORD='first\n+second'\n+\u202eunsafe\n" +
    patch.replaceAll("added", "later");
  const text = patchRows(state, ref, injected, 100, plain).join("\n");
  assert.match(text, /Possible secret/);
  assert.match(text, /\[redacted\]/);
  assert.doesNotMatch(text, /first|second|unsafe|later|\u202e/);
  assert(!text.includes("\u001b"));
});

test("the recovery outcome leads the inspection and the original receipt remains available", () => {
  const { state, ref } = fixture();
  const receipt = {
    ref,
    status: "uncertain" as const,
    attemptId: "original",
    detail: "Check cleanup",
  };
  const inspection: Inspection = { ref, scroll: 0, content: { kind: "recovery", receipt } };
  for (const width of [28, 80, 120]) {
    const rows = inspectRows(state, inspection, width, 50, plain);
    assert.match(rows[0], /^uncertain .* worker-1\/1/);
    assert(rows.some((line) => line.includes("original")));
    assert(rows.every((line) => visibleWidth(line) <= width));
    assert.equal(rows.filter((line) => line.includes("worker-1/1")).length, 1);
  }
});
