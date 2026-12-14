import { bindPiEvents, type PiEventBinding } from "./events.ts";
import { branchGroups } from "./result-groups.ts";
import { registerPinataMessageRenderers } from "./message-renderers.ts";
import { readPersonalGrants } from "./grants.ts";
import { join } from "node:path";
import {
  getAgentDir,
  ModelRuntime,
  VERSION,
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
import { freezeConversationSeed } from "../context/conversation.ts";
import { consumedNoticeIds, parentBranchArtifact, piNotifications } from "./notifications.ts";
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
import { registerMemoryCommand } from "./memory.ts";
import { registerSchemaCommand } from "./schema-command.ts";
import { completionWatchType, CoordinatorCompletion } from "./completion.ts";

const bindingType = "pinata.runtime.v1";
const bindingSchema = z.strictObject({
  session: z.string(),
  run: z.string(),
  directory: z.string(),
  workspace: z.string(),
});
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
    const pending = new Map<string, Promise<Binding>>();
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
    let nextRun = false;
    const report = (context: ExtensionContext, error: unknown): void => {
      context.ui.notify(
        displayText(error instanceof Error ? error.message : String(error)),
        "error",
      );
    };
    const getBinding = async (context: ExtensionContext): Promise<Binding> => {
      const session = context.sessionManager.getSessionId();
      const existing = bindings.get(session);
      if (existing && !nextRun) {
        existing.context = context;
        await bindEvents(existing);
        return existing;
      }
      const creating = pending.get(session);
      if (creating) return creating;
      const replace = nextRun;
      nextRun = false;
      const opening = (async (): Promise<Binding> => {
        const saved = replace
          ? undefined
          : context.sessionManager
              .getEntries()
              .flatMap((entry) => {
                if (entry.type !== "custom" || entry.customType !== bindingType) return [];
                const value = bindingSchema.safeParse(entry.data);
                return value.success && value.data.session === session ? [value.data] : [];
              })
              .at(-1);
        const agentDir = options.host?.agentDir ?? getAgentDir();
        let active: Binding | undefined;
        let host: Host | undefined;
        const created = await (options.open ?? openHost)({
          ...options.host,
          workspace: saved?.workspace ?? options.host?.workspace ?? context.cwd,
          ...(saved ? { directory: saved.directory, run: saved.run } : {}),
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
          parentContext: async () => {
            if (!host) throw new Error("Parent context requested before the host was ready");
            const artifacts = processArtifacts(host.directory);
            const parent = await parentBranchArtifact(active?.context ?? context, artifacts);
            return (
              await freezeConversationSeed({
                checkpoint: {
                  ...parent,
                  worker: "coordinator",
                  format: "pi",
                  producerVersion: VERSION,
                },
                artifacts,
              })
            ).artifact;
          },
        });
        host = created;
        const workerNames = new Set<string>();
        active = {
          session,
          host: created,
          workerNames,
          context,
          unsubscribe: () => {},
          pages: new ToolPages({
            artifacts: processArtifacts(created.directory),
            scope: created.caller.run,
          }),
          completion: new CoordinatorCompletion({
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
              if (event.transition.kind === "settled") active?.completion.wake();
            })
            .catch((error: unknown) => report(active?.context ?? context, error));
        });
        if (existing) bindings.set(`${session}/${existing.host.caller.run}`, existing);
        bindings.set(session, active);
        pi.appendEntry(bindingType, {
          session,
          run: created.caller.run,
          directory: created.directory,
          workspace: created.workspace,
        });
        await created.runtime.deliverNotifications(created.caller);
        return active;
      })();
      pending.set(session, opening);
      try {
        return await opening;
      } finally {
        pending.delete(session);
      }
    };
    const ui = installCoordinatorUi(
      pi,
      async (context) => (await getBinding(context)).host.source,
      {
        runs: (context, source) =>
          projectRuns(source.location?.workspace ?? context.cwd, () =>
            visibleBindings(context).map((binding) => binding.host.source),
          ),
        demoSettings: (context) =>
          bindings.get(context.sessionManager.getSessionId())?.host.config.ui,
        settings: (_context, source) =>
          [...bindings.values()].find((binding) => binding.host.source === source)?.host.config.ui,
        mode: (_context, source) =>
          [...bindings.values()].find((binding) => binding.host.source === source)?.host.config
            .mode,
      },
    );
    let sessionManager: ExtensionContext["sessionManager"] | undefined;
    registerPinataMessageRenderers(
      pi,
      () => ui.animateReveal(),
      branchGroups(() => sessionManager),
    );
    registerCoordinatorTools(
      pi,
      async (context) => {
        const source = (await getBinding(context)).host.source;
        await ui.bind(context, source);
        return source;
      },
      async (context) => (await getBinding(context)).pages,
      (name, value, reply, context) => {
        bindings.get(context.sessionManager.getSessionId())?.completion.record(name, value, reply);
      },
    );
    registerMemoryCommand(pi, async (context) => (await getBinding(context)).host);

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
    pi.on("session_start", async (_event, context) => {
      const session = context.sessionManager.getSessionId();
      sessionManager = context.sessionManager;
      startedSessions.add(session);
      const binding = await getBinding(context);
      if (context.mode === "tui") {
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
      if (
        context.sessionManager
          .getBranch()
          .some((entry) => entry.type === "custom" && entry.customType === completionWatchType)
      )
        binding.completion.wake();
    });
    pi.on("session_shutdown", async (_event, context) => {
      await Promise.allSettled(pending.values());
      const session = context.sessionManager.getSessionId();
      if (sessionManager === context.sessionManager) sessionManager = undefined;
      startedSessions.delete(session);
      for (const [key, binding] of bindings) {
        if (binding.session !== session) continue;
        const events = await binding.events;
        events?.stop();
        binding.completion.close();
        binding.unsubscribe();
        const closed = await binding.host.close("Pi session closed");
        await events?.close();
        if (closed.status !== "closed")
          context.ui.notify(
            closed.reason ??
              "Owned activity remains unconfirmed; inspect retained cleanup evidence before continuing.",
            "warning",
          );
        bindings.delete(key);
      }
    });
    pi.registerCommand("pinata-new", {
      description: `Select a new ${productName()} run without cancelling existing workers.`,
      handler: async (args, context) => {
        if (rejectExtraArguments(context, "/pinata-new", args)) return;
        nextRun = true;
        const binding = await getBinding(context);
        context.ui.notify(`Selected run ${runArgument(binding.host.caller.run)}`, "info");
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
