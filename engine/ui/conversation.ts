import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { dependencyPageSchema } from "../contracts/dependencies.ts";
import { executionSchema } from "../contracts/lifecycle.ts";
import type { Paint } from "./palette.ts";
import { assignmentBrief, safePreview, safePreviewBlock } from "../sources/preview.ts";
import { asciiMode, displayText, fit, lines, uiText } from "./text.ts";
import { resultStatus } from "./projection.ts";

export type ConversationSurface = "pending" | "success" | "error" | "custom";

export type ConversationPresentation = {
  markdown: MarkdownTheme;
  cacheKey: string;
  outputPad?: number;
  surface?(kind: ConversationSurface, rows: string[], width: number): string[];
  user(text: string, width: number): string[];
  thinking?(text: string, width: number): string[];
  code(text: string, language: string, width: number): string[];
  file(text: string, path: string, width: number): string[];
};
type ConversationOptions = {
  width: number;
  paint: Paint;
  layoutOwner?: object;
  expanded: boolean;
  showThinking?: boolean;
  details?: boolean;
  toolShortcut?: string;
  thinkingShortcut?: string;
  presentation?: ConversationPresentation;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((part) => {
      const item = object(part);
      return item?.type === "text" ? [String(item.text ?? "")] : [];
    })
    .join("\n\n");
}
function theme(paint: Paint): MarkdownTheme {
  return {
    heading: (value) => paint("strong", paint("accent", value)),
    link: (value) => paint("accent", value),
    linkUrl: (value) => paint("muted", value),
    code: (value) => paint("accent.cyan", value),
    codeBlock: (value) => paint("text", value),
    codeBlockBorder: (value) => paint("border", value),
    quote: (value) => paint("muted", value),
    quoteBorder: (value) => paint("border", value),
    hr: (value) => paint("border", value),
    listBullet: (value) => paint("accent", value),
    bold: (value) => paint("strong", value),
    italic: (value) => value,
    strikethrough: (value) => value,
    underline: (value) => value,
  };
}

export function conversationMarkdown(
  value: string,
  width: number,
  paint: Paint,
  presentation?: ConversationPresentation,
): string[] {
  return new Markdown(
    displayText(value),
    width > 2 ? (presentation?.outputPad ?? 1) : 0,
    0,
    presentation?.markdown ?? theme(paint),
  ).render(width);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    // A retained tool may return plain text or a fragment of a paginated result.
    return undefined;
  }
}

function dependencyOutput(details: unknown, raw: string, expanded: boolean): string | undefined {
  let parsed = dependencyPageSchema.safeParse(details);
  if (!parsed.success) parsed = dependencyPageSchema.safeParse(parseJson(raw));
  if (!parsed.success) return undefined;
  const page = parsed.data;
  if (page.kind === "list") {
    if (expanded) return JSON.stringify(page, null, 2);
    return [
      `${page.total} ${page.total === 1 ? "prerequisite" : "prerequisites"}`,
      ...page.entries.map(
        ({ ref, execution, summary, summaryComplete }) =>
          `${ref.worker}/${ref.assignment}${uiText(" · ")}${resultStatus(execution)}` +
          (summary
            ? `
${summary}${summaryComplete ? "" : uiText("…")}`
            : ""),
      ),
    ].join("\n");
  }
  const { text: fragment, ...metadata } = page;
  const frozen =
    page.offset === 0 && page.next === undefined ? object(parseJson(fragment)) : undefined;
  if (expanded)
    return `${JSON.stringify(metadata, null, 2)}

${frozen ? JSON.stringify(frozen, null, 2) : fragment}`;
  const end = page.next ?? page.total;
  const result = `${page.ref.worker}/${page.ref.assignment}${uiText(" · ")}${page.offset === 0 && end === page.total ? "Frozen result" : `Result page ${page.offset}${uiText("–")}${end} of ${page.total}`}`;
  if (typeof frozen?.summary !== "string") return result;
  const execution = executionSchema.safeParse(frozen.execution);
  const status = execution.success ? `${uiText(" · ")}${resultStatus(execution.data)}` : "";
  return `${result}${status}\n${frozen.summary}`;
}

function workerError(message: string): string {
  const start = message.indexOf("{");
  const error = start < 0 ? undefined : object(parseJson(message.slice(start)));
  const reason = typeof error?.message === "string" ? error.message : message.split("\n")[0];
  return "Worker error - " + safePreview(reason);
}

type TextBlock = { value: string; kind: "markdown" | "user"; rows: string[] };
const lastLayout = new WeakMap<object, { key: string; blocks: TextBlock[] }>();

