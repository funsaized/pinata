import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  artifactRefSchema,
  backendIdentitySchema,
  digestSchema,
  canonicalJson,
  digestValue,
  ownerSchema,
  type ArtifactRef,
  type BackendIdentity,
  type BackendLaunch,
  type CleanupReceipt,
  type CleanupVerification,
} from "../contracts/index.ts";
import { readVerifiedBytes } from "../storage/artifact-reader.ts";
import { isMissing } from "../storage/io.ts";
import { assertOwnerDead, readOwner, verifyOwnerHistory } from "../storage/owner.ts";
import { supervisorIdentitySchema } from "./supervision/contracts.ts";
import { inspectDrainedCleanup } from "./supervision/index.ts";

type Scope = Pick<BackendLaunch, "attemptId" | "ref" | "storeDirectory" | "artifacts">;
function enrollment(launch: Scope, identity: BackendIdentity, owner: string) {
  return {
    schemaVersion: 1,
    kind: "in-process-scope",
    attemptId: launch.attemptId,
    ref: launch.ref,
    identity,
    owner,
  };
}

export async function enrollSession(
  launch: Scope,
  identity: BackendIdentity,
): Promise<ArtifactRef | undefined> {
  const owner = await readOwner(launch.storeDirectory);
  if (!owner || owner.epoch !== identity.ownerEpoch || owner.pid !== process.pid) return;
  return launch.artifacts.put(
    Buffer.from(canonicalJson(enrollment(launch, identity, digestValue(owner)))),
  );
}

const proofSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("pi-session-cleanup"),
  idle: z.literal(true),
  disposed: z.literal(true),
  reasons: z.array(z.string()).length(0),
  scope: artifactRefSchema,
  toolsIdle: z.literal(true),
  identity: backendIdentitySchema,
  drained: z.array(z.strictObject({ enrollment: artifactRefSchema, receipt: digestSchema })),
  outcome: digestSchema,
});

async function read(request: CleanupVerification, ref: ArtifactRef): Promise<unknown> {
  const bytes = await readVerifiedBytes(
    ref,
    request.artifacts,
    () => new Error("Cleanup evidence changed"),
  );
  return JSON.parse(bytes.toString("utf8"));
}

async function verify(request: CleanupVerification): Promise<CleanupReceipt> {
  const { storeDirectory, ownerEpoch, identity, enrollmentEvidence, outcome } = request;
  const proofRef = outcome?.artifacts.at(-1);
  if (
    !identity ||
    identity.kind !== "in-process" ||
    identity.ownerEpoch !== ownerEpoch ||
    ownerEpoch === request.runtimeOwnerEpoch ||
    !outcome ||
    !proofRef ||
    enrollmentEvidence.length !== 1
  )
    throw new Error("No complete in-process cleanup record");
  z.uuidv4().parse(ownerEpoch);
  const owner = ownerSchema.parse(
    JSON.parse(await readFile(join(storeDirectory, "owners", ownerEpoch + ".json"), "utf8")),
  );
  if (owner.epoch !== ownerEpoch) throw new Error("Original host identity changed");
  await verifyOwnerHistory(storeDirectory, owner);
  assertOwnerDead(owner);
  const scope = await read(request, enrollmentEvidence[0]);
  if (!isDeepStrictEqual(scope, enrollment(request, identity, digestValue(owner))))
    throw new Error("Session enrollment does not match this attempt");
  const proof = proofSchema.parse(await read(request, proofRef));
  if (
    !isDeepStrictEqual(proof.identity, identity) ||
    !isDeepStrictEqual(proof.scope, enrollmentEvidence[0]) ||
    proof.outcome !== digestValue({ ...outcome, artifacts: outcome.artifacts.slice(0, -1) })
  )
    throw new Error("Session cleanup does not match this outcome");
  const directory = join(storeDirectory, "processes", digestValue(request.attemptId));
  const remaining = new Set(
    await readdir(directory).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    }),
  );
  const evidence: ArtifactRef[] = [];
  const identities = [identity.id];
  for (const stopped of proof.drained) {
    const shell = z
      .strictObject({
        schemaVersion: z.literal(1),
        attemptId: z.literal(request.attemptId),
        identity: supervisorIdentitySchema,
      })
      .parse(await read(request, stopped.enrollment));
    const guardian = shell.identity;
    const name = basename(guardian.directory);
    if (
      !remaining.delete(name) ||
      join(directory, name) !== guardian.directory ||
      guardian.ownerEpoch !== ownerEpoch ||
      guardian.lifetime !== "attached"
    )
      throw new Error("Missing or changed subprocess enrollment");
    const receipt = await inspectDrainedCleanup(guardian);
    if (digestValue(receipt) !== stopped.receipt)
      throw new Error("Subprocess cleanup receipt changed");
    for (const artifact of receipt.evidence) await read(request, artifact);
    evidence.push(...receipt.evidence);
    identities.push(...receipt.identities);
  }
  if (remaining.size) throw new Error("Unaccounted subprocess directory");
  return { status: "stopped", ownerEpoch, identities, evidence: [...evidence, proofRef] };
}

export async function verifySessionCleanup(request: CleanupVerification): Promise<CleanupReceipt> {
  try {
    return await verify(request);
  } catch (error) {
    return {
      status: "unconfirmed",
      ownerEpoch: request.ownerEpoch,
      identities: request.identity ? [request.identity.id] : [],
      evidence: request.enrollmentEvidence,
      reasons: [
        error instanceof z.ZodError
          ? "Incomplete session cleanup evidence"
          : error instanceof Error
            ? error.message
            : "Cannot verify session cleanup",
      ],
    };
  }
}
