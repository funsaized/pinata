import { isUtf8 } from "node:buffer";
import type { WorkerExtension } from "./resources.ts";
import type { BackendLaunch } from "../contracts/backend.ts";
import { assignmentKey, DomainError } from "../contracts/common.ts";
import { canonicalJson } from "../contracts/digest.ts";
import {
  dependencyQuerySchema,
  type DependencyPage,
  type DependencyPreview,
} from "../contracts/dependencies.ts";
import { resultSchema } from "../contracts/lifecycle.ts";
import { piParameters } from "../pi/schema.ts";
import { VerifiedPages } from "../storage/page-cache.ts";

export const dependencyTool = "pinata_dependency";
const entriesPerPage = 8;
const summaryLength = 512;
const resultPageLength = 12_000;
const contentBytes = 32_768;

type IndexedResult = {
  bytes: Buffer;
  origin: number;
  length: number;
  units: Uint32Array;
  offsets: Uint32Array;
};

// Capture only the index. A page must never keep a whole oversized
// dependency alive after its reader has dropped the original bytes.
function indexedReader(key: string, length: number, units: Uint32Array, offsets: Uint32Array) {
  return {
    window(offset: number, size: number) {
      if (offset > length) return;
      const block = Math.floor(offset / resultPageLength);
      return { start: offsets[block], end: offsets[block + 2] ?? size };
    },
    reopen(bytes: Buffer, origin = 0) {
      return { key, source: { bytes, origin, length, units, offsets } };
    },
  };
}

const verified = new VerifiedPages<{
  key: string;
  source: string | IndexedResult;
  detach?: boolean;
}>((bytes, available) => {
  const text = bytes.toString("utf8");
  const result = resultSchema.parse(JSON.parse(text));
  const key = assignmentKey(result.ref);
  const decodedBytes = 2 * (text.length + key.length);
  // Larger results can fit as verified UTF-8 plus two offsets per page.
  // Preserve Buffer's replacement semantics for malformed historical UTF-8.
  const blocks = 1 + Math.floor(text.length / resultPageLength);
  const cost = 2 * key.length + 2 * blocks * Uint32Array.BYTES_PER_ELEMENT;
  if (decodedBytes <= available || !isUtf8(bytes))
    return { value: { key, source: text, detach: decodedBytes > available }, decodedBytes };
  const units = new Uint32Array(blocks);
  const offsets = new Uint32Array(blocks);
  for (let i = 1; i < blocks; i++) {
    units[i] = endOfPage(text, 0, i * resultPageLength);
    offsets[i] = offsets[i - 1] + Buffer.byteLength(text.slice(units[i - 1], units[i]));
  }
  const index = indexedReader(key, text.length, units, offsets);
  return { value: index.reopen(bytes), decodedBytes: cost, index };
});

function endOfPage(text: string, offset: number, length: number): number {
  const end = Math.min(text.length, offset + length);
  // Keep UTF-16 surrogate pairs together so each model-facing page is readable.
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}

type FullDependency = BackendLaunch["brief"]["dependencies"][number];
export type SessionLaunch = Omit<BackendLaunch, "brief"> & {
  brief: Omit<BackendLaunch["brief"], "dependencies"> & {
    dependencies: Array<FullDependency | DependencyPreview>;
  };
};

export function dependencyPreview({ ref, result, artifact }: FullDependency): DependencyPreview {
  const end = endOfPage(result.summary, 0, summaryLength);
  return {
    ref,
    execution: result.execution,
    summary: result.summary.slice(0, end),
    summaryComplete: end === result.summary.length,
    artifact,
  };
}

type Dependencies = SessionLaunch["brief"]["dependencies"];
type ListPage = Extract<DependencyPage, { kind: "list" }>;
type EncodedPage<T = DependencyPage> = { page: T; content: string };

export function dependencyList(dependencies: Dependencies, offset = 0): ListPage {
  return listPage(dependencies, offset).page;
}

