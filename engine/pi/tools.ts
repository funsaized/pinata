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
  waitRequestSchema,
  assignmentKey,
  type AssignmentRef,
  canonicalJson,
  surfaceReplySchema,
  queryResultSchema,
  DomainError,
  runtimeQuerySchema,
  toolPageRequestSchema,
  toolPageSchema,
  type CoreState,
  type SurfaceReply,
  type ToolPageReply,
} from "../contracts/index.ts";
import { type RuntimeSource, surfaceError } from "../sources/runtime.ts";
import { toolContentBytes, type ToolPages } from "../sources/pages.ts";
import { piParameters } from "./schema.ts";
import { coordinatorTools } from "./operations.ts";

export { coordinatorTools };

type SourceProvider = (context: ExtensionContext, refresh: boolean) => Promise<RuntimeSource>;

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
    const query = name === "pinata_status" ? runtimeQuerySchema.parse(parsed.query) : undefined;
    if (query) {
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
    if (source.readOnlyReason && name !== "pinata_status")
      return {
        status: "error",
        error: {
          code: source.readOnlyCode ?? "capability_denied",
          message: "Read only · " + source.readOnlyReason,
        },
      };
    const waiting =
      query?.kind === "wait"
        ? query.wait
        : name === "pinata_wait" && parsed.timeoutMs === undefined
          ? waitRequestSchema.parse(parsed)
          : undefined;
    if (waiting && (source.dispatchHeld?.() || source.recoveryBlocker)) {
      const { assignments } = source.snapshot().snapshot;
      const selected = Object.values(assignments).filter(
        ({ ref, execution }) =>
          execution.phase !== "ended" &&
          (waiting.targets
            ? waiting.targets.some((target) => assignmentKey(target) === assignmentKey(ref))
            : !waiting.workers || waiting.workers.includes(ref.worker)),
      );
      const reasons = selected.map(({ execution, ref }) =>
        source.recoveryBlocker?.(ref)
          ? "Cleanup unconfirmed · Inspect pinata_status or use pinata_wait with a timeout"
          : execution.phase === "queued" && source.dispatchHeld?.()
            ? "Dispatch paused · Use pinata_recover with resumeQueued:true or wait with a timeout"
            : undefined,
      );
      const reason = reasons.find(Boolean);
      if (reason && (!waiting.next || reasons.every(Boolean)))
        throw new DomainError("conflict", reason);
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
    const reply = await source.request(tool.request(parsed, callId), signal);
    if (
      source.readOnlyReason &&
      reply.status === "ok" &&
      reply.response.method === "query" &&
      reply.response.result.kind === "status"
    ) {
      return {
        status: "ok",
        response: {
          method: "query",
          result: {
            ...reply.response.result,
            inspection: {
              code: source.readOnlyCode,
              reason: source.readOnlyReason,
              detail: source.readOnlyDetail,
              actions: source.reconnect ? ["pinata_status", "pinata_recover"] : ["pinata_status"],
            },
          },
        },
      };
    }
    return reply;
  } catch (error) {
    return { status: "error", error: surfaceError(error) };
  }
}

export function registerCoordinatorTools(
  pi: ExtensionAPI,
  source: SourceProvider,
  pageProvider: (context: ExtensionContext) => Promise<ToolPages | undefined>,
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
        const page = toolPageSchema.safeParse(detail);
        const textPart = result.content.find((part) => part.type === "text");
        const firstLine = textPart?.text.split(/\r?\n/, 1)[0];
        const fallback = firstLine && firstLine.trim() !== "{}" ? preview(firstLine) : "";
        const rows = [
          parsed.success
            ? toolSummary(parsed.data, action)
            : page.success
              ? toolSummary(page.data)
              : fallback || "Tool reply unavailable. Inspect the run in Fleet.",
        ];
        if (options.expanded) {
          if (parsed.success) rows.push(...toolTargets(parsed.data).map(conversationCommand));
          if (parsed.success || page.success) rows.push(JSON.stringify(detail, null, 2));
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
        let active: RuntimeSource | undefined;
        let pages: ToolPages | undefined;
        try {
          if (!context)
            throw new DomainError("context_unavailable", "Coordinator tools require a Pi session");
          active = await source(
            context,
            tool.name === "pinata_recover" && tool.schema.safeParse(value).success,
          );
          if (active.capabilities.live) pages = await pageProvider(context);
        } catch (cause) {
          const error = surfaceError(cause);
          const details: SurfaceReply = {
            status: "error",
            error: { ...error, field: error.field ?? (active ? "pages" : "host.open") },
          };
          return {
            content: [{ type: "text", text: toolSummary(details) }],
            details,
            isError: true,
          };
        }
        if (tool.name === "pinata_page") {
          let page: ToolPageReply;
          try {
            if (!pages)
              throw new DomainError(
                "context_unavailable",
                "Page expired. Read the original query again.",
              );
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
        const reply = await invokeCoordinatorTool(tool.name, value, callId, active, signal);
        const rejected =
          reply.status === "error" ||
          (reply.response.method === "execute" && reply.response.result.status === "rejected");
        let text: string;
        try {
          if (active.capabilities.live) {
            try {
              onReply?.(tool.name, value, reply, context);
            } catch {
              context.ui.notify(
                "Completion tracking could not be updated; retrieve the accepted assignments using their receipt",
                "warning",
              );
            }
          }
          const content = coordinatorContent(tool.name, value, reply);
          const held =
            active.dispatchHeld?.() &&
            reply.status === "ok" &&
            (reply.response.method === "execute" || reply.response.method === "recover");
          const message = held
            ? {
                reply: content,
                dispatchHeld: true,
                next: "Use pinata_recover with resumeQueued:true to release queued work",
              }
            : content;
          text = pages ? await pages.format(message) : canonicalJson(message);
          if (Buffer.byteLength(text) > toolContentBytes)
            text =
              reply.status === "ok" &&
              reply.response.method === "query" &&
              reply.response.result.kind === "conversation"
                ? "Saved conversation exceeds the display limit. Open it in Fleet or expand details for this page."
                : "Saved reply exceeds the display limit. Expand details or query a single assignment with pinata_status.";
        } catch {
          // Presentation and notification failures cannot revoke an accepted command.
          text =
            "Reply retained in details. Check pinata_status before retrying with the original request ID.";
        }
        return {
          content: [{ type: "text", text }],
          details: reply,
          ...(rejected ? { isError: true } : {}),
        };
      },
    });
}

