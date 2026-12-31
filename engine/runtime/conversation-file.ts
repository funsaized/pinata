import { z } from "zod";
import type { ArtifactPort } from "../contracts/backend.ts";
import {
  assignmentKey,
  assignmentRefSchema,
  DomainError,
  type ArtifactRef,
  type AssignmentRef,
} from "../contracts/common.ts";
import type { ConversationQueryResult } from "../contracts/runtime.ts";
import { fileVerifier } from "../storage/artifact-reader.ts";
import { isPlainEntry, piEntryLink, readConversationBytes } from "../storage/conversation.ts";
import { finishReplay } from "../storage/replay.ts";

export type ConversationSnapshot = {
  source: "assignment" | "checkpoint";
  artifact: ArtifactRef;
  partial?: true;
  checkpoint?: { id: string; branch: string };
};
export const pageSize = 100;
type Reader = Pick<ArtifactPort, "read">;
type Pending = {
  read: Reader["read"];
  start: number;
  end: number;
  result: Promise<Buffer>;
};
type Request = ConversationSnapshot & { ref: AssignmentRef; offset: number };
type Entries = ConversationQueryResult["entries"];
type PageIndex = {
  kind: "indexed";
  bytes: number;
  length: number;
  starts: Uint32Array;
  pending?: Pending;
  input?: Buffer;
};
export type ConversationFile = PageIndex | { kind: "entries"; entries: Entries; bytes: number };

const jsonValueSchema = z.json();
export const transcriptSchema = z.looseObject({
  schemaVersion: z.literal(1),
  ref: assignmentRefSchema,
  entries: z.array(jsonValueSchema),
});
const headerSchema = z.looseObject({ type: z.literal("session"), id: z.string().min(1) });

function checkLink(value: unknown, ids: Set<string>): void {
  const { id, parentId } = piEntryLink(value);
  if (ids.has(id) || (parentId !== null && !ids.has(parentId)))
    throw new DomainError("context_unavailable", "Saved conversation has a broken entry chain");
  ids.add(id);
}

export function checkTranscript(
  transcript: { ref: AssignmentRef; [key: string]: unknown },
  ref: AssignmentRef,
  checkpoint?: ConversationSnapshot["checkpoint"],
): void {
  if (assignmentKey(transcript.ref) !== assignmentKey(ref))
    throw new DomainError("context_unavailable", "Saved transcript belongs to another assignment");
  if (
    checkpoint &&
    (transcript.session !== checkpoint.id || transcript.throughEntry !== checkpoint.branch)
  )
    throw new DomainError("context_unavailable", "Saved transcript does not match its checkpoint");
}

// Keep the original parser for small files, unusual envelopes and error reporting.
function readWhole(bytes: Buffer, request: Request): Entries {
  const text = bytes.toString("utf8");
  if (request.source === "assignment") {
    const transcript = transcriptSchema.parse(JSON.parse(text));
    checkTranscript(transcript, request.ref, request.checkpoint);
    return transcript.entries;
  }
  if (!text.endsWith("\n"))
    throw new DomainError("context_unavailable", "Saved conversation has an incomplete record");
  const lines = text.slice(0, -1).split("\n");
  const header = headerSchema.parse(JSON.parse(lines[0]));
  const ids = new Set<string>();
  const entries = lines.slice(1).map((line) => {
    const value: unknown = JSON.parse(line);
    checkLink(value, ids);
    return entry(value);
  });
  checkCheckpoint(request, header.id, ids);
  return entries;
}

function checkCheckpoint(request: Request, id: string, ids: Set<string>): void {
  if (request.checkpoint && (id !== request.checkpoint.id || !ids.has(request.checkpoint.branch)))
    throw new DomainError(
      "context_unavailable",
      "Saved conversation does not contain its checkpoint branch",
    );
}

function* checkpointPages(bytes: Buffer): Generator<void, number[] | undefined> {
  const start = bytes.indexOf(10) + 1;
  if (!start || bytes.at(-1) !== 10) return;
  const starts = [start];
  let offset = start;
  while (offset < bytes.length) {
    for (let i = 0; i < pageSize && offset < bytes.length; i++)
      offset = bytes.indexOf(10, offset) + 1;
    starts.push(offset);
    yield;
  }
  return starts;
}

