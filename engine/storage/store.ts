import { SerialQueue } from "./serial-queue.ts";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
  type CoreState,
  type Checkpoint,
  journalRecordSchema,
  manifestSchema,
  type ArtifactRef,
  type JournalFrame,
  type Manifest,
  type Transition,
} from "../contracts/index.ts";
import { replayForOwner, replayTransitions } from "../core/state.ts";
import {
  freezeOwned,
  isFrozenSnapshot,
  isLargeAcceptance,
  isValidatedTransition,
  type StateSnapshots,
} from "../core/snapshot.ts";
import { canonicalJson, digestValue } from "../contracts/digest.ts";
import {
  digestBytes,
  publishImmutable,
  readOptional,
  replaceProjection,
  StorageError,
  syncDirectory,
  syncExistingProjection,
  type FaultHook,
} from "./io.ts";
import { finishReplay, verifyCheckpoint, type VerifiedCheckpoint } from "./replay.ts";
import { CheckpointEncoder } from "./checkpoint.ts";
import { digestLargeRecord } from "./large-record.ts";
import { fileBatches } from "./file-batches.ts";
import { inspectForOwner, verifyArtifact, verifyChunkReferences } from "./journal.ts";
import { verifyArtifactBytes } from "./artifact-reader.ts";
import { isConversationManifest, parseConversationManifest } from "./conversation.ts";
import { assertOwner, claimOwner, releaseOwner, type OwnerClaim } from "./owner.ts";

export type OpenStoreOptions = {
  directory: string;
  manifest?: unknown;
  fault?: FaultHook;
};
export type AppendRequest = {
  requestId: string;
  payloadDigest: string;
  transition: Transition;
  artifacts?: ArtifactRef[];
};

// Preserve the record refinements for identity, revision and artifacts.
const validatedRecord = journalRecordSchema.safeExtend({
  transition: z.custom<Transition>(isValidatedTransition),
});

function detachEnvelope<T extends AppendRequest>(request: T): T {
  const { transition } = request;
  if (!isValidatedTransition(transition)) return structuredClone(request);
  // Other record fields are scalars. The artifact list still belongs to
  // the sender and must not change under the asynchronous writer.
  return { ...request, transition, artifacts: structuredClone(request.artifacts) };
}

type Restored = { state: CoreState; checkpointRevision: number };

type ArtifactVersion = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

function sameArtifactVersion(left: ArtifactVersion, right: ArtifactVersion): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function* journalLines(frames: Iterable<JournalFrame>): Generator<Buffer> {
  for (const frame of frames) yield Buffer.from(JSON.stringify(frame) + "\n");
}

export class DurableStore {
  readonly directory: string;
  readonly manifest: Manifest;
  readonly owner: OwnerClaim;
  readonly replayWarnings: readonly string[];
  private projection?: CoreState;
  private readonly restoredFile?: VerifiedCheckpoint["file"];
  private committed: JournalFrame[];
  private journal?: FileHandle;
  private journalVersion: ArtifactVersion;
  private readonly requests: Map<string, JournalFrame>;
  private checkpoints = new CheckpointEncoder();
  private readonly artifactChildren = new Map<string, ArtifactRef[]>();
  private readonly publishedArtifacts = new Map<string, ArtifactVersion>();
  private readonly fault?: FaultHook;
  private readonly queue = new SerialQueue();
  private publications?: { inputs: Map<string, Buffer>; bytes: number; result: Promise<void> };
  private uncertain = false;

  private constructor(options: {
    directory: string;
    manifest: Manifest;
    owner: OwnerClaim;
    frames: JournalFrame[];
    requests: Map<string, JournalFrame>;
    journal: FileHandle;
    journalVersion: ArtifactVersion;
    fault?: FaultHook;
    replayWarnings: string[];
    projection?: VerifiedCheckpoint;
  }) {
    this.directory = options.directory;
    this.manifest = Object.freeze(options.manifest);
    this.owner = Object.freeze(options.owner);
    this.committed = options.frames;
    this.journal = options.journal;
    this.journalVersion = options.journalVersion;
    this.requests = options.requests;
    this.fault = options.fault;
    this.replayWarnings = Object.freeze(options.replayWarnings);
    this.projection = options.projection?.state;
    this.restoredFile = options.projection?.file;
  }

