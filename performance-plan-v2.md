# Piñata performance study, second round

Work on `perf/system-v2-20261213` starts from v0.2.2, commit
`d5175bc740297f4fc7d640b14957146c4a408607`. The [first study](performance-plan.md)
compares an earlier implementation with `4f0109f`. Its gains belong to the
release. This study compares each change with the release itself.

Local evidence paths below start at `bench/results/perf-v2-20261213/`.
The CI wrapper retains its own batches one directory higher. The original
evidence remains in `bench/results/perf-20261212/`. All providers in this
study are scripted or local loopbacks.

## Questions in priority order

1. **Can a worker start while its peers use tools?** Trace admission,
   reservations, preparation, enrollment, instructions, model recording,
   requests, tool rounds, result, notification and stop. Split writer wait
   from service and measure event loop stalls inside both. Compare removing
   synchronous tool work with scheduling independent preparation and reducing
   writer work. Target setup p50 under the existing 40 ms limit at both 32
   and 64 workers and command to first request p95 under 550 ms at 64 on
   the separate direct Pi profile. Reject a launch win bought with later
   useful results, longer gaps, worse controls or less concurrency.
2. **What survives a finished run?** Repeat 1,000 assignments in one host,
   collect between runs and compare live references with required history.
   Compare reducing transition and checkpoint work with changing the
   lifetime of derived state. Seek flat idle ownership and a 2× reduction
   in completion time. Check concurrent release, notification and stop
   through confirmation.
3. **What does a fresh worker pay for?** Time imports, session creation,
   supervisor enrollment, first tool, reattach and exit separately.
   Compare narrower imports with immutable preparation. Aim to halve cold
   latency. Count setup, resident memory and shutdown. Keep each worker's
   credentials, extensions, permissions, session and workspace separate.
4. **What grows with history?** Compare cold, repeated, concurrent and
   interrupted readers at 1,000, 10,000 and 100,000 revisions. Trace the
   last of 128 continuations. Compare avoiding repeated parsing with
   sharing verified work across readers. Seek 10× where callers repeat
   the same work. Verify every trust boundary, including replaced bytes,
   old cursors, historical receipts and interrupted writes.
5. **What does each checkout really need?** Separate Git reads, traversal,
   content checks, copy, sync, setup, worker execution, inspection, apply,
   rollback and disposal. Compare batching with filesystem cloning and
   independent portable copies. Aim to halve freeze and preparation time
   on 10,000 dirty files. Preserve conflicts, edits and the recovery log.
6. **When does the terminal actually change?** Compare render requests
   with recorded output at 120, 60 and 30 columns. Check contention,
   reconnects, focus, drafts, navigation, motion and both palettes. Test
   selective invalidation against cheaper layout. Keep the 100 ms p95
   request target and inspect the frames by hand.

## How a change earns its place

Keep the existing profiles, gates, attribution and retries. Use single
runs and instrumented copies to locate costs. For comparisons, alternate
the two orders in at least five fresh process pairs on the same medium
with matching dependencies, providers and cache treatment. Report
medians, paired ratios and spread. Increase repetitions when uncertain.
Check time through cleanup, CPU, RSS, collected heap, event loop delay,
requests, evidence and survivors alongside the target metric. Reverse
promising changes individually. Reject unmeasured complexity.

Do not infer provider performance from these tests. A worker's setup
starts at backend entry. Spawn includes work since committed preparation.
Command latency also includes admission and queueing. Each ends at that
worker's first ordinary request. Provider intervals can overlap other
work. Keep the repository's attribution rule separate from elapsed time.

A candidate must preserve grants, model precedence, parent inheritance,
session isolation, dependency order, cancellation, durable receipts,
recovery and cleanup. Compare controlled cases and cancellation phases
with the release, inject faults, exercise native Pi and the package, and
run the repository checks across the available Node versions. Report
timing failures even when correctness passes.

## Release reproduction before implementation

Linux x64, Ryzen 9 5900XT, Node 24.19.0, native Pi 1.5.0, locked
dependencies. See `release/{revision,env,lock.sha,run.sh,status,baselines}`.
The strict wrapper used `/dev/shm`. All 12 attempts completed. Only
the six setup medians below failed. Each column is one attempt in ms.
The retained batch starts with `../v2-base-strict-2026-12-13T10-49-48`.

| Workers | First | Second | Third | Effective limit |
| ------: | ----: | -----: | ----: | --------------: |
|      32 |  58.9 |   59.7 |  58.4 |              40 |
|      64 | 152.0 |  137.2 | 115.7 |              40 |

Separate direct runs on Btrfs give these starting observations in ms.
Each row is one cell. The last column includes cleanup inside the cell.
The outer command also pays for loading the harness and collecting
evidence. Command and setup percentiles cover workers within the cell.

| Host and workload  | First request | Command p95 | Setup p50 | First settlement |   Wall |
| ------------------ | ------------: | ----------: | --------: | ---------------: | -----: |
| Pi 1               |            35 |          35 |        11 |              141 |    156 |
| Pi 8               |            72 |          98 |        41 |              280 |    348 |
| Pi 32              |           121 |         428 |       170 |              789 |    929 |
| Pi 64              |           158 |       1,004 |       189 |            1,315 |  1,677 |
| Node 64            |           195 |       2,119 |       389 |            2,675 |  3,035 |
| Process 1          |           748 |         748 |       717 |            1,137 |  1,163 |
| Node queue 1,000   |         1,139 |      32,738 |        39 |            1,322 | 34,595 |
| Node fan-in 256    |           381 |       7,086 |       205 |            1,293 |  7,699 |
| Node eight batches |           835 |       1,769 |       177 |            1,839 | 13,162 |

Eight steering messages during launch took 77 ms to acknowledge, 541 ms
to reach transport, 558 ms to reach the provider and 1,099 ms to record
consumption at p95. With 64 already streaming those values were 29, 55,
82 and 189 ms. Both cases recorded 72 calls and 1,601 revisions.
See `release/{launch,together}.log`.

The original probes reproduced exact pages with 553,677,300 logical
bytes read for tools and 121,222,321 for dependencies. No unrelated
transcript queries started. One Git batch read the 201-file fixture.
See `release/probes.log`.

## Investigation log

The instrumented Pi run in `trace-base/{summary,coverage}` spent a mean
122 ms in setup at 64 workers. Enrollment took 38 ms, instruction
capture 26 ms and model recording 51 ms. Over the 837 ms to the last
first request, event loop pauses overlapped 595 ms. Journal sync
overlapped 13 ms. These are overlapping intervals, so adding the two
would double count time. First isolate what runs between callbacks.
