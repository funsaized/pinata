import { delegationAvailability } from "./discovery.ts";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { displayText, productName, uiText } from "../ui/text.ts";
import { z } from "zod";
import {
  assignmentName,
  conversationCommand,
  preview,
  receiptSummary,
  resultLine,
  waitSummary,
} from "./receipts.ts";
import { recoverySummary } from "../ui/feedback.ts";
import { matchesFleetFilter } from "../ui/projection.ts";
import { terminalColorMode } from "../ui/palette.ts";
import {
  assignmentRefSchema,
  idSchema,
  type AssignmentRef,
  canonicalJson,
  surfaceReplySchema,
  queryResultSchema,
  DomainError,
  runtimeQuerySchema,
  toolPageRequestSchema,
  type SurfaceReply,
  type ToolPageReply,
} from "../contracts/index.ts";
import { type RuntimeSource, surfaceError } from "../sources/runtime.ts";
import { ToolPages } from "../sources/pages.ts";
import { piParameters } from "./schema.ts";
import { coordinatorTools } from "./operations.ts";

export { coordinatorTools };

type SourceProvider = (context: ExtensionContext) => Promise<RuntimeSource>;

export async function invokeCoordinatorTool(
  name: string,
  value: unknown,
  callId: string,
  source: RuntimeSource,
  signal?: AbortSignal,
): Promise<SurfaceReply> {
  try {
    const tool = coordinatorTools.find((candidate) => candidate.name === name);
    if (!tool)
      return {
        status: "error",
        error: { code: "invalid_input", message: `Unknown coordinator tool: ${name}` },
      };
    const parsed = z.record(z.string(), z.unknown()).parse(tool.schema.parse(value));
    if (name === "pinata_status") {
      const query = runtimeQuerySchema.parse(parsed.query);
      if (query.kind === "schemas" && query.name) {
        const target = coordinatorTools.find((candidate) => candidate.name === query.name);
        if (target)
          return {
            status: "ok",
            response: {
              method: "query",
              result: queryResultSchema.parse({
                kind: "schemas",
                schemas: {
                  [query.name]: z.toJSONSchema(target.schema, { target: "draft-07", io: "input" }),
                },
              }),
            },
          };
      }
    }
    if (name === "pinata_wait" && typeof parsed.timeoutMs === "number") {
      const { timeoutMs, ...input } = parsed;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const bounded = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        return await source.request(tool.request(input, callId), bounded);
      } finally {
        clearTimeout(timer);
      }
    }
    return await source.request(tool.request(parsed, callId), signal);
  } catch (error) {
    return { status: "error", error: surfaceError(error) };
  }
}

