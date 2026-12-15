import type { ArtifactPort } from "../contracts/backend.ts";

type ArtifactWriter = { putArtifact: ArtifactPort["put"] };

// Only the resolver port passed by Runtime can group these publications.
// A wrapper may need the previous write to finish before the next call.
const writers = new WeakMap<ArtifactWriter, ArtifactPort["put"]>();

export function artifactWriter(putArtifact: ArtifactPort["put"]): ArtifactWriter {
  const writer = { putArtifact };
  writers.set(writer, putArtifact);
  return writer;
}

export function supportsWriteBatch(writer: ArtifactWriter): boolean {
  const original = writers.get(writer);
  return (
    original !== undefined &&
    Object.getOwnPropertyDescriptor(writer, "putArtifact")?.value === original
  );
}

// Keep open files and the expected working set bounded. A single large file
// still gets processed in full, alone.
export function* fileBatches<T>(
  items: Iterable<T>,
  options: { maxFiles: number; sizeOf?: (item: T) => number; isolate?: (item: T) => boolean },
): Generator<T[]> {
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (options.isolate?.(item)) {
      if (batch.length) yield batch;
      batch = [];
      bytes = 0;
      yield [item];
      continue;
    }
    const size = options.sizeOf?.(item) ?? 0;
    if (batch.length && (batch.length >= options.maxFiles || bytes + size > 8 * 1024 * 1024)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length) yield batch;
}

// Drain siblings before letting the caller release resources or report
// failure. Return values and errors in input order, independent of IO timing.
export async function mapFileBatch<T, R>(
  batch: readonly T[],
  operation: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = await Promise.allSettled(
    batch.map(async (item, index) => operation(item, index)),
  );
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
