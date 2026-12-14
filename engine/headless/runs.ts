import { resolve } from "node:path";
import { DomainError } from "../contracts/common.ts";
import { safeLabel } from "../sources/preview.ts";
import { projectRuns, type ProjectRunList, type ProjectRunCatalog } from "../sources/project.ts";
import type { RuntimeSource } from "../sources/runtime.ts";
import { openSavedSource } from "../sources/saved.ts";
import { isMissing, StorageError } from "../storage/io.ts";
import { requireArgument, type CliArguments } from "./arguments.ts";

export async function listedRuns(
  args: CliArguments,
): Promise<{ catalog: ProjectRunCatalog; list: ProjectRunList }> {
  const workspace = resolve(args.options.get("workspace") ?? process.cwd());
  const catalog = projectRuns(workspace, () => []);
  try {
    return { catalog, list: await catalog.list() };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(
      "invalid_input",
      `Cannot read project at ${safeLabel(workspace)}. Check --workspace and directory permissions.`,
      "workspace",
    );
  }
}

export function describeRuns({ runs, skipped }: ProjectRunList): string {
  const rows = runs.flatMap((entry) => [
    `${entry.createdAt ?? "Undated"}  ${safeLabel(entry.run)}  ${safeLabel(entry.workspace)}`,
    "  " + safeLabel(entry.directory),
  ]);
  if (!rows.length) rows.push("No retained runs found. Use --workspace to select another project.");
  if (skipped) rows.push(`Skipped ${skipped} unreadable run folders.`);
  return rows.join("\n") + "\n";
}

export async function selectSource(
  args: CliArguments,
  report: (text: string) => void,
): Promise<RuntimeSource> {
  if (!args.flags.has("latest")) {
    try {
      return await openSavedSource(resolve(requireArgument(args, 0, "run directory")));
    } catch (error) {
      if (error instanceof StorageError && isMissing(error.cause))
        throw new DomainError(
          "invalid_input",
          "Expected a run directory containing run.json. Use pinata runs to find the directory for a run ID.",
        );
      throw error;
    }
  }

  const { catalog, list } = await listedRuns(args);
  let skipped = list.skipped;
  // This catalog has only saved runs, already in newest-first order.
  for (const run of list.runs) {
    let source: RuntimeSource;
    try {
      source = await catalog.open(run);
    } catch {
      // Discovery validates manifest identity. Reading the journal can still
      // reveal incomplete or corrupt evidence. Never repair it during selection.
      skipped++;
      continue;
    }
    if (skipped) report(`Skipped ${skipped} unreadable run folders.\n`);
    report(`Selected ${safeLabel(source.run)}  ${safeLabel(run.directory)}\n`);
    return source;
  }
  throw new DomainError(
    "invalid_input",
    `No readable run in this project. ${skipped ? "Skipped " + skipped + " unreadable run folders. " : ""}Use pinata runs --workspace PATH to check the project.`,
  );
}
