// Herdr owns the worker's terminal. The supervised peer owns its lifetime:
// closing either process closes their connection, including on host loss.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, get, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { readRecord, writeRecord } from "./process-transport.ts";

const endpointSchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  token: z.uuid(),
});

async function supervisePane(directory: string): Promise<void> {
  const token = randomUUID();
  let claimed = false;
  const server = createServer((request, response) => {
    if (claimed || request.headers.authorization !== token) {
      response.writeHead(403).end();
      return;
    }
    claimed = true;
    server.close();
    response.once("close", () => server.closeAllConnections());
    response.writeHead(200);
    response.flushHeaders();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing worker lifetime endpoint");
    const closed = once(server, "close");
    await writeRecord(join(directory, "pane-lifetime.json"), { port: address.port, token });
    await closed;
  } finally {
    server.close();
  }
}

export async function attachPaneLifetime(directory: string): Promise<() => void> {
  const deadline = performance.now() + 10_000;
  let endpoint;
  while (!(endpoint = await readRecord(join(directory, "pane-lifetime.json"), endpointSchema))) {
    if (performance.now() >= deadline) throw new Error("Worker lifetime endpoint did not start");
    await delay(25);
  }
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      { host: "127.0.0.1", port: endpoint.port, headers: { authorization: endpoint.token } },
      resolve,
    ).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error("Worker lifetime connection was refused");
  }
  const ownerLost = () => process.exit(1);
  response.once("close", ownerLost);
  return () => {
    response.off("close", ownerLost);
    response.destroy();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await supervisePane(process.argv[2]);