// Locate candidate page boundaries in the original UTF-8 bytes. Only
// JSON.parse can accept the envelope and the contents of every page.
function* assignmentPages(bytes: Buffer, request: Request): Generator<void, number[] | undefined> {
  const match = /"entries"[ \t\r\n]*:[ \t\r\n]*\[/.exec(bytes.toString("latin1", 0, 8192));
  if (!match) return;
  const start = match.index + match[0].length;
  const starts = [start];
  let from = start;
  let depth = 0;
  let quoted = false;
  let count = 0;
  for (let i = start; i < bytes.length; i++) {
    if (i - from >= 256 * 1024) {
      from = i;
      yield;
    }
    if (quoted) {
      i = bytes.indexOf(34, i);
      if (i < 0) return;
      // An odd number of preceding backslashes escapes this quote.
      let before = i - 1;
      while (bytes[before] === 92) before--;
      quoted = (i - 1 - before) % 2 === 1;
      continue;
    }
    const ch = bytes[i];
    if (ch === 34) quoted = true;
    else if (ch === 91 || ch === 123) depth++;
    else if (ch === 93 || ch === 125) {
      if (depth) {
        depth--;
        continue;
      }
      if (ch !== 93 || bytes.length - i > 64 * 1024) return;
      const left = bytes.toString("utf8", 0, start);
      const right = bytes.toString("utf8", i);
      // Prove that the chosen array is the effective root entries
      // property, even with a nested field or duplicate property names.
      const empty = transcriptSchema.parse(JSON.parse(left + right));
      if (empty.entries.length) return;
      checkTranscript(empty, request.ref, request.checkpoint);
      const one = transcriptSchema.parse(JSON.parse(left + "null" + right));
      if (one.entries.length !== 1 || one.entries[0] !== null) return;
      starts.push(i + 1);
      return starts;
    } else if (ch === 44 && depth === 0 && ++count % pageSize === 0) starts.push(i + 1);
  }
}

function decode(bytes: Buffer, source: Request["source"]): unknown[] {
  // Each range includes exactly one final delimiter (LF, comma or ']').
  const text = bytes.toString("utf8", 0, bytes.length - 1);
  return source === "checkpoint"
    ? text.split("\n").map((line) => JSON.parse(line))
    : JSON.parse("[" + text + "]");
}

function entry(value: unknown): Entries[number] {
  return isPlainEntry(value) ? value : jsonValueSchema.parse(value);
}

function* scan(
  bytes: Buffer,
  request: Request,
  limit: number,
): Generator<void, ConversationFile | undefined> {
  const starts =
    request.source === "checkpoint"
      ? yield* checkpointPages(bytes)
      : yield* assignmentPages(bytes, request);
  if (!starts || starts.length < 2) return;
  const ids = request.source === "checkpoint" ? new Set<string>() : undefined;
  const entries: Entries | undefined = bytes.length <= limit ? [] : undefined;
  let length = 0;
  for (let i = 1; i < starts.length; i++) {
    const values = decode(bytes.subarray(starts[i - 1], starts[i]), request.source);
    if (
      !values.length ||
      values.length > pageSize ||
      (i < starts.length - 1 && values.length !== pageSize)
    )
      return;
    for (const value of values) {
      if (ids) checkLink(value, ids);
      const row = entry(value);
      entries?.push(row);
    }
    length += values.length;
    yield;
  }
  if (ids)
    checkCheckpoint(
      request,
      headerSchema.parse(JSON.parse(bytes.toString("utf8", 0, starts[0] - 1))).id,
      ids,
    );
  if (entries) return { kind: "entries", entries, bytes: bytes.length };
  const offsets = Uint32Array.from(starts);
  return {
    kind: "indexed",
    starts: offsets,
    length,
    bytes: offsets.byteLength,
    input: bytes,
  };
}

export async function openConversationFile(
  bytes: Buffer,
  request: Request,
  limit: number,
): Promise<ConversationFile> {
  if (bytes.length >= 128 * 1024 && bytes.length <= 0xffffffff) {
    try {
      const result = await finishReplay(scan(bytes, request, limit));
      if (result) return result;
    } catch (error) {
      // Report syntax and schema errors at the original path and line.
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    }
  }
  return { kind: "entries", entries: readWhole(bytes, request), bytes: bytes.length };
}

// A fresh first page must check the file again even when the entries
// fit in memory. Large local reads can discard every byte after hashing.
export async function recheckConversationFile(
  artifact: ArtifactRef,
  artifacts: Reader,
): Promise<void> {
  const read = artifacts.read;
  const file = artifact.size >= 2 * 1024 * 1024 ? fileVerifier(read) : undefined;
  if (file) await file.verifiedWindow(artifact, { start: 0, end: 0 });
  else await readConversationBytes(artifact, artifacts, read);
}

export async function readIndexedPage(
  index: PageIndex,
  request: Request,
  artifacts: Reader,
): Promise<Entries> {
  const page = request.offset / pageSize;
  const start = index.starts[page];
  const end = index.starts[page + 1];
  if (start === undefined || end === undefined)
    throw new DomainError("invalid_input", "Invalid conversation page", "cursor");
  if (index.input) return decode(index.input.subarray(start, end), request.source).map(entry);

  // Group requests only until the read starts. A later cursor must
  // see a replacement even when the earlier read is still in flight.
  const read = artifacts.read;
  if (index.pending?.read === read) {
    index.pending.start = Math.min(index.pending.start, start);
    index.pending.end = Math.max(index.pending.end, end);
  } else {
    const file = fileVerifier(read);
    const pending: Pending = {
      read,
      start: file ? start : 0,
      end,
      result: Promise.resolve().then(() => {
        if (index.pending === pending) index.pending = undefined;
        return file
          ? file.verifiedWindow(request.artifact, pending)
          : readConversationBytes(request.artifact, artifacts, read);
      }),
    };
    index.pending = pending;
  }
  const pending = index.pending;
  const bytes = await pending.result;
  const pageBytes = bytes.subarray(start - pending.start, end - pending.start);
  return decode(pageBytes, request.source).map(entry);
}
