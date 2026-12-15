import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { types } from "node:util";
import { z } from "zod";
import {
  artifactRefSchema,
  assignmentRefSchema,
  DomainError,
  revisionSchema,
  type ArtifactRef,
} from "../contracts/common.ts";
import type { ArtifactPort } from "../contracts/backend.ts";
import { canonicalJson } from "../contracts/digest.ts";
import { fileBatches, mapFileBatch } from "./file-batches.ts";
import { digestFileBytes } from "./io.ts";
import { fileVerifier } from "./artifact-reader.ts";

// A byte prefix distinguishes storage manifests from arbitrary user JSON and Pi
// JSONL. Chunk references are flat; chunks are always raw bytes, never manifests.
const marker = Buffer.from("pinata.conversation.chunks.v1\n");
const jsonValueSchema = z.json();
type JsonValue = z.infer<typeof jsonValueSchema>;
const piHeaderSchema = z.looseObject({ type: z.literal("session"), id: z.string() });
const piEntrySchema = z.object({
  type: z.string().min(1),
  id: z.string().min(1),
  parentId: z.string().nullable(),
});
const metadataSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pi"), session: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("assignment"),
    ref: assignmentRefSchema,
    session: z.string(),
    fromEntry: z.string().nullable(),
    throughEntry: z.string(),
  }),
]);
const manifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    metadata: metadataSchema,
    content: artifactRefSchema,
    entries: revisionSchema,
    chunks: z.array(
      z.strictObject({
        artifact: artifactRefSchema,
        offset: revisionSchema,
        firstEntry: revisionSchema,
        entries: revisionSchema,
      }),
    ),
  })
  .superRefine((manifest, context) => {
    let offset = 0;
    let entries = 0;
    for (const chunk of manifest.chunks) {
      if (chunk.offset !== offset || chunk.firstEntry !== entries || chunk.artifact.size === 0)
        context.addIssue({
          code: "custom",
          message: "Conversation chunk offsets are not contiguous",
        });
      offset += chunk.artifact.size;
      entries += chunk.entries;
    }
    if (offset !== manifest.content.size || entries !== manifest.entries)
      context.addIssue({
        code: "custom",
        message: "Conversation manifest totals do not match its chunks",
      });
  });
export type ConversationManifest = z.infer<typeof manifestSchema>;
type Reader = Pick<ArtifactPort, "read">;

export function isConversationManifest(bytes: Buffer): boolean {
  return bytes.subarray(0, marker.length).equals(marker);
}

export function parseConversationManifest(input: Uint8Array): ConversationManifest | undefined {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!isConversationManifest(bytes)) return undefined;
  return manifestSchema.parse(JSON.parse(bytes.subarray(marker.length).toString("utf8")));
}

export function readConversationBytes(
  reference: ArtifactRef,
  artifacts: Reader,
  read = artifacts.read,
): Promise<Buffer> {
  return readBytes(reference, artifacts, read);
}

async function readBytes(
  reference: ArtifactRef,
  artifacts: Reader,
  read = artifacts.read,
  slot?: Buffer,
): Promise<Buffer> {
  const { digest, size } = reference;
  const input = await Reflect.apply(read, artifacts, [{ digest, size }]);
  const mismatch = () =>
    new DomainError("context_unavailable", "Conversation artifact content changed");
  let bytes: Buffer;
  if (fileVerifier(read) && Buffer.isBuffer(input)) {
    // Only this exact file reader verifies a private buffer through EOF.
    bytes = input;
  } else {
    // Read the intrinsic view length before copying into a restore slot.
    // A short view with a shadowed length would leave a zero-filled suffix.
    if (
      !types.isUint8Array(input) ||
      Reflect.get(Uint8Array.prototype, "byteLength", input) !== size
    )
      throw mismatch();
    if (slot) slot.set(input);
    bytes = slot ?? Buffer.copyBytesFrom(input);
    if (bytes.length !== size || (await digestFileBytes(bytes)) !== digest) throw mismatch();
  }
  if (reference.digest !== digest || reference.size !== size) throw mismatch();
  return bytes;
}

function records(bytes: Buffer): string[] {
  if (!bytes.length) return [];
  if (bytes.at(-1) !== 10)
    throw new DomainError("context_unavailable", "Conversation chunk has an incomplete record");
  return bytes.toString("utf8").slice(0, -1).split("\n");
}

