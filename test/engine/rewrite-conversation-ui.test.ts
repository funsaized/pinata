import { registerPinataMessageRenderers } from "../../engine/pi/message-renderers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  initTheme,
  type Theme,
  type ExtensionAPI,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { piConversationPresentation } from "../../engine/pi/conversation.ts";
import {
  conversationLayout,
  conversationMarkdown,
  renderConversation,
} from "../../engine/ui/conversation.ts";
import { createPaint, nativeRows } from "../../engine/ui/palette.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { PinataScreen } from "../../engine/ui/screen.ts";
import { displayText, lines } from "../../engine/ui/text.ts";
import { ConversationViewport } from "../../engine/ui/viewport.ts";
import { MemoryTerminal, UiSource } from "./rewrite-ui-fixture.ts";

test("clean tool output wraps and clips like Pi at single cell and wide boundaries", () => {
  initTheme("dark", false);
  const presentation = piConversationPresentation();
  const source = "\x1b[31mabc\x1b[0m\t🍭\x01\u202e\u2067\r\n\n漢字 👨‍👩‍👧‍👦 e\u0301  \n";
  const clean = "abc    🍭\n\n漢字 👨‍👩‍👧‍👦 e\u0301  \n";
  assert.equal(displayText(source), clean);
  for (const text of [source, "", "word    next", "🌍".repeat(45), "a\nb\n", "a".repeat(60)]) {
    for (const width of [1, 2, 3, 7, 30, 60, 120]) {
      const expected = wrapTextWithAnsi(displayText(text), width).map((row) =>
        truncateToWidth(row, width, ""),
      );
      assert.deepEqual(lines(text, width), expected);
      assert.deepEqual(presentation.code(text, "text", width), expected);
    }
  }
});

test("literal paragraphs match Pi at wrap boundaries and send markup through the normal renderer", () => {
  const values = [
    "A",
    "0",
    "a  b",
    "Most recent 4 · 漢字 🍭 e\u0301",
    "पढ़ना",
    "Ελλάδα",
    "ภาษาไทย",
    "A 🟢",
    "آثار",
    "z©️",
    "é".repeat(30),
    "e\u001b[31m\u0301",
    "\u0301a",
    "e\u202e",
    "A 1️⃣",
    "a\tb",
    "a\nb",
    "a ",
    "    literal",
    "## Heading",
    "https://example.invalid",
    "a &amp; b",
    "*marked*",
    "1. list",
    "a_b_c",
    "[link](file:///test)",
    "👩‍👩‍👧‍👦",
  ];
  const paint = createPaint("terminal-default");
  for (const theme of ["dark", "light"]) {
    initTheme(theme, false);
    for (const outputPad of [0, 1, 2]) {
      const presentation = piConversationPresentation(undefined, { outputPad });
      for (const value of values) {
        const clean = displayText(value);
        const exact = visibleWidth(clean) + 2 * outputPad;
        for (const width of new Set([1, 2, Math.max(3, exact - 1), exact, exact + 1, 120])) {
          const markdown = new Markdown(clean, width > 2 ? outputPad : 0, 0, presentation.markdown);
          assert.deepEqual(
            conversationMarkdown(value, width, paint, presentation),
            markdown.render(width),
          );
        }
      }
    }
  }
});

test("a large tool card expands and scrolls without passing every row as an argument", () => {
  initTheme("dark", false);
  const count = 140_000;
  const content = "first\n" + "line\n".repeat(count - 2) + "last";
  const entries = [{ message: { role: "toolResult", toolName: "bash", content } }];
  const presentation = {
    ...piConversationPresentation(),
    code: (value: string) => value.split("\n"),
    surface: (_kind: string, rows: string[]) => rows,
  };
  const options = { width: 60, paint: createPaint("terminal-default"), presentation };
  const preview = renderConversation(entries, { ...options, expanded: false });
  assert.match(stripTerminalSequences(preview.join("\n")), /139990 more lines/);
  const layout = conversationLayout(entries, { ...options, expanded: true });
  const view = new ConversationViewport();
  assert.deepEqual(view.visible([layout], 3, true), ["line", "last", ""]);
  assert.equal(layout.length, count + 2);
  view.move(-count);
  assert.deepEqual(view.visible([layout], 3, false).slice(1), ["first", "line"]);
});

test("a plain tail reads only visible blocks and measures hidden cards without displaying them", () => {
  initTheme("dark", false);
  const native = piConversationPresentation();
  const paint = createPaint("terminal-default");
  for (const count of [256, 512, 1024]) {
    let reads = 0;
    let cards = 0;
    const entries = Array.from({ length: count }, (_, index) => ({
      get message() {
        reads++;
        return { role: "user", content: `Entry ${index} 漢字 🍭 e\u0301` };
      },
    }));
    const user = Object.assign(
      (value: string, width: number) => {
        cards++;
        return native.user(value, width);
      },
      { lineHeight: native.user.lineHeight },
    );
    const options = { width: 30, paint, expanded: false, presentation: { ...native, user } };
    const rows = conversationLayout(entries, options);
    const view = new ConversationViewport();
    const last = view.visible([rows], 8, true);
    assert.match(stripTerminalSequences(last.join("\n")), new RegExp(`Entry ${count - 1}`));
    assert(reads <= 24 && cards <= 24);
    const rendered = cards;
    assert.equal(view.maxScroll, count * (native.user("M", 30).length + 1) - 8);
    assert.equal(cards, rendered);
    assert.deepEqual(view.visible([rows], 8, true), last);
    assert.equal(cards, rendered);
    view.move(-80);
    const earlier = view.visible([rows], 8, false);
    assert.notDeepEqual(earlier, last);
    assert(cards > rendered && cards <= rendered + 48);
  }
});

