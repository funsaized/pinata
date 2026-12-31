import { reconcileSession } from "./recovery.ts";
import { worktreePreviews } from "./patch.ts";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  assignmentKey,
  DomainError,
  digestValue,
  grantsSchema,
  manifestSchema,
  workspacePlanSchema,
  type ArtifactRef,
  type BackendPort,
  type CallerAuthority,
  type Config,
  type Grants,
  type ModelRef,
  type ShutdownReceipt,
  type LeavePlan,
  type AssignmentRef,
  type FrozenWorker,
  type WorkspacePort,
} from "../contracts/index.ts";
import type { WorkerResolverOptions } from "../definitions/index.ts";
import {
  Runtime,
  type NotificationPort,
  type RuntimeDiagnostic,
  type WorkerResolver,
} from "../runtime/index.ts";
import { ProcessBackend } from "../backends/process.ts";
import { HerdrBackend } from "../backends/herdr.ts";
import { supervisedSessionProcesses } from "../agent/processes.ts";
import { bindRuntime, type RuntimeSource } from "../sources/runtime.ts";
import { WorkspaceLayer } from "../workspace/index.ts";
import { discoverWorkspaceStore } from "../workspace/location.ts";
import { createApplicationPort } from "../application/runtime.ts";
import { verifyArtifact } from "../storage/journal.ts";
import { isMissing } from "../storage/io.ts";
import { readConfigLayers, resolveRunConfig, webToolNames } from "../definitions/config.ts";
import { builtinTools } from "./tools.ts";
import { processArtifacts } from "../backends/process-transport.ts";
import { loadBootstrap } from "../definitions/typed.ts";

export type HostOptions = {
  recovery?: boolean;
  workspace?: string;
  directory?: string;
  run?: string;
  agentDir?: string;
  definitionDirectories?: readonly string[];
  config?: WorkerResolverOptions["config"];
  parentModel?: ModelRef;
  parentContext?: WorkerResolverOptions["parentContext"];
  grants?: Grants;
  modelRuntime?: ModelRuntime;
  bootstrapModule?: string;
  nodeCommand?: string;
  backends?: Partial<Record<BackendPort["kind"], BackendPort>>;
  tools?: WorkerResolverOptions["tools"];
  notifications?: NotificationPort;
  workspacePort?: WorkspacePort;
  onDiagnostic?(diagnostic: RuntimeDiagnostic): void;
};
export type Host = {
  runtime: Runtime;
  caller: CallerAuthority;
  directory: string;
  workspace: string;
  config: Config;
  source: RuntimeSource;
  leavePlan?(): LeavePlan | undefined;
  leaveRunning?(plan: LeavePlan): Promise<ShutdownReceipt>;
  close(reason?: string): Promise<ShutdownReceipt>;
};

