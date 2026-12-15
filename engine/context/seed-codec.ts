import {
  parseSessionEntries,
  buildSessionProjection,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { DomainError } from "../contracts/common.ts";
import { conversationSeedSchema, type ConversationSeed } from "../contracts/context.ts";
import { canonicalJson } from "../contracts/digest.ts";
import { decodeRecordArray } from "../storage/record-array.ts";
import { joinBlocks } from "../storage/io.ts";

// The strict JSONL validator has already checked the header, every record
// boundary, ID and parent. Keep Pi's parser and projection for the payload.
export function* parentProjection(
  bytes: Buffer,
  branch: string,
  expected: number,
): Generator<void, SessionProjection> {
  const entries: SessionEntry[] = [];
  const byId = new Map<string, SessionEntry>();
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, Math.min(bytes.length - 1, start + 256 * 1024));
    if (end < 0)
      throw new DomainError("context_unavailable", "Parent checkpoint has an incomplete record");
    for (const entry of parseSessionEntries(bytes.toString("utf8", start, end))) {
      if (entry.type === "session") continue;
      entries.push(entry);
      byId.set(entry.id, entry);
    }
    start = end + 1;
    yield;
  }
  if (byId.size !== expected || !byId.has(branch))
    throw new DomainError("context_unavailable", "Parent checkpoint branch is missing");
  return buildSessionProjection(entries, branch, byId);
}

// Sort the fields exactly as canonicalJson does. Only the three arrays
// need to be split. Message order is significant, including tool results.
export function* encodeSeed(seed: ConversationSeed): Generator<void, Buffer> {
  const blocks: Buffer[] = [];
  const fields: Record<string, unknown> = seed;
  let block = "{";
  for (const [i, key] of Object.keys(seed).sort().entries()) {
    if (i) block += ",";
    block += JSON.stringify(key) + ":";
    const field = fields[key];
    if (!Array.isArray(field)) {
      block += canonicalJson(field);
      continue;
    }
    block += "[";
    for (const [index, item] of field.entries()) {
      if (index) block += ",";
      block += canonicalJson(item);
      if (block.length >= 128 * 1024) {
        blocks.push(Buffer.from(block));
        block = "";
      }
      if (index % 128 === 127) yield;
    }
    block += "]";
  }
  blocks.push(Buffer.from(block + "}"));
  return yield* joinBlocks(blocks);
}

export function* decodeSeed(bytes: Buffer): Generator<void, ConversationSeed> {
  const decoded = yield* decodeRecordArray(bytes, {
    field: "messages",
    firstKey: "content",
    nextField: "omissions",
    schema: conversationSeedSchema,
    rows: conversationSeedSchema.shape.messages,
  });
  return decoded ?? conversationSeedSchema.parse(JSON.parse(bytes.toString("utf8")));
}