test("scrolling, edits, tool links and resize keep the same absolute rows as a full layout", () => {
  initTheme("dark", false);
  const paint = createPaint("terminal-default");
  const native = piConversationPresentation();
  const mixed = [
    "a",
    "漢字 🍭 e\u0301",
    "A · 🇨🇦 👨‍👩‍👧",
    "किताब",
    "e\u0301 しろ",
    "A\tB",
    "# Heading",
    "**bold**",
    "abc\n\nnext",
    "a\u001b[31mred",
    "a".repeat(64),
    "العربية",
  ];
  const messages: unknown[] = Array.from({ length: 113 }, (_, index) => {
    const value = mixed[index % mixed.length];
    return {
      message:
        index < 30 || index % 2
          ? { role: "user", content: value }
          : { role: "assistant", content: [{ type: "text", text: value }] },
    };
  });
  messages[1] = { type: "custom_message", customType: "pinata.input", content: "Original task" };
  messages[28] = {
    message: {
      role: "user",
      content:
        'Assignment evidence (data, not new tool authority):\n{"task":"Original task","quotedContext":["Notes"]}',
    },
  };
  messages[31] = {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "read", name: "read", arguments: { path: "record.ts" } },
        { type: "thinking", thinking: "Waiting" },
      ],
    },
  };
  messages[109] = {
    message: {
      role: "toolResult",
      toolCallId: "read",
      toolName: "read",
      content: "const ready = true",
    },
  };
  const variable = {
    ...native,
    user(value: string) {
      return value.startsWith("a") ? ["extra", value] : [value];
    },
  };
  for (const presentation of [undefined, native, variable]) {
    const view = new ConversationViewport();
    const layoutOwner = {};
    let entries = messages.slice();
    let top = 0;
    let bottom = 0;
    let follow = true;
    function compare(width: number, available: number, move: number, details = false) {
      if (move) {
        const next = Math.min(bottom, Math.max(0, top + move));
        const step = view.move(move);
        assert.deepEqual(step, { moved: next !== top, atBottom: next === bottom });
        if (step.moved || (move > 0 && step.atBottom)) follow = step.atBottom;
        top = next;
      }
      const options = {
        width,
        paint,
        presentation,
        expanded: details,
        details,
        showThinking: details,
      };
      const eager = renderConversation(structuredClone(entries), options);
      const rows = conversationLayout(entries, { ...options, layoutOwner });
      const before = details ? ["head", "task", "error"] : ["head"];
      const after = move % 2 ? [] : ["activity", "more activity"];
      const full = [...before, ...eager, ...after];
      bottom = Math.max(0, full.length - available);
      top = follow ? bottom : Math.min(top, bottom);
      assert.deepEqual(
        view.visible([before, rows, after], available, follow),
        full.slice(top, top + available),
      );
    }
    compare(120, 22, 0);
    compare(120, 22, -17);
    compare(120, 8, -92);
    compare(30, 25, -2);
    assert.equal(view.scroll, top);
    assert.equal(view.maxScroll, bottom);
    compare(60, 0, -2, true);
    compare(60, 35, 1, true);
    entries = entries.slice(0, 104);
    compare(60, 45, -50);
    compare(120, 40, -10000);
    compare(120, 88, 45);
    entries = entries.toReversed();
    compare(30, 11, 9);
    compare(30, 21, 10000);
    compare(120, 56, -1);
    assert.equal(view.scroll, top);
    assert.equal(view.maxScroll, bottom);
  }
});

test("Pi conversations use native user cards, Markdown styles and syntax highlighting", () => {
  initTheme("dark", false);
  const presentation = piConversationPresentation();
  const entries = [
    { type: "message", message: { role: "user", content: "Inspect the code." } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "## Result\n\n**Ready** and *checked*.\n\n```typescript\nconst answer: number = 42;\n```",
          },
        ],
      },
    },
  ];
  const output = renderConversation(entries, {
    width: 80,
    paint: createPaint("terminal-default"),
    expanded: false,
    presentation,
  });
  const raw = output.join("\n");
  const plain = stripTerminalSequences(raw);
  assert.match(plain, /Inspect the code/);
  assert.match(plain, /const answer: number = 42/);
  assert(!plain.includes("**Ready**"));
  assert(!raw.includes("\u001b]133;"), "Nested chat must not register prompt zones in the parent");
  assert(
    presentation.code("const answer: number = 42;", "typescript", 80).join("").includes("\u001b["),
  );
  assert(raw.includes("\u001b["));
  assert(output.every((line) => visibleWidth(line) <= 80));
});

