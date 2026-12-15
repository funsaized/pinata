import type { CoreState } from "../contracts/lifecycle.ts";

// Acceptance fixes sequence numbers for the lifetime of the run. Store
// only nonempty ranges, so an old snapshot with gaps costs no extra space.
export const pageSize = 128;
type Page = { number: number; ids: string[] };
export type Keys = { readonly pages: readonly Page[]; readonly length: number };

function rangeOf(state: CoreState, key: string): number {
  return Math.floor((state.assignments[key].sequence - 1) / pageSize);
}

function seal(pages: Page[], length: number, changed: Page[]): Keys {
  for (const page of changed) {
    Object.freeze(page.ids);
    Object.freeze(page);
  }
  return Object.freeze({ pages: Object.freeze(pages), length });
}

export function makeKeys(state: CoreState, ids: readonly string[]): Keys {
  const pages: Page[] = [];
  let tail: Page | undefined;
  for (const key of ids) {
    const number = rangeOf(state, key);
    if (tail?.number !== number) {
      tail = { number, ids: [] };
      pages.push(tail);
    }
    tail.ids.push(key);
  }
  return seal(pages, ids.length, pages);
}

function lowerBound<T>(rows: readonly T[], value: number, read: (row: T) => number): number {
  let low = 0;
  let high = rows.length;
  if (high && read(rows[high - 1]) < value) return high;
  while (low < high) {
    const middle = low + ((high - low) >>> 1);
    if (read(rows[middle]) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

// Keep earlier revisions intact. Fork the directory and each affected
// page at most once, even when a single result releases a large team.
export function membership(
  keys: Keys,
  state: CoreState,
  affected: Set<string> | readonly string[],
  present: (key: string) => boolean,
): Keys {
  let pages: Page[] | undefined;
  let length = keys.length;
  const changed: Page[] = [];
  const sequence = (key: string) => state.assignments[key].sequence;
  for (const key of affected) {
    const include = present(key);
    if (!include && !length) continue;
    const number = rangeOf(state, key);
    const current = pages ?? keys.pages;
    const index = lowerBound(current, number, (page) => page.number);
    let page = current[index];
    if (!page || page.number !== number) {
      if (!include) continue;
      pages ??= [...current];
      page = { number, ids: [key] };
      changed.push(page);
      pages.splice(index, 0, page);
      length++;
      continue;
    }
    const at = lowerBound(page.ids, sequence(key), sequence);
    if ((page.ids[at] === key) === include) continue;
    pages ??= [...current];
    if (Object.isFrozen(page)) {
      page = { number, ids: [...page.ids] };
      changed.push(page);
      pages[index] = page;
    }
    if (include) {
      page.ids.splice(at, 0, key);
      length++;
    } else {
      page.ids.splice(at, 1);
      if (!page.ids.length) pages.splice(index, 1);
      length--;
    }
  }
  return pages ? seal(pages, length, changed) : keys;
}

const flattened = new WeakMap<Keys, readonly string[]>();
const empty: readonly string[] = Object.freeze([]);

export function keyArray(keys: Keys, limit = Infinity): readonly string[] {
  if (!keys.length || !(limit >= 1)) return empty;
  const size = Math.min(keys.length, Math.trunc(limit));
  if (size === keys.length && keys.pages.length === 1) return keys.pages[0].ids;
  const cached = flattened.get(keys);
  if (cached) return size === keys.length ? cached : Object.freeze(cached.slice(0, size));
  const ids: string[] = [];
  ids.length = size;
  let offset = 0;
  for (const page of keys.pages) {
    const count = Math.min(page.ids.length, size - offset);
    for (let i = 0; i < count; i++) ids[offset++] = page.ids[i];
    if (offset === size) break;
  }
  Object.freeze(ids);
  if (size === keys.length) flattened.set(keys, ids);
  return ids;
}

// Capacity can change without a queue edit. Cache only the last boundary
// for this exact set. Many rows in one frame can ask the same question.
const boundary = new WeakMap<Keys, { available: number; sequence: number }>();

// The caller already checked eligibility. Resolve a short prefix directly
// and avoid flattening thousands of IDs for one scheduling decision.
export function inFirst(keys: Keys, state: CoreState, key: string, available: number): boolean {
  if (!available) return false;
  if (available >= keys.length) return true;
  const sequence = state.assignments[key].sequence;
  const first = keys.pages[0].ids;
  if (available <= first.length)
    return state.assignments[first[available - 1]].sequence >= sequence;
  const prior = boundary.get(keys);
  if (prior?.available === available) return prior.sequence >= sequence;
  let remaining = available;
  for (const { ids } of keys.pages) {
    if (remaining <= ids.length) {
      const last = state.assignments[ids[remaining - 1]].sequence;
      boundary.set(keys, { available, sequence: last });
      return last >= sequence;
    }
    remaining -= ids.length;
  }
  return false;
}
