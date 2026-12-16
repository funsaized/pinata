import { Markdown, visibleWidth, type MarkdownTheme } from "@earendil-works/pi-tui";
import { dependencyPageSchema } from "../contracts/dependencies.ts";
import { executionSchema } from "../contracts/lifecycle.ts";
import type { Paint } from "./palette.ts";
import { assignmentBrief, safePreview, safePreviewBlock } from "../sources/preview.ts";
import { asciiMode, displayText, fit, fitsLine, lines, uiText } from "./text.ts";
import { resultStatus } from "./projection.ts";
import { TranscriptRows, type TranscriptPage } from "./viewport.ts";

export type ConversationSurface = "pending" | "success" | "error" | "custom";

export type ConversationPresentation = {
  markdown: MarkdownTheme;
  cacheKey: string;
  outputPad?: number;
  cardText?(role: "title" | "hint" | "custom", text: string): string;
  // Native tool cards have a stable style key and a surface that
  // preserves every wrapped row, including an empty one.
  canPageOutput?(): boolean;
  surface?(kind: ConversationSurface, rows: string[], width: number): string[];
  user: ((text: string, width: number) => string[]) & {
    // Optional height of one unwrapped line in this specific card renderer.
    lineHeight?(width: number): number;
  };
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

// Literal single paragraphs have no markup, indentation, escapes or
// control syntax. Anything outside this subset goes to Pi's parser.
function plainParagraph(value: string): boolean {
  return (
    !value.endsWith(" ") &&
    /^[\p{Letter}\p{Number}][\p{Letter}\p{Mark}\p{Number}\p{Extended_Pictographic}· ]*$/u.test(
      value,
    )
  );
}

export function conversationMarkdown(
  value: string,
  width: number,
  paint: Paint,
  presentation?: ConversationPresentation,
): string[] {
  const clean = displayText(value);
  const padding = width > 2 ? (presentation?.outputPad ?? 1) : 0;
  if (plainParagraph(clean)) {
    const cells = visibleWidth(clean);
    if (cells > 0 && cells <= width - 2 * padding)
      return [" ".repeat(padding) + clean + " ".repeat(width - padding - cells)];
  }
  return new Markdown(clean, padding, 0, presentation?.markdown ?? theme(paint)).render(width);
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
type OutputPage = { value: string; end: number; tail?: string[] };
type ToolCard = {
  signature: string;
  args?: string;
  source: string;
  rows: string[];
  page?: OutputPage;
};
type ToolCards = Map<string, ToolCard>;
type LastLayout = {
  key: string;
  groups: Map<number, TextBlock[]>;
  tools: WeakRef<ToolCards>;
};
const lastLayout = new WeakMap<object, LastLayout>();

// A refreshed page has new entries. Only reuse individual text layouts from
// the last render in this viewer. Recompute tool pairing, input suppression
// and ordering even when a later result changes an earlier row.
function textLayout(
  options: ConversationOptions,
  key: string,
  tools: ToolCards,
  last?: LastLayout,
) {
  const { width, paint, presentation, layoutOwner } = options;
  const previous = last?.key === key ? last.groups : undefined;
  const groups = new Map<number, TextBlock[]>();
  if (layoutOwner) lastLayout.set(layoutOwner, { key, groups, tools: new WeakRef(tools) });
  return (from: number) => {
    const earlier = previous?.get(from);
    const blocks: TextBlock[] = [];
    if (layoutOwner) groups.set(from, blocks);
    return (value: string, kind: TextBlock["kind"] = "markdown"): string[] => {
      const block = earlier?.[blocks.length];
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
  };
}

// A result or an assignment brief can refer to data outside the visible
// block. Scan once on demand. Plain conversations need no such index.
function relatedEntries(entries: unknown[], details?: boolean) {
  const calls = new Map<string, { label: string; args?: unknown; path?: string }>();
  const results = new Set<string>();
  const briefs = new Map<number, string>();
  const inputs = new Set<string>();
  for (const [index, value] of entries.entries()) {
    const entry = object(value);
    const message = object(entry?.message);
    if (!details) {
      const input = entry?.type === "custom_message" && entry.customType === "pinata.input";
      const role = input ? "user" : String(message?.role ?? "");
      if (role === "assistant") inputs.clear();
      if (role === "user") {
        const body = text(input ? entry.content : message?.content);
        if (input) inputs.add(body);
        const brief = assignmentBrief(body, inputs);
        if (brief !== undefined) {
          briefs.set(index, brief);
          inputs.clear();
        }
      }
    }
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
  return { calls, results, briefs };
}

const noInputs = new Set<string>();

function prepareLayout(
  entries: unknown[],
  options: ConversationOptions,
  key: string,
): TranscriptRows {
  // While following, reuse cards only from the newest block of the
  // previous layout. Don't keep an old transcript alive to do so.
  const last = options.layoutOwner && lastLayout.get(options.layoutOwner);
  const earlier = last?.key === key ? last.tools : undefined;
  const tools: ToolCards = new Map();
  const textGroup = textLayout(options, key, tools, last);
  let related: ReturnType<typeof relatedEntries> | undefined;
  const links = () => (related ??= relatedEntries(entries, options.details));
  let height: number | undefined;
  const userHeight = () => (height ??= options.presentation?.user.lineHeight?.(options.width));
  return new TranscriptRows(entries.length, (from, end, measuring, defer) =>
    renderEntries(entries, options, {
      from,
      end,
      measuring,
      defer,
      links,
      userHeight,
      markdown: textGroup(from),
      tools: options.layoutOwner && end === entries.length ? tools : undefined,
      earlier: earlier?.deref(),
    }),
  );
}

// Plain text has no state across newlines. Wrap only complete lines
// and leave styling and width decisions to the same Pi renderer.
function* previousOutput(
  prefix: string[],
  page: OutputPage,
  width: number,
  wrap: (value: string) => string[],
  paint: (lines: string[]) => string[],
): Generator<TranscriptPage> {
  const source = page.value;
  const heights = new Map<string, number>();
  function lineHeight(line: string): number {
    if (line.length * 2 <= width || (line.length <= width && /^[ -~]*$/.test(line))) return 1;
    if (line.length > 1024) return wrap(line).length;
    // Standalone decimal fields of equal length wrap alike. Keep the
    // spaces and every other grapheme, including digits in keycaps.
    const key = line.replace(/(^| )[0-9]+(?= |$)/g, (part) => part.replace(/[0-9]/g, "0"));
    const known = heights.get(key);
    if (known !== undefined) return known;
    const count = wrap(line).length;
    if (heights.size >= 256) heights.clear();
    heights.set(key, count);
    return count;
  }

  let end = page.end;
  while (end >= 0) {
    let start = end;
    for (let line = 0; line < 48 && start >= 0; line++)
      start = start === 0 ? -1 : source.lastIndexOf("\n", start - 1);
    if (end === page.end) {
      page.tail ??= paint(wrap(source.slice(start + 1, end)));
      yield page.tail;
    } else {
      const value = source.slice(start + 1, end);
      let length = 0;
      for (const line of value.split("\n")) length += lineHeight(line);
      yield { length, render: () => paint(wrap(value)) };
    }
    end = start;
  }
  yield prefix;
}

// Render retained data using Pi's public Markdown component. Tool bursts are
// shown with bounded output previews without hiding the agent's progress.
function renderEntries(
  entries: unknown[],
  options: ConversationOptions,
  block: {
    from: number;
    end: number;
    measuring: boolean;
    defer?: (pages: Generator<TranscriptPage>) => void;
    links(): ReturnType<typeof relatedEntries>;
    userHeight(): number | undefined;
    markdown(value: string, kind?: TextBlock["kind"]): string[];
    tools?: ToolCards;
    earlier?: ToolCards;
  },
) {
  const { width, paint, expanded } = options;
  const { markdown, links } = block;
  const output: string[] = [];
  let skipped = 0;
  const contentWidth = width > 2 ? width - 2 * (options.presentation?.outputPad ?? 1) : width;
  const toolWidth = options.presentation?.surface ? contentWidth : width;
  const presentation = options.presentation;
  const surfaceRows = presentation?.surface?.bind(presentation);
  const defer = block.defer;
  const pageOutput =
    defer &&
    expanded &&
    toolWidth > 0 &&
    (!presentation || (surfaceRows && presentation.canPageOutput?.()))
      ? (kind: ConversationSurface, header: string[], page: OutputPage) => {
          for (const line of header) output.push(line);
          defer(
            previousOutput(
              output.splice(0),
              page,
              toolWidth,
              (value) => presentation?.code(value, "text", toolWidth) ?? lines(value, toolWidth),
              (rows) => surfaceRows?.(kind, rows, width) ?? rows,
            ),
          );
          output.push("");
        }
      : undefined;
  // Hidden paragraphs and deferred output both contribute to a block's
  // height. Keep paragraphs in the output if a card might split it.
  const measureParagraphs =
    block.measuring &&
    (!pageOutput ||
      !entries
        .slice(block.from, block.end)
        .some((entry) => String(object(object(entry)?.message)?.role) === "toolResult"));
  const toolHint = options.toolShortcut ?? "ctrl+o";
  const thinkingHint = options.thinkingShortcut ?? "ctrl+t";
  const code = (value: string, language: string) =>
    options.presentation?.code(value, language, toolWidth) ?? lines(value, toolWidth);
  // An expanded tool result can exceed the engine's argument limit.
  function appendBlock(rows: string[]): void {
    for (const row of rows) output.push(row);
    output.push("");
  }
  function paragraph(value: string, kind: TextBlock["kind"] = "markdown") {
    if (measureParagraphs && plainParagraph(value) && fitsLine(value, contentWidth)) {
      const height = kind === "user" ? block.userHeight() : 1;
      if (height !== undefined) {
        skipped += height + 1;
        return;
      }
    }
    appendBlock(markdown(value, kind));
  }
  const surface = (start: number, kind: ConversationSurface) => {
    if (!options.presentation?.surface) return;
    const rows = output.splice(start);
    while (rows.at(-1) === "") rows.pop();
    appendBlock(options.presentation.surface(kind, rows, width));
  };
  const card = options.presentation?.cardText;
  const title = (text: string, fallback: "error" | "strong" | "accent") =>
    card ? paint("strong", card("title", text)) : paint(fallback, text);
  const hint = (text: string) => card?.("hint", text) ?? paint("muted", text);
  const expansionHint = toolHint ? `${uiText(" · ")}${toolHint} to expand` : "";
  for (let index = block.from; index < block.end; index++) {
    const value = entries[index];
    const entry = object(value);
    const isInput =
      !options.details && entry?.type === "custom_message" && entry.customType === "pinata.input";
    const message = isInput
      ? { role: "user", content: entry.content }
      : entry && object(entry.message);
    if (!message) {
      if (options.details) {
        appendBlock(markdown(JSON.stringify(value, null, 2)));
      }
      continue;
    }
    const role = String(message.role ?? "message");
    const start = output.length;
    if (role === "assistant" && typeof message.errorMessage === "string" && message.errorMessage) {
      const reason = workerError(message.errorMessage);
      appendBlock(lines(reason, width).map((line) => paint("error", line)));
    }
    if (role === "toolResult") {
      const report = object(object(message.details)?.report);
      if (message.toolName === "submit_result" && report && !message.isError) {
        output.push(
          paint("strong", card?.("custom", "Worker report") ?? paint("accent", "Worker report")),
        );
        if (typeof report.summary === "string") appendBlock(markdown(report.summary));
        const assessment = object(report.assessment);
        if (Array.isArray(assessment?.findings)) {
          appendBlock(
            markdown(
              assessment.findings
                .map((finding) =>
                  typeof finding === "string" ? `- ${finding}` : `- ${JSON.stringify(finding)}`,
                )
                .join("\n"),
            ),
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
        if (Object.keys(extra).length) appendBlock(lines(JSON.stringify(extra, null, 2), width));
        surface(start, "custom");
        continue;
      }
      const id = String(message.toolCallId);
      const call = links().calls.get(id);
      const label = call?.label ?? displayText(String(message.toolName ?? "tool"));
      const source = text(message.content);
      const args =
        expanded && call?.args !== undefined ? JSON.stringify(call.args, null, 2) : undefined;
      // Reports and dependency pages also depend on details outside
      // the text. Ordinary results depend on the current call pairing.
      const signature =
        block.tools && message.toolName !== "pinata_dependency"
          ? JSON.stringify([
              label,
              call?.path,
              message.toolName === "read",
              Boolean(message.isError),
            ])
          : undefined;
      const kind = message.isError ? "error" : "success";
      const prior = block.earlier?.get(id);
      if (
        signature &&
        prior?.signature === signature &&
        prior.args === args &&
        prior.source === source &&
        (!prior.page || pageOutput)
      ) {
        block.tools?.set(id, prior);
        if (prior.page) pageOutput?.(kind, prior.rows, prior.page);
        else for (const row of prior.rows) output.push(row);
        continue;
      }
      output.push(
        title(
          fit(`${label}${message.isError ? uiText(" · failed") : ""}`, toolWidth),
          message.isError ? "error" : "strong",
        ),
      );
      if (args !== undefined) appendBlock(code(args, "json"));
      const content = displayText(source);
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
      if (
        pageOutput &&
        raw.length >= 4096 &&
        message.toolName !== "pinata_dependency" &&
        structured === undefined &&
        !(call?.path && message.toolName === "read")
      ) {
        // The normal surface drops trailing empty output rows. Keep
        // whitespace-only last lines on the full path for exact trimming.
        let end = raw.length;
        if (surfaceRows) while (end && raw[end - 1] === "\n") end--;
        if ((!surfaceRows || (end && !/\s/u.test(raw[end - 1]))) && raw.indexOf("\n") >= 0) {
          const header = output.splice(start);
          const rows = surfaceRows?.(kind, header, width) ?? header;
          const page = { value: raw, end };
          if (signature) block.tools?.set(id, { signature, args, source, rows, page });
          pageOutput(kind, rows, page);
          continue;
        }
      }
      if (structured !== undefined && !expanded) {
        output.push(hint(fit(`JSON output${expansionHint}`, toolWidth)));
      } else {
        const body =
          call?.path && message.toolName === "read" && options.presentation
            ? options.presentation.file(raw, call.path, toolWidth)
            : structured !== undefined
              ? code(JSON.stringify(structured, null, 2), "json")
              : code(dependency ?? raw, "text");
        const previewRows = dependency ? 4 : 10;
        const shown = expanded ? body.length : Math.min(body.length, previewRows);
        for (let row = 0; row < shown; row++) output.push(body[row]);
        if (!expanded && dependency)
          output.push(hint(fit(`Retained evidence${expansionHint}`, toolWidth)));
        else if (!expanded && body.length > previewRows)
          output.push(
            hint(
              fit(
                `${uiText("…")} ${body.length - previewRows} more lines${expansionHint}`,
                toolWidth,
              ),
            ),
          );
      }
      output.push("");
      surface(start, message.isError ? "error" : "success");
      if (signature) block.tools?.set(id, { signature, args, source, rows: output.slice(start) });
      continue;
    }
    let body = role === "assistant" && Array.isArray(message.content) ? "" : text(message.content);
    if (!options.details && role === "user" && assignmentBrief(body, noInputs) !== undefined)
      body = links().briefs.get(index) ?? body;
    if (body) {
      if (role === "user" && options.presentation) {
        paragraph(body, "user");
      } else {
        if (!options.presentation || role !== "assistant")
          output.push(
            paint(
              "strong",
              role === "custom" && card
                ? card("custom", displayText(role))
                : role === "assistant"
                  ? "Assistant"
                  : role === "user"
                    ? "You"
                    : displayText(role),
            ),
          );
        if (role === "user" || role === "assistant") paragraph(body);
        else appendBlock(markdown(body));
      }
    }
    if (role === "custom" && body) surface(start, "custom");
    if (Array.isArray(message.content))
      for (const part of message.content) {
        const item = object(part);
        if (item?.type === "text" && role === "assistant") {
          const reply = String(item.text ?? "").trim();
          if (reply) paragraph(reply);
        } else if (item?.type === "toolCall") {
          if (links().results.has(String(item.id))) continue;
          const callStart = output.length;
          const label = links().calls.get(String(item.id))?.label ?? displayText(String(item.name));
          if (expanded) {
            output.push(title(fit(label, toolWidth), "strong"));
            if (item.arguments !== undefined)
              appendBlock(code(JSON.stringify(item.arguments, null, 2), "json"));
          } else if (item.name !== "submit_result") {
            output.push(title(fit(label, toolWidth), "accent"));
          }
          if (output.length > callStart) {
            surface(callStart, "pending");
          }
        } else if (item?.type === "thinking" && String(item.thinking ?? "").trim()) {
          if (options.showThinking) {
            appendBlock(
              options.presentation?.thinking?.(displayText(String(item.thinking)), width) ??
                markdown(String(item.thinking)).map((line) => paint("muted", line)),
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
  return { rows: output, skipped };
}

// A custom renderer can change while the Markdown palette stays the
// same. Give each callback a key without retaining it or its session.
const rendererKeys = new WeakMap<object, number>();
let nextRenderer = 0;
function toolRendererKey(presentation?: ConversationPresentation): string | number[] | undefined {
  if (!presentation) return;
  if (presentation.canPageOutput?.()) return "native";
  return [
    presentation,
    presentation.code,
    presentation.file,
    presentation.surface,
    presentation.cardText,
  ].map((renderer) => {
    if (!renderer) return 0;
    const key = rendererKeys.get(renderer);
    if (key !== undefined) return key;
    rendererKeys.set(renderer, ++nextRenderer);
    return nextRenderer;
  });
}

const rendered = new WeakMap<unknown[], Map<string, TranscriptRows>>();
export function conversationLayout(
  entries: unknown[],
  options: ConversationOptions,
): TranscriptRows {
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
    toolRendererKey(options.presentation),
    colors.map((token) => options.paint(token, "probe")),
  ]);
  let cache = rendered.get(entries);
  if (!cache) {
    cache = new Map();
    rendered.set(entries, cache);
  }
  const existing = cache.get(key);
  if (existing) return existing;
  const output = prepareLayout(entries, options, key);
  if (cache.size >= 4) cache.clear();
  cache.set(key, output);
  return output;
}

export function renderConversation(entries: unknown[], options: ConversationOptions): string[] {
  const rows = conversationLayout(entries, options);
  rows.ensure(Infinity);
  return rows.slice(0, rows.length);
}