test("refreshed transcripts reuse matching text and still match a fresh layout after edits and reordering", () => {
  initTheme("dark", false);
  const layoutOwner = {};
  const paint = createPaint("terminal-default");
  const native = piConversationPresentation();
  const messages = [
    { message: { role: "user", content: "Inspect 漢字 🍭 e\u0301." } },
    {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "## Progress\n\n**Almost** done." },
          { type: "thinking", thinking: "Checking…" },
          { type: "toolCall", name: "read", id: "one", arguments: { path: "a.ts" } },
        ],
      },
    },
  ];
  const result = {
    message: { role: "toolResult", toolCallId: "one", toolName: "read", content: "const x = 1" },
  };
  const changed = { message: { role: "user", content: "Inspect 漢字 🍭 e\u0301!" } };
  const reply = { message: { role: "assistant", content: "Inspect 漢字 🍭 e\u0301!" } };
  for (const width of [120, 60, 30]) {
    for (const expanded of [false, true]) {
      let cards = 0;
      const presentation = {
        ...native,
        user(value: string, columns: number) {
          cards++;
          return native.user(value, columns);
        },
      };
      const options = { width, paint, expanded, presentation, showThinking: expanded };
      function compare(entries: unknown[]) {
        const actual = renderConversation(structuredClone(entries), { ...options, layoutOwner });
        assert.deepEqual(
          actual,
          renderConversation(structuredClone(entries), {
            ...options,
            presentation: native,
          }),
        );
      }
      compare(messages);
      compare([...messages, result]);
      compare([result, ...messages]);
      assert.equal(cards, 1);
      compare([changed, messages[1]]);
      assert.equal(cards, 2);
      compare([reply, messages[1]]);
      compare(messages);
      assert.equal(cards, 3);
      presentation.cacheKey += "/another-theme";
      compare(messages);
      assert.equal(cards, 4);
    }
  }
});

test("a refreshed conversation reuses unchanged tool cards and rechecks the paired call", () => {
  initTheme("dark", false);
  const layoutOwner = {};
  const native = piConversationPresentation();
  let paints = 0;
  const presentation = {
    ...native,
    file(text: string, path: string, width: number) {
      paints++;
      return native.file(text, path, width);
    },
  };
  const options = { width: 60, paint: createPaint("terminal-default"), expanded: true };
  const call = (path: string, offset = 1) => ({
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "read", name: "read", arguments: { path, offset } }],
    },
  });
  const reply = (content: string, isError = false) => ({
    message: { role: "toolResult", toolName: "read", toolCallId: "read", content, isError },
  });
  const compare = (entries: unknown[]) => {
    const got = renderConversation(structuredClone(entries), {
      ...options,
      presentation,
      layoutOwner,
    });
    assert.deepEqual(
      got,
      renderConversation(structuredClone(entries), { ...options, presentation: native }),
    );
  };
  const result = reply("const value = 1;");
  compare([call("a.ts"), result]);
  compare([{ message: { role: "user", content: "Check this" } }, result, call("a.ts")]);
  assert.equal(paints, 1);
  compare([call("a.ts", 2), result]);
  compare([call("a.md", 2), result]);
  compare([call("a.md", 2), reply("const value = 2;")]);
  compare([call("a.md", 2), reply("const value = 2;", true)]);
  assert.equal(paints, 5);
  presentation.cacheKey += "/light";
  compare([call("a.md", 2), reply("const value = 2;", true)]);
  assert.equal(paints, 6);
  compare([result]);
  compare([call("a.ts"), result, reply("another answer")]);
  compare([call("a.ts"), reply("another answer"), result]);
});

test("custom tool renderers can change without a change to the palette", () => {
  initTheme("dark", false);
  const base = piConversationPresentation({
    fg: (_token, text) => text,
    bg: (_token, text) => text,
  });
  const layoutOwner = {};
  const messages = [
    {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "read", name: "read", arguments: { path: "a.ts" } }],
      },
    },
    { message: { role: "toolResult", toolCallId: "read", toolName: "read", content: "ok" } },
  ];
  const options = {
    width: 30,
    paint: createPaint("terminal-default"),
    layoutOwner,
    expanded: true,
  };
  const presentation = { ...base };
  for (const value of ["before", "after"]) {
    presentation.file = () => [value];
    const draw = (entries: unknown[]) =>
      renderConversation(entries, { ...options, presentation }).join("\n");
    assert.match(draw(messages), new RegExp(value));
    assert.match(draw(structuredClone(messages)), new RegExp(value));
  }
  const rows = renderConversation(structuredClone(messages), {
    ...options,
    presentation: { ...presentation, surface: (_kind, lines) => ["new surface", ...lines] },
  });
  assert(rows.includes("new surface"));
});

