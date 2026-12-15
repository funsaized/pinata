import { readFile, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveModel } from "./models.ts";
import { configuredProviders, resolveRunConfig } from "./config.ts";
import { mapFileBatch, supportsWriteBatch } from "../storage/file-batches.ts";
import { digestBytes } from "../storage/io.ts";
import { canonicalJson } from "../contracts/digest.ts";
import {
  DomainError,
  type ArtifactRef,
  type CallerAuthority,
  type ModelRef,
} from "../contracts/common.ts";
import {
  frozenWorkerSchema,
  type FrozenWorker,
  type WorkerRequest,
} from "../contracts/commands.ts";
import {
  type BackendCapabilities,
  type ArtifactPort,
  type SessionCheckpoint,
} from "../contracts/backend.ts";
import { loadoutSchema, type FrozenLoadout } from "../contracts/loadout.ts";
import { schemaRegistry } from "../contracts/schemas.ts";
import type { WorkerResolver } from "../runtime/index.ts";
import {
  findDefinition,
  createDefinitionNameCheck,
  discoverDefinitions,
  type DefinitionScan,
  type DefinitionSource,
} from "./markdown.ts";
import { freezeSkills } from "./resources.ts";
import { trustedSource, verifyBootstrap, type TrustedBootstrap } from "./typed.ts";

export {
  discoverDefinitions,
  findDefinition,
  parseDefinitionMarkdown,
  readDefinition,
} from "./markdown.ts";
export { freezeSkills, materializeSkills, readLoadout, verifyProviders } from "./resources.ts";

export { resolveConfig, webToolNames } from "./config.ts";

export type WorkerResolverOptions = {
  cwd: string;
  agentDir: string;
  definitionDirectories: readonly string[];
  bootstrap?: TrustedBootstrap;
  config?: { personal?: unknown; project?: unknown; run?: unknown };
  parentModel?: ModelRef;
  tools: Readonly<Record<string, { access: "read" | "write" }>>;
  backends: Partial<Record<FrozenWorker["backend"], BackendCapabilities>>;
  modelAvailable(model: ModelRef): boolean | Promise<boolean>;
  parentContext?(
    request: WorkerRequest,
    caller: CallerAuthority,
    checkpoint?: SessionCheckpoint,
  ): Promise<ArtifactRef>;
  freezeWorker?(
    worker: FrozenWorker,
    request: WorkerRequest,
    caller: CallerAuthority,
    artifacts: Pick<ArtifactPort, "put">,
  ): Promise<FrozenWorker>;
};

function workerError(request: WorkerRequest, error: unknown): unknown {
  if (!(error instanceof DomainError)) return error;
  const detail = new DomainError(error.code, `Worker ${request.id}: ${error.message}`, error.field);
  detail.cause = error;
  return detail;
}

