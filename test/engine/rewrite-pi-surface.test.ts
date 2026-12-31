import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createEventBus,
  type AutocompleteProviderFactory,
  type EventBus,
  DefaultResourceLoader,
  initTheme,
  type KeybindingsManager,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type InputEvent,
} from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  Editor,
  getKeybindings,
  TuiAltScreen,
  stripTerminalSequences,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { PinataScreen } from "../../engine/ui/screen.ts";
import { uiText } from "../../engine/ui/text.ts";
import { MemoryTerminal, UiSource, uiState } from "./rewrite-ui-fixture.ts";
import { StateSnapshots } from "../../engine/core/snapshot.ts";
import { safePreview } from "../../engine/sources/preview.ts";
import { preview } from "../../engine/pi/receipts.ts";
import { mentionAutocomplete } from "../../engine/pi/mention-autocomplete.ts";
import { createPinataExtension } from "../../engine/pi/extension.ts";
import { resultGroups } from "../../engine/pi/result-groups.ts";
import { invokeCoordinatorTool } from "../../engine/pi/tools.ts";
import {
  completionMessageType,
  workerMessageType,
  noticeId,
  piNotifications,
} from "../../engine/pi/notifications.ts";
import { parseMention, routeMention } from "../../engine/pi/mentions.ts";
import { readMentionIntent } from "../../engine/pi/mention-input.ts";
import { openHost, type Host } from "../../engine/host/index.ts";
import {
  surfaceReplySchema,
  commandEnvelopeSchema,
  toolPageSchema,
  assignmentKey,
  type AssignmentRef,
  type Grants,
} from "../../engine/contracts/index.ts";
import { toolContentBytes } from "../../engine/sources/pages.ts";
import {
  batchMessageType,
  completionWatchType,
  CoordinatorCompletion,
} from "../../engine/pi/completion.ts";
import { request as extensionRequest } from "../../examples/integrations/rpc-client.ts";
import { FixtureArtifacts } from "./rewrite-application-fixture.ts";
import { surfaceFixture } from "./rewrite-surface-fixture.ts";
import { deferred } from "./deferred.ts";

async function noticeParent(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-notices-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "parent"));
  manager.appendMessage({ role: "user", content: "Request", timestamp: Date.now() });
  const path = manager.getSessionFile();
  assert(path);
  const ref = { run: "session", worker: "scout", assignment: 1 };
  const input = (id: string) => ({ kind: "message" as const, id, ref, text: "Update" });
  const options = {
    artifacts: new FixtureArtifacts(join(directory, "artifacts")),
    signal: t.signal,
  };
  return { manager, path, input, options };
}

test("notices share the current parent check and verify the saved file again on retry", async (t) => {
  const { manager, path, input, options } = await noticeParent(t);
  const checks = t.mock.method(manager, "getEntries");
  let sent = 0;
  const port = piNotifications(
    {
      sendMessage(message) {
        sent++;
        manager.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        );
      },
    },
    () => ({ sessionManager: manager }),
  );
  const ids = ["first", "second", "third", "first"];
  const deliver = () => ids.map((id) => port.deliver(input(id), options));
  const expected = ids.map(() => ({ status: "delivered" }));
  assert.deepEqual(await Promise.all(deliver()), expected);
  assert.equal(sent, 3);
  assert.equal(checks.mock.callCount(), 2);
  const original = await readFile(path, "utf8");
  const invalid = original.replace('"custom_message"', '"broken_message"');
  assert.notEqual(invalid, original);
  assert.equal(invalid.length, original.length);
  for (const bytes of [invalid, original.slice(0, -1)]) {
    await writeFile(path, bytes);
    for (const record of await Promise.allSettled(deliver())) {
      assert.equal(record.status, "rejected");
      assert.equal(record.reason.code, "context_unavailable");
    }
  }
  await writeFile(path, original);
  assert.deepEqual(await Promise.all(deliver()), expected);
  assert.equal(sent, 3);
});

test("duplicates wait for their own send when Pi yields between appends", async (t) => {
  const { manager, input, options } = await noticeParent(t);
  const checks = t.mock.method(manager, "getEntries");
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const sent: (string | undefined)[] = [];
  const port = piNotifications(
    {
      sendMessage(message) {
        sent.push(noticeId({ type: "custom_message", ...message }));
        manager.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        );
        clock += 10;
      },
    },
    () => ({ sessionManager: manager }),
  );
  const ids = ["first", "second", "second", "first"];
  const receipts = await Promise.all(ids.map((id) => port.deliver(input(id), options)));
  assert.deepEqual(sent, ["first", "second"]);
  assert.deepEqual(
    receipts,
    ids.map(() => ({ status: "delivered" })),
  );
  assert.equal(checks.mock.callCount(), 2);
});

test("cancelling a duplicate leaves the sender and other receipts independent", async (t) => {
  const { manager, input, options } = await noticeParent(t);
  const source = new AbortController();
  let sent = 0;
  const port = piNotifications(
    {
      sendMessage(message) {
        sent++;
        source.abort();
        manager.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        );
      },
    },
    () => ({ sessionManager: manager }),
  );
  const notice = input("shared");
  const sender = port.deliver(notice, options);
  const cancelled = port.deliver(notice, { ...options, signal: source.signal });
  const observer = port.deliver(notice, options);
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.deepEqual(await sender, { status: "delivered" });
  assert.deepEqual(await observer, { status: "delivered" });
  assert.equal(sent, 1);
});

test("a saved notice needs a complete parent even across long records", async (t) => {
  const { manager, path, input, options } = await noticeParent(t);
  const ids = ["before", "after"];
  manager.appendCustomMessageEntry(workerMessageType, "first", true, input(ids[0]));
  manager.appendCustomEntry("history", { text: "🍬".repeat(70_000) });
  manager.appendCustomMessageEntry(workerMessageType, "last", true, input(ids[1]));
  manager.appendCustomEntry("tail", { complete: true });
  const port = piNotifications({ sendMessage: () => assert.fail("Already appended") }, () => ({
    sessionManager: manager,
  }));
  const check = () => ids.map((id) => port.deliver(input(id), options));
  const expected = ids.map(() => ({ status: "delivered" }));
  const original = await readFile(path, "utf8");
  assert.deepEqual(await Promise.all(check()), expected);
  const end = original.lastIndexOf("\n", original.length - 2);
  await writeFile(path, original.slice(0, end + 1) + "{bad}\n");
  for (const receipt of await Promise.allSettled(check())) {
    assert.equal(receipt.status, "rejected");
    assert.equal(receipt.reason.code, "context_unavailable");
  }
  await writeFile(path, original);
  assert.deepEqual(await Promise.all(check()), expected);
});

test("a failed append leaves its siblings independent and retries only the missing message", async (t) => {
  const { manager, input, options } = await noticeParent(t);
  let fail = true;
  const sent: unknown[] = [];
  const port = piNotifications(
    {
      sendMessage(message) {
        const id = noticeId({ type: "custom_message", ...message });
        if (fail && id === "second") {
          fail = false;
          throw new Error("parent unavailable");
        }
        sent.push(id);
        manager.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        );
      },
    },
    () => ({ sessionManager: manager }),
  );
  const send = (id: string) => port.deliver(input(id), options);
  const receipts = await Promise.all([
    send("first"),
    assert.rejects(send("second"), /parent unavailable/),
    send("third"),
    send("second"),
  ]);
  assert.deepEqual(receipts[3], { status: "undelivered" });
  assert.deepEqual(sent, ["first", "third"]);
  for (const id of ["first", "second", "third"])
    assert.deepEqual(await send(id), { status: "delivered" });
  assert.deepEqual(sent, ["first", "third", "second"]);
});

test("a notice arriving during a parent scan gets its own observation", async (t) => {
  const { manager, input, options } = await noticeParent(t);
  const first = input("first"),
    second = input("second");
  manager.appendCustomMessageEntry(workerMessageType, "saved", true, first);
  const sent: unknown[] = [];
  const port = piNotifications(
    {
      sendMessage(message) {
        sent.push(message.details);
      },
    },
    () => ({ sessionManager: manager }),
  );
  const entries = manager.getEntries.bind(manager);
  let later: Promise<unknown> | undefined;
  t.mock.method(
    manager,
    "getEntries",
    () => {
      const snapshot = entries();
      manager.appendCustomMessageEntry(workerMessageType, "new", true, second);
      later = port.deliver(second, options);
      return snapshot;
    },
    { times: 1 },
  );
  assert.deepEqual(await port.deliver(first, options), { status: "delivered" });
  assert.deepEqual(await later, { status: "delivered" });
  assert.deepEqual(sent, []);
});

test("cancellation during a pending parent check prevents the send and permits retry", async (t) => {
  const { manager, input, options } = await noticeParent(t);
  const source = new AbortController();
  const notice = input("late");
  let sent = 0;
  const port = piNotifications(
    {
      sendMessage(message) {
        sent++;
        manager.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        );
      },
    },
    () => ({ sessionManager: manager }),
  );
  const pending = port.deliver(notice, { ...options, signal: source.signal });
  source.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(sent, 0);
  assert.deepEqual(await port.deliver(notice, options), { status: "delivered" });
  assert.equal(sent, 1);
});

test("queued notices need membership in memory and on disk for the same parent", async (t) => {
  const { manager, path, input, options } = await noticeParent(t);
  let sent = 0;
  const port = piNotifications(
    {
      sendMessage() {
        sent++;
      },
    },
    () => ({ sessionManager: manager }),
  );
  const notice = input("queued");
  const send = () => port.deliver(notice, options);
  const held = { status: "undelivered" };
  assert.deepEqual(await send(), held);
  const original = await readFile(path, "utf8");
  manager.appendCustomMessageEntry(workerMessageType, "pending", true, notice);
  const saved = await readFile(path, "utf8");
  await writeFile(path, original);
  assert.deepEqual(await send(), held);
  await writeFile(path, saved.replace(manager.getSessionId(), "different-parent"));
  assert.deepEqual(await send(), held);
  await writeFile(path, saved);
  assert.deepEqual(await send(), { status: "delivered" });
  assert.equal(sent, 1);
  // A fresh transport has no local record of the send. It must still
  // wait for durable proof without appending the in-memory entry twice.
  await writeFile(path, original);
  const fresh = piNotifications(
    {
      sendMessage() {
        sent++;
      },
    },
    () => ({ sessionManager: manager }),
  );
  assert.deepEqual(await fresh.deliver(notice, options), held);
  assert.equal(sent, 1);
  await writeFile(path, saved);
  assert.deepEqual(await fresh.deliver(notice, options), { status: "delivered" });

  const switched = port.deliver(input("other"), options);
  manager.newSession();
  assert.deepEqual(await switched, held);
  assert.equal(sent, 1);
});

