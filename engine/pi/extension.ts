import { bindPiEvents, type PiEventBinding } from "./events.ts";
import { branchGroups } from "./result-groups.ts";
import { registerPinataMessageRenderers } from "./message-renderers.ts";
import { readPersonalGrants } from "./grants.ts";
import { join } from "node:path";
import {
  getAgentDir,
  ModelRuntime,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type InputEvent,
  type InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { canonicalJson, grantsSchema } from "../contracts/index.ts";
import { openHost, type Host, type HostOptions } from "../host/index.ts";
import { processArtifacts } from "../backends/process-transport.ts";
import { coordinatorSeeds, parentBranchArtifact } from "./parent.ts";
import { consumedNoticeIds, piNotifications } from "./notifications.ts";
import { registerCoordinatorTools } from "./tools.ts";
import { parseMention, routeMention, sendMention, type MentionResult } from "./mentions.ts";
import { mentionAutocomplete } from "./mention-autocomplete.ts";
import {
  mentionRequestId,
  readMentionIntent,
  recordMentionInput,
  retainMentionIntent,
} from "./mention-input.ts";
import { installCoordinatorUi, rejectExtraArguments } from "../ui/pi.ts";
import { runArgument, productName, displayText } from "../ui/text.ts";
import { safePreview } from "../sources/preview.ts";
import { ToolPages } from "../sources/pages.ts";
import { projectRuns } from "../sources/project.ts";
import { registerSchemaCommand } from "./schema-command.ts";
import { CoordinatorCompletion } from "./completion.ts";

import { bindingType, savedBinding, ownerIdentity, requireSavedBinding } from "./saved.ts";
import { openProjectSource } from "../sources/saved.ts";
import { surfaceError, type RuntimeSource } from "../sources/runtime.ts";
import {
  DomainError,
  type Manifest,
  type SurfaceError,
  type LeavePlan,
} from "../contracts/index.ts";

type Inspection = { source: RuntimeSource; owner?: string; events?: PiEventBinding };
export type PiExtensionOptions = {
  host?: Omit<HostOptions, "notifications" | "parentContext">;
  open?: typeof openHost;
  navigate?(
    context: ExtensionContext,
    host: Host,
    ref?: import("../contracts/index.ts").AssignmentRef,
  ): Promise<void>;
};
type Binding = {
  session: string;
  host: Host;
  workerNames: Set<string>;
  context: ExtensionContext;
  unsubscribe: () => void;
  pages: ToolPages;
  completion: CoordinatorCompletion;
  events?: Promise<PiEventBinding>;
  leaving?: boolean;
};

async function modelRuntime(context: ExtensionContext, agentDir: string): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  // Public provider registrations are copied through supported APIs. No private
  // registry/session mutation or ambient extension loading is needed.
  for (const id of context.modelRegistry.getRegisteredProviderIds()) {
    const native = context.modelRegistry.getRegisteredNativeProvider(id);
    const config = context.modelRegistry.getRegisteredProviderConfig(id);
    if (native) runtime.registerNativeProvider(native);
    else if (config) runtime.registerProvider(id, config);
  }
  await runtime.refresh({ allowNetwork: false });
  return runtime;
}