function listPage(dependencies: Dependencies, offset: number): EncodedPage<ListPage> {
  if (offset > dependencies.length)
    throw new DomainError("invalid_input", "Dependency page offset exceeds the list length");
  // Try one encoding of the whole page. Bound even the first attempt for
  // very long run IDs. Each code unit costs at least one byte on the wire.
  const entries: DependencyPreview[] = [];
  let units = 0;
  for (const dependency of dependencies.slice(offset, offset + entriesPerPage)) {
    const preview = "result" in dependency ? dependencyPreview(dependency) : dependency;
    units += preview.ref.run.length + preview.summary.length;
    if (units > contentBytes) break;
    entries.push(preview);
  }
  while (entries.length || offset === dependencies.length) {
    const next = offset + entries.length;
    const page: ListPage = {
      kind: "list",
      offset,
      total: dependencies.length,
      entries,
      ...(next < dependencies.length ? { next } : {}),
    };
    const content = canonicalJson(page);
    if (Buffer.byteLength(content) <= contentBytes) return { page, content };
    entries.pop();
  }
  throw new DomainError("invalid_input", "Dependency reference exceeds the page metadata limit");
}

// Keep the first match in the current brief. A cached position cannot
// establish authority, and serializing every preceding key dominates large lists.
function findDependency(dependencies: Dependencies, requested: DependencyPreview["ref"]) {
  for (let i = 0; i < dependencies.length; i++) {
    const dependency = dependencies[i];
    const { ref } = dependency;
    if (
      ref.assignment === requested.assignment &&
      ref.worker === requested.worker &&
      ref.run === requested.run
    )
      return dependency;
  }
}

export async function readDependency(
  launch: Pick<SessionLaunch, "brief" | "artifacts">,
  input: unknown,
): Promise<DependencyPage> {
  return (await readPage(launch, input)).page;
}

async function readPage(
  launch: Pick<SessionLaunch, "brief" | "artifacts">,
  input: unknown,
): Promise<EncodedPage> {
  const query = dependencyQuerySchema.parse(input);
  if (query.kind === "list") return listPage(launch.brief.dependencies, query.offset);
  const dependency = findDependency(launch.brief.dependencies, query.ref);
  if (!dependency)
    throw new DomainError(
      "capability_denied",
      "Only this assignment's frozen dependency results are available",
    );
  const { source, key, detach } = await verified.read(
    launch.artifacts,
    dependency.artifact,
    query.offset,
  );
  if (key !== assignmentKey(query.ref))
    throw new DomainError(
      "context_unavailable",
      "Retained dependency artifact has a different assignment identity",
    );
  if (query.offset > source.length)
    throw new DomainError("invalid_input", "Use a returned dependency page offset");
  // The offset is in UTF-16 code units. An arbitrary page spans at most
  // two blocks, including boundaries moved back to keep a pair together.
  const block = Math.floor(query.offset / resultPageLength);
  const start = typeof source === "string" ? 0 : source.units[block];
  let text: string;
  if (typeof source === "string") text = source;
  else {
    const end = source.offsets[block + 2];
    text = source.bytes.toString(
      "utf8",
      source.offsets[block] - source.origin,
      end === undefined ? undefined : end - source.origin,
    );
  }
  const offset = query.offset - start;
  if (/[\uDC00-\uDFFF]/.test(text[offset] ?? ""))
    throw new DomainError("invalid_input", "Use a returned dependency page offset");
  let length = resultPageLength;
  for (;;) {
    const end = endOfPage(text, offset, length);
    const page: DependencyPage = {
      kind: "result",
      ref: dependency.ref,
      artifact: dependency.artifact,
      offset: query.offset,
      total: source.length,
      text: text.slice(offset, end),
      ...(start + end < source.length ? { next: start + end } : {}),
    };
    const content = canonicalJson(page);
    if (Buffer.byteLength(content) <= contentBytes) {
      // An uncached malformed input would otherwise stay alive via this slice.
      if (detach) page.text = Buffer.from(page.text).toString("utf8");
      return { page, content };
    }
    length = Math.floor(length / 2);
    if (length < 4)
      throw new DomainError(
        "invalid_input",
        "Dependency reference exceeds the page metadata limit",
      );
  }
}

// The closure exposes only references frozen into this launch. Model input cannot
// select another run's artifact or widen filesystem/tool authority.
export function dependencyExtension(launch: SessionLaunch): WorkerExtension {
  return (pi) => {
    pi.registerTool({
      name: dependencyTool,
      label: "Read dependency results",
      description:
        "List frozen dependency summaries or read one exact assignment's complete retained result in pages. Follow next as offset with the same kind/ref. Execution and reported checks are separate observations.",
      parameters: piParameters(dependencyQuerySchema),
      async execute(_id, input) {
        const { page, content } = await readPage(launch, input);
        return { content: [{ type: "text", text: content }], details: page };
      },
    });
  };
}
