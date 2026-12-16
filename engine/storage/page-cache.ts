import type { ArtifactPort } from "../contracts/backend.ts";
import { DomainError, type ArtifactRef } from "../contracts/common.ts";
import {
  FileComparison,
  fileVerifier,
  type ByteWindow,
  type FileVerifier,
} from "./artifact-reader.ts";
import { digestBytes, StorageError } from "./io.ts";

type Index<T> = {
  window(offset: number, size: number): ByteWindow | undefined;
  reopen(bytes: Buffer, start?: number): T;
};
type Snapshot<T> = { bytes: Buffer; value: T; file?: FileComparison } | Index<T>;
type Pending<T> = { window?: ByteWindow; result: Promise<T> };
type Entry<T> = { size: number; readers: WeakMap<ArtifactPort, Snapshot<T>> };
const byteLimit = 16 * 1024 * 1024;
type Decoder<T> = (
  bytes: Buffer,
  available: number,
) => {
  value: T;
  decodedBytes: number;
  // Only detached metadata can outlive an oversized input.
  index?: Index<T>;
};

// A port can return the same mutable array on every read. Compare every byte
// against a private verified copy or recheck the digest before using an index.
// Reader lifetime owns the content. The shared limits include abandoned cursors.
export class VerifiedPages<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly pending = new WeakMap<FileVerifier, Map<string, Pending<T>>>();
  private readonly decode: Decoder<T>;
  private readonly fileIndex?: Index<T>;
  private retained = 0;

  constructor(decode: Decoder<T>, fileIndex?: Index<T>) {
    this.decode = decode;
    this.fileIndex = fileIndex;
  }

  async read(artifacts: ArtifactPort, reference: ArtifactRef, offset?: number): Promise<T> {
    const { digest, size } = reference;
    const entry = this.entries.get(digest);
    const cached = entry?.readers.get(artifacts);
    const previous = cached && "bytes" in cached ? cached : undefined;
    const read = artifacts.read;
    const file = fileVerifier(read);
    const index = this.fileIndex ?? (cached && "reopen" in cached ? cached : undefined);
    const load = async (window?: ByteWindow) => {
      if (file && size > byteLimit) {
        const bytes = await file.verifiedWindow({ digest, size }, window);
        if (index) {
          if (entry && entry === this.entries.get(digest)) this.refresh(digest, entry);
          return index.reopen(bytes, window?.start);
        }
        return this.remember(artifacts, digest, bytes, true);
      }
      const input = file
        ? await file.read({ digest, size }, previous?.file)
        : await read.call(artifacts, { digest, size });
      return this.verify(artifacts, digest, size, input, file !== undefined);
    };
    if (!file || previous) return load();

    // A cold fan-out can allocate a whole artifact and parse it per reader.
    // Only combine requests for this exact file reader before opening the
    // path. Later calls, even during the read, must see replacements.
    let group = this.pending.get(file);
    if (!group) {
      group = new Map();
      this.pending.set(file, group);
    }
    const key = `${digest}/${size}`;
    const window = offset === undefined ? undefined : index?.window(offset, size);
    const queued = group.get(key);
    if (queued) {
      // Keep the span covering all waiting pages. A reader without an
      // index still needs the entire file for the initial decode.
      if (window && queued.window) {
        queued.window = {
          start: Math.min(queued.window.start, window.start),
          end: Math.max(queued.window.end, window.end),
        };
      } else queued.window = undefined;
      return queued.result;
    }
    const pending: Pending<T> = {
      window,
      result: Promise.resolve().then(() => {
        group.delete(key);
        return load(pending.window);
      }),
    };
    group.set(key, pending);
    return pending.result;
  }

  private verify(
    artifacts: ArtifactPort,
    digest: string,
    size: number,
    input: Uint8Array,
    fromFile: boolean,
  ): T {
    const entry = this.entries.get(digest);
    const cached = entry?.readers.get(artifacts);
    if (
      entry &&
      cached &&
      "bytes" in cached &&
      cached.bytes.length === size &&
      cached.bytes.equals(input)
    ) {
      this.refresh(digest, entry);
      return cached.value;
    }

    // Buffer.from can follow a view’s valueOf to its mutable backing store.
    const bytes = fromFile && Buffer.isBuffer(input) ? input : Buffer.copyBytesFrom(input);
    if (bytes.length !== size || digestBytes(bytes) !== digest) {
      if (fromFile) throw new StorageError("conflict", `Referenced artifact is corrupt: ${digest}`);
      throw new DomainError("context_unavailable", "Retained artifact integrity failure");
    }
    if (entry && cached && "reopen" in cached) {
      this.refresh(digest, entry);
      return cached.reopen(bytes);
    }
    return this.remember(artifacts, digest, bytes, fromFile);
  }

  private remember(artifacts: ArtifactPort, digest: string, bytes: Buffer, fromFile: boolean): T {
    // Use readFile for files that fit in one block. Reserve scratch space only
    // when a block can replace repeated allocations of a larger buffer.
    const block = FileComparison.blockSize;
    const remaining = byteLimit - bytes.length;
    const reserve = fromFile && bytes.length > block && remaining >= block ? block : 0;
    const { value, decodedBytes, index } = this.decode(bytes, remaining - reserve);
    const content = bytes.length + decodedBytes;
    if (bytes.length < 12_000 || decodedBytes > byteLimit) return value;
    const file = reserve && content + block <= byteLimit ? new FileComparison(bytes) : undefined;
    let snapshot: Snapshot<T>;
    let cost: number;
    if (content <= byteLimit) {
      snapshot = { bytes, value, file };
      cost = content + (file ? block : 0);
    } else if (index) {
      snapshot = index;
      cost = decodedBytes;
    } else return value;
    if (this.entries.has(digest)) this.evict(digest);
    while (this.entries.size >= 32 || this.retained + cost > byteLimit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.evict(oldest);
    }
    const readers = new WeakMap([[artifacts, snapshot]]);
    this.entries.set(digest, { size: cost, readers });
    this.retained += cost;
    return value;
  }

  private refresh(digest: string, entry: Entry<T>): void {
    this.entries.delete(digest);
    this.entries.set(digest, entry);
  }

  private evict(digest: string): void {
    this.retained -= this.entries.get(digest)?.size ?? 0;
    this.entries.delete(digest);
  }
}