async function fixture(
  t: TestContext,
  options: {
    recorded?: boolean;
    dropCompletion?: () => boolean | "marker";
    grants?: Grants;
    personalGrants?: Grants;
    run?: string;
    respond?: FauxResponseFactory;
    coordinatorTools?: boolean;
    beforeBind?(bus: EventBus): Promise<void>;
  } = {},
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-pi-surface-")));
  const workspace = join(directory, "workspace");
  const agentDir = join(directory, "pi");
  await Promise.all([mkdir(workspace), mkdir(agentDir)]);
  if (options.personalGrants) {
    await mkdir(join(agentDir, "pinata"));
    await writeFile(
      join(agentDir, "pinata", "grants.json"),
      JSON.stringify(options.personalGrants),
    );
  }
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const faux = fauxProvider({
    provider: "coordinator-fixture",
    models: [{ id: "script", contextWindow: 200_000, maxTokens: 4096 }],
  });
  const respond = options.respond;
  faux.setResponses(
    Array.from({ length: 20 }, () => async (context, options, _state, model) => {
      // The native faux provider does not issue HTTP and does not call this
      // public hook itself. Exercise Pi's provider-boundary callback explicitly.
      await options?.onPayload?.({ messages: context.messages }, model);
      return respond
        ? respond(context, options, _state, model)
        : fauxAssistantMessage("@scout model-output-is-data");
    }),
  );
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const hosts: Host[] = [];
  const eventBus = createEventBus();
  const navigation: Array<AssignmentRef | undefined> = [];
  const settings = SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    eventBus,
    cwd: workspace,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    disabledBuiltinExtensions: ["mcp"],
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      createPinataExtension({
        host: {
          workspace,
          directory: join(directory, "run"),
          agentDir,
          modelRuntime,
          config: { run: { codemode: false } },
          parentModel: { provider: "coordinator-fixture", id: "script", thinking: "off" },
          grants: options.grants,
          run: options.run,
        },
        open: async (options) => {
          const host = await openHost(options);
          hosts.push(host);
          return host;
        },
        navigate: async (_context, _host, ref) => {
          navigation.push(ref);
        },
      }),
      (pi) => {
        pi.on("context", (event) => {
          const drop = options.dropCompletion?.();
          if (!drop) return;
          return {
            messages: event.messages.flatMap((message) => {
              if (message.role !== "custom" || message.customType !== completionMessageType)
                return [message];
              if (drop !== "marker") return [];
              return [
                {
                  ...message,
                  content:
                    typeof message.content === "string"
                      ? (message.content.split("\n").at(-1) ?? "")
                      : "",
                },
              ];
            }),
          };
        });
      },
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const manager = SessionManager.create(workspace, join(directory, "sessions"));
  if (options.recorded !== false)
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Existing coordinator conversation" }],
      timestamp: Date.now(),
    });
  const { session } = await createAgentSession({
    cwd: workspace,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    sessionManager: manager,
    resourceLoader: loader,
    settingsManager: settings,
    tools: options.coordinatorTools ? ["pinata_run", "pinata_wait", "pinata_answer"] : [],
  });
  const notices: string[] = [];
  const autocomplete: AutocompleteProviderFactory[] = [];
  let draft = "";
  const errors: string[] = [];
  initTheme("dark", false);
  await options.beforeBind?.(eventBus);
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      addAutocompleteProvider: (factory) => autocomplete.push(factory),
      setEditorText: (text) => {
        draft = text;
      },
      getEditorText: () => draft,
      notify: (message, kind) => {
        notices.push(message);
        if (kind === "error") errors.push(message);
      },
    },
    onError: (error) => errors.push(error.error),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    for (const host of hosts) await host.close("Fixture teardown");
    await rm(directory, { recursive: true, force: true });
  });
  const inputHandler = loader
    .getExtensions()
    .extensions.flatMap((extension) => extension.handlers.get("input") ?? [])[0];
  assert(inputHandler);
  return {
    session,
    autocomplete,
    manager,
    faux,
    hosts,
    navigation,
    notices,
    errors,
    inputHandler,
    eventBus,
    draft: () => draft,
  };
}

test("schema browsing and palette picking leave the draft, session and next model input alone", async (t) => {
  const f = await fixture(t, {
    respond: (context) => {
      assert.doesNotMatch(
        JSON.stringify(context.messages),
        /pinata\.schema\.v1|pinata\.grants\.v1|Piñata palette/,
      );
      return fauxAssistantMessage("Done");
    },
  });
  const ui = f.session.extensionRunner.getUIContext();
  ui.setEditorText("original draft");
  const tui = new TuiAltScreen(new MemoryTerminal());
  tui.requestRender = () => {};
  const keys = getKeybindings() as KeybindingsManager;
  let drive: (component: Component) => void = () => {};
  ui.custom = (factory) =>
    new Promise((resolve, reject) => {
      Promise.resolve(factory(tui, ui.theme, keys, resolve))
        .then(drive)
        .catch(reject);
    });
  const render = (view: Component) => stripTerminalSequences(view.render(80).join("\n"));
  const before = structuredClone(f.session.messages);
  const entries = f.manager.getEntries().length;
  drive = (view) => {
    assert.match(render(view), /Piñata schemas/);
    for (const key of "grants") view.handleInput?.(key);
    assert.match(render(view), /pinata\.grants\.v1/);
    view.handleInput?.("\r");
    assert.match(render(view), /"properties"/);
    view.handleInput?.("\u001b[6~");
    assert.doesNotMatch(render(view), /Lines 1–/);
    view.handleInput?.("\u001b");
    assert.match(render(view), /Piñata schemas/);
    view.handleInput?.("\u001b");
  };
  for (let i = 0; i < 3; i++) await f.session.prompt("/pinata-schema");
  drive = (view) => {
    assert.match(render(view), /pinata\.extension-reply\.v1/);
    view.handleInput?.("\u001b[F");
    assert.doesNotMatch(render(view), /Lines 1–/);
    view.handleInput?.("\u001b");
  };
  await f.session.prompt("/pinata-schema pinata.extension-reply.v1");
  await f.session.prompt("/pinata-schema missing");
  assert.match(f.errors.at(-1) ?? "", /Unknown schema/);
  drive = (view) => {
    assert.match(render(view), /inherit\s+current/);
    for (const key of "drac") view.handleInput?.(key);
    view.handleInput?.("\r");
  };
  await f.session.prompt("/pinata pallete");
  assert(f.notices.some((line) => line.includes("palette: dracula")));
  drive = (view) => {
    assert.match(render(view), /dracula\s+current/);
    view.handleInput?.("\u001b[B");
    view.handleInput?.("\u001b");
  };
  await f.session.prompt("/pinata-palette");
  await f.session.prompt("/pinata palette");
  await f.session.prompt("/pinata palette bad-name");
  assert.match(f.errors.at(-1) ?? "", /Use \/pinata palette/);
  await f.session.prompt("/pinata help");
  assert.match(f.notices.at(-1) ?? "", /palette \[name\]/);
  assert.deepEqual(f.session.messages, before);
  assert.equal(f.manager.getEntries().length, entries);
  assert.equal(ui.getEditorText(), "original draft");
  await f.session.prompt("Continue the original task");
  const reply = f.session.messages.at(-1);
  assert(reply?.role === "assistant" && reply.stopReason === "stop");
});

test(
  "Pi demo is isolated from the selected run, draft, palette and provider",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ui = f.session.extensionRunner.getUIContext();
    ui.setEditorText("unfinished parent draft");
    await f.session.prompt("/pinata palette nord");
    const host = f.hosts[0];
    const before = host.source.snapshot().snapshot;
    const entries = structuredClone(f.manager.getEntries());
    const tui = new TuiAltScreen(new MemoryTerminal());
    tui.requestRender = () => {};
    const keys = getKeybindings() as KeybindingsManager;
    let mode: "demo" | "cancel" | "parent" = "demo";
    const drive = async (view: Component) => {
      assert(view instanceof PinataScreen);
      const router = view.router;
      const render = () => stripTerminalSequences(view.render(80).join("\n"));
      const send = async (text: string) => {
        while (
          Object.values(router.state.assignments).some(
            (a) =>
              a.ref.worker === router.selected?.worker &&
              ["preparing", "queued"].includes(a.execution.phase),
          )
        ) {
          t.signal.throwIfAborted();
          await nextTurn();
        }
        router.setDraft(text);
        const reply = await router.submit();
        assert(
          reply.status === "ok" &&
            reply.response.method === "execute" &&
            reply.response.result.status === "accepted",
          JSON.stringify(reply),
        );
      };
      const waitFor = async (worker: string, assignment: number) => {
        const reply = await router.source.request(
          { method: "wait", input: { targets: [{ worker, assignment, run: router.state.run }] } },
          t.signal,
        );
        assert(
          reply.status === "ok" &&
            reply.response.method === "wait" &&
            reply.response.result.status === "settled",
        );
        return reply.response.result.results[0];
      };
      if (mode === "parent") {
        assert.equal(router.source.run, host.source.run);
        assert.equal(router.palette, "nord");
        assert.deepEqual(router.state.workers, {});
      } else {
        assert.equal(router.source.run, "offline-demo");
        assert.equal(router.palette, "pinata");
        assert.match(render(), /Demo 1\/4/);
        const narrow = () => stripTerminalSequences(view.render(30).join(" ")).replace(/\s+/g, " ");
        router.setFilter("attention");
        assert.match(narrow(), /Tab to Unfinished to find the workers\./);
        router.setFilter("unfinished");
        router.navigate("fleet", { run: router.source.run, worker: "review", assignment: 1 });
        view.handleInput("\x1b[D");
        assert.match(narrow(), /Right expands this branch\./);
        view.handleInput("\x1b[C");
        assert.match(narrow(), /Right then Enter opens scout\./);
        assert.doesNotMatch(
          Object.values(router.state.assignments)
            .map((a) => a.task)
            .join(" "),
          /Enter|Press|Demo/,
        );
        view.handleInput("\x1b[C");
        view.handleInput("\r");
        assert.match(render(), /Trace the HTTP parser/);
        router.setPalette("rose-pine-dawn");
        if (mode === "cancel") {
          await router.control("cancel");
          assert.match(render(), /Demo stopped/);
          const review = await waitFor("review", 1);
          assert.doesNotMatch(review.summary, /found|Review complete/);
          assert.match(review.summary, /prerequisite stopped/);
        } else {
          await send("Trace the HTTP parser");
          const scout = await waitFor("scout", 1);
          assert.match(scout.summary, /server\/parser/);
          assert.doesNotMatch(scout.summary, /Esc|Press/);
          assert.match(render(), /released review/);
          view.handleInput("\x1b");
          view.handleInput("\x1b[D");
          view.handleInput("\r");
          assert.equal(router.selected?.worker, "review");
          await send("Review the findings");
          assert.match((await waitFor("review", 1)).summary, /Review complete/);
          await send("Suggest a test");
          assert.match((await waitFor("review", 2)).summary, /empty HTTP request/);
          assert.equal(router.state.latest.review, 2);
        }
        view.handleInput("\x1b");
      }
      view.handleInput("\x1b");
      view.dispose();
    };
    ui.custom = (factory) =>
      new Promise((resolve, reject) => {
        Promise.resolve(factory(tui, ui.theme, keys, resolve))
          .then(drive)
          .catch(reject);
      });
    await f.session.prompt("/pinata demo");
    assert.deepEqual(f.errors, []);
    mode = "cancel";
    await f.session.prompt("/pinata demo");
    assert.deepEqual(f.errors, []);
    mode = "parent";
    await f.session.prompt("/pinata");
    assert.deepEqual(f.errors, []);
    assert.deepEqual(host.source.snapshot().snapshot, before);
    assert.deepEqual(f.manager.getEntries(), entries);
    assert.equal(ui.getEditorText(), "unfinished parent draft");
    assert.equal(f.faux.state.callCount, 0);
  },
);

test("argumentless Pi commands reject trailing text without switching runs or overwriting drafts", async (t) => {
  const f = await fixture(t);
  const initialRuns = f.hosts.map((host) => host.caller.run);
  const ui = f.session.extensionRunner.getUIContext();
  for (const command of [
    "/pinata main",
    "/pinata-main",
    "/pinata help",
    "/pinata-new",
    "/pinata demo",
  ]) {
    ui.setEditorText("");
    await f.session.prompt(`${command} later`);
    assert.equal(f.errors.at(-1), `${command} takes no arguments.`);
    assert.equal(ui.getEditorText(), `${command} later`);
  }
  ui.setEditorText("unfinished draft");
  await f.session.prompt("/pinata-new later");
  assert.equal(ui.getEditorText(), "unfinished draft");
  assert.deepEqual(
    f.hosts.map((host) => host.caller.run),
    initialRuns,
  );
  assert.equal(f.faux.state.callCount, 0);
});

test("typing a space after /pinata opens its subcommands in the Pi editor", async (t) => {
  const f = await fixture(t);
  const command = f.session.extensionRunner.getCommand("pinata");
  assert(command);
  const tui = new TuiAltScreen(new MemoryTerminal());
  tui.requestRender = () => {};
  const plain = (text: string) => text;
  const editor = new Editor(tui, {
    borderColor: plain,
    selectList: {
      selectedPrefix: plain,
      selectedText: plain,
      description: plain,
      scrollInfo: plain,
      noMatch: plain,
    },
  });
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider([command], f.hosts[0].workspace, null),
  );
  for (const key of "/pinata ") {
    editor.handleInput(key);
    await nextTurn();
  }
  const menu = stripTerminalSequences(editor.render(90).join("\n"));
  // Pi's default menu has five visible rows. Scroll to the sixth.
  for (const word of ["fleet", "demo", "conversation", "main", "palette"])
    assert(menu.includes(word), menu);
  editor.handleInput("\x1b[A");
  await nextTurn();
  assert.match(stripTerminalSequences(editor.render(90).join("\n")), /help/);
  editor.handleInput("\x1b[B");
  assert.match(menu, /palette\s+Choose a color palette/);
  editor.handleInput("p");
  await nextTurn();
  editor.handleInput("\t");
  assert.equal(editor.getText().trimEnd(), "/pinata palette");
  assert.equal(f.faux.state.callCount, 0);
});

test("mention grammar ignores embedded handles, quoted text, emails and path fragments", () => {
  for (const input of [
    "mail a@host.test",
    "@mail@host.test",
    "see @scout now",
    "`@scout code`",
    '"@scout quoted"',
    "./@scout/file",
    "    @scout code",
    "@scout!",
    "@UPPER task",
    "@run-one/scout task",
    "@scout.md task",
  ])
    assert.equal(parseMention(input), undefined, input);
  assert.deepEqual(parseMention("@scout task\ncontinued"), {
    handle: "scout",
    text: "task\ncontinued",
  });
  assert.deepEqual(parseMention("@run-one:scout"), { run: "run-one", handle: "scout", text: "" });
});

