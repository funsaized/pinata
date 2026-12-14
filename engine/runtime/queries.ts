import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ArtifactPort } from "../contracts/backend.ts";
import {
  artifactRefSchema,
  assignmentKey,
  assignmentRefSchema,
  digestSchema,
  DomainError,
  revisionSchema,
  type ArtifactRef,
  type AssignmentRef,
} from "../contracts/common.ts";
import {
  parseConversationManifest,
  readConversationPage,
  verifyConversation,
  type ConversationManifest,
} from "../storage/conversation.ts";
import {
  cursorLimit,
  cursorPayload,
  resumeDigest,
  resumeSchema,
  tailSchema,
} from "../contracts/conversation-cursor.ts";
import { digestBytes } from "../storage/io.ts";
import {
  conversationQueryResultSchema,
  type ConversationPreview,
  type ConversationQueryResult,
  type QueryResult,
  type RuntimeQuery,
} from "../contracts/runtime.ts";
import type { CoreState } from "../contracts/lifecycle.ts";
import { freezeOwned } from "./immutable.ts";
import { readConversationPreview } from "./preview.ts";

type ConversationRequest = Extract<RuntimeQuery, { kind: "conversation" }>;
export type ConversationSnapshot = {
  source: "assignment" | "checkpoint";
  artifact: ArtifactRef;
};
const cursorSchema = z.strictObject({
  ref: assignmentRefSchema,
  source: z.enum(["assignment", "checkpoint"]),
  artifact: artifactRefSchema,
  offset: revisionSchema,
});
type ConversationCursor = z.infer<typeof cursorSchema>;
const signedCursorSchema = cursorSchema.extend({
  prefix: digestSchema.optional(),
  resume: resumeSchema.optional(),
  tail: tailSchema.optional(),
});
const pageSize = 100;
type CachedConversation = { bytes: number } & (
  | { kind: "entries"; entries: ConversationQueryResult["entries"] }
  | { kind: "chunks"; manifest: ConversationManifest; verified?: { key: string; digest: string } }
);
type Chunk = ConversationManifest["chunks"][number];

function sameChunk(chunk: Chunk, old?: Chunk): boolean {
  return (
    old?.artifact.digest === chunk.artifact.digest &&
    old.artifact.size === chunk.artifact.size &&
    old.firstEntry === chunk.firstEntry &&
    old.entries === chunk.entries
  );
}

function sharedEntries(current: ConversationManifest, prior: ConversationManifest): number {
  let offset = 0;
  for (const [index, chunk] of current.chunks.entries()) {
    if (!sameChunk(chunk, prior.chunks[index])) break;
    offset += chunk.entries;
  }
  return offset;
}

// After an early edit, a long unchanged tail can cost thousands of
// page requests. Only reuse whole chunks at their original positions.
function sharedTail(
  current: ConversationManifest,
  prior: ConversationManifest,
): number | undefined {
  const total = current.entries;
  if (total !== prior.entries) return;
  let from = total;
  let bytes = 0;
  for (let index = 1; index <= current.chunks.length; index++) {
    const chunk = current.chunks.at(-index);
    if (!chunk || !sameChunk(chunk, prior.chunks.at(-index))) break;
    from = chunk.firstEntry;
    bytes += chunk.artifact.size;
  }
  // Leave short conversations on their ordinary pagination path.
  if (from > 0 && from < total && (total - from >= 8 * pageSize || bytes >= 1024 * 1024))
    return from;
}

const cachedSnapshotLimit = 8;
const cachedSourceByteLimit = 16 * 1024 * 1024;
const jsonValueSchema = z.json();
type Entry = z.infer<typeof jsonValueSchema>;
const published = new WeakSet<QueryResult>();

function copyEntry(value: Entry): Entry {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyEntry);
  const copy = { ...value };
  for (const name of Object.keys(copy)) {
    const child = copy[name];
    if (child && typeof child === "object") copy[name] = copyEntry(child);
  }
  return copy;
}

