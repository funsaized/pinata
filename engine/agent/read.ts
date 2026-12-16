import { constants } from "node:fs";
import { access, open, readFile, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  createReadToolDefinition,
  DEFAULT_MAX_BYTES,
  detectSupportedImageMimeTypeFromFile,
  formatSize,
  truncateHead,
  type AgentToolResult,
  type ReadToolDetails,
  type ReadToolInput,
  type ReadToolOptions,
} from "@earendil-works/pi-coding-agent";
import { writePathSyntaxError } from "./guard.ts";

const blockBytes = 256 * 1024;
type Page = AgentToolResult<ReadToolDetails | undefined>;

// Count the entire file for Pi's notices, but retain only the start of the
// requested range. A final LF creates an addressable empty line in read,
// whereas truncateHead excludes the trailing empty line from its count.
function textPage(input: ReadToolInput) {
  const start = (input.offset ?? 1) - 1;
  const stop = start + (input.limit ?? Infinity);
  let line = 0;
  let prefix = "";
  let totalBytes = 0;
  let firstBytes = 0;
  let onFirstLine = true;
  let endsWithLF = false;

  function accept(block: string) {
    let from = line >= start ? 0 : -1;
    let to = line >= stop ? 0 : block.length;
    for (let i = block.indexOf("\n"); i >= 0; i = block.indexOf("\n", i + 1)) {
      line++;
      if (line === start) from = i + 1;
      if (line === stop) to = i;
    }
    if (from < 0 || to <= from) return;
    const part = block.slice(from, to);
    totalBytes += Buffer.byteLength(part);
    endsWithLF = part.endsWith("\n");
    if (onFirstLine) {
      const end = part.indexOf("\n");
      onFirstLine = end < 0;
      firstBytes += Buffer.byteLength(onFirstLine ? part : part.slice(0, end));
    }
    // Keep enough for Pi to detect overflow even with ASCII and a final LF.
    const room = DEFAULT_MAX_BYTES + 2 - prefix.length;
    if (room > 0) {
      const kept = part.slice(0, room);
      // A short reply can outlive this call in the conversation. Copy slices
      // so one line doesn't keep an entire decoded block alive.
      prefix += kept.length === block.length ? kept : Buffer.from(kept).toString();
    }
  }

  function result(): Page {
    const total = line + 1;
    if (start >= total)
      throw new Error(`Offset ${input.offset} is beyond end of file (${total} lines total)`);
    const end = Math.min(stop, total);
    const truncation = truncateHead(prefix);
    let text = truncation.content;
    if (truncation.truncated) {
      truncation.totalBytes = totalBytes;
      truncation.totalLines = end - start - (endsWithLF ? 1 : 0);
      const limit = formatSize(DEFAULT_MAX_BYTES);
      if (truncation.firstLineExceedsLimit) {
        text = `[Line ${start + 1} is ${formatSize(firstBytes)}, exceeds ${limit} limit. Use bash: sed -n '${start + 1}p' ${input.path} | head -c ${DEFAULT_MAX_BYTES}]`;
      } else {
        const last = start + truncation.outputLines;
        const reason = truncation.truncatedBy === "lines" ? "" : ` (${limit} limit)`;
        text += `\n\n[Showing lines ${start + 1}-${last} of ${total}${reason}. Use offset=${last + 1} to continue.]`;
      }
    } else if (end < total) {
      text += `\n\n[${total - end} more lines in file. Use offset=${end + 1} to continue.]`;
    }
    const details = truncation.truncated ? { truncation } : undefined;
    return { content: [{ type: "text", text }], details, structuredContent: text };
  }
  return { accept, result };
}

async function scan(file: FileHandle, input: ReadToolInput, signal?: AbortSignal) {
  const snapshot = await file.stat();
  // Like readFile, stop at the size of the opened file. Leave unsupported
  // sizes to Pi instead of scanning an arbitrarily large sparse file.
  if (signal?.aborted || !snapshot.isFile() || !snapshot.size || snapshot.size >= 2 ** 31) return;
  const page = textPage(input);
  const decoder = new StringDecoder();
  const size = Math.min(snapshot.size, blockBytes);
  let block: Buffer = Buffer.allocUnsafe(size);
  let remaining = snapshot.size;
  let read = await file.read(block, 0, size, null);
  let spare: Buffer | undefined;
  while (read.bytesRead > 0) {
    if (signal?.aborted) return;
    const bytes = block.subarray(0, read.bytesRead);
    remaining -= read.bytesRead;
    if (!remaining) {
      page.accept(decoder.write(bytes));
      break;
    }
    // Read at most one block ahead. Drain it even on a decoding error.
    spare ??= Buffer.allocUnsafe(size);
    const next = file.read(spare, 0, Math.min(remaining, size), null);
    try {
      page.accept(decoder.write(bytes));
    } finally {
      read = await next;
    }
    const previous = block;
    block = spare;
    spare = previous;
  }
  if (signal?.aborted) return;
  page.accept(decoder.end());
  return page.result();
}

async function readText(path: string, input: ReadToolInput, signal?: AbortSignal) {
  // Pi also tries alternate spellings of missing paths. Keep its resolution,
  // image handling and reads of non-regular files intact.
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || !info.size || signal?.aborted) return;
  await access(path, constants.R_OK);
  if (signal?.aborted || (await detectSupportedImageMimeTypeFromFile(path))) return;
  if (signal?.aborted) return;
  if (info.size < blockBytes) {
    const raw = await readFile(path);
    if (signal?.aborted) return;
    const page = textPage(input);
    page.accept(raw.toString("utf8"));
    return page.result();
  }
  const file = await open(path, "r");
  try {
    if (!signal?.aborted) return await scan(file, input, signal);
  } finally {
    await file.close();
  }
}

export function readTool(
  cwd: string,
  options?: Pick<ReadToolOptions, "autoResizeImages" | "resizeOptions">,
): ReturnType<typeof createReadToolDefinition> {
  const tool = createReadToolDefinition(cwd, options);
  return {
    ...tool,
    async execute(...args) {
      const [, input, signal, , context] = args;
      const root = context?.cwd || cwd;
      const { offset = 1, limit = 1 } = input;
      if (
        signal?.aborted ||
        !isAbsolute(root) ||
        writePathSyntaxError(input.path) ||
        !Number.isSafeInteger(offset) ||
        offset <= 0 ||
        !Number.isSafeInteger(limit) ||
        limit <= 0
      )
        return tool.execute(...args);
      const page = await readText(resolve(root, input.path), input, signal);
      if (signal?.aborted) throw new Error("Operation aborted");
      return page ?? tool.execute(...args);
    },
  };
}