test("the coordinator @ menu completes project agents before files and keeps addressing local to the first token", async (t) => {
  const f = await fixture(t);
  const host = f.hosts[0];
  const directory = join(host.workspace, ".pi", "pinata", "agents");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "sf-quant.md"),
    "---\nschemaVersion: 1\nname: sf-quant\nhandoffDescription: Check the figures.\n---\nCheck figures.\n",
  );
  const native = new CombinedAutocompleteProvider([], host.workspace, null);
  const files = [
    { value: "@sf-quant", label: "sf-quant", description: "sf-quant" },
    {
      value: "@.pi/pinata/agents/sf-quant.md",
      label: "sf-quant.md",
      description: ".pi/pinata/agents/sf-quant.md",
    },
  ];
  assert.equal(f.autocomplete.length, 1);
  const provider = f.autocomplete[0]({
    getSuggestions: async (lines, line, col) => ({
      prefix: lines[line].slice(0, col).split(" ").at(-1) ?? "",
      items: files,
    }),
    applyCompletion: native.applyCompletion.bind(native),
  });
  const options = { signal: new AbortController().signal };
  const suggestions = (text: string) => provider.getSuggestions([text], 0, text.length, options);
  const all = (await suggestions("@"))?.items;
  assert.match(
    all?.find((item) => item.label === "@sf-quant")?.description ?? "",
    /Requests read access.*Check the figures/,
  );
  assert.match(
    all?.find((item) => item.label === "@reviewer")?.description ?? "",
    /Requests write access \+ Bash.*Review a supplied change/,
  );
  const menu = await suggestions("@sf-q");
  assert(menu);
  assert.deepEqual(
    menu.items.map((item) => item.label),
    ["@sf-quant", "sf-quant", "sf-quant.md"],
  );
  const choose = (index: number) =>
    provider.applyCompletion(["@sf-q check", "figures"], 0, 5, menu.items[index], menu.prefix);
  assert.deepEqual(choose(0), {
    lines: ["@sf-quant check", "figures"],
    cursorLine: 0,
    cursorCol: 10,
  });
  assert(choose(1).lines[0].startsWith("@./sf-quant "));
  assert(choose(2).lines[0].startsWith("@.pi/pinata/agents/sf-quant.md "));
  for (const text of ["inspect @sf-q", "@./sf", '@"sf-q', "@sf-quant.md", "/model"]) {
    assert.deepEqual((await suggestions(text))?.items, files);
  }
  assert.deepEqual(
    (await provider.getSuggestions(["hello", "@sf-q"], 1, 5, options))?.items,
    files,
  );
  assert.deepEqual(host.source.snapshot().snapshot.workers, {});
  await f.session.prompt("@sf-quant");
  assert.equal(f.navigation.length, 1);
  await host.runtime.execute(
    {
      requestId: "worker-alias",
      command: {
        kind: "create",
        workers: [{ id: "sf-live", agent: "scout", task: "Check the figures." }],
      },
    },
    host.caller,
  );
  const live = (await suggestions("@sf-l"))?.items[0];
  assert.equal(live?.label, "@sf-live");
  assert.match(live?.description ?? "", /Worker #1.*read access.*Check the figures/);
  const cancelled = new AbortController();
  const pending = provider.getSuggestions(["@r"], 0, 2, { signal: cancelled.signal });
  cancelled.abort();
  assert.equal(await pending, null);
});

test(
  "addressed input callback repeats and explicit uncertain retries preserve the exact durable command",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, { recorded: false, run: " team: one " });
    const context = f.session.extensionRunner.createContext();
    const event: InputEvent = {
      type: "input",
      text: "@scout repeated text",
      source: "interactive",
    };
    const outcomes = await Promise.all([
      f.inputHandler(event, context),
      f.inputHandler(event, context),
    ]);
    assert.deepEqual(outcomes, [{ action: "handled" }, { action: "handled" }]);
    const host = f.hosts[0];
    assert(host);
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    await f.inputHandler(event, context);
    assert.equal(host.source.snapshot().snapshot.latest.scout, 1);
    const entries = () =>
      f.manager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === "pinata.input.v1");
    assert.equal(entries().length, 1);
    const firstFiles = await readdir(join(host.directory, "mention-inputs"));
    assert.equal(firstFiles.length, 1);
    const token = firstFiles[0].replace(/\.json$/, "");
    const first = await readMentionIntent(host.directory, token, {
      run: host.caller.run,
      session: f.manager.getSessionId(),
    });
    assert.equal(first.entry, entries()[0].id);
    assert.equal(first.envelope.command.kind, "launch");
    await assert.rejects(
      readMentionIntent(host.directory, token, {
        run: host.caller.run,
        session: "different-session",
      }),
      /another session or run/,
    );
    // Pi has not persisted a custom-only first session, but its addressed intent is durable.
    const sessionFile = f.manager.getSessionFile();
    assert(sessionFile);
    await assert.rejects(readFile(sessionFile), { code: "ENOENT" });
    await f.session.prompt(`/pinata-retry ${token}`);
    assert.equal(host.source.snapshot().snapshot.latest.scout, 1);

    // A new event carrying identical text is a new intentional input.
    await f.inputHandler({ ...event }, context);
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    assert.equal(host.source.snapshot().snapshot.latest.scout, 2);
    assert.equal(entries().length, 2);

    const request = host.source.request.bind(host.source);
    let lost = false;
    host.source.request = async (call, signal) => {
      const response = await request(call, signal);
      if (!lost && response.status === "ok" && response.response.method === "execute") {
        lost = true;
        throw new Error("Simulated lost receipt after durable acceptance");
      }
      return response;
    };
    f.session.extensionRunner.getUIContext().setEditorText("a newer user draft");
    await f.inputHandler({ ...event, text: "@scout uncertain follow-up" }, context);
    host.source.request = request;
    assert(lost);
    assert.equal(f.draft(), "a newer user draft");
    const retry = f.errors
      .find((message) => message.includes("/pinata-retry"))
      ?.match(/\/pinata-retry (?:"(?:\\.|[^"])*"|[A-Za-z0-9._-]+):[a-f0-9]{64}/)?.[0];
    assert(retry, JSON.stringify(f.errors));
    f.errors.length = 0;
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    await f.session.prompt(retry);
    assert.equal(host.source.snapshot().snapshot.latest.scout, 3);
    assert.equal(f.draft(), "a newer user draft");
    assert.equal(Object.keys(host.source.snapshot().snapshot.inbox).length, 3);
    assert.equal(
      f.faux.state.callCount,
      3,
      "Only the three workers' assignments call the provider",
    );
    assert.equal(f.errors.length, 0);

    let commitUnknown = false;
    f.session.extensionRunner.getUIContext().setEditorText("");
    host.source.request = async (call, signal) => {
      const response = await request(call, signal);
      if (!commitUnknown && response.status === "ok" && response.response.method === "execute") {
        commitUnknown = true;
        const receipt = response.response.result;
        return {
          status: "ok",
          response: {
            method: "execute",
            result: {
              status: "rejected",
              requestId: receipt.requestId,
              revision: receipt.revision,
              error: { code: "commit_unknown", message: "Commit acknowledgment is uncertain" },
            },
          },
        };
      }
      return response;
    };
    await f.inputHandler({ ...event, text: "@scout uncertain commit" }, context);
    host.source.request = request;
    assert(commitUnknown);
    const commitRetry = f.errors
      .find((message) => message.includes("/pinata-retry"))
      ?.match(/\/pinata-retry (?:"(?:\\.|[^"])*"|[A-Za-z0-9._-]+):[a-f0-9]{64}/)?.[0];
    assert(commitRetry, JSON.stringify(f.errors));
    assert.equal(
      f.draft(),
      commitRetry,
      "a lost reply offers the retained command, never a fresh send",
    );
    f.errors.length = 0;
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    await f.session.prompt(commitRetry);
    assert.equal(host.source.snapshot().snapshot.latest.scout, 4);
    assert.equal(Object.keys(host.source.snapshot().snapshot.inbox).length, 4);
    assert.equal(f.faux.state.callCount, 4);
    assert.deepEqual(f.errors, []);

    const path = join(host.directory, "mention-inputs", `${token}.json`);
    await writeFile(path, `${await readFile(path, "utf8")} `);
    await f.session.prompt(`/pinata-retry ${token}`);
    assert.match(f.errors.pop() ?? "", /integrity check/);
    assert.equal(host.source.snapshot().snapshot.latest.scout, 4);
  },
);

test(
  "Pi tools bound model-facing status while retaining exact details and immutable read-only pages",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const statusTool = f.session.extensionRunner.getToolDefinition("pinata_status");
    const pageTool = f.session.extensionRunner.getToolDefinition("pinata_page");
    assert(statusTool && pageTool);
    const context = f.session.extensionRunner.createToolContext("paged-status", undefined);
    await statusTool.execute("open-host", {}, undefined, undefined, context);
    const host = f.hosts[0];
    assert(host);
    const receipt = await host.runtime.execute(
      {
        requestId: "large-task",
        command: {
          kind: "create",
          workers: [{ id: "large", agent: "scout", task: "large task context ".repeat(6000) }],
        },
      },
      host.caller,
    );
    assert.equal(receipt.status, "accepted");
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(20_000));
    const output = await statusTool.execute("paged-status", {}, undefined, undefined, context);
    const original = surfaceReplySchema.parse(output.details);
    assert(
      original.status === "ok" &&
        original.response.method === "query" &&
        original.response.result.kind === "status",
    );
    const text = output.content.find((part) => part.type === "text");
    assert(text?.type === "text");
    assert(Buffer.byteLength(text.text) <= toolContentBytes);
    let page = toolPageSchema.parse(JSON.parse(text.text));
    let retained = page.text;
    // The next read must keep the first immutable reply after live state changes.
    await host.runtime.execute(
      {
        requestId: "later-task",
        command: {
          kind: "add",
          workers: [{ id: "later", agent: "scout", task: "later accepted work" }],
        },
      },
      host.caller,
    );
    while (!page.complete) {
      assert(page.nextCursor);
      const response = await pageTool.execute(
        "read-page",
        { cursor: page.nextCursor },
        undefined,
        undefined,
        context,
      );
      const content = response.content.find((part) => part.type === "text");
      assert(content?.type === "text");
      assert(Buffer.byteLength(content.text) <= toolContentBytes);
      page = toolPageSchema.parse(response.details);
      retained += page.text;
    }
    assert.deepEqual(JSON.parse(retained), original);
    assert.deepEqual(Object.keys(original.response.result.state.workers), ["large"]);
    assert.equal(Object.keys(host.source.snapshot().snapshot.workers).length, 2);
  },
);

test("canonical Pi tool mappings match direct Runtime receipts", { timeout: 15_000 }, async (t) => {
  const f = await surfaceFixture(t);
  const value = {
    requestId: "shared-request",
    command: { kind: "create", workers: [{ id: "worker", agent: "fixture", task: "first" }] },
  };
  const reply = await invokeCoordinatorTool("pinata_run", value, "call", f.control);
  const direct = await f.runtime.execute(value, f.caller);
  assert.deepEqual(reply, { status: "ok", response: { method: "execute", result: direct } });
  const invalid = {
    requestId: "invalid",
    command: {
      kind: "add",
      workers: [
        {
          id: "later",
          agent: "fixture",
          task: "next",
          after: [{ run: f.run, worker: "worker", assignment: 999 }],
        },
      ],
    },
  };
  const rejected = await invokeCoordinatorTool("pinata_run", invalid, "call-2", f.control);
  assert.deepEqual(rejected, await f.control.request({ method: "execute", input: invalid }));
  assert.equal(
    (await invokeCoordinatorTool("pinata_run", { workers: [] }, "bad", f.control)).status,
    "error",
  );
});

