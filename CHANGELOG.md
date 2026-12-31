# Changelog

## Unreleased

- Resume a Pi session to reconnect supervised workers and inspect interrupted
  conversations, including when another host still controls the run. Review
  held work before releasing the queue with `pinata_recover`.
- Fleet’s **Leave running** action lets you confirm which supervised workers
  may continue spending tokens after you disconnect. Ordinary quit still
  stops workers.
- Recovery checks in-process cleanup evidence before settling a retained
  outcome. Older attempts with incomplete evidence remain unconfirmed.

## 0.2.4

- Blocking questions now interrupt `pinata_wait` by default. In Pi, a watched
  worker can wake an idle coordinator for an answer. Progress updates and
  questions that let the worker keep going stay quiet.
- Breaking change. Piñata no longer stores or injects worker or project notes.
  Remove `memory` from grants and worker requests, and `pinata.memory` from agent
  definitions. The memory tools and `/pinata-memory` command are gone.
- Finish active runs before upgrading. Use the previous version to inspect runs
  that contain the old grants. Existing notes stay on disk. Follow-ups still
  restore the worker’s Pi conversation.

## 0.2.3

- Steering messages reach workers sooner during team launch and while other
  workers stream. Stopping queued assignments and retrying completion notices
  take less time on large runs.
- Concurrent retries of the same notice wait for Pi to finish sending it
  before checking delivery. This prevents a false `undelivered` result when
  Pi pauses between messages.
- Reattaching to a process worker uses less memory when its command history
  contains large inputs. Closing a run releases more of its cached history.
- Read successive pages of long saved conversations and large dependency
  results faster by reusing verified work.
- Inspect, apply and roll back large worktree patches with fewer file copies.
  Conflict checks and recovery journals still protect local edits.
- Run `pinata schema` and `pinata tools` without installing Pi. Defining an
  agent no longer loads the worker runtime.
- Fleet reuses unchanged rows during searches. Conversations render long tool
  output a page at a time and keep the worker ID, read-only status and context
  percentage visible at 30 columns.
- Named palettes improve contrast for code and native tool cards. Choose
  `inherit` to keep Pi's colors.

## 0.2.2

- If a parent sets `model` in `pinata_children`, the host must now grant that
  exact provider, model ID and thinking level in `delegation.models`. Omit
  `model` to use the configured selection. Coordinator overrides still work.
- Nested workers inherit their immediate parent's model and thinking level
  when the agent configuration, agent definition and run default supply no model.
- Press `d` in Fleet or use `pinata status --latest --human` to see where a
  worker's model came from and whether the backend reported a different choice.

## 0.2.1

This release packages the changes from the `v0.2.0` Git tag. An earlier npm
publication on October 5, 2026 had already used version 0.2.0.

- Try `/pinata demo` in Pi or `pinata demo` in a terminal. Practice steering a
  worker and following a handoff offline, without spending tokens. The Relay
  starter uses your selected Pi model by default.
- Follow active workers on animated candy trails. Fleet shows outcomes as soon
  as they arrive, stops animating hidden rows and opens settled runs on Finished.
  Compact layouts keep questions, dependencies and cleanup visible.
- Read grouped results in Pi and reopen the exact assignment from its receipt.
  Inspect current worktree changes alongside earlier application and recovery
  receipts.
- Find saved runs with `pinata runs`. Use `pinata status --latest --human`
  for a readable summary or `pinata view --latest` to browse the run.
  Check the local setup with `pinata doctor` and `pinata config explain`.
- Reduce the coordinator's request size by sharing identical fields in the
  `launch` and `create` tool schemas. Both commands keep their existing validation.

## 0.1.2

- Group journal writes during worker launch to reduce disk syncs. Event replay
  copies only the frames after the requested cursor.
- Send dependency previews to process and Herdr workers by default. Workers can
  still retrieve full results on demand. Custom bootstrap hooks keep full briefs.
- Recover worker slots left occupied by a crash before workspace preparation began.

## 0.1.1

This release packages the changes from the `v0.1.0` Git tag. npm had already
reserved that version number for an earlier publication.

