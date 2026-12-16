import { types } from "node:util";
import { canonicalJson } from "../contracts/digest.ts";
import { finishReplay } from "../storage/replay.ts";
import { joinBlocks } from "../storage/io.ts";

type Layout = { kind: "object"; keys: string[]; labels?: string[] };
type ArrayLayout = { kind: "array"; length: number };
type Cell =
  | null
  | boolean
  | number
  | string
  | undefined
  | Layout
  | ArrayLayout
  | { kind: "encoded"; json: string };

// Reuse the sorted keys and encoded labels of common entry shapes.
// Keep only a bounded number, all local to this capture.
function layouts() {
  const byCount: { order: string[]; layout: Layout }[][] = [];
  return (value: object): Layout => {
    const order = Object.keys(value);
    const known = order.length > 24 ? [] : (byCount[order.length] ??= []);
    for (const { order: expected, layout } of known) {
      let i = 0;
      while (i < order.length && order[i] === expected[i]) i++;
      if (i === order.length) return layout;
    }
    if (known.length >= 8 || order.length > 24) return { kind: "object", keys: order.sort() };
    const layout: Layout = { kind: "object", keys: order.toSorted() };
    known.push({ order, layout });
    return layout;
  };
}

// Pi exposes live entries. Read every value before yielding, including
// getters in canonical order. Record the layout before its children in
// one flat block so the second pass doesn't need a copy of every object.
function captureEntries(entries: readonly unknown[]): Cell[][] {
  const layoutOf = layouts();
  const arrays: ArrayLayout[] = [];
  const hole: Cell = { kind: "encoded", json: "" };
  let cells: Cell[] = [];
  let used = 0;

  function capture(value: unknown): void {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      cells[used++] = value;
      return;
    }
    if (typeof value !== "object") {
      cells[used++] = { kind: "encoded", json: canonicalJson(value) };
      return;
    }
    if (Array.isArray(value)) {
      // A custom map or constructor can observe the string results.
      if (
        types.isProxy(value) ||
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.hasOwn(value, "map") ||
        Object.hasOwn(value, "constructor")
      ) {
        cells[used++] = { kind: "encoded", json: canonicalJson(value) };
        return;
      }
      const length = value.length;
      cells[used++] =
        length > 128 ? { kind: "array", length } : (arrays[length] ??= { kind: "array", length });
      for (let i = 0; i < length; i++) {
        if (i in value) capture(value[i]);
        else cells[used++] = hole;
      }
      return;
    }
    const layout = layoutOf(value);
    cells[used++] = layout;
    const source = value as Record<string, unknown>;
    for (const key of layout.keys) {
      const field = source[key];
      if (field === undefined) cells[used++] = undefined;
      else capture(field);
    }
  }

  const blocks: Cell[][] = [];
  let capacity = 2048;
  for (let i = 0; i < entries.length; i += 128) {
    cells = [];
    cells.length = capacity;
    used = 0;
    const end = Math.min(i + 128, entries.length);
    for (let j = i; j < end; j++) capture(entries[j]);
    cells.length = used;
    blocks.push(cells);
    // Predict the next block without retaining a large outlier.
    capacity = Math.min(32768, used);
  }
  return blocks;
}

function* encodeBlock(cells: Cell[]): Generator<Buffer> {
  let offset = 0;
  let json = "";
  function write(): void {
    const value = cells[offset++];
    if (value === null || typeof value !== "object") {
      json += canonicalJson(value);
      return;
    }
    switch (value.kind) {
      case "encoded":
        json += value.json;
        return;
      case "array":
        json += "[";
        for (let i = 0; i < value.length; i++) {
          if (i) json += ",";
          write();
        }
        json += "]";
        return;
      case "object": {
        const labels = (value.labels ??= value.keys.map((key) => JSON.stringify(key) + ":"));
        let separator = "";
        json += "{";
        for (const label of labels) {
          if (cells[offset] === undefined) {
            offset++;
            continue;
          }
          json += separator + label;
          separator = ",";
          write();
        }
        json += "}";
      }
    }
  }
  while (offset < cells.length) {
    write();
    json += "\n";
    if (json.length >= 128 * 1024) {
      yield Buffer.from(json);
      json = "";
    }
  }
  if (json) yield Buffer.from(json);
}

// Release each private block as soon as its last record has been encoded.
function* sessionBytes(blocks: Cell[][]): Generator<void, Buffer> {
  const parts: Buffer[] = [];
  for (const [i, cells] of blocks.entries()) {
    for (const part of encodeBlock(cells)) {
      parts.push(part);
      yield;
    }
    blocks[i] = [];
  }
  return yield* joinBlocks(parts);
}

export async function captureSession(entries: readonly unknown[]): Promise<Buffer> {
  if (entries.length < 128) return Buffer.from(entries.map(canonicalJson).join("\n") + "\n");
  return finishReplay(sessionBytes(captureEntries(entries)));
}