// Only these exact frozen pages have already passed JSON validation at
// the artifact boundary. A service adapter or a wire copy needs a full parse.
export function copyPublishedConversation(value: QueryResult): ConversationQueryResult | undefined {
  if (!published.has(value) || value.kind !== "conversation") return;
  const page = conversationQueryResultSchema.parse({ ...value, entries: [] });
  page.entries = value.entries.map(copyEntry);
  return page;
}

const transcriptSchema = z.looseObject({
  schemaVersion: z.literal(1),
  ref: assignmentRefSchema,
  entries: z.array(jsonValueSchema),
});
const checkpointHeaderSchema = z.looseObject({
  type: z.literal("session"),
  id: z.string().min(1),
});
const checkpointEntrySchema = z.looseObject({
  type: z.string().min(1),
  id: z.string().min(1),
  parentId: z.string().nullable(),
});

export function savedConversation(
  state: CoreState,
  ref: AssignmentRef,
): ConversationSnapshot | undefined {
  if (ref.run !== state.run || !Object.hasOwn(state.assignments, assignmentKey(ref)))
    throw new DomainError("dependency_missing", "Unknown conversation assignment", "ref");
  const result = state.results[assignmentKey(ref)]?.result;
  if (result?.transcript) return { source: "assignment", artifact: result.transcript };
  if (result?.session) return { source: "checkpoint", artifact: result.session };
  return undefined;
}

function readEntries(
  bytes: Uint8Array,
  snapshot: ConversationSnapshot,
  ref: AssignmentRef,
): ConversationQueryResult["entries"] {
  const text = Buffer.from(bytes).toString("utf8");
  if (snapshot.source === "assignment") {
    const transcript = transcriptSchema.parse(JSON.parse(text));
    if (assignmentKey(transcript.ref) !== assignmentKey(ref))
      throw new DomainError(
        "context_unavailable",
        "Saved transcript belongs to another assignment",
      );
    return transcript.entries;
  }
  if (!text.endsWith("\n"))
    throw new DomainError("context_unavailable", "Saved conversation has an incomplete record");
  const lines = text.slice(0, -1).split("\n");
  checkpointHeaderSchema.parse(JSON.parse(lines[0]));
  const ids = new Set<string>();
  return lines.slice(1).map((line) => {
    const value: unknown = JSON.parse(line);
    const entry = checkpointEntrySchema.parse(value);
    if (ids.has(entry.id) || (entry.parentId !== null && !ids.has(entry.parentId)))
      throw new DomainError("context_unavailable", "Saved conversation has a broken entry chain");
    ids.add(entry.id);
    return jsonValueSchema.parse(value);
  });
}

// Cursors bind pages to immutable artifacts and the requested assignment. A
// runtime-local signature prevents callers from turning a cursor into an
// arbitrary artifact reader. Reopening a runtime requires a fresh first page.
export class ConversationQueries {
  private readonly artifacts: Pick<ArtifactPort, "read">;
  private readonly chunks: Pick<ArtifactPort, "read">;
  private readonly secret = randomBytes(32);
  private readonly snapshots = new Map<string, CachedConversation>();
  private readonly loading = new Map<
    string,
    { refresh: boolean; promise: Promise<CachedConversation> }
  >();
  private cachedBytes = 0;
  private verification = {};
  private generation = 0;
  private readonly previews = new Map<string, Promise<ConversationPreview>>();

  constructor(artifacts: Pick<ArtifactPort, "read">, chunks = artifacts) {
    this.artifacts = artifacts;
    this.chunks = chunks;
  }

  // A live checkpoint and its first page verify the same files. They
  // may share checked links until clear(), never bytes or authority.
  get verificationOwner(): object {
    return this.verification;
  }