function lines(bytes: Buffer): unknown[] {
  return records(bytes).map((line) => JSON.parse(line));
}

// Only called on private JSON.parse results. Check the tree in place so a
// page doesn't clone each record again. Defer overflow, deep nesting and
// keys that Zod removes to the schema for exactly its normalization/errors.
export function isPlainEntry(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || depth > 128) return false;
  if (Array.isArray(value)) {
    for (const child of value) if (!isPlainEntry(child, depth + 1)) return false;
  } else {
    for (const key in value) {
      if (!Object.hasOwn(value, key) || key === "__proto__") return false;
      if (!isPlainEntry(Reflect.get(value, key), depth + 1)) return false;
    }
  }
  return true;
}

// Capture the interpretation and the reference together before awaiting I/O.
function chunkAt(manifest: ConversationManifest, index: number) {
  const { metadata, chunks } = manifest;
  const { entries, firstEntry, artifact: reference } = chunks[index];
  const artifact = { ...reference };
  const header = metadata.kind === "pi" && index === 0 ? metadata.session : null;
  const key = JSON.stringify([artifact.digest, metadata.kind, header, entries]);
  return { artifact, key, header, entries, firstEntry, kind: metadata.kind };
}
type Chunk = ReturnType<typeof chunkAt>;

function chunkEntries(chunk: Chunk, bytes: Buffer) {
  const values = lines(bytes);
  if (chunk.header !== null) {
    const header = piHeaderSchema.parse(values.shift());
    if (header.id !== chunk.header)
      throw new DomainError("context_unavailable", "Conversation header identity changed");
  }
  if (values.length !== chunk.entries)
    throw new DomainError("context_unavailable", "Conversation chunk entry count changed");
  let isPlain = true;
  const entries = values.map((value) => {
    if (isPlainEntry(value)) return value;
    isPlain = false;
    return jsonValueSchema.parse(value);
  });
  return { entries, isPlain };
}

type EntryLink = { id: string; parentId: string | null };
type VerifiedChunk = { links: EntryLink[] | string; isPlain: boolean };
type VerifiedChunks = Map<string, VerifiedChunk>;
type Verification = {
  chunks: VerifiedChunks;
  content: string;
  order?: string;
  chain?: string[];
};
const checked = new WeakMap<object, Verification>();

// Chunk keys are JSON with no literal newlines. An identical sequence
// binds the session header, format, counts and every file in order, even
// when a large chunk's links did not fit in the bounded index.
function matchesOrder(manifest: ConversationManifest, previous: Verification): boolean {
  if (!previous.order || previous.content !== manifest.content.digest) return false;
  const hash = createHash("sha256");
  for (let i = 0; i < manifest.chunks.length; i++)
    hash.update(chunkAt(manifest, i).key).update("\n");
  return hash.digest("hex") === previous.order;
}

// Retain only the link, never the message or other entry fields.
export function piEntryLink(value: unknown): EntryLink {
  const { id, parentId } = piEntrySchema.parse(value);
  return { id, parentId };
}

function verifyChunk(chunk: Chunk, bytes: Buffer): VerifiedChunk {
  const { entries, isPlain } = chunkEntries(chunk, bytes);
  const links = chunk.kind === "pi" ? entries.map(piEntryLink) : [];
  return { links, isPlain };
}

function brokenChain(): never {
  throw new DomainError("context_unavailable", "Saved conversation has a broken entry chain");
}

function checkLinks(ids: Set<string>, { links }: VerifiedChunk): void {
  if (typeof links === "string") {
    // Only compactLinks produces these private strings. Local edges were
    // checked in order. Every external parent must precede the whole chunk.
    const [parents, names]: [string[], string[]] = JSON.parse(links);
    for (const parent of parents) if (!ids.has(parent)) brokenChain();
    for (const name of names) {
      if (ids.has(name)) brokenChain();
      ids.add(name);
    }
    return;
  }
  for (const { id, parentId } of links) {
    if (ids.has(id) || (parentId !== null && !ids.has(parentId))) brokenChain();
    ids.add(id);
  }
}

