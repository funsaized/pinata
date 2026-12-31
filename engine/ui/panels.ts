import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { agentAccent, type Paint } from "./palette.ts";
import {
  resolveKeys,
  resolveConversationKeys,
  type ConversationKeys,
  type UiKeys,
} from "./keys.ts";
import { displayText, fit, lines, padded, uiText, productName } from "./text.ts";
import { availableCommand, fleetStopScope, inputAction } from "./actions.ts";
import { composerHint } from "./projection.ts";
import type { ScreenRouter } from "./router.ts";

type Section = { title: string; rows: [string, string][] };

function helpColumn(sections: Section[], width: number, paint: Paint): string[] {
  return sections.flatMap(({ title, rows }, start) => {
    const keyWidth = Math.min(20, Math.max(...rows.map(([key]) => visibleWidth(key))));
    return [
      ...(start > 0 ? [""] : []),
      paint("strong", title),
      ...rows.flatMap(([key, description]) => {
        if (width < keyWidth + 18 || visibleWidth(key) > keyWidth)
          return [
            ...wrapTextWithAnsi(key, width).map((line) => paint("accent.blue", line)),
            ...wrapTextWithAnsi(description, Math.max(1, width - 2)).map((line) =>
              paint("text", `  ${line}`),
            ),
          ];
        return wrapTextWithAnsi(description, width - keyWidth - 2).map(
          (line, index) =>
            (index === 0 ? paint("accent.blue", padded(key, keyWidth)) : " ".repeat(keyWidth)) +
            "  " +
            paint("text", line),
        );
      }),
    ];
  });
}

function columns(sections: Section[], width: number, paint: Paint): string[] {
  if (width < 108 || sections.length === 1) return helpColumn(sections, Math.min(width, 68), paint);
  const columnWidth = Math.min(62, Math.floor((width - 4) / 2));
  const split = Math.ceil(sections.length / 2);
  const left = helpColumn(sections.slice(0, split), columnWidth, paint);
  const right = helpColumn(sections.slice(split), columnWidth, paint);
  return Array.from({ length: Math.max(left.length, right.length) }, (_, row) =>
    right[row] ? padded(left[row] ?? "", columnWidth) + "    " + right[row] : (left[row] ?? ""),
  );
}

function fleetHelp(keys: UiKeys): Section[] {
  return [
    {
      title: "Browse assignments",
      rows: [
        ["↑ / ↓", "Move through rows or scroll details"],
        ["→", "Open branches, links or details"],
        ["←", "Return to the list or fold a branch"],
        ["Enter", "Open the worker's Herdr workspace or conversation, or toggle a group"],
        ["d", "Expand and focus details, or collapse them"],
        ["PageUp / PageDown", "Page through the focused pane"],
        ["Backspace", "Retrace a link jump in the fleet"],
        ["Click", "Select a row, toggle a group or open a link"],
        ["p", "Preview changes from a finished worktree"],
      ],
    },
    {
      title: "Find work",
      rows: [
        ["Tab", "Next status"],
        ["/", "Search by agent or task"],
        ["w / h", "Toggle Queued / Finished"],
        ["r", "Browse project runs when available"],
      ],
    },
    {
      title: "Worker controls",
      rows: [
        ["a", "Open the actions menu"],
        [keys.stop, "Stop work for this worker and its children"],
        [keys.background, "Release the wait and leave workers running"],
        [keys.recover, "Recover the selected assignment"],
        [keys.refresh, "Refresh or reconnect"],
      ],
    },
    {
      title: "Switch views",
      rows: [
        [keys.previousWorker, "Previous worker"],
        [keys.nextWorker, "Next worker"],
        [keys.previousAssignment, "Previous assignment"],
        [keys.nextAssignment, "Next assignment"],
        [`Esc / ${keys.parentScreen}`, "Leave Fleet and keep workers running"],
      ],
    },
  ];
}

