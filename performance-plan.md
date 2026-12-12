# Piñata performance plan and lab notes

Work starts at `4f0109f44792d3857668d6faeffa9945c7d5800e` (clean
`feature/nested-model-selection`). The local branch is `perf/system-20261212`.
A detached worktree at `/tmp/pinata-base-20261212` shares the installed, locked
dependencies. Paths below are relative to `bench/results/perf-20261212/` unless
specified. Keep raw attempts there, including failures. The supplied brief,
results and probes remain in `bench/results/performance-prompt-20261212-105552/`.

## What blocks a worker

Pi tools, RPC and embedded commands reach Runtime.execute. Admission serializes
authority, retry and revision checks, definition discovery, model and grant
resolution, resource and workspace freeze, graph validation and durable acceptance.
Each accepted worker keeps its own source attribution and frozen capabilities.

1. The pump claims ready assignments in sequence, subject to cancellation,
   confirmed predecessor cleanup and available capacity. The preparing state,
   attempt and prepare intent sync together. Queued work competes with lifecycle
   writes for the same transaction queue.
2. Workspace preparation runs outside the queue. Preparation evidence, the
   initial inbox, dependency results, continuation and launch intent precede the
   backend call. Both the runtime queue and store writer can delay these steps.
3. Enrollment, session and tool loading lead to an ordinary provider request.
   Compaction can precede that request. Tools, observations, more turns,
   checkpoint, outcome and cleanup lead to settlement. Only confirmed cleanup
   releases capacity and dependencies. Release, outbox delivery and shutdown
   can outlast the last result.
4. Subscriptions publish committed revisions in order. UI projection, live
   queries, activity and composition share host CPU. A render request can
   precede terminal output. Saved views verify the chain and artifacts before
   projecting results. Recovery also fences ownership and validates checkpoints
   against replay.

## Ranked experiments and acceptance

- [x] Inspect the base, full README, style, workflows, v1 harness, budgets,
      evidence and raw samples. Isolate the baseline and reproduce the slow
      worker by rank and exact key.
- [ ] 1. Run the independent baseline (`repro/`), profile admission, queue wait,
      hold, sync, CPU and GC. Cross 1/2/4/8/16 reservations with separate and
      shared barriers. Try speculative selection with revalidation. Aim for
      550 ms command p95 at 64 workers and 10× lower wall time separately.
      Check first, median, last, cancellations, peak memory and starvation.
- [ ] 2. Measure large tool and dependency reads and 10k-entry conversation
      invalidation. Compare bounded buffers, immutable chunks and indexes.
      Target 100× fewer repeated bytes and zero unrelated reloads. Reject any
      cache that hides changed bytes or leaks access. Check Unicode offsets,
      seeks, abandonment, reassembly and bounded envelopes.
- [ ] 3. Reduce repeated durable work. Try grouping independent observations,
      concurrent immutable publication, bounded verification and vectored I/O.
      Stage against private state and publish only after sync. Retain exact
      request recovery, valid partial prefixes, owner checks and fault hooks.
      Compare 1/8/32/64 workers, stress, chain and builder.
- [ ] 4. Scale admission, queue release, inbox and notifications with changed
      entries. Compare queue-1000, fanin-256, batches-8, wide DAGs, follow-ups,
      nested grants and historical scans. Check generated cases against scans
      and baseline effects. Aim for 10× lower ready-to-request tails.
- [ ] 5. Measure saved and live status, exact reads, latest, replay, reopen,
      reconnect and subscription at 1k/10k/100k revisions. Preserve semantic
      replay, corruption errors and immutable public values. Reduce copying
      and repeated verification without trusting derived indexes.
- [ ] 6. Replace per-file Git startup with bounded supervised batch reads.
      Measure 201, 1k and 10k files, duplicates, dirty and committed bases,
      setup, isolated patch preview, apply and rollback. Target 100× fewer
      blob commands and 10× less elapsed time. Keep independent destinations
      and all conflict, user edit, journal and cleanup checks.
- [ ] 7. Profile imports, model registry, bootstrap, sessions, loadouts and
      process handshake. Test code preloading, lazy startup and signal handling.
      Compare cold and warm launches including child resources. Measure typed
      reports, codemode, notices, context and memory. Keep credentials, grants,
      sessions and mutable extension state isolated.
- [ ] 8. Measure Fleet and transcript work per visible frame, streaming,
      navigation and idle. Try layout reuse and narrower invalidation. Require
      p95 request latency within 100 ms at eight workers, fresh state,
      preserved drafts, Unicode, animation and reduced motion. Check actual
      output, reconnect and resize at 120, 60 and 30 columns. Seek a 100×
      elapsed reduction on a long conversation operation.
- [ ] 9. Recheck matched cohorts, adverse cases and regressions. Run focused
      tests per change, full offline suite, static checks, API and reference
      checks, native Pi, package, backend, fault, PTY and prose checks.
      Review the diff, evidence, limits and rejected designs.

Additional hypotheses to test before adoption

- Split the command queue into ordered runs of synchronous transition planners
  separated by ordinary transactions. A pending writer naturally accumulates
  plans with no timer. Predict at least 2× fewer syncs under contention. Discard
  if retries, cancellation ordering or independent errors change.
- For byte-identical JSON, compare native byte equality against hashing and
  reparsing every continuation. Predict at least 2× less CPU for large repeated
  reads. Reject on aliasing, invalidation errors or unbounded retained bytes.

## Measurement rules

Use Node 26.14.0, SDK 1.5.0, native Pi 1.9.1 and Linux x64. Direct v1 results
use btrfs on device 54. Keep tmpfs separate. Time one workload at a time with
the same delay, tasks, launcher and storage. Alternate fresh hosts in at least
five pairs for headline claims. Label warm-up, post-run profiles, sampled RSS,
scripted service, wait times and visible frame evidence separately. Use the
same assignment for all stages of a critical path. Report medians and spread,
retain outliers and distinguish counts from elapsed time. Attribute runtime
gains only when the relevant overhead reaches 10% of the affected path.

Keep the existing v1 execution, usage, resource and cleanup checks, named
profiles and 2× tolerance. Local timing is advisory. Use scripted or HTTP
loopback providers only. No paid calls, remote changes or releases.

## Independent baseline

`repro/runtime.json` recorded 12 successful attempts. Across three fresh hosts
per row, median command p95 and median wall time in ms were 53/214 (one),
411/930 (eight), 6124/8915 (64) and 5142/5845 (stress). At 64 the middle
command p95 worker waited 5522 ms after acceptance. Even eliminating that
interval leaves 602 ms. The 64-worker wall range was 6822 to 9099 ms. Each
attempt synced 2177 frames in 1793 groups. The supplied 5504 ms observation
is a useful reference, but the comparison needs fresh pairs.
