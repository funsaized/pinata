import type { z } from "zod";
import { canonicalJson } from "../contracts/digest.ts";

// Decode a large array from an otherwise small, canonical JSON document.
// Only remove commas at complete object boundaries. Each part must parse as
// an array in its own right and satisfy the original schema. On any doubt
// the caller runs its whole-document decoder, including normal error paths.
export function* decodeRecordArray<Key extends string, Row, Doc extends Record<Key, Row[]>>(
  bytes: Buffer,
  options: {
    field: Key;
    nextField: string;
    firstKey?: string;
    schema: z.ZodType<Doc>;
    rows: z.ZodType<Row[]>;
  },
): Generator<void, Doc | undefined> {
  const blockSize = 32 * 1024;
  if (bytes.length < 2 * blockSize) return;
  const marker = Buffer.from(JSON.stringify(options.field) + ":[");
  const index = bytes.indexOf(marker);
  if (index < 0) return;
  const start = index + marker.length;
  // The suffix is usually tiny. Searching from the front would scan the
  // entire array before even the first opportunity to yield.
  const end = bytes.lastIndexOf("]," + JSON.stringify(options.nextField) + ":");
  if (end < start) return;
  const boundary = options.firstKey ? "},{" + JSON.stringify(options.firstKey) + ":" : '},{"';
  try {
    const empty = bytes.toString("utf8", 0, start) + bytes.toString("utf8", end);
    const parsed = options.schema.safeParse(JSON.parse(empty));
    if (!parsed.success || canonicalJson(parsed.data) !== empty) return;
    const target = parsed.data[options.field];
    if (target.length) return;
    for (let offset = start; offset < end;) {
      const next = bytes.indexOf(boundary, offset + blockSize);
      const high = next < 0 || next >= end ? end : next + 1;
      const array: unknown = JSON.parse("[" + bytes.toString("utf8", offset, high) + "]");
      const block = options.rows.safeParse(array);
      if (!block.success) return;
      for (const row of block.data) target.push(row);
      offset = high + 1;
      yield;
    }
    return parsed.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}