export function helpPanel(
  router: ScreenRouter,
  width: number,
  height: number,
  paint: Paint,
  conversationKeys: ConversationKeys = resolveConversationKeys(router.keys),
): string[] {
  const keys = resolveKeys(router.keys);
  const fleet = router.screen === "fleet";
  const preview = router.screen === "conversation" && !router.selected;
  const composing = router.screen === "conversation" && !router.transcriptFocus && !preview;
  const context = fleet ? "Fleet" : preview ? "Definition" : composing ? "Message" : "Transcript";
  const stopping: Section = {
    title: "Stop or leave",
    rows: [
      [keys.stop, "Stop selected worker's active and queued work, including child workers."],
      ["a · actions", "Choose one task (assignment), one worker, or the entire fleet (this run)."],
      [keys.background, "Release the foreground wait; workers keep working."],
      ["Esc / " + keys.parentScreen, "Leave this view; workers keep working."],
      [
        "Stop behavior",
        "Interrupt active work and cancel queued work. Output and file edits are kept; cleanup may take time.",
      ],
    ],
  };
  const navigation: Section = {
    title: "Navigation",
    rows: [
      [keys.previousWorker, "Previous worker"],
      [keys.nextWorker, "Next worker"],
      [keys.previousAssignment, "Previous assignment"],
      [keys.nextAssignment, "Next assignment"],
      [keys.openFleet, "Open fleet"],
      [keys.parentScreen + " / Esc", "Back; workers keep working"],
      [keys.refresh, "Refresh or reconnect"],
      ["?", "Open / close help"],
    ],
  };
  const sections: Section[] = preview
    ? [
        {
          title: "Definition",
          rows: [
            ["↑ / ↓", "Scroll definition"],
            ["PageUp / PageDown", "Scroll by page"],
            ["Esc / " + keys.parentScreen, "Return to fleet"],
            ["Start a worker", "Return to the coordinator and send @agent <task>."],
            ["?", "Open / close help"],
          ],
        },
      ]
    : fleet
      ? fleetHelp(keys)
      : composing
        ? [
            {
              title: "Message",
              rows: [
                [
                  "Enter",
                  router.selected
                    ? composerHint(inputAction(router, router.selected)) + " or run a command"
                    : "Run a command",
                ],
                ["Shift+Enter", "Insert newline"],
                ["Ctrl+Left / Right", "Move by word"],
                ["/", "Show commands for this conversation"],
                ["Tab", "Insert a highlighted command or focus the transcript"],
                [conversationKeys.expandTools.join(" / "), "Expand / collapse tool output"],
                [conversationKeys.toggleThinking.join(" / "), "Show / hide thinking"],
                ["? (empty message)", "Open help"],
                [
                  keys.stop + " / /stop",
                  "Stop this worker's active and queued work, including child workers.",
                ],
                ["/stop-assignment", "Stop only the selected assignment and its child workers."],
                ["/stop-run", "Review the scope, then confirm stopping the entire run."],
                ["/background", "Let the coordinator continue; workers keep working."],
              ],
            },
            navigation,
            {
              title: "Local commands",
              rows: [
                ["/steer <text>", "Send instructions to active or queued work"],
                ["/follow-up <text>", "Queue another assignment after completed work"],
                ["/continue <text>", "Resume stopped work with a new assignment"],
                ["/recover", "Reconcile the original attempt from retained evidence"],
                ["/inspect", "Read the selected result"],
                ["/more", "Load older retained messages"],
                ["/reconnect", "Reconnect to the owning runtime"],
                [
                  "/replace <new-id> <task>",
                  "Create a replacement worker with this assignment as origin",
                ],
                ["/latest", "Open the latest assignment for this worker"],
                ["/worker <id> [n]", "Open a worker's latest or numbered assignment"],
                ["/assignment <n>", "Open a numbered assignment for this worker"],
                ["/fleet /main", "Return to the fleet or coordinator"],
                ["/queued", "Open the Queued filter; repeat to return"],
                ["/scroll up|down|N", "Scroll the transcript"],
                ["/palette [name]", "Choose a viewer palette or apply one by name"],
              ],
            },
          ]
        : [
            {
              title: "Transcript",
              rows: [
                ["↑ / ↓", "Scroll transcript"],
                ["PageUp / PageDown", "Scroll by page"],
                ["Bottom of transcript", "Resume following automatically"],
                [conversationKeys.expandTools.join(" / "), "Expand / collapse tool output"],
                [conversationKeys.toggleThinking.join(" / "), "Show / hide thinking"],
                ["d", "Show / hide assignment details"],
                ["m", "Load older messages"],
                [keys.refresh, "Refresh or reconnect"],
                ["Tab", "Focus message"],
                ["a", "Stop / manage workers"],
                ["?", "Open / close help"],
              ],
            },
            stopping,
            navigation,
          ];
  for (const section of sections) {
    section.rows = section.rows
      .filter(([key]) => {
        if (section === stopping && !router.source.capabilities.control)
          return key.startsWith("Esc");
        if (
          key === keys.stop ||
          key === keys.background ||
          key === keys.recover ||
          key.endsWith(" / /stop")
        )
          return router.source.capabilities.control;
        if (key.startsWith("/") && router.selected)
          return availableCommand(router, router.selected, key.slice(1).split(" ")[0]);
        return true;
      })
      .map(([key, description]) => [uiText(key), uiText(description)]);
  }
  const body = columns(sections, width, paint);
  const available = Math.max(1, height - 4);
  router.helpScroll = Math.min(router.helpScroll, Math.max(0, body.length - available));
  let footer = "? / Esc close";
  if (body.length > available)
    footer += width < 40 ? " · ↑↓" : " · ↑↓ scroll · PageUp/PageDown page";
  return [
    paint("strong", uiText(`${productName()} help · ${context}`)),
    router.source.capabilities.control
      ? ""
      : fit(paint("warning", "Read-only. Attach to the owning runtime for control."), width),
    ...body.slice(router.helpScroll, router.helpScroll + available),
    "",
    paint("muted", uiText(footer)),
  ]
    .slice(0, height)
    .map((line) => fit(line, width));
}

