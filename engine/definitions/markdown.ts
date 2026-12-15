import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { definitionSchema, type AgentDefinition } from "../contracts/definition.ts";
import { DomainError, idSchema } from "../contracts/common.ts";
import { fileBatches, mapFileBatch } from "../storage/file-batches.ts";
import { digestBytes, isMissing } from "../storage/io.ts";

export type DefinitionSource = {
  definition: AgentDefinition;
  path: string;
  bytes: Uint8Array;
  digest: string;
  workspaceDeclared: boolean;
  outputSchema?: Record<string, unknown>;
  trusted?: boolean;
};

export function parseDefinitionMarkdown(
  text: string,
  path = "<definition>",
): Omit<DefinitionSource, "bytes" | "digest"> {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const close = normalized.indexOf("\n---", 3);
  const closingLine = close < 0 ? "" : normalized.slice(close + 1).split("\n", 1)[0];
  if (!normalized.startsWith("---\n") || closingLine.trim() !== "---")
    throw new DomainError(
      "invalid_input",
      `${path}: definition requires a closed YAML frontmatter block`,
      "frontmatter",
    );
  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    ({ frontmatter, body } = parseFrontmatter(normalized));
  } catch (error) {
    throw new DomainError(
      "invalid_input",
      `${path}: ${error instanceof Error ? error.message : String(error)}`,
      "frontmatter",
    );
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter))
    throw new DomainError("invalid_input", `${path}: frontmatter must be an object`, "frontmatter");
  if (Object.hasOwn(frontmatter, "instructions"))
    throw new DomainError(
      "invalid_input",
      `${path}: instructions belong in the Markdown body`,
      "instructions",
    );
  const parsed = definitionSchema.safeParse({ ...frontmatter, instructions: body });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path.join(".") || "frontmatter";
    throw new DomainError("invalid_input", `${path}: ${field}: ${issue.message}`, field);
  }
  const pinata = frontmatter.pinata;
  return {
    definition: parsed.data,
    path,
    workspaceDeclared: Boolean(
      pinata && typeof pinata === "object" && Object.hasOwn(pinata, "workspace"),
    ),
  };
}

async function readMarkdown(path: string) {
  const canonical = await realpath(path);
  return { canonical, bytes: await readFile(canonical) };
}

export async function readDefinition(path: string): Promise<DefinitionSource> {
  const { canonical, bytes } = await readMarkdown(path);
  return {
    ...parseDefinitionMarkdown(bytes.toString("utf8"), canonical),
    bytes,
    digest: digestBytes(bytes),
  };
}

// Directories are ordered from lowest to highest precedence. An invalid selected
// override is an error, never permission to fall back to an older definition.
export async function findDefinition(
  name: string,
  directories: readonly string[],
): Promise<DefinitionSource> {
  const path = await definitionPath(name, directories);
  const source = await readDefinition(path);
  checkName(name, path, source.definition.name);
  return source;
}

function checkName(name: string, path: string, declared: string): void {
  if (declared !== name)
    throw new DomainError("invalid_input", `${path}: name must match ${name}`, "name");
}

async function definitionPath(name: string, directories: readonly string[]): Promise<string> {
  idSchema.parse(name);
  for (const directory of [...directories].reverse()) {
    const path = join(directory, `${name}.md`);
    try {
      await lstat(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
      continue;
    }
    return path;
  }
  throw new DomainError("invalid_input", `No definition found for ${name}`, "agent");
}

export type DefinitionScan = {
  requireDirectories?: boolean;
  onInvalid?(error: DomainError): void;
};

async function definitionNames(
  directories: readonly string[],
  options: DefinitionScan,
): Promise<string[]> {
  const names = new Set<string>();
  for (const directory of directories) {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isMissing(error) && !options.requireDirectories) continue;
      throw new DomainError(
        "invalid_input",
        `${directory}: Cannot read definitions directory. Check the path and permissions.`,
        "definitions",
      );
    }
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const name = basename(entry, ".md");
      if (idSchema.safeParse(name).success) names.add(name);
      else
        options.onInvalid?.(
          new DomainError(
            "invalid_input",
            `${join(directory, entry)}: Use a filename matching a lowercase agent name (1-32 letters, digits or hyphens, starting with a letter).`,
            "name",
          ),
        );
    }
  }
  return [...names].sort();
}

// Model and workspace hooks can edit the catalog between typed workers.
// Discover the names and resolve overrides again. Only skip parsing when
// the selected path and all its bytes still match, within this command.
export function createDefinitionNameCheck(): (directories: readonly string[]) => Promise<string[]> {
  type Checked = { path: string; bytes: Buffer };
  let previous = new Map<string, Checked>();
  return async (directories) => {
    const names = await definitionNames(directories, {});
    const next = new Map<string, Checked>();
    let availableBytes = 8 * 1024 * 1024;
    for (const batch of fileBatches(names, { maxFiles: 32 })) {
      const checked = await mapFileBatch(batch, async (name) => {
        const path = await definitionPath(name, directories);
        const { canonical, bytes } = await readMarkdown(path);
        const last = previous.get(name);
        if (last?.path !== canonical || !bytes.equals(last.bytes)) {
          const source = parseDefinitionMarkdown(bytes.toString("utf8"), canonical);
          checkName(name, path, source.definition.name);
        }
        return { name, path: canonical, bytes };
      });
      for (const file of checked) {
        previous.delete(file.name);
        if (file.bytes.length > availableBytes) continue;
        next.set(file.name, file);
        availableBytes -= file.bytes.length;
      }
    }
    previous = next;
    return names;
  };
}

export async function discoverDefinitions(
  directories: readonly string[],
  options: DefinitionScan = {},
): Promise<DefinitionSource[]> {
  const names = await definitionNames(directories, options);
  if (!options.onInvalid)
    return Promise.all(names.map((name) => findDefinition(name, directories)));
  const sources: DefinitionSource[] = [];
  for (const name of names) {
    try {
      sources.push(await findDefinition(name, directories));
    } catch (error) {
      options.onInvalid(
        error instanceof DomainError
          ? error
          : new DomainError(
              "invalid_input",
              `Cannot read ${name}.md. Check the selected file and permissions in ${directories.join(", ")}.`,
              "agent",
            ),
      );
    }
  }
  return sources;
}