export function registerCoordinatorTools(
  pi: ExtensionAPI,
  source: SourceProvider,
  pageProvider: (context: ExtensionContext) => Promise<ToolPages>,
  onReply?: (name: string, value: unknown, reply: SurfaceReply, context: ExtensionContext) => void,
): void {
  for (const tool of coordinatorTools)
    pi.registerTool({
      name: tool.name,
      label: tool.name.replace(/^pinata_/, productName() + " "),
      description: tool.description,
      parameters: piParameters(tool.schema, tool.name),
      renderCall(args, theme, context) {
        const { action, targets } = toolCall(tool.name, args);
        const rows = [productName(), action.replaceAll("_", " ")];
        if (targets.length) rows.push(preview(targets.join(", "), 64));
        if (context.durationMs !== undefined)
          rows.push(`${(context.durationMs / 1000).toFixed(2)}s`);
        else if (context.executionStarted)
          rows.push(uiText(action === "wait" ? "waiting…" : "preparing…"));
        const text = rows.join(uiText(" · "));
        return new Text(terminalColorMode() === "plain" ? text : theme.fg("accent", text), 0, 0);
      },
      renderResult(result, options, theme, context) {
        const detail = result.details;
        const parsed = surfaceReplySchema.safeParse(detail);
        const { action } = toolCall(tool.name, context?.args);
        const rows = [
          parsed.success
            ? toolSummary(parsed.data, action)
            : uiText("Retained output page · expand for details"),
        ];
        if (options.expanded) {
          if (parsed.success) rows.push(...toolTargets(parsed.data).map(conversationCommand));
          rows.push(JSON.stringify(detail, null, 2));
        }
        const text = displayText(rows.join("\n"));
        return new Text(
          terminalColorMode() === "plain"
            ? text
            : theme.fg(result.isError ? "error" : "text", text),
          0,
          0,
        );
      },
      executionMode: tool.name === "pinata_wait" ? "parallel" : "sequential",
      async execute(
        callId,
        value,
        signal,
        _update,
        context,
      ): Promise<AgentToolResult<SurfaceReply | ToolPageReply>> {
        if (!context) throw new Error("Coordinator tools require a host-bound Pi context");
        const pages = await pageProvider(context);
        if (tool.name === "pinata_page") {
          let page: ToolPageReply;
          try {
            page = await pages.read(toolPageRequestSchema.parse(value).cursor);
          } catch (error) {
            page = {
              status: "error",
              error:
                error instanceof DomainError
                  ? error.toJSON()
                  : {
                      code: "invalid_input",
                      message: "Tool page request is invalid; re-query the original read operation",
                    },
            };
          }
          return {
            content: [{ type: "text", text: canonicalJson(page) }],
            details: page,
            ...("status" in page ? { isError: true } : {}),
          };
        }
        const reply = await invokeCoordinatorTool(
          tool.name,
          value,
          callId,
          await source(context),
          signal,
        );
        try {
          onReply?.(tool.name, value, reply, context);
        } catch {
          // Completion tracking cannot revoke an accepted command or collected result.
          context.ui.notify(
            "Completion tracking could not be updated; retrieve the accepted assignments using their receipt",
            "warning",
          );
        }
        const delegation =
          tool.name === "pinata_agents" &&
          reply.status === "ok" &&
          reply.response.method === "query" &&
          reply.response.result.kind === "definitions"
            ? delegationAvailability(
                reply.response.result.definitions,
                reply.response.result.launch,
              )
            : undefined;
        const rejected =
          reply.status === "error" ||
          (reply.response.method === "execute" && reply.response.result.status === "rejected");
        return {
          content: [
            {
              type: "text",
              text: await pages.format(
                tool.name === "pinata_agents" &&
                  reply.status === "ok" &&
                  reply.response.method === "query" &&
                  reply.response.result.kind === "definitions"
                  ? {
                      kind: "agents",
                      delegation: {
                        enabled: [...(delegation?.values() ?? [])].some((entry) => entry.enabled),
                        parents: [...(delegation?.entries() ?? [])]
                          .filter(([, entry]) => entry.enabled)
                          .map(([name]) => name),
                      },
                      agents: reply.response.result.definitions.map(
                        ({ definition, path, digest }) => ({
                          name: definition.name,
                          description: definition.handoffDescription,
                          model: definition.model,
                          settings: definition.pinata,
                          tools: definition.tools,
                          handoffs: definition.handoffs,
                          delegation: delegation?.get(definition.name),
                          path,
                          digest,
                        }),
                      ),
                      launch: reply.response.result.launch,
                      details: "Use pinata_status query kind definitions for full instructions.",
                    }
                  : tool.name === "pinata_status" &&
                      reply.status === "ok" &&
                      reply.response.method === "query" &&
                      reply.response.result.kind === "schemas" &&
                      !(
                        value &&
                        typeof value === "object" &&
                        "query" in value &&
                        value.query &&
                        typeof value.query === "object" &&
                        "name" in value.query
                      )
                    ? {
                        kind: "schema_index",
                        names: Object.keys(reply.response.result.schemas),
                        next: "Request query {kind: schemas, name: <name>} for one schema.",
                      }
                    : reply,
              ),
            },
          ],
          details: reply,
          ...(rejected ? { isError: true } : {}),
        };
      },
    });
}

