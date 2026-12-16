import { hash } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ArtifactPort, ArtifactRef, SessionCheckpoint } from "../contracts/index.ts";

type Prefix = { id: string; ids: Set<string>; size: number; digest: string };
type Proof = Omit<Prefix, "ids"> & { count: number; signature: string };
export type ValidationIndex = { prefix?: Prefix; proof?: Proof };
type Hint = { weak: WeakRef<ValidationIndex>; proof?: Proof };
type Publication = Hint & { digest: string; content?: ArtifactRef };

const indexes = new WeakMap<object, Hint>();
// Keep the latest validation per worker on this port. Limit the number
// of session IDs, counts and digests. A publication never owns the ID set.
const published = new WeakMap<ArtifactPort, Map<string, Publication>>();

function publishIndex(artifacts: ArtifactPort, worker: string, value: Publication): void {
  let workers = published.get(artifacts);
  if (!workers) {
    workers = new Map();
    published.set(artifacts, workers);
  }
  workers.delete(worker);
  if (workers.size >= 64) {
    const first = workers.keys().next();
    if (!first.done) workers.delete(first.value);
  }
  workers.set(worker, value);
}

// A concurrent save or restore must never modify the same set.
function take(index?: ValidationIndex): ValidationIndex {
  const owned = { prefix: index?.prefix };
  if (index) index.prefix = undefined;
  return owned;
}

export function restoreIndex(
  artifacts: ArtifactPort,
  checkpoint: SessionCheckpoint,
  verified: { prefix?: ArtifactRef; content?: ArtifactRef },
): ValidationIndex {
  const recent = published.get(artifacts)?.get(checkpoint.worker);
  if (!recent || recent.digest !== checkpoint.artifact.digest) return {};
  const index = take(recent.weak.deref());
  const { proof, content } = recent;
  // The manifest is only a lookup key. The reader must rehash the
  // actual content and prefix before reusing the validation result.
  if (
    proof &&
    content &&
    content.digest === verified.content?.digest &&
    content.size === verified.content.size &&
    proof.digest === verified.prefix?.digest &&
    proof.size === verified.prefix.size
  )
    return { prefix: index.prefix, proof };
  return index;
}

const maxEntries = 200_000;
const maxNameLength = 128;
const maxUnits = 2 * 1024 * 1024;

function signature(ids: Set<string>): string {
  return hash("sha256", JSON.stringify([...ids]));
}

function proofFor(prefix: Prefix): Proof | undefined {
  const { id, size, ids, digest } = prefix;
  if (id.length > 4096 || size > 128 * 1024 * 1024 || ids.size > maxEntries) return;
  let units = 0;
  for (const name of ids) {
    units += name.length;
    if (name.length > maxNameLength || units > maxUnits) return;
  }
  return { id, size, digest, count: ids.size, signature: signature(ids) };
}

function isSessionManager(manager: object): manager is SessionManager {
  try {
    return manager instanceof SessionManager;
  } catch {
    // A custom manager can proxy the three checkpoint methods without
    // allowing prototype inspection. It can still save the full file.
    return false;
  }
}

export function rememberIndex(
  manager: object,
  index: ValidationIndex,
  publication?: { artifacts: ArtifactPort; worker: string; digest: string; content?: ArtifactRef },
): void {
  const { prefix } = index;
  let proof = index.proof;
  if (!prefix && !proof) {
    indexes.delete(manager);
    return;
  }
  if (prefix && !proof && isSessionManager(manager)) {
    const old = indexes.get(manager)?.proof;
    proof = old?.digest === prefix.digest && old.size === prefix.size ? old : proofFor(prefix);
  }
  const hint = { weak: new WeakRef(index), proof };
  indexes.set(manager, hint);
  if (publication) {
    const { artifacts, worker, digest, content } = publication;
    publishIndex(artifacts, worker, { ...hint, digest, content: proof ? content : undefined });
  }
}

// Rebuild a discarded hint only from the same ordered IDs. The validator
// must still check the digest of the actual file prefix before using them.
export function* checkpointIndex(manager: object): Generator<void, ValidationIndex> {
  const hint = indexes.get(manager);
  if (!hint) return {};
  const current = hint.weak.deref();
  if (current?.prefix) return take(current);
  const { proof } = hint;
  if (!proof || !isSessionManager(manager)) return {};

  const { count, id, size, digest } = proof;
  const ids = new Set<string>();
  try {
    if (manager.getEntryCount() > maxEntries) return {};
    const entries = manager.getEntries();
    if (entries.length < count) return {};
    let units = 0;
    for (let i = 0; i < count; i++) {
      const name = entries[i].id;
      if (typeof name !== "string" || name.length > maxNameLength) return {};
      units += name.length;
      if (units > maxUnits) return {};
      ids.add(name);
      if ((i + 1) % 2048 === 0) yield;
    }
  } catch {
    // A manager can expose incomplete or unreadable data. Parse the file.
    return {};
  }
  if (ids.size !== count || signature(ids) !== proof.signature) return {};
  return { prefix: { id, size, digest, ids } };
}
