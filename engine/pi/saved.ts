import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { digestValue, DomainError, type Manifest } from "../contracts/index.ts";
import type { HostOptions } from "../host/index.ts";
import { readManifest } from "../storage/journal.ts";
import { readOwner } from "../storage/owner.ts";
import { StorageError } from "../storage/io.ts";
import { discoverWorkspaceStore } from "../workspace/location.ts";

export const bindingType = "pinata.runtime.v1";
const bindingSchema = z.strictObject({
  session: z.string(),
  run: z.string(),
  directory: z.string(),
  workspace: z.string(),
});

export async function savedBinding(
  context: ExtensionContext,
  host?: HostOptions,
): Promise<Manifest | undefined> {
  const session = context.sessionManager.getSessionId();
  const entry = context.sessionManager
    .getEntries()
    .findLast(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === bindingType &&
        typeof entry.data === "object" &&
        entry.data !== null &&
        "session" in entry.data &&
        entry.data.session === session,
    );
  if (entry?.type !== "custom") return;
  const parsed = bindingSchema.safeParse(entry.data);
  if (!parsed.success) throw new DomainError("conflict", "Invalid saved Piñata binding");
  const saved = parsed.data;
  const workspace = await realpath(host?.workspace ?? context.cwd);
  const standard = join((await discoverWorkspaceStore(workspace)).store, digestValue(saved.run));
  // /pinata-new and forks always use a fresh project run, even when the
  // embedding host selected a fixed directory for the original session.
  const custom = saved.directory !== standard;
  const expected = custom && host?.directory ? await realpath(host.directory) : standard;
  if (
    workspace !== saved.workspace ||
    (custom && host?.run && host.run !== saved.run) ||
    expected !== saved.directory ||
    (await realpath(expected)) !== saved.directory
  )
    throw new DomainError("conflict", "Saved run does not match this project or directory");
  const manifest = await readManifest(saved.directory);
  if (
    manifest.workspace !== workspace ||
    manifest.run !== saved.run ||
    manifest.store !== saved.directory
  )
    throw new DomainError("conflict", "Saved binding differs from the run manifest");
  return manifest;
}

export async function ownerIdentity(directory: string): Promise<string | undefined> {
  try {
    const owner = await readOwner(directory);
    return owner && digestValue(owner);
  } catch (error) {
    if (error instanceof StorageError && error.code === "owner_unconfirmed") return "incomplete";
    throw error;
  }
}
