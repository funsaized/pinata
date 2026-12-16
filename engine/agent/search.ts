import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import {
  createGrepToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  getAgentDir,
  truncateHead,
  truncateLine,
  VERSION,
  type AgentToolResult,
  type GrepToolDetails,
  type GrepToolInput,
} from "@earendil-works/pi-coding-agent";
import { writePathSyntaxError } from "./guard.ts";
import { runSearch, type SearchMatch } from "./ripgrep.ts";
import type { SearchScope } from "./search-host.ts";

const agent = getAgentDir();
const localSearch = join(agent, "bin", "rg");
// Pi 1.5.1 rooted directory searches at the requested path and began
// requiring an extra match before reporting a limit.
const [major, minor, patch] = VERSION.split(".").map(Number);
const legacy = minor < 5 || (minor === 5 && patch === 0);
// Keep one extra character so Pi's own formatter can distinguish a
// long line. If a future peer displays more, retain the entire line.
const textLimit = truncateLine(" ".repeat(501)).wasTruncated ? 501 : undefined;
type SearchResult = AgentToolResult<GrepToolDetails | undefined>;

// Pi checks a PATH installation with a synchronous child process on every call.
// Try the actual search directly. Pi still owns installation, custom binaries,
// path aliases and searches that need to read context from individual files.
export function searchTool(
  cwd: string,
  scope?: SearchScope,
): ReturnType<typeof createGrepToolDefinition> {
  const tool = createGrepToolDefinition(cwd);
  return {
    ...tool,
    async execute(...args) {
      const [, input, signal, , context] = args;
      const path = input.path || ".";
      if (
        major !== 1 ||
        process.platform === "win32" ||
        (input.context ?? 0) > 0 ||
        input.pattern.includes("\0") ||
        input.glob?.includes("\0") ||
        (minor < 4 && process.env.RIPGREP_CONFIG_PATH) ||
        writePathSyntaxError(path) ||
        agent !== getAgentDir() ||
        existsSync(localSearch)
      )
        return tool.execute(...args);
      const root = resolve(context?.cwd || cwd, path);
      const result = await search(root, input, signal, scope);
      return result ?? tool.execute(...args);
    },
  };
}

function searchArgs(root: string, input: GrepToolInput): string[] {
  const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
  if (input.ignoreCase) args.push("--ignore-case");
  if (input.literal) args.push("--fixed-strings");
  if (input.glob)
    args.push("--glob", legacy ? input.glob : input.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
  args.push("--", input.pattern, root);
  return args;
}

async function search(
  root: string,
  input: GrepToolInput,
  signal: AbortSignal | undefined,
  scope?: SearchScope,
): Promise<SearchResult | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const directory = await stat(root).then(
    (file) => file.isDirectory(),
    () => undefined,
  );
  if (directory === undefined) return;
  if (signal?.aborted) throw new Error("Operation aborted");
  const requested = input.limit ?? 100;
  const limit = Math.max(1, legacy ? requested : Math.floor(requested));
  const cwd = !legacy && directory ? root : undefined;
  const request = { args: searchArgs(cwd ? "." : root, input), limit, textLimit, legacy, cwd };
  const streaming = limit > 1000 || !Number.isFinite(limit);
  const output = searchOutput(root, directory, streaming);
  const onMatch = streaming ? output.add : undefined;
  const found = await (scope
    ? scope.run(request, signal, onMatch)
    : runSearch(request, signal, { onMatch }));
  if (!found) return;
  if (!found.count)
    return { content: [{ type: "text", text: "No matches found" }], details: undefined };
  for (const match of found.lines) output.add(match);
  const clipped = legacy ? found.count >= limit : found.count > limit;
  return output.result(clipped ? limit : undefined);
}

function searchOutput(root: string, directory: boolean, streaming: boolean) {
  const rows: string[] = [];
  let previous: string | undefined;
  let display = "";
  let nameBytes = 0;
  let nameLines = 1;
  let long = false;
  let totalBytes = -1;
  let totalLines = 0;

  function add(match: SearchMatch) {
    if (previous !== match.path) {
      previous = match.path;
      const path = !legacy && directory ? resolve(root, match.path) : match.path;
      const name = directory ? relative(root, path) : "";
      display = name && !name.startsWith("..") ? name.replaceAll("\\", "/") : basename(match.path);
      if (streaming) {
        nameBytes = Buffer.byteLength(display);
        nameLines = legacy ? display.split("\n").length : 1;
      }
    }
    const text = truncateLine(match.text);
    long ||= text.wasTruncated;
    // Keep the first row that overflows so Pi decides exactly where to
    // truncate. Count both colons, the space and one LF per row except the last.
    if (totalBytes <= DEFAULT_MAX_BYTES) rows.push(`${display}:${match.line}: ${text.text}`);
    if (!streaming) return;
    totalBytes += nameBytes + String(match.line).length + 4 + Buffer.byteLength(text.text);
    totalLines += nameLines;
  }

  function result(limit?: number): SearchResult {
    const truncated = truncateHead(rows.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
    if (streaming) {
      truncated.totalLines = totalLines;
      truncated.totalBytes = totalBytes;
    } else if (!legacy) truncated.totalLines = rows.length;
    return format(truncated, limit, long);
  }

  return { add, result };
}

function format(
  truncated: ReturnType<typeof truncateHead>,
  limit: number | undefined,
  long: boolean,
): SearchResult {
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