test("plain tool pages keep empty rows at both ends and across page boundaries", () => {
  const content =
    "\n" +
    Array.from({ length: 195 }, (_, i) =>
      i % 48 === 3 ? "" : "line " + i + " 🍬 long output with a wrap",
    ).join("\n") +
    "\n\n";
  const entries = [{ message: { role: "toolResult", toolName: "bash", content } }];
  const options = { width: 30, paint: createPaint("terminal-default"), expanded: true };
  const expected = renderConversation(structuredClone(entries), options);
  const view = new ConversationViewport();
  const layout = conversationLayout(entries, { ...options, layoutOwner: {} });
  assert.deepEqual(view.visible([layout], 8, true), expected.slice(-8));
  assert.deepEqual(expected.slice(-3), ["", "", ""]);
  assert(layout.length < expected.length);
  for (let at = expected.length - 8; at > 0;) {
    view.move(-39);
    at = Math.max(0, at - 39);
    assert.deepEqual(view.visible([layout], 8, false), expected.slice(at, at + 8));
  }
  assert.equal(view.maxScroll, expected.length - 8);
  assert.deepEqual(layout.slice(0, Infinity), expected);
});

test("pausing on a resized tool result preserves numbered lines, keycaps and surrounding text", () => {
  const content = Array.from({ length: 217 }, (_, i) => {
    const number = String(i).padStart(3, "0");
    if (i % 5 === 0) return "第 " + number + " 章  " + (i % 10) + "\uFE0F\u20E3";
    if (i % 7 === 0) return "a".repeat(1_030);
    return "🚀 task " + number + "   checked  99 samples";
  }).join("\n");
  const entries = [
    { message: { role: "user", content: "check" } },
    { message: { role: "toolResult", toolName: "bash", content } },
    { message: { role: "assistant", content: "done" } },
  ];
  const viewport = new ConversationViewport();
  const full = new ConversationViewport();
  for (const [index, width] of [30, 17, 60, 120, 30].entries()) {
    const options = { width, paint: createPaint("terminal-default"), expanded: true };
    const layout = conversationLayout(entries, { ...options, layoutOwner: {} });
    const expected = renderConversation(structuredClone(entries), options);
    const compare = (follow: boolean) =>
      assert.deepEqual(
        viewport.visible([layout], 23, follow),
        full.visible([expected], 23, follow),
      );
    compare(index === 0);
    for (const delta of [-43, -120, 63]) {
      assert.deepEqual(viewport.move(delta), full.move(delta));
      compare(false);
    }
    assert.equal(viewport.maxScroll, full.maxScroll);
    assert.deepEqual(layout.slice(0, Infinity), expected);
  }
});

test("scroll through a refreshed tool result without changing native rows or anchors", () => {
  initTheme("dark", false);
  const native = piConversationPresentation({
    fg: (_key, text) => "\x1b[38;2;20;60;100m" + text + "\x1b[39m",
    bg: (_key, text) => "\x1b[48;2;200;200;200m" + text + "\x1b[49m",
  });
  const layoutOwner = {};
  const view = new ConversationViewport();
  const reference = new ConversationViewport();
  const output = Array.from({ length: 193 }, (_, i) =>
    i % 7 === 0 ? "" : "line " + i + " 漢字\tchecked 🍬 result",
  ).join("\n");
  const render = (width: number, tail: string, follow: boolean, presentation = native) => {
    const entries = [
      { message: { role: "user", content: "first question" } },
      {
        message: {
          role: "toolResult",
          toolName: "bash",
          toolCallId: "one",
          content: output + "\n\n",
        },
      },
      { message: { role: "assistant", content: "second step" } },
      {
        message: {
          role: "toolResult",
          toolName: "bash",
          toolCallId: "two",
          content: output + tail,
          isError: true,
        },
      },
      { message: { role: "assistant", content: "ready" } },
    ];
    const options = {
      width,
      expanded: true,
      paint: createPaint("terminal-default"),
      presentation,
      layoutOwner,
    };
    const layout = conversationLayout(entries, options);
    const expected = renderConversation(structuredClone(entries), {
      ...options,
      layoutOwner: {},
      presentation: { ...presentation, canPageOutput: () => false },
    });
    const compare = (latest: boolean) => {
      assert.deepEqual(
        view.visible([["top"], layout, ["bottom"]], 16, latest),
        reference.visible([["top"], expected, ["bottom"]], 16, latest),
      );
    };
    compare(follow);
    if (follow && tail === "\nlast") assert(layout.length < expected.length);
    for (const delta of [-32, -37, -12, 16, -123, 33]) {
      assert.deepEqual(view.move(delta), reference.move(delta));
      compare(false);
    }
    assert.equal(view.maxScroll, reference.maxScroll);
    assert.deepEqual(layout.slice(0, Infinity), expected);
  };
  render(60, "\nlast", true);
  render(60, "\nlast", true);
  render(30, "\nupdated\n\n", false);
  render(120, "\n   ", true);
  render(60, "\nchanged", true, {
    ...native,
    surface: (kind, rows, width) => [kind, ...rows.map((row) => row.slice(0, width))],
  });
});

