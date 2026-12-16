import {
  getMarkdownTheme,
  getLanguageFromPath,
  highlightCode,
  UserMessageComponent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Markdown, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ConversationPresentation, ConversationSurface } from "../ui/conversation.ts";
import { displayText, fit, lines } from "../ui/text.ts";

// Reading the palette shouldn't initialize a language grammar. Include colors
// that a single code sample would miss, such as comments and diff lines.
const syntax = [
  "syntaxKeyword",
  "syntaxType",
  "syntaxNumber",
  "syntaxString",
  "syntaxComment",
  "syntaxFunction",
  "syntaxPunctuation",
  "syntaxVariable",
  "syntaxOperator",
  "toolDiffAdded",
  "toolDiffRemoved",
] as const;

// Presentation only: retained messages never create a Pi session or execute tools.
export function piConversationPresentation(
  hostTheme?: Pick<Theme, "bg" | "fg">,
  options: { outputPad?: number; codeBlockIndent?: string } = {},
): ConversationPresentation {
  const backgrounds = {
    pending: "toolPendingBg",
    success: "toolSuccessBg",
    error: "toolErrorBg",
    custom: "customMessageBg",
  } as const;
  const foregrounds = {
    title: "toolTitle",
    hint: "toolOutput",
    custom: "customMessageLabel",
  } as const;
  const markdown = { ...getMarkdownTheme(), codeBlockIndent: options.codeBlockIndent };
  const outputPad = options.outputPad ?? 1;
  function user(text: string, width: number) {
    // Pi prompt-zone markers belong to the parent transcript, not this overlay.
    return new UserMessageComponent(displayText(text), markdown, width > 2 ? outputPad : 0)
      .render(width)
      .map((line) =>
        ["A", "B", "C"].reduce(
          (text, zone) => text.replaceAll(`\u001b]133;${zone}\u0007`, ""),
          line,
        ),
      );
  }
  user.lineHeight = (width: number) => user("M", width).length;
  const presentation: ConversationPresentation = {
    markdown,
    outputPad,
    user,
    cacheKey: [
      outputPad,
      options.codeBlockIndent,
      markdown.heading("theme"),
      markdown.code("theme"),
      markdown.codeBlock("theme"),
      hostTheme?.fg("thinkingText", "theme") ?? "",
      hostTheme?.bg("userMessageBg", hostTheme.fg("userMessageText", "theme")) ?? "",
      hostTheme
        ? syntax.map((token) => hostTheme.fg(token, "theme")).join("")
        : highlightCode("const value = 'text';", "typescript").join(""),
      ...Object.values(foregrounds).map((token) => hostTheme?.fg(token, "theme") ?? ""),
      hostTheme?.fg("customMessageText", "theme") ?? "",
      ...Object.values(backgrounds).map((token) => hostTheme?.bg(token, "theme") ?? ""),
    ].join("/"),
    ...(hostTheme
      ? {
          cardText: (role, text) => hostTheme.fg(foregrounds[role], text),
          surface(kind: ConversationSurface, rows: string[], width: number): string[] {
            // Inline styles reset the foreground. Restore the native card's
            // ink there, before the enclosing Piñata palette handles resets.
            const ink = kind === "custom" ? "customMessageText" : "toolOutput";
            const box = new Box(width > 2 ? outputPad : 0, 0, (text) =>
              hostTheme.bg(
                backgrounds[kind],
                text
                  .replaceAll("\u001b[22;39m", "\u001b[22m\u001b[39m")
                  .split("\u001b[39m")
                  .map((part) => hostTheme.fg(ink, part))
                  .join(""),
              ),
            );
            box.addChild({
              render: (contentWidth) =>
                rows.flatMap((line) => wrapTextWithAnsi(line, contentWidth)),
              invalidate() {},
            });
            return box.render(width);
          },
        }
      : {}),
    file(text, path, width) {
      return highlightCode(displayText(text), getLanguageFromPath(path))
        .flatMap((line) => wrapTextWithAnsi(line, width))
        .map((line) => fit(line, width));
    },
    thinking(text, width) {
      return new Markdown(displayText(text), width > 2 ? outputPad : 0, 0, markdown, {
        color: (value) => hostTheme?.fg("thinkingText", value) ?? value,
        italic: true,
      }).render(width);
    },
    code(text, language, width) {
      if (language === "text" && width > 0) return lines(text, width);
      const source = displayText(text);
      const rows = language === "text" ? source.split("\n") : highlightCode(source, language);
      return rows.flatMap((line) => wrapTextWithAnsi(line, width)).map((line) => fit(line, width));
    },
  };
  if (hostTheme) {
    const { code, file, surface, cardText } = presentation;
    presentation.canPageOutput = function () {
      return (
        this.code === code &&
        this.file === file &&
        this.cardText === cardText &&
        this.surface === surface &&
        this.outputPad === outputPad
      );
    };
  }
  return presentation;
}