export type AgentAction = {
  kind: "cancel" | "background" | "recover" | "inspect" | "leave";
  scope?: "assignment" | "worker" | "run";
  label: string;
  description: string;
  unavailable?: string;
};

export function agentActions(router: ScreenRouter): AgentAction[] {
  const target = router.selected
    ? `${router.selected.worker}/${router.selected.assignment}`
    : "no assignment selected";
  const worker = router.selected?.worker ?? "the selected worker";
  const actions: [AgentAction["kind"], AgentAction["scope"], string, string][] = [
    [
      "cancel",
      "assignment",
      "Stop selected task (assignment)",
      `Interrupt ${target} if active, or cancel it if queued. Includes its child workers; other assignments are not cancelled.`,
    ],
    [
      "cancel",
      "worker",
      "Stop selected worker",
      `Stop all active and queued work for ${worker}, including child workers. Unrelated workers keep working.`,
    ],
    ["cancel", "run", "Stop entire fleet (this run)", fleetStopScope(router)],
    [
      "background",
      undefined,
      "Release wait (keep workers running)",
      "Let the coordinator continue. Workers and queued work keep running; nothing is paused or cancelled.",
    ],
    [
      "recover",
      undefined,
      "Recover selected assignment",
      "Reconnect to the original attempt from saved evidence when possible. Use Continue to resume cancelled work; recovery does not launch a new attempt.",
    ],
    [
      "inspect",
      undefined,
      "Inspect selected result",
      "Open the saved result and execution details for this assignment.",
    ],
  ];
  const menu: AgentAction[] = actions
    .map(([kind, scope, label, description]) => {
      let unavailable: string | undefined;
      if (kind !== "inspect" && !router.source.capabilities.control) unavailable = "Read-only";
      else if (!router.connectionAvailable) unavailable = "Reconnect first.";
      else if (!router.selected && kind !== "background" && scope !== "run")
        unavailable = "Select an assignment first.";
      else if (kind === "recover" && !router.source.capabilities.recover)
        unavailable = "Recovery is unavailable from this source.";
      else if (
        kind === "cancel" &&
        router.selected &&
        !availableCommand(
          router,
          router.selected,
          scope === "run" ? "stop-run" : scope === "assignment" ? "stop-assignment" : "stop",
        )
      )
        unavailable = "No pending work in this scope.";
      return { kind, scope, label, description, unavailable };
    })
    .sort((a, b) => Number(Boolean(a.unavailable)) - Number(Boolean(b.unavailable)));
  // Keep existing actions in place when eligibility changes between frames.
  if (router.leavePlan())
    menu.push({
      kind: "leave",
      label: "Leave running",
      description: "Review which workers can keep spending tokens after you disconnect.",
    });
  return menu;
}

