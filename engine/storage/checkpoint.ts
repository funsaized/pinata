import { setImmediate } from "node:timers/promises";
import { coreStateSchema, type CoreState } from "../contracts/lifecycle.ts";
import type { Checkpoint } from "../contracts/storage.ts";
import { isFrozenSnapshot, isRowTable, snapshotTables } from "../core/snapshot.ts";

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

// V1 state tables are independent records. Validate all metadata and every
// new row with the ordinary schema. Reuse a row's exact encoded bytes only
// for the same table, key and deeply frozen snapshot value in this store.
export class CheckpointEncoder {
  private readonly rows = new WeakMap<object, CachedRow>();

  capture(state: CoreState): Captured {
    const steps = this.build(state);
    let next = steps.next();
    while (!next.done) next = steps.next();
    return next.value;
  }

  async captureForWrite(state: CoreState): Promise<Captured> {
    const steps = this.build(state);
    let until = performance.now() + 5;
    let next = steps.next();
    while (!next.done) {
      if (performance.now() >= until) {
        await setImmediate();
        until = performance.now() + 5;
      }
      next = steps.next();
    }
    return next.value;
  }

  private *build(state: CoreState): Generator<void, Captured> {
    if (!isFrozenSnapshot(state)) {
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
        this.appendRows(parts, field, state[field], keys, offset);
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
  ): void {
    const stop = Math.min(keys.length, offset + rowsPerBatch);
    const pending: (Buffer | string)[] = [];
    let changes: Record<string, object> | undefined;
    for (let index = offset; index < stop; index++) {
      const key = keys[index];
      const row = table[key];
      const saved = this.rows.get(row);
      if (saved && saved.table === name && saved.key === key) {
        // Append the cached prefix directly. After a miss retain order
        // until the new rows have been checked together.
        if (changes) pending.push(saved.bytes);
        else parts.push(saved.bytes);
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
      this.rows.set(table[entry], { table: name, key: entry, bytes });
      parts.push(bytes);
    }
  }
}