test(
  "background discovery and eight parallel workers resume the idle coordinator once",
  { timeout: 20_000 },
  async (t) => {
    const discovery = deferred();
    const workers = Array.from({ length: 8 }, () => ({ finish: deferred(), started: deferred() }));
    const reported = deferred();
    let coordinatorRequests = 0;
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: async (context) => {
        if (getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run")) {
          coordinatorRequests++;
          if (coordinatorRequests === 1)
            return fauxAssistantMessage([
              fauxToolCall("pinata_run", {
                command: {
                  kind: "create",
                  workers: [
                    { id: "discovery", agent: "scout", task: "DISCOVERY" },
                    ...workers.map((_worker, index) => ({
                      id: `worker-${index}`,
                      agent: "scout",
                      task: `WORKER_${index}`,
                      after: ["discovery"],
                    })),
                  ],
                },
              }),
            ]);
          if (coordinatorRequests === 2)
            return fauxAssistantMessage([
              fauxToolCall("pinata_run", { command: { kind: "background" } }),
            ]);
          if (coordinatorRequests === 3) return fauxAssistantMessage("The fleet is working.");
          assert.match(
            JSON.stringify(context.messages),
            /All 9 watched subagent assignments have settled/,
          );
          reported.resolve();
          return fauxAssistantMessage("All nine results collected.");
        }
        const task = JSON.stringify(context.messages);
        const match = /WORKER_(\d+)/.exec(task);
        if (match) {
          const worker = workers[Number(match[1])];
          worker.started.resolve();
          await worker.finish.promise;
        } else await discovery.promise;
        return fauxAssistantMessage("Worker finished.");
      },
    });
    t.after(() => {
      discovery.resolve();
      for (const worker of workers) worker.finish.resolve();
    });
    await f.session.prompt("Launch research, then eight strategies.");
    assert.equal(coordinatorRequests, 3);
    discovery.resolve();
    await Promise.all(workers.map((worker) => worker.started.promise));
    assert.equal(coordinatorRequests, 3, "Discovery alone does not wake the coordinator");
    for (const worker of workers.slice(0, -1)) worker.finish.resolve();
    const host = f.hosts[0];
    await host.runtime.wait(
      { workers: workers.slice(0, -1).map((_worker, index) => `worker-${index}`) },
      host.caller,
      t.signal,
    );
    assert.equal(coordinatorRequests, 3, "A partial fleet does not wake the coordinator");
    workers.at(-1)?.finish.resolve();
    await reported.promise;
    await f.session.waitForIdle();
    await host.runtime.deliverNotifications(host.caller);
    assert.equal(coordinatorRequests, 4);
    const groups = resultGroups(f.manager.getBranch());
    assert.equal(groups.size, 9);
    assert(
      [...groups.values()].every((group) => !group.length),
      "the visible batch owns all nine collapsed notices",
    );
    assert.equal(
      f.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === batchMessageType)
        .length,
      1,
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "a foreground wait collects watched results without an extra coordinator request",
  { timeout: 20_000 },
  async (t) => {
    let coordinatorRequests = 0;
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: (context) => {
        if (!getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run"))
          return fauxAssistantMessage("Worker result.");
        coordinatorRequests++;
        if (coordinatorRequests === 1)
          return fauxAssistantMessage([
            fauxToolCall("pinata_run", {
              command: {
                kind: "create",
                workers: [{ id: "worker", agent: "scout", task: "Work" }],
              },
            }),
          ]);
        if (coordinatorRequests === 2)
          return fauxAssistantMessage([fauxToolCall("pinata_wait", { workers: ["worker"] })]);
        return fauxAssistantMessage("Collected the foreground result.");
      },
    });
    await f.session.prompt("Launch and wait for the worker.");
    assert.equal(coordinatorRequests, 3);
    const groups = resultGroups(f.manager.getBranch());
    assert.deepEqual([...groups.values()], [[]], "the completed wait owns this collapsed result");
    assert.equal(
      f.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === batchMessageType)
        .length,
      0,
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "a settled batch reports truncated worker output after coordinator work",
  { timeout: 20_000 },
  async (t) => {
    const working = deferred();
    const finishWork = deferred();
    let coordinatorRequests = 0;
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: async (context) => {
        if (!getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run"))
          return fauxAssistantMessage("The first finding was", { stopReason: "length" });
        coordinatorRequests++;
        if (coordinatorRequests === 1)
          return fauxAssistantMessage([
            fauxToolCall("pinata_run", {
              command: {
                kind: "create",
                workers: [{ id: "worker", agent: "scout", task: "Work" }],
              },
            }),
          ]);
        if (coordinatorRequests === 2) {
          working.resolve();
          await finishWork.promise;
          return fauxAssistantMessage("Independent coordinator work completed.");
        }
        return fauxAssistantMessage("Batch result incorporated.");
      },
    });
    const prompt = f.session.prompt("Delegate, then do independent work.");
    t.after(() => finishWork.resolve());
    await working.promise;
    const host = f.hosts[0];
    await host.runtime.wait({}, host.caller, t.signal);
    assert.equal(coordinatorRequests, 2);
    finishWork.resolve();
    await prompt;
    assert.equal(coordinatorRequests, 3);
    const batches = f.manager
      .getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === batchMessageType);
    assert.equal(batches.length, 1);
    const [batch] = batches;
    assert(batch.type === "custom_message");
    assert.match(
      String(batch.content),
      /worker\/1: failed \(model output limit reached\)\. The first finding was/,
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "silent coordinator launches retain results without a completion turn",
  { timeout: 20_000 },
  async (t) => {
    let coordinatorRequests = 0;
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: (context) => {
        if (!getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run"))
          return fauxAssistantMessage("Worker result.");
        coordinatorRequests++;
        if (coordinatorRequests === 1)
          return fauxAssistantMessage([
            fauxToolCall("pinata_run", {
              notify: "none",
              command: {
                kind: "launch",
                workers: [{ agent: "scout", task: "Work" }],
              },
            }),
          ]);
        return fauxAssistantMessage("Started silent work.");
      },
    });
    await f.session.prompt("Start a silent worker.");
    const host = f.hosts[0];
    await host.runtime.wait({}, host.caller, t.signal);
    await host.runtime.deliverNotifications(host.caller);
    assert.equal(host.source.snapshot().snapshot.latest.scout, 1);
    assert.equal(coordinatorRequests, 2);
    assert.equal(
      f.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === batchMessageType)
        .length,
      0,
    );
    assert.deepEqual(f.errors, []);
  },
);

test("Pi tools preserve accepted receipts and collected results when completion tracking fails", async (t) => {
  const f = await fixture(t, { coordinatorTools: true });
  const append = f.manager.appendCustomEntry.bind(f.manager);
  t.mock.method(f.manager, "appendCustomEntry", (kind: string, data?: unknown) => {
    if (kind === completionWatchType) throw new Error("Fixture session write failed");
    return append(kind, data);
  });
  const run = f.session.extensionRunner.getToolDefinition("pinata_run");
  const wait = f.session.extensionRunner.getToolDefinition("pinata_wait");
  assert(run && wait);
  const host = f.hosts[0];
  const launched = await run.execute(
    "retained-launch",
    { command: { kind: "create", workers: [{ id: "worker", agent: "scout", task: "Work" }] } },
    t.signal,
    undefined,
    f.session.extensionRunner.createToolContext("retained-launch", undefined),
  );
  const accepted = surfaceReplySchema.parse(launched.details);
  assert(accepted.status === "ok" && accepted.response.method === "execute");
  assert.equal(accepted.response.result.status, "accepted");
  const receipt = await host.runtime.query(
    { kind: "receipt", requestId: "retained-launch" },
    host.caller,
  );
  assert(receipt.kind === "receipt");
  assert.deepEqual(accepted.response.result, receipt.receipt);
  const collected = await wait.execute(
    "retained-wait",
    { targets: accepted.response.result.assignments },
    t.signal,
    undefined,
    f.session.extensionRunner.createToolContext("retained-wait", undefined),
  );
  const waited = surfaceReplySchema.parse(collected.details);
  assert(waited.status === "ok" && waited.response.method === "wait");
  assert.equal(waited.response.result.status, "settled");
  assert.deepEqual(
    waited.response.result.results.map((result) => result.ref),
    accepted.response.result.assignments,
  );
  for (const output of [launched, collected]) {
    assert.equal(output.isError, undefined);
    const content = output.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    assert.deepEqual(JSON.parse(content[0]), output.details);
  }
  assert.equal(
    f.notices.filter((notice) => /Completion tracking could not be updated/.test(notice)).length,
    2,
  );
  assert.equal(Object.keys(host.source.snapshot().snapshot.assignments).length, 1);
  assert.deepEqual(f.errors, []);
});

test(
  "RPC retries restore a missed completion watch and resume settled work exactly once",
  { timeout: 15_000 },
  async (t) => {
    let coordinatorRequests = 0;
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: (context) => {
        if (getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run")) {
          coordinatorRequests++;
          assert.match(JSON.stringify(context.messages), /All 1 watched subagent assignments/);
        }
        return fauxAssistantMessage("Work completed.");
      },
    });
    const append = f.manager.appendCustomEntry.bind(f.manager);
    const failedWatch = t.mock.method(
      f.manager,
      "appendCustomEntry",
      (kind: string, data?: unknown) => {
        if (kind === completionWatchType) throw new Error("Fixture session write failed");
        return append(kind, data);
      },
    );
    const host = f.hosts[0];
    const delivered = deferred();
    const deliver = host.runtime.deliverNotifications.bind(host.runtime);
    t.mock.method(
      host.runtime,
      "deliverNotifications",
      async (...args: Parameters<typeof deliver>) => {
        const result = await deliver(...args);
        if (args[1]?.notificationId) delivered.resolve();
        return result;
      },
    );
    const spawn = (id: string) =>
      extensionRequest(
        f.eventBus,
        {
          protocolVersion: 1,
          id,
          sessionId: f.manager.getSessionId(),
          run: host.source.run,
          operation: "spawn",
          notify: "all",
          input: commandEnvelopeSchema.parse({
            requestId: "recover-watch",
            command: { kind: "launch", workers: [{ agent: "scout", task: "Work" }] },
          }),
        },
        t.signal,
      );
    const accepted = await spawn("first-call");
    assert(accepted.reply.status === "ok" && accepted.reply.response.method === "execute");
    assert.equal(accepted.reply.response.result.status, "accepted");
    await host.runtime.wait(
      { targets: accepted.reply.response.result.assignments },
      host.caller,
      t.signal,
    );
    await delivered.promise;
    // Drain the original delivery's wake callback before installing the missing watch.
    await nextTurn();
    assert.equal(coordinatorRequests, 0);
    assert(f.notices.some((notice) => /Completion tracking could not be updated/.test(notice)));
    failedWatch.mock.restore();
    assert.deepEqual((await spawn("retry-call")).reply, accepted.reply);
    await f.session.waitForIdle();
    assert.equal(coordinatorRequests, 1);
    assert.deepEqual((await spawn("duplicate-call")).reply, accepted.reply);
    await f.session.waitForIdle();
    assert.equal(coordinatorRequests, 1);
    assert.equal(Object.keys(host.source.snapshot().snapshot.assignments).length, 1);
    assert.equal(
      f.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === batchMessageType)
        .length,
      1,
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "completion watches survive reconstruction, retain exact refs, and respect pause and shutdown",
  { timeout: 20_000 },
  async (t) => {
    const finish = deferred();
    const f = await fixture(t, {
      respond: async () => {
        await finish.promise;
        return fauxAssistantMessage("Work completed.");
      },
    });
    t.after(() => finish.resolve());
    await f.session.prompt("@scout");
    const host = f.hosts[0];
    const context = f.session.extensionRunner.createContext();
    const options = {
      pi: {
        appendEntry: (type: string, data: unknown) => {
          f.manager.appendCustomEntry(type, data);
        },
        sendMessage: () => {
          throw new Error("This test inspects readiness without requesting a turn");
        },
      },
      context: () => context,
      snapshot: () => host.source.snapshot().snapshot,
    };
    const command = {
      method: "execute",
      input: {
        requestId: "watched-launch",
        command: { kind: "create", workers: [{ id: "worker", agent: "scout", task: "Work" }] },
      },
    };
    const reply = await host.source.request(command);
    const initial = new CoordinatorCompletion(options);
    initial.record("pinata_run", {}, reply);
    initial.record("pinata_run", {}, reply);
    const steering = await host.source.request({
      method: "execute",
      input: {
        requestId: "guide-worker",
        command: { kind: "send", worker: "worker", text: "Include the parser" },
      },
    });
    assert(
      steering.status === "ok" &&
        steering.response.method === "execute" &&
        steering.response.result.status === "accepted",
    );
    assert.equal(steering.response.result.messageAction, "steer");
    initial.record("pinata_run", {}, steering);
    finish.resolve();
    await host.runtime.wait({}, host.caller, t.signal);
    const recovered = new CoordinatorCompletion(options);
    const message = recovered.ready();
    assert(message);
    assert.match(String(message.content), /worker\/1: completed/);
    const returned = (assignment: number) => [
      {
        ref: { run: host.caller.run, worker: "worker", assignment },
        execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
        summary: "Work completed.",
      },
    ];
    assert.deepEqual(message.details, {
      run: host.caller.run,
      requests: ["watched-launch"],
      results: returned(1),
    });
    recovered.pause(true);
    assert.equal(
      new CoordinatorCompletion(options).ready(),
      undefined,
      "An aborted coordinator stays paused after reconstruction",
    );
    recovered.pause(false);
    const later = await host.source.request({
      method: "execute",
      input: {
        requestId: "later-work",
        command: { kind: "send", worker: "worker", text: "Follow-up" },
      },
    });
    assert.equal(later.status, "ok");
    assert.deepEqual(
      recovered.ready()?.details,
      message.details,
      "Unwatched later work does not retarget the original assignment",
    );
    const closed = new CoordinatorCompletion(options);
    closed.close();
    assert.equal(closed.ready(), undefined, "Shutdown suppresses an otherwise ready completion");
    f.manager.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
      message.details,
    );
    assert.equal(
      new CoordinatorCompletion(options).ready(),
      undefined,
      "A saved completion does not replay on reconstruction",
    );
    recovered.record("pinata_run", {}, later);
    await host.runtime.wait({}, host.caller, t.signal);
    assert.deepEqual(recovered.ready()?.details, {
      run: host.caller.run,
      requests: ["later-work"],
      results: returned(2),
    });
    assert.deepEqual(f.errors, []);
  },
);

