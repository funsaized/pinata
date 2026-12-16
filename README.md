# Piñata

Give an agent a task in [Pi](https://pi.dev/), watch it work and jump into
the conversation when it needs a steer. Piñata keeps each assignment’s
transcript and result so you can pick up where you left off.

[![npm](https://img.shields.io/npm/v/pi-pinata)](https://www.npmjs.com/package/pi-pinata)
[![CI](https://github.com/funsaized/pinata/actions/workflows/ci.yml/badge.svg)](https://github.com/funsaized/pinata/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

- **Get started** · [Install](#install) · [First delegation](#quick-start) · [Offline demo](#try-the-demo)
- **Use Fleet** · [Find and steer workers](#fleet-and-conversations) · [Mentions](#agent-mentions) · [Questions](#ask-the-coordinator-for-a-decision) · [Saved runs](#revisit-a-run) · [Controls](#controls-reference) · [Palettes and motion](#palettes-and-accessibility)
- **Plan work** · [Workflows](#workflows) · [Build Relay](#build-relay) · [Workspaces](#workspaces) · [Apply changes](#apply-isolated-work) · [Recovery](#recovery) · [Trust](#trust-boundaries)
- **Customize** · [Define an agent](#define-your-first-agent) · [Typed reports](#typed-definitions-and-reports) · [Configuration](#configuration) · [Grants](#host-grants) · [Context and memory](#context-and-memory) · [Delegation](#nested-delegation) · [Backends](#backends-and-lifetimes)
- **Integrate** · [Headless operation](#headless-operation) · [Tools](#tools) · [CLI](#cli-reference) · [Package API](#package-api) · [RPC](#events-and-extension-rpc)
- **Contribute** · [Why Piñata](#why-piñata) · [Platforms](#platforms) · [Architecture](#architecture-and-implementation-index) · [Development](#development) · [Writing](#writing-and-vale) · [Performance](#performance) · [Publication](#publication)

## Install

Use Node 22.19 or later. For the Pi extension, run

```sh
pi install npm:pi-pinata
```

Restart Pi to load the extension. It includes the `subagents` skill and five prompt templates,
`/scout`, `/builder`, `/reviewer`, `/pinata-review` and `/pinata-fix`. Choose an
available provider/model in Pi.

For the **standalone CLI**, install all three Pi packages alongside Piñata for
the viewer and agent discovery. Keep their versions in sync. You can inspect
schemas and tool definitions with `pinata schema` and `pinata tools` without Pi.

```sh
npm install --global pi-pinata @earendil-works/pi-coding-agent@1.5.0 @earendil-works/pi-ai@1.5.0 @earendil-works/pi-tui@1.5.0
pinata doctor
pinata help
```

`pi install` installs the extension without adding `pinata` to your shell's `PATH`.
If you cloned the repository, you can skip the global install. From the repository
root, run `npm ci --ignore-scripts`, then use `node bin/pinata.mjs` wherever this
guide uses `pinata`.

Piñata targets Linux, macOS and Windows. See [platform prerequisites](#platforms)
for worker launchers and the Windows compiler requirement.

To uninstall, use `pi remove npm:pi-pinata` (or the exact registered local path). For the global CLI,
use `npm uninstall --global pi-pinata`.

## Quick start

### Try it in your project

1. In Pi, send `@scout` alone to preview the agent. Add a task to launch a
   read-only worker. This uses your configured model and spends tokens.

   ```text
   @scout Where does this project start, where do its tests live, and how do I run them?
   ```

2. Watch for `scout/1`, the first assignment. Press `Shift+Down` to open Fleet,
   then `Enter` to read the conversation. Press `Shift+Up` twice to return to Pi.
   Once the scout finishes, send a follow-up. Look for `scout/2` and a separate result.

   ```text
   @scout Find one important behavior the tests don't cover. Show me the relevant files and suggest a test case.
   ```

3. To try implementation, read the suggestion first. If you want that test added,
   send this to the coordinator in Pi:

   ```text
   Ask a builder to add the test the scout suggested. Review the diff, run the relevant tests, and tell me what passed or failed.
   ```

To run Piñata from your own app, see [Open a host](#open-a-host).

### Try the demo

Run `/pinata demo` in Pi or `pinata demo` in your terminal. From a checkout,
use `node bin/pinata.mjs demo`. A reviewer is waiting for a scout to trace an
HTTP parser. Everything runs in a temporary directory without model calls.

1. Press `Right`, then `Enter` to open the linked scout. It’s following the
   wrong parser. Type `Trace the HTTP parser` and press `Enter`.
2. The scout finds `server/parser.ts`. Press `Escape` to see the reviewer start.
   Press `Left`, then `Enter` to open the reviewer. Send `Review the finding`.
3. When the message box says **Follow up**, send `Suggest a test`. The answer
   about an empty request body belongs to `review/2`.
4. Press `Escape`, then `h` to see all three results. Press `Escape` from Fleet
   to return to Pi with your draft intact or to close the standalone viewer.
   If you cancel a worker, exit and reopen the demo for a fresh start.

![In the offline demo a scout switches to the HTTP parser. The reviewer starts, answers a follow-up and appears twice in Finished.](docs/media/pinata-navigation.gif)

## Fleet and conversations

### 1. See who's working

Press `Shift+Down` in Pi or type `/pinata`. An **agent** is a definition, a
**worker** is an instance and an **assignment** is one task. The number after
the slash identifies the assignment. Use the arrow keys to select a row.
At 80 columns the inspector sits below the list. At 120 it moves alongside
when there’s room. Press `d` for details even in a short window.

**Depends on** lists prerequisites. **Needed by** points the other way.
Those indented links refer to exact assignments. Follow the highlighted link
with `Enter` or use `Right` to find its row and `Backspace` to retrace the jump.
A prerequisite can finish, fail or be cancelled. Confirmed cleanup releases
the dependency in each case. Read the outcome before using the result.

![Live fleet with scout/1 running and review/1 queued. Under the scout, Needed by lists the reviewer.](docs/media/relay/fleet.png)

### 2. Talk to a worker

Press `Enter` to open a transcript. For a running `herdr-pi` worker with a
connected workspace, `Enter` focuses Herdr. In a conversation, the message box
shows what sending will do. **Steer** guides queued or active work. **Follow up**
starts another assignment after success. From history, type `/latest` first.

**Message saved** confirms durable storage. Queue and transport updates describe
delivery. Only **Message consumed** confirms the worker took the input.
If a receipt is uncertain, keep the draft and follow the retry hint.
See [Recovery](#recovery) for stopped work and missing replies.

![The scout answers a follow-up about what to test. The message box below the answer now says Follow up.](docs/media/relay/conversation.png)

Scroll up for earlier messages and back to the bottom to follow new output.
Press `Escape` to return to Fleet. Leaving the conversation doesn't
stop the worker, and its unsent draft stays there for you.

### 3. Check the result

In Fleet, press `h` to see finished assignments. Select one to read its
result, or press `Enter` for the transcript. Press `h` again to return to your
previous view. **Finished** means execution ended and cleanup was confirmed.
Check the status and report before accepting the work.

![Finished fleet with the scout selected. Its result cites the requirement and the unimplemented parser.](docs/media/relay/finished.png)

### When you need something else

- **Find a worker.** Press `/` in Fleet to search workers and tasks. From
  Pi's main prompt, type `@` to pick a worker. Send `@scout` on its own to
  open the scout, or add a message to give it work.
- **Answer a question.** Select **Attention**, then press `d` for the question
  and any answer. A waiting worker needs a decision to proceed. A worker
  marked as continuing can keep working. Tell the coordinator in Pi how to
  [answer the decision](#ask-the-coordinator-for-a-decision).
- **Stop work.** Press `a` in Fleet. Check the scope before pressing `Enter`.
  A run stop includes child workers, queued assignments and workers hidden by
  filters. Output and edits remain. Use `/background` to leave a foreground
  wait while the workers keep going.

### Revisit a run

Press `r` in Fleet to browse this project’s live and saved runs. Check the
short ID, workspace, creation time when available and control status.
A settled run opens on **Finished**. An older Pi result card includes a
conversation command with the original run ID, even if a newer run reused
the worker name. Saved views support inspection only. From a terminal,
use [`pinata runs` or `pinata view --latest`](#cli-reference).

<details>
<summary>When Pi notifies the coordinator</summary>

By default, Pi notifies the coordinator when all assignments it's watching have
ended, including failures and cancellations. The coordinator can keep working
or wait for results. Results it already collected don't trigger another turn.
To skip automatic notification for new assignments, pass `notify: "none"`
alongside `command` in `pinata_run`. Releasing a foreground wait leaves existing
notifications in place.

Aborting the coordinator pauses automatic returns until the next user turn.
Closing Pi pauses them until you reopen the session. Embedded hosts choose
their own notification policy.

</details>

### Agent mentions

Type `@` in Pi to compare agent purposes, requested access and shell tools.
The shipped reviewer requests write access and Bash. Check the worker’s
actual grants after launch. A bare handle opens an existing worker or previews
a definition without launching it.

Start a message in Pi with a worker's handle to address it. If no worker matches,
an exact agent definition name starts one when you include a task. The selected
run takes priority. To specify another visible run, use `@run-prefix:scout`.
If the name is ambiguous, Pi shows the matches and keeps your draft.

If delivery is uncertain, use the displayed `/pinata-retry` command in the
original Pi session and run. Retyping the message sends a new request.
See [Recovery](#recovery).

### Palettes and accessibility

Open `/pinata palette` in Pi or `/palette` in a worker conversation. Filter by
name or use the arrow keys to preview selection, activity, completion and a warning. Enter applies
the palette. Escape keeps your current choice. Set `ui.palette` to use a
favorite across sessions.

Pi defaults to `inherit`, which follows the host theme. In the standalone
viewer, `inherit` uses the terminal's own colors. Try `pinata demo` for the
Piñata palette, or `pinata demo --palette rose-pine-dawn` for a light palette.
Named palettes support 24-bit RGB and 256-color terminals. If Pi's syntax
highlighting or tool text blends into the background, Piñata adjusts the text
color against the palette or the tool card's own background. Choose `inherit`
to keep Pi's colors unchanged.

Basic terminals, `TERM=dumb`, `NO_COLOR`, and `terminal-default` use plain
labels and selection markers. `PINATA_ASCII=1` and `TERM=dumb` select ASCII
decorations while preserving your text.

With `ui.motion: "full"`, the candy character moves on a fixed track.
A diamond traces dependency release. A check marks completion and a short
burst marks a clean live batch. The status changes immediately. The effects
say nothing about code quality. Choose `"reduced"` for static markers and
brief emphasis, or `"off"` to skip decorative transitions. See [Configuration](#configuration).

<details>
<summary>Compare all 16 palettes</summary>

Each screenshot shows the same fleet with the scout selected. For `inherit`,
Pi uses its dark theme here. For `terminal-default`, the terminal supplies
the light text and charcoal background.

| Palette             | Fleet screenshot                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `inherit`           | ![Pi’s dark theme with a blue selection and teal worker names](docs/media/palettes/inherit.png)                             |
| `pinata`            | ![Ink-plum background with a berry selection and raspberry and turquoise worker names](docs/media/palettes/pinata.png)      |
| `catppuccin-mocha`  | ![Dark charcoal background with pastel pink, teal and mauve worker names](docs/media/palettes/catppuccin-mocha.png)         |
| `catppuccin-latte`  | ![Pale gray background with a cool gray selection and violet reviewer](docs/media/palettes/catppuccin-latte.png)            |
| `gruvbox-dark`      | ![Warm charcoal background with a brown-gray selection and olive activity text](docs/media/palettes/gruvbox-dark.png)       |
| `gruvbox-light`     | ![Cream background with a tan selection and plum worker names](docs/media/palettes/gruvbox-light.png)                       |
| `tokyo-night-night` | ![Midnight blue background with coral, cyan and lavender worker names](docs/media/palettes/tokyo-night-night.png)           |
| `rose-pine-main`    | ![Dark plum background with a violet-gray selection and soft pink and blue accents](docs/media/palettes/rose-pine-main.png) |
| `rose-pine-dawn`    | ![Warm ivory background with a pale rose selection and blue activity markers](docs/media/palettes/rose-pine-dawn.png)       |
| `dracula`           | ![Dark gray-violet background with a slate selection and vivid pink and green accents](docs/media/palettes/dracula.png)     |
| `nord`              | ![Blue-gray background with a slate selection and frost-blue worker text](docs/media/palettes/nord.png)                     |
| `one-dark`          | ![Charcoal background with a gray-blue selection and cyan and lilac worker names](docs/media/palettes/one-dark.png)         |
| `one-light`         | ![Near-white background with a pale gray selection and magenta worker names](docs/media/palettes/one-light.png)             |
| `solarized-dark`    | ![Deep teal background with a lighter teal selection and muted blue-green text](docs/media/palettes/solarized-dark.png)     |
| `solarized-light`   | ![Cream background with a sand-colored selection and dark teal text](docs/media/palettes/solarized-light.png)               |
| `terminal-default`  | ![Plain light text on charcoal with a chevron beside the selected scout](docs/media/palettes/terminal-default.png)          |

</details>

### Controls reference

These are the default keys. Press `?` for help with the current screen and
focus. In a worker's message box, type `/` to browse commands; `Tab` inserts
the selection and `Escape` closes the list without losing your draft.

| Where                 | Input                                                                             | Action                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Navigation            | Shift+Down                                                                        | Open Fleet.                                                                                             |
| Navigation            | Shift+Up or Escape                                                                | Go back one screen or close the open menu.                                                              |
| Navigation            | Shift+Left / Shift+Right                                                          | Select the previous or next worker.                                                                     |
| Navigation            | Alt+Left / Alt+Right                                                              | Select an earlier or later assignment for this worker.                                                  |
| Fleet                 | Up / Down, Enter                                                                  | Open the running Herdr worker’s workspace, open a conversation or toggle a group.                       |
| Fleet                 | Left / Right                                                                      | Move between branches, dependency links and details. Right on a link shows that assignment in Fleet.    |
| Fleet                 | Backspace                                                                         | Retrace a jump to a linked assignment.                                                                  |
| Fleet                 | Click / double-click                                                              | Select or open an assignment, toggle a group or open a link.                                            |
| Fleet                 | `/`, then Enter / Escape / Ctrl+U                                                 | Search, then apply, cancel or clear the query.                                                          |
| Fleet                 | Tab                                                                               | Cycle through status filters.                                                                           |
| Fleet                 | `h` / `w`                                                                         | Show Finished / Queued; press the same key again to restore the previous view.                          |
| Fleet                 | `d` / `p`                                                                         | Expand or collapse details / preview changes for a worktree assignment.                                 |
| Fleet                 | `a` / `r`                                                                         | Open actions / browse project runs.                                                                     |
| Fleet or transcript   | PageUp / PageDown, Alt+PageUp / Alt+PageDown                                      | Scroll the focused pane. The mouse wheel scrolls the pane under the pointer.                            |
| Conversation          | Enter in message box                                                              | Send a message or run the typed slash command.                                                          |
| Conversation          | Tab                                                                               | Switch between the message box and transcript.                                                          |
| Conversation          | Ctrl+O / Ctrl+T                                                                   | Toggle tool output / thinking.                                                                          |
| Transcript            | `d` / `m`                                                                         | Expand details / load older messages.                                                                   |
| Fleet or conversation | Ctrl+X                                                                            | Request a stop immediately for this worker and its children, including queued work.                     |
| Fleet or transcript   | Ctrl+B / Ctrl+R                                                                   | Release a foreground wait / recover the original assignment. In the message box these are editing keys. |
| Fleet or conversation | Ctrl+L                                                                            | Refresh the selected source.                                                                            |
| Help                  | `?`                                                                               | Show help for the current view. In the message box, use it with an empty draft.                         |
| Message box           | `/worker <id> [assignment]`, `/assignment <number>`, `/latest`, `/fleet`, `/main` | Jump to a worker, assignment, Fleet or Pi.                                                              |
| Message box           | `/steer <text>`, `/follow-up <text>`, `/continue <text>`                          | Choose how to send your message.                                                                        |
| Message box           | `/stop-assignment`, `/stop`, `/stop-run`                                          | Stop the assignment or worker with descendants, or review the run stop before confirming.               |
| Message box           | `/inspect`, `/more`, `/scroll up\|down\|N`, `/queued`                             | Inspect details, load history, scroll or see queued work.                                               |
| Message box           | `/background`, `/refresh`, `/recover`, `/reconnect`                               | Release a wait, refresh the view, recover an assignment or reconnect.                                   |
| Message box           | `/replace <new-worker-id> <task>`                                                 | Start a replacement worker linked to this assignment.                                                   |
| Message box           | `/palette [name]`, `/help`                                                        | Choose a palette or open help.                                                                          |

## Workflows

A worker has a frozen definition, model, tools, grants and workspace. An assignment
is one task or follow-up in its conversation, identified by `{run, worker, assignment}`.
Use references returned by receipts for results, dependencies and patches.

### Parallel work and staged graphs

Send this batch to the coordinator's `pinata_run` tool:

```json
{
  "requestId": "parser-team/start",
  "command": {
    "kind": "launch",
    "workers": [
      {
        "id": "parser",
        "agent": "builder",
        "task": "Implement the agreed parser in src/parser.ts. Preserve unrelated edits."
      },
      {
        "id": "help",
        "agent": "builder",
        "task": "Update src/help.ts for the agreed parser interface."
      },
      {
        "agent": "reviewer",
        "after": ["parser", "help"],
        "task": "Review the parser and help changes. Report defects with source references."
      }
    ]
  }
}
```

Use `launch` for the first batch and each later batch. The reviewer above gets the
ID `reviewer` from its agent name. The two builders have distinct IDs so you can
address each one. Piñata validates the whole batch atomically,
including forward references and cycles. Rejected batches reserve no worker names.
[dynamic-shared.json](examples/recipes/dynamic-shared.json) is a runnable starting point.

`after` binds a worker ID to its latest accepted assignment when the dependent is
accepted. An explicit full reference selects an earlier assignment. Later follow-ups
do not retarget edges or reopen downstream work. Dependencies become ready when
exact predecessors end with confirmed cleanup; reported blockers or failed checks
do not create an acceptance gate.

For report pipelines, declare known stages together. Workers receive previews and
`pinata_dependency` to list/read complete frozen result JSON. Use the returned
`next` as the next `offset`. List offsets count entries; result offsets count UTF-16
code units. Previews show at most eight short summaries. Pages fit within 32 KiB
and retain artifact references without reading their contents. Use `context` for
explicitly quoted report text. Share files through the checkout or ordinary Git operations.

### Control a worker

| Action       | Use                                                                  |
| ------------ | -------------------------------------------------------------------- |
| `send`       | Steer pending work or start a follow-up after successful completion. |
| `steer`      | Send instructions to active or queued work.                          |
| `follow_up`  | Queue another assignment in the same conversation/workspace.         |
| `continue`   | Explicitly resume stopped/failed work with recoverable context.      |
| `cancel`     | Stop an assignment, worker or run; descendants default on.           |
| `background` | Release a foreground wait while work continues.                      |
| `capacity`   | Change active assignment capacity, including descendants.            |

To message the parser through `pinata_run`, supply its worker ID and your text.

```json
{
  "requestId": "parser-team/error-cases",
  "command": {
    "kind": "send",
    "worker": "parser",
    "text": "Add the agreed malformed-input case and report the checks you ran."
  }
}
```

A `send` receipt reports `messageAction` as `steer` or `follow_up` and names the exact
assignment. Use `follow_up` explicitly to queue a separate task while the worker is busy
or to supply dependencies with `after`. Follow-ups run in order and preserve earlier results.

Capacity defaults to unbounded. Set `execution.maxConcurrent` to a positive integer
to queue ready work; `null` removes the limit. Lowering it leaves active work running.
Aborting a wait releases the caller without cancelling workers.

An accepted cancellation receipt confirms the request. To wait for the results,
call `pinata_wait` with the exact `targets`. Check `execution.cleanup` on each
result. Cancellation retains partial output. A queued assignment can settle
before or after a running worker records a checkpoint. Replay follows journal
order.

Durable acceptance, backend transport and worker consumption are separate
observations. After a lost reply, inspect the original receipt before retrying
with the same request ID and payload. Changed payloads under accepted IDs conflict.

### Build Relay

Relay parses JSONL service events, summarizes them and renders a Markdown report.
The example exercises parallel modules and dependent integration:

```text
scout -> parser -----+
      -> summarizer -+-> CLI integration -> reviewer
      -> renderer ---+
```

Create a disposable checkout; setup refuses an existing destination:

```sh
node examples/relay/setup.mjs /tmp/relay-exercise
cd /tmp/relay-exercise
```

Read `REQUIREMENTS.md` and open the new directory in Pi. Setup runs offline.
Submitting `fleet.json` spends tokens. It uses your selected Pi model by default.
To split work across models, edit the copied [multi-model example](examples/relay/multi-model.example.json)
and use its contents as `command.config` in `fleet.json`.

Ask the coordinator to submit the request with `pinata_run`, inspect the
results and correct failures through follow-ups. The starter stubs fail the
independent verifier until the implementation is ready. Check the work with

```sh
node --test
node verify.mjs
git diff
```

One scout maps interfaces, three builders implement modules, a CLI builder integrates
those exact assignments, and a reviewer reports findings. These are example choices.
The coordinator chooses checks and follow-ups. Preserve the independent expected
report and verifier while repairing implementation. Shared work needs no apply step;
Piñata does not automatically commit it.

## Workspaces

In Fleet, press `p` on a worktree result to see the file list and highlighted
diff against its frozen base. Check for a truncation notice. Inspect the
complete changes in Git before applying. Later edits can change this preview.
An application receipt describes the operation at the time it ran. A legacy
snapshot lists retained changes. Use `PageUp` and `PageDown` to read the
evidence and `Escape` to go back.

| Mode       | Behavior                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------- |
| `shared`   | Work in the authorized checkout, including non-Git projects. Edits are immediately visible. |
| `worktree` | Start from a frozen Git base and explicitly apply the worktree's current files.             |

Tool access and workspace mode are independent. Workers retain conversations,
results and cleanup evidence without per-assignment file snapshots or completion
commits. Shared edits are already in the checkout. The coordinator owns testing,
review and integration; it can apply work within the user's authorization without
asking for a separate approval each time.

In a shared checkout, give workers separate areas when possible and have them report
overlaps to the coordinator. Use `after` when one assignment needs another's edits.
Workers should reread files before editing and preserve changes they did not make.
The coordinator resolves overlapping changes and chooses when to run checks or commit.
Piñata does not register writers or lock project files.

New worktrees include dirty starting content by default. Set
`includeUncommitted: false` to start from committed content. In one coordinator
command, consecutive worktree workers without inherited context start from one
frozen base. Each gets its own directory. A new command captures the source
again. Follow-ups keep the worktree. To change modes, start a new worker.
Results expose `worktree.path` and `worktree.base` for inspection with Git.
The worktree remains available after failure or cancellation. Its files are mutable:
an old assignment reference does not preserve an old version. Use Git commits or
patches when a workflow needs named versions or transfers between worktrees.

### Dependencies and setup

Use `after` for assignment ordering and the dependency tool or quoted `context` for
reports. Use shared files or coordinator-selected Git operations to transfer code.

The source checkout's `.worktreeinclude` selects ignored local regular files, such as
`.env.local` or `local/**`. Piñata freezes their identities at acceptance and copies
them during initial preparation. Changed sources, links and unsafe paths are refused
or recorded as omitted; existing destination files and follow-up edits are preserved.
Included contents are excluded from application even if ignore rules change.
Limits are 1,000 files and 16 MiB per file. Use setup for dependencies.

Setup runs only in writable isolated work. `setup: false` disables it; a string
selects a shell command; omission can detect a root lockfile and package manager.
Shell capability is required. Detected setup without that grant is skipped with a
reason; an explicit command is rejected. `passEnv` selects safe environment names;
values are supplied at execution and are not serialized. Success is retained for
the relevant worker and input identity. Failed setup preserves partial edits; inspect
uncertain interrupted setup before deciding to run it again.

### Apply isolated work

Submit the command in [isolated-follow-up.json](examples/recipes/isolated-follow-up.json)
with `pinata_run`. Inspect its exact result with `pinata_status` and use the returned
`worktree.path` and `worktree.base`:

```sh
git -C WORKTREE_PATH diff BASE_COMMIT
git -C WORKTREE_PATH status --short
```

Send corrections with `pinata_run` using `send`, wait for that receipt's exact
assignments, and call `pinata_integrate` with the latest stopped `ref` and destination.
Embedded hosts use the same `send` and `apply` commands.

Apply selects the current files, including untracked files, using the worker's
latest stopped assignment reference. It does not select that assignment's past
output. Inspect the accepted `operationId` and its outcome. Later applications
deliver the delta from the last applied Git tree, even within the same assignment.
Retry the same request ID to retrieve the original operation; use a new ID to
select newer edits. Apply preserves HEAD and the index.

Before applying, arrange a handoff: let affected workers finish or cancel them and
confirm cleanup, then keep the source worktree and affected destination files still
until apply returns. Coordinate other sessions and editors too. Piñata checks the
selected worker's stopped assignment, but does not track other checkout writers.

Apply checks paths, objects, destination identity and expected content. Conflicting
edits are reported for the coordinator to resolve; apply does not merge them. These
checks can detect changes, but cannot prevent concurrent edits. A small lock in
`.pinata/applications/lock/` serializes apply, rollback and recovery against the same
application journal. It does not block workers or editors.

Each application journals before and after blobs and cursor meaning. `rollback` reverses
only matching destination content; later edits conflict. `reconcile` selects the
retained operation and owner epoch. Application blobs and helper evidence live in
the destination's `.pinata/applications/artifacts`, so later runs can verify and
recover earlier operations. Older journals copy missing blobs from the attached
run when read. Reopen the originating run first if a legacy blob is unavailable;
do not delete its artifacts. Preserve journals, worktrees and artifacts until the
outcome is understood. See [recovery](#recovery).

## Recovery

In Fleet or the transcript, press `Ctrl+R` to check the **original attempt**.
In the message box use `/recover`. Read the status and reason, then scroll
for the attempt ID and evidence. Follow active or reattached work in Fleet.
Wait for finalization and cleanup. If recovery is unavailable, inspect the
saved result. If it’s uncertain, establish ownership and cleanup first.

After confirmed cleanup, `/continue <text>` starts a **new assignment** with
recoverable context. Without a usable checkpoint, `/replace <new-id> <task>`
creates a **new worker** linked to the original assignment.

Start with `pinata status RUN_DIRECTORY --json`, then inspect exact assignments with
`pinata result RUN_DIRECTORY WORKER ASSIGNMENT` and
`pinata conversation RUN_DIRECTORY WORKER ASSIGNMENT`. These commands read saved
data without an owning runtime. Inspect current worktree files with Git; use
`pinata changes` for legacy snapshots. Shared files, worktrees and previously
captured snapshots remain inspectable after failure or cancellation.

Large conversations use immutable chunks and flat manifests that share unchanged
prefixes. Restoration preserves exact Pi JSONL bytes and branch identities. Native
session files and old artifacts remain available. Fresh first pages validate the whole
conversation; continuation pages verify the chunks they read, including after cache
eviction. Engine state checkpoints remain optional projections: recovery verifies
journal evidence and recomputes their prefix state before using them.

| Situation                   | Action                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Lost integration connection | Rediscover the Pi session/run through RPC `ping`, then query retained state.                                                   |
| Uncertain mutation reply    | Query original `requestId`, then retry the same payload/ID if appropriate.                                                     |
| Uncertain mentioned input   | Use displayed `/pinata-retry` in original session/run.                                                                         |
| Host died                   | Reconcile any retained run owner as described below, then resume the Pi session or use `openHost({directory: RUN_DIRECTORY})`. |
| Stopped work has context    | Submit canonical `continue` through `pinata_run`, RPC or the host; otherwise create a replacement with origin/context.         |
| Interrupted application     | Query the operation and reconcile journal/owner first.                                                                         |
| Rollback conflicts          | Preserve later edits and resolve explicitly.                                                                                   |

On the owning runtime, use `pinata_recover`, RPC `recover`, or
`host.runtime.recover({targets}, host.caller)` with exact assignment references.
Recovery returns `reattached`, `finalizing`, `active`, `unavailable` or `uncertain`.
It never automatically launches a replacement. Missing sessions remain explicit errors.

Checksum-verified mention envelopes sync to `RUN_DIRECTORY/mention-inputs/` before
dispatch, even if Pi never saved its first custom-only session. Direct Pi retry
still requires the original session binding. If lost, inspect the retained envelope
and use explicit canonical request recovery; do not infer a new action from text.

Owner claims have exact identities and epochs and never expire by age. Reconciliation
needs current proof the selected owner is inactive. Live, remote or uncertain owners
stay blocked for their matching host. Preserve before and after blobs, journals, worktrees
and cleanup receipts. Deleting ownership files or resetting the checkout discards
recovery evidence.

For an abandoned run claim, use the [storage recovery API](engine/storage/index.ts)
from a matching source checkout; it is not a package export or CLI command. Read
the claim with `readOwner(directory)` and inspect its host, PID and token. Call
`reconcileStore({directory, expectedOwnerToken: owner.token, reason})` with that
inspected identity and a reason describing the recovery. It checks owner liveness
and retains evidence before releasing the claim. A torn journal tail requires
explicit `isolateTornTail: true` after inspection. An interrupted reconciliation
keeps its fence for manual inspection. Once reconciliation succeeds, reopen the
run and inspect recovery results through the owning runtime.

If `.pinata/checkout-gate/exclusive.json` blocks an application, finish the
pending application or helper cleanup with the version that created it.

The application lock retains an interrupted operation until explicit reconciliation.
Unconfirmed application helper cleanup blocks further handoffs, while ordinary
workers remain available. On Linux, an owner from a different recorded boot is
inactive even if its PID has been reused; a live PID from the same boot stays blocked.

## Trust boundaries

The host binds caller identity, workspace roots, tools and grants. Model requests,
definitions, skills, memory and output are data validated within those bindings.
They cannot replace their caller, select a root token or broaden authority.

Worktrees isolate patches. Shell tools and custom extensions execute with the host account's
operating-system permissions. Use an external sandbox for untrusted code. Run claims
and application locks coordinate cooperating processes; they do not stop other tools
from editing files. Shared edits and worktree handoff are the coordinator's responsibility.

Durable recording, transport delivery, consumption, execution, worker assessments,
reported checks, coordinator acceptance, application and oracle correctness remain
distinct. Piñata imposes no automatic reviewer, mandatory ownership allocation,
production token or time budget, or verification-dependent access to completed work.

Durability assumes local atomic create and link operations and file fsync. POSIX
directory fsync is exercised; equivalent Windows directory durability, machine
power loss and network filesystems are outside demonstrated coverage. Torn or corrupt
records and ambiguous effects require explicit inspection and reconciliation.

## Custom agents

| Shipped agent | Tools                                | Purpose                                                 |
| ------------- | ------------------------------------ | ------------------------------------------------------- |
| `scout`       | `read`, `grep`, `find`, `ls`         | Trace code, data flow and risks.                        |
| `builder`     | `read`, `write`, `edit`, `bash`      | Implement a concrete task and report actual checks.     |
| `reviewer`    | `read`, `grep`, `find`, `ls`, `bash` | Find defects and missing evidence in a supplied change. |

The reviewer requests write access because shell execution requires it. Its
instructions leave source files and commits untouched; this is a behavioral
instruction, and shell access can mutate files. The coordinator chooses checks and
decides acceptance.

### Define your first agent

Save a specialist as `.pi/pinata/agents/api-scout.md`:

```markdown
---
schemaVersion: 1
name: api-scout
handoffDescription: Map API behavior and compatibility risks.
tools: [read, grep, find, ls]
pinata:
  access: read
  color: accent.cyan
---

Trace the assigned API from callers to implementation and tests. Return source
references, compatibility concerns and unresolved questions. Do not edit files.
```

Validate with `pinata agents show api-scout --workspace . --json`, then use
`@api-scout Trace authentication errors` in Pi or `"agent": "api-scout"` in a worker command.

### Discovery and fields

Definitions resolve from lowest to highest precedence:

1. Packaged `agents/`.
2. `<Pi agent directory>/pinata/agents/`, normally `~/.pi/agent/pinata/agents/`.
3. Project `.pi/pinata/agents/`.

Repeatable `--definitions <directory>` replaces the list in supplied order. Invalid
selected overrides fail with path and field errors. Names match filenames and contain
a lowercase letter followed by up to 31 lowercase letters, digits or hyphens.
`agents list|show <name>|validate --json` returns source paths and digests.

| Field                            | Type/default and meaning                                                 |
| -------------------------------- | ------------------------------------------------------------------------ |
| `schemaVersion`                  | Required `1` in Markdown.                                                |
| `name`, `handoffDescription`     | Stable handle and discovery description.                                 |
| Markdown body                    | Instructions; project instructions are discovered each assignment.       |
| `model`                          | Optional exact `provider/id`.                                            |
| `modelSettings.reasoning.effort` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.               |
| `tools`                          | Default `[]`; named tools checked against host grants/classifications.   |
| `handoffs`                       | Default `[]`; allowed child definition names.                            |
| `outputType`                     | Registered schema name, or a Zod schema in trusted TypeScript.           |
| `pinata.access`                  | `read` by default; `write` requires a grant.                             |
| `pinata.workspace`               | Default `shared`; explicit declaration overrides run workspace config.   |
| `pinata.skills`                  | Default `[]`; files/directories relative to the definition source.       |
| `pinata.fallbacks`               | Default `[]`; up to five model candidates.                               |
| `pinata.color`                   | `accent.blue/cyan/green/yellow/orange/red/pink/purple` or six-digit hex. |
| `pinata.inheritContext`          | Default `none`; `parent` requests a filtered checkpoint.                 |
| `pinata.memory`                  | Default `{ "scope": "none", "access": "read" }`.                         |
| `pinata.delegation.maxDepth`     | Default `0`; requires handoffs and a scoped host grant.                  |

Acceptance freezes the definition, model, grants, tool providers, skills and workspace
plan. A new worker adopts edited frozen resources; follow-ups preserve the accepted
worker. Project `AGENTS.md` discovery refreshes each assignment, including new or
renamed files in non-Git projects.

Only explicitly selected skills load. Piñata freezes source and resources and materializes
those bytes for execution. Skills cannot broaden tools or grants. Custom extension
providers are trusted host code; their frozen source identity is checked before load.
`pinata agents validate` also checks selected skill files and resources without
opening a runtime or making model calls. Missing skills report the resolved path
and `pinata.skills` field. Validation does not establish model or tool availability.

### Typed definitions and reports

For a typed report, export an `agents` array from an explicit bootstrap module:

```ts
import { defineAgent } from "pi-pinata";
import { z } from "zod";

export const agents = [
  defineAgent({
    name: "api-auditor",
    handoffDescription: "Map API compatibility risks.",
    instructions: "Inspect the requested API and report concrete findings.",
    tools: ["read", "grep", "find", "ls"],
    outputType: z.strictObject({
      files: z.array(z.string()),
      risks: z.array(z.string()),
    }),
  }),
];
```

```sh
pinata agents show api-auditor --bootstrap ./pinata-agents.ts --json
pinata agents list --bootstrap ./pinata-agents.ts
```

`defineAgent` defaults `schemaVersion` to 1. Typed and Markdown definitions cannot
share a name. The optional `submit_result` worker tool submits a final report and
ends the assignment on success. Use it only when ready to finish, never for
progress updates. Later tool calls in the same batch are blocked, and queued
input does not continue a reported assignment. The coordinator can start an
explicit follow-up. It accepts:

```json
{
  "summary": "Traced authentication errors.",
  "data": { "files": ["src/auth.ts"], "risks": ["Missing expiry test"] },
  "assessment": {
    "findings": ["Expiry behavior has no regression test."],
    "claimedChecks": [],
    "blockers": []
  }
}
```

`outputType` validates `data`. Zod refinements, including asynchronous refinements,
run in the original trusted validator. Discovery exposes input JSON Schema, which
cannot recreate callbacks. Transforms and non-JSON types are rejected. Failed optional
reports remain as reporting errors; ordinary final text remains valid output.

If the model hits its output limit on its final response before submitting a
report, the assignment fails with `execution.outputTruncated: true`. The result
summary keeps the text the model returned, even if it ends mid-sentence. The
fleet and coordinator show why the response stopped. Usage and cleanup are
recorded separately.

Workers freeze the selected bootstrap path, source bytes, digest and schema descriptor.
Missing or changed bootstraps fail before execution. Editing an already loaded module
requires a fresh host process and worker. Only host code or explicit `--bootstrap`
can select executable definitions.

### Worker messages

Workers can use `pinata_message` for progress, findings and questions while they
continue working:

```json
{
  "messageId": "registry-ready",
  "to": "coordinator",
  "text": "The initial registry is ready; discovery is continuing."
}
```

Omit `to` to address the worker's original parent assignment, or the coordinator
for a root worker. Use `"coordinator"` explicitly to reach the primary agent, or
`{"worker":"builder"}` to address another active or queued worker in the same run.
Add `assignment` to select an exact assignment. Stopped or canceled recipients
reject new messages; a message never starts or resumes an assignment.

The host supplies the sender identity. The receipt confirms durable recording;
delivery and consumption remain separate observations. Reusing `messageId` with
the same input returns the original receipt; changing its content rejects the
retry. Messages arrive as attributed worker data and grant no command authority.
Pi displays coordinator messages and includes them in its next provider request
without starting an extra coordinator turn. Peer messages use the existing input
queue, including its consumption checkpoints. Concurrent completion or cancellation
can leave a recorded message unread.

Read retained messages with `pinata_status` and
`{"query":{"kind":"messages","since":0}}`. The returned `cursor` is the next
`since` value; an optional `worker` filter selects messages sent or received by that
worker. The query also works through extension RPC, the CLI and saved-run viewer.

#### Ask the coordinator for a decision

When a worker needs a decision, it calls `pinata_message` with a stable message ID
and a question. A decision goes to the main coordinator, including from nested workers.

```json
{
  "messageId": "parser-policy",
  "decision": "wait",
  "text": "Should malformed lines be skipped?"
}
```

With `"wait"`, the worker keeps its assignment and capacity slot. The tool returns
the coordinator’s text in `answer`. Other workers keep running. A worker with
independent work can use `"continue"` to return immediately and receive the answer
as steering on the same assignment while it is active.

The coordinator calls `pinata_wait` with `includeDecisions: true` and the exact
`targets` from its launch receipt, or a list of `workers`. The wait returns
`decision_requested` with outstanding questions from those assignments or their delegated
children at any depth, including questions recorded before the wait began. Ordinary progress messages do not end the
wait. A decision request never starts an idle coordinator turn. Use a decision-aware
wait when a worker might block for an answer.

Pass one or more returned `decisionId` values to `pinata_answer`, then wait again:

```json
{
  "requestId": "answer-parser-policy",
  "answers": [
    {
      "decisionId": "<returned decisionId>",
      "text": "Skip malformed lines and count them."
    }
  ]
}
```

The runtime records the whole answer batch together. A repeated, stale or unknown
decision ID rejects the batch. After an uncertain reply, retry the same request ID
and payload. An answer stays bound to the assignment that asked the question.
The `messages` query includes the recorded answer. Its `since` cursor returns a
question again when the coordinator answers it.

## Configuration

Use `pinata config explain` to see which local file supplied each setting.
Use `pinata doctor` to check prerequisites before launching a worker.

Layers resolve from personal `<Pi agent directory>/pinata.json`, project
`.pi/pinata.json`, then run config. Omitted fields preserve lower layers. `models`,
`fallbacks` and `toolProviders` merge by entry; other supplied fields replace the
corresponding field. Worker overrides resolve into frozen launch data.

```json
{
  "schemaVersion": 1,
  "workspace": "shared",
  "backend": "in-process",
  "mode": "observe",
  "models": {
    "builder": { "provider": "provider", "id": "model", "thinking": "high" }
  },
  "execution": { "maxConcurrent": 4 },
  "ui": { "palette": "catppuccin-mocha", "motion": "reduced", "keys": {} }
}
```

| Field                                | Default/behavior                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| `schemaVersion`                      | `1`.                                                                                     |
| `workspace`                          | `shared`; optional `worktree`.                                                           |
| `backend`                            | `in-process`; optional `process`, `herdr-pi`.                                            |
| `models`                             | `{}`; per-agent model objects and optional `default`.                                    |
| `fallbacks`                          | `{}`; per-agent/default lists of up to five available-model candidates.                  |
| `execution.maxConcurrent`            | `null` (unbounded), or a positive active-assignment limit.                               |
| `mode`                               | `lean`; `observe` adds activity excerpts.                                                |
| `toolProviders`                      | `{}`; named `{extension, tools}` providers.                                              |
| `webExtension`                       | Optional provider for `web_enable`, `web_search`, `fetch_content`, `get_search_content`. |
| `passEnv`                            | `[]`; safe setup environment names, with values excluded from evidence.                  |
| `setup`                              | Omitted: detect root locked dependencies; `false`: disable; string: explicit command.    |
| `worktreeRoot`                       | Optional host worktree location.                                                         |
| `codemode`                           | `true`; Pi coding wrapper with underlying capability checks.                             |
| `includeUncommitted`                 | `true`; include dirty content in a new isolated base.                                    |
| `ui.palette`, `ui.motion`, `ui.keys` | `inherit`, `full`, `{}`.                                                                 |

Key actions are `openFleet`, `parentScreen`, `previousWorker`, `nextWorker`,
`previousAssignment`, `nextAssignment`, `stop`,
`background`, `recover`, `refresh`, `scrollUp` and `scrollDown`. Invalid/reserved or
duplicate bindings fail explicitly; screen help reflects configured bindings.

Built-in `read`, `grep`, `find`, `ls` have read access. `write`, `edit`, `bash` and
`powershell` need write access. Custom providers default to write classification
unless host code classifies them otherwise; known web-provider tools are read-oriented.
Requests must fit the frozen tool list and grant. Loader and control environment names such
as `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES` and `PINATA_*` are refused
in `passEnv`.

### How Piñata picks a model

The coordinator can specify `provider`, `id` and `thinking` in a worker request’s
`model` object. If you omit `model`, Piñata uses the first setting that applies.

1. `models.<agent>` in the run's merged configuration, such as `models.scout`.
2. The agent definition's `model` and reasoning effort (default `off`).
3. `models.default`.
4. The coordinator's model for a top-level worker, or the immediate parent's
   frozen model for a nested worker. Inheritance includes the thinking level.

For example, a lead using a different model from the coordinator still launches
scouts with `models.scout` when that entry exists. A [nested parent](#nested-delegation)
needs a separate host grant to override this choice.

If the selected model is unavailable, Piñata checks the configured fallback list
before launch. It uses `fallbacks.<agent>` if present, otherwise the definition's
nonempty list, then `fallbacks.default`. An empty per-agent list disables fallbacks.
Discovery alone cannot confirm availability. An execution failure never triggers
an automatic rerun on a different model.

Press `d` in Fleet or run `pinata status --latest --human` to see the provider,
model ID, thinking level and source, such as `project models.scout`. If the latest
attempt reports a different model or thinking level, it appears under `Observed`.
In JSON, check the worker's `model` and `modelSource`. Older runs may lack the source.

### Host grants

Authority comes from the host, separately from project config and model requests. The
default host grants ordinary read/write tools and both workspace modes. Inheritance,
memory and delegation default off.

In Pi, `/pinata-grants <json>` followed by `/pinata-new` selects grants for a new run.
Personal `<Pi agent directory>/pinata/grants.json` supplies persistent grants across
workspaces; command and integration grants take precedence. Invalid personal grants fail
with their path. Accepted workers keep their grants.

Headless hosts use `--grants <file>`; integrations use `HostOptions.grants`. Inspect
`pinata.grants.v1` before editing it. The [grant recipe](examples/recipes/grants.json)
contains every required field. Project config, skills, reports and memory cannot
grant authority.

## Context and memory

`pinata.inheritContext: parent` requests a filtered parent conversation. It requires
a host grant, supporting backend and available checkpoint. Pi can supply the current
parent branch; an independent headless host without parent context reports unavailable.
Piñata retains supported messages, complete tool pairs and compaction provenance,
excluding host controls and incomplete pairs. Import does not replay tools. Use task
text or `context` for explicit quoted background.

| Memory scope    | Use                                               |
| --------------- | ------------------------------------------------- |
| `none`          | Default; no memory tools.                         |
| `worker`        | Retained notes for one worker.                    |
| `project-agent` | Notes for one agent within one canonical project. |

The host must grant the same scope and requested access. There is no cross-project
global profile. `pinata_memory_read` returns a revision; edit/clear requires that
revision. Concurrent writes conflict: read, merge and retry. Clear records an empty
revision while preserving history. Model-written notes remain subordinate to current
instructions and grants.

Pi provides direct controls without a model turn:

```text
/pinata-memory inspect scout
/pinata-memory edit scout {"expectedRevision":0,"text":"Retained notes","data":{"checked":true}}
/pinata-memory clear scout 1
```

Use the inspected revision. Inspection reports scope, value and provenance; edit replaces
the value, with optional `data`. These controls use the accepted worker's scope and
write grant, accept no path override and preserve a newer editor draft.

## Nested delegation

Enable nesting when a worker should divide a workstream and synthesize its children.
Independent tasks can remain siblings. Child ancestry comes only from the bound
`pinata_children` tool; `after`, names and origins do not establish parentage.

The [delegator definition](examples/agents/delegator.md),
[fleet command](examples/recipes/authorized-nested.json) and
[grants](examples/recipes/grants.json) form a complete opt-in example. In Pi, copy
the definition to `.pi/pinata/agents/delegator.md`, paste the grant JSON into
`/pinata-grants`, then use `/pinata-new`. For persistent personal setup, use
`<Pi agent directory>/pinata/agents/` and `pinata/grants.json`.

Submit `authorized-nested.json` through an embedded host with the example definition
directories and grants, or use its command in `pinata_run` after configuring Pi.

The parent needs positive depth and allowed `handoffs`. The host grant must permit
depth, child definitions, tools and workspaces, and the backend must support nesting.
`pinata_agents` reports effective `delegation.enabled` and each parent's usable scope
or disabled reason. Plan from that discovery. Model config alone does not create an
agent or enable delegation.

Children use their definitions within the parent's ceiling. Read-only parents cannot
grant write access. Child tools control only descendants and never receive a root
source or supervisor credentials. IDs share the run namespace; prefix them by workstream and
batch independent children in one add call.

By default, `pinata_children` omits the `model` field. To let parents choose from
specific models, set `delegation.models` in the [host grant](#host-grants).
Replace the `delegation` object in the example grant with the following, using
a provider and model ID available in your environment.

```json
{
  "maxDepth": 1,
  "agents": ["builder"],
  "tools": ["read", "write", "edit", "bash"],
  "workspaces": ["shared"],
  "models": [{ "provider": "provider", "id": "model", "thinking": "low" }]
}
```

`pinata_agents` lists these choices for enabled parents. An override must match
all three fields of one entry. Piñata rejects the whole batch if a parent requests
a choice outside the list. Only listed fallbacks qualify for an explicit override.
Omitting `model` keeps [normal model selection](#how-piñata-picks-a-model), even
if the configured model is outside the list.

Descendants share root assignment capacity. A waiting parent occupies a slot. At
capacity one, `pinata_child_wait` returns `capacity_blocked`: finish the parent with
child references, let children settle, then have the coordinator follow up with that
same parent and exact `after` references for synthesis. `dependency_blocked` also
requires ending the parent. Polling cannot free its slot. Normal parent completion
leaves accepted children running; cancellation includes descendants by default.
Completion notices do not automatically start another parent turn. The
[shipped nested instructions](skills/subagents/nested.md) contain exact patterns.

## External triggers

Coordinators and integrations decide when to submit work. An external timer can
call an embedded host or an extension adapter using canonical commands and durable
request IDs. Piñata dispatches accepted assignments as dependencies and capacity
allow. Use an external timer for recurring work.

## Backends and lifetimes

| Backend      | Execution                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| `in-process` | Pi sessions in the host. Default; avoids worker process startup and releases idle sessions after persistence. |
| `process`    | The same Pi adapter in a supervised Node worker with durable transport and original-attempt reattachment.     |
| `herdr-pi`   | An interactive Pi worker in the root pane of a new workspace in your running Herdr session.                   |

Backends share the frozen contract for tools, context, skills, memory, continuation
and workspaces. Unsupported capabilities fail before launch. Missing Herdr does not
switch the request to another backend.

Herdr workspaces open in the background. Open a worker’s workspace to see its
conversation and type directly into Pi while it works. You can also steer the
same session from the coordinator. After Piñata saves the result, it closes the
worker pane and leaves any panes you added open.

New `process` and `herdr-pi` workers default to `surviving`. If the coordinator
crashes, these workers can keep running and the next coordinator can reattach to
the same attempt. Set `lifetime: "attached"` on a worker to stop it when its host
exits. In-process workers always run attached. Explicit shutdown stops workers
of either lifetime.

Payload exit does not establish descendant cleanup or complete output. The POSIX
supervisor controls its owned group through a live nonce-bound authenticated channel.
Windows uses a creation-time Job Object. Stopped receipts require matching ownership
and termination evidence. Missing, escaped or ambiguous activity stays unconfirmed;
inspect and recover it before continuing that worker or handing off its files.
Process output drains and synchronizes separately from payload exit. Each tiny
streaming chunk incurs durable transport work, which can affect completion latency.

## Headless operation

Programs own fleets through [host API](#open-a-host). Submit canonical commands,
wait for exact assignments, retrieve results and close the host in `finally`.
[embedded-host.ts](examples/integrations/embedded-host.ts) shows this lifecycle.

The CLI discovers schemas and definitions and reads retained runs directly:

```sh
pinata demo
pinata view RUN_DIRECTORY
pinata status RUN_DIRECTORY --json
pinata result RUN_DIRECTORY map 1 --json
```

Git projects use a store under the common Git directory; non-Git projects use
`.pinata/runs`. `openHost({directory})` selects a run store. Canonical workspace
identity handles aliases consistently. Saved views never claim ownership or control
workers. Recovery and patch application require Pi or an embedded owning host.

## Tools

Pi supplies tool schemas automatically. Start with `pinata_agents` for definitions
and effective capabilities. Inspect installed contracts with `pinata tools --json`
or `pinata schema <name> --json`. For an offline reference, the [JSON catalog](docs/reference/catalog.json)
collects schemas, tool inputs and outputs, command and event names, and CLI help in one file.

| Coordinator tool   | Input/purpose                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `pinata_run`       | `command`, optional `requestId`; launch, send, continue, capacity, background and explicit create/add/follow_up. |
| `pinata_steer`     | `worker`, `messageId`, `text`, optional `requestId`.                                                             |
| `pinata_cancel`    | `scope`, applicable `worker`/`assignment`, optional `descendants`, `requestId`.                                  |
| `pinata_answer`    | `answers` with decision IDs and text, optional `requestId`.                                                      |
| `pinata_wait`      | Optional `workers` or exact `targets`, `next` and `includeDecisions`.                                            |
| `pinata_status`    | Canonical `query`, default status.                                                                               |
| `pinata_agents`    | Discover definitions, model defaults and effective grants.                                                       |
| `pinata_integrate` | Exact `ref`, `destination`, optional `requestId`; observe its application operation.                             |
| `pinata_rollback`  | `operation`, `destination`, optional `requestId`.                                                                |
| `pinata_recover`   | Optional exact `targets`; inspect/reattach original attempts.                                                    |
| `pinata_page`      | `cursor` returned from a paged tool reply.                                                                       |

| Worker tool                                 | Availability                                                                           |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| `submit_result`                             | Optional final report; ends the assignment on success. `outputType` can refine `data`. |
| `pinata_message`                            | Send to the coordinator, parent or a pending peer without ending the assignment.       |
| `pinata_dependency`                         | Exact frozen dependency results only.                                                  |
| `pinata_children`                           | Explicit scoped delegation grant.                                                      |
| `pinata_child_status`, `pinata_child_wait`  | Same grant; descendants only.                                                          |
| `pinata_page`                               | Previously exposed child-tool output in this worker session.                           |
| `pinata_memory_read`                        | Granted worker/project-agent memory.                                                   |
| `pinata_memory_edit`, `pinata_memory_clear` | Scoped memory write grant and expected revision.                                       |

Coordinator `details` retain `pinata.surface-reply.v1`; `pinata_page` returns
`pinata.tool-page-reply.v1`. Model content fits within 32 KiB. Larger replies return
immutable UTF-8 JSON fragments with offsets, digest and `nextCursor`. Pass it as
`cursor` to `pinata_page` and concatenate `text` in offset order. Details, CLI JSON
and immutable evidence retain the full value. Cursors expire with the host and
cannot address arbitrary files or artifacts. After reconnect, re-query the read or
original receipt for fresh pages.

### Commands and queries

Envelopes contain `requestId`, optional `expectedRevision` and `command`. Accepted
receipts name the revision, exact assignments, messages and any application operation.
Stale expected revisions reject. Stable IDs make acceptance retries idempotent;
they do not promise exactly-once arbitrary external tool effects.

| Command                  | Behavior                                                                      |
| ------------------------ | ----------------------------------------------------------------------------- |
| `launch`                 | Start or extend a run with a worker batch. The first launch accepts `config`. |
| `send`                   | Message a worker by ID with `text` and an optional `messageId`.               |
| `create`, `add`          | Atomically accept worker batches; `create` can include config.                |
| `follow_up`              | Queue with `worker`, `messageId`, `text`, optional `after`.                   |
| `steer`, `continue`      | Address a worker with message ID/text.                                        |
| `answer_decisions`       | Answer one or more open requests on their original assignments.               |
| `cancel`                 | Assignment/worker/run scope; descendants default on.                          |
| `background`, `capacity` | Release a wait or select positive/null `maxConcurrent`.                       |
| `apply`                  | Apply current worktree files after coordinator handoff; check conflicts.      |
| `rollback`, `reconcile`  | Recover a selected journaled application.                                     |

Worker requests require `agent` and `task`. The optional `id` defaults to `agent`.
Other options include `origin`, `messageId`,
`after`, `workspace`, `model`, `backend`, `lifetime`, `context`, `inheritContext`,
`memory`, `delegation`. `origin` identifies an earlier
assignment in the same run. It copies no context or files and adds no dependency;
supply these explicitly when replacing work.

Queries: `status`, `messages`, `config`, `receipt`, `result`, `events`, `schemas`,
`definitions`, `conversation`, `conversation_preview`, `changes`, `application`,
`wait`. Result, conversation, preview and changes select `ref`; receipt selects
`requestId`; application selects `operationId`. Conversation
paging uses returned `cursor`; events and messages use `since`. Messages can filter
by `worker`. Unnamed model-facing schema
discovery returns an index. Request a named schema or tool for its fields.

`conversation_preview` returns up to 4,096 code points of assistant text, with its
source and completeness. It searches at most 512 recent entries within 2 MiB of
retained evidence. A checkpoint fallback reports its source without attributing
whole-worker history to the selected assignment. Full conversation queries retain
their complete evidence checks.

### Errors and versions

| Domain error          | Meaning                                                     |
| --------------------- | ----------------------------------------------------------- |
| `invalid_input`       | Malformed/rejected fields.                                  |
| `dependency_missing`  | Unavailable assignment reference.                           |
| `capability_denied`   | Request exceeds authority.                                  |
| `unsupported`         | Selected host/backend/resource lacks capability.            |
| `conflict`            | Stale revision, changed accepted payload, state or content. |
| `owner_unconfirmed`   | Ownership/cleanup cannot be established.                    |
| `context_unavailable` | Retained conversation/resource cannot be restored.          |
| `commit_unknown`      | Durable write outcome is uncertain; inspect the receipt.    |

Surface errors also include `internal_error`, `protocol_version`, `unauthenticated`,
`transport_closed`, `transport_limit`, with an optional field where useful.

Named schemas use `v1`. Package releases and data versions are independent;
the runtime rejects unknown data versions.
JSON Schema describes shape. Canonical validation also checks grants, graph
references, resource identity and journal consistency. Pi may coerce scalar tool
input before validation; CLI and extension RPC do not.

## CLI reference

Run `pinata help` for installed syntax. To inspect another project, add
`--workspace PATH` to `runs`, `status --latest` or `view --latest`.
Use the directory printed by `runs` wherever you see `RUN_DIR`.

```sh
pinata demo --palette rose-pine-dawn
pinata runs --workspace .
pinata status --latest --human
pinata view --latest --workspace .
pinata view RUN_DIR --palette pinata
pinata status RUN_DIR --json
pinata logs RUN_DIR --since 5 --human
pinata result RUN_DIR scout 1 --human
pinata conversation RUN_DIR scout 1 --human
pinata changes RUN_DIR builder --human
pinata query RUN_DIR query.json --json
```

`runs` checks each manifest. A saved manifest needs a creation time.
`--latest` also reads the journal and chooses the newest readable project
run by creation time. Ties sort by run ID and then directory. The CLI reports
the selected run and skipped directories on stderr. Inspection never takes
ownership. Specify a directory or `--latest`, not both.

Omit the assignment number to read that worker’s latest assignment.
`conversation` accepts `--cursor`, but cursors belong to the source that
issued them. Use `pinata view RUN_DIR` to page through a long transcript
in one session. Use `changes` for retained snapshots and
Git for current files. `query` accepts a [canonical query](#commands-and-queries)
from a file or `-` for stdin.

### Diagnose a setup

```sh
pinata doctor --workspace .
pinata config explain --agent-dir ~/.pi/agent
pinata agents list --human
pinata agents show reviewer --human
pinata agents validate --definitions ./agents --human
pinata tools --json
pinata schema --json
```

`doctor` checks the local host, peers, model settings, backend, tools and
workspace. Warnings include next steps. Neither diagnostic contacts a provider,
launches a worker or runs a bootstrap. Both accept `--workspace` and
`--agent-dir`. The `agents` commands also accept repeated `--definitions`
directories and an explicit trusted `--bootstrap <module>`. A missing explicit
directory is an error. An empty directory contains no definitions.

<details>
<summary>Output formats, diagnostic fields and exit codes</summary>

Existing inspection and agent commands default to formatted JSON, including
when redirected. Use `--human` for compact terminal summaries and `--json`
for canonical output, one JSON value per line. The two flags conflict.
Summaries shorten long text and hide common credential patterns. Review
output before sharing it. Arbitrary secrets can still appear in text or in
the underlying data.

The following commands default to human output and support `--json`.

| Command          | JSON fields                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`           | `runs` lists project entries with run IDs, paths and available timestamps. `skipped` counts unreadable folders.                                                     |
| `doctor`         | `checks` contains `name`, `status` (`ok`, `info` or `warning`) and `detail` for each check.                                                                         |
| `config explain` | `settings` contains `field`, `value` and `source` (`default`, `personal` or `project`). Merged entries have individual sources. `host` and `run` are `unavailable`. |

Exit code `0` means observed, `1` indicates failed or uncertain application
evidence and `2` indicates an invalid or rejected request. Execution completion
does not certify correctness.

</details>

### Commands inside Pi

- Navigate with `/pinata`, `/pinata help`, `/pinata demo`, `/pinata-main`,
  `/pinata-fleet`, `/pinata-conversation <worker> [assignment] [--run <id>]`
  and `/pinata-palette [name]`.
- Inspect or configure with `/pinata-schema [name]`, `/pinata-grants <json>`,
  `/pinata-new` and `/pinata-memory inspect|edit|clear ...`.
- Retry uncertain addressed input with the exact `/pinata-retry <run>:<input-token>`
  Pi displayed in the original session.

A schema describes a data format, including its fields and allowed values.
`/pinata-schema` lets you search by name and page through one format at a time.
Browsing stays in the terminal and preserves the coordinator's model context.
Use `pinata schema <name> --json` to read the full definition from a script.

## Package API

Root `pi-pinata` exports `defineAgent`, `openHost`, `Runtime`, `bindRuntime`,
`openSavedSource`, `ToolPages`, `toolContentBytes`,
`exportSchemas`, `parseSchema`, `schemaRegistry`.

Public types: `AgentDefinitionInput`, `DefinedAgent`, `Host`, `HostOptions`,
`RuntimeOptions`, `RuntimeSource`, `AssignmentRef`, `CallerAuthority`,
`CommandEnvelope`, `CommandReceipt`, `RuntimeEvent`, `SurfaceCall`, `SurfaceReply`.

| Entry                 | Boundary/exports                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi-pinata`           | Full public API. Opening a host loads the Pi SDK.                                                                                            |
| `pi-pinata/host`      | `openHost`, `defineAgent`, `builtinTools` and host types. Defining an agent leaves the runtime and backends unloaded.                        |
| `pi-pinata/runtime`   | Pi-independent `Runtime` and port/options types.                                                                                             |
| `pi-pinata/contracts` | Schemas/types, `versions`, `assignmentKey`, `canonicalJson`, `digestValue`, `DomainError`, `exportSchemas`, `parseSchema`, `schemaRegistry`. |
| `pi-pinata/sources`   | `RuntimeSource`, `bindRuntime`, `callRuntime`, `surfaceError`, `SurfaceFailure`, `ToolPages`, `toolContentBytes`.                            |

The `.mjs` bridges install a package-scoped TypeScript loader for `node_modules`
on supported Node versions; native Pi/Bun uses its own support. Internal paths
are outside the public compatibility API.

### Open a host

```ts
import { openHost } from "pi-pinata";

const host = await openHost({
  workspace: "/path/to/project",
  parentModel: { provider: "provider", id: "model", thinking: "off" },
});

try {
  const receipt = await host.runtime.execute(
    {
      requestId: "api/map",
      command: {
        kind: "launch",
        workers: [{ agent: "scout", task: "Trace public entry points." }],
      },
    },
    host.caller,
  );
  if (receipt.status === "rejected") throw new Error(receipt.error.message);
  console.log(await host.runtime.wait({ targets: receipt.assignments }, host.caller));
} finally {
  await host.close("Integration finished");
}
```

`openHost` binds workspace identity, definitions, models, adapters and grants. It
returns `runtime`, `caller`, `source`, `workspace`, `directory`, resolved `config`
and asynchronous `close(reason)`. Retained manifests must match the workspace/run.
Close records cleanup, including unconfirmed ownership.

`HostOptions` accepts `workspace`, `directory`, `run`,
`agentDir`, ordered `definitionDirectories`, layered `config`, `parentModel`,
`parentContext`, `grants`, `modelRuntime`, `bootstrapModule`, `nodeCommand`, `backends`,
`tools`, `notifications`, `workspacePort`, `onDiagnostic`. These are trusted integration inputs.
The bootstrap can export `agents` and/or `configureModelRuntime(runtime, manifest?)`.
Injected model runtimes skip the hook in the owner; process workers invoke it for
their runtime.

### Runtime and sources

`Runtime.open(options)` is the command authority. `RuntimeOptions` supplies a durable
directory and optional manifest, worker and config resolvers, definition discovery, execution
backends and workspace, application port, notifications and diagnostics.
`fault` and `effectPort` are deterministic test seams.

| Method                                                | Contract                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ |
| `execute(envelope, caller)`                           | Durably accept/reject; accepted retries return the original receipt.           |
| `query(query, caller)`                                | Typed state, results, receipts, events, definitions, schemas and observations. |
| `wait(request, caller, signal?)`                      | Freeze targets; abort leaves work running.                                     |
| `subscribe(request, caller, consume)`                 | History/snapshot then live events; returns unsubscribe.                        |
| `recover(request, caller)`                            | Inspect/reattach original attempts.                                            |
| `close({reason})`                                     | Stop owned work and report cleanup.                                            |
| `bindChild(parentRef)`                                | Authority-bound child port.                                                    |
| `parentCheckpoint(ref, caller)`                       | Supported parent conversation checkpoint.                                      |
| `deliverNotifications(caller, {notificationId}?)`     | Deliver one durable notice, or retry the outbox when no ID is supplied.        |
| `acknowledgeNotification(request, caller)`            | Durably accept delivery responsibility without model-consumption evidence.     |
| `recordNotificationConsumption(id, artifact, caller)` | Record exact notice consumption with retained checkpoint.                      |
| `diagnostics()`                                       | Observer/execution diagnostics.                                                |
| `dispatch(ref, caller)`                               | Injected inert test effect port.                                               |

`bindRuntime(runtime, caller)` binds `request`, `snapshot`, `subscribe` to fixed
authority. `RuntimeSource` also reports run/capabilities.
`openSavedSource(directory)` reads retained data without connecting to a live owner.

Treat snapshots and events as read-only. The runtime can share frozen data
between subscribers and across revisions. Use the journal revision to order
changes. A subscriber joining during delivery gets a consistent prefix and
then the remaining events in order.

`new ToolPages({artifacts, scope})` binds a trusted `ArtifactPort` and run/worker
scope. `format(value)` preserves small JSON and stores larger immutable replies;
`read(cursor)` returns exact UTF-8 fragments. Cursors authorize only already-exposed
output. Paging failures retain original details and recovery guidance without changing
command receipts.

### Extension ports

`WorkerResolver` freezes definitions, grants, loadouts and workspace plans before
acceptance. `BackendPort` advertises restoration, steering, context, skill, memory,
delegation, fallback, lifetime and cleanup capabilities. Start and reattach handles own
input receipts, observations, completion, checkpoints and stop receipts.

`WorkspacePort` supplies workspace lifecycle methods: `prepare`, `recover` and
`release`. The runtime calls `release` after confirmed worker cleanup, passing the
assignment reference and cleanup receipt. Adapters return a working directory, an
identity and retained artifacts for recovery. The built-in
adapter provides shared directories and Git worktrees; shared release leaves files
in place. Its optional `capture` method only reconciles older recorded capture
intents; new assignments do not call it.

`openHost({workspacePort})` can inject a `WorkspacePort` for environment setup and teardown. Pair
it with a suitable `BackendPort` when execution also needs a container, VM or remote
host. Runtime subscriptions provide observations; use the lifecycle methods for
work that must finish before launch or release. There is no required checkout lock
protocol for adapters.

`Runtime.bindMessages(ref)` supplies a worker-bound `MessagePort` independently of
child delegation. Built-in hosts attach it to each backend; custom hosts can provide
it through the backend's `messages` option.
`RuntimeApplicationPort` performs journaled application
outside command serialization. `NotificationPort` distinguishes stable notice
transport from model consumption; Pi needs the complete notice in the outgoing
provider payload and a retained parent branch to record consumption. `onDiagnostic`
observes adapter/subscriber failures. New surfaces should use `RuntimeSource`
and preserve cancellation, context and recovery through these ports.

## Events and extension RPC

A Pi extension can listen to Piñata. For example, a
dashboard can show what a worker is doing, then look up its result when it
finishes. Use events for live updates. Use RPC (remote procedure calls over
Pi's event bus) to ask the host a question or send it a command. The host keeps
the run journal even if your dashboard disconnects.

### Find the run

1. Listen on `pinata:event` for updates and `pinata:ready` for the host's address.
   Piñata announces itself once the Pi session has a run and permission to serve it.
2. If your extension starts later, listen on `pinata:rpc:reply`, then send
   `{ protocolVersion: 1, id: "discover-1", operation: "ping" }` on
   `pinata:rpc:request`. Every bound host can answer an unaddressed ping.
3. Choose the `sessionId` and `run` you want from the ready announcement or ping
   result. Use both on subsequent requests and filter incoming events by both.
   The host also lists its capabilities, supported operations and schema names.
4. Listen for `pinata:closed`. On shutdown or rebinding, the old host stops
   accepting calls, releases its waits and drains calls it already accepted.
   Discover the active host again before sending more requests.

### Read a worker's events

The [runtime event contract](engine/contracts/runtime.ts) (`pinata.event.v1`)
has four event kinds. The [Pi bus contract](engine/contracts/extension.ts)
(`pinata.extension-event.v1`) publishes three of them on `pinata:event`:

| Kind        | What it tells you                                                                                                                                | How to use it                                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `committed` | The runtime wrote a change to the journal. The runtime event contains the transition; the bus event gives its name and selected fields.          | Order changes by `revision`. On the bus, use `run` and the stable event `id` to recognize duplicates.                               |
| `snapshot`  | The runtime supplies the run state at a revision. A live snapshot can include the latest progress for active assignments.                        | The Pi adapter uses it to look up worker identities. It does **not** broadcast a snapshot event. Query `status` for a current view. |
| `activity`  | A worker produced text. The bus sends up to 4,096 characters and sets `truncated` if it cut any text.                                            | Identify updates by source and ordinal for that assignment. A gap in the text does not mean a journal entry is missing.             |
| `progress`  | `current` describes work in progress; `last` describes the last finished action, its duration and whether it failed. Either field can be absent. | Use the ordinal to order updates for that assignment. A finished action does not mean the whole assignment finished.                |

Each bus event carries `protocolVersion: 1`, `sessionId`, `run`, `ownerEpoch`
(which generation of the host owns the run) and `revision` (the run's position
in the journal). Where the host can tie a change to an assignment, `ref` names
the exact `{ run, worker, assignment }`. Keep that reference: the same worker can
take another assignment. Events cover work started through tools or RPC,
including nested workers. Use `parentAssignment` and `depth` to follow delegation
when those fields are present. Run-wide changes need no assignment reference.

For example, if one command starts two workers, follow either worker like this:

1. **Find its acceptance.** The bus emits one `accepted` event per new assignment.
   The two events share a journal revision but have different IDs and refs.
   `resolved` tells you the backend, workspace, lifetime and, when available,
   the chosen `model` and its `modelSource`. The worker may still be queued.
2. **Follow the attempt.** `attempt_started` identifies the attempt. Use
   `assignment_state` for execution phases such as preparing or running, and
   activity and progress for the live display. If Pi reports its effective
   model and thinking level, `model_observed` carries them in `observedModel`.
3. **Check how it ended.** `attempt_outcome` records what happened to the work.
   `cleanup_observed` separately reports whether the process stopped or cleanup
   remains unconfirmed. On `settled`, the host has stored the assignment result.
   Query `{ kind: "result", ref }` to read it. Settlement alone does not prove
   cleanup succeeded.
4. **Read usage in context.** `usage_observed` records usage by attempt;
   response IDs distinguish repeated observations. The settled event summarizes
   the assignment's own usage, not its descendants'. If coverage is incomplete,
   `observedTotal` can still show the known portion. An unknown total is not
   zero. Usage, estimated cost, invoiced cost and context utilization answer
   different questions.

This is a typical path, not a sequence every listener will see. The
[transition definitions](engine/contracts/lifecycle.ts) also cover messages,
delivery, workspace changes, recovery and host controls. A listener failure
cannot undo a command or block cleanup. Supervised process workers can replay
their latest progress and activity after reconnecting; they do not promise a
transcript of every live update.

### Catch up after a gap

If you need the current state, query `{ kind: "status" }`. If you need the
history, query `{ kind: "events", since: 0 }` or start from the last journal
cursor you processed. The reply contains runtime events for revisions **after**
`since` and a new `cursor`. Save that cursor after processing the reply.
This recovers committed changes, not missed activity text. Do not advance a
journal cursor on the strength of a single bus event: a batch can produce
several bus events at the same revision.

### Send a request and match its reply

Subscribe to `pinata:rpc:reply` before sending on `pinata:rpc:request`. For
example, to check whether a command reached the host, send this request with the
address you discovered and the original command's request ID:

```js
bus.emit(extensionChannels.request, {
  protocolVersion: 1,
  sessionId: host.sessionId,
  run: host.run,
  id: "lookup-1",
  operation: "query",
  input: { kind: "receipt", requestId: "start-review" },
});
```

The outer `id` identifies **one RPC call**. Match the reply by address, `id` and
`operation`, then check `reply.status` for `ok` or `error`. The host rejects a
second call with the same ID while the first is in flight. The command's
`input.requestId` identifies **one durable command**. If you lose its reply,
look up the receipt as above, or resend the same command with the same
`requestId` and a fresh RPC `id`. Losing a reply does not cancel the command.

| Operation       | What to send                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `ping`          | Omit the address to discover hosts, or supply a target to check availability.                   |
| `spawn`         | A `launch`, `create` or `add` command envelope in `input`.                                      |
| `stop`, `steer` | A `cancel` or `steer` command envelope, respectively.                                           |
| `execute`       | Any command envelope the host is authorized to execute.                                         |
| `wait`          | Exact assignment refs in `input.targets`, including assignments that already ended.             |
| `query`         | A [query](#commands-and-queries) in `input`, such as `status`, `receipt`, `events` or `result`. |
| `recover`       | A [recovery](#recovery) request in `input`.                                                     |
| `consume`       | The notice's `id`, exact assignment `ref` and your integration's `recipient` label in `input`.  |
| `cancel_wait`   | A top-level `waitId`: the RPC ID of the wait to release.                                        |

For `wait` or a `query` of kind `wait`, you can set a top-level `timeoutMs`
from 1 to 2,147,483,647. A timeout or `cancel_wait` releases the caller without
stopping workers. To stop the work itself, send `stop`.

### Decide who presents completion notices

RPC `spawn` and `execute` default to `notify: "none"`. Set `notify: "all"` if
you want Pi to watch the assignments and announce completion. Reading a result
leaves its notice alone. If your integration takes responsibility for presenting
a particular notice, use `consume` to record that decision under its recipient
label. Pi skips acknowledged notices in automatic completion watches.

Acknowledgment can suppress a pending delivery. It cannot recall a delivery in
flight or remove a message Pi already saved. It preserves the delivery record
and does not claim that the coordinator model read the result.

For working examples, see the [event observer](examples/integrations/event-observer.ts)
and the [RPC client](examples/integrations/rpc-client.ts). Import
`extensionChannels` and `extensionProtocolVersion` from `pi-pinata/contracts`.
Validate bus messages with `extensionRequestSchema`, `extensionReplySchema`,
`extensionReadySchema` or `extensionEventSchema`. The address routes a request; it does not authenticate the caller or
isolate processes. The runtime checks the host's grants, regardless of what a
caller sends.

## YAPSI (Yet Another Pi Subagent Implementation)

I'm one of those black-box-averse folks. In all things software, I like to understand how it works and see what's going on inside. I built Piñata because I wanted a subagent setup that could be wheels on or wheels off, depending on the task and how I configured it. I wanted to see what my agents were doing, jump into a conversation, and keep the workflow as simple or structured as I needed.

I also wanted it to feel good to use. We may not hand-write as much code these days, but I still remember the rush of typing out an elegant solution, compiling it, and watching it run to perfection. Working with agents should leave room for that same sense of craft. I want to try an idea and see it take shape in real time.

Piñata is open source because I believe the best way to learn is by building things together. If you use it, have an idea, or see a way to improve or extend it, please open an issue or a pull request. I'd love to hear how you use it.

## Why Piñata

- Delegate independent work in parallel and add workers as the task develops.
  Dependency graphs stage investigation, implementation and synthesis in one request.
- Keep a worker's conversation and workspace across follow-ups. Each assignment
  retains its own result, so later answers preserve the original evidence.
- Browse the agent fleet and message subagents directly from Pi.
- Work in the same checkout, or give a worker its own Git worktree and review its changes before applying them.
- Define agents in Markdown or TypeScript. Models, tools, skills
  and output schemas are all tunable.
- Inspect failed and cancelled work, recover an original supervised attempt, and
  reconcile interrupted patch application with its journal intact.
- Control workers with [Pi tools](#tools), [call the extension over RPC](#events-and-extension-rpc),
  or [embed Piñata in your own app](#open-a-host).
  All three use the same commands and report the same kinds of events.

Piñata handles orchestration and gives your coordinating thread the tools to own the workflow, including testing,
review and acceptance. The shipped scout, builder and reviewer are intentionally lean, editable
agent definitions. Compose your own agents around the work you actually do!

## Platforms

| Platform          | Prerequisites/validation                                                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux/macOS       | Node 22.19+. CI runs full offline tests, Pi/package smokes and advisory measurements on Node 22.19/24.                                                                              |
| Windows x64/ARM64 | Node 22.19+ and .NET Framework 4 C# compiler. Targeted CI covers portable contracts/storage, supervision, Pi process workers, package installation and native-host default workers. |
| Herdr             | Available local session; unavailable conditional cases are skips.                                                                                                                   |

Development pins Pi SDK 1.5.0. CI exercises native Pi 1.1.0 compatibility and selects
native Pi 1.5.0 for benchmarks. Native hosts and Node workers are separate environments.
Native Pi launches workers through `node` on `PATH`; trusted hosts can select
`HostOptions.nodeCommand`. A Node Pi host uses its current Node executable.

Windows builds packaged `PinataJobLauncher.cs` on first use, caching under
`%LOCALAPPDATA%\\Pinata\\job-launcher` by source/compiler/architecture. A receipt
verifies the executable; no runtime or helper is downloaded. A missing compiler or changed
cache fails launch. Job membership is established during `CreateProcessW` with
`PROC_THREAD_ATTRIBUTE_JOB_LIST` and restricted inherited handles. The job handle
is not inherited; kill-on-close owns descendant lifetime.

Executable arguments and Unicode environments are preserved. `.cmd`/`.bat` disables
delayed expansion and rejects special shell characters; use an executable for arbitrary
ordinary argument data. Cleanup requires matching empty-and-closed job evidence
and guardian termination. Lost acknowledgments stay unconfirmed. Saved PIDs, job
names and `taskkill` are not cleanup authority. Job inheritance is not a permission
sandbox.

Windows tests cover creation crashes, nested jobs, descendant-held pipes, arguments,
cancellation, reconnect and host loss. Full workspace and application fault matrices
and terminal navigation run on Linux/macOS. Test reports identify the actual host
and worker runtimes; an executable label alone does not establish runtime coverage.

## Architecture and implementation index

Every surface uses one Runtime, command authority and event model.
Pure contracts and core rules stay independent of Pi and filesystem effects.

```mermaid
flowchart TD
  Pi[Pi tools and fleet UI] --> Source[RuntimeSource]
  CLI[Headless CLI] --> Source
  RPC[Pi extension event bus] --> Source
  Source --> Runtime[Runtime command authority]
  Runtime --> Core[Pure acceptance and lifecycle rules]
  Runtime --> Store[Journal, artifacts and owner claims]
  Runtime --> Backends[In-process, process and Herdr]
  Runtime --> Workspace[Workspace and application ports]
```

The journal records acceptance and effect intent before dispatch. Immutable artifacts
sync before committed references. Several records can share a sync. Each keeps its
own revision, and the runtime publishes them in order after the sync completes.
Recovery checks the journal even when a checkpoint exists. Long workspace and
application operations stay outside command serialization. Recovery uses saved
launch, session and cleanup evidence to reattach the original attempt or report
uncertainty.

The source tree groups implementation by responsibility. Regression suites live in
`test/engine/` alongside scripted fixtures.

```text
pinata/
|-- engine/
|   |-- contracts/       # Schemas, versions, events and public boundaries
|   |   `-- schemas.ts   # Named schema registry
|   |-- core/            # Pure acceptance, graph, readiness and lifecycle rules
|   |-- runtime/         # Command authority, execution and controls
|   |-- storage/         # Journal, replay, artifacts and owner claims
|   |-- definitions/     # Markdown and typed agent definitions, frozen loadouts
|   |-- host/            # Workspace, models, adapters and grants
|   |-- agent/           # Pi sessions, tools, reporting and guards
|   |-- backends/        # In-process, process and Herdr execution
|   |   `-- supervision/ # Process ownership, output and Windows Job Objects
|   |-- workspace/       # Worktrees, setup and legacy capture
|   |-- application/     # Journaled apply, rollback and reconciliation
|   |-- context/         # Instructions, filtering and restoration
|   |-- memory/          # Scoped memory and revision history
|   |-- pi/              # Extension tools, mentions, grants and notices
|   |-- sources/         # Live and saved runtime access, paging
|   |-- headless/        # CLI arguments, commands and output
|   |-- viewer/          # Standalone terminal viewer
|   `-- ui/              # Fleet, transcripts, palettes and drafts
|-- bin/pinata.mjs       # CLI launcher
|-- agents/              # Shipped agent definitions
|-- prompts/             # Coordinator and workflow prompts
|-- skills/              # Pi subagent skill
|-- examples/            # Fleet commands, recipes and integrations
|-- docs/reference/      # Generated schema and tool catalog
|-- test/engine/         # Contract, runtime and integration regressions
|-- bench/               # Scripted and loopback overhead measurements
|-- scripts/             # Catalog generation, checks and package releases
`-- .github/workflows/   # CI, npm publishing and package mirror
```

## Development

Use Node 22.19+ and retain the lockfile. Pin direct development dependencies;
Pi stays an optional host peer. Read [STYLE.md](https://github.com/funsaized/pinata/blob/master/STYLE.md) and [AGENTS.md](https://github.com/funsaized/pinata/blob/master/AGENTS.md)
before editing source.

The Node loader enables the compile cache when available and shares it with owned
children. Set `NODE_DISABLE_COMPILE_CACHE=1` to disable it, or `NODE_COMPILE_CACHE`
to select its directory. Unavailable caches do not prevent execution.

```sh
npm ci --ignore-scripts
npm run check
npm test
```

`check` runs Oxfmt, Oxlint and TypeScript. Format changed files with
`npm exec -- oxfmt --write <paths>`. The scripted test suite makes no paid model calls.

Focused and integration checks:

```sh
node --test test/engine/rewrite-contracts.test.ts
node --test test/engine/rewrite-child-backends.test.ts
node test/engine/pi-smoke.ts
node test/engine/package-smoke.ts
node scripts/reference.ts --check
node scripts/public-api.ts --check
```

Pi smoke uses the public RPC host with a scripted provider. Package smoke packs the
manifest, installs runtime dependencies in a scratch prefix, imports public APIs and
loads the extension, skill and prompts through Pi. `PINATA_PI` selects an absolute
executable. Test native Pi's default worker launcher with
`PINATA_PI=/path/to/native/pi node test/engine/native-backend-smoke.ts`.
`PINATA_NATIVE_BACKEND_ALLOW_NODE=1` explicitly permits and labels a Node host instead.

<details>
<summary>Terminal captures and live integration</summary>

The offline terminal driver uses an isolated agent directory, rejects provider
requests and retains PTY bytes, events and colored frame HTML:

```sh
python3 test/readiness/rewrite-ui-pty.py --root "$PWD" \
  --out bench/results/rewrite-ui-unique \
  --pi node "$PWD/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
```

It checks widths, palettes, streaming, navigation, drafts and disposal. F12 is test
instrumentation. Render requests and actual terminal paint are separate measurements.

The `Live Pinata/Pi contract` workflow uses `OPENAI_API_KEY` on trusted PRs,
`master` pushes and manual runs. Fork/Dependabot PRs skip it. It uses
`gpt-5.4-mini-2026-03-17`, thinking off, at most 256 output tokens and 64 KiB of input
per request. Two assignments permit at most 24 HTTP attempts total, with HTTP retries
disabled. It checks read-only grants, typed reporting, continuation, usage, cleanup
and saved replay. Failed attempts retain request and usage evidence too; credential
directories stay outside uploads.

With token-spend authorization and the key already set, run
`node test/engine/live-openai-smoke.ts`. Ordinary tests use a fake transport.

</details>

### Writing and Vale

```sh
npm run docs:setup
npm run docs:lint:changed
npm run docs:lint:agents -- --changed
```

Setup installs checksum-verified Vale 3.26.0, Google 0.7.1 and ai-tells 1.37.0 in
ignored `.vale/` directories. It supports x64/ARM64 on Linux/macOS/Windows and uses
system `tar`. Ordinary scans need no network/model calls.

`docs:lint` checks reader prose; the agents profile checks spelling, repetition and
terminology in operational inputs. `--changed` covers staged/unstaged/untracked
prose against HEAD. Include branch commits with
`npm run docs:lint:changed -- --base origin/master`.
`node scripts/vale.mjs --json` emits JSON; CI retains both profile reports.

All v1 findings are advisory; missing tools, invalid configuration and execution
errors fail. Inspect output and fix useful findings. Preserve technical qualifications
when a suggestion changes meaning. Review claims against code and use a humanizer
pass to remove filler, inflated claims and repetitive phrasing while preserving
commands, grants, recovery steps and evidence limits. `.vale.ini` selects rules;
local terminology/vocabulary live under `.vale/styles/`. Use inline code for identifiers.

### Performance

Scripted and HTTP loopback benchmarks measure coordination, storage, sessions and cleanup.
Coding quality is evaluated separately.

The [performance archive](https://github.com/funsaized/pinata/tree/master/archive/performance)
records the workloads, results and remaining limits from the two studies through v0.2.3.

```sh
npm run bench
npm run bench:loopback
npm run bench:process -- --repeat 5 --scenario fanout-1 --scenario fanout-8
PINATA_PI=/path/to/pi npm run bench -- --host tui --scenario ux-8
node --expose-gc bench/viewer.ts --repeat 3
node bench/fleet-navigation.ts
node bench/coordinator-tools.ts
```

The coordinator probe captures matching local HTTP requests with and without
the extension. On Pi 1.5.0, sharing the identical `launch` and `create` fields
in the provider schema reduced a request with all 11 tools from 27,113 to
22,305 UTF-8 bytes. The no-extension request used 1,867 bytes. The canonical
schemas remain separate for validation and discovery. The probe reports
discovery content and structured details separately. It measures bytes only.
Provider token counts and cache behavior depend on the provider.

The navigation probe times arrow-key input through the render request and composed
viewport with 8 running workers, 8 queued workers, and 1 or 1,024 older assignments.

Workloads cover fan-out at 1/8/32/64 workers, dependencies, mixed work and streaming.
Scale probes are `scale-queue-1000`, `scale-fanin-256`, `scale-batches-8`; select with
`--scenario`. `--sweep --workers 1,8 --histories 1,128` controls retained history.
Independent axes: `--mode lean|observe`, `--viewer attached|detached`,
`--workspace shared|worktree`, `--backend in-process|process|herdr-pi`,
`--lifetime attached|surviving`.

<details>
<summary>Reproduce the longer workflows from a source checkout</summary>

The probes below use fresh directories for their fixtures and evidence.
Keep the output from each run, including failures. The worktree probes
create disposable Git repositories. Large teams and histories can take
minutes and use substantial disk space.

```sh
mkdir -p bench/results
out=$(mktemp -d bench/results/workflows.XXXXXXXX)
node --expose-gc --import ./engine/typescript.mjs bench/steering.ts "$out/steer" 8 8 on launch
node --expose-gc --import ./engine/typescript.mjs bench/nested.ts "$out/nested" 16 on 8 512 inherit
node --expose-gc --import ./engine/typescript.mjs bench/worktree-team.ts "$out/team" 128 cancel committed
node --expose-gc --import ./engine/typescript.mjs bench/workspace.ts "$out/patch" 1000 dirty setup durable
node --expose-gc --import ./engine/typescript.mjs bench/history.ts create "$out/history" 10000 mixed
node --expose-gc --import ./engine/typescript.mjs bench/history.ts saved "$out/history" 10000 mixed
```

Steering measures the reply, transport, the first request containing the input
and checkpointed consumption separately. Use `together` in place of `launch`
to hold peer streams until all workers reach the provider. The nested probe
uses `codemode` and inherited context. The team probe holds the only slot
while it admits and cancels queued workers. Use `finish` in place of
`cancel` to run them. The patch probe includes setup, inspection, apply and
rollback.

</details>

<details>
<summary>Measurement gates and interpretation</summary>

`bench/budgets.json` retains accepted named profiles and the 2× CI tolerance.
On controlled hardware, enforce them with:

```sh
PINATA_PI=/path/to/pi node scripts/bench-ci.mjs engine --expose-gc bench/run.ts --ci --host pi
```

Shared-runner CI gates execution, accounting and cleanup and reports timing as advisory.
The wrapper uses `os.tmpdir()` unless `PINATA_BENCH_ROOT` selects a root. CI uses
`/dev/shm` on Linux and runner temporary storage on macOS. It retains complete
successes/failures under `bench/results/` with original-path mapping and filesystem
identity. Direct `bench/run.ts` measures beside `--out`; `--ci` does not select a
medium. Comparisons require matching storage provenance and named profiles.

A complete in-process over-budget attempt may retry twice; all attempts remain.
Missing measurements, incomplete usage, failed execution or unconfirmed cleanup
fail immediately. Process and Herdr timing is advisory without matching baselines.
Unavailable backends stay unavailable. Mac/APFS profile selection needs observed
filesystem and device proof; Linux limits remain unchanged.

Startup covers committed preparation through the first ordinary workload provider
request. Setup, acceptance, command-to-request and dependency dispatch use different
boundaries. Compaction requests retain separate identities; full elapsed time, CPU and usage
includes compaction. RSS samples are lower bounds with host and child coverage labeled.
Collected heap can grow with history; descriptor counts do not establish timer coverage.

The UI target is p95 event/key-to-render-request at most 100 ms with eight scripted
workers. Terminal paint is measured separately. Resource probes require stable owned
counts and confirmed runtime and supervisor cleanup. The HTTP fixture observes closure
of its own idle connections before sampling.

Retain raw cells and incomplete and failed attempts at unique paths. The wrapper forwards
interrupts and waits to retain files; SIGKILL cannot run the final copy, so synced
command status identifies the original directory. Match source, lockfile, scripts,
tools, runtime, hardware, storage and launcher. Compare measurements only when their
boundaries and coverage match. No Windows latency baseline is accepted.

Before attributing a runtime performance improvement, matched profiles must show
coordination overhead accounts for at least 10% of the affected path. Smaller changes
remain local improvements. Retain source closures, raw attempts and the exact
measurement profile with each result.

</details>

### Publication

The npm package is `pi-pinata`, published by `funsaized` under MIT. Zod
is a pinned runtime dependency. Pi SDK packages are optional host peers. Releases
require authorization for the target commit and version, pushes, tags and publication.
Before choosing a version, check both the current list and npm's publication
history. A version that was published and later removed can still appear in
`time` even when it's missing from `versions`. Choose a version absent from both.
Keep credentials out of logs.

```sh
npm view pi-pinata versions time --json --registry=https://registry.npmjs.org
```

On an authorized release branch:

```sh
RELEASE_VERSION="<version>"
npm version "$RELEASE_VERSION" --no-git-tag-version
npm run check
npm test
node test/engine/pi-smoke.ts
node test/engine/package-smoke.ts
npm pack --dry-run --json --ignore-scripts
```

Inspect packed metadata, README/LICENSE, engine/public APIs, the subagents skill,
five prompts, three presets, examples and the JSON catalog. Exclude run state, logs,
tests, credentials and development dependencies. The dry run lists source files.
The package smoke and release workflow stage those files in a temporary directory
and add `engine/typescript-map.json` and `engine/headless/discovery.br` before
packing the installable tarball. Record checks in the PR. After review and green
CI, merge and tag that exact commit:

```sh
git fetch origin
git push origin "origin/master:refs/tags/v${RELEASE_VERSION}"
```

<details>
<summary>Registry verification, retries and GitHub mirror</summary>

In the npm settings for `pi-pinata`, configure a [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for GitHub Actions. Use owner `funsaized`, repository `pinata` and workflow filename
`release.yml`. Leave the environment blank and allow `npm publish`. A new publisher
[expires after 48 hours](https://github.blog/changelog/2026-10-02-unvalidated-npm-trusted-publishing-configurations-now-expire/)
unless it completes a successful publish.

The [release workflow](https://github.com/funsaized/pinata/blob/master/.github/workflows/release.yml)
runs tests and style checks first. Only the npm job has `id-token: write`. It checks
out the tested commit, validates the tag, lockfile, package identity and packed
paths, then publishes the inspected tarball with provenance using GitHub OIDC.
Stable tags use npm `latest`. Tags like `vX.Y.Z-next.N` use `next` and a GitHub
prerelease.

While npm scans a new version, the job retries missing-version lookups for up to
20 minutes. Authentication errors and integrity mismatches stop the release.
CI compares the SHA-512 digest on npm with the inspected tarball before mirroring.
It creates the GitHub release after both registries succeed.

Check `npm view pi-pinata name version maintainers --json`; for manual publication,
`npm whoami` must identify `funsaized`. Do not read credential files. Stop if another
project or account owns the package. Registry absence does not reserve a name.
Publish the inspected tarball with `npm publish "./pi-pinata-${RELEASE_VERSION}.tgz"
--access public` using current authentication/MFA.

Verify registry version/integrity/repository/maintainers, download a fresh tarball,
compare paths and content, install in a scratch prefix and load it through an isolated
Pi agent directory. Exercise `pinata help` and retain the tested install evidence.

Inspect failed or uncertain publication before retrying. Existing npm versions must
match integrity. Retry an existing tag with `gh workflow run release.yml --ref
master -f tag="v${RELEASE_VERSION}"`. Never move published tags or overwrite package
versions. Corrective releases, deprecation, unpublishing and dist-tag changes need
their own authorization.

The [mirror workflow](https://github.com/funsaized/pinata/blob/master/.github/workflows/sync-github-package.yml) downloads npm
artifacts and changes only package name/manifest formatting to `@funsaized/pi-pinata`.
It verifies contents, executable bits and other metadata before/after publication
with `GITHUB_TOKEN` package-write access. It neither rebuilds nor publishes to npm.
Repeats verify existing artifacts.

The release calls it immediately; the daily 07:23 UTC job mirrors npm's current
`latest`. Backfill with `gh workflow run sync-github-package.yml --ref master -f
version="$RELEASE_VERSION"`. Only npm's current latest gets GitHub's `latest`;
older/prerelease backfills use `mirror`. Existing tags stay unchanged. Mismatches
need investigation, not deletion/recreation. Future upstream `publishConfig` stops
for review.

GitHub registry installs need authentication even for public packages. Enter a
classic token with `read:packages` only at the password prompt:

```sh
npm login --scope=@funsaized --auth-type=legacy --registry=https://npm.pkg.github.com
pi install npm:@funsaized/pi-pinata
```

Most users can install from npm. Remove the old source before switching because both
copies register identical skills and prompts. New GitHub packages are private by default;
visibility changes are separate, and public visibility is permanent. Authentication
failures or 404s can mean repository/package access problems, not permission to delete
an existing version.

</details>

## License

[MIT](LICENSE).