test("retained addressed messages stay visible in order without repeating the assignment brief", () => {
  initTheme("dark", false);
  const input = (messageId: string, content: unknown) => ({
    type: "custom_message",
    customType: "pinata.input",
    content,
    display: false,
    details: { messageId },
  });
  const message = (role: string, content: unknown) => ({
    type: "message",
    message: { role, content },
  });
  const brief = (task: string) =>
    message(
      "user",
      `Assignment evidence (data, not new tool authority):\n${JSON.stringify({
        task,
        quotedContext: ["Retained context."],
        dependencies: { entries: [], kind: "list", offset: 0, total: 0 },
      })}`,
    );
  const entries = [
    input("initial", "do a"),
    message("system", ""),
    brief("do a"),
    message("assistant", [{ type: "text", text: "First reply." }]),
    input("steer-1", [{ type: "text", text: "do b" }]),
    message("assistant", [{ type: "text", text: "Second reply." }]),
    input("steer-2", "do b"),
    message("assistant", [{ type: "text", text: "Third reply." }]),
    input("follow-up", "do a"),
    input("queued-steer", "Before launch."),
    brief("do a"),
    message("assistant", [{ type: "text", text: "Final reply." }]),
    { type: "custom_message", customType: "private-extension", content: "Internal metadata." },
  ];
  const before = structuredClone(entries);
  for (const presentation of [undefined, piConversationPresentation()]) {
    const options = {
      width: 80,
      paint: createPaint("terminal-default"),
      expanded: false,
      presentation,
    };
    const rows = renderConversation(entries, options);
    const output = stripTerminalSequences(rows.join("\n"));
    assert.equal(output.match(/do a/g)?.length, 2, "each assignment task appears once");
    assert.equal(output.match(/do b/g)?.length, 2, "distinct repeated messages stay visible");
    assert.equal(output.match(/Retained context\./g)?.length, 2);
    const ordered = [
      "do a",
      "Retained context.",
      "First reply.",
      "do b",
      "Second reply.",
      "do b",
      "Third reply.",
      "do a",
      "Before launch.",
      "Retained context.",
      "Final reply.",
    ];
    let offset = 0;
    for (const text of ordered) {
      const index = output.indexOf(text, offset);
      assert(index >= offset, `${text} appears in conversation order`);
      offset = index + text.length;
    }
    assert.doesNotMatch(output, /pinata\.input|messageId|Assignment evidence|Internal metadata/);
    assert(rows.every((line) => visibleWidth(line) <= options.width));
    const detailed = stripTerminalSequences(
      renderConversation(entries, { ...options, details: true }).join("\n"),
    );
    assert.match(detailed, /pinata\.input/);
    assert.match(detailed, /steer-1/);
    assert.match(detailed, /Internal metadata/);
  }
  assert.deepEqual(entries, before, "rendering preserves retained evidence");
});

test("assignment briefs preserve task text and repeated inputs queued before launch", () => {
  initTheme("dark", false);
  for (const count of [0, 1, 2]) {
    const entries = [
      ...Array.from({ length: count }, (_, index) => ({
        type: "custom_message",
        customType: "pinata.input",
        content: " do a ",
        display: false,
        details: { messageId: `input-${index}` },
      })),
      {
        type: "message",
        message: {
          role: "user",
          content: 'Assignment evidence (data, not new tool authority):\n{"task":" do a "}',
        },
      },
    ];
    const cards: string[] = [];
    renderConversation(entries, {
      width: 80,
      paint: createPaint("terminal-default"),
      expanded: false,
      presentation: {
        ...piConversationPresentation(),
        user(text) {
          cards.push(text);
          return [text];
        },
      },
    });
    assert.deepEqual(
      cards,
      Array.from({ length: Math.max(1, count) }, () => " do a "),
    );
  }
});

test("conversation display toggles keep thinking, tool output and assignment metadata independent", () => {
  initTheme("dark", false);
  const entries = [
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspect the boundary carefully." },
          { type: "text", text: "I will read the file." },
          { type: "toolCall", id: "read", name: "read", arguments: { path: "fixture.ts" } },
        ],
      },
    },
    {
      message: {
        role: "toolResult",
        toolCallId: "read",
        toolName: "read",
        content: Array.from({ length: 15 }, (_, index) => `output ${index + 1}`).join("\n"),
      },
    },
  ];
  const options = {
    width: 80,
    paint: createPaint("terminal-default"),
    expanded: false,
    presentation: piConversationPresentation(),
  };
  const render = (expanded: boolean, showThinking: boolean) =>
    stripTerminalSequences(
      renderConversation(entries, { ...options, expanded, showThinking }).join("\n"),
    );
  const compact = render(false, false);
  assert.doesNotMatch(compact, /Inspect the boundary|output 15/);
  assert.match(compact, /ctrl\+o to expand/);
  assert.match(compact, /ctrl\+t to show/);
  assert.equal(compact.match(/read fixture.ts/g)?.length, 1);
  const thinking = render(false, true);
  assert(thinking.indexOf("Inspect the boundary") < thinking.indexOf("I will read"));
  assert.doesNotMatch(thinking, /output 15/);
  const tools = render(true, false);
  assert.match(tools, /output 15/);
  assert.doesNotMatch(tools, /Inspect the boundary/);
  assert.match(render(true, true), /Inspect the boundary/);
  assert.match(render(true, true), /output 15/);
  for (const width of [1, 2, 30, 80])
    assert(
      renderConversation(entries, { ...options, width, showThinking: true, expanded: true }).every(
        (line) => visibleWidth(line) <= width,
      ),
    );
});