- Herdr workers run interactive Pi sessions in their own workspaces. Press Enter
  on a running worker in Fleet to open its workspace. Piñata closes the worker
  pane after saving the result. Fleet's completion animation also finishes sooner.
- Workers using `process` or `herdr-pi` survive an unexpected coordinator exit
  by default. Set `lifetime` to `attached` to tie a worker to its coordinator.
- Use `launch` for the first batch of workers and for later additions. Each worker
  takes its agent name as its ID unless you supply one.
- Use `send` to steer a queued or running worker or start a follow-up after
  successful completion. Use `continue` to resume stopped work.

## 0.0.9

- Preview palette choices on a sample worker row and warning in `/pinata palette`
  and `/palette`. Refresh named palette colors and adapt them to truecolor,
  256-color and plain terminals.
- Update the installation and quick-start guidance, and add a collapsible gallery
  showing every palette.

## 0.0.8

- Workers can ask the coordinator for a decision and either wait for an answer
  or keep working. Use `pinata_wait` with `includeDecisions: true` to return when
  a targeted assignment or one of its descendants asks a question. Use
  `pinata_answer` to answer one or more questions together. Saved runs retain
  the exchange.
- The fleet marks open questions with `?`. Press `d` to read the exchange.
  The inspector shows live model and tool activity from both Pi backends.
  Arrow keys follow fleet branches and dependency rows.
- The completion animation keeps worker text visible until it passes over it.
  Results are available in Finished while the animation runs. If a model hits
  its output limit before reporting, Piñata records a failure and keeps the
  partial response.
- Type `@` in the coordinator editor to find workers and agents before file
  matches. Both editors suggest slash commands for the current context.
  Invalid worker commands stay in the draft, and extra arguments to `/stop`
  are rejected before it acts on the selected worker.
- Open the searchable picker with `/pinata palette`. Browse schemas locally
  without using coordinator model context. Result cards reopen the original
  run and assignment even when another run reuses a worker name.

## 0.0.7

- Press Right to browse dependency groups, Enter to open a linked conversation,
  and Escape to return to the same fleet row. Completed groups start folded, and
  icons mark running, queued and completed work.
- Read grouped execution, handoff and resource details in the inspector.
- Open worker conversations with Pi’s thinking and tool output settings. Folded
  dependency cards show the assignment and result information.

## 0.0.6

- Press `b` to visit a dependency and return to the original fleet selection.
  A brief candy animation shows which worker became ready. ASCII and reduced
  motion use a stationary arrow.
- Reuse assignment indexes and fleet projections when navigating long runs.
- Inspect finished results and worktree patches from the fleet. Expand a folded
  completion card to read its report and cleanup evidence.
- Try `pinata demo` to steer a scout and release a queued reviewer offline.

## 0.0.5

- Add a fleet inspector and project run browsing.
- Show addressed messages in worker conversations. Keep sidebar previews stable
  during refresh, coordinate agent colors across detail views and use the shared
  activity trail in the fleet.
- Remove the coding arena and its evaluation guidance.
- Give the default reviewer shell access for Git inspection and assigned checks,
  with instructions to leave source files and commits untouched.
- Keep all schema families at v1, including command discovery and the API catalog.

## 0.0.4

- Resume Pi coordinators when all watched assignments settle. Persist exact
  assignment watches, aggregate batch outcomes, suppress results already collected
  or consumed, and pause automatic returns after coordinator aborts. Use
  `notify: "none"` to opt out of an automatic return.
- Add session-scoped `pi.events` RPC for fleet control, queries, cancellable waits,
  recovery and durable notification acknowledgment. Publish assignment lineage,
  observed model selection, usage and cleanup events without exposing full prompts.
- Remove job documents, CLI execution and remote controls, socket attachment and
  active scheduling. Keep saved-run inspection and inert replay of historical
  schedule records, accepted assignments and recovery evidence.
- Replace checkout writer gates with application locks. Coordinators arrange
  workspace handoffs; apply and rollback retain conflict checks, journals and
  recovery evidence while ordinary workers remain free to edit.