function coordinatorContent(name: string, value: unknown, reply: SurfaceReply): unknown {
  if (reply.status !== "ok" || reply.response.method !== "query") return reply;
  const { result } = reply.response;
  if (
    result.kind === "status" &&
    (result.inspection || result.dispatchHeld || result.recovery?.length)
  )
    return { summary: toolSummary(reply) };
  if (name === "pinata_agents" && result.kind === "definitions") {
    const delegation = delegationAvailability(result.definitions, result.launch);
    return {
      kind: "agents",
      delegation: {
        enabled: [...delegation.values()].some((entry) => entry.enabled),
        parents: [...delegation.entries()]
          .filter(([, entry]) => entry.enabled)
          .map(([name]) => name),
      },
      agents: result.definitions.map(({ definition, path, digest }) => ({
        name: definition.name,
        description: definition.handoffDescription,
        model: definition.model,
        settings: definition.pinata,
        tools: definition.tools,
        handoffs: definition.handoffs,
        delegation: delegation.get(definition.name),
        path,
        digest,
      })),
      launch: result.launch,
      details: "Use pinata_status query kind definitions for full instructions.",
    };
  }
  if (
    name === "pinata_status" &&
    result.kind === "schemas" &&
    !z.object({ query: z.object({ name: z.string() }) }).safeParse(value).success
  )
    return {
      kind: "schema_index",
      names: Object.keys(result.schemas),
      next: "Request query {kind: schemas, name: <name>} for one schema.",
    };
  return reply;
}

function savedSummary(state: CoreState, reason: string): string {
  const blocked = Object.values(state.attempts)
    .filter(({ cleanup, outcome }) => cleanup?.status === "unconfirmed" || (outcome && !cleanup))
    .map(({ attempt }) => assignmentName(attempt.ref));
  const more = blocked.length > 5 ? " +" + (blocked.length - 5) : "";
  const detail = blocked.length
    ? "Cleanup unconfirmed for " + blocked.slice(0, 5).join(", ") + more
    : preview(reason);
  return uiText("Read only · ") + detail;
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
    if (reply.error.field === "pages")
      return "Couldn't load tool pages. Reconnect and repeat the read.";
    if (reply.error.field === "host.open") {
      const reason =
        reply.error.code === "owner_unconfirmed"
          ? "Previous owner unconfirmed"
          : preview(reply.error.message);
      return uiText("Couldn't open run · ") + reason;
    }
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
        if (result.inspection) return savedSummary(result.state, result.inspection.reason);
        const rows = Object.values(result.state.assignments);
        if (result.recovery?.length) {
          const blocked = result.recovery.map(({ ref }) => assignmentName(ref));
          const queued = rows.filter((row) => row.execution.phase === "queued").length;
          const held =
            queued && result.dispatchHeld
              ? ` · ${queued} queued · Resume with pinata_recover resumeQueued:true`
              : "";
          return "Cleanup unconfirmed for " + preview(blocked.join(", "), 160) + held;
        }
        if (result.dispatchHeld) {
          const queued = rows.filter((row) => row.execution.phase === "queued");
          return `${queued.length} queued · Dispatch paused · Use pinata_recover with resumeQueued:true`;
        }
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
      case "conversation":
      case "conversation_preview":
        return result.partial
          ? "Saved before cleanup finished"
          : result.kind.replaceAll("_", " ") + uiText(" · expand for details");
      case "application":
        return result.operation?.receipt?.status ?? "No application receipt yet";
      default:
        return result.kind.replaceAll("_", " ") + uiText(" · expand for details");
    }
  }
  return response.method.replaceAll("_", " ") + uiText(" · expand for details");
}
