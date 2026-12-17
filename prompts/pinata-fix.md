---
description: Delegate a concrete fix and finish with coordinator checks.
---

Use Piñata for this requested fix: ${@:-the requested change}.

Use `pinata_agents` to check available agents and grants. Start workers with
`pinata_run` and a `launch` command. Give each worker a concrete assignment.
Use the shared checkout by default or a worktree for patch isolation. Inspect
the changes, run relevant checks and request review when useful. Use `send` for
steering or a follow-up and `launch` for another batch.

Keep working or wait with `pinata_wait`. When a worker blocks on a question,
answer with `pinata_answer` using its `decisionId`, then resume the wait.
Check failures, cancellations and cleanup. Decide acceptance and delivery
from the evidence.