// Large sessions can have very little linkage data. Keep just the IDs
// needed to check a new chunk order, without retaining parsed entries.
function compactLinks(chunk: VerifiedChunk, available: number): string | undefined {
  if (typeof chunk.links === "string") return chunk.links;
  const names = new Set<string>();
  const parents: string[] = [];
  let length = 0;
  for (const { id, parentId } of chunk.links) {
    if (parentId !== null && !names.has(parentId)) {
      parents.push(parentId);
      length += parentId.length;
    }
    length += id.length;
    if (length > available) return undefined;
    // A repeated name must fail before the Set loses the duplicate.
    if (names.has(id)) brokenChain();
    names.add(id);
  }
  return JSON.stringify([parents, [...names]]);
}

// Only private compactLinks strings reach this function. Matching records
// prove the same ordered IDs and external parents. Rebuild that prefix
// only where a record changes. A later chunk may need any ID in it.
async function prefixIds(chain: string[], count: number, last?: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let search: string[] | undefined;
  if (last) {
    // For the last chunk we know all the IDs we will look up. The old
    // chunk's names were absent from this prefix and its parents present.
    const [parents, names]: [string[], string[]] = JSON.parse(last);
    const needed = new Set([...parents, ...names]);
    if (chain[count]) {
      const [external, local]: [string[], string[]] = JSON.parse(chain[count]);
      for (const name of local) needed.delete(name);
      for (const parent of external) {
        ids.add(parent);
        needed.delete(parent);
      }
    }
    if (!needed.size) return ids;
    if (needed.size <= 4) search = [...needed].map((name) => JSON.stringify(name));
  }
  let until = performance.now() + 2;
  for (let i = 0; i < count; i++) {
    const record = chain[i];
    // Only skip clear misses. A substring match still needs an exact ID.
    if (!search || search.some((token) => record.includes(token))) {
      const [, names]: [string[], string[]] = JSON.parse(record);
      for (const name of names) ids.add(name);
    }
    if (performance.now() >= until) {
      await setImmediate();
      until = performance.now() + 2;
    }
  }
  return ids;
}

export async function verifyConversation(
  manifest: ConversationManifest,
  artifacts: Reader,
  owner: object = artifacts,
): Promise<void> {
  const hash = createHash("sha256");
  let ids = new Set<string>();
  // Bound the work before the first read. Rehash every file and check
  // the order again from the references actually read.
  const previous = checked.get(owner);
  const bounded =
    manifest.chunks.length <= 4096 &&
    (manifest.metadata.kind !== "pi" || manifest.metadata.session.length <= 4096);
  const order = bounded ? createHash("sha256") : undefined;
  const repeat = bounded && previous && matchesOrder(manifest, previous);
  const next: VerifiedChunks = new Map();
  const compact = manifest.content.size > 16 * 1024 * 1024 || manifest.entries > 100_000;
  const count = manifest.chunks.length;
  const chain: string[] | undefined =
    compact && bounded && !repeat && manifest.metadata.kind === "pi" ? [] : undefined;
  let prefix = chain && previous?.chain;
  let remainingUnits = 2 * 1024 * 1024;
  let index = 0;
  for (const batch of fileBatches(manifest.chunks, {
    maxFiles: 4,
    sizeOf: (chunk) => chunk.artifact.size,
  })) {
    const first = index;
    const chunks = batch.map(() => chunkAt(manifest, index++));
    const files = await Promise.allSettled(
      chunks.map((chunk) => readBytes(chunk.artifact, artifacts)),
    );
    for (const [position, file] of files.entries()) {
      if (file.status === "rejected") throw file.reason;
      hash.update(file.value);
      const chunk = chunks[position];
      order?.update(chunk.key).update("\n");
      if (repeat) continue;
      const verified = previous?.chunks.get(chunk.key) ?? verifyChunk(chunk, file.value);
      let record: string | undefined;
      if (!compact) next.set(chunk.key, verified);
      else if (next.size < 4096 && chunk.key.length < remainingUnits) {
        const links = compactLinks(verified, remainingUnits - chunk.key.length);
        if (links && links.length + chunk.key.length <= remainingUnits) {
          next.set(chunk.key, { isPlain: verified.isPlain, links });
          remainingUnits -= links.length + chunk.key.length;
          chain?.push(links);
          record = links;
        }
      }
      const at = first + position;
      // A sparse prefix is safe only if the final chunk stays final.
      if (chain && at >= count)
        throw new DomainError("context_unavailable", "Conversation changed during verification");
      if (prefix) {
        if (record && prefix[at] === record) continue;
        ids = await prefixIds(prefix, at, at + 1 === count ? record : undefined);
        prefix = undefined;
      }
      checkLinks(ids, verified);
    }
  }
  const content = hash.digest("hex");
  if (content !== manifest.content.digest)
    throw new DomainError(
      "context_unavailable",
      "Conversation chunks do not match the saved content digest",
    );
  const sequence = order?.digest("hex");
  if (repeat) {
    if (sequence !== previous.order)
      throw new DomainError("context_unavailable", "Conversation changed during verification");
    checked.set(owner, previous);
  } else if (next.size || sequence)
    checked.set(owner, {
      chunks: next,
      content,
      order: sequence,
      chain: chain?.length === count ? chain : undefined,
    });
  else checked.delete(owner);
}

