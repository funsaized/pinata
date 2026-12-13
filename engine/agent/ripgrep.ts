import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type SearchRequest = { args: string[]; limit: number; textLimit?: number };
export type SearchMatches = {
  count: number;
  lines: { path: string; line: number; text: string }[];
};

export type SearchReply = { id: number; result?: SearchMatches; error?: string };
export type SearchDispatch = { id: number; request?: SearchRequest };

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

// Linux only. Arm the parent-death signal, then check that the parent
// survived until it was armed. Neither process signals a remembered PID.
export function guarded(command: string, args: string[]): string[] {
  return [
    "--pdeathsig",
    "KILL",
    "--",
    "/usr/bin/env",
    `--chdir=/proc/${process.pid}/cwd`,
    "--",
    command,
    ...args,
  ];
}

export async function runSearch(
  request: SearchRequest,
  signal?: AbortSignal,
  options?: { supervised: boolean },
): Promise<SearchMatches | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const { args, limit, textLimit } = request;
  const supervised = options?.supervised;
  const child = spawn(
    supervised ? "/usr/bin/setpriv" : "rg",
    supervised ? guarded("rg", args) : args,
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const reader = createInterface({ input: child.stdout });
  const found: SearchMatches = { count: 0, lines: [] };
  let stderr = "";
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
      if (found.count >= limit || !line.trim()) return;
      const match = matchData(line);
      if (!match) return;
      if (++found.count >= limit) stop();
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
      const text = lines.text.replaceAll("\r", "").replace(/\n$/, "");
      found.lines.push({
        path: path.text,
        line: match.line_number,
        text: text.slice(0, textLimit),
      });
    });
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    if (signal?.aborted) throw new Error("Operation aborted");
    if ((failed && !child.pid) || (supervised && (code === 126 || code === 127))) return;
    if (failed) throw new Error(`Failed to run ripgrep: ${failed.message}`, { cause: failed });
    if (found.count < limit && code !== 0 && code !== 1)
      throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
    return fallback ? undefined : found;
  } finally {
    reader.close();
    signal?.removeEventListener("abort", stop);
  }
}