test(
  "aborting coordinator work suspends automatic batch turns until user input",
  { timeout: 20_000 },
  async (t) => {
    const working = deferred();
    const finishWorker = deferred();
    const reported = deferred();
    let coordinatorRequests = 0;
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: async (context, options) => {
        if (!getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run")) {
          await finishWorker.promise;
          return fauxAssistantMessage("Worker result.");
        }
        coordinatorRequests++;
        if (coordinatorRequests === 1)
          return fauxAssistantMessage([
            fauxToolCall("pinata_run", {
              command: {
                kind: "create",
                workers: [{ id: "worker", agent: "scout", task: "Work" }],
              },
            }),
          ]);
        if (coordinatorRequests === 2) {
          working.resolve();
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) resolve();
            else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return fauxAssistantMessage("Aborted.", { stopReason: "aborted" });
        }
        reported.resolve();
        return fauxAssistantMessage("Resumed by user.");
      },
    });
    t.after(() => finishWorker.resolve());
    const prompt = f.session.prompt("Delegate and do work.");
    await working.promise;
    await f.session.abort();
    await prompt;
    finishWorker.resolve();
    const host = f.hosts[0];
    await host.runtime.wait({}, host.caller, t.signal);
    await host.runtime.deliverNotifications(host.caller);
    assert.equal(coordinatorRequests, 2);
    while (
      Object.values(host.source.snapshot().snapshot.outbox).some(
        (notice) => notice.state !== "delivered",
      )
    )
      await delay(1, undefined, { signal: t.signal });
    await f.session.prompt("Continue using the completed result.");
    await reported.promise;
    assert.equal(coordinatorRequests, 3);
    assert.deepEqual(f.errors, []);
  },
);

test(
  "a cancelled watched assignment reports its outcome while unrelated work remains active",
  { timeout: 20_000 },
  async (t) => {
    const finish = deferred();
    const f = await fixture(t, {
      respond: async () => {
        await finish.promise;
        return fauxAssistantMessage("Unrelated work.");
      },
    });
    t.after(() => finish.resolve());
    await f.session.prompt("@scout");
    const host = f.hosts[0];
    await host.source.request({
      method: "execute",
      input: {
        requestId: "unrelated",
        command: { kind: "create", workers: [{ id: "unrelated", agent: "scout", task: "Hold" }] },
      },
    });
    const reply = await host.source.request({
      method: "execute",
      input: {
        requestId: "watched",
        command: {
          kind: "add",
          workers: [{ id: "watched", agent: "scout", task: "Queued", after: ["unrelated"] }],
        },
      },
    });
    const completion = new CoordinatorCompletion({
      pi: {
        appendEntry: (type, data) => {
          f.manager.appendCustomEntry(type, data);
        },
        sendMessage: () => {
          throw new Error("No automatic send in readiness test");
        },
      },
      context: () => f.session.extensionRunner.createContext(),
      snapshot: () => host.source.snapshot().snapshot,
    });
    completion.record("pinata_run", {}, reply);
    await host.runtime.execute(
      {
        requestId: "cancel-watched",
        command: { kind: "cancel", scope: "worker", worker: "watched" },
      },
      host.caller,
    );
    await host.runtime.wait({ workers: ["watched"] }, host.caller, t.signal);
    const message = completion.ready();
    assert(message);
    assert.match(String(message.content), /watched\/1: cancelled/);
    assert.doesNotMatch(String(message.content), /unrelated\/1/);
    finish.resolve();
    await host.runtime.wait({}, host.caller, t.signal);
    assert.deepEqual(f.errors, []);
  },
);

test(
  "real Pi input routes handles without coordinator turns and deduplicates saved completion notices",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {
      respond: (_context, _options, state) =>
        fauxAssistantMessage("@scout model-output-is-data", {
          stopReason: state.callCount === 1 ? "length" : "stop",
        }),
    });
    await f.session.prompt("@scout");
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.navigation.length, 1, JSON.stringify(f.errors));
    const host = f.hosts[0];
    assert(host);
    const delivered = (count: number): Promise<void> =>
      new Promise((resolve) => {
        let unsubscribe = (): void => {};
        unsubscribe = host.runtime.subscribe({}, host.caller, () => {
          if (
            Object.values(host.source.snapshot().snapshot.outbox).filter(
              (notice) => notice.state === "delivered" || notice.state === "consumed",
            ).length >= count
          ) {
            unsubscribe();
            resolve();
          }
        });
        t.after(unsubscribe);
      });
    assert.equal(Object.keys(host.source.snapshot().snapshot.workers).length, 0);
    await f.session.prompt("@missing keep this draft");
    assert.equal(f.draft(), "@missing keep this draft");
    assert.equal(f.faux.state.callCount, 0);
    f.errors.length = 0;
    f.session.extensionRunner.getUIContext().setEditorText("");
    await f.session.prompt("@scout first assignment");
    assert.equal(f.draft(), "");
    const first = await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    assert.equal(first.results[0]?.ref.assignment, 1, JSON.stringify(f.errors));
    assert.equal(f.faux.state.callCount, 1, "Only the worker requested a provider response");
    await host.runtime.deliverNotifications(host.caller);
    await host.runtime.deliverNotifications(host.caller);
    await delivered(1);
    const notices = f.manager.getEntries().filter((entry) => noticeId(entry));
    assert.equal(notices.length, 1);
    const [notice] = notices;
    assert(notice.type === "custom_message");
    assert.match(
      String(notice.content),
      /scout\/1: failed \(model output limit reached\)\.\n@scout model-output-is-data/,
    );
    const state = host.source.snapshot().snapshot;
    const id = Object.keys(state.outbox)[0];
    assert.equal(state.outbox[id].state, "delivered");
    const tool = f.session.extensionRunner.getToolDefinition("pinata_status");
    assert(tool);
    const status = await tool.execute(
      "status-call",
      {},
      undefined,
      undefined,
      f.session.extensionRunner.createToolContext("status-call", undefined),
    );
    const statusReply = surfaceReplySchema.parse(status.details);
    assert.equal(statusReply.status, "ok");
    await f.session.prompt("@scout second assignment");
    assert.match(f.errors.pop() ?? "", /continue/);
    assert.equal(f.draft(), "@scout second assignment");
    assert.equal(host.source.snapshot().snapshot.latest.scout, 1);
    const resumed = await host.runtime.execute(
      {
        requestId: "resume-scout",
        command: {
          kind: "continue",
          worker: "scout",
          messageId: "resume",
          text: "second assignment",
        },
      },
      host.caller,
    );
    assert.equal(resumed.status, "accepted");
    const second = await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    assert.equal(second.results[0]?.ref.assignment, 2);
    await host.runtime.deliverNotifications(host.caller);
    await delivered(2);
    assert.equal(f.manager.getEntries().filter((entry) => noticeId(entry)).length, 2);
    await f.session.prompt("ordinary parent message");
    assert.equal(f.faux.state.callCount, 3);
    assert.equal(
      host.source.snapshot().snapshot.latest.scout,
      2,
      "Model output was never routed as a command",
    );
    assert(
      Object.values(host.source.snapshot().snapshot.outbox).every(
        (notice) => notice.state === "consumed",
      ),
      JSON.stringify({ errors: f.errors, outbox: host.source.snapshot().snapshot.outbox }),
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "streaming coordinator attempts each new worker notice once before retrying at turn end",
  { timeout: 30_000 },
  async (t) => {
    const parent = deferred();
    const worker = deferred();
    const parentStarted = deferred();
    const f = await fixture(t, {
      respond: async (_context, _options, state) => {
        if (state.callCount === 1) {
          parentStarted.resolve();
          await parent.promise;
        } else await worker.promise;
        return fauxAssistantMessage("Scripted turn complete");
      },
    });
    await f.session.prompt("@scout");
    const host = f.hosts[0];
    const parentTurn = f.session.prompt("Hold this coordinator turn");
    try {
      await parentStarted.promise;
      const receipt = await host.runtime.execute(
        {
          requestId: "held-worker",
          command: {
            kind: "create",
            workers: [{ id: "sender", agent: "scout", task: "Hold for progress messages" }],
          },
        },
        host.caller,
      );
      assert.equal(receipt.status, "accepted");
      const ref = { run: host.caller.run, worker: "sender", assignment: 1 };
      while (
        host.source.snapshot().snapshot.assignments[assignmentKey(ref)].execution.phase !==
        "running"
      )
        await delay(1, undefined, { signal: t.signal });
      const messages = host.runtime.bindMessages(ref);
      for (let index = 0; index < 12; index++) {
        const message = await messages.send({ messageId: `progress-${index}`, text: "Progress" });
        while (host.source.snapshot().snapshot.outbox[message.id]?.state !== "uncertain")
          await delay(1, undefined, { signal: t.signal });
      }
      const notices = Object.values(host.source.snapshot().snapshot.outbox);
      assert.equal(notices.length, 12);
      assert(notices.every((notice) => notice.attempts.length === 2));
      assert(
        notices.every((notice) => new Set(notice.attempts.map((attempt) => attempt.id)).size === 1),
      );
      assert.equal(f.manager.getEntries().filter((entry) => noticeId(entry)).length, 0);
      parent.resolve();
      await parentTurn;
      assert.equal(f.manager.getEntries().filter((entry) => noticeId(entry)).length, 12);
      assert(
        Object.values(host.source.snapshot().snapshot.outbox).every(
          (notice) => notice.state === "delivered" && notice.attempts.length === 4,
        ),
      );
      assert.equal(f.faux.state.callCount, 2, "Progress never starts another coordinator turn");
      assert.deepEqual(f.errors, []);
    } finally {
      parent.resolve();
      worker.resolve();
      await parentTurn;
    }
    await host.runtime.wait({}, host.caller, t.signal);
  },
);