  async preview(ref: AssignmentRef, snapshot?: ConversationSnapshot): Promise<ConversationPreview> {
    const key = JSON.stringify([assignmentKey(ref), snapshot]);
    let pending = this.previews.get(key);
    if (!pending) {
      if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value ?? "");
      pending = readConversationPreview(ref, snapshot, this.artifacts);
      this.previews.set(key, pending);
    }
    try {
      return structuredClone(await pending);
    } catch (error) {
      if (this.previews.get(key) === pending) this.previews.delete(key);
      throw error;
    }
  }

  async query(
    request: ConversationRequest,
    snapshot?: ConversationSnapshot,
    publication: "editable" | "frozen" = "editable",
  ): Promise<ConversationQueryResult> {
    const page = await this.readPage(request, snapshot);
    if (publication === "editable") return page;
    published.add(freezeOwned(page));
    return page;
  }

  private async readPage(
    request: ConversationRequest,
    snapshot?: ConversationSnapshot,
  ): Promise<ConversationQueryResult> {
    const ref = { ...request.ref };
    const cursor = request.cursor
      ? this.decode(request.cursor, ref)
      : snapshot
        ? { ...snapshot, artifact: { ...snapshot.artifact }, ref, offset: 0 }
        : undefined;
    if (!cursor)
      return {
        kind: "conversation",
        ref,
        source: "unavailable",
        entries: [],
        complete: true,
      };
    try {
      const saved = await this.readSnapshot(cursor, !request.cursor);
      const length = saved.kind === "entries" ? saved.entries.length : saved.manifest.entries;
      if (cursor.offset > length)
        throw new DomainError(
          "invalid_input",
          "Conversation cursor exceeds its snapshot",
          "cursor",
        );
      const entries =
        saved.kind === "entries"
          ? structuredClone(saved.entries.slice(cursor.offset, cursor.offset + pageSize))
          : await readConversationPage(
              saved.manifest,
              this.chunks,
              cursor.offset,
              pageSize,
              this.verification,
            );
      const offset = cursor.offset + entries.length;
      return {
        kind: "conversation",
        ref,
        source: cursor.source,
        artifact: cursor.artifact,
        entries,
        complete: offset === length,
        ...(offset < length
          ? { cursor: this.encode({ ...cursor, offset }, request.cursor ? undefined : saved) }
          : {}),
      };
    } catch (cause) {
      if (cause instanceof DomainError) throw cause;
      throw new DomainError(
        "context_unavailable",
        `Saved conversation cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  private async readSnapshot(
    cursor: ConversationCursor,
    refresh: boolean,
    generation = this.generation,
  ): Promise<CachedConversation> {
    const key = JSON.stringify([
      assignmentKey(cursor.ref),
      cursor.source,
      cursor.artifact.digest,
      cursor.artifact.size,
    ]);
    const cached = this.snapshots.get(key);
    if (cached && !refresh) {
      this.snapshots.delete(key);
      this.snapshots.set(key, cached);
      return cached;
    }
    const pending = this.loading.get(key);
    if (pending) {
      const snapshot = await pending.promise;
      if (!refresh || pending.refresh) return snapshot;
      // Cursor loads may skip complete-chain verification after eviction. A
      // fresh caller must start or join a fully verified read after that load.
      return this.readSnapshot(cursor, true, generation);
    }
    // A fresh first page rechecks retained evidence. Cursor pages can reuse the
    // already validated snapshot, even when a newer checkpoint is available.
    this.evict(key);
    const loading = (async () => {
      const bytes = await this.artifacts.read({ ...cursor.artifact });
      const manifest = parseConversationManifest(bytes);
      let snapshot: CachedConversation;
      if (manifest) {
        if (
          bytes.byteLength !== cursor.artifact.size ||
          digestBytes(bytes) !== cursor.artifact.digest
        )
          throw new DomainError("context_unavailable", "Conversation manifest content changed");
        if (
          manifest.metadata.kind !== cursor.source &&
          !(manifest.metadata.kind === "pi" && cursor.source === "checkpoint")
        )
          throw new DomainError(
            "context_unavailable",
            "Conversation manifest format does not match its source",
          );
        if (
          manifest.metadata.kind === "assignment" &&
          assignmentKey(manifest.metadata.ref) !== assignmentKey(cursor.ref)
        )
          throw new DomainError(
            "context_unavailable",
            "Saved transcript belongs to another assignment",
          );
        // A signed continuation cursor attests that this immutable manifest and
        // its complete entry chain were checked on the first page, even if the
        // bounded cache has since evicted it. Each requested chunk is rehashed.
        if (refresh)
          await verifyConversation(
            manifest,
            this.chunks,
            generation === this.generation ? this.verification : {},
          );
        snapshot = {
          kind: "chunks",
          manifest,
          bytes: bytes.byteLength,
          verified: refresh
            ? { key: assignmentKey(cursor.ref), digest: cursor.artifact.digest }
            : undefined,
        };
      } else
        snapshot = {
          kind: "entries",
          entries: readEntries(bytes, cursor, cursor.ref),
          bytes: bytes.byteLength,
        };
      if (generation === this.generation && snapshot.bytes <= cachedSourceByteLimit) {
        while (
          this.snapshots.size >= cachedSnapshotLimit ||
          this.cachedBytes + snapshot.bytes > cachedSourceByteLimit
        ) {
          const oldest = this.snapshots.keys().next().value;
          if (oldest === undefined) break;
          this.evict(oldest);
        }
        this.snapshots.set(key, snapshot);
        this.cachedBytes += snapshot.bytes;
      }
      return snapshot;
    })();
    this.loading.set(key, { refresh, promise: loading });
    try {
      return await loading;
    } finally {
      if (this.loading.get(key)?.promise === loading) this.loading.delete(key);
    }
  }

  private evict(key: string): void {
    const snapshot = this.snapshots.get(key);
    if (!snapshot) return;
    this.cachedBytes -= snapshot.bytes;
    this.snapshots.delete(key);
  }

  clear(): void {
    this.generation++;
    this.verification = {};
    this.snapshots.clear();
    this.loading.clear();
    this.cachedBytes = 0;
    this.previews.clear();
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("base64url");
  }

  private encode(cursor: ConversationCursor, first?: CachedConversation): string {
    // A viewer with the previous complete transcript can skip a verified
    // range. Ordinary callers still get the next page in order.
    if (first?.kind === "chunks" && first.verified) {
      for (const saved of Array.from(this.snapshots.values()).reverse()) {
        if (
          saved.kind !== "chunks" ||
          !saved.verified ||
          saved === first ||
          saved.verified.key !== first.verified.key ||
          saved.manifest.metadata.kind !== first.manifest.metadata.kind
        )
          continue;
        const offset = sharedEntries(first.manifest, saved.manifest);
        const total = first.manifest.entries;
        if (offset >= total) break;
        const from = sharedTail(first.manifest, saved.manifest);
        if (offset <= cursor.offset && from === undefined) break;
        const prior = saved.verified.digest;
        const current = first.verified.digest;
        const signRange = (end: number, start?: number) => {
          const prefix = resumeDigest(prior, current, start);
          const signature = this.sign(cursorPayload({ ...cursor, offset: end, prefix }));
          return { offset: end, prefix, signature };
        };
        const payload = cursorPayload({
          ...cursor,
          resume: offset > cursor.offset ? signRange(offset) : undefined,
          tail: from === undefined ? undefined : { from, ...signRange(total, from) },
        });
        const value = `${payload}.${this.sign(payload)}`;
        if (value.length <= cursorLimit) return value;
        break;
      }
    }
    const payload = cursorPayload(cursor);
    return `${payload}.${this.sign(payload)}`;
  }

  private decode(value: string, ref: AssignmentRef): ConversationCursor {
    try {
      if (value.length > cursorLimit) throw new Error("Cursor is too large");
      const parts = value.split(".");
      if (parts.length !== 2) throw new Error("Invalid cursor framing");
      const expected = createHmac("sha256", this.secret).update(parts[0]).digest();
      const supplied = Buffer.from(parts[1], "base64url");
      if (
        supplied.length !== expected.length ||
        supplied.toString("base64url") !== parts[1] ||
        !timingSafeEqual(supplied, expected)
      )
        throw new Error("Cursor expired or changed");
      const {
        prefix: _prefix,
        resume: _resume,
        tail: _tail,
        ...cursor
      } = signedCursorSchema.parse(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")));
      if (assignmentKey(cursor.ref) !== assignmentKey(ref))
        throw new Error("Cursor target changed");
      return cursor;
    } catch {
      throw new DomainError(
        "invalid_input",
        "Conversation cursor is invalid for this runtime and assignment; request a fresh first page",
        "cursor",
      );
    }
  }
}
