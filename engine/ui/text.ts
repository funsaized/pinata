import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import type { AssignmentRef } from "../contracts/index.ts";
import type { Paint } from "./palette.ts";
import type { DetailGroup } from "./projection.ts";

export function asciiMode(): boolean {
  return process.env.TERM === "dumb" || process.env.PINATA_ASCII === "1";
}

export function productName(ascii = asciiMode()): string {
  return ascii ? "Pinata" : "Piñata";
}

// Only translate UI-owned literals. Worker text, user drafts and file names
// remain Unicode regardless of the terminal's decoration settings.
const replacements: Record<string, string> = {
  ñ: "n",
  "·": "|",
  "…": "...",
  "—": "-",
  "–": "-",
  "›": ">",
  "‹": "<",
  "↑": "Up",
  "↓": "Down",
  "←": "Left",
  "→": "Right",
  "↵": "Enter",
  "─": "-",
  "│": "|",
  "✦": "*",
  "✓": "+",
  "×": "x",
  "○": "o",
  "▾": "-",
  "▸": "+",
  "◆": "*",
  "●": "*",
  "−": "-",
};
export function uiText(text: string, ascii = asciiMode()): string {
  return ascii
    ? text
        .replaceAll("↑↓", "Up/Down")
        .replace(/\P{ASCII}/gu, (glyph) => replacements[glyph] ?? glyph)
    : text;
}

// Worker IDs are restricted to ASCII by idSchema. Keep the disambiguating
// suffix of names like parser-1 and parser-2 in narrow panes.
export function workerLabel(ref: AssignmentRef, width: number, ascii = asciiMode()): string {
  const suffix = "/" + ref.assignment;
  const nameWidth = Math.max(1, width - suffix.length);
  if (ref.worker.length <= nameWidth) return ref.worker + suffix;
  if (nameWidth < 3) return ref.worker.slice(-nameWidth) + suffix;
  const tail = Math.floor((nameWidth - 1) / 2);
  return (
    ref.worker.slice(0, nameWidth - 1 - tail) +
    (ascii ? "~" : "…") +
    ref.worker.slice(-tail) +
    suffix
  );
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function withoutLastGrapheme(text: string): string {
  const last = graphemes.segment(text).containing(text.length - 1);
  return last ? text.slice(0, last.index) : "";
}

// Walk back from the caret. A pasted search can be much longer than
// the viewport. Only measure clusters that could appear on screen.
export function searchTail(text: string, width: number, ascii = asciiMode()): string {
  if (width < 1) return "";
  if (text.length <= width && visibleWidth(text) <= width) return text;
  const segments = graphemes.segment(text);
  let start = text.length;
  let suffix = start;
  let remaining = width;
  while (start > 0) {
    const part = segments.containing(start - 1);
    if (!part) break;
    remaining -= visibleWidth(part.segment);
    if (remaining < 0) return (ascii ? "~" : "…") + text.slice(suffix);
    start = part.index;
    // If the whole query fits we won't need a cell for the marker.
    if (remaining > 0) suffix = start;
  }
  return text;
}

export function runArgument(run: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(run)) return run;
  // Keep even control characters and direction marks copyable on one terminal line.
  return JSON.stringify(run).replace(
    /[^ -~]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

// Runtime and worker strings are data. Remove control sequences before adding
// palette-owned styling; preserve graphemes and newlines in the readable text.
export function displayText(value: string): string {
  return stripTerminalSequences(value).replace(
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (character) => {
      if (character === "\t") return "    ";
      return character === "\n" ? character : "";
    },
  );
}

// Clipping a styled row can segment every grapheme. Keep Pi's exact result,
// including terminal resets, for a few frames of short rows in this view.
const clips = new WeakMap<object, Map<string, { width: number; clipped: string }>>();
export function fit(text: string, width: number, view?: object): string {
  const columns = Math.max(1, width);
  if (!view || text.length > 1024) return truncateToWidth(text, columns, "");
  let rows = clips.get(view);
  if (!rows) {
    rows = new Map();
    clips.set(view, rows);
  }
  const previous = rows.get(text);
  if (previous?.width === columns) return previous.clipped;
  const clipped = truncateToWidth(text, columns, "");
  if (!previous && rows.size >= 192) rows.delete(rows.keys().next().value ?? "");
  rows.set(text, { width: columns, clipped });
  return clipped;
}
// The input has no newlines, tabs or styles. Each UTF-16 code
// unit costs at most two cells. Ask Pi for uncertain cases.
export function fitsLine(value: string, width: number): boolean {
  let bound = value.length;
  if (bound * 2 <= width) return true;
  for (let index = 0; index < value.length && bound <= width; index++)
    if (value.charCodeAt(index) > 127) bound++;
  return bound <= width || visibleWidth(value) <= width;
}

export function lines(text: string, width: number): string[] {
  if (width < 1) return wrapTextWithAnsi(displayText(text), 1).map((line) => fit(line, width));
  const rows: string[] = [];
  for (const line of displayText(text).split("\n")) {
    if (fitsLine(line, width)) rows.push(line);
    else {
      for (const wrapped of wrapTextWithAnsi(line, width)) {
        rows.push(visibleWidth(wrapped) <= width ? wrapped : fit(wrapped, width));
      }
    }
  }
  return rows;
}
export function padded(text: string, width: number, view?: object): string {
  // Pi clips runs between terminal sequences separately. Measuring the
  // whole row first is safe only when styling can't split a grapheme.
  if (text.length <= 1024 && !text.includes("\x1b") && !text.includes("\t")) {
    const cells = visibleWidth(text);
    if (cells <= width) return text + " ".repeat(width - cells);
  }
  const clipped = fit(text, width, view);
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export function detailRows(groups: DetailGroup[], width: number, paint: Paint): string[] {
  return groups.flatMap(({ title, fields }) => {
    let labelWidth = 2;
    for (const [label] of fields) labelWidth = Math.max(labelWidth, label.length + 2);
    const align = width >= labelWidth + 16;
    return [
      paint("strong", fit(title, width)),
      ...fields.flatMap(([label, value]) => {
        if (!label) return lines(value, width).map((line) => paint("error", line));
        if (!align) return [paint("muted", fit(label, width)), ...lines(value, width)];
        return lines(value, width - labelWidth).map(
          (line, index) =>
            (index === 0 ? paint("muted", label.padEnd(labelWidth)) : " ".repeat(labelWidth)) +
            paint("text", line),
        );
      }),
      "",
    ];
  });
}