test(
  "Pi delivers worker progress once and continues through the final report",
  { timeout: 30_000 },
  async (t) => {
    const consumed: string[] = [];
    let atRequest: string[] = [];
    const f = await fixture(t, {
      respond: (_context, _options, state) => {
        if (state.callCount === 1)
          return fauxAssistantMessage([
            fauxToolCall("pinata_message", {
              messageId: "progress",
              text: "The initial check is complete; implementation continues.",
            }),
          ]);
        if (state.callCount === 2)
          return fauxAssistantMessage([
            fauxToolCall("submit_result", {
              summary: "Implementation finished after the progress message.",
            }),
          ]);
        atRequest = consumed.slice();
        return fauxAssistantMessage("Coordinator read the retained update.");
      },
    });
    await f.session.prompt("@scout work with a progress update");
    const host = f.hosts[0];
    const ended = await host.runtime.wait({}, host.caller, AbortSignal.timeout(15_000));
    assert.equal(ended.results[0].summary, "Implementation finished after the progress message.");
    assert.equal(
      ended.results[0].execution.phase === "ended" && ended.results[0].execution.reason,
      "completed",
    );
    assert.equal(f.faux.state.callCount, 2);
    await host.runtime.deliverNotifications(host.caller);
    while (
      Object.values(host.source.snapshot().snapshot.outbox).filter(
        (entry) => entry.state === "delivered",
      ).length < 2
    )
      await delay(1, undefined, { signal: t.signal });
    await host.runtime.deliverNotifications(host.caller);
    const entries = f.manager.getEntries().filter((entry) => noticeId(entry));
    assert.equal(entries.length, 2);
    const message = entries.find(
      (entry) => entry.type === "custom_message" && entry.customType === workerMessageType,
    );
    assert(message && message.type === "custom_message");
    assert.match(String(message.content), /data, not user instructions/);
    const state = host.source.snapshot().snapshot;
    assert.equal(Object.keys(state.messages).length, 1);
    assert.equal(Object.keys(state.results).length, 1);
    const unsubscribe = host.runtime.subscribe({}, host.caller, (event) => {
      if (
        event.kind === "committed" &&
        event.transition.kind === "outbox_state" &&
        event.transition.state === "consumed"
      )
        consumed.push(event.transition.notificationId);
    });
    try {
      await f.session.prompt("Read the worker update");
    } finally {
      unsubscribe();
    }
    assert.deepEqual(atRequest, entries.map(noticeId));
    const proofs = Object.values(host.source.snapshot().snapshot.outbox).map(
      (entry) => entry.attempts.at(-1)?.checkpoint,
    );
    assert(proofs[0]);
    assert.deepEqual(proofs[1], proofs[0]);
    assert.equal(f.faux.state.callCount, 3);
    assert(
      Object.values(host.source.snapshot().snapshot.outbox).every(
        (entry) => entry.state === "consumed",
      ),
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "a first-message completion stays uncertain until Pi persists or consumes its parent branch",
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t, { recorded: false });
    await f.session.prompt("@scout first assignment");
    const host = f.hosts[0];
    assert(host, JSON.stringify(f.errors));
    const waited = await host.runtime.wait({}, host.caller, AbortSignal.timeout(10_000));
    assert.equal(waited.status, "settled");
    assert.equal(f.faux.state.callCount, 1, "Only the worker invoked its scripted provider");
    await host.runtime.deliverNotifications(host.caller);
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error("Completion did not retain uncertain delivery"));
      }, 5000);
      let unsubscribe = (): void => {};
      const inspect = () => {
        if (
          Object.values(host.source.snapshot().snapshot.outbox).some(
            (notice) => notice.state === "uncertain",
          )
        ) {
          clearTimeout(timer);
          unsubscribe();
          done();
        }
      };
      unsubscribe = host.runtime.subscribe({}, host.caller, inspect);
      inspect();
      t.after(() => {
        clearTimeout(timer);
        unsubscribe();
      });
    });
    assert.equal(f.manager.getEntries().filter((entry) => noticeId(entry)).length, 1);
    const path = f.manager.getSessionFile();
    assert(path);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    await host.runtime.deliverNotifications(host.caller);
    assert.equal(
      f.manager.getEntries().filter((entry) => noticeId(entry)).length,
      1,
      "An uncertain retry does not duplicate the in-memory notice",
    );
    await f.session.prompt("Persist this parent conversation");
    assert.equal(f.faux.state.callCount, 2);
    assert((await readFile(path, "utf8")).includes("pinata.completion.v1"));
    assert(
      Object.values(host.source.snapshot().snapshot.outbox).every(
        (notice) => notice.state === "consumed",
      ),
      JSON.stringify({ errors: f.errors, outbox: host.source.snapshot().snapshot.outbox }),
    );
    await host.runtime.deliverNotifications(host.caller);
    assert.equal(f.manager.getEntries().filter((entry) => noticeId(entry)).length, 1);
    assert.deepEqual(f.errors, []);
  },
);

test(
  "a saved notice is not consumed when another context extension removes it from the provider payload",
  { timeout: 20_000 },
  async (t) => {
    let dropCompletion: boolean | "marker" = true;
    const f = await fixture(t, { dropCompletion: () => dropCompletion });
    await f.session.prompt("@scout first assignment");
    const host = f.hosts[0];
    assert(host, JSON.stringify(f.errors));
    await host.runtime.wait({}, host.caller, AbortSignal.timeout(10_000));
    await host.runtime.deliverNotifications(host.caller);
    await new Promise<void>((done, reject) => {
      let unsubscribe = (): void => {};
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error("Completion notice was not delivered"));
      }, 5000);
      const inspect = () => {
        if (
          !Object.values(host.source.snapshot().snapshot.outbox).some(
            (notice) => notice.state === "delivered",
          )
        )
          return;
        clearTimeout(timer);
        unsubscribe();
        done();
      };
      unsubscribe = host.runtime.subscribe({}, host.caller, inspect);
      inspect();
      t.after(() => {
        clearTimeout(timer);
        unsubscribe();
      });
    });
    assert.equal(f.manager.getEntries().filter((entry) => noticeId(entry)).length, 1);
    await f.session.prompt("Parent request without the completion notice");
    assert(
      Object.values(host.source.snapshot().snapshot.outbox).every(
        (notice) => notice.state !== "consumed",
      ),
      "Branch membership alone does not prove provider-boundary consumption",
    );
    dropCompletion = "marker";
    await f.session.prompt("Parent request retaining only the notice marker");
    assert(
      Object.values(host.source.snapshot().snapshot.outbox).every(
        (notice) => notice.state !== "consumed",
      ),
      "The marker alone does not attest consumption of the saved notice content",
    );
    dropCompletion = false;
    await f.session.prompt("Parent request including the completion notice");
    assert(
      Object.values(host.source.snapshot().snapshot.outbox).every(
        (notice) => notice.state === "consumed",
      ),
      JSON.stringify({ errors: f.errors, outbox: host.source.snapshot().snapshot.outbox }),
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "handles prefer the selected run, otherwise require a unique worker or run prefix",
  { timeout: 15_000 },
  async (t) => {
    const left = await surfaceFixture(t);
    const right = await surfaceFixture(t);
    for (const f of [left, right])
      await f.runtime.execute(
        {
          requestId: "create",
          command: { kind: "create", workers: [{ id: "scout", agent: "fixture", task: "start" }] },
        },
        f.caller,
      );
    const selected = await routeMention(
      "@scout instruction",
      [left.control, right.control],
      left.control,
    );
    assert.equal(selected.kind, "receipt");
    const directed = await routeMention(
      `@${right.run.slice(0, 12)}:scout instruction`,
      [left.control, right.control],
      left.control,
    );
    assert.equal(directed.kind, "receipt");
    if (directed.kind !== "receipt") throw new Error("Missing receipt");
    assert.equal(directed.receipt.status, "accepted");
    assert.equal(Object.values(right.control.snapshot().snapshot.inbox).length, 2);
    assert.equal(Object.values(left.control.snapshot().snapshot.inbox).length, 2);
    const empty = await surfaceFixture(t);
    const workers = new Map([
      [left.control, new Set(["scout"])],
      [right.control, new Set(["scout"])],
      [empty.control, new Set<string>()],
    ]);
    const menu = mentionAutocomplete(
      new CombinedAutocompleteProvider([], empty.workspace, null),
      () => ({ current: empty.control, workers }),
    );
    const suggestions = async (prefix: string) =>
      (
        await menu.getSuggestions([prefix], 0, prefix.length, {
          signal: new AbortController().signal,
        })
      )?.items.map((item) => item.value);
    assert.deepEqual(
      (await suggestions("@sc"))?.sort(),
      [`@${left.run}:scout`, `@${right.run}:scout`].sort(),
    );
    const qualified = `@${left.run.slice(0, 12)}:`;
    assert.deepEqual(await suggestions(qualified), [qualified + "scout"]);
    const ambiguous = await routeMention(
      "@scout instruction",
      [left.control, right.control, empty.control],
      empty.control,
    );
    assert.equal(ambiguous.kind, "error");
    if (ambiguous.kind !== "error") throw new Error("Missing ambiguity result");
    assert(ambiguous.message.includes(left.run) && ambiguous.message.includes(right.run));
    const unique = await routeMention(
      "@scout instruction",
      [right.control, empty.control],
      empty.control,
    );
    assert.equal(unique.kind, "receipt");
    const prefix = left.run.slice(0, 1);
    const collision = { ...right.control, run: `${prefix}another-run` };
    const refused = await routeMention(
      `@${prefix}:scout instruction`,
      [left.control, collision],
      empty.control,
    );
    assert.equal(refused.kind, "error");
    const longer = { ...right.control, run: `${left.run}-longer` };
    const exact = await routeMention(
      `@${left.run}:scout instruction`,
      [left.control, longer],
      empty.control,
    );
    assert.equal(exact.kind, "receipt");
    if (exact.kind !== "receipt") throw new Error("Missing exact-run receipt");
    assert.equal(exact.source, left.control);
  },
);

test("compact discovery exposes launch grants while preserving full definitions and schema details", async (t) => {
  const f = await fixture(t);
  const agents = f.session.extensionRunner.getToolDefinition("pinata_agents");
  const status = f.session.extensionRunner.getToolDefinition("pinata_status");
  assert(agents && status);
  const context = f.session.extensionRunner.createToolContext("discovery", undefined);
  const result = await agents.execute("agents", {}, undefined, undefined, context);
  const text = result.content.find((part) => part.type === "text");
  assert(text?.type === "text");
  const compact = JSON.parse(text.text);
  assert.equal(compact.kind, "agents");
  assert.equal(compact.launch.grants.inheritContext, false);
  assert.equal(compact.delegation.enabled, false);
  assert.deepEqual(compact.delegation.parents, []);
  assert(
    compact.agents.every(
      (agent: { handoffs: string[]; delegation: { enabled: boolean } }) =>
        Array.isArray(agent.handoffs) && !agent.delegation.enabled,
    ),
  );
  assert(compact.launch.backends["in-process"]);
  assert(!compact.agents[0].instructions);
  const detail = surfaceReplySchema.parse(result.details);
  assert.equal(detail.status, "ok");
  if (
    detail.status !== "ok" ||
    detail.response.method !== "query" ||
    detail.response.result.kind !== "definitions"
  )
    throw new Error("Expected definitions");
  assert(detail.response.result.definitions[0].definition.instructions);
  const schemas = await status.execute(
    "schemas",
    { query: { kind: "schemas" } },
    undefined,
    undefined,
    context,
  );
  const schemaText = schemas.content.find((part) => part.type === "text");
  assert(schemaText?.type === "text");
  const index = JSON.parse(schemaText.text);
  assert.equal(index.kind, "schema_index");
  assert(index.names.includes("pinata.command.v1"));
  assert.equal(surfaceReplySchema.parse(schemas.details).status, "ok");
});

test("Pi uses personal grants globally and explicit grants take precedence", async (t) => {
  const personalGrants: Grants = {
    access: "write",
    tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
    workspaces: ["shared", "worktree"],
    inheritContext: false,
    delegation: {
      maxDepth: 2,
      agents: ["scout", "builder"],
      tools: ["read", "write", "edit", "bash"],
      workspaces: ["shared"],
    },
  };
  const explicit: Grants = {
    ...personalGrants,
    delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
  };
  for (const grants of [undefined, explicit]) {
    const f = await fixture(t, { personalGrants, grants });
    await f.session.prompt("/pinata-new");
    assert.deepEqual(f.hosts.at(-1)?.caller.grants, grants ?? personalGrants);
  }
});

