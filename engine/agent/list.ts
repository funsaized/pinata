import { constants, type Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createLsToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  type AgentToolResult,
  type LsToolDetails,
} from "@earendil-works/pi-coding-agent";
import { writePathSyntaxError } from "./guard.ts";

type Listing = AgentToolResult<LsToolDetails | undefined>;
const rowsPerTurn = 256;

function formatListing(lines: string[], limit?: number): Listing {
  const details: LsToolDetails = {};
  const notices: string[] = [];
  if (limit !== undefined) {
    details.entryLimitReached = limit;
    notices.push(`${limit} entries limit reached. Use limit=${limit * 2} for more`);
  }
  const text = lines.join("\n");
  if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES) {
    details.truncation = truncateHead(text, { maxLines: Number.MAX_SAFE_INTEGER });
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (!notices.length) return { content: [{ type: "text", text }], details: undefined };
  const content = details.truncation?.content ?? text;
  return { content: [{ type: "text", text: `${content}\n\n[${notices.join(". ")}]` }], details };
}

async function listDirectory(
  directory: string,
  limit: number,
  signal?: AbortSignal,
): Promise<Listing | undefined> {
  let entries: Dirent[];
  try {
    // A readable directory may deny traversal. Let Pi handle that case,
    // including a filesystem that can't supply all the entry types.
    await access(directory, constants.X_OK);
    if (signal?.aborted) return;
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  if (!entries.length) return;
  // Keep directory decoding, sorting and formatting out of the same
  // burst when several workers are listing large directories.
  if (entries.length >= rowsPerTurn) await setImmediate();
  if (signal?.aborted) return;
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const lines: string[] = [];
  let index = 0;
  for (; index < entries.length && lines.length < limit; index++) {
    if (entries.length >= rowsPerTurn && index % rowsPerTurn === 0) await setImmediate();
    if (signal?.aborted) return;
    const entry = entries[index];
    let isDirectory = entry.isDirectory();
    // Pi follows links, skips failed stats and uses the decoded name
    // even when the filesystem name wasn't valid UTF-8.
    if (entry.isSymbolicLink() || entry.name.includes("\ufffd")) {
      try {
        isDirectory = (await stat(join(directory, entry.name))).isDirectory();
      } catch {
        continue;
      }
    }
    lines.push(isDirectory ? entry.name + "/" : entry.name);
  }
  if (lines.length >= rowsPerTurn) await setImmediate();
  if (signal?.aborted || !lines.length) return;
  return formatListing(lines, index < entries.length ? limit : undefined);
}

export function listTool(cwd: string): ReturnType<typeof createLsToolDefinition> {
  const tool = createLsToolDefinition(cwd);
  return {
    ...tool,
    async execute(...args) {
      const [, input, signal, , context] = args;
      const path = input.path || ".";
      const root = context?.cwd || cwd;
      const limit = input.limit ?? 500;
      // Pi versions differ in how they round fractional entry limits.
      if (
        !Number.isSafeInteger(limit) ||
        limit <= 16 ||
        signal?.aborted ||
        !isAbsolute(root) ||
        writePathSyntaxError(path)
      )
        return tool.execute(...args);

      // Match Pi's prompt rejection even during a pending filesystem call.
      const listing = listDirectory(resolve(root, path), limit, signal);
      if (!signal) return (await listing) ?? tool.execute(...args);
      let abort: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(new Error("Operation aborted"));
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        return (await Promise.race([listing, cancelled])) ?? tool.execute(...args);
      } finally {
        if (abort) signal.removeEventListener("abort", abort);
      }
    },
  };
}