// The host binds filesystem, provider and caller authority once. Surfaces translate
// requests to this runtime; they do not each own a scheduler or a workspace policy.
export async function bindHost(options: HostOptions): Promise<Host> {
  let existing: ReturnType<typeof manifestSchema.parse> | undefined;
  if (options.directory) {
    try {
      existing = manifestSchema.parse(
        JSON.parse(await readFile(join(resolve(options.directory), "run.json"), "utf8")),
      );
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  if (options.recovery && (!existing || !options.run || !options.workspace))
    throw new DomainError(
      "conflict",
      "Recovery requires a matching saved run, directory and workspace",
    );
  const workspace = await realpath(options.workspace ?? existing?.workspace ?? process.cwd());
  if (
    existing &&
    (existing.workspace !== workspace || (options.run && options.run !== existing.run))
  )
    throw new DomainError(
      "conflict",
      "Selected run or workspace differs from the retained manifest",
    );
  const [
    { getAgentDir, ModelRuntime },
    { createWorkerResolver, availableDefinitions, resolveConfig },
    { InProcessBackend },
    { childContextForCommand },
  ] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("../definitions/index.ts"),
    import("../backends/in-process.ts"),
    import("../context/conversation.ts"),
  ]);
  const run = existing?.run ?? options.run ?? randomUUID();
  const location = options.directory ? undefined : await discoverWorkspaceStore(workspace);
  const requestedDirectory = resolve(
    options.directory ?? join(location?.store ?? workspace, digestValue(run)),
  );
  await mkdir(requestedDirectory, { recursive: true, mode: 0o700 });
  const directory = await realpath(requestedDirectory);
  const agentDir = resolve(options.agentDir ?? getAgentDir());
  const configLayers = { ...(await readConfigLayers(workspace, agentDir)), ...options.config };
  const config = resolveConfig([configLayers.personal, configLayers.project, configLayers.run]);
  const modelRuntime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    }));
  const bootstrap = options.bootstrapModule
    ? await loadBootstrap(options.bootstrapModule)
    : undefined;
  if (!options.modelRuntime) await bootstrap?.configureModelRuntime?.(modelRuntime);
  await modelRuntime.refresh({ allowNetwork: false });
  let runtime: Runtime;
  const processOptions = {
    agentDir,
    codemode: config.codemode,
    bootstrapModule: bootstrap?.path,
    nodeCommand: options.nodeCommand,
    children: (ref: AssignmentRef) => runtime.bindChild(ref),
    messages: (ref: AssignmentRef) => runtime.bindMessages(ref),
  };
  const backends: Partial<Record<BackendPort["kind"], BackendPort>> = {
    "in-process": new InProcessBackend({
      agentDir,
      modelRuntime: async () => modelRuntime,
      bootstrap,
      codemode: config.codemode,
      createProcesses: (launch) =>
        supervisedSessionProcesses(launch, { nodeCommand: options.nodeCommand }),
      children: (launch) => runtime.bindChild(launch.ref),
      messages: (launch) => runtime.bindMessages(launch.ref),
    }),
    process: new ProcessBackend(processOptions),
    "herdr-pi": new HerdrBackend(processOptions),
    ...options.backends,
  };
  const configuredTools = Object.values(config.toolProviders).flatMap((provider) => provider.tools);
  const tools = {
    ...Object.fromEntries(configuredTools.map((name) => [name, { access: "write" as const }])),
    ...(config.webExtension
      ? Object.fromEntries(webToolNames.map((name) => [name, { access: "read" as const }]))
      : {}),
    ...builtinTools,
    ...options.tools,
  };
  const caller: CallerAuthority = {
    id: `host-${randomUUID()}`,
    kind: "coordinator",
    run,
    grants: grantsSchema.parse(
      options.grants ?? {
        access: "write",
        tools: Object.keys(tools),
        workspaces: ["shared", "worktree"],
        inheritContext: false,
        delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
      },
    ),
  };
  const workspaceOptions = {
    storeDirectory: directory,
    worktreeRoot: config.worktreeRoot,
    includeUncommitted: config.includeUncommitted,
    nodeCommand: options.nodeCommand,
  };
  const workspaceLayer = new WorkspaceLayer({ ...workspaceOptions, root: workspace });
  const parentRoot = async (parent: AssignmentRef): Promise<string> => {
    const state = bindRuntime(runtime, caller).snapshot().snapshot;
    const accepted = state.workers[parent.worker];
    if (parent.run !== run || !accepted?.workspacePlan)
      throw new DomainError("capability_denied", "Child workspace has no accepted parent plan");
    const plan = workspacePlanSchema.parse(
      JSON.parse(
        Buffer.from(await verifyArtifact(directory, accepted.workspacePlan)).toString("utf8"),
      ),
    );
    if (plan.run !== run || plan.worker !== parent.worker)
      throw new DomainError(
        "capability_denied",
        "Parent workspace identity differs from its frozen plan",
      );
    return plan.destination;
  };
  const workerWorkspace = async (worker: FrozenWorker): Promise<WorkspaceLayer> =>
    worker.parentAssignment
      ? new WorkspaceLayer({ ...workspaceOptions, root: await parentRoot(worker.parentAssignment) })
      : workspaceLayer;
  const scopedWorkspace: WorkspacePort = {
    prepare: async (request, signal) =>
      (await workerWorkspace(request.worker)).prepare(request, signal),
    recover: async (request, signal) =>
      (await workerWorkspace(request.worker)).recover(request, signal),
    capture: (request, signal) => workspaceLayer.capture(request, signal),
    release: (request) => workspaceLayer.release(request),
  };
  function commandResolver(settings: WorkerResolverOptions): WorkerResolver {
    return (requests, caller, storage, context) => {
      // Consecutive independent worktrees share one source observation per
      // command. Never carry it across parent captures or subsequent commands.
      let planFor: ((worker: string) => Promise<ArtifactRef>) | undefined;
      const resolve = createWorkerResolver({
        ...settings,
        parentContext:
          caller.kind === "worker"
            ? childContextForCommand(context?.parentCheckpoint, processArtifacts(directory))
            : settings.parentContext,
        async freezeWorker(worker, _request, authority, artifacts) {
          const port = { ...artifacts, read: (ref: ArtifactRef) => verifyArtifact(directory, ref) };
          if (
            authority.kind === "coordinator" &&
            worker.workspace === "worktree" &&
            !worker.grants.inheritContext
          ) {
            planFor ??= await workspaceLayer.freezeWorktrees(authority.run, port);
            return { ...worker, workspacePlan: await planFor(worker.id) };
          }
          planFor = undefined;
          const layer =
            authority.kind === "worker" && authority.parentAssignment
              ? new WorkspaceLayer({
                  ...workspaceOptions,
                  root: await parentRoot(authority.parentAssignment),
                })
              : workspaceLayer;
          return {
            ...worker,
            workspacePlan: await layer.freeze(
              { run: authority.run, worker: worker.id, mode: worker.workspace },
              port,
            ),
          };
        },
      });
      return resolve(requests, caller, storage, context);
    };
  }
  const definitions = options.definitionDirectories ?? [
    fileURLToPath(new URL("../../agents", import.meta.url)),
    join(agentDir, "pinata", "agents"),
    join(workspace, ".pi", "pinata", "agents"),
  ];
  if (bootstrap?.agents.size) await availableDefinitions(definitions, bootstrap);
  if (options.recovery && existing) {
    if (existing.store !== directory)
      throw new DomainError("conflict", "Saved store directory changed");
    await reconcileSession(existing);
  }
  runtime = await Runtime.open({
    recovery: options.recovery,
    directory,
    resolveConfig: (runConfig) => resolveRunConfig(configLayers, runConfig),
    application: createApplicationPort(),
    discoverDefinitions: async () =>
      (await availableDefinitions(definitions, bootstrap)).map(
        ({ definition, path, digest, outputSchema }) => ({
          definition,
          path,
          digest,
          ...(outputSchema ? { outputSchema } : {}),
        }),
      ),
    ...(existing
      ? { manifest: existing }
      : {
          manifest: {
            schemaVersion: 1,
            run,
            workspace,
            store: directory,
            createdAt: new Date().toISOString(),
          },
        }),
    launchInfo: (authority, current = config) => ({
      parentContextAvailable: authority.kind === "worker" || Boolean(options.parentContext),
      grants: authority.grants,
      backend: current.backend,
      workspace: current.workspace,
      parentModel: options.parentModel,
      models: current.models,
      backends: Object.fromEntries(
        Object.entries(backends).map(([kind, backend]) => [kind, backend.capabilities]),
      ),
    }),
    resolveWorkers: commandResolver({
      cwd: workspace,
      agentDir,
      definitionDirectories: definitions,
      bootstrap,
      config: configLayers,
      parentModel: options.parentModel,
      parentContext: async (request, authority) => {
        if (!options.parentContext)
          throw new DomainError("context_unavailable", "Parent conversation import is unavailable");
        return options.parentContext(request, authority);
      },
      tools,
      backends: Object.fromEntries(
        Object.entries(backends).map(([kind, backend]) => [kind, backend.capabilities]),
      ),
      modelAvailable: (model) =>
        Boolean(modelRuntime.getModel(model.provider, model.id)) &&
        ((model.provider === options.parentModel?.provider &&
          model.id === options.parentModel.id) ||
          modelRuntime
            .getAvailableSnapshot()
            .some(
              (available) => available.provider === model.provider && available.id === model.id,
            )),
    }),
    execution: { backends, workspace: options.workspacePort ?? scopedWorkspace },
    notifications: options.notifications,
    onDiagnostic: options.onDiagnostic,
  });
  if (options.recovery) {
    try {
      await runtime.recover({}, caller);
    } catch (error) {
      await runtime.close({ reason: "Session recovery failed" });
      throw error;
    }
  }
  const source = bindRuntime(runtime, caller);
  const previews = worktreePreviews(source, directory, options.nodeCommand);
  return {
    runtime,
    caller,
    directory,
    workspace,
    config,
    source: {
      ...source,
      recoveryBlocker: (ref) => runtime.recoveryBlocker(ref),
      dispatchHeld: () => runtime.dispatchHeld(),
      async canContinue(ref) {
        const state = source.snapshot().snapshot;
        const worker = state.workers[ref.worker];
        const execution = state.assignments[assignmentKey(ref)]?.execution;
        const checkpoint = state.sessions[ref.worker];
        const capabilities = worker && backends[worker.backend]?.capabilities;
        if (
          ref.run !== run ||
          state.latest[ref.worker] !== ref.assignment ||
          execution?.phase !== "ended" ||
          execution.cleanup !== "confirmed" ||
          !capabilities?.available ||
          !capabilities.continuation ||
          checkpoint?.worker !== ref.worker
        )
          return false;
        try {
          if (checkpoint.format === "scripted") {
            await verifyArtifact(directory, checkpoint.artifact);
            return Boolean(options.backends?.[worker.backend]);
          }
          const [{ readPiSession }, { validateSessionBytes }] = await Promise.all([
            import("../storage/conversation.ts"),
            import("../agent/conversation.ts"),
          ]);
          const { bytes } = await readPiSession(checkpoint.artifact, processArtifacts(directory));
          let branch = false;
          const saved = await validateSessionBytes(bytes, (entry) => {
            if (entry.id === checkpoint.branch) branch = true;
          });
          return saved.id === checkpoint.id && branch;
        } catch {
          return false;
        }
      },
      focusWorkspace: (ref, signal) => runtime.focusWorkspace(ref, caller, signal),
      inspectWorktree: previews.inspect,
      location: { workspace, directory },
    },
    leavePlan: () => runtime.leavePlan(),
    async leaveRunning(plan) {
      try {
        return await runtime.leaveRunning(plan, caller);
      } finally {
        if (runtime.isClosing) await previews.close();
      }
    },
    async close(reason = "Host closed") {
      await previews.close();
      return runtime.close({ reason });
    },
  };
}