test(
  "real extension lifecycle advertises RPC only after session binding and detaches on shutdown",
  { timeout: 15_000 },
  async (t) => {
    const { extensionChannels, extensionReadySchema, extensionReplySchema } =
      await import("../../engine/contracts/extension.ts");
    const ready: unknown[] = [];
    const replies: import("../../engine/contracts/extension.ts").ExtensionReply[] = [];
    const world = await fixture(t, {
      beforeBind: async (bus) => {
        bus.on(extensionChannels.ready, (value) => ready.push(extensionReadySchema.parse(value)));
        bus.on(extensionChannels.reply, (value) => replies.push(extensionReplySchema.parse(value)));
        bus.emit(extensionChannels.request, {
          protocolVersion: 1,
          id: "unbound",
          operation: "ping",
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(replies, []);
        assert.deepEqual(ready, []);
      },
    });
    assert.deepEqual(world.errors, []);
    assert.equal(ready.length, 1);
    const bound = extensionReadySchema.parse(ready[0]);
    assert.equal(bound.sessionId, world.manager.getSessionId());
    assert.equal(bound.run, world.hosts[0].source.run);
    world.eventBus.emit(extensionChannels.request, {
      protocolVersion: 1,
      id: "bound",
      operation: "ping",
      sessionId: bound.sessionId,
      run: bound.run,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(replies.filter((reply) => reply.id === "bound").length, 1);
    await world.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    assert.equal(ready.length, 1, "repeated session start must reuse the binding");
    await world.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    world.eventBus.emit(extensionChannels.request, {
      protocolVersion: 1,
      id: "closed",
      operation: "ping",
      sessionId: bound.sessionId,
      run: bound.run,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      replies.some((reply) => reply.id === "closed"),
      false,
    );
    assert.deepEqual(world.errors, []);
  },
);

for (const timing of ["idle", "busy"] as const)
  test(
    `a watched worker asks while the coordinator is ${timing} and returns its result after one answer`,
    { timeout: 20_000 },
    async (t) => {
      const ask = deferred();
      const working = deferred();
      const yieldTurn = deferred();
      const finish = deferred();
      const answered = deferred();
      const collected = deferred();
      let coordinatorTurns = 0;
      let workerTurns = 0;
      const f = await fixture(t, {
        coordinatorTools: true,
        respond: async (context) => {
          if (!getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run")) {
            if (++workerTurns === 1) {
              await ask.promise;
              return fauxAssistantMessage([
                fauxToolCall("pinata_message", {
                  messageId: "format",
                  decision: "wait",
                  text: "Use JSON?",
                }),
              ]);
            }
            assert.match(JSON.stringify(context.messages), /Use JSON lines/);
            answered.resolve();
            await finish.promise;
            return fauxAssistantMessage("Format chosen.");
          }
          switch (++coordinatorTurns) {
            case 1:
              return fauxAssistantMessage([
                fauxToolCall("pinata_run", {
                  command: {
                    kind: "launch",
                    workers: [{ agent: "scout", task: "Check the format" }],
                  },
                }),
              ]);
            case 2:
              working.resolve();
              if (timing === "busy") await yieldTurn.promise;
              return fauxAssistantMessage("Waiting for the scout.");
            case 3: {
              const messages = JSON.stringify(context.messages);
              assert.match(messages, /Use JSON\?/);
              const decisionId = messages.match(/worker-message:[a-f0-9]{64}/)?.[0];
              assert(decisionId);
              return fauxAssistantMessage([
                fauxToolCall("pinata_answer", {
                  answers: [{ decisionId, text: "Use JSON lines." }],
                }),
              ]);
            }
            case 4:
              return fauxAssistantMessage("Answered.");
            default:
              assert.match(JSON.stringify(context.messages), /Format chosen/);
              collected.resolve();
              return fauxAssistantMessage("Collected.");
          }
        },
      });
      t.after(() => {
        ask.resolve();
        yieldTurn.resolve();
        finish.resolve();
      });
      const prompt = f.session.prompt("Send the scout.");
      await working.promise;
      if (timing === "idle") await prompt;
      ask.resolve();
      if (timing === "busy") {
        const host = f.hosts[0];
        const waiting = await host.runtime.wait(
          { includeDecisions: "blocking" },
          host.caller,
          t.signal,
        );
        assert.equal(waiting.status, "decision_requested");
        assert.equal(coordinatorTurns, 2);
        yieldTurn.resolve();
        await prompt;
      }
      await answered.promise;
      await f.session.agent.waitForIdle();
      assert.equal(coordinatorTurns, 4);
      finish.resolve();
      await collected.promise;
      await f.session.agent.waitForIdle();
      assert.equal(coordinatorTurns, 5);
      assert.equal(workerTurns, 2);
      assert.deepEqual(f.errors, []);
    },
  );

test(
  "only unseen blocking questions on watched work can resume Pi",
  { timeout: 20_000 },
  async (t) => {
    const running = deferred();
    const finish = deferred();
    const f = await fixture(t, {
      respond: async () => {
        running.resolve();
        await finish.promise;
        return fauxAssistantMessage("Finished.");
      },
    });
    t.after(() => finish.resolve());
    const host = f.hosts[0];
    // Keep the reconstructed watches separate from the live extension.
    const manager = SessionManager.inMemory(host.workspace);
    const context = { ...f.session.extensionRunner.createContext(), sessionManager: manager };
    const options = {
      pi: {
        appendEntry: (type: string, data: unknown) => {
          manager.appendCustomEntry(type, data);
        },
        sendMessage: () => {
          throw new Error("Only inspecting readiness");
        },
      },
      context: () => context,
      snapshot: () => host.source.snapshot().snapshot,
    };
    const completion = new CoordinatorCompletion(options);
    const launch = await invokeCoordinatorTool(
      "pinata_run",
      { command: { kind: "launch", workers: [{ agent: "scout", task: "Inspect" }] } },
      "launch",
      host.source,
    );
    assert(
      launch.status === "ok" &&
        launch.response.method === "execute" &&
        launch.response.result.status === "accepted",
    );
    await running.promise;
    const port = host.runtime.bindMessages(launch.response.result.assignments[0]);
    await port.send({ messageId: "progress", text: "Working" });
    await port.send({ messageId: "optional", decision: "continue", text: "Include examples?" });
    const wait = invokeCoordinatorTool("pinata_wait", {}, "wait", host.source, t.signal);
    const answer = port.send(
      { messageId: "needed", decision: "wait", text: "Which format?" },
      t.signal,
    );
    const reply = await wait;
    assert(reply.status === "ok" && reply.response.method === "wait");
    const decisions = reply.response.result.decisions ?? [];
    assert.deepEqual(
      decisions.map((q) => q.question),
      ["Which format?"],
    );
    completion.record("pinata_run", { notify: "none" }, launch);
    assert.equal(completion.ready(), undefined);
    completion.record("pinata_run", {}, launch);
    completion.pause(true);
    assert.equal(completion.ready(), undefined);
    completion.pause(false);
    const message = completion.ready();
    assert(message);
    assert.deepEqual(message.details, {
      run: host.caller.run,
      decisions: [decisions[0].decisionId],
    });
    manager.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
      message.details,
    );
    assert.equal(new CoordinatorCompletion(options).ready(), undefined);
    const request = port.send(
      { messageId: "another", decision: "wait", text: "Which path?" },
      t.signal,
    );
    const second = await invokeCoordinatorTool("pinata_wait", {}, "again", host.source, t.signal);
    assert(second.status === "ok" && second.response.method === "wait");
    assert.equal(second.response.result.decisions?.length, 2);
    assert(completion.ready());
    completion.record("pinata_wait", {}, second);
    assert.equal(new CoordinatorCompletion(options).ready(), undefined);
    await invokeCoordinatorTool(
      "pinata_answer",
      {
        answers: second.response.result.decisions?.map(({ decisionId }) => ({
          decisionId,
          text: "Answer",
        })),
      },
      "answers",
      host.source,
      t.signal,
    );
    await Promise.all([answer, request]);
    finish.resolve();
    await host.runtime.wait({}, host.caller, t.signal);
    assert.deepEqual(f.errors, []);
  },
);

test(
  "waiting on a queued follow-up surfaces its predecessor's blocking question and preserves the result target",
  { timeout: 20_000 },
  async (t) => {
    const ask = deferred();
    const f = await fixture(t, {
      respond: async (_context, _options, state) => {
        if (state.callCount === 1) {
          await ask.promise;
          return fauxAssistantMessage([
            fauxToolCall("pinata_message", {
              messageId: "policy",
              decision: "wait",
              text: "Skip errors?",
            }),
          ]);
        }
        return fauxAssistantMessage("Done.");
      },
    });
    t.after(() => ask.resolve());
    await f.session.prompt("@scout Check parser.");
    const host = f.hosts[0];
    const follow = await host.runtime.execute(
      {
        requestId: "follow",
        command: { kind: "follow_up", worker: "scout", messageId: "next", text: "Review docs." },
      },
      host.caller,
    );
    assert.equal(follow.status, "accepted");
    const waiting = invokeCoordinatorTool(
      "pinata_wait",
      { workers: ["scout"] },
      "wait",
      host.source,
      t.signal,
    );
    ask.resolve();
    const response = await waiting;
    assert(response.status === "ok" && response.response.method === "wait");
    const wait = response.response.result;
    assert.deepEqual(wait.targets, follow.assignments);
    assert.equal(wait.status, "decision_requested");
    const [question] = wait.decisions ?? [];
    assert.equal(question.decision, "wait");
    assert.equal(question.from.assignment, 1);
    const again = await invokeCoordinatorTool(
      "pinata_wait",
      { targets: follow.assignments },
      "again",
      host.source,
      t.signal,
    );
    assert(again.status === "ok" && again.response.method === "wait");
    assert.deepEqual(again.response.result.decisions, [question]);
    const stop = new AbortController();
    const resultsOnly = invokeCoordinatorTool(
      "pinata_wait",
      { includeDecisions: false },
      "quiet",
      host.source,
      stop.signal,
    );
    await nextTurn();
    stop.abort();
    const released = await resultsOnly;
    assert(released.status === "ok" && released.response.method === "wait");
    assert.equal(released.response.result.status, "aborted");
    await invokeCoordinatorTool(
      "pinata_answer",
      { answers: [{ decisionId: question.decisionId, text: "Skip them." }] },
      "answer",
      host.source,
      t.signal,
    );
    const result = await host.runtime.wait({}, host.caller, t.signal);
    assert.equal(result.results[0].ref.assignment, 2);
    assert.equal(result.results[0].summary, "Done.");
    assert.deepEqual(f.errors, []);
  },
);

test(
  "Pi returns a worker's decision to a foreground wait and delivers the coordinator's answer in the same assignment",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {
      respond: (context, _options, state) => {
        if (state.callCount === 1)
          return fauxAssistantMessage([
            fauxToolCall("pinata_message", {
              messageId: "parser-policy",
              decision: "wait",
              text: "Skip malformed records?",
            }),
          ]);
        assert.match(JSON.stringify(context.messages), /Skip them and count them/);
        return fauxAssistantMessage("Parser policy received.");
      },
    });
    await f.session.prompt("@scout Ask for a parser decision.");
    const host = f.hosts[0];
    const invoke = async (name: string, value: Record<string, unknown>) => {
      const tool = f.session.extensionRunner.getToolDefinition(name);
      assert(tool);
      const result = await tool.execute(
        name,
        value,
        t.signal,
        undefined,
        f.session.extensionRunner.createToolContext(name, undefined),
      );
      return surfaceReplySchema.parse(result.details);
    };
    const waited = await invoke("pinata_wait", {});
    assert(waited.status === "ok" && waited.response.method === "wait");
    assert.equal(waited.response.result.status, "decision_requested");
    const [question] = waited.response.result.decisions ?? [];
    assert.equal(question.question, "Skip malformed records?");
    assert.equal(f.faux.state.callCount, 1);
    const answered = await invoke("pinata_answer", {
      answers: [{ decisionId: question.decisionId, text: "Skip them and count them." }],
    });
    assert(
      answered.status === "ok" &&
        answered.response.method === "execute" &&
        answered.response.result.status === "accepted",
    );
    const ended = await host.runtime.wait({ targets: [question.from] }, host.caller, t.signal);
    assert.equal(ended.results[0].summary, "Parser policy received.");
    assert.equal(f.faux.state.callCount, 2);
    assert.deepEqual(f.errors, []);
  },
);

test("address suggestions scan a run once and keep the earliest open task across keystrokes", async () => {
  const source = new UiSource(uiState(128));
  const state = source.state;
  const first = { run: source.run, worker: "worker-1", assignment: 1 };
  const second = { ...first, assignment: 2 };
  const task = state.assignments[assignmentKey(first)];
  state.assignments[assignmentKey(second)] = {
    ...task,
    ref: second,
    task: "Continue the review",
    after: [first],
    sequence: state.nextSequence++,
  };
  state.latest[first.worker] = 2;
  let scans = 0;
  let snapshots = 0;
  const snapshot = source.snapshot();
  // An adapter may return a mutable, deserialized snapshot without private indexes.
  snapshot.snapshot.assignments = new Proxy(state.assignments, {
    ownKeys(rows) {
      scans++;
      return Reflect.ownKeys(rows);
    },
  });
  source.snapshot = () => {
    snapshots++;
    return snapshot;
  };
  const workers = new Map([[source, new Set(Object.keys(state.workers))]]);
  const menu = mentionAutocomplete(
    {
      getSuggestions: async () => null,
      applyCompletion() {
        throw new Error("Unexpected file completion");
      },
    },
    () => ({ current: source, workers }),
  );
  const suggestions = (prefix: string) =>
    menu.getSuggestions([prefix], 0, prefix.length, { signal: new AbortController().signal });
  const all = await suggestions("@");
  assert.equal(all?.items.length, workers.get(source)?.size);
  assert.equal(snapshots, 1);
  assert(scans <= 1);
  const selected = (item: { value: string }) => item.value === "@worker-1";
  assert.match(all?.items.find(selected)?.description ?? "", /Worker #1 .*Inspect worker-1/);
  task.execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
  const narrowed = await suggestions("@worker-1");
  assert.match(
    narrowed?.items.find(selected)?.description ?? "",
    /Worker #2 .*Continue the review/,
  );
  assert.equal(snapshots, 2);
  assert(scans <= 2);

  const publisher = new StateSnapshots();
  snapshot.snapshot = publisher.capture(state);
  const description = async () =>
    (await suggestions("@worker-1"))?.items.find(selected)?.description ?? "";
  assert.match(await description(), /Worker #2 .*Continue the review/);
  const worker = state.workers[first.worker];
  state.workers[first.worker] = { ...worker, tools: [...worker.tools, "bash"] };
  snapshot.snapshot = publisher.capture(state);
  assert.match(await description(), /Bash/);
  const key = assignmentKey(second);
  state.assignments[key] = { ...state.assignments[key], task: "Inspect revised file" };
  snapshot.snapshot = publisher.capture(state);
  assert.match(await description(), /Inspect revised file/);
  const ascii = process.env.PINATA_ASCII;
  try {
    process.env.PINATA_ASCII = "1";
    assert.match(await description(), / \| Inspect revised file/);
  } finally {
    if (ascii === undefined) delete process.env.PINATA_ASCII;
    else process.env.PINATA_ASCII = ascii;
  }
});

test("receipt previews agree with Pi on sanitized Unicode around the width limit", () => {
  for (const value of [
    "",
    "text",
    "\t中e\u0301🍬",
    "\x1b[31m茶️\n👨🏾‍⚖️",
    "🧪 PASSWORD=hidden",
    "مرحبا",
    "1️⃣",
    "👍🏾",
  ]) {
    const text = safePreview(value);
    for (const width of [0, 1, 2, 3, text.length * 2 - 1, text.length * 2, 70]) {
      assert.equal(preview(value, width), truncateToWidth(text, width, uiText("…")));
      assert.doesNotMatch(preview(value, width), /hidden/);
    }
  }
});

test("Pi resumes read-only under a live claim and restores control when it changes", async (t) => {
  const f = await fixture(t);
  const runner = f.session.extensionRunner;
  const host = f.hosts[0];
  const count = () =>
    f.manager
      .getEntries()
      .filter((e) => e.type === "custom" && e.customType === "pinata.runtime.v1").length;
  assert.equal(count(), 1);
  await runner.emit({ type: "session_shutdown", reason: "reload" });
  const other = await openHost({ workspace: host.workspace, directory: host.directory });
  try {
    await runner.emit({ type: "session_start", reason: "reload" });
    const tool = runner.getToolDefinition("pinata_status");
    assert(tool);
    const context = runner.createToolContext("inspect", undefined);
    for (let i = 0; i < 2; i++) {
      const read = await tool.execute("inspect", {}, undefined, undefined, context);
      assert.match(JSON.stringify(read.content), /Read only/);
      assert.equal(f.hosts.length, 1);
    }
    assert.equal(count(), 1);
    assert.equal(f.faux.state.callCount, 0);
  } finally {
    await other.close();
  }
  const tool = runner.getToolDefinition("pinata_status");
  assert(tool);
  const result = await tool.execute(
    "inspect",
    {},
    undefined,
    undefined,
    runner.createToolContext("inspect", undefined),
  );
  assert.doesNotMatch(JSON.stringify(result.content), /Read only/);
  assert.equal(f.hosts.length, 2);
  assert.equal(count(), 1);
  assert.deepEqual(f.errors, []);
});

test("Pi records shutdown intent per owner and restores one binding across reloads", async (t) => {
  const f = await fixture(t);
  for (const reason of ["reload", "new", "resume", "fork", "quit"] as const) {
    const host = f.hosts.at(-1);
    assert(host);
    const { ownerEpoch } = host.source.snapshot();
    if (reason === "reload") await f.session.reload();
    else await f.session.extensionRunner.emit({ type: "session_shutdown", reason });
    const entry = f.manager
      .getEntries()
      .findLast((entry) => entry.type === "custom" && entry.customType === "pinata.shutdown.v1");
    assert(entry?.type === "custom");
    assert.deepEqual(entry.data, {
      session: f.manager.getSessionId(),
      run: host.source.run,
      ownerEpoch,
      reason,
    });
    if (reason !== "reload")
      await f.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    const restored = f.hosts.at(-1);
    assert(restored);
    assert.equal(restored.source.run, host.source.run);
    assert.notEqual(restored.source.snapshot().ownerEpoch, ownerEpoch);
  }
  assert.equal(f.hosts.length, 6);
  assert.equal(
    f.manager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "pinata.runtime.v1")
      .length,
    1,
  );
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual(f.errors, []);
});

test("a fork with copied Pi entries and a fixed host directory never opens the parent's run", async (t) => {
  const f = await fixture(t, { run: "fixed-parent" });
  const runner = f.session.extensionRunner;
  const parent = f.hosts[0];
  const original = f.manager.getSessionFile();
  const leaf = f.manager.getLeafId();
  assert(original && leaf);
  await runner.emit({ type: "session_shutdown", reason: "fork" });
  const fork = f.manager.createBranchedSession(leaf);
  assert(fork);
  await runner.emit({ type: "session_start", reason: "fork", previousSessionFile: original });
  assert.deepEqual(f.errors, []);
  const child = f.hosts[1];
  assert(child);
  assert.notEqual(child.directory, parent.directory);
  assert.notEqual(child.source.run, parent.source.run);
  await f.session.reload();
  assert.deepEqual(f.errors, []);
  assert.equal(f.hosts[2]?.source.run, child.source.run);
  await f.session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "resume",
    targetSessionFile: original,
  });
  f.manager.setSessionFile(original);
  await f.session.extensionRunner.emit({
    type: "session_start",
    reason: "resume",
    previousSessionFile: fork,
  });
  assert.equal(f.hosts[3]?.source.run, parent.source.run);
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual(f.errors, []);
});

test(
  "Pi reload keeps a watched result silent until the next user request",
  { timeout: 20000 },
  async (t) => {
    const entered = deferred();
    const prompts: string[] = [];
    const f = await fixture(t, {
      coordinatorTools: true,
      respond: async (context, options) => {
        if (getCurrentTools(context.messages).some((tool) => tool.name === "pinata_run")) {
          prompts.push(JSON.stringify(context.messages));
          return fauxAssistantMessage("Inspected the result.");
        }
        entered.resolve();
        const signal = options?.signal;
        assert(signal);
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        return fauxAssistantMessage("Interrupted", { stopReason: "aborted" });
      },
    });
    const runner = f.session.extensionRunner;
    const tool = runner.getToolDefinition("pinata_run");
    assert(tool);
    const response = await tool.execute(
      "watch-before-reload",
      {
        command: { kind: "launch", workers: [{ agent: "scout", task: "Work until interrupted" }] },
      },
      t.signal,
      undefined,
      runner.createToolContext("watch-before-reload", undefined),
    );
    assert(!response.isError);
    await entered.promise;
    await f.session.reload();
    await f.session.waitForIdle();
    assert.equal(f.hosts.length, 2);
    assert.equal(Object.keys(f.hosts[1].source.snapshot().snapshot.results).length, 1);
    assert.equal(prompts.length, 0);
    assert.equal(f.faux.state.callCount, 1);
    await f.session.prompt("Report what happened.");
    await f.session.waitForIdle();
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /scout\/1: cancelled/);
    assert.equal(
      f.manager
        .getEntries()
        .filter((e) => e.type === "custom_message" && e.customType === completionMessageType)
        .length,
      1,
    );
    await f.session.reload();
    await f.session.waitForIdle();
    assert.equal(f.faux.state.callCount, 2);
    assert.deepEqual(f.errors, []);
  },
);

