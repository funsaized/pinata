import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  createGrepToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  getAgentDir,
  truncateHead,
  truncateLine,
  type AgentToolResult,
  type GrepToolDetails,
  type GrepToolInput,
} from "@earendil-works/pi-coding-agent";
import { writePathSyntaxError } from "./guard.ts";

const agent = getAgentDir();
const localSearch = join(agent, "bin", "rg");
type SearchResult = AgentToolResult<GrepToolDetails | undefined>;

// Pi checks a PATH installation with a synchronous child process on every call.
// Try the actual search directly. Pi still owns installation, custom binaries,
// path aliases and searches that need to read context from individual files.
export function searchTool(cwd: string): ReturnType<typeof createGrepToolDefinition> {
  const tool = createGrepToolDefinition(cwd);
  return {
    ...tool,
    async execute(...args) {
      const [, input, signal, , context] = args;
      const path = input.path || ".";
      if (
        process.platform === "win32" ||
        (input.context ?? 0) > 0 ||
        writePathSyntaxError(path) ||
        agent !== getAgentDir() ||
        existsSync(localSearch)
      )
        return tool.execute(...args);
      const root = resolve(context?.cwd || cwd, path);
      const result = await search(root, input, signal);
      return result ?? tool.execute(...args);
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function matchData(line: string): Record<string, unknown> | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    // Ignore non-JSON diagnostics, as Pi does.
    return;
  }
  if (isObject(event) && event.type === "match" && isObject(event.data)) return event.data;
}

function searchArgs(root: string, input: GrepToolInput): string[] {
  const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
  if (input.ignoreCase) args.push("--ignore-case");
  if (input.literal) args.push("--fixed-strings");
  if (input.glob) args.push("--glob", input.glob);
  args.push("--", input.pattern, root);
  return args;
}

async function search(
  root: string,
  input: GrepToolInput,
  signal: AbortSignal | undefined,
): Promise<SearchResult | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const directory = await stat(root).then(
    (file) => file.isDirectory(),
    () => undefined,
  );
  if (directory === undefined) return;
  if (signal?.aborted) throw new Error("Operation aborted");
  const limit = Math.max(1, input.limit ?? 100);
  const child = spawn("rg", searchArgs(root, input), { stdio: ["ignore", "pipe", "pipe"] });
  const reader = createInterface({ input: child.stdout });
  const rows: string[] = [];
  let stderr = "";
  let count = 0;
  let long = false;
  let fallback = false;
  let failed: Error | undefined;
  const stop = () => {
    if (!child.killed) child.kill("SIGKILL");
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      failed = error;
    });
    reader.on("line", (line) => {
      if (count >= limit || !line.trim()) return;
      const match = matchData(line);
      if (!match) return;
      count++;
      if (count >= limit) stop();
      const { path, lines } = match;
      if (
        !isObject(path) ||
        typeof path.text !== "string" ||
        !path.text ||
        typeof match.line_number !== "number"
      )
        return;
      if (!isObject(lines) || typeof lines.text !== "string") {
        // Binary matches require Pi's file reader even with no surrounding lines.
        fallback = true;
        return;
      }
      const name = directory ? relative(root, path.text) : "";
      const display =
        name && !name.startsWith("..") ? name.replaceAll("\\", "/") : basename(path.text);
      const text = truncateLine(lines.text.replaceAll("\r", "").replace(/\n$/, ""));
      long ||= text.wasTruncated;
      rows.push(`${display}:${match.line_number}: ${text.text}`);
    });
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    if (signal?.aborted) throw new Error("Operation aborted");
    if (failed && !child.pid) return;
    if (failed) throw new Error(`Failed to run ripgrep: ${failed.message}`, { cause: failed });
    if (count < limit && code !== 0 && code !== 1)
      throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
    if (fallback) return;
    if (!count)
      return { content: [{ type: "text", text: "No matches found" }], details: undefined };
    return format(rows, count >= limit ? limit : undefined, long);
  } finally {
    reader.close();
    signal?.removeEventListener("abort", stop);
  }
}

function format(rows: string[], limit: number | undefined, long: boolean): SearchResult {
  const truncated = truncateHead(rows.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  const details: GrepToolDetails = {};
  const notices: string[] = [];
  if (limit !== undefined) {
    details.matchLimitReached = limit;
    notices.push(
      `${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`,
    );
  }
  if (truncated.truncated) {
    details.truncation = truncated;
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (long) {
    details.linesTruncated = true;
    notices.push("Some lines truncated to 500 chars. Use read tool to see full lines");
  }
  const text = truncated.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "");
  return { content: [{ type: "text", text }], details: notices.length ? details : undefined };
}