// The host also asks for previews of partial arguments. Only project known
// fields; tasks, shell commands and tool parameters are never activity labels.
const callFields = z.object({
  kind: z
    .string()
    .regex(/^[a-z_]+$/)
    .optional(),
  worker: idSchema.optional(),
  assignment: z.number().int().positive().optional(),
  scope: z.enum(["assignment", "worker", "run"]).optional(),
  workers: z
    .array(z.union([idSchema, z.object({ id: idSchema.optional(), agent: idSchema })]))
    .optional(),
  ref: assignmentRefSchema.optional(),
  targets: z.array(assignmentRefSchema).optional(),
});
function toolCall(name: string, args: unknown) {
  const parsed = z
    .object({ command: z.unknown().optional(), query: z.unknown().optional() })
    .safeParse(args);
  const call = callFields.safeParse(parsed.data?.command ?? parsed.data?.query ?? args).data;
  const action = call?.kind ?? name.replace(/^pinata_/, "");
  const targets = (call?.targets ?? []).map(assignmentName);
  if (call?.ref) targets.push(assignmentName(call.ref));
  if (call?.worker) targets.push(call.worker + (call.assignment ? "/" + call.assignment : ""));
  if (call?.scope === "run") targets.push("whole Fleet");
  for (const worker of call?.workers ?? [])
    targets.push(typeof worker === "string" ? worker : (worker.id ?? worker.agent));
  return { action, targets };
}

function toolTargets(reply: SurfaceReply): AssignmentRef[] {
  if (reply.status !== "ok") return [];
  const { response } = reply;
  switch (response.method) {
    case "execute":
      return response.result.status === "accepted" ? response.result.assignments : [];
    case "recover":
      return response.result.map(({ ref }) => ref);
    case "wait":
      return response.result.targets;
    case "query": {
      const result = response.result;
      if ("ref" in result) return [result.ref];
      if (result.kind === "result" && result.result) return [result.result.ref];
      if (result.kind === "wait") return result.wait.targets;
      return [];
    }
    default:
      return [];
  }
}

export function toolSummary(reply: SurfaceReply | ToolPageReply, action?: string): string {
  if ("status" in reply && reply.status === "error") {
    const uncertain = ["commit_unknown", "transport_closed", "internal_error"].includes(
      reply.error.code,
    );
    return (
      (uncertain ? "Receipt uncertain. Inspect before retrying. " : "Rejected: ") +
      preview(reply.error.message)
    );
  }
  if (!("response" in reply)) return uiText("Retained output page · expand for details");
  const response = reply.response;
  if (response.method === "execute") return receiptSummary(response.result, action);
  if (response.method === "wait") return waitSummary(response.result);
  if (response.method === "recover")
    return response.result.map(recoverySummary).join("\n") || "No attempts to recover";
  if (response.method === "query") {
    const result = response.result;
    switch (result.kind) {
      case "definitions":
        return (
          "Agents: " +
          (result.definitions.map(({ definition }) => definition.name).join(", ") || "none found")
        );
      case "schemas":
        return "Schemas: " + preview(Object.keys(result.schemas).join(", "));
      case "wait":
        return waitSummary(result.wait);
      case "result":
        return result.result ? resultLine(result.result) : "No result yet";
      case "receipt":
        return result.receipt ? receiptSummary(result.receipt) : "Receipt unavailable";
      case "status": {
        const rows = Object.values(result.state.assignments);
        return (["working", "queued", "attention", "finished"] as const)
          .map((filter) => {
            const count = rows.filter((row) =>
              matchesFleetFilter(result.state, row, filter),
            ).length;
            return `${count} ${filter}`;
          })
          .join(uiText(" · "));
      }
      case "messages":
        return (
          result.messages
            .map((message) => {
              const decision = message.decision
                ? message.answer
                  ? "answered"
                  : "question"
                : "message";
              return `${assignmentName(message.from)} ${decision}: ${preview(message.text)}`;
            })
            .slice(-5)
            .join("\n") || "No messages"
        );
      case "application":
        return result.operation?.receipt?.status ?? "No application receipt yet";
      default:
        return result.kind.replaceAll("_", " ") + uiText(" · expand for details");
    }
  }
  return response.method.replaceAll("_", " ") + uiText(" · expand for details");
}
