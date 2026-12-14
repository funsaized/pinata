// Load the full host adapters with the runtime here. Importing them on
// the first open adds a separate synchronous pause before the SDK.
import "./host/open.ts";

// Importing the public API doesn't require Pi. Opening a host loads the SDK.
export { openHost, type Host, type HostOptions } from "./host/index.ts";
export { defineAgent, type AgentDefinitionInput, type DefinedAgent } from "./definitions/typed.ts";
export { Runtime, type RuntimeOptions } from "./runtime/index.ts";
export { bindRuntime, type RuntimeSource } from "./sources/runtime.ts";
export { ToolPages, toolContentBytes } from "./sources/pages.ts";
export { openSavedSource } from "./sources/saved.ts";
export { exportSchemas, parseSchema, schemaRegistry } from "./contracts/schemas.ts";
export type {
  AssignmentRef,
  CallerAuthority,
  CommandEnvelope,
  CommandReceipt,
  RuntimeEvent,
  SurfaceCall,
  SurfaceReply,
} from "./contracts/index.ts";