export async function verifyConversationArtifact(
  reference: ArtifactRef,
  artifacts: Reader,
  owner?: object,
): Promise<void> {
  const manifest = parseConversationManifest(await readBytes(reference, artifacts));
  if (manifest) await verifyConversation(manifest, artifacts, owner);
}

export async function materializeConversation(
  reference: ArtifactRef,
  artifacts: Reader,
): Promise<Buffer> {
  return (await readPiSession(reference, artifacts)).bytes;
}

export async function readPiSession(
  reference: ArtifactRef,
  artifacts: Reader,
): Promise<{ bytes: Buffer; prefix?: ArtifactRef }> {
  const bytes = await readBytes(reference, artifacts);
  const manifest = parseConversationManifest(bytes);
  if (!manifest) return { bytes };
  if (manifest.metadata.kind !== "pi")
    throw new DomainError("context_unavailable", "Expected a Pi conversation checkpoint");
  // Bound allocation from a manifest before its referenced files have
  // been checked. Assemble ordinary sessions as each batch arrives.
  const total = manifest.content.size;
  const destination = total <= 64 * 1024 * 1024 ? Buffer.alloc(total) : undefined;
  const chunks: Buffer[] = [];
  let hash = createHash("sha256");
  let hashed = 0;
  const accept = (part: Buffer, slot?: Buffer) => {
    if (!destination) chunks.push(part);
    else if (part !== slot) part.copy(destination, hashed);
    // Leave the last chunk for the prefix check below.
    if (hashed + part.length < total) {
      hash.update(part);
      hashed += part.length;
    }
  };
  for (const batch of fileBatches(manifest.chunks, {
    maxFiles: 4,
    sizeOf: (chunk) => chunk.artifact.size,
  })) {
    const read = artifacts.read;
    if (batch.length > 1 && fileVerifier(read)) {
      const parts = await mapFileBatch(batch, (chunk) =>
        readBytes(chunk.artifact, artifacts, read),
      );
      for (const part of parts) accept(part);
    } else {
      // Custom ports keep their original serial read and error order.
      for (const [i, chunk] of batch.entries()) {
        const slot = destination?.subarray(chunk.offset, chunk.offset + chunk.artifact.size);
        accept(
          await readBytes(chunk.artifact, artifacts, i === 0 ? read : artifacts.read, slot),
          slot,
        );
      }
    }
  }
  const restored = destination ?? Buffer.concat(chunks, total);
  // Derive the prefix from the actual final newline, even if an unusual
  // manifest splits the last record between chunks.
  const size = restored.lastIndexOf(10, restored.length - 2) + 1;
  if (hashed > size) {
    hash = createHash("sha256");
    hashed = 0;
  }
  hash.update(restored.subarray(hashed, size));
  const prefix = { size, digest: hash.copy().digest("hex") };
  if (hash.update(restored.subarray(size)).digest("hex") !== manifest.content.digest)
    throw new DomainError(
      "context_unavailable",
      "Conversation chunks do not match the saved content digest",
    );
  // The caller validates Pi's version and complete branch grammar before opening.
  return { bytes: restored, prefix };
}

