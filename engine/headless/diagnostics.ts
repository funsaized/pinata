import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { insideHerdr } from "../backends/herdr-control.ts";
import { supervisionCapability } from "../backends/supervision/index.ts";
import { DomainError, configLayerSchema, type Config } from "../contracts/index.ts";
import {
  configuredProviders,
  entryMergeFields,
  readConfigLayers,
  resolveConfig,
} from "../definitions/config.ts";
import { builtinTools } from "../host/tools.ts";
import { safeLabel, safePreview } from "../sources/preview.ts";
import { discoverWorkspaceStore } from "../workspace/location.ts";
import { canonicalWorkspace } from "../workspace/paths.ts";
import type { CliArguments } from "./arguments.ts";

type Check = { name: string; status: "ok" | "info" | "warning"; detail: string };
type Setting = { field: string; source: "personal" | "project" | "default"; value: unknown };
type Inspection =
  | { checks: Check[] }
  | { settings: Setting[]; host: "unavailable"; run: "unavailable" };

async function peerPresent(name: string): Promise<boolean> {
  try {
    return (await stat(new URL(import.meta.resolve(name)))).isFile();
  } catch {
    return false;
  }
}

async function agentDirectory(args: CliArguments): Promise<string> {
  const supplied = args.options.get("agent-dir");
  if (supplied) return resolve(supplied);
  if (await peerPresent("@earendil-works/pi-coding-agent")) {
    const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
    return resolve(getAgentDir());
  }
  // doctor must still work when the optional SDK is absent.
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return resolve(homedir(), ".pi", "agent");
  return resolve(configured.replace(/^~(?=[/\\]|$)/, () => homedir()));
}

function sanitized(value: unknown): unknown {
  if (typeof value === "string") return safeLabel(value);
  if (Array.isArray(value)) return value.map(sanitized);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [safePreview(key), sanitized(item)]),
    );
  return value;
}

function explain(config: Config, layers: Awaited<ReturnType<typeof readConfigLayers>>): Inspection {
  const project = configLayerSchema.parse(layers.project ?? {});
  const personal = configLayerSchema.parse(layers.personal ?? {});
  const settings: Setting[] = [];
  function add(field: string, value: unknown, hasProject: boolean, hasPersonal: boolean) {
    settings.push({
      field: safePreview(field),
      source: hasProject ? "project" : hasPersonal ? "personal" : "default",
      value: field === "setup" && typeof value === "string" ? "[command hidden]" : sanitized(value),
    });
  }
  for (const [field, value] of Object.entries(config)) {
    const group = entryMergeFields.find((name) => name === field);
    if (group && Object.keys(config[group]).length) {
      for (const [name, entry] of Object.entries(config[group]))
        add(
          `${field}.${name}`,
          entry,
          Object.hasOwn(project[group] ?? {}, name),
          Object.hasOwn(personal[group] ?? {}, name),
        );
    } else add(field, value, Object.hasOwn(project, field), Object.hasOwn(personal, field));
  }
  return { settings, host: "unavailable", run: "unavailable" };
}

async function doctor(workspace: string, config: Config): Promise<Inspection> {
  const checks: Check[] = [];
  const [major, minor] = process.versions.node.split(".").map(Number);
  const compatible = major > 22 || (major === 22 && minor >= 19);
  checks.push({
    name: "Host",
    status: compatible ? "ok" : "warning",
    detail: `Node ${process.version} on ${process.platform}/${process.arch}${compatible ? "" : ". Install Node 22.19 or newer."}`,
  });
  for (const peer of ["pi-coding-agent", "pi-ai", "pi-tui"]) {
    const available = await peerPresent("@earendil-works/" + peer);
    checks.push({
      name: peer,
      status: available ? "ok" : "warning",
      detail: available
        ? "Installed"
        : "Missing. Install @earendil-works/pi-coding-agent alongside pi-pinata.",
    });
  }
  const models = Object.keys(config.models).length;
  checks.push({
    name: "Models",
    status: "info",
    detail: `${models} model entries, ${Object.keys(config.fallbacks).length} fallback lists. ${config.models.default ? "Default configured." : "Select a model in Pi or set models.default."} Provider availability and host grants unchecked.`,
  });
  const supervision = supervisionCapability();
  const herdrMissing = config.backend === "herdr-pi" && !insideHerdr();
  checks.push({
    name: "Backend",
    status: !supervision.available || herdrMissing ? "warning" : "info",
    detail: `${config.backend}. ${supervision.reason ?? (herdrMissing ? "Start inside Herdr or change backend." : "Runtime availability unchecked.")}`,
  });
  checks.push({
    name: "Tools",
    status: "info",
    detail: `Built-ins: ${Object.keys(builtinTools).join(", ")}. Run pinata agents validate to check definitions.`,
  });
  const tools = new Set<string>();
  for (const [name, provider] of configuredProviders(config)) {
    const label = "Tool provider " + safePreview(name);
    const duplicate = provider.tools.some((tool) => tools.has(tool));
    for (const tool of provider.tools) tools.add(tool);
    let present = false;
    try {
      present = (await stat(resolve(workspace, provider.extension))).isFile();
    } catch {
      /* Inaccessible provider files are reported below. */
    }
    const details = [
      present
        ? "File present. Contents unchecked."
        : "Check the extension file path and permissions.",
    ];
    if (duplicate) details.push("Remove duplicate tool names across providers.");
    checks.push({
      name: label,
      status: present && !duplicate ? "ok" : "warning",
      detail: details.join(" "),
    });
  }
  const location = await discoverWorkspaceStore(workspace);
  const needsGit = config.workspace === "worktree" && !location.repositoryRoot;
  checks.push({
    name: "Workspace",
    status: needsGit ? "warning" : "ok",
    detail: `${config.workspace}, ${location.repositoryRoot ? "Git project" : "non-Git project"}.${needsGit ? " Select a Git checkout or use shared." : ""}`,
  });
  return { checks };
}

export async function inspectLocal(args: CliArguments): Promise<Inspection> {
  try {
    const workspace = await canonicalWorkspace(args.options.get("workspace") ?? process.cwd());
    const layers = await readConfigLayers(workspace, await agentDirectory(args));
    const config = resolveConfig([layers.personal, layers.project]);
    return args.command === "doctor" ? await doctor(workspace, config) : explain(config, layers);
  } catch (error) {
    if (error instanceof DomainError)
      throw new DomainError(
        error.code,
        safeLabel(error.message),
        error.field && safePreview(error.field),
      );
    throw new DomainError(
      "invalid_input",
      "Cannot read local settings. Check --workspace, --agent-dir and access to pinata.json.",
    );
  }
}

export function formatInspection(inspection: Inspection): string {
  if ("checks" in inspection)
    return inspection.checks
      .map(({ name, status, detail }) => `[${status}] ${name}  ${detail}`)
      .join("\n");
  return [
    "Local settings  (run overrides and host grants unavailable)",
    ...inspection.settings.map(
      ({ field, source, value }) => `${source.padEnd(8)} ${field}  ${JSON.stringify(value)}`,
    ),
  ].join("\n");
}