export function createWorkerResolver(options: WorkerResolverOptions): WorkerResolver {
  return async (requests, caller, storage, context) => {
    const { config, modelLayers } = context?.config
      ? { config: context.config, modelLayers: context.modelLayers }
      : resolveRunConfig(options.config ?? {});
    const parentModel = caller.kind === "worker" ? context?.parentModel : options.parentModel;
    const artifacts = new Map<string, Promise<ArtifactRef>>();
    const put = (bytes: Uint8Array): Promise<ArtifactRef> => {
      const digest = digestBytes(bytes);
      let pending = artifacts.get(digest);
      if (!pending) {
        pending = storage.putArtifact(bytes);
        artifacts.set(digest, pending);
      }
      return pending;
    };
    const skillSets = new Map<string, Awaited<ReturnType<typeof freezeSkills>>>();
    const providerFiles = new Map<string, { path: string; artifact: ArtifactRef }>();
    const configRef = await put(Buffer.from(canonicalJson(config)));
    const workers: FrozenWorker[] = [];
    const pending: { worker: FrozenWorker; request: WorkerRequest }[] = [];
    const freezePending = async () => {
      const freeze = options.freezeWorker;
      if (!freeze || !pending.length) return;
      const frozen = await mapFileBatch(pending.splice(0), async ({ worker, request }) => {
        try {
          return await freeze.call(options, worker, request, caller, { put });
        } catch (error) {
          throw workerError(request, error);
        }
      });
      workers.push(...frozen);
    };
    // Capture each definition once per command; later commands still see user edits.
    const definitions = new Map<string, DefinitionSource>();
    const checkNames = createDefinitionNameCheck();
    for (const request of requests) {
      // Only independent shared plans from the same definition overlap. Finish
      // them before discovery, parent capture or worktree inspection can start.
      const previous = pending[0]?.request;
      if (
        previous &&
        (previous.agent !== request.agent ||
          previous.workspace !== request.workspace ||
          previous.inheritContext !== request.inheritContext)
      )
        await freezePending();
      try {
        let source = definitions.get(request.agent);
        if (!source) {
          source = await resolveDefinition(
            request.agent,
            options.definitionDirectories,
            options.bootstrap,
            checkNames,
          );
          definitions.set(request.agent, source);
        }
        const definition = source.definition;
        const backend = request.backend ?? config.backend;
        const capabilities = options.backends[backend];
        if (!capabilities?.available)
          throw new DomainError(
            "unsupported",
            capabilities?.reason ?? `Backend ${backend} is unavailable`,
            "backend",
          );
        const lifetime =
          request.lifetime ??
          (backend !== "in-process" && capabilities.surviving ? "surviving" : "attached");
        if (lifetime === "surviving" && !capabilities.surviving)
          throw new DomainError(
            "unsupported",
            `Backend ${backend} cannot survive its host`,
            "lifetime",
          );
        const { model, modelSource, fallbacks } = await resolveModel({
          request,
          definition,
          config,
          modelLayers,
          parentModel,
          caller,
          backend,
          supportsFallbacks: Boolean(capabilities.fallbacks),
          available: (model) => options.modelAvailable(model),
        });
        const access =
          caller.kind === "worker" && caller.grants.access === "read"
            ? "read"
            : definition.pinata.access;
        if (access === "write" && caller.grants.access !== "write")
          throw new DomainError(
            "capability_denied",
            "Definition requires write access outside the caller grant",
            "pinata.access",
          );
        const workspace =
          request.workspace ??
          (source.workspaceDeclared ? definition.pinata.workspace : config.workspace);
        if (!caller.grants.workspaces.includes(workspace))
          throw new DomainError(
            "capability_denied",
            "Selected workspace is not granted",
            "workspace",
          );
        const selectedTools =
          caller.kind === "worker"
            ? definition.tools.filter(
                (name) =>
                  caller.grants.tools.includes(name) &&
                  (access !== "read" || options.tools[name]?.access === "read"),
              )
            : definition.tools;
        const selectedProviders = configuredProviders(config).filter(([, provider]) =>
          provider.tools.some((name) => selectedTools.includes(name)),
        );
        for (const name of selectedTools) {
          const registered = options.tools[name];
          const provided = selectedProviders.some(([, provider]) => provider.tools.includes(name));
          if (selectedProviders.filter(([, provider]) => provider.tools.includes(name)).length > 1)
            throw new DomainError(
              "invalid_input",
              `Multiple configured providers supply ${name}`,
              "toolProviders",
            );
          if (!registered && !provided)
            throw new DomainError("unsupported", `Unknown tool ${name}`, "tools");
          if (!caller.grants.tools.includes(name))
            throw new DomainError(
              "capability_denied",
              `Tool ${name} is outside the caller grant`,
              "tools",
            );
          if (access === "read" && (registered?.access ?? "write") === "write")
            throw new DomainError(
              "capability_denied",
              `Read-only definition cannot use writable tool ${name}`,
              "tools",
            );
        }
        if (new Set(definition.tools).size !== definition.tools.length)
          throw new DomainError("invalid_input", "Definition repeats a tool name", "tools");
        if (
          definition.outputType &&
          !source.outputSchema &&
          !Object.hasOwn(schemaRegistry, definition.outputType)
        )
          throw new DomainError(
            "unsupported",
            `Unregistered output schema ${definition.outputType}`,
            "outputType",
          );
        const inheritance = request.inheritContext ?? definition.pinata.inheritContext;
        if (
          inheritance === "parent" &&
          (!caller.grants.inheritContext ||
            !capabilities.conversationSeed ||
            !options.parentContext)
        )
          throw new DomainError(
            caller.grants.inheritContext ? "unsupported" : "capability_denied",
            caller.grants.inheritContext
              ? "This backend cannot import parent context. Include needed context in task."
              : "Parent context is not granted. Omit inheritContext and include needed context in task, or enable the caller grant.",
            "inheritContext",
          );
        const memory = request.memory ?? definition.pinata.memory;
        if (
          memory.scope !== "none" &&
          (memory.scope !== caller.grants.memory.scope ||
            (memory.access === "write" && caller.grants.memory.access !== "write"))
        )
          throw new DomainError(
            "capability_denied",
            "Selected memory scope or access is not granted",
            "memory",
          );
        if (memory.scope !== "none" && !capabilities.memory)
          throw new DomainError(
            "unsupported",
            `Backend ${backend} does not support scoped memory`,
            "memory",
          );
        const depth =
          request.delegation?.maxDepth ??
          (caller.kind === "worker"
            ? Math.min(definition.pinata.delegation.maxDepth, caller.grants.delegation.maxDepth)
            : definition.pinata.delegation.maxDepth);
        if (depth > caller.grants.delegation.maxDepth)
          throw new DomainError(
            "capability_denied",
            "Delegation depth exceeds the caller grant",
            "delegation",
          );
        if (definition.pinata.skills.length && !capabilities.skills)
          throw new DomainError(
            "unsupported",
            `Backend ${backend} does not support frozen explicit skills`,
            "pinata.skills",
          );
        // All reads are captured before acceptance. Skills never modify the tool or access grant.
        const skillKey = canonicalJson([dirname(source.path), definition.pinata.skills]);
        let skills = skillSets.get(skillKey);
        if (!skills) {
          skills = await freezeSkills(definition.pinata.skills, {
            cwd: dirname(source.path),
            agentDir: options.agentDir,
            artifacts: { put },
            concurrentWrites: supportsWriteBatch(storage),
          });
          skillSets.set(skillKey, skills);
        }
        const providers: FrozenLoadout["providers"] = [];
        for (const [name, provider] of selectedProviders) {
          const requestedPath = resolve(options.cwd, provider.extension);
          let captured = providerFiles.get(requestedPath);
          if (!captured) {
            const path = await realpath(requestedPath);
            captured = { path, artifact: await put(await readFile(path)) };
            providerFiles.set(requestedPath, captured);
          }
          providers.push({ name, ...captured, tools: [...provider.tools] });
        }
        const definitionRef = await put(Buffer.from(canonicalJson(definition)));
        const loadout = loadoutSchema.parse({
          schemaVersion: 1,
          agent: request.agent,
          definition: definitionRef,
          source: { path: source.path, artifact: await put(source.bytes) },
          config: configRef,
          skills,
          providers,
          ...(source.trusted
            ? {
                trusted: source.outputSchema
                  ? { outputSchema: await put(Buffer.from(canonicalJson(source.outputSchema))) }
                  : {},
              }
            : {}),
          ...(definition.pinata.color ? { color: definition.pinata.color } : {}),
          provenance: {
            model: modelSource.index ? `fallback:${modelSource.index}` : modelSource.kind,
            workspace: request.workspace
              ? "task"
              : source.workspaceDeclared
                ? "definition"
                : "config",
          },
        });
        const loadoutRef = await put(Buffer.from(canonicalJson(loadout)));
        const inheritedContext =
          inheritance === "parent"
            ? await options.parentContext?.(request, caller, context?.parentCheckpoint)
            : undefined;
        const worker = frozenWorkerSchema.parse({
          id: request.id,
          agent: request.agent,
          ...(request.origin ? { origin: request.origin } : {}),
          definition: definitionRef,
          ...(definition.pinata.color ? { color: definition.pinata.color } : {}),
          loadout: loadoutRef,
          config: configRef,
          model,
          modelSource,
          fallbacks,
          tools: selectedTools,
          access,
          workspace,
          backend,
          lifetime,
          grants: {
            access,
            tools: selectedTools,
            workspaces: [workspace],
            inheritContext: inheritance === "parent",
            memory,
            delegation: {
              maxDepth: depth,
              ...(depth && caller.grants.delegation.models?.length
                ? { models: caller.grants.delegation.models }
                : {}),
              agents: depth
                ? definition.handoffs.filter((name) =>
                    caller.grants.delegation.agents.includes(name),
                  )
                : [],
              tools: depth ? [...caller.grants.delegation.tools] : [],
              workspaces: depth
                ? caller.grants.delegation.workspaces.filter((mode) =>
                    caller.grants.workspaces.includes(mode),
                  )
                : [],
            },
          },
          ...(inheritedContext ? { context: inheritedContext } : {}),
        });
        if (options.freezeWorker) pending.push({ worker, request });
        else workers.push(worker);
      } catch (error) {
        // A failed earlier plan takes precedence over this request's error.
        await freezePending();
        throw workerError(request, error);
      }
      const first = pending[0]?.worker;
      if (
        first &&
        (pending.length >= 16 ||
          caller.kind !== "coordinator" ||
          first.workspace === "worktree" ||
          first.grants.inheritContext)
      )
        await freezePending();
    }
    await freezePending();
    return structuredClone(workers);
  };
}

