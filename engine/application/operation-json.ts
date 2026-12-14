import type {
  ApplicationChange,
  ApplicationCursor,
  ApplicationCursors,
  ApplicationFile,
  ApplicationLease,
  ApplicationOperation,
} from "../contracts/application.ts";
import type { ArtifactRef, AssignmentRef } from "../contracts/common.ts";
import { canonicalJson } from "../contracts/digest.ts";
import type { RepositoryObservation, Worktree } from "../contracts/workspace.ts";

// Only for private, schema-checked operations. Project every field (including
// optionals) in canonical order. JSON.stringify handles escaping and numbers.
type Fields<T> = T & Record<keyof T, unknown>;

function artifact({ digest, size }: ArtifactRef): Fields<ArtifactRef> {
  return { digest, size };
}

function checkout(tree: Worktree): Fields<Worktree> {
  const { base, gitDirectory, path, plan } = tree;
  return { base, gitDirectory, path, plan: artifact(plan) };
}

function file(value: ApplicationFile | null): Fields<ApplicationFile> | null {
  return value && { blob: artifact(value.blob), mode: value.mode };
}

function change({ after, before, path }: ApplicationChange): Fields<ApplicationChange> {
  return { after: file(after), before: file(before), path };
}

function lease(value: ApplicationLease): Fields<ApplicationLease> {
  const { checkout, id, kind, operationId, owner, ownerEpoch, purpose, schemaVersion } = value;
  const { device, inode, root } = checkout;
  return {
    checkout: { device, inode, root } satisfies Fields<ApplicationLease["checkout"]>,
    id,
    kind,
    operationId,
    owner: {
      epoch: owner.epoch,
      host: owner.host,
      pid: owner.pid,
      schemaVersion: owner.schemaVersion,
      startIdentity: owner.startIdentity,
      token: owner.token,
    } satisfies Fields<ApplicationLease["owner"]>,
    ownerEpoch,
    purpose,
    schemaVersion,
  };
}

function repository(value: RepositoryObservation): Fields<RepositoryObservation> {
  const { branch, commonDirectory, gitDirectory, head, indexDigest, objectFormat, root } = value;
  return { branch, commonDirectory, gitDirectory, head, indexDigest, objectFormat, root };
}

export function encodeOperations(group: ApplicationOperation[]): string {
  let fallback = false;
  function cursors(values: ApplicationCursors): ApplicationCursors {
    const ordered: ApplicationCursors = {};
    for (const key of Object.keys(values).sort()) {
      // Never assign __proto__ or rely on numeric property enumeration.
      if (!key.startsWith("[")) {
        fallback = true;
        break;
      }
      const { destination, manifest, operationId, ref, snapshot, tree, worktree } = values[key];
      ordered[key] = {
        destination,
        manifest: manifest && artifact(manifest),
        operationId,
        ref: {
          assignment: ref.assignment,
          run: ref.run,
          worker: ref.worker,
        } satisfies Fields<AssignmentRef>,
        snapshot: snapshot && artifact(snapshot),
        tree,
        worktree: worktree && checkout(worktree),
      } satisfies Fields<ApplicationCursor>;
    }
    return ordered;
  }

  const ordered = group.map((op): Fields<ApplicationOperation> => ({
    afterCursors: cursors(op.afterCursors),
    beforeCursors: cursors(op.beforeCursors),
    changes: op.changes.map(change),
    destination: op.destination,
    direction: op.direction,
    id: op.id,
    lease: lease(op.lease),
    mode: op.mode,
    phase: op.phase,
    repository: repository(op.repository),
    rollbackOf: op.rollbackOf,
    snapshot: op.snapshot && artifact(op.snapshot),
    tree: op.tree,
    worktree: op.worktree && checkout(op.worktree),
  }));
  return fallback ? canonicalJson(group) : JSON.stringify(ordered);
}
