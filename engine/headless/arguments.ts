import { DomainError } from "../contracts/common.ts";

const booleanOptions = new Set(["json", "help", "human", "latest"]);
const valueOptions = new Set([
  "workspace",
  "agent-dir",
  "definitions",
  "bootstrap",
  "cursor",
  "since",
  "palette",
]);
const removedCommands = new Set([
  "run",
  "serve",
  "attach",
  "request",
  "execute",
  "wait",
  "recover",
  "background",
  "steer",
  "follow-up",
  "continue",
  "cancel",
  "apply",
  "rollback",
  "reconcile",
]);
const savedCommands = new Set([
  "view",
  "status",
  "logs",
  "query",
  "result",
  "conversation",
  "changes",
]);

export type CliArguments = {
  command: string;
  positional: string[];
  flags: Set<string>;
  options: Map<string, string>;
  definitions: string[];
};

export function parseArguments(argv: readonly string[]): CliArguments {
  const result: CliArguments = {
    command: "help",
    positional: [],
    flags: new Set(),
    options: new Map(),
    definitions: [],
  };
  let commandFound = false;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === "--") {
      result.positional.push(...argv.slice(index + 1));
      break;
    }
    if (!value.startsWith("--")) {
      if (!commandFound) {
        result.command = value;
        commandFound = true;
      } else result.positional.push(value);
      continue;
    }
    const option = value.slice(2);
    if (booleanOptions.has(option)) {
      if (result.flags.has(option))
        throw new DomainError("invalid_input", `Use --${option} only once`);
      result.flags.add(option);
      continue;
    }
    if (!valueOptions.has(option))
      throw new DomainError("invalid_input", `Unknown option ${value}`);
    const supplied = argv[++index];
    if (!supplied || supplied.startsWith("--"))
      throw new DomainError("invalid_input", `${value} requires a value`);
    if (option === "definitions") result.definitions.push(supplied);
    else {
      if (result.options.has(option))
        throw new DomainError("invalid_input", `Use ${value} only once`);
      result.options.set(option, supplied);
    }
  }
  if (result.flags.has("help")) result.command = "help";
  if (removedCommands.has(result.command))
    throw new DomainError(
      "unsupported",
      `${result.command} was removed. Operate fleets through Pi tools, pi.events RPC, or an embedded host; use view/status to inspect saved runs.`,
    );
  if (
    !["help", "demo", "schema", "tools", "agents", "runs", "doctor", "config"].includes(
      result.command,
    ) &&
    !savedCommands.has(result.command)
  )
    throw new DomainError("invalid_input", `Unknown command ${result.command}`);
  if (result.command !== "help") validateOptions(result);
  return result;
}

function validateOptions(args: CliArguments): void {
  const { command, positional, flags, options, definitions } = args;
  if (flags.has("human") && flags.has("json"))
    throw new DomainError("invalid_input", "Choose either --human or --json");
  if (flags.has("human") && ["demo", "view", "query", "schema", "tools"].includes(command))
    throw new DomainError("invalid_input", `${command} does not support --human`);
  if (flags.has("latest")) {
    if (!["view", "status"].includes(command))
      throw new DomainError("invalid_input", "--latest requires status or view");
    if (positional.length)
      throw new DomainError("invalid_input", "Choose either a run directory or --latest");
  }
  if (["demo", "view"].includes(command) && flags.has("json"))
    throw new DomainError(
      "invalid_input",
      `${command} requires an interactive terminal. Use status --json for saved data.`,
    );
  if (command === "config" && positional[0] !== "explain")
    throw new DomainError("invalid_input", "Use pinata config explain");
  const max: Record<string, number> = {
    tools: 0,
    schema: 1,
    demo: 0,
    query: 2,
    runs: 0,
    doctor: 0,
    config: 1,
    status: 1,
    view: 1,
    logs: 1,
    result: 3,
    conversation: 3,
    changes: 3,
    agents: positional[0] === "show" ? 2 : 1,
  };
  if (positional.length > max[command])
    throw new DomainError("invalid_input", `Too many arguments for ${command}. See pinata help.`);
  if ((definitions.length || options.has("bootstrap")) && command !== "agents")
    throw new DomainError("invalid_input", "--definitions and --bootstrap are for agents only");
  if (
    options.has("workspace") &&
    !flags.has("latest") &&
    !["runs", "doctor", "config", "agents"].includes(command)
  )
    throw new DomainError(
      "invalid_input",
      "Use --workspace with runs, --latest, doctor, config explain or agents",
    );
  for (const [option, supported] of Object.entries({
    "agent-dir": ["agents", "doctor", "config"],
    palette: ["view", "demo"],
    since: ["logs"],
    cursor: ["conversation"],
  }))
    if (options.has(option) && !supported.includes(command))
      throw new DomainError("invalid_input", `--${option} requires ${supported.join(" or ")}`);
}

export function requireArgument(args: CliArguments, index: number, name: string): string {
  const value = args.positional[index];
  if (!value) throw new DomainError("invalid_input", `${args.command} requires ${name}`);
  return value;
}

export const usage = `Usage:
  pinata demo [--palette name]                     steer an offline practice fleet
  pinata runs [--workspace path]                   list project run directories
  pinata view <run-directory>|--latest [--palette name]
  pinata status <run-directory>|--latest           inspect retained state
  pinata logs <run-directory> [--since revision]   inspect retained events
  pinata result|conversation|changes <run-directory> <worker> [assignment]
  pinata query <run-directory> <query.json|->      query retained data
  pinata doctor                                    check local prerequisites
  pinata config explain                            trace local settings to their source
  pinata agents [list|show <name>|validate]        discover agent definitions
  pinata schema [name] --json                      generated canonical JSON Schema
  pinata tools --json                              discover tool schemas

Examples:
  pinata runs --workspace .
  pinata status --latest --human
  pinata view --latest --workspace .
  pinata logs RUN_DIR --since 5 --human
  pinata result RUN_DIR scout 1 --human
  pinata conversation RUN_DIR scout 1 --human
  pinata changes RUN_DIR builder --human
  pinata agents list --human
  pinata agents show reviewer --human
  pinata agents validate --definitions ./agents --human
  pinata doctor --workspace .
  pinata config explain --agent-dir ~/.pi/agent --json

Use --human for summaries as shown above or --json for canonical JSON.
runs, doctor and config explain default to human output. Other reads default to
formatted JSON, including when redirected. Conversation accepts --cursor.
Use --workspace for project discovery or --latest. Agents, doctor and config
explain accept --workspace and --agent-dir. Only agents accepts repeatable
--definitions and an explicit trusted --bootstrap module.
Operate fleets through Pi tools, pi.events RPC or an embedded host. Recovery
and application require an owning runtime.
Exit codes: 0 observed, 1 failed or uncertain application, 2 invalid or rejected request.
Execution completion does not certify correctness.`;
