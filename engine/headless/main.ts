import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonSchema } from "../contracts/json-schema.ts";
import type { Terminal } from "@earendil-works/pi-tui";
import {
  canonicalJson,
  DomainError,
  exportSchemas,
  type AssignmentRef,
  type SurfaceReply,
  type WaitResult,
} from "../contracts/index.ts";
import { digestBytes } from "../storage/io.ts";
import { loadBootstrap } from "../definitions/typed.ts";
import { type RuntimeSource, surfaceError } from "../sources/runtime.ts";
import { describeRuns, listedRuns, selectSource } from "./runs.ts";
import { safeLabel } from "../sources/preview.ts";
import { parseArguments, requireArgument, usage, type CliArguments } from "./arguments.ts";
import { paletteSchema } from "../contracts/config.ts";

export type CliIO = {
  out(text: string): void;
  error(text: string): void;
  input(): Promise<string>;
  signal: AbortSignal;
  terminal?: Terminal;
};

function waitCode(wait: WaitResult): number {
  if (wait.status === "aborted") return 3;
  if (
    wait.results.some(
      (result) =>
        result.execution.phase !== "ended" ||
        result.execution.cleanup !== "confirmed" ||
        ["failed", "interrupted"].includes(result.execution.reason),
    )
  )
    return 1;
  return wait.results.some(
    (result) => result.execution.phase === "ended" && result.execution.reason === "cancelled",
  )
    ? 3
    : 0;
}
export function replyExitCode(reply: SurfaceReply): number {
  if (reply.status === "error") return 2;
  const { response } = reply;
  if (response.method === "execute") return response.result.status === "accepted" ? 0 : 2;
  if (response.method === "wait") return waitCode(response.result);
  if (response.method === "query" && response.result.kind === "wait")
    return waitCode(response.result.wait);
  if (response.method === "query" && response.result.kind === "application")
    return response.result.operation?.status === "completed" ? 0 : 1;
  return 0;
}

async function jsonFile(path: string, io: CliIO): Promise<unknown> {
  return JSON.parse(path === "-" ? await io.input() : await readFile(resolve(path), "utf8"));
}
function output(args: CliArguments, io: CliIO, value: unknown): void {
  io.out(`${args.flags.has("json") ? canonicalJson(value) : JSON.stringify(value, null, 2)}\n`);
}
function exactRef(args: CliArguments, source: RuntimeSource): AssignmentRef {
  const worker = requireArgument(args, 1, "worker");
  const assignment = args.positional[2]
    ? Number(args.positional[2])
    : source.snapshot().snapshot.latest[worker];
  if (!assignment)
    throw new DomainError("dependency_missing", `No assignment exists for ${worker}`);
  return { run: source.run, worker, assignment };
}
async function surfaceCommand(args: CliArguments, io: CliIO): Promise<number> {
  const source = await selectSource(args, (text) => io.error(text));
  if (args.command === "view") {
    if (!(io.terminal || (process.stdin.isTTY && process.stdout.isTTY)))
      throw new DomainError(
        "invalid_input",
        "The viewer requires an interactive terminal; use status --json for structured output",
      );
    const { openViewer } = await import("../viewer/main.ts");
    await openViewer({
      source,
      terminal: io.terminal,
      signal: io.signal,
      ui: args.options.has("palette")
        ? { palette: paletteSchema.parse(args.options.get("palette")) }
        : undefined,
    });
    return 0;
  }
  let call: unknown;
  switch (args.command) {
    case "query":
      call = {
        method: "query",
        input: await jsonFile(requireArgument(args, 1, "query file or -"), io),
      };
      break;
    case "status":
      call = { method: "query", input: { kind: "status" } };
      break;
    case "logs":
      call = {
        method: "query",
        input: { kind: "events", since: Number(args.options.get("since") ?? 0) },
      };
      break;
    case "result":
    case "conversation":
    case "changes":
      call = {
        method: "query",
        input: {
          kind: args.command,
          ref: exactRef(args, source),
          ...(args.options.has("cursor") ? { cursor: args.options.get("cursor") } : {}),
        },
      };
      break;
    default:
      throw new DomainError("invalid_input", `Unknown command ${args.command}`);
  }
  const reply = await source.request(call, io.signal);
  if (args.flags.has("human")) {
    const { describeReply } = await import("./human.ts");
    io.out(describeReply(reply) + "\n");
  } else output(args, io, reply);
  return replyExitCode(reply);
}

