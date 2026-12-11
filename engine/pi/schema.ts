import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import type { z } from "zod";
import { jsonSchema } from "../contracts/json-schema.ts";

// Launch and create share the entire worker and config schema. Send it once
// without introducing references, which some provider dialects reject. Leave
// the original union intact if the two variants ever diverge.
function compactRun(schema: z.core.JSONSchema.JSONSchema): void {
  const command = schema.properties?.command;
  if (typeof command !== "object" || !command.anyOf) return;
  const [launch, create, ...other] = command.anyOf;
  if (!isDeepStrictEqual(launch?.properties?.kind, { type: "string", const: "launch" })) return;
  const variant = (kind: z.core.JSONSchema.JSONSchema) => ({
    ...launch,
    properties: { ...launch.properties, kind },
  });
  if (isDeepStrictEqual(create, variant({ type: "string", const: "create" })))
    command.anyOf = [variant({ type: "string", enum: ["launch", "create"] }), ...other];
}

// The only TypeBox boundary assertion. Pi normalizes transport scalars; callers
// must still parse the resulting value with the original canonical Zod schema.
export function piParameters(schema: z.ZodType, toolName?: string): TSchema {
  const parameters = jsonSchema(schema);
  if (toolName === "pinata_run") compactRun(parameters);
  return parameters as TSchema;
}
