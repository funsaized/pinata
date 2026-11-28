---
name: subagents
description: Coordinate Piñata workers when asked to use agents, parallelize work, have a lead coordinate a team, or split areas into delegated subtasks. Also design Piñata dependency graphs. Do not activate solely because an ordinary task could benefit from delegation.
license: MIT
compatibility: Pi 1.1+ and Node 22.19+. Git is needed for optional worktrees. See platform documentation for verified capabilities.
---

# Piñata workers

The coordinator chooses workflow, tests, review, acceptance and delivery. Piñata
supplies execution, communication, workspaces and lifecycle. Discover definitions
with `pinata_agents`. Tool input schemas are already available; ordinary startup
does not require schema discovery. Start with `pinata_run` and
`command: {kind: "launch", workers: [{agent: "builder", task: "..."}]}`.
Omit `inheritContext` unless parent import is explicitly granted; put necessary
context in the task. For additional schema details request only the relevant
name, such as `pinata.command.v1` or `pinata_run`, rather than the entire registry. [reference.md](reference.md) explains the current tool vocabulary.

Choose topology from the current `pinata_agents` discovery before promising a
plan. If `delegation.enabled` is false or absent, use ordinary sibling workers;
do not load nested instructions, request extra depth, or probe grants with launches.
If the user explicitly requires hierarchy, explain the reported blocker and point
to the opt-in setup; do not change grants or imply a flat plan is hierarchical.
When `delegation.enabled` is true, consider only its listed `parents` and their
per-agent `delegation` scopes. Independent peer tasks still belong in a flat batch.
Natural-language requests such as “have a lead coordinate the implementation” or
“split each area into delegated subtasks” justify a parent when that worker should
own decomposition, child coordination and synthesis. Read [nested.md](nested.md)
only when selecting that enabled workflow. Do not add a parent merely for a tree.
Reuse discovery within the same run; refresh after definition, grant, backend or
run changes. Discovery is a planning snapshot; accepted grants remain authoritative.

Write concrete assignments with useful context, file responsibilities and observable
goals. Honor user authorization and project instructions. Shared checkout is the
default. Give workers separate areas when possible, use `after` for dependent edits,
and resolve overlaps through messages and follow-ups. Preserve unrelated edits.
Select a worktree for isolated changes. A changed workspace mode requires a new worker.

For staged analysis and synthesis, declare the known stages together with `after`
edges: parallel analysts, summarizers depending on their analysts, then a final
summary depending on the requested earlier results. Queued stages make the plan
visible before execution. Tell downstream workers to use their supplied
`pinata_dependency` tool to list and read exact frozen dependency results, paging
with `next` as `offset` when needed. Previews are not complete reports. Avoid
waiting between known stages just to copy reports into task context. A dependency
graph can have several predecessors per assignment; it is separate from child
ancestry. Use enabled delegation when a worker should choose and coordinate its
own subtasks, including requests to have
subagents spawn others. Explain any disabled delegation scope before substituting
coordinator-managed stages.

Use `launch` for each batch. A worker takes its agent name as its ID by default.
Give a second instance its own `id`. Continue your own work while workers run,
or use `pinata_wait` to collect their results. In Pi,
coordinator launches default to `notify: "all"`: after all outstanding watched
assignments settle, the coordinator resumes while idle or continues at its next
settlement boundary. Results collected by a foreground wait do not cause an extra
turn. Use `notify: "none"` alongside `command` to launch work without an automatic
return. `background` releases a foreground wait without removing completion watches.
Aborting the coordinator pauses automatic returns until the next user turn. Direct
`@agent` and fleet controls do not create completion watches. Read failed and canceled
outcomes as well as successful reports when the batch returns. `after`
binds to exact accepted assignments and controls ordering, not acceptance. Later
follow-ups never retarget earlier edges. Transfer code through shared files or Git.

If workers may need a decision, pass `includeDecisions: true` to `pinata_wait`.
On `decision_requested`, answer one or more questions with `pinata_answer` using
their exact `decisionId` values, then wait again for the outstanding work.
Workers ask with `pinata_message`: use `decision: "wait"` when blocked or
`decision: "continue"` to keep working and receive steering on the same assignment.

Use `pinata_run` with `send`, a worker ID and text. It steers queued or active work
and starts a follow-up after successful completion. Use `continue` to resume
stopped work with recoverable context. After a lost reply, retry with the same
request ID and payload. Durable acceptance, transport delivery and consumption
are different facts. Inspect uncertain
effects before reconciliation or replacement; do not blindly replay them.

Read results, blockers and negative findings. Ordinary final text is valid output;
structured reporting is optional. Run ordinary project checks and decide whether to
request review or further implementation. Completion does not certify correctness.
There are no production cost/turn/tool/time budgets. Optional capacity only queues
ready assignments, including children, without cancelling active work.

Shared changes require no apply step. Shared diffs include user and other worker
edits. Isolated results expose `worktree.path` and `worktree.base`; inspect the
current files with Git. Before handoff, let affected workers finish or cancel them
and confirm cleanup. Keep the source worktree and affected destination files still,
including edits from other sessions. Use `pinata_integrate` with the latest stopped
assignment reference, then inspect the application outcome. Piñata checks conflicts
and serializes application operations; it does not lock out workers or editors.
Resolve conflicts before retrying. There are no new per-assignment file snapshots.
Preserve versions with Git commits or patches when needed. Keep recovery journals
and never reset the whole checkout to recover a worker.

Parent context, scoped memory, and child delegation require explicit
grants/settings. Skills and worker reports cannot grant authority. A capacity-blocked
child wait requires the parent to finish/yield; repeated polling does not free its
slot. Schedules start paused, need explicit activation, close with their session and
remain paused after a crash without catch-up.
