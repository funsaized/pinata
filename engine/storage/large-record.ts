import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { canonicalJson } from "../contracts/digest.ts";
import type { JournalRecord } from "../contracts/storage.ts";

// Only for detached, schema-checked journal data. Feed the same canonical
// bytes to SHA-256 in batches instead of building one string for the team.
export async function digestLargeRecord(record: JournalRecord): Promise<string> {
  return digestLargeFrame(record);
}

// Accept detached journal records and private JSON.parse results. Preserve
// canonical order and encoding even for damaged frames with extra keys.
export async function digestLargeFrame(
  record: unknown,
  until = performance.now() + 2,
): Promise<string> {
  const digest = createHash("sha256");
  const keysBySize = new Map<number, string[]>();
  for (const part of parts(record, keysBySize)) {
    digest.update(part);
    if (performance.now() >= until) {
      await setImmediate();
      until = performance.now() + 2;
    }
  }
  return digest.digest("hex");
}

const batchSize = 256;

function* parts(value: unknown, keysBySize: Map<number, string[]>): Generator<string> {
  if (typeof value === "string" && value.length >= 64 * 1024) {
    yield '"';
    let start = 0;
    while (start < value.length) {
      let end = Math.min(value.length, start + 32768);
      // A JSON boundary must not turn a pair into two lone surrogates.
      const last = value.charCodeAt(end - 1);
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
      yield JSON.stringify(value.slice(start, end)).slice(1, -1);
      start = end;
    }
    yield '"';
    return;
  }
  if (value === null || typeof value !== "object") {
    yield canonicalJson(value);
    return;
  }
  if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i += batchSize) {
      if (i) yield ",";
      const batch = value.slice(i, i + batchSize);
      yield encodeBatch(batch, keysBySize).slice(1, -1);
    }
    yield "]";
    return;
  }
  const fields = value as Record<string, unknown>;
  yield "{";
  let separator = "";
  for (const key of Object.keys(fields).sort()) {
    const field = fields[key];
    if (field === undefined) continue;
    yield separator + JSON.stringify(key) + ":";
    yield* parts(field, keysBySize);
    separator = ",";
  }
  yield "}";
}

function encodeBatch(rows: unknown[], keysBySize: Map<number, string[]>): string {
  let useCanonical = false;
  function order(value: unknown): unknown {
    if (value === null || typeof value !== "object" || useCanonical) return value;
    if (Array.isArray(value)) return value.map(order);
    const fields = value as Record<string, unknown>;
    const keys = Object.keys(fields);
    let sorted = keysBySize.get(keys.length);
    if (!sorted || !sorted.every((key) => Object.hasOwn(fields, key))) {
      // Integer keys would move to the front. Never assign __proto__.
      if (keys.some((key) => /^[0-9]/.test(key) || key === "__proto__")) {
        useCanonical = true;
        return value;
      }
      sorted = keys.sort();
      keysBySize.set(keys.length, sorted);
    }
    const ordered: Record<string, unknown> = {};
    for (const key of sorted) ordered[key] = order(fields[key]);
    return ordered;
  }
  const ordered = rows.map(order);
  return useCanonical ? canonicalJson(rows) : JSON.stringify(ordered);
}
