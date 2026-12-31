import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Manifest } from "../contracts/index.ts";
import { replaySaved } from "../core/state.ts";
import { statOptional, StorageError } from "../storage/io.ts";
import { inspectStore } from "../storage/journal.ts";
import {
  assertNoReconciliation,
  assertOwnerDead,
  readOwner,
  verifyOwnerHistory,
} from "../storage/owner.ts";
import { reconcileStore } from "../storage/reconcile.ts";
import { finishReplay } from "../storage/replay.ts";

// Call only after the session binding has selected this exact project and run.
// A successful return still requires ordinary exclusive acquisition.
export async function reconcileSession(manifest: Manifest): Promise<void> {
  const directory = manifest.store;
  if (
    (await realpath(directory)) !== directory ||
    (await realpath(manifest.workspace)) !== manifest.workspace
  )
    throw new StorageError("conflict", "Saved session paths changed");
  await assertNoReconciliation(directory);
  const owner = await readOwner(directory);
  if (owner) {
    assertOwnerDead(owner);
    await verifyOwnerHistory(directory, owner);
  } else if (await statOptional(join(directory, "owner"))) {
    throw new StorageError("owner_unconfirmed", "Incomplete ownership claim requires inspection");
  }
  const journal = await lstat(join(directory, "journal.jsonl")).catch((cause) => {
    throw new StorageError("conflict", "Cannot verify the saved journal", { cause });
  });
  if (!journal.isFile()) throw new StorageError("conflict", "Expected a regular journal file");
  const saved = await inspectStore(directory);
  if (!isDeepStrictEqual(saved.manifest, manifest) || saved.tail.length)
    throw new StorageError(
      "conflict",
      "Run changed or has an incomplete journal. Inspect it offline.",
    );
  if (!isDeepStrictEqual(saved.owner, owner))
    throw new StorageError("owner_unconfirmed", "Owner changed during session recovery");
  await finishReplay(replaySaved(manifest.run, saved.frames));
  if (!owner) return;
  await reconcileStore({
    directory,
    expectedOwnerToken: owner.token,
    inspected: { owner, manifest, head: saved.frames.at(-1)?.digest ?? "" },
    reason: "Resume matching session after confirming local host exit",
  });
}
