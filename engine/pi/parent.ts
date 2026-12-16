import { VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type ArtifactPort,
  type ArtifactRef,
  type CallerAuthority,
  DomainError,
} from "../contracts/index.ts";
import { processArtifacts } from "../backends/process-transport.ts";
import { validateSessionBytes } from "../agent/conversation.ts";
import { freezeConversationSeed } from "../context/conversation.ts";
import { materializeConversation, publishConversation } from "../storage/conversation.ts";
import { digestFileBytes, isMissing, StorageError } from "../storage/io.ts";
import { captureSession } from "./session-capture.ts";

type ParentSession = {
  sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getHeader" | "getLeafId" | "getEntries"
  >;
};
type ParentBranch = { branch: string; id: string; artifact: ArtifactRef };
type Published = { directory: string; digest: string; parent: ParentBranch; seed: ArtifactRef };

async function captureParent(context: ParentSession, artifacts: ArtifactPort, last?: Published) {
  const { sessionManager } = context;
  const branch = sessionManager.getLeafId();
  if (!branch) throw new Error("The parent has no saved conversation branch yet");
  // Even an existing leaf can have changed. Read all live values before yielding.
  const bytes = await captureSession([sessionManager.getHeader(), ...sessionManager.getEntries()]);
  const digest = await digestFileBytes(bytes);
  const id = last?.digest === digest ? last.parent.id : (await validateSessionBytes(bytes)).id;
  const artifact = await publishConversation(bytes, { kind: "pi", session: id }, artifacts, digest);
  return { parent: { id, branch, artifact }, digest };
}

export async function parentBranchArtifact(
  context: ParentSession,
  artifacts: ArtifactPort,
): Promise<ParentBranch> {
  return (await captureParent(context, artifacts)).parent;
}

// Only the verified seed can stand in for projecting the exact checkpoint.
// Missing files can be recreated. A failed sync or conflict must still
// fail the command, even after a successful read.
async function republishSeed(
  last: Published,
  artifacts: ArtifactPort,
): Promise<ArtifactRef | undefined> {
  try {
    const bytes = await artifacts.read(last.seed).catch((cause: unknown) => {
      if (cause instanceof StorageError && isMissing(cause.cause)) return undefined;
      throw cause;
    });
    if (!bytes) return undefined;
    await materializeConversation(last.parent.artifact, artifacts);
    return await artifacts.put(bytes);
  } catch (cause) {
    if (cause instanceof DomainError) throw cause;
    throw new DomainError("context_unavailable", "Parent checkpoint cannot be imported");
  }
}

type InheritContext = (
  context: ParentSession,
  caller: CallerAuthority,
  directory: string,
) => Promise<ArtifactRef>;

// The resolver receives a fresh, frozen caller per command. Keep only
// identities and references here. Every child imports its own session.
export function coordinatorSeeds(): InheritContext {
  const published = new WeakMap<CallerAuthority, Published>();
  return async (context, caller, directory) => {
    const artifacts = processArtifacts(directory);
    const candidate = published.get(caller);
    const last = candidate?.directory === directory ? candidate : undefined;
    const { parent, digest } = await captureParent(context, artifacts, last);
    if (
      last &&
      last.digest === digest &&
      last.parent.branch === parent.branch &&
      last.parent.artifact.digest === parent.artifact.digest &&
      last.parent.artifact.size === parent.artifact.size
    ) {
      const seed = await republishSeed(last, artifacts);
      if (seed) return seed;
    }
    const { artifact } = await freezeConversationSeed({
      checkpoint: { ...parent, worker: "coordinator", format: "pi", producerVersion: VERSION },
      artifacts,
    });
    published.set(caller, { directory, parent, digest, seed: { ...artifact } });
    return artifact;
  };
}