function leavePanel(
  review: Exclude<ScreenRouter["actions"], boolean>,
  width: number,
  height: number,
  paint: Paint,
): string[] {
  const { plan } = review;
  const workers = (refs: typeof plan.keep) =>
    refs.flatMap((ref) => lines(ref.worker + "/" + ref.assignment, width));
  const body = [
    paint("strong", "May keep spending tokens"),
    ...workers(plan.keep),
    ...(plan.stop.length ? ["", paint("warning", "Must stop"), ...workers(plan.stop)] : []),
    "",
    ...(plan.queued
      ? lines(plan.queued + " queued. Resume explicitly after reconnecting.", width)
      : []),
    ...lines("Questions and child requests wait for reconnection.", width),
  ];
  const available = Math.max(1, height - 2);
  review.scroll = Math.max(0, Math.min(review.scroll, body.length - available));
  const scroll = body.length > available ? " · ↑↓" : "";
  const choice = plan.stop.length ? "y confirm" : "y leave";
  return [
    paint(
      "strong",
      plan.stop.length
        ? `Keep ${plan.keep.length} running · Stop ${plan.stop.length}?`
        : "Leave running?",
    ),
    ...body.slice(review.scroll, review.scroll + available),
    paint("muted", uiText(choice + " · Esc stay" + scroll)),
  ]
    .slice(0, height)
    .map((row) => fit(row, width));
}

export function actionsPanel(
  router: ScreenRouter,
  width: number,
  height: number,
  paint: Paint,
): string[] {
  if (typeof router.actions === "object") return leavePanel(router.actions, width, height, paint);
  const worker = router.selected ? router.viewState.workers[router.selected.worker] : undefined;
  const color = worker ? (worker.color ?? agentAccent(worker.agent)) : "muted";
  const target = router.selected
    ? `${router.selected.worker}/${router.selected.assignment}`
    : "no assignment selected";
  const actions = agentActions(router);
  const body: string[] = [];
  let selectedStart = 0;
  let selectedEnd = 0;
  actions.forEach(({ label, description, unavailable }, index) => {
    const selected = index === router.actionIndex;
    if (selected) selectedStart = body.length;
    body.push(
      ...wrapTextWithAnsi(
        paint(
          unavailable ? "muted" : selected ? "accent.blue" : "text",
          `${selected ? ">" : " "} ${label}${unavailable ? " [unavailable]" : ""}`,
        ),
        width,
      ),
    );
    body.push(
      ...wrapTextWithAnsi(description, Math.max(1, width - 2)).map(
        (line) => "  " + paint("muted", line),
      ),
    );
    if (unavailable && unavailable !== "Read-only")
      body.push(
        ...wrapTextWithAnsi(unavailable, Math.max(1, width - 2)).map(
          (line) => "  " + paint("warning", line),
        ),
      );
    if (selected) selectedEnd = body.length;
    body.push("");
  });
  const header = [
    paint("strong", "Worker actions"),
    fit(paint(color, `Selected: ${displayText(target)}`), width),
    ...wrapTextWithAnsi(
      router.source.capabilities.control
        ? "Stops keep output and edits. Cleanup may take time."
        : "Read-only. Attach to the owning runtime for control.",
      width,
    ).map((line) => paint("muted", line)),
    "",
  ];
  const available = Math.max(1, height - header.length - 1);
  const first = Math.min(selectedStart, Math.max(0, selectedEnd - available));
  if (height < 16 && actions[router.actionIndex]?.scope === "run") {
    const action = actions[router.actionIndex];
    return [
      paint("warning", "Stop entire fleet"),
      ...wrapTextWithAnsi(action.description, width),
      paint("muted", action.unavailable ? "Unavailable. Esc back" : "Enter stop all / Esc back"),
    ];
  }
  return [
    ...header,
    ...body.slice(first, first + available),
    paint(
      "muted",
      uiText(
        actions[router.actionIndex]?.unavailable
          ? width < 40
            ? "↑↓ · unavailable · Esc"
            : "↑↓ select · unavailable · Esc close menu"
          : width < 40
            ? "↑↓ · Enter · Esc close"
            : "↑↓ select · Enter execute · Esc close menu",
      ),
    ),
  ].slice(0, height);
}
