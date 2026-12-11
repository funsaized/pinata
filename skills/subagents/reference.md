# Tool patterns

Pi supplies tool input schemas automatically.
For additional details, call `pinata_status` with `query: {kind: "schemas", name: "pinata.command.v1"}`
to inspect the current command union. `pinata_agents` discovers frozen-definition
inputs and effective launch grants. Coordinator tool details retain
`pinata.surface-reply.v1`, except `pinata_page`, which returns
`pinata.tool-page-reply.v1`. Model-facing agent discovery uses a compact `agents`
projection, including an effective `delegation` summary and each definition's
`handoffs`. Plan child work only for an enabled parent in that summary. Unnamed
schema discovery uses `schema_index`. Query `definitions` for full instructions
or request a named schema for its content. Inspect rejected receipts and
application results.

Use this request to start a worker with `pinata_run`.

```json
{
  "command": {
    "kind": "launch",
    "workers": [{ "agent": "scout", "task": "Trace the parser and its tests." }]
  }
}
```

Use `launch` again for later batches. This worker takes
the ID `scout`. To message it, call the same tool with the following command.

```json
{
  "requestId": "map-follow-up-1",
  "command": {
    "kind": "send",
    "worker": "scout",
    "text": "Inspect the error paths and missing checks."
  }
}
```

`pinata_steer` takes `worker`, `messageId`, `text` and optional `requestId` for the
current assignment. `pinata_wait` selects workers or exact `targets`. Use `next: true`
for the next pending completion. Aborting a wait leaves workers running. If
workers may need a decision, pass `includeDecisions: true`. On
`decision_requested`, send the returned `decisionId` and answer text in
`pinata_answer`'s `answers` array, then wait for the remaining targets.

`pinata_status` supports exact results/conversations, receipts, events, configuration,
definitions, schemas and application operations. Isolated results include
`worktree.path` and `worktree.base` for inspection with Git. `pinata_integrate` takes
the latest stopped assignment `ref`, `destination` and optional request ID; it
applies current files. Query the accepted receipt's `operationId` to observe
application completion.
`pinata_cancel` selects assignment/worker/run scope and preserves partial output.

Workers with delegated authority use `pinata_children`, `pinata_child_status` and
`pinata_child_wait`; they never receive a root source or token. Optional memory
tools use a bound scope and CAS revision. See
[the tool reference](../../README.md#tools) for availability and paging, or
`pinata tools --json` for complete generated schemas.

For report synthesis, use `after` to declare dependencies. Workers can read their
exact predecessors' frozen results with `pinata_dependency`. Use `context` for
additional quoted evidence. Transfer code through shared files or ordinary Git
operations. Snapshot `inputs` and `observeWorkspace` are no longer accepted.
An upstream assignment with unconfirmed cleanup keeps its exact dependents
queued until explicit reconciliation. A later follow-up does not retarget those
dependencies.
