import { visibleWidth, sliceByColumn } from "@earendil-works/pi-tui";
import type { ProjectRun } from "../sources/project.ts";
import type { Paint } from "./palette.ts";
import { displayText, fit, padded, uiText } from "./text.ts";

export type RunPicker = {
  runs: ProjectRun[];
  selected: number;
  scroll: number;
  loading: boolean;
  skipped: number;
  error?: string;
  hitRows: Map<number, number>;
};

function singleLine(text: string): string {
  return displayText(text).replaceAll("\n", " ");
}

export function renderRuns(
  picker: RunPicker,
  options: {
    width: number;
    height: number;
    workspace: string;
    current?: string;
    paint: Paint;
  },
): string[] {
  const { width, height, paint } = options;
  const output = [
    paint("strong", "Project runs"),
    paint("muted", singleLine(options.workspace)),
    "",
  ];
  const available = Math.max(1, Math.floor((height - 6) / 2));
  picker.selected = Math.max(0, Math.min(picker.selected, picker.runs.length - 1));
  picker.scroll = Math.min(picker.scroll, picker.selected);
  if (picker.selected >= picker.scroll + available) picker.scroll = picker.selected - available + 1;
  picker.hitRows.clear();
  for (const [index, run] of picker.runs
    .slice(picker.scroll, picker.scroll + available)
    .entries()) {
    const selected = picker.scroll + index === picker.selected;
    const current = run.directory === options.current;
    const sep = uiText(" · ");
    const id = singleLine(run.run);
    let widthNeeded = /^[a-f0-9-]{36}$/i.test(id) ? 8 : 12;
    let short = fit(id, widthNeeded);
    while (
      short !== id &&
      picker.runs.some((other) => other !== run && singleLine(other.run).startsWith(short))
    ) {
      short = fit(id, ++widthNeeded);
    }
    const date = run.createdAt
      ? new Date(run.createdAt).toISOString().slice(0, 16).replace("T", " ") + " UTC"
      : "";
    const status = run.live ? (run.control ? "Live control" : "Live read-only") : "Saved read-only";
    const summary = run.summary
      ? `${run.summary.workers} workers, ${run.summary.unfinished} unfinished`
      : "";
    const label = [
      `${selected ? ">" : " "} ${short}`,
      status,
      current ? "current" : "",
      date,
      summary,
    ]
      .filter(Boolean)
      .join(sep);
    picker.hitRows.set(output.length, picker.scroll + index);
    picker.hitRows.set(output.length + 1, picker.scroll + index);
    output.push(paint(selected ? "focus" : "text", displayText(padded(singleLine(label), width))));
    const location = run.workspace === options.workspace ? run.directory : run.workspace;
    const path = singleLine(location);
    output.push(
      paint(
        "muted",
        "  " +
          (visibleWidth(path) > width - 2
            ? "..." + sliceByColumn(path, visibleWidth(path) - width + 5, Math.max(1, width - 5))
            : path),
      ),
    );
  }
  if (picker.loading) output.push(paint("muted", "Loading project runs..."));
  else if (!picker.runs.length && !picker.error) output.push("No retained runs in this project.");
  if (picker.error) output.push(paint("error", singleLine(picker.error)));
  if (picker.skipped)
    output.push(paint("warning", `${picker.skipped} run folders could not be read.`));
  const body = output.slice(0, Math.max(0, height - 1));
  while (body.length < height - 1) body.push("");
  body.push(
    paint(
      "muted",
      uiText(
        width < 50 ? "Enter open · Esc back" : "↑↓ select · Enter open · r refresh · Esc back",
      ),
    ),
  );
  return body.slice(0, height).map((line) => fit(line, width));
}