export async function readConversationPage(
  manifest: ConversationManifest,
  artifacts: Reader,
  offset: number,
  limit: number,
  owner: object = artifacts,
): Promise<JsonValue[]> {
  const result: JsonValue[] = [];
  let start = 0;
  let end = manifest.chunks.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    const chunk = manifest.chunks[middle];
    if (chunk.firstEntry + chunk.entries <= offset) start = middle + 1;
    else end = middle;
  }
  for (let index = start; index < manifest.chunks.length; index++) {
    const chunk = chunkAt(manifest, index);
    if (chunk.firstEntry >= offset + limit) break;
    const bytes = await readBytes(chunk.artifact, artifacts);
    const from = Math.max(0, offset - chunk.firstEntry);
    const to = offset + limit - chunk.firstEntry;
    // Rehash every read. Only skip decoding adjacent records if this exact
    // chunk passed complete verification without any schema normalization.
    if (checked.get(owner)?.chunks.get(chunk.key)?.isPlain) {
      const header = chunk.header === null ? 0 : 1;
      const selected = records(bytes).slice(from + header, to + header);
      for (const line of selected) result.push(JSON.parse(line));
    } else {
      result.push(...chunkEntries(chunk, bytes).entries.slice(from, to));
    }
  }
  return result;
}

export async function storeConversation(
  bytes: Uint8Array,
  metadata: ConversationManifest["metadata"],
  artifacts: ArtifactPort,
): Promise<ArtifactRef> {
  return publishConversation(Buffer.copyBytesFrom(bytes), metadata, artifacts);
}

// Takes ownership of a private snapshot. A session file just read for
// validation may pass its bytes and their full digest directly. Still
// publish every chunk through the caller's port before the manifest.
export async function publishConversation(
  input: Buffer,
  metadata: ConversationManifest["metadata"],
  artifacts: ArtifactPort,
  digest?: string,
): Promise<ArtifactRef> {
  if (input.length && input.at(-1) !== 10)
    throw new DomainError("context_unavailable", "Saved conversation has an incomplete record");
  // A manifest only shares storage when history spans multiple chunks. Keep the
  // existing single-artifact formats for short conversations and transcripts.
  if (input.length <= 256 * 1024) {
    let records = 0;
    for (let end = input.indexOf(10); end >= 0; end = input.indexOf(10, end + 1)) records++;
    const entries = records - (metadata.kind === "pi" ? 1 : 0);
    if (entries <= 128) {
      if (metadata.kind === "pi") return artifacts.put(input);
      const { kind: _kind, ...transcript } = metadata;
      return artifacts.put(
        Buffer.from(canonicalJson({ schemaVersion: 1, ...transcript, entries: lines(input) })),
      );
    }
  }
  let until = performance.now() + 2;
  const pieces: { offset: number; firstEntry: number; entries: number; bytes: Buffer }[] = [];
  let start = 0;
  let offset = 0;
  let entryCount = 0;
  let firstEntry = 0;
  let header = metadata.kind === "pi";
  while (offset < input.length) {
    const end = input.indexOf(10, offset);
    if (end < 0)
      throw new DomainError("context_unavailable", "Saved conversation has an incomplete record");
    offset = end + 1;
    if (header) header = false;
    else entryCount++;
    if (entryCount < 128 && offset - start < 256 * 1024 && offset < input.length) continue;
    if (performance.now() >= until) {
      await setImmediate();
      until = performance.now() + 2;
    }
    pieces.push({
      bytes: input.subarray(start, offset),
      offset: start,
      firstEntry,
      entries: entryCount,
    });
    firstEntry += entryCount;
    entryCount = 0;
    start = offset;
  }
  // The durable writer can publish independent chunks together. Drain each
  // bounded batch in order and publish the manifest only after all succeed.
  const chunks: ConversationManifest["chunks"] = [];
  const hash = digest === undefined ? createHash("sha256") : undefined;
  for (const batch of fileBatches(pieces, { maxFiles: 8, sizeOf: (piece) => piece.bytes.length })) {
    // Hash in file order and keep the last publication turn short.
    if (hash) for (const piece of batch) hash.update(piece.bytes);
    if (performance.now() >= until) {
      await setImmediate();
      until = performance.now() + 2;
    }
    const saved = await mapFileBatch(batch, async ({ bytes, ...position }) => ({
      ...position,
      artifact: await artifacts.put(Buffer.from(bytes)),
    }));
    chunks.push(...saved);
  }
  const manifest = manifestSchema.parse({
    schemaVersion: 1,
    metadata,
    content: { digest: hash ? hash.digest("hex") : digest, size: input.length },
    entries: firstEntry,
    chunks,
  });
  return artifacts.put(Buffer.concat([marker, Buffer.from(canonicalJson(manifest))]));
}