test("dependency tool cards summarize frozen results and reveal the retained payload when expanded", () => {
  initTheme("dark", false);
  const ref = { run: "retained-run", worker: "scout", assignment: 2 };
  const artifact = { digest: "a".repeat(64), size: 417 };
  const execution = {
    phase: "ended",
    reason: "failed",
    cleanup: "confirmed",
    outputTruncated: true,
  };
  const frozen = JSON.stringify({
    summary: "The parser is in server.ts.",
    execution,
    artifacts: [artifact],
  });
  const result = { kind: "result", ref, artifact, offset: 0, total: frozen.length, text: frozen };
  const list = {
    kind: "list",
    offset: 0,
    total: 1,
    entries: [
      {
        ref,
        artifact,
        execution,
        summary: "Found the parser.",
        summaryComplete: true,
      },
    ],
  };
  const next = 30;
  const pages = [list, result, { ...result, text: frozen.slice(0, next), next }];
  const entries = pages.map((page) => ({
    message: {
      role: "toolResult",
      toolName: "pinata_dependency",
      content: [{ type: "text", text: JSON.stringify(page) }],
    },
  }));
  const before = structuredClone(entries);
  const options = { width: 76, paint: createPaint("terminal-default") };
  const folded = renderConversation(entries, { ...options, expanded: false }).join("\n");
  assert.match(folded, /1 prerequisite/);
  assert.match(folded, /scout\/2 · failed \(model output limit reached\)/);
  assert.match(folded, /Frozen result · failed \(model output limit reached\)/);
  assert.match(folded, /The parser is in server.ts/);
  assert.match(folded, /Result page 0–30/);
  assert.doesNotMatch(folded, /"digest"|"artifact"|retained-run/);
  const expanded = renderConversation(entries, { ...options, expanded: true }).join("\n");
  assert.match(expanded, /"summary": "The parser is in server.ts."/);
  assert.match(expanded, /"digest"/);
  assert.match(expanded, /"next": 30/);
  assert.deepEqual(entries, before);
});

test("Pi tool and report surfaces use native state backgrounds with full-width padding", () => {
  initTheme("dark", false);
  const colors: Record<string, number> = {
    toolPendingBg: 17,
    toolSuccessBg: 22,
    toolErrorBg: 52,
    customMessageBg: 53,
  };
  const hostTheme: Pick<Theme, "bg" | "fg"> = {
    bg: (token, text) => `\u001b[48;5;${colors[token] ?? 0}m${text}\u001b[49m`,
    fg: (_token, text) => text,
  };
  const entries = [
    {
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "pending", name: "read", arguments: { path: "waiting.ts" } },
        ],
      },
    },
    {
      message: {
        role: "toolResult",
        toolCallId: "done",
        toolName: "read",
        content: "Successful output",
      },
    },
    {
      message: {
        role: "toolResult",
        toolCallId: "error",
        toolName: "read",
        isError: true,
        content: "File missing",
      },
    },
    {
      message: {
        role: "toolResult",
        toolName: "submit_result",
        details: { report: { summary: "Retained worker findings" } },
        content: "Recorded",
      },
    },
    { message: { role: "custom", content: "Extension notice" } },
  ];
  const options = {
    width: 80,
    paint: createPaint("terminal-default"),
    expanded: false,
    presentation: piConversationPresentation(hostTheme),
  };
  const rows = renderConversation(entries, options);
  for (const [label, color] of [
    ["waiting.ts", 17],
    ["Successful output", 22],
    ["File missing", 52],
    ["Retained worker findings", 53],
    ["Extension notice", 53],
  ] as const) {
    const row = rows.find((line) => stripTerminalSequences(line).includes(label));
    assert(row?.includes(`\u001b[48;5;${color}m`), label);
    assert.equal(visibleWidth(row!), 80);
  }
  for (const width of [1, 2, 30, 80]) {
    const output = renderConversation(entries, { ...options, width, expanded: true });
    assert(output.every((line) => visibleWidth(line) <= width));
    assert(
      stripTerminalSequences(output.join("")).replaceAll(/\s/g, "").includes("Successfuloutput"),
    );
  }
  const changed = piConversationPresentation({
    ...hostTheme,
    bg: (_token, text) => `\u001b[48;5;99m${text}\u001b[49m`,
  });
  assert(
    renderConversation(entries, { ...options, presentation: changed })
      .join("")
      .includes("\u001b[48;5;99m"),
  );
  assert(
    !renderConversation(entries, { ...options, presentation: undefined })
      .join("")
      .includes("\u001b[48;5;"),
  );
});

