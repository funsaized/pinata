import { isUtf8 } from "node:buffer";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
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
  length: number;
  units: Uint32Array;
  offsets: Uint32Array;
};

// Capture only the index. A page must never keep a whole oversized
// dependency alive after its reader has dropped the original bytes.
function indexedReader(key: string, length: number, units: Uint32Array, offsets: Uint32Array) {
  return (bytes: Buffer) => ({ key, source: { bytes, length, units, offsets } });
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
  const reopen = indexedReader(key, text.length, units, offsets);
  return { value: reopen(bytes), decodedBytes: cost, reopen };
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

export function dependencyList(
  dependencies: SessionLaunch["brief"]["dependencies"],
  offset = 0,
): Extract<DependencyPage, { kind: "list" }> {
  if (offset > dependencies.length)
    throw new DomainError("invalid_input", "Dependency page offset exceeds the list length");
  const entries: Extract<DependencyPage, { kind: "list" }>["entries"] = [];
  const page = (): Extract<DependencyPage, { kind: "list" }> => {
    const next = offset + entries.length;
    return {
      kind: "list",
      offset,
      total: dependencies.length,
      entries,
      ...(next < dependencies.length ? { next } : {}),
    };
  };
  for (const dependency of dependencies.slice(offset, offset + entriesPerPage)) {
    entries.push("result" in dependency ? dependencyPreview(dependency) : dependency);
    if (Buffer.byteLength(canonicalJson(page())) > contentBytes) {
      entries.pop();
      if (!entries.length)
        throw new DomainError(
          "invalid_input",
          "Dependency reference exceeds the page metadata limit",
        );
      break;
    }
  }
  return page();
}

export async function readDependency(
  launch: Pick<SessionLaunch, "brief" | "artifacts">,
  input: unknown,
): Promise<DependencyPage> {
  const query = dependencyQuerySchema.parse(input);
  if (query.kind === "list") return dependencyList(launch.brief.dependencies, query.offset);
  const requested = assignmentKey(query.ref);
  const dependency = launch.brief.dependencies.find(({ ref }) => assignmentKey(ref) === requested);
  if (!dependency)
    throw new DomainError(
      "capability_denied",
      "Only this assignment's frozen dependency results are available",
    );
  const { source, key, detach } = await verified.read(launch.artifacts, dependency.artifact);
  if (key !== requested)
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
  const text =
    typeof source === "string"
      ? source
      : source.bytes.toString("utf8", source.offsets[block], source.offsets[block + 2]);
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
    if (Buffer.byteLength(canonicalJson(page)) <= contentBytes) {
      // An uncached malformed input would otherwise stay alive via this slice.
      if (detach) page.text = Buffer.from(page.text).toString("utf8");
      return page;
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
export function dependencyExtension(launch: SessionLaunch): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: dependencyTool,
      label: "Read dependency results",
      description:
        "List frozen dependency summaries or read one exact assignment's complete retained result in pages. Follow next as offset with the same kind/ref. Execution and reported checks are separate observations.",
      parameters: piParameters(dependencyQuerySchema),
      async execute(_id, input) {
        const page = await readDependency(launch, input);
        return { content: [{ type: "text", text: canonicalJson(page) }], details: page };
      },
    });
  };
}
