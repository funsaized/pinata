import { constants, type Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { basename } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createLsToolDefinition, type LsOperations } from "@earendil-works/pi-coding-agent";

function listing(): LsOperations {
  const entries = new Map<string, Dirent>();
  let hits = 0;
  return {
    exists: (path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    async readdir(path) {
      // Pi skips names it can't stat. A readable directory may still deny
      // traversal. Keep the original stat path in that case, and on filesystems
      // where resolving unknown entry types made readdir itself fail.
      try {
        await access(path, constants.X_OK);
        const children = await readdir(path, { withFileTypes: true });
        return children.map((child) => {
          if (!child.isSymbolicLink() && !child.name.includes("\ufffd"))
            entries.set(child.name, child);
          return child.name;
        });
      } catch {
        return readdir(path);
      }
    },
    stat(path) {
      const entry = entries.get(basename(path));
      if (!entry) return stat(path);
      // Pi awaits each stat. Give the loop a turn even when the whole
      // directory can be served from a single read.
      return ++hits % 128 === 0 ? setImmediate(entry) : entry;
    },
  };
}

export function listTool(cwd: string): ReturnType<typeof createLsToolDefinition> {
  const tool = createLsToolDefinition(cwd);
  return {
    ...tool,
    execute(...args) {
      const { limit } = args[1];
      if (limit !== undefined && limit <= 16) return tool.execute(...args);
      // Calls may overlap or observe different versions of the same directory.
      return createLsToolDefinition(cwd, { operations: listing() }).execute(...args);
    },
  };
}
