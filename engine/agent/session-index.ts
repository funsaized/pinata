import { hash } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ArtifactPort, SessionCheckpoint } from "../contracts/index.ts";

type Prefix = { id: string; ids: Set<string>; size: number; digest: string };
export type ValidationIndex = { prefix?: Prefix };
type Proof = Omit<Prefix, "ids"> & { count: number; signature: string };
type Hint = ValidationIndex | { weak: WeakRef<ValidationIndex>; proof?: Proof };

const indexes = new WeakMap<object, Hint>();
// Only the last worker on this port can donate an index to a restore.
const published = new WeakMap<
  ArtifactPort,
  { worker: string; digest: string; index: WeakRef<ValidationIndex> }
>();

// A concurrent save or restore must never modify the same set.
function take(index?: ValidationIndex): ValidationIndex {
  const owned = { prefix: index?.prefix };
  if (index) index.prefix = undefined;
  return owned;
}

export function restoreIndex(
  artifacts: ArtifactPort,
  checkpoint: SessionCheckpoint,
): ValidationIndex {
  const recent = published.get(artifacts);
  if (recent?.worker !== checkpoint.worker || recent.digest !== checkpoint.artifact.digest)
    return {};
  return take(recent.index.deref());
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
  publication?: { artifacts: ArtifactPort; worker: string; digest: string },
): void {
  const { prefix } = index;
  if (!prefix) {
    indexes.delete(manager);
    return;
  }
  if (publication) {
    const { artifacts, worker, digest } = publication;
    published.set(artifacts, { worker, digest, index: new WeakRef(index) });
  }

  if (prefix.size <= 16 * 1024 * 1024) {
    indexes.set(manager, index);
    return;
  }
  // Let GC discard large indexes even while the manager is still open.
  const prior = indexes.get(manager);
  const old = prior && "weak" in prior ? prior.proof : undefined;
  let proof = old;
  if (isSessionManager(manager) && (old?.digest !== prefix.digest || old.size !== prefix.size))
    proof = proofFor(prefix);
  indexes.set(manager, { weak: new WeakRef(index), proof });
}

// Rebuild a discarded hint only from the same ordered IDs. The validator
// must still check the digest of the actual file prefix before using them.
export function* checkpointIndex(manager: object): Generator<void, ValidationIndex> {
  const hint = indexes.get(manager);
  if (!hint) return {};
  if (!("weak" in hint)) return take(hint);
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
