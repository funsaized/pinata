import { types } from "node:util";
import { canonicalJson } from "../contracts/digest.ts";
import { finishReplay } from "../storage/replay.ts";

type Layout = { order: string[]; sorted: string[]; labels?: string[] };
type Captured =
  | null
  | boolean
  | number
  | string
  | Captured[]
  | { encoded: string }
  | { layout: Layout; fields: (Captured | undefined)[] };

// Reuse the sorted keys and encoded labels of common entry shapes.
// Keep only a bounded number, all local to this capture.
function layouts() {
  const byCount: Layout[][] = [];
  return (value: object): Layout => {
    const order = Object.keys(value);
    const known = order.length > 24 ? [] : (byCount[order.length] ??= []);
    for (const layout of known) if (order.every((key, i) => key === layout.order[i])) return layout;
    const layout = { order, sorted: order.toSorted() };
    if (known.length < 8) known.push(layout);
    return layout;
  };
}

// Pi exposes live entries. Read every value before the first yield,
// including getters, in exactly the order canonicalJson visits them.
function captureEntries(entries: readonly unknown[]): Captured[] {
  const layoutOf = layouts();
  function capture(value: unknown): Captured {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    )
      return value;
    if (typeof value !== "object") return { encoded: canonicalJson(value) };
    if (Array.isArray(value)) {
      // A custom map or array constructor can observe the string results.
      if (
        types.isProxy(value) ||
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.hasOwn(value, "map") ||
        Object.hasOwn(value, "constructor")
      )
        return { encoded: canonicalJson(value) };
      return value.map(capture);
    }
    const layout = layoutOf(value);
    const source = value as Record<string, unknown>;
    const fields: (Captured | undefined)[] = [];
    fields.length = layout.sorted.length;
    for (let i = 0; i < fields.length; i++) {
      const field = source[layout.sorted[i]];
      fields[i] = field === undefined ? undefined : capture(field);
    }
    return { layout, fields };
  }
  return entries.map(capture);
}

function encode(value: Captured): string {
  if (value === null || typeof value !== "object") return canonicalJson(value);
  if (Array.isArray(value)) return "[" + value.map(encode).join(",") + "]";
  if ("encoded" in value) return value.encoded;
  const { layout, fields } = value;
  const labels = (layout.labels ??= layout.sorted.map((key) => JSON.stringify(key) + ":"));
  let json = "{";
  let separator = "";
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === undefined) continue;
    json += separator + labels[i] + encode(field);
    separator = ",";
  }
  return json + "}";
}

// Consume the private tree one block at a time, releasing the entries as we go.
function* sessionBytes(records: Captured[]): Generator<void, Buffer> {
  const parts: Buffer[] = [];
  let block = "";
  for (let i = 0; i < records.length; i++) {
    block += encode(records[i]) + "\n";
    records[i] = null;
    if ((i + 1) % 128 === 0 || block.length >= 128 * 1024) {
      parts.push(Buffer.from(block));
      block = "";
      yield;
    }
  }
  if (block) parts.push(Buffer.from(block));
  if (parts.length === 1) return parts[0];
  const joined = Buffer.alloc(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
    yield;
  }
  return joined;
}

export async function captureSession(entries: readonly unknown[]): Promise<Buffer> {
  if (entries.length < 128) return Buffer.from(entries.map(canonicalJson).join("\n") + "\n");
  return finishReplay(sessionBytes(captureEntries(entries)));
}
