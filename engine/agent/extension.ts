import type { WorkerExtension } from "./resources.ts";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { z } from "zod";
import {
  reportedResultSchema,
  schemaRegistry,
  DomainError,
  type FrozenWorker,
  type ReportedResult,
} from "../contracts/index.ts";
import { piParameters } from "../pi/schema.ts";
import { guardToolCall } from "./guard.ts";
import { workerToolSchemas } from "./tool-schemas.ts";

export const reportTool = "submit_result";

export function workerExtension(options: {
  worker: FrozenWorker;
  root: string;
  codemode: boolean;
  runtimeTools?: readonly string[];
  outputType?: string;
  outputSchema?: z.ZodType;
  onReport(report: ReportedResult): Promise<void>;
  onReportingError(value: unknown, message: string): Promise<void>;
  beforeRequest(): Promise<void>;
}): WorkerExtension {
  const outputSchema =
    options.outputSchema ??
    (options.outputType
      ? Object.entries(schemaRegistry).find(([name]) => name === options.outputType)?.[1]
      : undefined);
  if (options.outputType && !outputSchema)
    throw new DomainError("unsupported", `Unknown output schema ${options.outputType}`);
  const reportSchema =
    outputSchema && options.outputType !== "pinata.result.v1"
      ? reportedResultSchema.extend({ data: outputSchema })
      : workerToolSchemas.submit_result.input;
  return (pi) => {
    let reported = false;
    pi.registerTool({
      name: reportTool,
      label: "Submit final result",
      description:
        "Submit your final result and observed evidence, ending this assignment. Call only when you are ready to finish. Use pinata_message, when available, for progress updates. This tool is optional; ordinary final text is also valid. Use only summary, data, and assessment at the top level. Put task-specific fields inside data, following its schema. Checks and assessments are attributed claims; the coordinator decides acceptance.",
      parameters: piParameters(reportSchema),
      executionMode: "sequential",
      async execute(
        _id,
        value,
      ): Promise<AgentToolResult<{ report?: ReportedResult; reportingError?: string }>> {
        const reject = async (message: string) => {
          await options.onReportingError(value, message);
          return {
            content: [{ type: "text" as const, text: `Report could not be parsed: ${message}` }],
            details: { reportingError: message },
            isError: true,
          };
        };
        let parsed;
        try {
          parsed = await reportSchema.safeParseAsync(value);
        } catch (error) {
          return reject(
            `Report validator failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!parsed.success) {
          const message = parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; ");
          return reject(message);
        }
        const report = reportedResultSchema.parse(parsed.data);
        await options.onReport(report);
        reported = true;
        return {
          content: [{ type: "text", text: "Your report was recorded." }],
          details: { report },
          terminate: true,
        };
      },
    });
    pi.on("tool_call", async (event, context) => {
      if (reported)
        return { block: true, reason: "This assignment already submitted its final report." };
      const reason = await guardToolCall({
        worker: options.worker,
        root: options.root,
        cwd: context.cwd,
        name: event.toolName,
        input: event.input,
        runtimeTools: [
          reportTool,
          ...(options.codemode ? ["codemode"] : []),
          ...(options.runtimeTools ?? []),
        ],
      });
      return reason ? { block: true, reason } : undefined;
    });
    pi.on("before_provider_request", async () => {
      await options.beforeRequest();
    });
  };
}