async function discovery(args: CliArguments, io: CliIO): Promise<number> {
  if (args.command === "schema") {
    const name = args.positional[0];
    const schemas = exportSchemas(name);
    output(args, io, name ? schemas[name] : schemas);
    return 0;
  }
  if (args.command === "tools") {
    const { coordinatorTools } = await import("../pi/operations.ts");
    const { workerToolSchemas } = await import("../agent/tool-schemas.ts");
    output(args, io, [
      ...coordinatorTools.map((tool) => ({
        name: tool.name,
        scope: "coordinator",
        description: tool.description,
        input: jsonSchema(tool.schema),
        output: tool.output ?? "pinata.surface-reply.v1",
      })),
      ...Object.entries(workerToolSchemas).map(([name, tool]) => ({
        name,
        scope: "worker",
        description: tool.availability,
        input: jsonSchema(tool.input),
        output: tool.output,
      })),
    ]);
    return 0;
  }
  const { availableDefinitions, freezeSkills } = await import("../definitions/index.ts");
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const agentDir = args.options.get("agent-dir") ?? getAgentDir();
  const directories = args.definitions.length
    ? args.definitions.map((path) => resolve(path))
    : [
        fileURLToPath(new URL("../../agents", import.meta.url)),
        join(agentDir, "pinata", "agents"),
        join(resolve(args.options.get("workspace") ?? process.cwd()), ".pi", "pinata", "agents"),
      ];
  const action = args.positional[0] ?? "list";
  if (!["list", "show", "validate"].includes(action))
    throw new DomainError("invalid_input", "agents accepts list, show or validate");
  const selected = args.options.get("bootstrap");
  const errors: DomainError[] = [];
  const available = await availableDefinitions(
    directories,
    selected ? await loadBootstrap(selected) : undefined,
    {
      requireDirectories: args.definitions.length > 0,
      onInvalid: action === "validate" ? (error) => errors.push(error) : undefined,
    },
  );
  const name = action === "show" ? requireArgument(args, 1, "definition name") : undefined;
  const definitions = name
    ? available.filter((source) => source.definition.name === name)
    : available;
  if (!definitions.length && name)
    throw new DomainError("invalid_input", `No definition found for ${name}`, "agent");
  if (action === "validate") {
    let valid = 0;
    for (const { definition, path } of definitions) {
      try {
        await freezeSkills(definition.pinata.skills, {
          cwd: dirname(path),
          agentDir,
          artifacts: {
            put: async (bytes) => ({ digest: digestBytes(bytes), size: bytes.byteLength }),
          },
        });
        valid++;
      } catch (error) {
        const detail = surfaceError(error);
        errors.push(
          new DomainError(
            "invalid_input",
            `${path}: ${detail.message}`,
            detail.field ?? "pinata.skills",
          ),
        );
      }
    }
    if (errors.length)
      throw new DomainError(
        "invalid_input",
        [
          `${valid} valid, ${errors.length} invalid. Fix the listed fields and run pinata agents validate again.`,
          ...errors.map((error) => `${error.field ?? "agent"}: ${safeLabel(error.message)}`),
        ].join("\n"),
        errors[0].field,
      );
  }
  if (args.flags.has("human")) {
    const { describeDefinitions } = await import("./human.ts");
    io.out(describeDefinitions(action, definitions) + "\n");
    return 0;
  }
  output(args, io, {
    kind: "definitions",
    definitions: definitions.map(({ definition, path, digest, outputSchema }) => ({
      definition,
      path,
      digest,
      ...(outputSchema ? { outputSchema } : {}),
    })),
  });
  return 0;
}

export async function runCli(argv: readonly string[], io: CliIO): Promise<number> {
  let args: CliArguments | undefined;
  try {
    args = parseArguments(argv);
    switch (args.command) {
      case "demo": {
        if (!(io.terminal || (process.stdin.isTTY && process.stdout.isTTY)))
          throw new DomainError("invalid_input", "The demo needs an interactive terminal");
        const palette = paletteSchema.parse(args.options.get("palette") ?? "pinata");
        const { withDemoFleet, demoHint } = await import("../viewer/demo.ts");
        const { openViewer } = await import("../viewer/main.ts");
        await withDemoFleet((source) =>
          openViewer({
            source,
            tutorial: demoHint,
            terminal: io.terminal,
            signal: io.signal,
            ui: { palette },
          }),
        );
        return 0;
      }
      case "config":
      case "doctor": {
        const { inspectLocal, formatInspection } = await import("./diagnostics.ts");
        const inspection = await inspectLocal(args);
        if (args.flags.has("json")) output(args, io, inspection);
        else io.out(formatInspection(inspection) + "\n");
        return 0;
      }
      case "runs": {
        const { list } = await listedRuns(args);
        if (args.flags.has("json")) output(args, io, list);
        else io.out(describeRuns(list));
        return 0;
      }
      case "help":
        io.out(`${usage}\n`);
        return 0;
      case "schema":
      case "tools":
      case "agents":
        return await discovery(args, io);
      default:
        return await surfaceCommand(args, io);
    }
  } catch (error) {
    return reportError(error, io, args);
  }
}

export function reportError(error: unknown, io: CliIO, args?: CliArguments): number {
  const detail =
    error instanceof SyntaxError
      ? { code: "invalid_input", message: "Input is not valid JSON" }
      : surfaceError(error);
  if (args?.flags.has("json")) output(args, io, { status: "error", error: detail });
  else io.error(`pinata: ${detail.message.split("\n").map(safeLabel).join("\n  ")}\n`);
  return 2;
}