// A refreshed page has new entries. Only reuse individual text layouts from
// the last render in this viewer. Recompute tool pairing, input suppression
// and ordering even when a later result changes an earlier row.
function textLayout(options: ConversationOptions, key: string) {
  const { width, paint, presentation, layoutOwner } = options;
  const last = layoutOwner && lastLayout.get(layoutOwner);
  const previous = last?.key === key ? last.blocks : undefined;
  const blocks: TextBlock[] = [];
  if (layoutOwner) lastLayout.set(layoutOwner, { key, blocks });
  return (value: string, kind: TextBlock["kind"] = "markdown"): string[] => {
    const block = previous?.[blocks.length];
    if (block && block.kind === kind && block.value === value) {
      blocks.push(block);
      return block.rows;
    }
    const rows =
      kind === "user" && presentation
        ? presentation.user(displayText(value), width)
        : conversationMarkdown(value, width, paint, presentation);
    if (layoutOwner) blocks.push({ kind, value, rows });
    return rows;
  };
}

// Render retained data using Pi's public Markdown component. Tool bursts are
// shown with bounded output previews without hiding the agent's progress.
function renderEntries(entries: unknown[], options: ConversationOptions, key: string): string[] {
  const { width, paint, expanded } = options;
  const output: string[] = [];
  const calls = new Map<string, { label: string; args?: unknown; path?: string }>();
  const toolWidth =
    options.presentation?.surface && width > 2
      ? width - 2 * (options.presentation.outputPad ?? 1)
      : width;
  const toolHint = options.toolShortcut ?? "ctrl+o";
  const thinkingHint = options.thinkingShortcut ?? "ctrl+t";
  const code = (value: string, language: string) =>
    options.presentation?.code(value, language, toolWidth) ?? lines(value, toolWidth);
  const results = new Set<string>();
  for (const entry of entries) {
    const message = object(object(entry)?.message);
    if (message?.role === "toolResult") results.add(String(message.toolCallId));
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const item = object(part);
      if (item?.type !== "toolCall") continue;
      const args = object(item.arguments);
      const target = args?.path;
      const label = safePreview(
        `${String(item.name)} ${typeof target === "string" ? target.split("\n")[0] : ""}`,
      ).trim();
      calls.set(String(item.id), {
        label,
        args: item.arguments,
        path: typeof args?.path === "string" ? args.path : undefined,
      });
    }
  }
  const surface = (start: number, kind: ConversationSurface) => {
    if (!options.presentation?.surface) return;
    const rows = output.splice(start);
    while (rows.at(-1) === "") rows.pop();
    output.push(...options.presentation.surface(kind, rows, width), "");
  };
  const markdown = textLayout(options, key);
  const expansionHint = toolHint ? `${uiText(" · ")}${toolHint} to expand` : "";
  const inputTexts = new Set<string>();
  for (const value of entries) {
    const entry = object(value);
    const isInput =
      !options.details && entry?.type === "custom_message" && entry.customType === "pinata.input";
    const message = isInput
      ? { role: "user", content: entry.content }
      : entry && object(entry.message);
    if (!message) {
      if (options.details) {
        output.push(...markdown(JSON.stringify(value, null, 2)), "");
      }
      continue;
    }
    const role = String(message.role ?? "message");
    if (isInput) inputTexts.add(text(message.content));
    else if (role === "assistant") inputTexts.clear();
    const start = output.length;
    if (role === "assistant" && typeof message.errorMessage === "string" && message.errorMessage) {
      const reason = workerError(message.errorMessage);
      output.push(...lines(reason, width).map((line) => paint("error", line)), "");
    }
    if (role === "toolResult") {
      const report = object(object(message.details)?.report);
      if (message.toolName === "submit_result" && report && !message.isError) {
        output.push(paint("strong", paint("accent", "Worker report")));
        if (typeof report.summary === "string") output.push(...markdown(report.summary), "");
        const assessment = object(report.assessment);
        if (Array.isArray(assessment?.findings)) {
          output.push(
            ...markdown(
              assessment.findings
                .map((finding) =>
                  typeof finding === "string" ? `- ${finding}` : `- ${JSON.stringify(finding)}`,
                )
                .join("\n"),
            ),
            "",
          );
        }
        const extra = Object.fromEntries(
          Object.entries(report).filter(([key]) => key !== "summary" && key !== "assessment"),
        );
        const assessmentExtra =
          assessment &&
          Object.fromEntries(Object.entries(assessment).filter(([key]) => key !== "findings"));
        if (assessmentExtra && Object.keys(assessmentExtra).length)
          extra.assessment = assessmentExtra;
        if (report.assessment && !assessment) extra.assessment = report.assessment;
        if (Object.keys(extra).length)
          output.push(...lines(JSON.stringify(extra, null, 2), width), "");
        surface(start, "custom");
        continue;
      }
      const call = calls.get(String(message.toolCallId));
      const label = call?.label ?? displayText(String(message.toolName ?? "tool"));
      output.push(
        paint(
          message.isError ? "error" : "strong",
          fit(`${label}${message.isError ? uiText(" · failed") : ""}`, toolWidth),
        ),
      );
      if (expanded && call?.args !== undefined) {
        output.push(...code(JSON.stringify(call.args, null, 2), "json"), "");
      }
      const content = displayText(text(message.content));
      const raw =
        expanded || message.toolName === "pinata_dependency" ? content : safePreviewBlock(content);
      const dependency =
        message.toolName === "pinata_dependency" && !message.isError
          ? dependencyOutput(message.details, raw, expanded)
          : undefined;
      const structured =
        !dependency && !message.isError && message.toolName !== "read" && /^\s*[[{]/.test(raw)
          ? parseJson(raw)
          : undefined;
      if (structured !== undefined && !expanded) {
        output.push(paint("muted", fit(`JSON output${expansionHint}`, toolWidth)));
      } else {
        const body =
          call?.path && message.toolName === "read" && options.presentation
            ? options.presentation.file(raw, call.path, toolWidth)
            : structured !== undefined
              ? code(JSON.stringify(structured, null, 2), "json")
              : code(dependency ?? raw, "text");
        const previewRows = dependency ? 4 : 10;
        output.push(...(expanded ? body : body.slice(0, previewRows)));
        if (!expanded && dependency)
          output.push(paint("muted", fit(`Retained evidence${expansionHint}`, toolWidth)));
        else if (!expanded && body.length > previewRows)
          output.push(
            paint(
              "muted",
              fit(
                `${uiText("…")} ${body.length - previewRows} more lines${expansionHint}`,
                toolWidth,
              ),
            ),
          );
      }
      output.push("");
      surface(start, message.isError ? "error" : "success");
      continue;
    }
    let body = role === "assistant" && Array.isArray(message.content) ? "" : text(message.content);
    if (!options.details && role === "user") {
      const brief = assignmentBrief(body, inputTexts);
      if (brief !== undefined) {
        body = brief;
        inputTexts.clear();
      }
    }
    if (body) {
      if (role === "user" && options.presentation) {
        output.push(...markdown(body, "user"), "");
      } else {
        if (!options.presentation || role !== "assistant")
          output.push(
            paint(
              "strong",
              role === "assistant" ? "Assistant" : role === "user" ? "You" : displayText(role),
            ),
          );
        output.push(...markdown(body), "");
      }
    }
    if (role === "custom" && body) surface(start, "custom");
    if (Array.isArray(message.content))
      for (const part of message.content) {
        const item = object(part);
        if (item?.type === "text" && role === "assistant") {
          const reply = String(item.text ?? "").trim();
          if (reply) output.push(...markdown(reply), "");
        } else if (item?.type === "toolCall") {
          if (results.has(String(item.id))) continue;
          const callStart = output.length;
          const label = calls.get(String(item.id))?.label ?? displayText(String(item.name));
          if (expanded) {
            output.push(paint("strong", fit(label, toolWidth)));
            if (item.arguments !== undefined)
              output.push(...code(JSON.stringify(item.arguments, null, 2), "json"), "");
          } else if (item.name !== "submit_result") {
            output.push(paint("accent", fit(label, toolWidth)));
          }
          if (output.length > callStart) {
            surface(callStart, "pending");
          }
        } else if (item?.type === "thinking" && String(item.thinking ?? "").trim()) {
          if (options.showThinking) {
            output.push(
              ...(options.presentation?.thinking?.(displayText(String(item.thinking)), width) ??
                markdown(String(item.thinking)).map((line) => paint("muted", line))),
              "",
            );
          } else {
            output.push(
              paint(
                "muted",
                fit(
                  `Thinking${thinkingHint ? `${uiText(" · ")}${thinkingHint} to show` : ""}`,
                  width,
                ),
              ),
              "",
            );
          }
        }
      }
  }
  return output;
}

const rendered = new WeakMap<unknown[], Map<string, string[]>>();
export function renderConversation(entries: unknown[], options: ConversationOptions): string[] {
  const colors = ["text", "muted", "strong", "accent", "accent.cyan", "border", "error"] as const;
  const key = JSON.stringify([
    options.width,
    asciiMode(),
    options.expanded,
    options.showThinking,
    options.details,
    options.toolShortcut,
    options.thinkingShortcut,
    options.presentation?.cacheKey,
    options.presentation?.outputPad,
    colors.map((token) => options.paint(token, "probe")),
  ]);
  let cache = rendered.get(entries);
  if (!cache) {
    cache = new Map();
    rendered.set(entries, cache);
  }
  const existing = cache.get(key);
  if (existing) return existing;
  const output = renderEntries(entries, options, key);
  if (cache.size >= 4) cache.clear();
  cache.set(key, output);
  return output;
}