export function createPinataExtension(options: PiExtensionOptions = {}): ExtensionFactory {
  return (pi) => {
    if (process.env.PINATA_AGENT === "1") return;
    const bindings = new Map<string, Binding>();
    const pending = new Map<string, Promise<Binding | Inspection>>();
    const inspections = new Map<string, Inspection>();
    const startedSessions = new Set<string>();
    const bindEvents = (binding: Binding): Promise<PiEventBinding> | undefined => {
      if (!startedSessions.has(binding.session)) return;
      binding.events ??= bindPiEvents({
        bus: pi.events,
        sessionId: binding.session,
        source: binding.host.source,
        onReply: (request, reply) => {
          binding.completion.record("pinata_run", request, reply);
          binding.completion.wake();
        },
        diagnostic: (message) => binding.context.ui.notify(message, "warning"),
      });
      return binding.events;
    };
    const addressedInputs = new WeakMap<InputEvent, Promise<InputEventResult>>();
    let configuredGrants = options.host?.grants;
    const closing = new Set<string>();
    const report = (context: ExtensionContext, error: unknown): void => {
      context.ui.notify(
        displayText(error instanceof Error ? error.message : String(error)),
        "error",
      );
    };
    const inspect = async (
      context: ExtensionContext,
      saved: Manifest,
      owner: string | undefined,
      failure: SurfaceError,
      reason?: string,
    ): Promise<Inspection> => {
      const session = context.sessionManager.getSessionId();
      const { source } = await openProjectSource(saved.store, saved);
      const inspection: Inspection = {
        owner,
        source: {
          ...source,
          readOnlyReason:
            reason ??
            (failure.code === "owner_unconfirmed"
              ? failure.message.includes("PID is live")
                ? "Open the owning session to make changes"
                : "Previous owner unconfirmed"
              : "Couldn't open run"),
          readOnlyCode: failure.code,
          readOnlyDetail: failure.message,
          reconnect: async () => {
            if (
              inspections.get(session) !== inspection ||
              context.sessionManager.getSessionId() !== session
            )
              throw new DomainError("conflict", "Select the current session to reconnect");
            return getSource(context, { refresh: true });
          },
        },
      };
      await inspections.get(session)?.events?.close();
      if (startedSessions.has(session))
        inspection.events = await bindPiEvents({
          bus: pi.events,
          sessionId: session,
          source: inspection.source,
        });
      inspections.set(session, inspection);
      return inspection;
    };
    const leave = async (binding: Binding, plan: LeavePlan): Promise<RuntimeSource> => {
      const { session, host, context } = binding;
      const leaveRunning = host.leaveRunning;
      if (
        !leaveRunning ||
        bindings.get(session) !== binding ||
        pending.has(session) ||
        closing.has(session)
      )
        throw new DomainError(
          "conflict",
          "Select the current session before leaving workers running",
        );
      const transfer = (async () => {
        const saved = await requireSavedBinding(context, {
          directory: host.directory,
          workspace: host.workspace,
          run: host.source.run,
        });
        if (closing.has(session) || context.sessionManager.getSessionId() !== session)
          throw new DomainError("conflict", "Session changed");
        pi.appendEntry("pinata.shutdown.v1", {
          session,
          run: host.source.run,
          reason: "leave",
          ownerEpoch: plan.ownerEpoch,
        });
        binding.leaving = true;
        const receipt = await leaveRunning(plan).catch((error: unknown) => {
          // A rejected plan leaves the binding live. Once teardown begins
          // only a fresh owner can safely restore control.
          if (!host.runtime.isClosing) throw error;
          return { status: "owner_unconfirmed" as const, reason: surfaceError(error).message };
        });
        binding.completion.close();
        binding.unsubscribe();
        bindings.delete(session);
        await (await binding.events)?.close();
        const reason =
          receipt.status === "closed"
            ? "Workers left running · Reconnect for control"
            : "Cleanup unconfirmed";
        return inspect(
          context,
          saved,
          await ownerIdentity(saved.store),
          {
            code: receipt.status === "closed" ? "capability_denied" : "owner_unconfirmed",
            message: receipt.reason ?? reason,
          },
          reason,
        );
      })();
      pending.set(session, transfer);
      try {
        return (await transfer).source;
      } finally {
        const missed =
          binding.leaving && bindings.get(session) === binding && !closing.has(session);
        binding.leaving = false;
        pending.delete(session);
        // A settlement can invalidate the plan while its watch is paused.
        if (missed) {
          await host.runtime
            .deliverNotifications(host.caller)
            .catch((error: unknown) => report(context, error));
          binding.completion.wake();
        }
      }
    };
    const select = async (
      context: ExtensionContext,
      { refresh = false, replace = false }: { refresh?: boolean; replace?: boolean } = {},
    ): Promise<Binding | Inspection> => {
      const session = context.sessionManager.getSessionId();
      const existing = bindings.get(session);
      if (closing.has(session)) throw new DomainError("conflict", "Pi session is closing");
      if (existing && !existing.leaving && !replace) {
        existing.context = context;
        await bindEvents(existing);
        return existing;
      }
      const creating = pending.get(session);
      if (creating) {
        if (!replace) return creating;
        await creating;
        return select(context, { replace: true });
      }
      const opening = (async (): Promise<Binding | Inspection> => {
        const saved = replace ? undefined : await savedBinding(context, options.host);
        const fresh =
          replace || (!saved && Boolean(context.sessionManager.getHeader()?.parentSession));
        const prior = inspections.get(session);
        const owner = saved && (await ownerIdentity(saved.store));
        if (!refresh && prior && saved && prior.source.run === saved.run && prior.owner === owner)
          return prior;
        const agentDir = options.host?.agentDir ?? getAgentDir();
        let active: Binding | undefined;
        const inheritContext = coordinatorSeeds();
        let host: Host | undefined;
        let created: Host;
        try {
          created = await (options.open ?? openHost)({
            ...options.host,
            ...(fresh ? { directory: undefined, run: undefined, recovery: false } : {}),
            workspace: saved?.workspace ?? options.host?.workspace ?? context.cwd,
            ...(saved ? { directory: saved.store, run: saved.run, recovery: true } : {}),
            agentDir,
            grants: configuredGrants ?? (await readPersonalGrants(agentDir)),
            modelRuntime: options.host?.modelRuntime ?? (await modelRuntime(context, agentDir)),
            parentModel:
              options.host?.parentModel ??
              (context.model
                ? {
                    provider: context.model.provider,
                    id: context.model.id,
                    thinking: context.thinkingLevel ?? "off",
                  }
                : undefined),
            notifications: piNotifications(pi, () => {
              const parent = active?.context ?? context;
              return parent.sessionManager.getSessionId() === session ? parent : undefined;
            }),
            parentContext: async (_request, caller) => {
              if (!host) throw new Error("Parent context requested before the host was ready");
              return inheritContext(active?.context ?? context, caller, host.directory);
            },
          });
        } catch (error) {
          if (!saved) throw error;
          const failure = surfaceError(error);
          return inspect(context, saved, owner, failure);
        }
        try {
          await prior?.events?.close();
          inspections.delete(session);
          host = created;
          const workerNames = new Set<string>();
          active = {
            session,
            host: {
              ...created,
              source: {
                ...created.source,
                request: (input, signal) => created.source.request(input, signal),
                leavePlan: () =>
                  active &&
                  bindings.get(session) === active &&
                  !active.leaving &&
                  active.context.sessionManager.getSessionFile()
                    ? created.leavePlan?.()
                    : undefined,
                leaveRunning: async (plan) => {
                  if (!active) throw new DomainError("conflict", "Run is not bound");
                  return leave(active, plan);
                },
              },
            },
            workerNames,
            context,
            unsubscribe: () => {},
            pages: new ToolPages({
              artifacts: processArtifacts(created.directory),
              scope: created.caller.run,
            }),
            completion: new CoordinatorCompletion({
              restored: Boolean(saved),
              pi,
              context: () => active?.context ?? context,
              snapshot: () => created.source.snapshot().snapshot,
            }),
          };
          await bindEvents(active);
          active.unsubscribe = created.runtime.subscribe({}, created.caller, (event) => {
            if (event.kind === "snapshot") {
              for (const name of Object.keys(event.snapshot.workers)) workerNames.add(name);
            } else if (event.kind === "committed" && event.transition.kind === "accepted") {
              for (const worker of event.transition.workers) workerNames.add(worker.id);
            }
            if (
              active?.leaving ||
              event.kind !== "committed" ||
              (event.transition.kind !== "settled" &&
                !(
                  event.transition.kind === "message_sent" &&
                  event.transition.message.to === "coordinator"
                ))
            )
              return;
            const notificationId =
              event.transition.kind === "settled"
                ? event.transition.notificationId
                : event.transition.message.id;
            return created.runtime
              .deliverNotifications(created.caller, { notificationId })
              .then(() => {
                if (
                  event.transition.kind === "settled" ||
                  (event.transition.kind === "message_sent" &&
                    event.transition.message.decision === "wait")
                )
                  active?.completion.wake();
              })
              .catch((error: unknown) => report(active?.context ?? context, error));
          });
          if (!saved)
            pi.appendEntry(bindingType, {
              session,
              run: created.caller.run,
              directory: created.directory,
              workspace: created.workspace,
            });
        } catch (error) {
          active?.completion.close();
          active?.unsubscribe();
          await created.close("Pi binding initialization failed");
          await active?.events?.then(
            (events) => events.close(),
            () => {},
          );
          throw error;
        }
        if (existing) bindings.set(`${session}/${existing.host.caller.run}`, existing);
        bindings.set(session, active);
        try {
          await created.runtime.deliverNotifications(created.caller);
        } catch (error) {
          report(context, surfaceError(error).message);
        }
        return active;
      })();
      pending.set(session, opening);
      try {
        return await opening;
      } finally {
        pending.delete(session);
      }
    };
    const getSource = async (
      context: ExtensionContext,
      { refresh = false }: { refresh?: boolean } = {},
    ): Promise<RuntimeSource> => {
      const selected = await select(context, { refresh });
      return "host" in selected ? selected.host.source : selected.source;
    };
    const getBinding = async (context: ExtensionContext): Promise<Binding> => {
      const selected = await select(context);
      if ("host" in selected) return selected;
      throw new DomainError("owner_unconfirmed", selected.source.readOnlyReason ?? "Read only");
    };
    const ui = installCoordinatorUi(pi, getSource, {
      runs: (context, source) =>
        projectRuns(source.location?.workspace ?? context.cwd, () =>
          visibleBindings(context).map((binding) => binding.host.source),
        ),
      demoSettings: (context) =>
        bindings.get(context.sessionManager.getSessionId())?.host.config.ui,
      settings: (_context, source) =>
        [...bindings.values()].find((binding) => binding.host.source === source)?.host.config.ui,
      mode: (_context, source) =>
        [...bindings.values()].find((binding) => binding.host.source === source)?.host.config.mode,
    });
    let sessionManager: ExtensionContext["sessionManager"] | undefined;
    registerPinataMessageRenderers(
      pi,
      () => ui.animateReveal(),
      branchGroups(() => sessionManager),
    );
    registerCoordinatorTools(
      pi,
      async (context, refresh) => {
        const source = await getSource(context, { refresh });
        await ui.bind(context, source);
        return source;
      },
      async (context) => bindings.get(context.sessionManager.getSessionId())?.pages,
      (name, value, reply, context) => {
        bindings.get(context.sessionManager.getSessionId())?.completion.record(name, value, reply);
      },
    );

    const visibleBindings = (context: ExtensionContext): Binding[] => [
      ...new Map(
        [...bindings.values()]
          .filter((binding) => binding.session === context.sessionManager.getSessionId())
          .map((binding) => [binding.host.source.run, binding]),
      ).values(),
    ];
    const restoreDraft = (context: ExtensionContext, text: string): void => {
      if (!context.ui.getEditorText().trim()) context.ui.setEditorText(text);
    };
    const retryCommand = (run: string, token: string): string => {
      return `/pinata-retry ${runArgument(run)}:${token}`;
    };
    const uncertainInput = (context: ExtensionContext, retry: string, reason?: string): void => {
      // A second submission of the original text creates a new assignment.
      // Offer the exact retained envelope and leave any newer draft alone.
      restoreDraft(context, retry);
      const detail = reason ? "\n" + safePreview(reason) : "";
      context.ui.notify(`Receipt uncertain. Retry the same input with\n${retry}${detail}`, "error");
    };
    const showReceipt = (
      context: ExtensionContext,
      result: Extract<MentionResult, { kind: "receipt" }>,
      input: string,
      retry?: string,
    ): void => {
      if (result.receipt.status === "rejected") {
        if (result.receipt.error.code === "commit_unknown" && retry)
          return uncertainInput(context, retry, result.receipt.error.message);
        restoreDraft(context, input);
        context.ui.notify(safePreview(result.receipt.error.message), "error");
        return;
      }
      const draft = context.ui.getEditorText();
      if (!draft.trim() || draft === input) context.ui.setEditorText("");
      pi.sendMessage(
        {
          customType: "pinata.addressed.v1",
          content: canonicalJson({
            assignments: result.receipt.assignments,
            messageId: result.messageId,
            requestId: result.receipt.requestId,
            ...(retry ? { retry } : {}),
          }),
          display: true,
          details: result.receipt,
        },
        { triggerTurn: false },
      );
    };
    const handleMention = async (
      event: InputEvent,
      context: ExtensionContext,
    ): Promise<InputEventResult> => {
      let retry: string | undefined;
      try {
        const input = parseMention(event.text)?.text
          ? recordMentionInput(pi, context, event)
          : undefined;
        const active = await getBinding(context);
        await ui.bind(context, active.host.source);
        const visible = visibleBindings(context);
        const result = await routeMention(
          event.text,
          visible.map((binding) => binding.host.source),
          active.host.source,
          {
            ...(input ? { requestId: mentionRequestId(input) } : {}),
            beforeSend: async (source, envelope) => {
              const target = visible.find((binding) => binding.host.source === source);
              if (!input || !target) throw new Error("Addressed input has no bound run");
              const token = await retainMentionIntent(
                target.host.directory,
                input,
                source.run,
                envelope,
              );
              retry = retryCommand(source.run, token);
            },
          },
        );
        if (result.kind === "ordinary") return { action: "continue" };
        if (result.kind === "error") {
          if (retry && result.uncertain) uncertainInput(context, retry, result.message);
          else {
            restoreDraft(context, event.text);
            context.ui.notify(safePreview(result.message), "error");
          }
          return { action: "handled" };
        }
        if (result.kind === "navigate") {
          const target =
            [...bindings.values()].find((binding) => binding.host.source === result.source) ??
            active;
          try {
            if (options.navigate) await options.navigate(context, target.host, result.ref);
            else if (result.ref) await ui.open(context, "conversation", result.ref, result.source);
            else {
              const mention = parseMention(event.text);
              if (mention) await ui.definition(context, mention.handle, result.source);
            }
          } finally {
            if (!options.navigate && active !== target && bindings.get(active.session) === active)
              await ui.bind(context, active.host.source);
          }
          return { action: "handled" };
        }
        showReceipt(context, result, event.text, retry);
        return { action: "handled" };
      } catch (error) {
        if (retry) uncertainInput(context, retry);
        else {
          restoreDraft(context, event.text);
          report(context, error);
        }
        return { action: "handled" };
      }
    };
    pi.on("input", (event, context) => {
      if (event.source === "extension" || !parseMention(event.text)) return { action: "continue" };
      const existing = addressedInputs.get(event);
      if (existing) return existing;
      const handling = handleMention(event, context);
      addressedInputs.set(event, handling);
      return handling;
    });
    pi.registerCommand("pinata-retry", {
      description:
        "Retry an addressed input's retained exact command using its displayed token; never reroute it.",
      handler: async (args, context) => {
        let retry: string | undefined;
        try {
          const match = /^(?:([\s\S]+):)?([a-f0-9]{64})$/.exec(args.trim());
          if (!match)
            throw new Error(
              "Use /pinata-retry [run-prefix:]input-token from the addressed-input receipt or error.",
            );
          const active = await getBinding(context);
          const selector = match[1]?.startsWith('"')
            ? z.string().parse(JSON.parse(match[1]))
            : match[1];
          const visible = visibleBindings(context);
          const exact = visible.find((binding) => binding.host.source.run === selector);
          const candidates = selector
            ? visible.filter((binding) => binding.host.source.run.startsWith(selector))
            : [active];
          const targets = exact ? [exact] : candidates;
          if (targets.length !== 1)
            throw new Error("Select one original visible run before retrying its addressed input.");
          const target = targets[0];
          const intent = await readMentionIntent(target.host.directory, match[2], {
            run: target.host.source.run,
            session: context.sessionManager.getSessionId(),
          });
          retry = retryCommand(target.host.source.run, match[2]);
          const result = await sendMention(target.host.source, intent.envelope);
          if (result.kind === "error" && !result.uncertain) {
            restoreDraft(context, retry);
            context.ui.notify(safePreview(result.message), "error");
            return;
          }
          if (result.kind !== "receipt")
            return uncertainInput(
              context,
              retry,
              result.kind === "error" ? result.message : undefined,
            );
          showReceipt(context, result, `/pinata-retry ${args}`, retry);
        } catch (error) {
          if (retry) return uncertainInput(context, retry);
          restoreDraft(context, `/pinata-retry ${args}`);
          report(context, error);
        }
      },
    });

    pi.on("before_provider_request", async (event, context) => {
      const active = bindings.get(context.sessionManager.getSessionId());
      if (!active) return;
      active.context = context;
      const state = active.host.source.snapshot().snapshot;
      const ids = consumedNoticeIds(
        context.sessionManager.getBranch(),
        state.outbox,
        event.payload,
      );
      if (!ids.length) return;
      const checkpoint = await parentBranchArtifact(
        context,
        processArtifacts(active.host.directory),
      );
      // Every observation names the same saved branch. Submit one ordered
      // writer group at a time and drain it even if a receipt fails.
      for (let first = 0; first < ids.length; first += 32) {
        const receipts = await Promise.allSettled(
          ids
            .slice(first, first + 32)
            .map((id) =>
              active.host.runtime.recordNotificationConsumption(
                id,
                checkpoint.artifact,
                active.host.caller,
              ),
            ),
        );
        for (const receipt of receipts) if (receipt.status === "rejected") throw receipt.reason;
      }
    });
    pi.on("agent_end", async (_event, context) => {
      const active = bindings.get(context.sessionManager.getSessionId());
      if (!active) return;
      active.context = context;
      await active.host.runtime.deliverNotifications(active.host.caller);
    });
    pi.on("before_agent_start", (event, context) => {
      // Pi 1.1 emits this event only for user prompts, without messageType.
      if ("messageType" in event && event.messageType !== "user") return;
      for (const binding of visibleBindings(context)) {
        binding.context = context;
        binding.completion.pause(false);
      }
    });
    pi.on("agent_before_settle", (event, context) => {
      const entries = [];
      for (const binding of visibleBindings(context)) {
        binding.context = context;
        if (event.outcome !== "completed") {
          binding.completion.pause(true);
          continue;
        }
        const message = binding.completion.ready();
        if (message) entries.push(message);
      }
      if (entries.length) return { entries, continue: true };
    });
    pi.on("agent_settled", (event, context) => {
      for (const binding of visibleBindings(context)) {
        binding.context = context;
        if (event.aborted) binding.completion.pause(true);
        else binding.completion.wake();
      }
    });
    pi.on("session_start", async (event, context) => {
      const session = context.sessionManager.getSessionId();
      sessionManager = context.sessionManager;
      closing.delete(session);
      const repeated = startedSessions.has(session);
      startedSessions.add(session);
      try {
        await select(context, {
          replace: !repeated && (event.reason === "fork" || event.reason === "new"),
        });
      } catch (error) {
        report(context, surfaceError(error).message);
        return;
      }
      if (!repeated && context.mode === "tui") {
        context.ui.addAutocompleteProvider?.((base) =>
          mentionAutocomplete(base, () => {
            const current = bindings.get(session);
            if (!current) return undefined;
            const workers = new Map(
              visibleBindings(context).map(({ host, workerNames }) => [host.source, workerNames]),
            );
            return { current: current.host.source, workers };
          }),
        );
      }
    });
    pi.on("session_shutdown", async (event, context) => {
      const session = context.sessionManager.getSessionId();
      closing.add(session);
      startedSessions.delete(session);
      const opening = pending.get(session);
      if (opening) await Promise.allSettled([opening]);
      if (sessionManager === context.sessionManager) sessionManager = undefined;
      const inspection = inspections.get(session);
      inspections.delete(session);
      await inspection?.events?.close();
      for (const [key, binding] of bindings) {
        if (binding.session !== session) continue;
        bindings.delete(key);
        binding.completion.close();
        binding.unsubscribe();
        const events = await binding.events;
        events?.stop();
        const reason = event.reason ?? "unknown";
        try {
          pi.appendEntry("pinata.shutdown.v1", {
            session,
            run: binding.host.source.run,
            reason,
            ownerEpoch: binding.host.source.snapshot().ownerEpoch,
          });
        } catch {
          context.ui.notify("Pi could not record the session shutdown reason", "warning");
        }
        try {
          const closed = await binding.host.close("Pi session " + reason);
          if (closed.status !== "closed")
            context.ui.notify(
              closed.reason ?? "Cleanup unconfirmed. Inspect the saved run.",
              "warning",
            );
        } catch (error) {
          report(context, surfaceError(error).message);
        } finally {
          await events?.close();
        }
      }
    });
    pi.registerCommand("pinata-new", {
      description: `Select a new ${productName()} run without cancelling existing workers.`,
      handler: async (args, context) => {
        if (rejectExtraArguments(context, "/pinata-new", args)) return;
        const binding = await select(context, { replace: true });
        if ("host" in binding) {
          await ui.bind(context, binding.host.source);
          context.ui.notify(`Selected run ${runArgument(binding.host.caller.run)}`, "info");
        }
      },
    });
    pi.registerCommand("pinata-grants", {
      description:
        "Set host-approved grants for the next new run using the grants JSON schema. Existing worker grants stay frozen.",
      handler: async (args, context) => {
        try {
          configuredGrants = grantsSchema.parse(JSON.parse(args));
          context.ui.notify(
            "Grants saved for the next new run. Use /pinata-new to select it.",
            "info",
          );
        } catch (error) {
          report(context, error);
        }
      },
    });
    registerSchemaCommand(pi);
  };
}

export default function pinataExtension(pi: ExtensionAPI): void | Promise<void> {
  return createPinataExtension()(pi);
}