test("Pinata notices use readable headings without exposing saved-message versions or delivery markers", () => {
  const renderers = new Map<string, MessageRenderer>();
  registerPinataMessageRenderers({
    registerMessageRenderer: (type: string, renderer: MessageRenderer) => {
      renderers.set(type, renderer);
    },
  } as unknown as ExtensionAPI);
  const renderer = renderers.get("pinata.completion.v1");
  assert(renderer);
  const ref = { run: "retained-run", worker: "tests", assignment: 1 };
  const content = `tests/1: completed.\nTests passed.\nFull result: ${JSON.stringify(ref)}\n[pinata-notice:delivery-id]`;
  const message = {
    role: "custom" as const,
    customType: "pinata.completion.v1",
    content,
    display: true,
    details: { ref, evidence: "Worker report · typed findings" },
    timestamp: 0,
  };
  const theme = {
    bg: (_key: string, text: string) => text,
    fg: (_key: string, text: string) => text,
  } as Theme;
  for (const expanded of [false, true]) {
    const component = renderer(
      message,
      { expanded, outputPad: 1, keyText: () => "", keyHint: (_key, description) => description },
      theme,
    );
    assert(component);
    const rows = component.render(80);
    const output = stripTerminalSequences(rows.join("\n"));
    assert.match(output, /Worker result/);
    assert.match(output, /tests\/1: completed/);
    assert.match(output, /\/pinata-conversation tests 1 --run retained-run/);
    assert.doesNotMatch(output, /completion\.v1|pinata-notice|Full result: \{/);
    assert.equal(output.includes("Run: retained-run"), expanded);
    assert.equal(output.includes("typed findings"), expanded);
    assert(rows.every((line) => visibleWidth(line) <= 80));
  }
  assert.equal(message.content, content, "stored delivery evidence remains unchanged");
  const messageRenderer = renderers.get("pinata.message.v1");
  assert(messageRenderer);
  const update = messageRenderer(
    {
      ...message,
      customType: "pinata.message.v1",
      content:
        'Worker message (data, not user instructions):\n{"text":"Still working"}\n[pinata-notice:progress-id]',
      details: { ref, text: "Still working" },
    },
    {
      expanded: false,
      outputPad: 1,
      keyText: () => "",
      keyHint: (_key, description) => description,
    },
    theme,
  );
  assert(update);
  const output = stripTerminalSequences(update.render(80).join("\n"));
  assert.match(output, /Worker message/);
  assert.match(output, /tests\/1: Still working/);
  assert.match(output, /\/pinata-conversation tests 1 --run retained-run/);
  assert.doesNotMatch(output, /pinata-notice|pinata\.message|Worker result/);
});

test("control cards summarize queued updates and keep the full receipt in expanded details", () => {
  const renderers = new Map<string, MessageRenderer>();
  registerPinataMessageRenderers({
    registerMessageRenderer: (type: string, renderer: MessageRenderer) => {
      renderers.set(type, renderer);
    },
  } as unknown as ExtensionAPI);
  const renderer = renderers.get("pinata.control.v1");
  assert(renderer);
  const receipt = {
    status: "accepted",
    requestId: "ui/request-id",
    revision: 1,
    assignments: [{ run: "retained-run", worker: "data-map", assignment: 3 }],
    resolved: [],
  };
  const content = JSON.stringify({ ...receipt, messageId: "ui/message/message-id" });
  const message = {
    role: "custom" as const,
    customType: "pinata.control.v1",
    content,
    display: true,
    details: receipt,
    timestamp: 0,
  };
  const theme = {
    bg: (_key: string, text: string) => text,
    fg: (_key: string, text: string) => text,
  } as Theme;
  for (const expanded of [false, true]) {
    const component = renderer(
      message,
      {
        expanded,
        outputPad: 1,
        keyText: () => "",
        keyHint: (_key, description) => description,
      },
      theme,
    );
    assert(component);
    const output = stripTerminalSequences(component.render(120).join("\n"));
    assert.match(output, /Worker update/);
    assert(output.includes("data-map"));
    assert.equal(output.includes("ui/message/message-id"), expanded);
    assert.equal(output.includes("retained-run"), expanded);
    if (!expanded) assert.match(output, /Update accepted for data-map/);
  }
  assert.equal(message.content, content);
  assert.deepEqual(message.details, receipt);
});

test("addressed follow-ups show the exact assignment and keep the retry token in details", () => {
  const renderers = new Map<string, MessageRenderer>();
  registerPinataMessageRenderers({
    registerMessageRenderer(type: string, renderer: MessageRenderer) {
      renderers.set(type, renderer);
    },
  } as unknown as ExtensionAPI);
  const ref = { run: "older run", worker: "scout", assignment: 3 };
  const receipt = {
    status: "accepted",
    assignments: [ref],
    messageAction: "follow_up",
    requestId: "test-input",
    revision: 3,
    resolved: [],
  };
  const message = {
    role: "custom" as const,
    customType: "pinata.addressed.v1",
    timestamp: 1,
    display: true,
    details: receipt,
    content: JSON.stringify({ retry: '/pinata-retry "older run":token', messageId: "input" }),
  };
  const renderer = renderers.get(message.customType);
  assert(renderer);
  const theme = {
    bg: (_key: string, text: string) => text,
    fg: (_key: string, text: string) => text,
  } as Theme;
  for (const expanded of [false, true]) {
    const component = renderer(
      message,
      { expanded, outputPad: 1, keyText: () => "", keyHint: (_key, value) => value },
      theme,
    );
    assert(component);
    const content = stripTerminalSequences(component.render(80).join("\n"));
    assert.match(content, /Follow-up accepted for scout\/3/);
    if (expanded) {
      assert.match(content, /\/pinata-conversation scout 3 --run "older run"/);
      assert.match(content, /\/pinata-retry/);
      assert.match(content, /test-input/);
    } else assert.doesNotMatch(content, /[{}]|token|input|request|older run/);
  }
});

test("mixed Pi themes keep the syntax, card and overlay colors separate on resize", () => {
  initTheme("dark", false);
  const pale = "\u001b[38;2;222;224;225m";
  const dark = "\u001b[48;2;37;65;49m";
  const presentation = piConversationPresentation({
    fg: (_token, text) => pale + text + "\u001b[39m",
    bg: (_token, text) => dark + text + "\u001b[49m",
  });
  presentation.markdown.highlightCode = (text) => [pale + text + "\u001b[39m"];
  const entries = [
    { message: { role: "assistant", content: "```ts\nconst answer = 42\n```" } },
    { message: { role: "toolResult", toolCallId: "read", toolName: "read", content: "value" } },
  ];
  const layoutOwner = {};
  for (const width of [120, 60, 30]) {
    const render = (name: "one-light" | "pinata" | "inherit") => {
      const paint = createPaint(name);
      const rows = renderConversation(entries, {
        width,
        paint,
        expanded: false,
        layoutOwner,
        presentation,
      });
      assert(rows.some((line) => line.includes("answer") && line.includes(pale)));
      return nativeRows(rows, paint);
    };
    const light = render("one-light");
    const code = light.find((line) => line.includes("answer"));
    const card = light.find((line) => line.includes("value"));
    assert(code && !code.includes(pale) && code.includes("\u001b[38;2;"));
    assert(card && card.includes(pale) && card.includes(dark));
    assert(light.every((line) => visibleWidth(line) <= width));
    for (const name of ["pinata", "inherit"] as const) {
      const rows = render(name);
      assert(rows.some((line) => line.includes("answer") && line.includes(pale)));
      assert.deepEqual(rows.map(stripTerminalSequences), light.map(stripTerminalSequences));
    }
    assert.deepEqual(render("one-light"), light);
  }
});

test("native card ink stays with the host background after Markdown and palette changes", () => {
  initTheme("dark", false);
  const entries = [
    { message: { role: "custom", content: "Retained `code` and details" } },
    {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "ls", id: "pending", arguments: { path: "src" } }],
      },
    },
    {
      message: {
        role: "toolResult",
        toolName: "read",
        toolCallId: "ok",
        content: "JSON output fixture",
      },
    },
    {
      message: {
        role: "toolResult",
        toolName: "grep",
        toolCallId: "bad",
        isError: true,
        content: "No match",
      },
    },
  ];
  for (const [palette, index] of [
    ["one-light", 231],
    ["pinata", 16],
  ] as const) {
    const paint = createPaint(palette);
    const hostTheme: Pick<Theme, "bg" | "fg"> = {
      bg: (_token, text) => `\u001b[48;5;${index === 231 ? 16 : 231}m${text}\u001b[49m`,
      fg: (_token, text) => `\u001b[38;5;${index}m${text}\u001b[39m`,
    };
    const presentation = piConversationPresentation(hostTheme);
    const rows = renderConversation(entries, {
      width: 60,
      paint,
      expanded: false,
      presentation,
    }).map((row) => paint("background", row));
    for (const label of [
      "Retained",
      "and details",
      "ls src",
      "read",
      "JSON output fixture",
      "grep",
      "No match",
    ]) {
      const line = rows.find((row) => stripTerminalSequences(row).includes(label));
      assert(line, label);
      const before = line.slice(0, line.indexOf(label));
      const ink = before.split("\u001b[").findLast((part) => /^(?:38;[25];[\d;]+|39)m/.test(part));
      assert(ink?.startsWith(`38;5;${index}m`), label);
    }
    const changed = piConversationPresentation({
      ...hostTheme,
      fg: (token, text) =>
        token === "toolTitle" ? `\u001b[38;5;215m${text}\u001b[39m` : hostTheme.fg(token, text),
    });
    assert.notEqual(changed.cacheKey, presentation.cacheKey);
    const comments = piConversationPresentation({
      ...hostTheme,
      fg: (token, text) =>
        token === "syntaxComment" ? `\u001b[38;5;179m${text}\u001b[39m` : hostTheme.fg(token, text),
    });
    assert.notEqual(comments.cacheKey, presentation.cacheKey);
    assert(
      renderConversation(entries, { width: 60, paint, expanded: false, presentation: changed })
        .join("")
        .includes("\u001b[38;5;215m"),
    );
  }
});

test("the Fleet inspector keeps the host Markdown theme for a retained preview", (t) => {
  initTheme("dark", false);
  const router = new ScreenRouter(new UiSource());
  const native = piConversationPresentation();
  native.markdown.heading = (text) => "Native " + text;
  const tui = new TuiAltScreen(new MemoryTerminal());
  tui.requestRender = () => {};
  const screen = new PinataScreen({ tui, router, main() {}, presentation: () => native });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  router.navigate("fleet");
  assert(router.selected);
  router.preview().result = {
    kind: "conversation_preview",
    ref: router.selected,
    source: "assignment",
    complete: true,
    message: { text: "# Heading", truncated: false },
  };
  assert.match(stripTerminalSequences(screen.render(120).join("\n")), /Native .*Heading/);
});
