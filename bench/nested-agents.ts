import { z } from "zod";
import { defineAgent } from "../engine/definitions/typed.ts";

export const agents = [
  defineAgent({
    name: "lead",
    handoffDescription: "Coordinate the inspection.",
    instructions:
      "Record the scope in memory. Ask inspectors for independent findings and summarize.",
    handoffs: ["inspect"],
    tools: ["read"],
    pinata: {
      inheritContext: "parent",
      memory: { scope: "worker", access: "write" },
      delegation: { maxDepth: 1 },
    },
    outputType: z.strictObject({ children: z.number().int(), blocked: z.boolean() }),
  }),
  defineAgent({
    name: "inspect",
    handoffDescription: "Inspect one module.",
    instructions: "Report the requested module index and the observed value.",
    tools: ["read"],
    outputType: z.strictObject({ index: z.number().int(), value: z.string() }),
  }),
];