  static async open(options: OpenStoreOptions): Promise<DurableStore> {
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const directory = await realpath(options.directory);
    const existing = await readOptional(join(directory, "run.json"));
    const manifest = manifestSchema.parse(
      existing ? JSON.parse(existing.toString("utf8")) : options.manifest,
    );
    if (!isAbsolute(manifest.workspace) || resolve(manifest.store) !== directory) {
      throw new StorageError(
        "conflict",
        "Manifest requires an absolute workspace and its canonical store path",
      );
    }
    if (
      existing &&
      options.manifest &&
      digestValue(manifestSchema.parse(options.manifest)) !== digestValue(manifest)
    ) {
      throw new StorageError("conflict", "Existing manifest differs from the requested run");
    }
    const owner = await claimOwner(directory, options.fault);
    // Failed publication or replay retains the claim for explicit reconciliation.
    if (!existing)
      await publishImmutable(
        join(directory, "run.json"),
        Buffer.from(canonicalJson(manifest)),
        "manifest",
        options.fault,
      );
    const inspection = await inspectForOwner(directory);
    if (inspection.tail.length)
      throw new StorageError(
        "commit_unknown",
        "Incomplete journal tail requires explicit isolation before reopening",
      );
    const replayWarnings: string[] = [];
    let projection: VerifiedCheckpoint | undefined;
    const checkpointBytes = await readOptional(join(directory, "checkpoints", "latest.json"));
    if (checkpointBytes) {
      try {
        projection = await verifyCheckpoint(
          directory,
          manifest.run,
          inspection.frames,
          checkpointBytes,
        );
      } catch (cause) {
        replayWarnings.push(
          `Ignored invalid checkpoint; replayed the authoritative journal: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
    const journal = await open(
      join(directory, "journal.jsonl"),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await journal.sync();
      const journalVersion = await journal.stat({ bigint: true });
      if (!journalVersion.isFile()) throw new StorageError("conflict", "Journal is not a file");
      await syncDirectory(directory);
      await assertOwner(directory, owner);
      return new DurableStore({
        directory,
        manifest,
        owner,
        frames: inspection.frames,
        requests: inspection.requests,
        journal,
        journalVersion,
        fault: options.fault,
        replayWarnings,
        projection,
      });
    } catch (error) {
      await journal.close();
      throw error;
    }
  }

  get replayState(): CoreState | undefined {
    return this.projection ? structuredClone(this.projection) : undefined;
  }

  // Resume from the verified projection in this store. No journal frame
  // or mutable checkpoint table is exposed to the runtime.
  restore(): Restored {
    return {
      state: replayTransitions(this.manifest.run, this.committed, { from: this.projection }),
      checkpointRevision: this.projection?.revision ?? 0,
    };
  }

  // Only the new runtime takes ownership of a freshly opened store.
  // Hand it the private replay tables once. Later reads still rebuild
  // detached projections from the authoritative frames.
  async resume(): Promise<Restored> {
    const from = this.projection;
    this.projection = undefined;
    const checkpointRevision = from?.revision ?? 0;
    if (from?.revision === this.committed.length) return { state: from, checkpointRevision };
    const state = await finishReplay(replayForOwner(this.manifest.run, this.committed, { from }));
    if (state.revision > checkpointRevision) await this.assertOwner();
    return { state, checkpointRevision };
  }

  // The durable writer already indexes every committed request. Compare
  // transition content only when a caller reuses a request ID.
  requestIdentity(
    requestId: string,
  ): { payloadDigest: string; transitionDigest: string } | undefined {
    const prior = this.requests.get(requestId);
    if (!prior) return undefined;
    return {
      payloadDigest: prior.record.payloadDigest,
      transitionDigest: digestValue(prior.record.transition),
    };
  }

  get frames(): readonly JournalFrame[] {
    return structuredClone(this.committed);
  }

  framesSince(revision: number, through = this.committed.length): readonly JournalFrame[] {
    // Revisions are contiguous and start at one, so the cursor indexes the next frame.
    return structuredClone(this.committed.slice(revision, through));
  }

  // The store owns each parsed transition. Only a deeply frozen live
  // transition or a previous read can have frozen its root. Keep the rest
  // of the journal record private, even when a reader leaves mid-replay.
  committedTransition(revision: number): { digest: string; transition: Transition } {
    const { digest, record } = this.committed[revision - 1];
    const { transition } = record;
    if (!Object.isFrozen(transition)) freezeOwned(transition);
    return { digest, transition };
  }

  private requireJournal(): FileHandle {
    if (!this.journal) throw new StorageError("owner_unconfirmed", "Store is closed");
    return this.journal;
  }

  async assertOwner(): Promise<void> {
    this.requireJournal();
    if (this.uncertain)
      throw new StorageError(
        "commit_unknown",
        "Store is fenced after uncertain IO; reconcile and retry by request ID",
      );
    await assertOwner(this.directory, this.owner);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    this.publications = undefined;
    return this.queue.run(operation);
  }

  private async writeArtifact(bytes: Buffer, digest = digestBytes(bytes)): Promise<ArtifactRef> {
    const artifact = { digest, size: bytes.byteLength };
    const path = join(this.directory, "artifacts", artifact.digest);
    const published = this.publishedArtifacts.get(artifact.digest);
    if (published) {
      // Only this owner's completed publications enter the index. Existing bytes
      // after reopening still need sync; changed file versions require comparison
      // and sync again even when their current content is identical.
      if (sameArtifactVersion(published, await stat(path, { bigint: true }))) return artifact;
    }
    await publishImmutable(path, bytes, "artifact", this.fault);
    const version = await this.verifyPublication(artifact, bytes);
    const manifest = parseConversationManifest(bytes);
    if (manifest) {
      await verifyArtifact(this.directory, artifact);
      this.artifactChildren.set(
        artifact.digest,
        manifest.chunks.map((chunk) => chunk.artifact),
      );
    }
    // Windows filesystem timestamps can alias same-size edits, including on CI's
    // ARM64 volume. Reverify and flush bytes there rather than trusting metadata.
    if (process.platform !== "win32") this.publishedArtifacts.set(artifact.digest, version);
    return artifact;
  }

  private async verifyPublication(
    artifact: ArtifactRef,
    expected: Buffer,
  ): Promise<ArtifactVersion> {
    const file = await open(
      join(this.directory, "artifacts", artifact.digest),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile())
        throw new StorageError("conflict", `Published artifact is not a file: ${artifact.digest}`);
      const bytes = await file.readFile();
      const after = await file.stat({ bigint: true });
      if (!sameArtifactVersion(before, after) || !bytes.equals(expected))
        throw new StorageError("conflict", `Published artifact changed: ${artifact.digest}`);
      // Keep only the fields used in comparisons. A run can publish
      // thousands of artifacts before its writer closes.
      const { dev, ino, size, mtimeNs, ctimeNs } = after;
      return { dev, ino, size, mtimeNs, ctimeNs };
    } finally {
      await file.close();
    }
  }

  async putArtifact(bytes: Uint8Array): Promise<ArtifactRef> {
    const snapshot = Buffer.copyBytesFrom(bytes);
    const digest = digestBytes(snapshot);
    // A manifest can depend on an earlier chunk. Keep it, repeated paths,
    // journal appends and close ordered with respect to all preceding puts.
    const manifest = isConversationManifest(snapshot);
    const group = this.publications;
    if (
      manifest ||
      (group && (group.inputs.has(digest) || group.bytes + snapshot.length > 8 * 1024 * 1024))
    )
      this.publications = undefined;
    if (!this.publications) {
      const inputs = new Map<string, Buffer>();
      const result = this.serialize(() => {
        if (this.publications?.inputs === inputs) this.publications = undefined;
        return this.publishArtifacts(inputs);
      });
      this.publications = { inputs, bytes: 0, result };
    }
    const { inputs, result } = this.publications;
    inputs.set(digest, snapshot);
    this.publications.bytes += snapshot.length;
    if (manifest || inputs.size >= 32) this.publications = undefined;
    await result;
    return { digest, size: snapshot.length };
  }

  private async publishArtifacts(inputs: Map<string, Buffer>): Promise<void> {
    await this.assertOwner();
    try {
      // Paths are independent, but the next writer must wait for every file
      // and directory sync, even after a sibling fails.
      const results = await Promise.allSettled(
        Array.from(inputs, ([digest, bytes]) => this.writeArtifact(bytes, digest)),
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
      if (inputs.size > 1) await this.assertOwner();
    } catch (cause) {
      this.uncertain = true;
      throw new StorageError(
        "commit_unknown",
        "Artifact durability is uncertain; no transition was acknowledged",
        { cause },
      );
    }
  }

  readArtifact(artifact: ArtifactRef): Promise<Buffer> {
    return verifyArtifactBytes(this.directory, artifact);
  }

  private async verifyReference(artifact: ArtifactRef, verified?: Set<string>): Promise<void> {
    const published = this.publishedArtifacts.get(artifact.digest);
    if (published && published.size === BigInt(artifact.size)) {
      // Reuse only this owner's completed publication while its file identity,
      // size and change timestamps still match. Otherwise verify the bytes.
      const current = await stat(join(this.directory, "artifacts", artifact.digest), {
        bigint: true,
      }).catch(() => undefined);
      if (current && sameArtifactVersion(published, current)) {
        const children = this.artifactChildren.get(artifact.digest);
        if (children)
          await verifyChunkReferences(children, verified, (child) =>
            this.verifyChunkReference(child),
          );
        return;
      }
    }
    await verifyArtifact(this.directory, artifact, verified);
  }

  private async verifyChunkReference(artifact: ArtifactRef): Promise<void> {
    const published = this.publishedArtifacts.get(artifact.digest);
    if (published && published.size === BigInt(artifact.size)) {
      const current = await stat(join(this.directory, "artifacts", artifact.digest), {
        bigint: true,
      }).catch(() => undefined);
      if (current && sameArtifactVersion(published, current)) return;
    }
    await verifyArtifactBytes(this.directory, artifact);
  }

  async append(request: AppendRequest): Promise<JournalFrame> {
    const [frame] = await this.appendBatch([request]);
    return frame;
  }

  appendBatch(
    requests: readonly AppendRequest[],
    options?: { shareTransitions: boolean },
  ): Promise<JournalFrame[]> {
    const share = options?.shareTransitions;
    const inputs = share ? Array.from(requests, detachEnvelope) : structuredClone(requests);
    return this.serialize(async () => {
      await this.assertOwner();
      const staged = new Map<string, JournalFrame>();
      const references = new Map<string, ArtifactRef>();
      const results: JournalFrame[] = [];
      let last = this.committed.at(-1);
      for (const input of inputs) {
        const prior = staged.get(input.requestId) ?? this.requests.get(input.requestId);
        if (prior) {
          if (
            prior.record.payloadDigest !== input.payloadDigest ||
            digestValue(prior.record.transition) !== digestValue(input.transition)
          )
            throw new StorageError(
              "conflict",
              "Request ID already committed with different content",
            );
          results.push(prior);
          continue;
        }
        // Duplicate retries may refer to older revisions, so chain only new frames.
        const schema = isValidatedTransition(input.transition)
          ? validatedRecord
          : journalRecordSchema;
        const record = schema.parse({
          schemaVersion: 1,
          revision: this.committed.length + staged.size + 1,
          requestId: input.requestId,
          payloadDigest: input.payloadDigest,
          previousDigest: last?.digest ?? "",
          transition: input.transition,
          artifacts: input.artifacts ?? [],
        });
        for (const artifact of record.artifacts) {
          const previous = references.get(artifact.digest);
          if (previous && previous.size !== artifact.size)
            throw new StorageError("conflict", `Conflicting sizes for artifact ${artifact.digest}`);
          references.set(artifact.digest, artifact);
        }
        const frame: JournalFrame = {
          record,
          digest: isLargeAcceptance(record.transition)
            ? await digestLargeRecord(record)
            : digestValue(record),
          commit: "pinata.commit.v1",
        };
        staged.set(input.requestId, frame);
        last = frame;
        results.push(frame);
      }
      if (!staged.size) return structuredClone(results);
      // Different checkpoints can share most of their chunks. Share evidence
      // only inside this group and always verify each manifest as a root.
      const verified = references.size > 1 ? new Set<string>() : undefined;
      for (const artifact of references.values()) await this.verifyReference(artifact, verified);
      try {
        await this.assertOwner();
        const journal = this.requireJournal();
        const before = await stat(join(this.directory, "journal.jsonl"), { bigint: true });
        if (
          !sameArtifactVersion(before, this.journalVersion) ||
          !sameArtifactVersion(before, await journal.stat({ bigint: true }))
        )
          throw new StorageError("conflict", "Journal was edited or replaced while owned");
        let expectedSize = before.size;
        // Keep per-record fault boundaries. Otherwise write adjacent lines
        // together, leaving the framing, sync and recovery rules unchanged.
        const batches = fileBatches(journalLines(staged.values()), {
          maxFiles: this.fault ? 1 : 32,
          sizeOf: (line) => line.length,
        });
        for (const batch of batches) {
          const bytes = batch.length === 1 ? batch[0] : Buffer.concat(batch);
          await this.fault?.("journal.write.before");
          await journal.writeFile(bytes);
          expectedSize += BigInt(bytes.length);
          await this.fault?.("journal.write.after");
        }
        await this.fault?.("journal.sync.before");
        await journal.sync();
        await this.fault?.("journal.sync.after");
        await this.fault?.("journal.directory-sync.before");
        await syncDirectory(this.directory);
        await this.fault?.("journal.directory-sync.after");
        await this.assertOwner();
        const after = await journal.stat({ bigint: true });
        if (
          after.size !== expectedSize ||
          !sameArtifactVersion(
            after,
            await stat(join(this.directory, "journal.jsonl"), { bigint: true }),
          )
        )
          throw new StorageError("conflict", "Journal changed during append");
        this.journalVersion = after;
      } catch (cause) {
        this.uncertain = true;
        throw new StorageError(
          "commit_unknown",
          "Journal durability or ownership is uncertain; lookup/retry these exact requests after reconciliation",
          { cause },
        );
      }
      for (const frame of staged.values()) {
        this.committed.push(frame);
        this.requests.set(frame.record.requestId, frame);
      }
      return share
        ? results.map((frame) => ({ ...frame, record: detachEnvelope(frame.record) }))
        : structuredClone(results);
    });
  }

  // Only an unchanged owner can reuse its last verified checkpoint.
  // Never apply this shortcut to caller-provided projections.
  async confirmCheckpoint(revision: number): Promise<boolean> {
    const expected = this.restoredFile;
    if (expected?.revision !== revision) return false;
    return this.serialize(async () => {
      if (revision !== this.committed.length) return false;
      await this.assertOwner();
      return syncExistingProjection(
        join(this.directory, "checkpoints", "latest.json"),
        expected,
        "checkpoint",
        this.fault,
      );
    });
  }

  checkpoint(state?: CoreState, snapshots?: StateSnapshots): Promise<void> {
    // The runtime cannot publish another revision until its next append
    // passes this store turn. Encode the current projection in batches.
    // Raw caller input still needs a synchronous copy and validation.
    const deferred = state && (snapshots || isFrozenSnapshot(state));
    const captured = state && !deferred ? this.checkpoints.capture(state) : undefined;
    return this.serialize(async () => {
      this.requireJournal();
      const snapshot = deferred
        ? await this.checkpoints.captureForWrite(state, snapshots)
        : captured;
      await this.assertOwner();
      if (
        snapshot &&
        (snapshot.run !== this.manifest.run || snapshot.revision !== this.committed.length)
      )
        throw new StorageError(
          "conflict",
          "Checkpoint projection does not match this run revision",
        );
      const legacy = snapshot
        ? undefined
        : await this.writeArtifact(Buffer.from(canonicalJson(this.committed)));
      const checkpoint: Checkpoint = {
        schemaVersion: 1,
        revision: this.committed.length,
        digest: this.committed.at(-1)?.digest ?? "",
        ...(snapshot ? { projection: "core" } : { state: legacy }),
      };
      // Checkpoints are rebuildable. A failed projection does not invalidate an
      // already-synced lifecycle transition or authorize new work on its own.
      const path = join(this.directory, "checkpoints", "latest.json");
      if (snapshot) await snapshot.publish(checkpoint, path, this.fault);
      else
        await replaceProjection(
          path,
          Buffer.from(JSON.stringify(checkpoint)),
          "checkpoint",
          this.fault,
        );
    });
  }

  close(options: { retainOwner?: boolean } = {}): Promise<void> {
    return this.serialize(async () => {
      if (!this.journal) return;
      await this.journal.close();
      // The closed handle can retain the async context of the close call.
      this.journal = undefined;
      // Closed readers still need the journal and projection. Only this
      // writer can reuse its checkpoint bytes and publication proofs.
      this.checkpoints = new CheckpointEncoder();
      this.artifactChildren.clear();
      this.publishedArtifacts.clear();
      if (this.uncertain) {
        throw new StorageError(
          "commit_unknown",
          "Uncertain store closed with its owner claim retained for reconciliation",
        );
      }
      if (!options.retainOwner) await releaseOwner(this.directory, this.owner);
    });
  }
}