export async function availableDefinitions(
  directories: readonly string[],
  bootstrap?: TrustedBootstrap,
  options?: DefinitionScan,
): Promise<DefinitionSource[]> {
  const markdown = await discoverDefinitions(directories, options);
  if (!bootstrap) return markdown;
  const names = markdown.map((source) => source.definition.name);
  const typed = await checkedBootstrap(names, bootstrap);
  return [...markdown, ...typed];
}

async function checkedBootstrap(
  names: readonly string[],
  bootstrap: TrustedBootstrap,
): Promise<DefinitionSource[]> {
  await verifyBootstrap(bootstrap);
  for (const name of names)
    if (bootstrap.agents.has(name))
      throw new DomainError(
        "invalid_input",
        `Trusted and Markdown definitions share the name ${name}`,
        "agent",
      );
  return [...bootstrap.agents.values()].map((agent) => trustedSource(bootstrap, agent));
}

async function resolveDefinition(
  name: string,
  directories: readonly string[],
  bootstrap: TrustedBootstrap | undefined,
  checkNames: ReturnType<typeof createDefinitionNameCheck>,
): Promise<DefinitionSource> {
  if (!bootstrap?.agents.get(name)) return findDefinition(name, directories);
  const names = await checkNames(directories);
  const sources = await checkedBootstrap(names, bootstrap);
  const selected = sources.find((source) => source.definition.name === name);
  if (!selected) throw new DomainError("invalid_input", `No definition found for ${name}`, "agent");
  return selected;
}
