import { coreStateSchema, type CoreState } from "../contracts/lifecycle.ts";
import type { Checkpoint } from "../contracts/storage.ts";
import { isFrozenSnapshot, snapshotTables } from "../core/snapshot.ts";

type Table = (typeof snapshotTables)[number];
type Captured = {
  run: string;
  revision: number;
  encode(header: Checkpoint): Buffer;
};
type CachedRow = { table: Table; key: string; bytes: Buffer };
const comma = Buffer.from(",");
const end = Buffer.from("}");

// V1 state tables are independent records. Validate all metadata and every
// new row with the ordinary schema. Reuse a row's exact encoded bytes only
// for the same table, key and deeply frozen snapshot value in this store.
export class CheckpointEncoder {
  private readonly rows = new WeakMap<object, CachedRow>();

  capture(state: CoreState): Captured {
    if (!isFrozenSnapshot(state)) {
      const snapshot = coreStateSchema.parse(state);
      return {
        run: snapshot.run,
        revision: snapshot.revision,
        encode: (header) => Buffer.from(JSON.stringify({ ...header, snapshot })),
      };
    }

    const pending = { ...state };
    const tables = new Map<string, { name: Table; entries: (Buffer | string)[] }>();
    for (const name of snapshotTables) {
      const changed: Record<string, object> = Object.create(null);
      const entries: (Buffer | string)[] = [];
      const table = state[name];
      for (const key of Object.keys(table)) {
        const row = table[key];
        const saved = this.rows.get(row);
        if (saved && saved.table === name && saved.key === key) entries.push(saved.bytes);
        else {
          changed[key] = row;
          entries.push(key);
        }
      }
      Object.assign(pending, { [name]: changed });
      tables.set(name, { name, entries });
    }
    const checked = coreStateSchema.parse(pending);
    const parts: Buffer[] = [];
    for (const [field, value] of Object.entries(checked)) {
      if (value === undefined) continue;
      if (parts.length) parts.push(comma);
      const prefix = JSON.stringify(field) + ":";
      const table = tables.get(field);
      if (!table) {
        parts.push(Buffer.from(prefix + JSON.stringify(value)));
        continue;
      }
      parts.push(Buffer.from(prefix + "{"));
      const { name, entries } = table;
      const changes = checked[name];
      let first = true;
      for (const entry of entries) {
        let bytes: Buffer;
        if (typeof entry === "string") {
          // Honor keys excluded by the schema, including __proto__.
          if (!Object.hasOwn(changes, entry)) continue;
          bytes = Buffer.from(JSON.stringify(entry) + ":" + JSON.stringify(changes[entry]));
          this.rows.set(state[name][entry], { table: name, key: entry, bytes });
        } else bytes = entry;
        if (!first) parts.push(comma);
        parts.push(bytes);
        first = false;
      }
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
}
