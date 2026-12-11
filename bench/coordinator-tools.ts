// Observe exactly what a Pi coordinator sends to the loopback provider.
// Capture byte counts only. The fixture has no tokenizer or paid provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { canonicalJson } from "../engine/contracts/index.ts";
import { jsonSchema } from "../engine/contracts/json-schema.ts";
import { createPinataExtension } from "../engine/pi/extension.ts";
import { coordinatorTools } from "../engine/pi/tools.ts";

const cwd = await mkdtemp(join(tmpdir(), "pinata-schema-"));
const sizes: { bodyBytes: number; toolsBytes: number; toolCount: number }[] = [];
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const part of request) chunks.push(Buffer.from(part));
  const body = Buffer.concat(chunks);
  const { tools } = JSON.parse(body.toString("utf8"));
  sizes.push({
    bodyBytes: body.length,
    toolsBytes: tools ? bytes(tools) : 0,
    toolCount: tools?.length ?? 0,
  });
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    'data: {"id":"local","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(cwd, "catalog"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider("loopback", {
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "local",
    models: [
      {
        id: "fixture",
        name: "Coordinator probe",
        reasoning: false,
        input: ["text"],
        contextWindow: 200000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  await modelRuntime.refresh({ allowNetwork: false });
  const model = modelRuntime.getModel("loopback", "fixture");
  assert(model);
  const settingsManager = SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false },
  });
  for (const enabled of [false, true]) {
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noThemes: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      disabledBuiltinExtensions: ["mcp"],
      extensionFactories: enabled
        ? [createPinataExtension({ host: { workspace: cwd, agentDir: cwd, modelRuntime } })]
        : [],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      modelRuntime,
      model,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      resourceLoader,
      tools: enabled ? coordinatorTools.map((tool) => tool.name) : [],
    });
    const runner = session.extensionRunner;
    try {
      await session.bindExtensions({ mode: "print" });
      await session.prompt("Inspect local tool overhead.");
      if (!enabled) continue;
      const agents = runner.getToolDefinition("pinata_agents");
      assert(agents);
      const discovery = await agents.execute(
        "discovery",
        {},
        undefined,
        undefined,
        runner.createToolContext("discovery", undefined),
      );
      const compact = discovery.content.find((part) => part.type === "text");
      assert(compact?.type === "text" && JSON.parse(compact.text).kind === "agents");
      const schemas = coordinatorTools.map(({ name, schema }) => {
        const registered = runner.getToolDefinition(name);
        assert(registered);
        return {
          name,
          canonicalBytes: bytes(jsonSchema(schema)),
          registeredBytes: bytes(registered.parameters),
        };
      });
      assert.equal(sizes.length, 2);
      assert.equal(sizes[1].toolCount - sizes[0].toolCount, schemas.length);
      console.log(
        JSON.stringify(
          {
            schemas,
            withoutExtension: sizes[0],
            withExtension: sizes[1],
            deltaBytes: sizes[1].bodyBytes - sizes[0].bodyBytes,
            discoveryBytes: Buffer.byteLength(compact.text),
            detailsBytes: Buffer.byteLength(canonicalJson(discovery.details)),
            providerTokens: null,
          },
          null,
          2,
        ),
      );
    } finally {
      await runner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  }
} finally {
  await new Promise<void>((done) => server.close(() => done()));
  await rm(cwd, { recursive: true, force: true, maxRetries: 10 });
}
