import { setImmediate } from "node:timers/promises";
import { coreStateSchema, type CoreState } from "../contracts/lifecycle.ts";
import type { Checkpoint } from "../contracts/storage.ts";
import {
  isFrozenSnapshot,
  isRowTable,
  snapshotTables,
  type StateSnapshots,
} from "../core/snapshot.ts";
import { StorageError } from "./io.ts";

type Table = (typeof snapshotTables)[number];
type Captured = {
  run: string;
  revision: number;
  encode(header: Checkpoint): Buffer;
};
type CachedRow = { table: Table; key: string; bytes: Buffer };
const comma = Buffer.from(",");
const end = Buffer.from("}");
const emptyTables = Object.fromEntries(snapshotTables.map((name) => [name, {}]));
const rowsPerBatch = 64;

// V1 state tables are independent records. Validate all metadata and any
// rows not already checked by that exact schema. Encoded bytes are reusable
// only for the same table, key and deeply frozen row in this store.
export class CheckpointEncoder {
  private readonly rows = new WeakMap<object, CachedRow>();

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
      const until = performance.now() + 2;
      do {
        const next = steps.next();
        if (next.done) return next.value;
      } while (performance.now() < until);
      await setImmediate();
    }
  }

  private *build(state: CoreState, snapshots?: StateSnapshots): Generator<void, Captured> {
    if (!snapshots && !isFrozenSnapshot(state)) {
      const snapshot = coreStateSchema.parse(state);
      return {
        run: snapshot.run,
        revision: snapshot.revision,
        encode: (header) => Buffer.from(JSON.stringify({ ...header, snapshot })),
      };
    }

    const checked = coreStateSchema.parse({ ...state, ...emptyTables });
    const parts: Buffer[] = [];
    for (const [field, value] of Object.entries(checked)) {
      if (value === undefined) continue;
      if (parts.length) parts.push(comma);
      const prefix = JSON.stringify(field) + ":";
      if (!isRowTable(field)) {
        parts.push(Buffer.from(prefix + JSON.stringify(value)));
        continue;
      }
      parts.push(Buffer.from(prefix + "{"));
      const keys = Object.keys(state[field]);
      const first = parts.length;
      for (let offset = 0; offset < keys.length; offset += rowsPerBatch) {
        this.appendRows(parts, field, state[field], keys, offset, snapshots);
        yield;
      }
      // Each cached entry includes its separator. Drop just the first
      // comma, even when an earlier key was excluded by the schema.
      if (parts.length > first) parts[first] = parts[first].subarray(1);
      parts.push(end);
    }
    return {
      run: checked.run,
      revision: checked.revision,
      encode(header) {
        const start = Buffer.from(JSON.stringify(header).slice(0, -1) + ',"snapshot":{');
        return Buffer.concat([start, ...parts, end, end]);
      },
    };
  }

  private appendRows(
    parts: Buffer[],
    name: Table,
    table: CoreState[Table],
    keys: string[],
    offset: number,
    snapshots?: StateSnapshots,
  ): void {
    const stop = Math.min(keys.length, offset + rowsPerBatch);
    const pending: (Buffer | string)[] = [];
    let changes: Record<string, object> | undefined;
    for (let index = offset; index < stop; index++) {
      const key = keys[index];
      const row = snapshots ? snapshots.checkpointRow(table[key]) : table[key];
      const saved = this.rows.get(row);
      let bytes = saved?.table === name && saved.key === key ? saved.bytes : undefined;
      if (!bytes && key !== "__proto__" && snapshots?.validated(row, name)) {
        bytes = Buffer.from("," + JSON.stringify(key) + ":" + JSON.stringify(row));
        this.rows.set(row, { table: name, key, bytes });
      }
      if (bytes) {
        // Append the cached prefix directly. After a miss retain order
        // until the new rows have been checked together.
        if (changes) pending.push(bytes);
        else parts.push(bytes);
        continue;
      }
      changes ??= Object.create(null) as Record<string, object>;
      changes[key] = row;
      pending.push(key);
    }
    if (!changes) return;
    const parsed = coreStateSchema.shape[name].parse(changes);
    for (const entry of pending) {
      if (typeof entry !== "string") {
        parts.push(entry);
        continue;
      }
      // Honor keys excluded by the schema, including __proto__.
      if (!Object.hasOwn(parsed, entry)) continue;
      const bytes = Buffer.from("," + JSON.stringify(entry) + ":" + JSON.stringify(parsed[entry]));
      this.rows.set(changes[entry], { table: name, key: entry, bytes });
      parts.push(bytes);
    }
  }
}
