# Piñata

Piñata is an extensible subagent framework for [Pi](https://pi.dev/), built with
developer experience and efficiency in mind.

[![npm](https://img.shields.io/npm/v/pi-pinata)](https://www.npmjs.com/package/pi-pinata)
[![CI](https://github.com/funsaized/pinata/actions/workflows/ci.yml/badge.svg)](https://github.com/funsaized/pinata/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

![Pi launches scout, builder and reviewer. Fleet shows reviewer waiting for builder. The details expand, then reviewer checks the new retry delay in src/retry.ts.](docs/media/pinata-fleet.gif)

- **Get started** · [Why Piñata](#why-piñata) · [Install](#install) · [First delegation](#quick-start) · [Offline demo](#try-the-demo)
- **Use Fleet** · [Find and steer workers](#fleet-and-conversations) · [Mentions](#agent-mentions) · [Questions](#ask-the-coordinator-for-a-decision) · [Saved runs](#revisit-a-run) · [Controls](#controls-reference) · [Palettes and motion](#palettes-and-accessibility)
- **Plan work** · [Workflows](#workflows) · [Build Relay](#build-relay) · [Workspaces](#workspaces) · [Apply changes](#apply-isolated-work) · [Recovery](#recovery) · [Trust](#trust-boundaries)
- **Customize** · [Define an agent](#define-your-first-agent) · [Typed reports](#typed-definitions-and-reports) · [Configuration](#configuration) · [Grants](#host-grants) · [Context](#context) · [Delegation](#nested-delegation) · [Backends](#backends-and-lifetimes)
- **Integrate** · [Headless operation](#headless-operation) · [Tools](#tools) · [CLI](#cli-reference) · [Package API](#package-api) · [RPC](#events-and-extension-rpc)
- **Contribute** · [Platforms](#platforms) · [Architecture](#architecture-and-implementation-index) · [Development](#development) · [Writing](#writing-and-vale) · [Performance](#performance) · [Publication](#publication)

## YAPSI (Yet Another Pi Subagent Implementation)

I'm one of those black-box-averse folks. In all things software, I like to understand how it works and see what's going on inside. I built Piñata because I wanted a subagent setup that could be wheels on or wheels off, depending on the task and how I configured it. I wanted to see what my agents were doing, jump into a conversation, and keep the workflow as simple or structured as I needed.

I also wanted it to feel good to use. We may not hand-write as much code these days, but I still remember the rush of typing out an elegant solution, compiling it, and watching it run to perfection. Working with agents should leave room for that same sense of craft. I want to try an idea and see it take shape in real time.

Piñata is open source because I believe the best way to learn is by building things together. If you use it, have an idea, or see a way to improve or extend it, please open an issue or a pull request. I'd love to hear how you use it.

## Why Piñata

If a scout is tracing the wrong parser, [open Fleet](#fleet-and-conversations)
and point it at the right one. You can see who's waiting on that scout and why.
Once the scout succeeds, [ask a follow-up](#control-a-worker). The scout
keeps its conversation and workspace, and you can still read the first result.

- Start with `@scout` and add workers as you go.
  You can also [plan a team](#workflows) in one request. Two builders might
  work in parallel while a reviewer waits for both.
- The scout, builder and reviewer ship as Markdown files you can adapt.
  [Define your own agents](#define-your-first-agent) in Markdown
  or TypeScript and choose their models, tools, skills and report formats.
- Workers [share your checkout](#workspaces) by default.
  Give a worker its own Git worktree if you want to review the diff before
  applying it.
- You can [inspect failed or cancelled work](#recovery),
  reattach to a surviving worker or recover an interrupted patch from the
  application journal.

You and your coordinator decide what to test, when to ask for review and which
changes to keep. You can coordinate workers with [Pi tools](#tools), over
[RPC](#events-and-extension-rpc) or from [your own app](#open-a-host).
All three share the same underlying commands and event model.

## Install

Use Node 22.19 or later. For the Pi extension, run

```sh
pi install npm:pi-pinata
```

Restart Pi and choose an available model. The extension includes the
`subagents` skill and five prompt templates.

- `/scout`, `/builder` and `/reviewer` give your current Pi session instructions
  for a particular role. To give a scout its own conversation, send `@scout`
  with a task.
- `/pinata-review` and `/pinata-fix` ask the coordinator to delegate work.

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
   Direct mentions don't automatically notify the coordinator when work ends.
   Check Fleet for the result. Once the scout succeeds, send a follow-up.
   Look for `scout/2` and a separate result.

   ```text
   @scout Find one important behavior the tests don't cover. Show me the relevant files and suggest a test case.
   ```

3. Read the result of `scout/2`. If you want the test added, send the message
   below to the coordinator in Pi. By default, the builder edits your checkout
   directly. The coordinator watches the workers it launches with `pinata_run`
   and can resume when they finish or need an answer.

   ```text
   Read the result of scout/2 and ask a builder to add the suggested test. Review the diff, run the relevant tests, and tell me what passed or failed.
   ```

To run Piñata from your own app, see [Open a host](#open-a-host).

### Try the demo

Run `/pinata demo` in Pi or `pinata demo` in your terminal. From a checkout,
use `node bin/pinata.mjs demo`. A reviewer is waiting for a scout to trace an
HTTP parser. Everything runs in a temporary directory without model calls.

1. Press `Right`, then `Enter` to open the linked scout. It's following the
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

Press `Shift+Down` in Pi or type `/pinata`. Use the arrow keys to select
a worker. In `scout/2`, `scout` is the worker's name and `2` is its second
assignment. The worker takes its instructions and tool requests from an
agent definition.

At 80 columns the inspector sits below the list. At 120 it moves alongside
when there's room. Press `d` for details even in a short window.

**Depends on** shows which assignments the selected worker needs.
**Needed by** shows who depends on this assignment. Press `Enter` to open
a highlighted link, or `Right` to find that assignment in Fleet and
`Backspace` to jump back.

Check the outcome before relying on a result. Once cleanup is confirmed,
even a failed or cancelled assignment can release the next worker.

![Live Fleet view with scout/1 running and review/1 queued. Under the scout, Needed by lists the reviewer.](docs/media/relay/fleet.png)

### 2. Talk to a worker

Press `Enter` to open a transcript. For a running `herdr-pi` worker with a
connected workspace, `Enter` focuses Herdr. In a conversation, the message box
shows what sending will do. **Steer** guides queued or active work. **Follow up**
starts another assignment after success. From history, type `/latest` first.

**Message saved** means Piñata recorded your message. You can follow its
progress through the queue until **Message consumed** confirms the worker
received it as input. If the receipt is uncertain, keep your draft and
follow the retry hint.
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

![Finished Fleet view with the scout selected. Its result cites the requirement and the unimplemented parser.](docs/media/relay/finished.png)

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

Press `r` in Fleet to browse this project's live and saved runs. Check the
short ID, workspace, creation time when available and control status.
A settled run opens on **Finished**. An older Pi result card includes a
conversation command with the original run ID, even if a newer run reused
the worker name. Saved views support inspection only. From a terminal,
use [`pinata runs` or `pinata view --latest`](#cli-reference).

<details>
<summary>When Pi notifies the coordinator</summary>

Pi resumes an idle coordinator when a watched worker or a descendant needs an
answer before it can continue. Pi also reports when all watched assignments
end, including failures and cancellations. Questions and results the coordinator
already collected don't trigger another turn.
To skip automatic notification for new assignments, pass `notify: "none"`
alongside `command` in `pinata_run`. Releasing a foreground wait leaves existing
notifications in place.

Aborting the coordinator pauses automatic returns until the next user turn.
After you reopen Pi, watches resume on the next user turn. Embedded hosts choose
their own notification policy.

</details>

### Agent mentions

Type `@` in Pi to compare agent purposes, requested access and shell tools.
The shipped reviewer requests write access and Bash. Check the worker's
actual grants after launch. A bare handle opens an existing worker or previews
a definition without launching it.

Start a message in Pi with a worker's handle to address it. If no worker matches,
a matching agent definition name starts one when you include a task. The selected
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
A diamond moves when a dependency clears. A check marks a finished assignment,
and you'll see a little celebration when the whole batch succeeds. The status
updates immediately, even while the animation plays.
Choose `"reduced"` for static markers and
brief emphasis, or `"off"` to skip decorative transitions. See [Configuration](#configuration).

<details>
<summary>Compare all 16 palettes</summary>

Each screenshot shows the same fleet with the scout selected. For `inherit`,
Pi uses its dark theme here. For `terminal-default`, the terminal supplies
the light text and charcoal background.

| Palette             | Fleet screenshot                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `inherit`           | ![Pi's dark theme with a blue selection and teal worker names](docs/media/palettes/inherit.png)                             |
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
focus. In a worker's message box, type `/` to browse commands. `Tab` inserts
the selection and `Escape` closes the list without losing your draft.

| Where                 | Input                                                                             | Action                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Navigation            | Shift+Down                                                                        | Open Fleet.                                                                                             |
| Navigation            | Shift+Up or Escape                                                                | Go back one screen or close the open menu.                                                              |
| Navigation            | Shift+Left / Shift+Right                                                          | Select the previous or next worker.                                                                     |
| Navigation            | Alt+Left / Alt+Right                                                              | Select an earlier or later assignment for this worker.                                                  |
| Fleet                 | Up / Down, Enter                                                                  | Open the running Herdr worker's workspace, open a conversation or toggle a group.                       |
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

In this example, `after` points to the latest assignments for `parser` and
`help` when Piñata accepts the reviewer. To choose an earlier assignment,
supply its full reference. If you give `parser` a follow-up, the reviewer
still waits for the original assignment and won't run again automatically.

The reviewer can start once both builders finish and cleanup is confirmed,
even if a builder failed, reported a blocker or was cancelled.

If you already know the stages of a report, submit them together. Workers
see previews of up to eight summaries. They can list dependencies and read
the full result JSON as it stood at completion with `pinata_dependency`.

Each page fits within 32 KiB. Pass `next` back as `offset`. The offset counts
entries in a list and UTF-16 code units in a result. Pages include references
to artifacts without loading their contents. You can also quote report text
directly in `context`.

### Control a worker

| Action       | Use                                                                  |
| ------------ | -------------------------------------------------------------------- |
| `send`       | Steer pending work or start a follow-up after successful completion. |
| `steer`      | Send instructions to active or queued work.                          |
| `follow_up`  | Queue another assignment in the same conversation/workspace.         |
| `continue`   | Explicitly resume stopped/failed work with recoverable context.      |
| `cancel`     | Stop an assignment, worker or run. Includes descendants by default.  |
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

The `send` receipt identifies the assignment and tells you whether
`messageAction` was `steer` or `follow_up`. Use `follow_up` explicitly to queue a separate task while the worker is busy
or to supply dependencies with `after`. Follow-ups run in order and preserve earlier results.

Capacity defaults to unbounded. Set `execution.maxConcurrent` to a positive integer
to queue ready work. `null` removes the limit. Lowering it leaves active work running.
Aborting a wait releases the caller without cancelling workers.

After Piñata accepts a cancellation request, call `pinata_wait` with the
affected assignment references as `targets`. Check `execution.cleanup` on
each result. Partial output stays available. A queued assignment can settle
before or after a running worker records a checkpoint. Replay follows the
order in the journal.

If you lose a reply, look up the original receipt. It tells you whether
Piñata accepted the request. Delivery and worker consumption have their own
updates. To retry, send the same request ID and payload. Changing the payload
under an accepted ID causes a conflict.

### Build Relay

Relay parses JSONL service events, summarizes them and renders a Markdown report.
The example exercises parallel modules and dependent integration:

```text
scout -> parser -----+
      -> summarizer -+-> CLI integration -> reviewer
      -> renderer ---+
```

Choose a new directory for the exercise. Setup refuses an existing destination.

```sh
node examples/relay/setup.mjs /tmp/relay-exercise
cd /tmp/relay-exercise
```

Read `REQUIREMENTS.md` and open the new directory in Pi. Setup runs offline.
Submitting `fleet.json` spends tokens. It uses your selected Pi model by default.
To split work across models, edit the copied [multi-model example](examples/relay/multi-model.example.json)
and use its contents as `command.config` in `fleet.json`.

Ask the coordinator to submit `fleet.json` with `pinata_run`. While it runs,
watch the three module builders in Fleet. The CLI builder waits for all three
before integrating their work. The reviewer goes last.

The starter stubs fail the verifier. Leave `verify.mjs` and `expected-report.md`
unchanged so they can catch mistakes as you go. Run these checks in the
exercise directory and send any failures back to the workers as follow-ups.

```sh
node --test
node verify.mjs
git diff
```

The workers share the checkout, so you can review their edits right away.
Piñata leaves the changes uncommitted.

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

Workspace mode and tool access are independent. Piñata saves conversations,
results and cleanup records. If you need a version of the files from a
particular assignment, make a commit or save a patch.

In a shared checkout, workers and editors can change the same files at once.
Give workers separate areas where practical. Ask them to reread files before
editing and flag overlaps so the coordinator can resolve them. Piñata leaves
project files unlocked and doesn't track other writers.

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

`after` controls when a worker starts. Workers can read earlier reports
through `pinata_dependency` or receive quoted text in `context`. To share code,
work in the same checkout or transfer changes with Git.

The source checkout's `.worktreeinclude` selects ignored local regular files, such as
`.env.local` or `local/**`. Piñata freezes their identities at acceptance and copies
them during initial preparation. Changed sources, links and unsafe paths are refused
or recorded as omitted. Existing destination files and follow-up edits are preserved.
Included contents are excluded from application even if ignore rules change.
Limits are 1,000 files and 16 MiB per file. Use setup for dependencies.

For writable worktrees, Piñata can detect a package manager from a lockfile
at the project root. Use `setup: false` to skip installation or supply
a shell command to run instead. Without shell access, Piñata skips detected
setup and tells you why. It rejects explicit setup commands.

`passEnv` lists the environment variables setup may use. Piñata supplies
their values at execution time and leaves them out of the saved configuration.
It remembers successful setup for that worker and those inputs. If setup
fails or stops midway, check the files it left behind before running it again.

### Apply isolated work

Submit [isolated-follow-up.json](examples/recipes/isolated-follow-up.json)
with `pinata_run`. Look up the assignment with `pinata_status`, then substitute
`worktree.path` and `worktree.base` in these commands.

```sh
git -C WORKTREE_PATH diff BASE_COMMIT
git -C WORKTREE_PATH status --short
```

For corrections, send a `send` command through `pinata_run` and wait for the
assignments listed on the receipt. When you're ready to apply, pass the latest
stopped assignment's `ref` and the destination to `pinata_integrate`. Embedded
hosts use `send` and `apply`.

Apply reads the **current worktree files**, including untracked files. Even
within one assignment, each application picks up changes since the last
applied Git tree. HEAD and the index stay intact.

Before applying, let affected workers finish or cancel them and confirm
cleanup. Ask anyone editing the source worktree or destination files to pause
until the operation finishes. Piñata checks that the selected worker stopped.
Other workers and editors can still change those files.

Piñata checks paths, Git objects, the destination's identity and the contents
it expects to find. If it finds a conflict, it reports it for you to resolve.
The lock in `.pinata/applications/lock/` lets only one apply, rollback or
recovery operation use the same journal at a time.

Check the `operationId` on the receipt and look up the outcome. Retry with
the same request ID to retrieve that operation. To apply newer edits, use a
new ID.

The journal records file contents before and after each change and tracks
which changes have already been applied. `rollback` reverses a change only
if the destination still matches. Later edits cause a conflict. For
`reconcile`, select the recorded operation and owner epoch.

Piñata keeps the blobs and helper records in the destination's
`.pinata/applications/artifacts` directory so you can recover across runs.
When reading an older journal, Piñata copies missing blobs from the attached
run. If a blob is missing, reopen the original run first. Keep its artifacts,
journals and worktrees until you know what happened. See [Recovery](#recovery).

## Recovery

Resume the original Pi session and open Fleet. Piñata checks the saved
project and run, reconnects surviving workers and restores watches. Opening
the session alone starts no coordinator turn. A fork gets its own run.
If another host owns the run or cleanup lacks proof, inspect the saved
conversation and press `d` for evidence. In a read-only view, use
`/reconnect` after the owner releases control. Use `/pinata-new` for a
separate run.

When Fleet shows paused dispatch, review the queue with `pinata_status`.
To release the whole queue, call `pinata_recover` with
`{"resumeQueued":true}` and omit targets. This also applies to child work
requested while Pi was away. Existing workers can still spend tokens.
Answer pending questions by decision ID.

### Leave supervised workers running

In Fleet, press `a`, choose **Leave running** and review which assignments
will keep spending tokens and which will stop. Press `y` to confirm or
`Esc` to go back. Piñata checks that Pi saved the session binding before
releasing control. The action requires a surviving worker with a backend
that can detach and reconnect, and a stable fleet with no handoff in
progress. Attached workers stop. Queued work and unanswered questions wait
for a controller. Reconnect in Fleet or resume the saved session to take
control again.

Ordinary shutdown stops workers of both lifetimes. `Ctrl+B` and
`/background` only release a foreground wait. Interrupting the coordinator
pauses automatic returns. Use `stop` to cancel work.

### Recover an assignment

Press `Ctrl+R` in Fleet or the transcript, or type `/recover` in the message
box. Piñata checks the original attempt. Scroll down for the attempt ID and
the records behind the status.

- If the worker is active or reattached, follow it in Fleet until cleanup finishes.
- If recovery is unavailable, check the saved result.
- If the status is uncertain, find out which host owns the attempt and whether
  its processes have stopped before you continue.

After confirmed cleanup, `/continue <text>` starts a **new assignment** with
recoverable context. Without a usable checkpoint, `/replace <new-id> <task>`
creates a **new worker** linked to the original assignment.

From a terminal, you can read saved data even when the original host is
offline. Find the run directory with `pinata runs`.

```sh
pinata status RUN_DIR --json
pinata result RUN_DIR WORKER ASSIGNMENT
pinata conversation RUN_DIR WORKER ASSIGNMENT
```

Git shows the current worktree files. `pinata changes` shows snapshots saved
by older versions. After a failure or cancellation, you can still inspect
shared files, worktrees and any saved snapshots.

<details>
<summary>How Piñata checks saved conversations</summary>

Piñata stores long conversations in immutable chunks. Flat manifests let
versions share an unchanged prefix. Restoring a conversation preserves the
original Pi JSONL bytes and branch identities. The native session files and
older artifacts stay available.

A settled assignment uses its own transcript or checkpoint. An interrupted
assignment can show the conversation saved in its exact attempt outcome.
“Saved before cleanup finished” means the conversation may be partial.
Older in-process runs without a complete resource record stay unconfirmed,
even when every known subprocess exited.

Opening the first page validates the entire conversation. Later pages verify
the chunks they read, even after cache eviction. If an engine checkpoint is
available, recovery checks the journal and recomputes the state up to that
revision before using it.

</details>

| Situation                  | Action                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Integration disconnected   | Send RPC `ping` to find the Pi session and run again, then query the saved state.                                                                    |
| Missing command reply      | Look up the receipt by `requestId`. If you retry, keep the same ID and payload.                                                                      |
| Uncertain mention delivery | Run the displayed `/pinata-retry` command in the original session and run.                                                                           |
| Host crashed               | Resume the original Pi session. If control is blocked, inspect the previous claim and the saved run.                                                 |
| Worker stopped             | With recoverable context, submit `continue` through `pinata_run`, RPC or the host. Otherwise, start a replacement and supply its origin and context. |
| Apply was interrupted      | Look up the operation. Reconcile the journal and ownership before trying again.                                                                      |
| Rollback conflicts         | Keep later edits and resolve the conflict manually.                                                                                                  |

On the owning runtime, use `pinata_recover`, RPC `recover`, or
`host.runtime.recover({targets}, host.caller)` with exact assignment references.
Recovery returns `reattached`, `finalizing`, `active`, `unavailable` or `uncertain`.
If a session is missing, recovery reports an error. Starting a replacement
is a separate decision.

Before sending a mention, Piñata saves the request and its checksum in
`RUN_DIR/mention-inputs/`. That copy survives even if Pi never saved the
session. To retry directly in Pi, you need the original session binding.
If it's gone, look up the saved request by ID and recover it with the original
payload. Retyping the message can start new work.

Each ownership claim identifies a particular owner and epoch. It stays in
force until released, regardless of age. Reconciliation must confirm that
the owner is inactive. If the owner is remote, still running or hard to
identify, return to the matching host. Deleting ownership files or resetting
the checkout can destroy the records you'll need for recovery.

For a trusted session, `openHost({directory, workspace, run, recovery: true})`
checks the journal and owner history before reconciling a dead local owner.
It holds dispatch while restoring occupied or queued work. An ordinary open
still rejects an abandoned claim. For inspection alone, use the saved source.
Recovery leaves application locks in place.

For offline repair of an abandoned run claim, use the [storage recovery API](engine/storage/index.ts)
from a matching source checkout. This API is internal to the repository. Read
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
inactive even if its PID has been reused. A live PID from the same boot stays blocked.

## Trust boundaries

The host decides who can act, which directories they can work in and
which tools they can use. Piñata checks requests against those grants.
Agent definitions, skills and model output can't change the caller's
identity, choose a root token or expand permissions.

A worktree keeps a patch separate from your checkout. Shell commands and
custom extensions still run with your account's operating-system permissions.
Run untrusted code in an external sandbox.

Run ownership and application locks coordinate Piñata processes. Other
tools can still edit the files, so coordinate shared edits and worktree
handoffs with anyone else using the checkout.

A worker can finish successfully and still produce incorrect code. Check
the diff and the test output alongside its report. You can inspect completed
work even if checks failed or nobody reviewed it. Your workflow determines
who handles each task and whether to set time or token limits.

Piñata relies on atomic file creation and linking on a local filesystem.
It uses `fsync` to persist files. Tests also exercise directory `fsync` on
POSIX. They don't establish equivalent directory durability on Windows or
cover power loss and network filesystems. If a record is incomplete or corrupt,
or an operation's outcome is unclear, inspect and reconcile it before retrying.

## Custom agents

| Shipped agent | Tools                                | Purpose                                                 |
| ------------- | ------------------------------------ | ------------------------------------------------------- |
| `scout`       | `read`, `grep`, `find`, `ls`         | Trace code, data flow and risks.                        |
| `builder`     | `read`, `write`, `edit`, `bash`      | Implement a concrete task and report actual checks.     |
| `reviewer`    | `read`, `grep`, `find`, `ls`, `bash` | Find defects and missing evidence in a supplied change. |

The reviewer needs write access to run Bash. Its instructions tell it to
leave source files and commits alone, but a shell command can still change
files. For a read-only review, define an agent with just the scout's tools.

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
| `tools`                          | Default `[]`; the host checks tool permissions and access levels.        |
| `handoffs`                       | Default `[]`; allowed child definition names.                            |
| `outputType`                     | Registered schema name, or a Zod schema in trusted TypeScript.           |
| `pinata.access`                  | `read` by default; `write` requires a grant.                             |
| `pinata.workspace`               | Default `shared`; explicit declaration overrides run workspace config.   |
| `pinata.skills`                  | Default `[]`; files or directories relative to the definition source.    |
| `pinata.fallbacks`               | Default `[]`; up to five model candidates.                               |
| `pinata.color`                   | `accent.blue/cyan/green/yellow/orange/red/pink/purple` or six-digit hex. |
| `pinata.inheritContext`          | Default `none`; `parent` requests a filtered checkpoint.                 |
| `pinata.delegation.maxDepth`     | Default `0`; requires handoffs and a scoped host grant.                  |

When Piñata accepts a worker, it saves the agent definition and selected
model along with the grants, tool providers, skills and workspace plan.
Follow-ups keep those settings. Start a new worker to pick up changes.

Project instructions work differently. Piñata looks for `AGENTS.md` on
each assignment, so it finds new or renamed files even outside Git projects.

Workers load only the skills you select. Piñata saves a copy of each skill
and its resources for execution. Skills can't grant access to more tools.
Custom extension providers run as trusted host code. Piñata checks their
source against the version it recorded before loading them.

Run `pinata agents validate` to check the selected skills and resources
without starting a runtime or contacting a model. For a missing skill, the
error shows the resolved path and the `pinata.skills` field. You'll still
need to check model and tool availability when you launch.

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
reports remain as reporting errors. Ordinary final text remains valid output.

If the model hits its output limit on its final response before submitting a
report, the assignment fails with `execution.outputTruncated: true`. The result
summary keeps the text the model returned, even if it ends mid-sentence. The
Fleet view and coordinator show why the response stopped. Usage and cleanup are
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
Add `assignment` to target a particular assignment. Workers can receive
messages while active or queued. A message won't restart a stopped worker.

The host identifies the sender. A receipt confirms that Piñata saved the
message. You can track delivery and consumption separately. Retry with the
same `messageId` and content to get the original receipt. Changing the content
under the same ID causes a conflict.

Messages arrive as data from the named worker. They grant no command authority.
Pi displays messages to the coordinator and includes them in its next provider
request. Progress updates and questions marked `"continue"` leave an idle
coordinator alone. Peer messages use the existing input queue, including its
consumption checkpoints. Concurrent completion or cancellation can leave a
recorded message unread.

To read saved messages, call `pinata_status` with
`{"query":{"kind":"messages","since":0}}`. Pass the returned `cursor` as
`since` on the next call. To see messages a worker sent or received, add
a `worker` filter. The same query works over extension RPC, in the CLI and
in the saved-run viewer.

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
the coordinator's text in `answer`. Other workers keep running. A worker with
independent work can use `"continue"` to return immediately and receive the answer
as steering on the same assignment while it is active.

In Pi, `pinata_wait` returns `decision_requested` when a selected assignment or
one of its descendants needs an answer to proceed. This includes questions
already open when the wait starts. If a queued assignment depends on a blocked
worker, the wait reports that worker's question and keeps the original result
targets. For example, waiting for `scout/2` can surface a question from `scout/1`.

Set `includeDecisions: true` to include questions from workers that are still
working, or `false` to wait only for results. Embedded hosts and RPC clients
default to results only. They can use `includeDecisions: "blocking"` for the
same behavior as Pi.

To check progress after a minute, call `pinata_wait` with `timeoutMs: 60000`.
The timeout is optional and accepts 1 to 2,147,483,647 milliseconds. If it expires,
the wait returns `aborted` with any completed results and available `progress`
for pending targets. Workers keep running. Wait again to collect their results.

Fleet shows how long the current action has run. For a single tool, it also
shows the age of the last reported update when available. Piñata samples these
updates at most once a second per tool. A quiet tool may still be working.

Use `pinata_answer` with the `decisionId` from the question, then wait
again. Ordinary steering leaves a blocking question open.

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
`fallbacks` and `toolProviders` merge by entry. Other supplied fields replace the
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

In `ui.keys`, choose the action you want to rebind.

| Action                    | Key names                              |
| ------------------------- | -------------------------------------- |
| Open Fleet or go back     | `openFleet`, `parentScreen`            |
| Switch workers            | `previousWorker`, `nextWorker`         |
| Switch assignments        | `previousAssignment`, `nextAssignment` |
| Control work              | `stop`, `background`, `recover`        |
| Update or scroll the view | `refresh`, `scrollUp`, `scrollDown`    |

Piñata rejects invalid, reserved or duplicate bindings. Press `?` to see
the current bindings for a screen.

Built-in `read`, `grep`, `find`, `ls` have read access. `write`, `edit`, `bash` and
`powershell` need write access. Custom providers default to write classification
unless host code classifies them otherwise. Known web-provider tools are read-oriented.
Requests must fit the frozen tool list and grant. Loader and control environment names such
as `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES` and `PINATA_*` are refused
in `passEnv`.

Worker shells read standard input from the null device by default. Commands
such as `rg pattern` can search the workspace without waiting for input.
Use a pipeline, a file or a here-document to supply input explicitly.

### How Piñata picks a model

The coordinator can specify `provider`, `id` and `thinking` in a worker request's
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
default host grants ordinary read/write tools and both workspace modes. Context inheritance
and delegation default off.

In Pi, `/pinata-grants <json>` followed by `/pinata-new` selects grants for a new run.
Personal `<Pi agent directory>/pinata/grants.json` supplies persistent grants across
workspaces. Command and integration grants take precedence. Invalid personal grants fail
with their path. Accepted workers keep their grants.

If you embed Piñata, pass the grants object to `openHost({ grants })` through
`HostOptions.grants`. The standalone CLI can show you the grant schema with
`pinata schema pinata.grants.v1 --json`. It can't set grants or launch workers.
The [grant recipe](examples/recipes/grants.json) shows every required field.
Project config, skills and reports can't expand a worker's permissions.

## Context

`pinata.inheritContext: parent` requests a filtered parent conversation. It requires
a host grant, supporting backend and available checkpoint. Pi can supply the current
parent branch. An independent headless host without parent context reports unavailable.
Piñata retains supported messages, complete tool pairs and compaction provenance,
excluding host controls and incomplete pairs. Import does not replay tools. Use task
text or `context` for explicit quoted background.

Follow-ups restore the worker's Pi conversation. To share information across
workers, include it in the task or use [dependency results](#parallel-work-and-staged-graphs).
For long-term notes, you can register an external Pi extension through
`toolProviders` and grant its tools to the agents that need them.

## Nested delegation

Enable nesting when a worker should divide a workstream and synthesize its children.
Independent tasks can remain siblings. Child ancestry comes only from the bound
`pinata_children` tool. Dependencies, names and origins are independent of ancestry.

The [delegator definition](examples/agents/delegator.md),
[fleet command](examples/recipes/authorized-nested.json) and
[grants](examples/recipes/grants.json) form a complete opt-in example. In Pi, copy
the definition to `.pi/pinata/agents/delegator.md`, paste the grant JSON into
`/pinata-grants`, then use `/pinata-new`. For persistent personal setup, use
`<Pi agent directory>/pinata/agents/` and `pinata/grants.json`.

Submit `authorized-nested.json` through an embedded host with the example definition
directories and grants, or use its command in `pinata_run` after configuring Pi.

Check `pinata_agents` for `delegation.enabled`. It lists what each parent
can delegate or explains why delegation is disabled. The parent needs a
positive depth and allowed `handoffs`. The backend must support nesting, and
the host grant must cover the requested depth, agents, tools and workspaces.

Children follow their own definitions within the parent's permissions.
For example, a read-only parent can launch only read-only children. Child
tools control descendants and have no access to the root source or supervisor
credentials.

Worker IDs must be unique across the run. A workstream prefix helps avoid
collisions. You can launch independent children together in one `add` call.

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

Parents and children count toward the same concurrency limit. A parent
waiting for its children still takes up a slot. With the limit set to one,
`pinata_child_wait` returns `capacity_blocked`.

If you see `capacity_blocked` or `dependency_blocked`, polling won't help.
Have the parent finish its assignment and return the child references.
Once the children finish, the coordinator can ask the same parent to
summarize their results. Pass those assignment references in `after`.

Children keep running when their parent finishes normally. Cancelling the
parent cancels its descendants by default. A completion notice alone won't
start another parent turn. See the [nested examples](skills/subagents/nested.md).

## External triggers

For recurring work, have cron or another scheduler submit a command through
an embedded host or extension RPC. Give each scheduled request a unique ID
and reuse it for retries. Piñata starts assignments as dependencies clear
and capacity becomes available.

## Backends and lifetimes

| Backend      | Execution                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| `in-process` | Pi sessions in the host. Default; avoids worker process startup and releases idle sessions after persistence. |
| `process`    | The same Pi adapter in a supervised Node worker with durable transport and original-attempt reattachment.     |
| `herdr-pi`   | An interactive Pi worker in the root pane of a new workspace in your running Herdr session.                   |

Backends share the frozen contract for tools, context, skills, continuation
and workspaces. Unsupported capabilities fail before launch. Missing Herdr does not
switch the request to another backend.

Herdr workspaces open in the background. Open a worker's workspace to see its
conversation and type directly into Pi while it works. You can also steer the
same session from the coordinator. After Piñata saves the result, it closes the
worker pane and leaves any panes you added open.

New `process` and `herdr-pi` workers default to `surviving`. If the coordinator
crashes, these workers can keep running and the next coordinator can reattach to
the same attempt. Set `lifetime: "attached"` on a worker to stop it when its host
exits. In-process workers always run attached. Explicit shutdown stops workers
of either lifetime.

When a worker exits, some child processes may still be running and output
may still be arriving. Wait for a stopped receipt before handing off files.
If Piñata can't confirm who owns a process or whether it stopped, check
[Recovery](#recovery) before continuing that worker.

On POSIX, the supervisor controls its process group over a live authenticated
channel bound to a nonce. Windows assigns processes to a Job Object at creation.
Both require proof of ownership and termination to confirm cleanup. The process
backend drains and syncs output separately. Frequent small chunks can delay
completion because the backend saves each one.

## Headless operation

To run workers from your app, [open a host](#open-a-host) and submit a
command. The receipt lists the assignments to wait for. Read their results
and close the host in `finally`. See [embedded-host.ts](examples/integrations/embedded-host.ts)
for a complete example.

The CLI discovers schemas and definitions and reads retained runs directly:

```sh
pinata demo
pinata view RUN_DIR
pinata status RUN_DIR --json
pinata result RUN_DIR map 1 --json
```

Git projects use a store under the common Git directory. Non-Git projects use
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
| `pinata_wait`      | Optional `workers` or exact `targets`, `next`, `includeDecisions` and `timeoutMs`.                               |
| `pinata_status`    | Canonical `query`, default status.                                                                               |
| `pinata_agents`    | Discover definitions, model defaults and effective grants.                                                       |
| `pinata_integrate` | Assignment `ref`, `destination`, optional `requestId`; observe its application operation.                        |
| `pinata_rollback`  | `operation`, `destination`, optional `requestId`.                                                                |
| `pinata_recover`   | Check original attempts with optional `targets`. Use `resumeQueued: true` alone to release the queue.            |
| `pinata_page`      | `cursor` returned from a paged tool reply.                                                                       |

| Worker tool                                | Availability                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------------- |
| `submit_result`                            | Optional final report; ends the assignment on success. `outputType` can refine `data`. |
| `pinata_message`                           | Send to the coordinator, parent or a pending peer without ending the assignment.       |
| `pinata_dependency`                        | Exact frozen dependency results only.                                                  |
| `pinata_children`                          | Explicit scoped delegation grant.                                                      |
| `pinata_child_status`, `pinata_child_wait` | Same grant; descendants only.                                                          |
| `pinata_page`                              | Previously exposed child-tool output in this worker session.                           |

Coordinator `details` retain `pinata.surface-reply.v1`. `pinata_page` returns
`pinata.tool-page-reply.v1`. Model content fits within 32 KiB. Larger replies return
immutable UTF-8 JSON fragments with offsets, digest and `nextCursor`. Pass it as
`cursor` to `pinata_page` and concatenate `text` in offset order. Details, CLI JSON
and immutable evidence retain the full value. Cursors expire with the host and
cannot address arbitrary files or artifacts. After reconnect, re-query the read or
original receipt for fresh pages.

### Commands and queries

Each envelope contains a `requestId` and a `command`. Add `expectedRevision`
if the command depends on a particular run state. Piñata rejects stale revisions.

The receipt lists the revision and any assignments, messages or application
operation the command created. Retrying an accepted command with the same
ID and payload returns the original receipt. External tools can still have
side effects more than once.

| Command                  | Behavior                                                                      |
| ------------------------ | ----------------------------------------------------------------------------- |
| `launch`                 | Start or extend a run with a worker batch. The first launch accepts `config`. |
| `send`                   | Message a worker by ID with `text` and an optional `messageId`.               |
| `create`, `add`          | Atomically accept worker batches; `create` can include config.                |
| `follow_up`              | Queue with `worker`, `messageId`, `text`, optional `after`.                   |
| `steer`, `continue`      | Address a worker with message ID/text.                                        |
| `answer_decisions`       | Answer one or more open requests on their original assignments.               |
| `cancel`                 | Stop an assignment, worker or run. Includes descendants by default.           |
| `background`, `capacity` | Release a wait or select positive/null `maxConcurrent`.                       |
| `apply`                  | Apply current worktree files after coordinator handoff; check conflicts.      |
| `rollback`, `reconcile`  | Recover a selected journaled application.                                     |

Each worker needs an `agent` and a `task`. Its `id` defaults to the agent name.

| To choose                     | Optional worker fields               |
| ----------------------------- | ------------------------------------ |
| Identity and message tracking | `id`, `messageId`                    |
| Prior work and dependencies   | `origin`, `after`                    |
| Execution environment         | `workspace`, `backend`, `lifetime`   |
| Model and instructions        | `model`, `context`, `inheritContext` |
| Child permissions             | `delegation`                         |

`origin` links a replacement to an earlier assignment in the same run.
Supply any context, files or dependencies the replacement needs separately.

| Query                                                       | What to supply                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `status`, `config`, `definitions`                           | The query kind                                                                       |
| `schemas`                                                   | Omit the name for the model-facing index or name a schema or tool for its fields.    |
| `receipt`                                                   | `requestId`                                                                          |
| `result`, `conversation`, `conversation_preview`, `changes` | `ref`. To page through a conversation, pass the returned `cursor`.                   |
| `application`                                               | `operationId`                                                                        |
| `events`, `messages`                                        | `since` for updates. You can filter messages by `worker`.                            |
| `wait`                                                      | A `wait` object with optional `workers` or `targets`, `next` and `includeDecisions`. |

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

Named schemas use `v1`. Package releases and data versions are independent.
The runtime rejects unknown data versions.
JSON Schema describes shape. Canonical validation also checks grants, graph
references, resource identity and journal consistency. Pi may coerce scalar tool
input before validation. CLI and extension RPC do not.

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

Omit the assignment number to read that worker's latest assignment.
`conversation` accepts `--cursor`, but cursors belong to the source that
issued them. Use `pinata view RUN_DIR` to page through a long transcript
in one session. Use `changes` for retained snapshots and
Git for current files. `query` accepts a [query](#commands-and-queries)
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
for machine-readable output, one JSON value per line. The two flags conflict.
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

| Task                           | Commands                                                                 |
| ------------------------------ | ------------------------------------------------------------------------ |
| Open Fleet or return to Pi     | `/pinata`, `/pinata-fleet`, `/pinata-main`                               |
| Open a conversation            | `/pinata-conversation <worker> [assignment] [--run <id>]`                |
| Find help or try the demo      | `/pinata help`, `/pinata demo`                                           |
| Choose colors                  | `/pinata-palette [name]`                                                 |
| Browse schemas                 | `/pinata-schema [name]`                                                  |
| Set grants and start a new run | `/pinata-grants <json>`, then `/pinata-new`                              |
| Retry a mention                | `/pinata-retry <run>:<input-token>` as displayed in the original session |

A schema describes a data format, including its fields and allowed values.
`/pinata-schema` lets you search by name and page through one format at a time.
Browsing stays in the terminal and preserves the coordinator's model context.
Use `pinata schema <name> --json` to read the full definition from a script.

## Package API

The root package exports the following values and types.

| Area         | Values                                           | Types                                                                   |
| ------------ | ------------------------------------------------ | ----------------------------------------------------------------------- |
| Agents       | `defineAgent`                                    | `AgentDefinitionInput`, `DefinedAgent`                                  |
| Host         | `openHost`                                       | `Host`, `HostOptions`                                                   |
| Runtime      | `Runtime`, `bindRuntime`, `openSavedSource`      | `RuntimeOptions`, `RuntimeSource`, `RuntimeEvent`                       |
| Commands     |                                                  | `AssignmentRef`, `CallerAuthority`, `CommandEnvelope`, `CommandReceipt` |
| Tool replies | `ToolPages`, `toolContentBytes`                  | `SurfaceCall`, `SurfaceReply`                                           |
| Schemas      | `exportSchemas`, `parseSchema`, `schemaRegistry` |                                                                         |

For smaller imports, choose an entry point by what your app needs.

| Entry                 | Boundary/exports                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi-pinata`           | Full public API. Opening a host loads the Pi SDK.                                                                                            |
| `pi-pinata/host`      | `openHost`, `defineAgent`, `builtinTools` and host types. Defining an agent leaves the runtime and backends unloaded.                        |
| `pi-pinata/runtime`   | Pi-independent `Runtime` and port/options types.                                                                                             |
| `pi-pinata/contracts` | Schemas/types, `versions`, `assignmentKey`, `canonicalJson`, `digestValue`, `DomainError`, `exportSchemas`, `parseSchema`, `schemaRegistry`. |
| `pi-pinata/sources`   | `RuntimeSource`, `bindRuntime`, `callRuntime`, `surfaceError`, `SurfaceFailure`, `ToolPages`, `toolContentBytes`.                            |

The `.mjs` bridges install a package-scoped TypeScript loader for `node_modules`
on supported Node versions. Native Pi/Bun uses its own support. Internal paths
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

`openHost` checks that a saved run matches the workspace and run you selected.
The host exposes `runtime`, `caller` and `source` for interacting with workers.
Read `workspace`, `directory` and `config` for the resolved paths and settings.
Await `close(reason)` to record cleanup, including any uncertainty about
process ownership.

Your app supplies these trusted inputs through `HostOptions`.

| Purpose                       | Options                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| Select a project and run      | `workspace`, `directory`, `run`                                                              |
| Find definitions and settings | `agentDir`, `definitionDirectories` (in search order), `config` (layered), `bootstrapModule` |
| Set parent context and model  | `parentModel`, `parentContext`, `modelRuntime`                                               |
| Authorize tools               | `grants`, `tools`                                                                            |
| Configure execution           | `nodeCommand`, `backends`, `workspacePort`                                                   |
| Receive updates               | `notifications`, `onDiagnostic`                                                              |

The bootstrap can export `agents` and/or `configureModelRuntime(runtime, manifest?)`.
Injected model runtimes skip the hook in the owner. Process workers invoke it for
their runtime.

### Runtime and sources

Call `Runtime.open(options)` to open the runtime that processes commands.
In `RuntimeOptions`, specify the storage directory and optionally a manifest.
The options also let you supply worker and config resolvers, definition
discovery and execution backends. Ports handle workspaces, patch application
and notifications. Diagnostics report failures. For deterministic tests,
`fault` and `effectPort` let you inject failures and control effects.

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
scope. `format(value)` preserves small JSON and stores larger replies as immutable artifacts.
`read(cursor)` returns exact UTF-8 fragments. Cursors authorize only already-exposed
output. Paging failures retain original details and recovery guidance without changing
command receipts.

### Extension ports

Before Piñata accepts a worker, `WorkerResolver` fixes its definition,
grants, tool loadout and workspace plan. Each `BackendPort` declares which
features it supports. These include restoration and steering, context and
skills, delegation and model fallback, worker lifetime and cleanup. The
handles returned by start and reattach track input receipts, observations
and checkpoints through completion and shutdown.

For custom environment setup and teardown, pass a `WorkspacePort` to
`openHost({workspacePort})`. Pair it with a `BackendPort` if the worker also
needs to run in a container, VM or remote host.

- `prepare` returns the working directory, its identity and recovery artifacts.
  The optional `recover` method reports cleanup and artifacts. It can also
  return a prepared workspace.
- The runtime calls `release` after it confirms cleanup and passes the
  assignment reference and cleanup receipt. The built-in adapter supports
  shared directories and Git worktrees. Releasing a shared directory leaves
  its files in place.
- The optional `capture` method handles pending captures from older runs only.

Put work that must finish before launch or release in these lifecycle methods.
Subscriptions let you observe progress. Adapters can choose their own approach
to checkout locking.

`Runtime.bindMessages(ref)` gives a worker a `MessagePort` even when child
delegation is disabled. Built-in hosts attach it to each backend. Custom hosts
can pass it through the backend's `messages` option.

`RuntimeApplicationPort` applies patches through the journal outside command
serialization. `NotificationPort` tracks delivery separately from model
consumption. To record consumption, Pi needs the full notice in the outgoing
provider request and a saved parent branch.

For a new interface, use `RuntimeSource` and preserve cancellation, context
and recovery through these ports. `onDiagnostic` reports adapter and
subscriber failures.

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

| Kind        | What it tells you                                                                                                                                | How to use it                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `committed` | The runtime wrote a change to the journal. The runtime event contains the transition; the bus event gives its name and selected fields.          | Order changes by `revision`. On the bus, use `run` and the stable event `id` to recognize duplicates.                   |
| `snapshot`  | The runtime supplies the run state at a revision. A live snapshot can include the latest progress for active assignments.                        | The Pi adapter uses snapshots internally to look up workers. Query `status` for the current view.                       |
| `activity`  | A worker produced text. The bus sends up to 4,096 characters and sets `truncated` if it cut any text.                                            | Identify updates by source and ordinal for that assignment. A gap in the text does not mean a journal entry is missing. |
| `progress`  | `current` describes work in progress; `last` describes the last finished action, its duration and whether it failed. Either field can be absent. | Use the ordinal to order updates for that assignment. Look for `settled` to tell when the assignment ends.              |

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
4. **Read usage in context.** `usage_observed` records usage by attempt.
   Response IDs distinguish repeated observations. The settled event summarizes
   the assignment's own usage, not its descendants'. If coverage is incomplete,
   `observedTotal` can still show the known portion. An unknown total is not
   zero. Usage, estimated cost, invoiced cost and context utilization answer
   different questions.

This is a typical path, not a sequence every listener will see. The
[transition definitions](engine/contracts/lifecycle.ts) also cover messages,
delivery, workspace changes, recovery and host controls. A listener failure
cannot undo a command or block cleanup. Supervised process workers can replay
their latest progress and activity after reconnecting. Earlier live updates
may be missing.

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
you want Pi to resume for blocking questions and announce completion. Reading
a result leaves its notice alone. If your integration takes responsibility for presenting
a particular notice, use `consume` to record that decision under its recipient
label. Pi skips acknowledged notices in automatic completion watches.

Acknowledgment can suppress a pending delivery. It cannot recall a delivery in
flight or remove a message Pi already saved. It preserves the delivery record
and does not claim that the coordinator model read the result.

For working examples, see the [event observer](examples/integrations/event-observer.ts)
and the [RPC client](examples/integrations/rpc-client.ts). Import
`extensionChannels` and `extensionProtocolVersion` from `pi-pinata/contracts`.
Validate bus messages with `extensionRequestSchema`, `extensionReplySchema`,
`extensionReadySchema` or `extensionEventSchema`. The address routes a request.
It provides no caller authentication or process isolation. The runtime checks the host's grants, regardless of what a
caller sends.

## Platforms

| Platform          | Prerequisites/validation                                                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux/macOS       | Node 22.19+. CI runs full offline tests, Pi/package smokes and advisory measurements on Node 22.19/24.                                                                              |
| Windows x64/ARM64 | Node 22.19+ and .NET Framework 4 C# compiler. Targeted CI covers portable contracts/storage, supervision, Pi process workers, package installation and native-host default workers. |
| Herdr             | Available local session; unavailable conditional cases are skips.                                                                                                                   |

Development pins Pi SDK 1.5.0. CI exercises native Pi 1.1.0 compatibility and selects
native Pi 1.5.0 for benchmarks. Native hosts and Node workers are separate environments.
Native Pi launches workers through `node` on `PATH`. Trusted hosts can select
`HostOptions.nodeCommand`. A Node Pi host uses its current Node executable.

Windows builds packaged `PinataJobLauncher.cs` on first use, caching under
`%LOCALAPPDATA%\\Pinata\\job-launcher` by source/compiler/architecture. A receipt
verifies the executable. No runtime or helper is downloaded. A missing compiler or changed
cache fails launch. Job membership is established during `CreateProcessW` with
`PROC_THREAD_ATTRIBUTE_JOB_LIST` and restricted inherited handles. The job handle
is not inherited. Kill-on-close owns descendant lifetime.

Executable arguments and Unicode environments are preserved. `.cmd`/`.bat` disables
delayed expansion and rejects special shell characters. Use an executable for arbitrary
ordinary argument data. Cleanup requires matching empty-and-closed job evidence
and guardian termination. Lost acknowledgments stay unconfirmed. Saved PIDs, job
names and `taskkill` are not cleanup authority. Job inheritance is not a permission
sandbox.

On Windows, tests exercise process creation crashes, nested jobs and pipes
held open by descendants. They also check argument handling and what happens
when you cancel, reconnect or lose the host. Linux and macOS run the full
workspace and application fault tests along with terminal navigation tests.
Check the test report for the actual host and worker runtimes.

## Architecture and implementation index

Pi tools and RPC send commands to the same runtime. The CLI can read saved
runs through `RuntimeSource` without starting a live runtime.
Pure contracts and core rules stay independent of Pi and filesystem effects.

```mermaid
flowchart TD
  Pi[Pi tools and Fleet UI] --> Source[RuntimeSource]
  CLI[Headless CLI] --> Source
  RPC[Pi extension event bus] --> Source
  Source --> Runtime[Runtime command authority]
  Source --> Saved[Saved run reader]
  Saved --> Store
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

Use Node 22.19+ and retain the lockfile. Pin direct development dependencies.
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

It checks how the UI handles different widths and palettes during streaming.
It also tests navigation, draft preservation and cleanup. F12 is test
instrumentation. Render requests and actual terminal paint are separate measurements.

The `Live Pinata/Pi contract` workflow uses `OPENAI_API_KEY` on trusted PRs,
`master` pushes and manual runs. Fork/Dependabot PRs skip it. It uses
`gpt-5.4-mini-2026-03-17`, thinking off, at most 256 output tokens and 64 KiB of input
per request. Two assignments permit at most 24 HTTP attempts total, with HTTP retries
disabled. It checks read-only grants, typed reporting, continuation, usage, cleanup
and saved replay. Failed attempts retain request and usage evidence too. Credential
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

`docs:lint` checks reader prose. The agents profile checks spelling, repetition and
terminology in operational inputs. `--changed` covers staged, unstaged and untracked
prose against HEAD. Include branch commits with
`npm run docs:lint:changed -- --base origin/master`.
`node scripts/vale.mjs --json` emits JSON. CI retains both profile reports.

All v1 findings are advisory. Missing tools, invalid configuration and execution
errors fail. Inspect output and fix useful findings. Preserve technical qualifications
when a suggestion changes meaning. Review claims against code and use a humanizer
pass to remove filler, inflated claims and repetitive phrasing while preserving
commands, grants, recovery steps and evidence limits. `.vale.ini` selects rules.
Local terms and vocabulary live under `.vale/styles/`. Use inline code for identifiers.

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
Scale probes are `scale-queue-1000`, `scale-fanin-256`, `scale-batches-8`. Select with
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
successes and failures under `bench/results/` with original-path mapping and filesystem
identity. Direct `bench/run.ts` measures beside `--out`. `--ci` does not select a
medium. Comparisons require matching storage provenance and named profiles.

If an in-process run completes over budget, the runner may retry twice.
It keeps every attempt. Missing measurements, incomplete usage, failed execution or unconfirmed cleanup
fail immediately. Process and Herdr timing is advisory without matching baselines.
Unavailable backends stay unavailable. Mac/APFS profile selection needs observed
filesystem and device proof. Linux limits remain unchanged.

Startup covers committed preparation through the first ordinary workload provider
request. Setup, acceptance, command-to-request and dependency dispatch use different
boundaries. Compaction requests have their own IDs. Totals for elapsed time, CPU and
usage include compaction. RSS samples are lower bounds with host and child coverage labeled.
Heap size after garbage collection can grow with history. Track timers
separately from file descriptors.

The UI target is p95 event/key-to-render-request at most 100 ms with eight scripted
workers. Terminal paint is measured separately. Resource probes require stable owned
counts and confirmed runtime and supervisor cleanup. The HTTP fixture observes closure
of its own idle connections before sampling.

Retain raw cells and incomplete and failed attempts at unique paths. The wrapper
forwards interrupts and waits to save the files. If `SIGKILL` interrupts
the final copy, find the original directory in the synced command status.

When comparing results, match the source, lockfile, scripts and tools.
Check that the runtime, hardware, storage and launcher also match. Compare
only measurements with the same boundaries and coverage. There is no
accepted Windows latency baseline.

To claim a runtime performance improvement, first show that coordination
accounts for at least 10% of the affected path in matched profiles. Report
smaller changes as local improvements. Keep the source files and dependencies
used for the measurement, the raw attempts and the full profile with each result.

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

Check the package contents before release.

- Verify the metadata, README, license, engine and public entry points.
- Look for the subagents skill, five prompts, three presets, examples and JSON catalog.
- Exclude run state, logs, tests, credentials and development dependencies.

The dry run lists source files.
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

Check `npm view pi-pinata name version maintainers --json`. For manual publication,
`npm whoami` must identify `funsaized`. Do not read credential files. Stop if another
project or account owns the package. Registry absence does not reserve a name.
Publish the inspected tarball with `npm publish "./pi-pinata-${RELEASE_VERSION}.tgz"
--access public` using current authentication/MFA.

Check the published version, integrity, repository and maintainers. Download
a fresh tarball and compare its paths and contents with the inspected copy.
Install it in a scratch prefix and load it through an isolated Pi agent
directory. Run `pinata help` and keep the results with the release record.

Inspect failed or uncertain publication before retrying. Existing npm versions must
match integrity. Retry an existing tag with `gh workflow run release.yml --ref
master -f tag="v${RELEASE_VERSION}"`. Never move published tags or overwrite package
versions. Corrective releases, deprecation, unpublishing and dist-tag changes need
their own authorization.

The [mirror workflow](https://github.com/funsaized/pinata/blob/master/.github/workflows/sync-github-package.yml)
downloads the npm artifact and renames the package to `@funsaized/pi-pinata`.
Only the name and manifest formatting change. The workflow uses `GITHUB_TOKEN`
with package write access to publish to GitHub. It checks file contents,
executable bits and other metadata before and after publication. Repeat runs
verify existing artifacts.

The release triggers the mirror immediately. A daily job at 07:23 UTC also
mirrors npm's `latest`. To backfill, run `gh workflow run sync-github-package.yml --ref master -f version="$RELEASE_VERSION"`.
Only npm's current `latest` gets GitHub's `latest` tag. Older versions and
prerelease versions get `mirror` on backfill. Leave existing tags in place and
investigate mismatches before retrying. If the upstream package adds
`publishConfig`, the workflow pauses for review.

GitHub registry installs need authentication even for public packages. Enter a
classic token with `read:packages` only at the password prompt:

```sh
npm login --scope=@funsaized --auth-type=legacy --registry=https://npm.pkg.github.com
pi install npm:@funsaized/pi-pinata
```

Most users can install from npm. Remove the old source before switching because both
copies register identical skills and prompts. New GitHub packages start private. Changing visibility requires separate
authorization, and public visibility is permanent. If authentication fails or
you see a 404, check repository and package access. Leave existing versions intact.

</details>

## License

[MIT](LICENSE).