- Allow embedded hosts to supply a workspace lifecycle port for environment setup
  and cleanup. Add host, RPC-client and event-observer integration examples.
- Preserve accepted receipts and collected results when completion tracking fails.
  Restore missed RPC completion watches on retry and resume settled work exactly
  once. Include exact recovery queries when tool output paging fails.
- Remove Ctrl+Left/Right screen bindings so they remain available for editing
  words. Update recovery guidance for saved inspection and abandoned owner claims.

Migration: move job `{workers, config}` into a canonical `create` command with a
durable request ID, submitted through Pi tools, extension RPC or an embedded host.
Use command schema `pinata.command.v1`. Replace `attach` with `view` and omit
`--saved` from inspection commands. `AttachedSource`, `startIpcServer`, job/IPC
schemas and scheduling tools are removed; integrations own external timers and
transports. Stop older runs and finish pending applications or uncertain helper
cleanup with their original version before sharing the checkout with 0.0.4.
Retain historical journals and artifacts. See the README's simplification migration
and recovery sections for details.

## 0.0.3

- Hide finished fleet work after confirmed cleanup, with `h` to restore history
  and `w` to toggle waiting work. Preserve active-child ancestry, uncertain cleanup,
  message drafts and navigation.
- Reduce viewer, transport and history overhead with incremental UI state,
  paginated conversations, shared history chunks, assignment indexes, direct JSON
  IPC, compile/schema caching and grouped durable journal writes.
- Separate live process activity from retained lifecycle, usage, results and
  cleanup evidence. Recover missed notifications through reconciliation.
- Add durable worker messages to coordinators, parents and pending peers without
  ending assignments or starting extra coordinator turns. Target new notices
  without repeatedly retrying the whole uncertain outbox.
- Apply current files from the latest stopped worktree. Remove automatic
  assignment snapshots and completion commits while preserving conflict checks,
  writer exclusion, journaled apply/rollback and retained legacy recovery.
- Retain application evidence beside the checkout journal so later runs can
  recover earlier operations. Import missing legacy blobs through the originating
  run after verification.
- Fix completed-conversation follow-ups, concurrent fresh-history verification,
  final-report termination and request ordinal gaps after oversized messages.
- Exercise valid lifecycle events in the offline terminal validator and report
  each recovery fault case with its own timeout, cancellation and diagnostics.
- Remove obsolete internal review and performance follow-up documents.

Migration: new requests no longer accept snapshot `inputs` or `observeWorkspace`,
and `pinata_changes` is no longer registered. Inspect `result.worktree` with Git
before requesting integration. Replace old schedules that contain snapshot inputs.
Keep originating run artifacts until legacy application evidence has been imported.

## 0.0.2

- Keep checkout gate identity stable when device numbers change, with explicit
  repair and retained ownership evidence.
- Validate agent skills and resources before launch and report the failing path.
- Keep the animated fleet tree while aligning status, queued dependencies and
  model settings. Use the terminal width for tasks and selected details.
- Clarify stop scopes, background waits and read-only controls. Preserve message
  drafts after invalid commands and show context-specific help and shortcuts.
- Add cancellable search, scrollable definition previews and page scrolling in help.

## 0.0.1

- Run subagents through one runtime shared by Pi, the headless CLI and viewers.
  Commands, events, configuration and stored data use version-1 schemas.
- Use shared workspaces by default, with optional worktrees and conflict-checked,
  journaled apply and rollback. Preserve partial work and user edits after failure
  or cancellation.
- Retain assignment identities, immutable dependencies and recovery evidence.
  Supervised process workers support explicit recovery and host survival.
- Configure agents, tools, models, skills, context, scoped memory, nested
  delegation and session schedules. The coordinator owns testing, review and acceptance.
- Steer conversations through the fleet UI, worker mentions and addressed-input retry.
- Measure coordination overhead with scripted and loopback benchmarks. The coding
  arena retains complete trials and distinguishes correctness from workflow evidence.
- Target Linux, macOS and Windows, with a packaged C# Job Object launcher for Windows.
- Include advisory Vale checks for documentation and agent instructions.
