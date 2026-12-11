import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DomainError } from "../contracts/common.ts";
import { configSchema, type Config } from "../contracts/config.ts";
import { isMissing } from "../storage/io.ts";

export async function readConfigFile(path: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    // Preserve omission during layering; defaults are applied after precedence.
    const parsed = configSchema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new DomainError(
        "invalid_input",
        `${path}: ${issue.path.join(".")}: ${issue.message}`,
        issue.path.join("."),
      );
    }
    return value;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("invalid_input", `${path}: configuration is not valid JSON`);
  }
}

export async function readConfigLayers(
  workspace: string,
  agentDir: string,
): Promise<{
  personal?: unknown;
  project?: unknown;
}> {
  const [personal, project] = await Promise.all([
    readConfigFile(join(agentDir, "pinata.json")),
    readConfigFile(join(workspace, ".pi", "pinata.json")),
  ]);
  return { personal, project };
}

export const entryMergeFields = ["models", "fallbacks", "toolProviders"] as const;

export function resolveConfig(layers: readonly unknown[]): Config {
  let merged: Record<string, unknown> = {};
  for (const layer of layers) {
    if (layer === undefined) continue;
    if (!layer || typeof layer !== "object" || Array.isArray(layer))
      throw new DomainError("invalid_input", "Configuration layer must be an object", "config");
    const parsed = configSchema.safeParse(layer);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new DomainError(
        "invalid_input",
        `Configuration ${issue.path.join(".")}: ${issue.message}`,
        issue.path.join(".") || "config",
      );
    }
    const supplied = Object.fromEntries(
      Object.keys(layer).map((key) => [key, parsed.data[key as keyof Config]]),
    );
    const previous = merged;
    merged = { ...merged, ...supplied };
    for (const name of entryMergeFields)
      if (Object.hasOwn(layer, name))
        merged[name] = { ...(previous[name] as object | undefined), ...parsed.data[name] };
  }
  return configSchema.parse(merged);
}

export const webToolNames: readonly string[] = [
  "web_enable",
  "web_search",
  "fetch_content",
  "get_search_content",
];

export function configuredProviders(config: Config): [string, Config["toolProviders"][string]][] {
  const providers = Object.entries(config.toolProviders);
  if (config.webExtension)
    providers.push(["webExtension", { extension: config.webExtension, tools: [...webToolNames] }]);
  return providers;
}
