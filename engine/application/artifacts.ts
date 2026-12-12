import { join } from "node:path";
import type { ApplicationChange } from "../contracts/application.ts";
import type { ArtifactPort } from "../contracts/backend.ts";
import { artifactRefSchema, DomainError, type ArtifactRef } from "../contracts/common.ts";
import {
  digestBytes,
  publishImmutable,
  readOptional,
  StorageError,
  type FaultHook,
} from "../storage/io.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import { verifiedArtifact } from "./files.ts";

type Selection = ArtifactPort & {
  retainChanges(changes: ApplicationChange[], signal?: AbortSignal): Promise<void>;
};
export type ApplicationArtifacts = ArtifactPort & { selection(): Selection };

// The checkout journal outlives any one run. Keep its content and helper evidence
// beside it, while preserving run-local references returned to workspace callers.
export function applicationArtifacts(
  directory: string,
  source: ArtifactPort,
  fault?: FaultHook,
): ApplicationArtifacts {
  const retain = async (bytes: Uint8Array, digest = digestBytes(bytes)) => {
    const reference = { digest, size: bytes.byteLength };
    await publishImmutable(
      join(directory, "artifacts", reference.digest),
      bytes,
      "application.artifact",
      fault,
    );
    return reference;
  };
  const publish = async (bytes: Uint8Array, expected?: string) => {
    const reference = await source.put(bytes);
    const digest = digestBytes(bytes);
    if (
      reference.digest !== digest ||
      reference.size !== bytes.byteLength ||
      (expected !== undefined && expected !== digest)
    )
      throw new DomainError("conflict", "Run artifact publication returned a different identity");
    return digest;
  };
  const journal: ApplicationArtifacts = {
    async put(bytes) {
      const digest = await publish(bytes);
      return retain(bytes, digest);
    },
    async read(input) {
      const reference = artifactRefSchema.parse(input);
      const retained = await readOptional(join(directory, "artifacts", reference.digest));
      if (retained) {
        if (retained.length !== reference.size || digestBytes(retained) !== reference.digest)
          throw new DomainError("conflict", `Application artifact is corrupt: ${reference.digest}`);
        return retained;
      }
      let bytes: Uint8Array;
      try {
        bytes = await verifiedArtifact(source, reference);
      } catch (cause) {
        throw new StorageError(
          "conflict",
          `Application artifact is unavailable in this checkout and run: ${reference.digest}. Reopen the originating run to retain legacy application evidence before using another run.`,
          { cause },
        );
      }
      await retain(bytes);
      return bytes;
    },
    // Selection needs both complete trees. Only the delta belongs to the
    // checkout journal. Keep the run's own immutable files and verify any
    // prior checkout copy, including unchanged files in an older operation.
    selection() {
      const captured = new Set<string>();
      return {
        async put(bytes) {
          const digest = digestBytes(bytes);
          const ref = { digest, size: bytes.byteLength };
          if (captured.has(digest)) {
            const current = await source.read(ref);
            if (Buffer.compare(current, bytes) !== 0)
              throw new DomainError("conflict", `Run artifact changed during selection: ${digest}`);
          } else {
            await publish(bytes, digest);
            captured.add(digest);
          }
          const retained = await readOptional(join(directory, "artifacts", digest));
          if (retained && !retained.equals(bytes))
            throw new DomainError("conflict", `Application artifact is corrupt: ${digest}`);
          return ref;
        },
        read(ref) {
          return captured.has(ref.digest) ? verifiedArtifact(source, ref) : journal.read(ref);
        },
        async retainChanges(changes, signal) {
          const refs = new Map<string, ArtifactRef>();
          for (const { before, after } of changes)
            for (const file of [before, after]) if (file) refs.set(file.blob.digest, file.blob);
          for (const batch of fileBatches(refs.values(), {
            maxFiles: 32,
            sizeOf: (ref) => ref.size,
          })) {
            signal?.throwIfAborted();
            await mapFileBatch(batch, async (ref) =>
              retain(await verifiedArtifact(source, ref), ref.digest),
            );
          }
        },
      };
    },
  };
  return journal;
}
