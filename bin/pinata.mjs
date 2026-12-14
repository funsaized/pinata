#!/usr/bin/env node
import { writeSync } from "node:fs";
import { usage } from "../engine/headless/usage.mjs";

let hooks;
async function cli() {
  ({ hooks } = await import("../engine/typescript.mjs"));
  return import("../engine/headless/main.ts");
}

async function run(argv, io) {
  let text;
  if (!argv.length || (argv.length === 1 && ["help", "--help"].includes(argv[0]))) {
    text = usage + "\n";
  } else if (argv[0] === "schema" || argv[0] === "tools") {
    const { preparedDiscovery } = await import("../engine/headless/prepared.mjs");
    text = preparedDiscovery(argv);
  }
  if (text !== undefined) {
    try {
      io.out(text);
      return 0;
    } catch (error) {
      const { reportError } = await cli();
      const { parseArguments } = await import("../engine/headless/arguments.ts");
      return reportError(error, io, parseArguments(argv));
    }
  }
  const { runCli } = await cli();
  return runCli(argv, io);
}

const controller = new AbortController();
const interrupt = () => controller.abort(new Error("CLI interrupted"));
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  process.exitCode = await run(process.argv.slice(2), {
    out: (text) => writeSync(1, text),
    error: (text) => writeSync(2, text),
    signal: controller.signal,
    async input() {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
  });
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
  hooks?.deregister();
}
