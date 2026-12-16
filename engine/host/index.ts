import type { Host, HostOptions } from "./open.ts";

export type { Host, HostOptions } from "./open.ts";
export { defineAgent, type AgentDefinitionInput, type DefinedAgent } from "../definitions/typed.ts";
export { builtinTools } from "./tools.ts";

// A definition may itself be part of a bootstrap module. Load the runtime
// and platform adapters only when the caller opens a host.
export async function openHost(options: HostOptions): Promise<Host> {
  const { bindHost } = await import("./open.ts");
  return bindHost(options);
}
