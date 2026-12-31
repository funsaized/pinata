import { isDeepStrictEqual } from "node:util";
import { digestValue, type Manifest, type Owner } from "../contracts/index.ts";
import { mkdir, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { readJournal, readManifest } from "./journal.ts";
import { assertOwnerDead, readOwner, verifyOwnerHistory } from "./owner.ts";
import { StorageError, syncDirectory, writeSynced, type FaultHook } from "./io.ts";

export type ReconcileRequest = {
  directory: string;
  expectedOwnerToken: string;
  reason: string;
  inspected?: { owner: Owner; manifest: Manifest; head: string };
  isolateTornTail?: boolean;
  fault?: FaultHook;
};

export async function reconcileStore(
  request: ReconcileRequest,
): Promise<{ evidenceDirectory: string }> {
  const { directory } = request;
  if (!request.reason.trim())
    throw new StorageError("conflict", "Reconciliation requires an audit reason");
  const owner = await readOwner(directory);
  if (
    !owner ||
    owner.token !== request.expectedOwnerToken ||
    (request.inspected && !isDeepStrictEqual(owner, request.inspected.owner))
  )
    throw new StorageError(
      "owner_unconfirmed",
      "Reconciliation requires the exact retained owner token",
    );
  assertOwnerDead(owner);
  // A second contender can be suspended until a new owner has taken over.
  // Reserve the archive by token first so it can never fence that new writer.
  const evidenceDirectory = join(directory, "evidence", digestValue(owner.token));
  await mkdir(join(directory, "evidence"), { recursive: true, mode: 0o700 });
  const fence = join(directory, "reconciling");
  try {
    await mkdir(evidenceDirectory, { mode: 0o700 });
    try {
      await mkdir(fence, { mode: 0o700 });
    } catch (error) {
      await rmdir(evidenceDirectory);
      throw error;
    }
  } catch (cause) {
    throw new StorageError(
      "owner_unconfirmed",
      "Another or interrupted reconciliation owns the fence",
      { cause },
    );
  }
  const confirmOwner = async () => {
    if (!isDeepStrictEqual(await readOwner(directory), owner))
      throw new StorageError("owner_unconfirmed", "Owner changed during reconciliation");
    if (request.inspected) {
      await verifyOwnerHistory(directory, owner);
      if (!isDeepStrictEqual(await readManifest(directory), request.inspected.manifest))
        throw new StorageError("conflict", "Run manifest changed during reconciliation");
    }
    assertOwnerDead(owner);
  };
  let mutated = false;
  try {
    await confirmOwner();
    const replay = await readJournal(directory);
    if (replay.tail.length && !request.isolateTornTail)
      throw new StorageError(
        "conflict",
        "Torn tail requires explicit isolation before releasing ownership",
      );
    if (request.inspected && (replay.frames.at(-1)?.digest ?? "") !== request.inspected.head)
      throw new StorageError("conflict", "Journal changed during reconciliation");
    const record = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        owner,
        reason: request.reason,
        tailBytes: replay.tail.length,
        revision: replay.frames.length,
      }),
    );
    mutated = true;
    await writeSynced(join(evidenceDirectory, "reconciliation.json"), record, "reconciliation");
    await writeSynced(join(fence, "intent.json"), record, "reconciliation", request.fault);
    await syncDirectory(fence);
    await syncDirectory(join(directory, "evidence"));
    await syncDirectory(evidenceDirectory);
    await syncDirectory(directory);
    if (replay.tail.length) {
      const journalBytes = await readFile(join(directory, "journal.jsonl"));
      // Preserve the whole original journal, not just the incomplete suffix.
      await writeSynced(
        join(evidenceDirectory, "journal.before.jsonl"),
        journalBytes,
        "reconciliation",
      );
      await writeSynced(join(evidenceDirectory, "torn-tail.bin"), replay.tail, "reconciliation");
      await syncDirectory(evidenceDirectory);
      await request.fault?.("reconciliation.truncate.before");
      const journal = await open(join(directory, "journal.jsonl"), "r+");
      try {
        await journal.truncate(journalBytes.length - replay.tail.length);
        await journal.sync();
      } finally {
        await journal.close();
      }
    }
    await request.fault?.("reconciliation.truncate.after");
    await request.fault?.("reconciliation.release.before");
    await confirmOwner();
    await rename(join(directory, "owner"), join(evidenceDirectory, "owner"));
    await syncDirectory(evidenceDirectory);
    await syncDirectory(directory);
    await request.fault?.("reconciliation.release.after");
    await unlink(join(fence, "intent.json"));
    await rmdir(fence);
    await syncDirectory(directory);
    return { evidenceDirectory };
  } catch (error) {
    // Once evidence mutation starts, retaining the fence prevents an incomplete
    // recovery from authorizing new work. No timer or automatic lock stealing.
    if (!mutated) {
      await rmdir(fence);
      await rmdir(evidenceDirectory);
    }
    throw error;
  }
}
