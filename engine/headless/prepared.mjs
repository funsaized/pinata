import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";

// Only these literal requests have packaged output. Leave parsing,
// validation, custom loaders and all other commands to the full CLI.
export function preparedDiscovery(argv) {
  if (argv.at(-1) !== "--json" || !["tools", "schema"].includes(argv[0])) return;
  const named = argv.length === 3 && argv[0] === "schema" && argv[1].startsWith("pinata.");
  if (argv.length !== 2 && !named) return;
  if (process.versions.bun || process.execArgv.length || process.env.NODE_OPTIONS) return;
  try {
    const blob = readFileSync(new URL("./discovery.br", import.meta.url));
    const bytes = blob.subarray(64);
    if (hash("sha256", bytes) !== blob.toString("utf8", 0, 64)) return;
    const packet = brotliDecompressSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
    // The header and both complete replies each occupy a single line.
    const toolsStart = packet.indexOf("\n") + 1;
    const schemaStart = packet.indexOf("\n", toolsStart) + 1;
    if (!toolsStart || !schemaStart || packet.at(-1) !== 10) return;
    const header = packet.toString("utf8", 0, toolsStart - 1);
    const { inputs, ranges } = JSON.parse(header);
    const engine = fileURLToPath(new URL("../", import.meta.url));
    const zod = fileURLToPath(new URL("./", import.meta.resolve("zod")));
    for (const [root, name, digest] of inputs) {
      if (!/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/.test(name)) return;
      const path = join(root === "engine" ? engine : zod, name);
      if (hash("sha256", readFileSync(path)) !== digest) return;
    }
    if (!named)
      return argv[0] === "schema"
        ? packet.subarray(schemaStart)
        : packet.subarray(toolsStart, schemaStart);
    if (Object.hasOwn(ranges, argv[1])) {
      const [start, end] = ranges[argv[1]];
      return packet.toString("utf8", schemaStart + start, schemaStart + end) + "\n";
    }
  } catch {
    // Source checkouts and edited or damaged packages can still answer live.
    return;
  }
}
