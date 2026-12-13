#!/usr/bin/env node
import { writeSync } from "node:fs";
import { hooks } from "../engine/typescript.mjs";
import { usage } from "../engine/headless/usage.mjs";

async function run(argv, io) {
  // Any additional arguments still need full option validation.
  if (!argv.length || (argv.length === 1 && ["help", "--help"].includes(argv[0]))) {
    try {
      io.out(`${usage}\n`);
      return 0;
    } catch (error) {
      const { reportError } = await import("../engine/headless/main.ts");
      return reportError(error, io);
    }
  }
  const { runCli } = await import("../engine/headless/main.ts");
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