test("Pi refuses a changed run manifest before acquiring control and returns structured tool errors", async (t) => {
  const f = await fixture(t);
  const first = f.hosts[0];
  const original = join(first.directory, "run.json");
  await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  const manifest = JSON.parse(await readFile(original, "utf8"));
  await writeFile(original, JSON.stringify({ ...manifest, run: "different-run" }));
  const runner = f.session.extensionRunner;
  await runner.emit({ type: "session_start", reason: "resume" });
  const status = runner.getToolDefinition("pinata_status");
  assert(status);
  const response = await status.execute(
    "failed",
    {},
    undefined,
    undefined,
    runner.createToolContext("failed", undefined),
  );
  assert(response.isError);
  const detail = surfaceReplySchema.parse(response.details);
  assert(detail.status === "error");
  assert.equal(detail.error.code, "conflict");
  assert.match(detail.error.message, /manifest/i);
  assert.doesNotMatch(
    JSON.stringify(response.content),
    /Retained output page|Previous owner|\{\}|\bat \w+\(/,
  );
  assert.equal(f.hosts.length, 1);
  assert.equal(f.faux.state.callCount, 0);
  assert(!(await readdir(first.directory)).includes("owner"));
});

test("failed fork initialization releases its claim and cannot fall back to the parent on startup", async (t) => {
  const f = await fixture(t, { run: "fixed-parent" });
  const runner = f.session.extensionRunner;
  const parent = f.hosts[0];
  const leaf = f.manager.getLeafId();
  assert(leaf);
  await runner.emit({ type: "session_shutdown", reason: "fork" });
  f.manager.createBranchedSession(leaf);
  const append = f.manager.appendCustomEntry.bind(f.manager);
  const failed = t.mock.method(f.manager, "appendCustomEntry", (kind: string, data?: unknown) => {
    if (kind === "pinata.runtime.v1") throw new Error("Fixture binding failed");
    return append(kind, data);
  });
  await runner.emit({ type: "session_start", reason: "fork" });
  failed.mock.restore();
  const abandoned = f.hosts[1];
  assert(abandoned && abandoned.source.run !== parent.source.run);
  assert(!(await readdir(abandoned.directory)).includes("owner"));
  assert.equal(f.errors.length, 1);
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  await runner.emit({ type: "session_start", reason: "startup" });
  const restored = f.hosts[2];
  assert(restored);
  assert.notEqual(restored.directory, parent.directory);
  assert.notEqual(restored.source.run, parent.source.run);
  assert.equal(f.faux.state.callCount, 0);
});

for (const failedClose of [false, true])
  test(
    failedClose
      ? "Pi drops live authority when shutdown fails after departure"
      : "Pi Fleet requires a persisted binding before departure and waits for explicit reconnect",
    { timeout: 15_000 },
    async (t) => {
      const f = await fixture(t, { recorded: false });
      const first = f.hosts[0];
      const plan = {
        ownerEpoch: first.source.snapshot().ownerEpoch,
        keep: [{ run: first.source.run, worker: "scout", assignment: 1 }],
        stop: [],
        queued: 0,
      };
      let departures = 0;
      first.leavePlan = () => plan;
      first.runtime.leaveRunning = async (review) => {
        assert.deepEqual(review, plan);
        departures++;
        const receipt = await first.close("Test departure");
        if (failedClose) throw new Error("Lost receipt after shutdown");
        return receipt;
      };
      const runner = f.session.extensionRunner;
      const ui = runner.getUIContext();
      const tui = new TuiAltScreen(new MemoryTerminal());
      tui.requestRender = () => {};
      const keys = getKeybindings() as KeybindingsManager;
      let visit = 0;
      const drive = async (view: Component) => {
        assert(view instanceof PinataScreen);
        const { router } = view;
        visit++;
        if (visit === 1) {
          await router.leaveRunning(plan);
          assert.equal(departures, 0);
          assert(router.source.capabilities.control);
          assert.match(router.notice, /session/i);
          f.manager.appendMessage({
            role: "user",
            content: "Persist the session",
            timestamp: Date.now(),
          });
          await router.leaveRunning(plan);
          assert.equal(departures, 1, router.notice);
        }
        assert.equal(router.source.run, first.source.run);
        assert(!router.source.capabilities.control);
        assert.match(
          router.source.readOnlyReason ?? "",
          failedClose ? /Cleanup unconfirmed/ : /Reconnect/,
        );
        assert.equal(f.hosts.length, 1);
        if (visit === 2) {
          await router.reconnect();
          assert(router.source.capabilities.control, router.notice);
          assert.equal(router.source.run, first.source.run);
          assert.notEqual(router.source.snapshot().ownerEpoch, plan.ownerEpoch);
        }
        view.handleInput("\x1b");
        view.dispose();
      };
      ui.custom = (factory) =>
        new Promise((resolve, reject) => {
          Promise.resolve(factory(tui, ui.theme, keys, resolve))
            .then(drive)
            .catch(reject);
        });
      await f.session.prompt("/pinata");
      assert.deepEqual(f.errors, []);
      assert.equal(visit, 1);
      const status = runner.getToolDefinition("pinata_status");
      assert(status);
      const output = await status.execute(
        "inspect",
        {},
        undefined,
        undefined,
        runner.createToolContext("inspect", undefined),
      );
      assert.match(JSON.stringify(output.content), /Read only/);
      assert(!(await readdir(first.directory)).includes("owner"));
      const path = f.manager.getSessionFile();
      assert(path);
      assert.match(await readFile(path, "utf8"), /"reason":"leave"/);
      await f.session.prompt("/pinata");
      assert.deepEqual(f.errors, []);
      assert.equal(visit, 2);
      assert.equal(f.hosts.length, 2);
      assert.equal(departures, 1);
      assert.equal(f.faux.state.callCount, 0);
    },
  );
