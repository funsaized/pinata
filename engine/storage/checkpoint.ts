import type { Hash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { coreStateSchema, type CoreState } from "../contracts/lifecycle.ts";
import type { Checkpoint, JournalFrame } from "../contracts/storage.ts";
import {
  isFrozenSnapshot,
  isRowTable,
  snapshotTables,
  type StateSnapshots,
} from "../core/snapshot.ts";
import { replaceProjection, StorageError, type FaultHook } from "./io.ts";

type Table = (typeof snapshotTables)[number] | "latest";
type Captured = {
  run: string;
  revision: number;
  encode(header: Checkpoint): Buffer;
  publish(header: Checkpoint, path: string, fault?: FaultHook): Promise<void>;
};
type Batch = {
  keys: string[];
  rows: (object | number)[];
  offsets: number[];
  bytes: Buffer;
};
const comma = Buffer.from(",");
const end = Buffer.from("}");
const emptyTables = Object.fromEntries(snapshotTables.map((name) => [name, {}]));
const rowsPerBatch = 64;

function snapshotPrefix(header: Checkpoint): Buffer {
  return Buffer.from(JSON.stringify(header).slice(0, -1) + ',"snapshot":{');
}

type Cursor = { revision: number; offset: number };

// This prefix is just a hint for the encoder below. Small, reordered
// and legacy files go straight to the regular checkpoint parser.
export function checkpointCursor(
  bytes: Buffer,
  frames: readonly JournalFrame[],
): Cursor | undefined {
  if (bytes.length < 256 * 1024) return;
  const match = /^\{"schemaVersion":1,"revision":(\d+),/.exec(bytes.toString("utf8", 0, 64));
  if (!match) return;
  const revision = Number(match[1]);
  if (revision > frames.length) return;
  const digest = revision ? frames[revision - 1].digest : "";
  const prefix = snapshotPrefix({ schemaVersion: 1, revision, digest, projection: "core" });
  if (bytes.subarray(0, prefix.length).equals(prefix)) return { revision, offset: prefix.length };
}

// Encode from semantic replay, checking that schema validation neither
// drops nor changes any row. The file must match every byte including EOF.
export function* matchesCheckpoint(
  bytes: Buffer,
  cursor: Cursor,
  state: CoreState,
  fingerprint?: Hash,
): Generator<void, boolean> {
  let offset = cursor.offset;
  fingerprint?.update(bytes.subarray(0, offset));
  function matches(text: string): boolean {
    const part = Buffer.from(text);
    const start = offset;
    offset += part.length;
    if (!bytes.subarray(start, offset).equals(part)) return false;
    fingerprint?.update(part);
    return true;
  }

  const metadata = { ...state, ...emptyTables };
  const checked = coreStateSchema.parse(metadata);
  if (checked.revision !== cursor.revision || !isDeepStrictEqual(checked, metadata)) return false;
  let separator = "";
  for (const [field, value] of Object.entries(checked)) {
    if (value === undefined) continue;
    if (!matches(separator + JSON.stringify(field) + ":")) return false;
    separator = ",";
    if (!isRowTable(field)) {
      if (!matches(JSON.stringify(value))) return false;
      continue;
    }
    if (!matches("{")) return false;
    const table = state[field];
    const keys = Object.keys(table);
    for (let i = 0; i < keys.length; i += rowsPerBatch) {
      const batch = keys.slice(i, i + rowsPerBatch);
      const rows = Object.fromEntries(batch.map((key) => [key, table[key]]));
      const parsed = coreStateSchema.shape[field].parse(rows);
      if (!isDeepStrictEqual(parsed, rows)) return false;
      if (!matches((i ? "," : "") + JSON.stringify(parsed).slice(1, -1))) return false;
      yield;
    }
    if (!matches("}")) return false;
  }
  return matches("}}") && offset === bytes.length;
}

// Keep cached blocks private. Callers of encode get their own bytes. The
// writer can use the vector directly through the same atomic replacement.
function captured(state: CoreState, blocks: (header: Checkpoint) => Buffer[]): Captured {
  return {
    run: state.run,
    revision: state.revision,
    encode: (header) => Buffer.concat(blocks(header)),
    publish: (header, path, fault) => replaceProjection(path, blocks(header), "checkpoint", fault),
  };
}

// One validated receipt can contain the entire team twice. Split its
// arrays without changing field order or the omission of optional values.
function* encodeReceipt(key: string, row: CoreState["receipts"][string]): Generator<void, Buffer> {
  const prefix = "," + JSON.stringify(key) + ":";
  if (row.receipt.resolved.length < 256) return Buffer.from(prefix + JSON.stringify(row));
  const parts = [
    Buffer.from(prefix + '{"payloadDigest":' + JSON.stringify(row.payloadDigest) + ',"receipt":{'),
  ];
  let separator = "";
  for (const [field, value] of Object.entries(row.receipt)) {
    if (value === undefined) continue;
    const start = separator + JSON.stringify(field) + ":";
    separator = ",";
    if (!Array.isArray(value)) {
      parts.push(Buffer.from(start + JSON.stringify(value)));
      continue;
    }
    parts.push(Buffer.from(start + "["));
    for (let i = 0; i < value.length; i += 128) {
      const group = value.slice(i, i + 128);
      parts.push(Buffer.from((i ? "," : "") + JSON.stringify(group).slice(1, -1)));
      yield;
    }
    parts.push(Buffer.from("]"));
  }
  parts.push(Buffer.from("}}"));
  return Buffer.concat(parts);
}

// Per owner, retain the last encoding of each table. The reducer replaces a
// row on every change, including the outer attempt on a response edit.
// The store checks the publication between slices. Unowned input goes
// through a full synchronous parse and never enters this cache.
export class CheckpointEncoder {
  private readonly byOwner = new WeakMap<object, Map<Table, Batch[]>>();

  capture(state: CoreState): Captured {
    const steps = this.build(state);
    let next = steps.next();
    while (!next.done) next = steps.next();
    return next.value;
  }

  async captureForWrite(state: CoreState, snapshots?: StateSnapshots): Promise<Captured> {
    const steps = this.build(state, snapshots);
    for (;;) {
      if (snapshots && !snapshots.current(state))
        throw new StorageError("conflict", "Checkpoint projection changed during capture");
      const until = performance.now() + 0.5;
      do {
        const next = steps.next();
        if (next.done) return next.value;
      } while (performance.now() < until);
      await setImmediate();
    }
  }

  private *build(state: CoreState, snapshots?: StateSnapshots): Generator<void, Captured> {
    if (
      (!snapshots && !isFrozenSnapshot(state)) ||
      !state.latest ||
      typeof state.latest !== "object" ||
      Array.isArray(state.latest)
    ) {
      const snapshot = coreStateSchema.parse(state);
      return captured(snapshot, (header) => [Buffer.from(JSON.stringify({ ...header, snapshot }))]);
    }

    // Immutable views can share the encoder's cache. A private row only
    // has stable identity within its writer's lifetime.
    const owner = snapshots ?? this;
    const cache = this.byOwner.get(owner) ?? new Map<Table, Batch[]>();
    this.byOwner.set(owner, cache);
    const checked = coreStateSchema.parse({ ...state, ...emptyTables, latest: {} });
    const parts: Buffer[] = [];
    for (const [field, value] of Object.entries(checked)) {
      if (value === undefined) continue;
      if (parts.length) parts.push(comma);
      const prefix = JSON.stringify(field) + ":";
      if (field !== "latest" && !isRowTable(field)) {
        parts.push(Buffer.from(prefix + JSON.stringify(value)));
        continue;
      }
      parts.push(Buffer.from(prefix + "{"));
      const keys = Object.keys(state[field]);
      const first = parts.length;
      const prior = cache.get(field);
      const batches: Batch[] = [];
      for (let offset = 0; offset < keys.length; offset += rowsPerBatch) {
        const batch = yield* this.batch(
          state,
          field,
          keys,
          offset,
          prior?.[batches.length],
          snapshots,
        );
        batches.push(batch);
        if (batch.bytes.length) parts.push(batch.bytes);
        yield;
      }
      cache.set(field, batches);
      // Each cached entry includes its separator. Drop just the first
      // comma, even when an earlier key was excluded by the schema.
      if (parts.length > first) parts[first] = parts[first].subarray(1);
      parts.push(end);
    }
    return captured(checked, (header) => [snapshotPrefix(header), ...parts, end, end]);
  }

  private *batch(
    state: CoreState,
    name: Table,
    keys: string[],
    offset: number,
    prior?: Batch,
    snapshots?: StateSnapshots,
  ): Generator<void, Batch> {
    const table = state[name];
    const length = Math.min(rowsPerBatch, keys.length - offset);
    if (
      prior?.keys.length === length &&
      prior.keys.every((key, i) => key === keys[offset + i] && prior.rows[i] === table[key])
    )
      return prior;

    const names = keys.slice(offset, offset + length);
    const rows = names.map((key) => table[key]);
    const parts: Buffer[] = [];
    let changes: Record<string, unknown> | undefined;
    for (const [i, key] of names.entries()) {
      const row = rows[i];
      if (prior?.keys[i] === key && prior.rows[i] === row) {
        parts[i] = prior.bytes.subarray(prior.offsets[i], prior.offsets[i + 1]);
        continue;
      }
      if (snapshots && key !== "__proto__" && name !== "latest") {
        const receipt = name === "receipts" && snapshots.validatedReceipt(state.receipts[key]);
        if (receipt) {
          parts[i] = yield* encodeReceipt(key, receipt);
          continue;
        }
        if (typeof row === "object" && snapshots.validated(row, name)) {
          parts[i] = Buffer.from("," + JSON.stringify(key) + ":" + JSON.stringify(row));
          continue;
        }
      }
      changes ??= Object.create(null) as Record<string, unknown>;
      changes[key] = row;
    }
    if (changes) {
      const parsed = coreStateSchema.shape[name].parse(changes);
      for (const [i, key] of names.entries()) {
        if (parts[i]) continue;
        // Preserve the schema's treatment of excluded keys, including __proto__.
        parts[i] = Object.hasOwn(parsed, key)
          ? Buffer.from("," + JSON.stringify(key) + ":" + JSON.stringify(parsed[key]))
          : Buffer.alloc(0);
      }
    }

    // A small long-lived batch must not pin a slab of temporary row bytes.
    const offsets = [0];
    for (const part of parts) offsets.push(offsets[offsets.length - 1] + part.length);
    const bytes = Buffer.alloc(offsets[length]);
    for (const [i, part] of parts.entries()) bytes.set(part, offsets[i]);
    return { keys: names, rows, offsets, bytes };
  }
}
