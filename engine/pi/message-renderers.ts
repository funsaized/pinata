import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { z } from "zod";
import { commandReceiptSchema, type AssignmentRef } from "../contracts/index.ts";
import { terminalColorMode } from "../ui/palette.ts";
import { asciiMode, displayText, productName, uiText } from "../ui/text.ts";
import { completionMessageType, workerMessageType } from "./notifications.ts";
import { batchMessageType, batchSchema } from "./completion.ts";
import {
  assignmentName,
  batchSummary,
  conversationCommand,
  noticeSchema,
  preview,
  receiptSummary,
  resultLine,
  type ResultCard,
} from "./receipts.ts";

const controlSchema = z.object({ receipt: commandReceiptSchema, action: z.string() });

function card(
  type: string,
  details: unknown,
  content: string,
  expanded: boolean,
): { body: string; ref?: AssignmentRef } {
  const expand = uiText(" · expand for details");
  switch (type) {
    case "pinata.addressed.v1":
    case "pinata.control.v1": {
      const control = type === "pinata.control.v1";
      const action = control ? undefined : "launch";
      const wrapped = controlSchema.safeParse(details);
      const receipt = wrapped.data?.receipt ?? commandReceiptSchema.safeParse(details).data;
      if (!receipt) return { body: expanded ? content : "Saved update" + expand };
      const summary = receiptSummary(receipt, wrapped.data?.action ?? action);
      if (!expanded)
        return {
          body: summary + (receipt.status === "accepted" ? uiText(" · /pinata fleet") : expand),
        };
      const commands =
        receipt.status === "accepted" ? receipt.assignments.map(conversationCommand) : [];
      return { body: [summary, ...commands, content, JSON.stringify(details, null, 2)].join("\n") };
    }
    case batchMessageType: {
      const batch = batchSchema.safeParse(details);
      const results = batch.data?.results;
      if (!results?.length)
        return { body: expanded ? content : "Results returned to the coordinator" + expand };
      const summary = batchSummary(results);
      if (!expanded) return { body: summary + "\n/pinata fleet" + expand };
      return {
        body: [
          ...results.map(({ ref }) => conversationCommand(ref)),
          content,
          JSON.stringify({ run: batch.data?.run, requests: batch.data?.requests }, null, 2),
        ].join("\n"),
      };
    }
    case workerMessageType:
    case completionMessageType: {
      const parsed = noticeSchema.safeParse(details);
      const saved = content
        .replace(/\n\[pinata-notice:[^\n]+\]$/, "")
        .replace(/\nFull result: [^\n]+$/, "");
      if (!parsed.success) return { body: expanded ? saved : "Saved notification" + expand };
      const { id, ref, text, decision, evidence, result } = parsed.data;
      const rows: string[] = [];
      if (type === workerMessageType && text) {
        if (decision)
          rows.push(
            decision === "wait"
              ? "? Requested a decision before continuing"
              : "? Asked while working",
          );
        rows.push(`${assignmentName(ref)}: ${expanded ? text : preview(text)}`);
      } else if (result) {
        rows.push(expanded ? saved : resultLine(result));
      } else rows.push(expanded ? saved : preview(saved, 180));
      if (expanded || !id) rows.push(conversationCommand(ref));
      else rows.push("/pinata fleet" + expand);
      if (expanded) {
        rows.push(`Run: ${ref.run}`);
        if (evidence)
          rows.push(
            evidence.replace(
              /^(Worker report|Current worktree|Base|Cleanup|Result artifact) · /gm,
              "$1" + uiText(" · "),
            ),
          );
        if (id) rows.push("Notice ID: " + id);
      }
      return { body: rows.join("\n"), ref };
    }
    default:
      return { body: content };
  }
}

// Keep persisted custom types stable; these labels belong only to presentation.
export function registerPinataMessageRenderers(
  pi: ExtensionAPI,
  animate?: () => boolean,
  groupFor?: (ref: AssignmentRef) => ResultCard[] | undefined,
): void {
  const revealed = new WeakSet<object>();
  const labels = {
    [completionMessageType]: "Worker result",
    [workerMessageType]: "Worker message",
    [batchMessageType]: "Batch results",
    "pinata.control.v1": "Worker update",
    "pinata.addressed.v1": "Assignment",
    "pinata.memory.v1": productName() + " memory",
    "pinata.schema.v1": productName() + " schema",
  };
  for (const [type, label] of Object.entries(labels))
    pi.registerMessageRenderer(type, (message, options, theme) => {
      const content =
        typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      const { body, ref } = card(type, message.details, content, options.expanded);
      const completion = type === completionMessageType;
      const ascii = asciiMode();
      const plain = terminalColorMode() === "plain";
      const accent = (value: string) => (plain ? value : theme.fg("accent", value));
      const box = new Box(options.outputPad, 0, (text) =>
        plain ? text : theme.bg("customMessageBg", text),
      );
      const fold = options.expanded ? (ascii ? "+-- " : "╰── ") : ascii ? "> " : "◩ ";
      const title = new Text(accent(fold + label), 0, 0);
      const text = new Text(displayText(body), 0, 0);
      box.addChild(title);
      box.addChild(text);
      if (completion && !options.expanded && ref && groupFor) {
        let previous: ResultCard[] | undefined;
        return {
          invalidate: () => box.invalidate(),
          render(width) {
            const results = groupFor(ref);
            if (results && !results.length) return [];
            if (previous !== results) {
              previous = results;
              title.setText(accent(fold + (results ? "Batch results" : label)));
              text.setText(results ? batchSummary(results) + "\n/pinata fleet" : displayText(body));
            }
            return box.render(width);
          },
        };
      }
      if (completion && options.expanded && !revealed.has(message)) {
        revealed.add(message);
        if (!ascii && animate?.()) {
          const start = performance.now();
          return {
            invalidate: () => box.invalidate(),
            render(width) {
              const frame = Math.min(2, Math.floor((performance.now() - start) / 60));
              title.setText(accent(["◩ ", "╰─ ", fold][frame] + label));
              return box.render(width);
            },
          };
        }
      }
      return box;
    });
}
