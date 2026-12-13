import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";

// Caching is optional: Node honors NODE_DISABLE_COMPILE_CACHE and reports an
// unavailable cache without throwing. Publish the root path for owned children.
if (!process.versions.bun) {
  const cache = nodeModule.enableCompileCache();
  if (cache.status === nodeModule.constants.compileCacheStatus.ENABLED && cache.directory)
    process.env.NODE_COMPILE_CACHE ??= cache.directory;
}

// Native loading lets Node reuse its cached TypeScript compilation. It
// excludes node_modules and can be disabled, so installed packages still
// need a hook scoped to our engine. Bun loads TypeScript directly.
const engine = new URL("./", import.meta.url).href;
const native = process.features?.typescript && !/\/node_modules\//i.test(engine);
const prepared = !process.versions.bun && !native && readIndex();

function readIndex() {
  try {
    return JSON.parse(readFileSync(new URL("typescript-map.json", engine), "utf8"));
  } catch {
    // A source checkout or an ordinary npm pack need not include the index.
    return undefined;
  }
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourceFor(url) {
  const bytes = readFileSync(new URL(url));
  const entry = prepared && prepared[digest(bytes)];
  if (Array.isArray(entry?.spans)) {
    const output = Buffer.from(bytes);
    const { spans } = entry;
    for (let index = 0; index < spans.length; index += 2) {
      const start = spans[index];
      const end = spans[index + 1];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) break;
      if (start < 0 || start >= output.length || end < 0 || end > output.length) break;
      if (end === 0) output[start] = 59;
      else output.fill(32, start, end);
    }
    // Preserve Node's exact output, including the import's own source URL.
    if (digest(output) === entry.digest)
      return output.toString("utf8") + "\n\n//# sourceURL=" + url;
  }
  return nodeModule.stripTypeScriptTypes(bytes.toString("utf8"), { sourceUrl: url });
}

export const hooks =
  process.versions.bun || native
    ? undefined
    : nodeModule.registerHooks({
        load(url, context, nextLoad) {
          if (!url.startsWith(engine) || !new URL(url).pathname.endsWith(".ts"))
            return nextLoad(url, context);
          return {
            format: "module",
            source: sourceFor(url),
            shortCircuit: true,
          };
        },
      });
