import type { ArtifactPort } from "../contracts/backend.ts";
import { DomainError, type ArtifactRef } from "../contracts/common.ts";
import { FileComparison, fileVerifier, type FileVerifier } from "./journal.ts";
import { digestBytes, StorageError } from "./io.ts";

type Snapshot<T> = { bytes: Buffer; value: T; file?: FileComparison };
type Entry<T> = { size: number; readers: WeakMap<ArtifactPort, Snapshot<T>> };
const byteLimit = 16 * 1024 * 1024;
type Decoder<T> = (bytes: Buffer, available: number) => { value: T; decodedBytes: number };

// A port can return the same mutable array on every read. Compare every byte
// against a private verified copy before reusing its decoded representation.
// Reader lifetime owns the content. The shared limits include abandoned cursors.
export class VerifiedPages<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly pending = new WeakMap<FileVerifier, Map<string, Promise<T>>>();
  private readonly decode: Decoder<T>;
  private retained = 0;

  constructor(decode: Decoder<T>) {
    this.decode = decode;
  }

  async read(artifacts: ArtifactPort, reference: ArtifactRef): Promise<T> {
    const { digest, size } = reference;
    const previous = this.entries.get(digest)?.readers.get(artifacts);
    const read = artifacts.read;
    const file = fileVerifier(read);
    const load = async () => {
      const input = file
        ? await file({ digest, size }, previous?.file)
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
    const queued = group.get(key);
    if (queued) return queued;
    const result = Promise.resolve().then(() => {
      group.delete(key);
      return load();
    });
    group.set(key, result);
    return result;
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
    if (entry && cached && cached.bytes.length === size && cached.bytes.equals(input)) {
      this.entries.delete(digest);
      this.entries.set(digest, entry);
      return cached.value;
    }

    const bytes = fromFile && Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (bytes.length !== size || digestBytes(bytes) !== digest) {
      if (fromFile) throw new StorageError("conflict", `Referenced artifact is corrupt: ${digest}`);
      throw new DomainError("context_unavailable", "Retained artifact integrity failure");
    }
    // Use readFile for files that fit in one block. Reserve scratch space only
    // when a block can replace repeated allocations of a larger buffer.
    const block = FileComparison.blockSize;
    const remaining = byteLimit - bytes.length;
    const reserve = fromFile && size > block && remaining >= block ? block : 0;
    const { value, decodedBytes } = this.decode(bytes, remaining - reserve);
    const content = bytes.length + decodedBytes;
    if (content <= byteLimit && size >= 12_000) {
      const file = reserve && content + block <= byteLimit ? new FileComparison(bytes) : undefined;
      const cost = content + (file ? block : 0);
      if (entry) this.evict(digest);
      while (this.entries.size >= 32 || this.retained + cost > byteLimit) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.evict(oldest);
      }
      const readers = new WeakMap([[artifacts, { bytes, value, file }]]);
      this.entries.set(digest, { size: cost, readers });
      this.retained += cost;
    }
    return value;
  }

  private evict(digest: string): void {
    this.retained -= this.entries.get(digest)?.size ?? 0;
    this.entries.delete(digest);
  }
}
