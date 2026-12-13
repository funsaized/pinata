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
export const hooks =
  process.versions.bun || native
    ? undefined
    : nodeModule.registerHooks({
        load(url, context, nextLoad) {
          if (!url.startsWith(engine) || !new URL(url).pathname.endsWith(".ts"))
            return nextLoad(url, context);
          return {
            format: "module",
            source: nodeModule.stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
              sourceUrl: url,
            }),
            shortCircuit: true,
          };
        },
      });
