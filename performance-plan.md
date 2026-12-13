# Piñata performance plan and results

This review compares `perf/system-20261212` with `feature/nested-model-selection`
at `4f0109f44792d3857668d6faeffa9945c7d5800e`. The final measurements
use `a55effccf275013c3cd5201e939554c9d5415961`. Later changes cover
documentation and test cleanup. The benchmarks used only scripted
or loopback providers. The separate live CI check tests the Pi contract.

[Results](#result-at-a-glance) ·
[Backlog](#remaining-work-in-priority-order) ·
[Verification](#verification-and-compatibility) ·
[Benchmarks](#original-benchmark-on-the-reviewed-code) ·
[Terminal](#what-reached-the-terminal) ·
[Additional workloads](#checks-beyond-the-standard-workloads) ·
[Reproduction](#how-to-repeat-the-comparisons) ·
[Experiment log](#what-blocks-a-worker)

## Result at a glance

Queuing 128 isolated workers took a median of 981 ms. The host
captured their common base once and read Git objects in batches.
[Queuing and cancelling the team](#cancelling-128-queued-worktrees)
was at least 125× faster in every pair, including startup and
inspection after close. [Running a smaller team to completion](#when-the-worktree-team-runs)
was 5.76× faster.

| Operation                                                                | Pairs |   Before |   After |         Speedup (range) | Evidence                              |
| ------------------------------------------------------------------------ | ----: | -------: | ------: | ----------------------: | ------------------------------------- |
| Queue 128 worktree plans through the durable receipt                     |     5 | 381.70 s | 0.981 s | 401.02× (354.57–432.58) | `team-final128/`                      |
| Same process, startup through retry, cancellation, close and inspection  |     5 | 390.04 s |  2.62 s | 149.48× (125.15–166.75) | `team-final128/`                      |
| Four peer updates, each through composition of a 10,000-entry transcript |     5 | 1,585 ms | 1.59 ms |      1,012× (861–1,243) | `accept-probes-repeat/*-transcript.*` |
| Same transcript, startup through all updates                             |     5 |   3.34 s |  0.38 s |       8.81× (6.77–8.86) | `accept-probes-repeat/*-transcript.*` |
| Apply one file, 1,000-file dirty checkout                                |     5 |  17.18 s |  0.96 s |    17.56× (16.90–18.12) | `accept-probes-repeat/*-patch.*`      |
| Same checkout, fixture through rollback and close                        |     5 |  47.02 s |  7.34 s |       6.32× (6.21–6.53) | `accept-probes-repeat/*-patch.*`      |
| Fixture through patch, rollback and close, 10,000 files, dirty source    |     5 | 423.38 s | 21.78 s |    18.98× (18.33–20.13) | `workspace-10k-pairs/*-dirty-*`       |
| Same workflow, committed source                                          |     5 | 621.28 s | 19.66 s |    31.28× (31.02–31.61) | `workspace-10k-pairs/*-committed-*`   |
| Second verified reader, 100,000 revisions                                |     5 |  13.14 s | 66.2 ms | 197.40× (176.94–205.36) | `history-final/*-saved.*`             |
| First saved open, 100,000 revisions                                      |     5 |  12.98 s |  1.86 s |       7.10× (6.56–7.38) | `history-final/*-saved.*`             |
| Saved checks including both readers and process startup                  |     5 |  26.91 s |  2.27 s |    11.66× (11.09–12.55) | `history-final/*-saved.*`             |
| Pi, 64 workers, command to request p95                                   |     5 |   4.78 s |  1.16 s |       4.12× (2.99–5.36) | `accept-matrix2/pi-*`                 |
| Pi, 64 workers, through cleanup                                          |     5 |   6.02 s |  1.92 s |       3.08× (2.44–3.87) | `accept-matrix2/pi-*`                 |
| Node, 1,000 assignments, eight slots, through cleanup                    |     5 |  84.62 s | 33.48 s |       2.56× (2.40–2.66) | `accept-matrix3/big-*`                |
| Eight worktrees, through cleanup                                         |     5 |  16.15 s |  6.76 s |       2.35× (2.17–3.45) | `accept-matrix4/workspace-*`          |
| Eight streams in the native Pi TUI, through cleanup                      |     5 |   3.24 s |  2.40 s |       1.36× (1.30–1.69) | `accept-matrix2/tui-*`                |
| One process worker, through cleanup                                      |     5 |   1.47 s |  1.21 s |       1.21× (1.13–1.22) | `accept-matrix2/process-*`            |
| Pi, one worker, command to request                                       |     5 |    56 ms |   53 ms |       1.03× (0.96–1.23) | `accept-matrix2/pi-*`                 |

The 128-worker comparison keeps one slot busy. The host accepts
128 queued worktrees in one command, retries that command, adds
another worker, cancels, waits, closes and verifies the saved run.
Only the slot holder calls the provider. The repeat history read
rechecks the journal while a previous reader is still reachable.

**The 10× launch target and the 550 ms goal remain open.**
Linux tests and the standard CI benchmarks passed.
[Strict timing failed](#why-setup-still-misses-its-budget) on both
revisions. Setup at 64 workers got slower. So did the first Node
result and short steering bursts during launch. With the same workers
already streaming, the p95 for eight messages to reach checkpointed
consumption improved 13.64×. The [steering tests](#steering-one-worker)
report both schedules. The v1 harness, budgets and CI tolerance are unchanged.

## Review guide

- Start in `engine/runtime/execution.ts` to follow a launch. The pump
  reserves the first ready worker separately, then up to four per turn.
  It still checks capacity, cancellation, ownership and dependencies.
  Follow the calls to `engine/runtime/index.ts` to see when an effect
  can run.
- Read `engine/core/state.ts` alongside `engine/storage/`. One writer
  stages transitions on private state. Independent observations can share
  a sync. Readers see every revision in order after the sync. Recovery
  checks the journal and referenced artifacts, then compares checkpoint
  contents with replay.
- In `engine/workspace/`, consecutive eligible requests in one command
  share a frozen base. Each worker gets its own destination. Git reads
  blobs in supervised batches. Patch application in `engine/application/`
  keeps its serialized journal, conflict checks, recovery evidence and
  rollback.
- In `engine/sources/` and `engine/runtime/queries.ts` readers can
  reuse validated data after checking the bytes again. Each keeps its
  own authority and cursors. Fleet and the transcript in `engine/ui/`
  can reuse layout work and skip redraws without dropping commits.
- The original benchmark drivers and budgets are unchanged. See the
  [performance guide](README.md#performance) and the
  [reproduction commands](#how-to-repeat-the-comparisons).

Evidence paths are relative to `bench/results/perf-20261212/` unless
specified. The brief and supplied measurements are in
`bench/results/performance-prompt-20261212-105552/`. Both directories
are ignored. The [experiment log](#what-blocks-a-worker) records
earlier revisions, rejected designs and failed attempts.

### Reading the numbers

The direct comparisons used Linux x64, Node 26.14.0, the locked SDK
1.5.0, a Ryzen 9 5900XT and btrfs. The native launcher was Pi 1.9.1
unless a row names a different one. Each pair used the same harness,
workload, lockfile, storage, launcher and settings. Each side ran in a
fresh process, alternating which ran first. Timing runs were serial
on a developer machine. Treat the times as advisory.

Arrows compare medians. Speedup is the median of the paired before/after
ratios, which can differ from the ratio of medians. Parentheses show
the full observed range of ratios. A ratio below 1 means the branch
took longer. Times are milliseconds unless indicated.
Each p95 or p99 comes from one run unless labeled pooled. Path
breakdowns follow the actual worker at p95.

The v1 workload starts after a successful warm-up and ends after cleanup.
Whole-process figures include startup, warm-up, checks and component
probes. The resource sampler tracks the process tree every 20 ms via
`/proc`. Short-lived children and peaks between samples can escape it.
Summing RSS can count shared pages more than once. Whole-process CPU
includes children the operating system accounts for at exit.

## Remaining work in priority order

1. **Protect interaction during launch.** The strict setup p50 gate
   still fails at 32 and 64 workers. At 64, short bursts of steering
   can arrive later and cancellation can take longer to acknowledge.
   The first Node result also arrived 440 ms later at 64 workers.
   Profile the synchronous portion of approved search calls and the
   wait for a writer during enrollment. Try reducing work inside
   those turns, then measure launch, tool replies, first settlement,
   controls and event-loop lag together. Keep the original 40 ms setup
   limit including tolerance and the 100 ms UI request target.
2. **Repeat the timings on controlled hardware.** Keep native APFS
   timings separate. The [macOS and Windows checks](https://github.com/funsaized/pinata/pull/38/checks)
   exercise file replacement, process ownership, job cleanup and
   package installation. They leave the strict timing question open.
3. **Track the cost of finishing a worker.** Compare the heaps after
   repeated 1,000-task queues on a single host. The first queue retained
   an extra 9.5 MiB after collection. Separate live session data from
   caches. Trace concurrent stop calls through release and notification.
   Cleanup took longer per worker on several large runs even as
   the last worker finished earlier.
4. **Reduce the startup floor.** Profile the remaining process
   imports and authenticated enrollment in the installed layout.
   Include a cold cache, the first real tool call, idle resources,
   reattachment and shutdown. A permanent warm worker would change
   the ownership model and carry an idle memory cost.
5. **Keep long sessions responsive.** Investigate the first verified
   scan, especially schema validation and replay, and the full
   recheck of large artifacts on every continuation. Accept a faster
   index only if an edited byte, stale cursor or wrong authority
   still fails. Test repeated and abandoned readers together.
   For live follow-ups, compare admission, session restore and
   checkpoint cost at fixed intervals. Reaching the provider took
   about 50 ms longer by the end of the 128-round run.
6. **Improve narrow screens and mixed themes.** Preserve read-only
   status and identify the worker without relying on the end of its ID.
   Check truncation of context percentages at 30 columns and contrast
   on native tool cards with a light Piñata palette. These issues
   also appear on the original revision.
7. **Shorten first worktree setup.** On a dirty 10,000-file checkout,
   the first freeze and preparation with setup each took over five
   seconds. Trace writing, syncing and checking newly materialized
   files separately. Compare overlapping those steps for independent
   files with the current grouped operations. Keep the checks for
   edits, replacement and cleanup after a failure.

The [experiment checklist](#ranked-experiments-and-acceptance) tracks
which experiments ran. The measurements show where they fell short.

## Verification and compatibility

At `a55effc` the complete `npm test` suite passed three times on
Linux x64. Each run included all 91 apply and 78 rollback cases.
The seven skips on each run cover Windows Job Objects.

| Node    | Native Pi for the smoke tests | Passed / failed / skipped | Sum of suite times |
| ------- | ----------------------------- | ------------------------- | -----------------: |
| 22.19.0 | 1.1.0                         | 874 / 0 / 7               |              230 s |
| 24.19.0 | 1.1.0                         | 874 / 0 / 7               |              210 s |
| 26.14.0 | 1.9.1                         | 874 / 0 / 7               |              184 s |

`npm run check`, the public API check and the generated reference check
passed on all three. Oxlint reported five existing warnings in the
workspace code. Each launcher ran five assignments and ten commands
with a scripted provider. The separate installed-package smoke ran
five assignments and 40 commands. It checked the real tarball,
public imports, the installed CLI and the runtime dependency on Zod.
See `ship-node{22,24,26}/`.

After the documentation update, the full suite passed again.
The tarball check caught a relative README link to this source-only
plan (`ship-doc-final/package.log`). The README now names the file
in a source checkout. The list of files in the package and the checks
are unchanged. See `ship-guide{22,24,26}/` for the repeat runs.

The two Linux CI profiles used native Pi 1.5.0 and `/dev/shm`.
On **each** of Node 22 and 24 the original wrappers passed all
eight engine cells, ten process cells and one attached Pi cell.
Together that covers 472 measured assignments. Each copy matched
its original report. Checks covered the source digest, usage, completed
syncs, closed runtime, released leases and supervisor cleanup. See
`ship-ci{22,24}/` and `bench/results/ship-ci{22,24}-*.batch/`.
The CI workflow treats timing as advisory. The separate
[strict timing run failed](#why-setup-still-misses-its-budget).

The installed Pi 1.9.1 checks are in `ship-ci26/`. The ordinary
`npm run bench` passed eight cases with 183 assignments. The viewer
probe passed three times, handling 3,000 activity events per run.
It measures composition. Terminal checks appear below. The
coordinator sent 22,305 bytes with all 11 tools and 1,867 without the
extension. Discovery content took 2,901 bytes and details 4,913.

The native launcher used Bun 1.4.4. The process worker used the
selected Node. The Herdr pane resolved `node` on the server and
ran Node 26.14.0 in all three tests. I repeated the smoke in private
Herdr sessions with Node 22 and 24 (`ship-herdr-native-22.19.0/`
and `ship-herdr-native-24.19.0/`). Both workers used the selected
version each time. Each test checked the typed report, usage,
confirmed cleanup and pane output. Both sessions returned to their
original workspace lists and both temporary servers exited cleanly.

These local Linux checks cannot establish live model quality, token
savings or power-loss behavior.

The [first PR run](https://github.com/funsaized/pinata/actions/runs/49090086304)
passed on Linux and macOS. All four Windows jobs timed out after
two supervision tests tried to remove a running worker's current
directory (`EBUSY`). Linux allowed the same removal and both tests
passed. The fixture now stops the worker before removing its directory.
Both tests check the stop receipt. On Linux with Node 22, 24 and 26,
each worker exited before removal even after an injected assertion
failure. See `merge-38-win/` and the
[PR checks](https://github.com/funsaized/pinata/pull/38/checks).

### What the final review caught

An outbox-only host could release ownership while a dispatch intent
was still syncing. A regression test blocks that sync, closes the host
and reopens it. `322ac65` drains the claim and its observation, keeps the
unsent attempt uncertain and retries the same ID with a deduplicating
port. See `check/accept-notice-red.out`.

In Fleet a private projection reused its assignment table. Checking
the table's identity missed a new follow-up. `92ca601` also checks the
sequence number. The list and search include the new assignment.
An open stop menu closes before its scope can change.
See `check/accept-fleet-red.out`.

All 110 cells of a preliminary run at `295d040` completed. I edited
a local shell driver during the run and broke its last summary step.
Both the original parser and a stricter count and provenance check
passed against the raw reports (`accept-matrix1/*-original-report-recheck`
and `*-checked.table`). The final comparison ran from a frozen copy
of the driver.

### Linux process cleanup

The fifth Node 24 process pair finished the eight worker assignments.
A later idle check ended with **unconfirmed cleanup** for `idle-1/3`.
That invalidated the cell and the job. The guardian could not parse a
negative process group in a Linux process table scan. The other findings
in the report include missing metrics from that failed run.

The regression test reproduced the schema error. On the same machine,
a probe read the state of one short-lived child at a time. For 25 of
739 children a read caught state `X` with process group and session
both `-1`. The next open reported `ENOENT` in all 25 cases.
See `linux-group-repro/groups.json` and `check/linux-group-red-visible.out`.

`a55effc` reopens a PID's stat file once on group `-1`. Only
`ENOENT` or `ESRCH` establishes disappearance. A live process on
the second read still participates in the group and escape checks.
An unresolved group or I/O failure still prevents confirmation.
The new test covers full scans and individual observations.
All 45 supervision and process tests passed on each of Node 22, 24
and 26 (`linux-group-tests/`).

The failed cell remains in `bench/results/accept-ci24-process-*.batch/`
under `report.json.cells/21ceb4a1-a769-4ef0-8395-9cee2fdbcfd0/`.
A separate membership check found no surviving activity for the
enrolled processes (`check/linux-group-after.json`). The CLI still
showed the original interrupted result and unconfirmed cleanup at
revision 81. All 146 retained files were unchanged after inspection
(`linux-group-inspection/`).

The first full repeat with the fix (`accept-ci24fix/`) passed all
ten process cells, including their post-run checks. That is 45 measured
assignments. The original failure remains part of the review.

### Interleaving cancellation with a running worker

An exact retry returns the original cancellation receipt. It says nothing
about which worker has finished writing its next record. A queued result
can sync while the active worker is finishing its preparation or checkpoint.

The first comparison (`cross-verified3/`) matched 41 of 43 cases. In
two cases the test released a held worker after retrying cancellation.
The original put the queued result before the active worker's workspace
records or checkpoint. The branch put it afterwards. The same difference
appeared in every one of 20 repeats (`cross-race1/`). Moving queued result
publication outside the command queue lets other observations proceed
during the artifact write.

The full mismatch remains in `diff.txt`. A separate check removed just the
queued settlement from each event list, compared the settlement itself,
then required every other transition and all other trace fields to match.
The preparation case moved revision 6 to 8 across `workspace_prepared`
and `effect_observed`. The checkpoint case moved revision 21 to 22
across `session_checkpoint`. The queued assignment still settled before
the active one. The command, launch and wait order, per-assignment
transitions, results, usage, artifacts and cleanup matched. Each subscriber
and saved reader saw the actual journal order, including the moved record.

Two more experiments supplied an explicit order on both sides. Releasing
the active worker at the visible cancellation produced the later queued
result on **both** implementations (`cross-early1/`, 20/20). Releasing it
after the queued result produced the earlier queued result on both
(`cross-controlled1/`, 20/20). The original comparison checker passed
all 43 cases with controlled releases, first in `cross-verified4/` and
again on the final revision in `ship-cross/`. This includes
14 storage faults and checks on retries, grants, dependency readiness,
FIFO, capacity and ownership. No implementation or comparison rule changed
to make those runs match.

### Cancellation through cleanup

`cancel-phases-final/` interrupts eight workers at 23 different points
from acceptance through first settlement. All 184 assignments ended
with confirmed cleanup. The 183 cancelled targets and one already
completed assignment retained their results. The probe checked launch
and cancel retries, compared live and saved states, counted 166
workspaces prepared and released, and found no tasks, leases or owners
left. Acknowledgment took 4–32 ms, waiting for results 19–231 ms and
closing the host 8–14 ms.

`cancel-real64/` repeats three triggers with 64 workers five times
per revision. Times start at the cancel request. Calls count attempted
provider calls, including interrupted ones. Cancellation at an event
can catch different numbers of workers in flight. The timings illustrate
control and cleanup costs. The amount of work varies.

| Trigger              | Finished trials | Acknowledgment | Wait returned | Calls   | Workspaces prepared |
| -------------------- | --------------- | -------------- | ------------- | ------- | ------------------- |
| First stream event   | 5 → 5           | 47 → 77        | 606 → 349     | 5 → 9   | 9 → 41              |
| 16th workspace ready | 5 → 5           | 45 → 58        | 763 → 288     | 14 → 0  | 18 → 29             |
| 32nd provider entry  | 1 → 5           | 72 → 65        | 561 → 441     | 33 → 33 | 36 → 61             |

The first two triggers received slower acknowledgments even though
the wait returned sooner. In the last row the only successful base
run stopped 46 workers. Every branch trial stopped all 64. Each
successful trial confirmed cleanup, matched each prepared workspace
to a release and drained all its tasks. Partial usage stayed partial.
For example, at provider entry 32 the median number of complete
usage records fell from 58 in the single successful base run to 26.
These interruption tests do not replace the full-usage benchmark gates.

The other four base processes exited 13 with unsettled waits. Their
journals retained 98 queued assignments and nine workers stuck in
`stopping` despite confirmed cleanup. This reproduced the
[finalization race](#cancellation-while-workers-finish) fixed in
`423dd4d`. The final branch recovered all four on isolated copies
(`cancel-replay-queue/`). The first replay driver expected a recovery
receipt for every pending assignment and failed on a copy. Only the
nine occupied slots needed explicit recovery. The normal queue drained
the other 98. The replacement host had no backend.

Each copy rejected a second owner and an incorrect token before
reconciliation with the exact claim. All four original journals
remained exact prefixes. All 256 results and notices survived, retries
returned the accepted receipts and another reopen added no frames.
All 1,566 files in the original stores retained their hashes.

## Original benchmark on the reviewed code

The tables use the original `pinata-scripted-runtime-v1` harness.
Each row represents five pairs except the extra small runs (nine)
and history sweeps (two). The direct runs used btrfs on device 54.
Each profile and revision had its own Node compile cache, empty on
the first invocation. The file system could cache data throughout.

### Launch and first result

First, p50, p95 and last count from the developer's command to each
worker's first ordinary request. First settled counts from the command
to the first result. Setup starts later, at backend entry. All these
workers use the shared checkout. The repeat rows are a separate sample
of the two small Node cases. Pi uses the native launcher in RPC mode.

| Host and workers |       First |           p50 |           p95 | p95 speedup (range) |          Last | First settled |   Setup p50 |
| ---------------- | ----------: | ------------: | ------------: | ------------------: | ------------: | ------------: | ----------: |
| Node 1           | 61.7 → 57.7 |   61.7 → 57.7 |   61.7 → 57.7 |   1.21× (1.02–1.44) |   61.7 → 57.7 |     213 → 200 | 27.1 → 19.4 |
| Node 8           |   178 → 138 |     241 → 156 |     460 → 208 |   2.31× (1.88–2.45) |     460 → 208 |     915 → 535 |  105 → 66.2 |
| Node 32          |   270 → 222 |   1,192 → 597 |   2,902 → 920 |   3.15× (2.14–3.76) |   3,006 → 920 | 2,188 → 1,505 |   203 → 245 |
| Node 64          |   360 → 193 | 2,661 → 1,075 | 5,982 → 1,919 |   2.94× (2.79–3.84) | 6,264 → 2,047 | 1,986 → 2,426 |   205 → 354 |
| Pi 1             | 56.2 → 52.5 |   56.2 → 52.5 |   56.2 → 52.5 |   1.03× (0.96–1.23) |   56.2 → 52.5 |     190 → 179 | 17.9 → 17.3 |
| Pi 8             |   122 → 102 |     185 → 128 |     292 → 128 |   2.32× (2.14–2.99) |     292 → 128 |     610 → 371 | 68.5 → 47.0 |
| Pi 32            |   217 → 170 |     893 → 391 |   2,285 → 488 |   5.00× (3.35–5.42) |   2,364 → 522 |   1,593 → 929 |   148 → 157 |
| Pi 64            |   335 → 194 |   2,363 → 691 | 4,776 → 1,158 |   4.12× (2.99–5.36) | 4,972 → 1,219 | 1,713 → 1,502 |   171 → 204 |
| Repeat 1         | 59.7 → 66.4 |   59.7 → 66.4 |   59.7 → 66.4 |   0.95× (0.28–1.35) |   59.7 → 66.4 |     208 → 230 | 21.5 → 21.9 |
| Repeat 8         |   218 → 128 |     277 → 149 |     498 → 204 |   2.34× (0.94–6.22) |     498 → 204 |   1,024 → 491 |  123 → 64.5 |

With 64 workers on Node the **first result arrived 440 ms later**,
even though the last worker reached the provider over four seconds
earlier. Median time between requests on the same worker rose
from 38 to 130 ms in the first gap
and from 38 to 139 in the second. On Pi both gaps grew from 30 to
about 68 ms but the first result arrived 211 ms earlier. These gaps
include the reply and the intervening tools. Each worker still made
three requests. See `accept-matrix3/node.rounds` and
`accept-matrix2/pi.rounds`. The [worker trace](#where-the-worker-at-p95-waits)
explains why removing the queue alone cannot reach 550 ms.

The extra nine pairs at one worker give no reliable Node launch
gain. The branch reached the provider sooner in three pairs and
finished earlier in four. It used less CPU in eight. The slowest
branch request took 210 ms (`small-cand-9.json`). Acceptance was
visible after 179 ms. The longest artifact directory sync in that
workload took 162 ms. These measurements do not associate the
individual sync with a particular artifact.

At eight workers, the branch finished earlier in all nine pairs
and reached the last request earlier in eight. Loop lag p99 rose in
every pair. In `small-cand-4.json` the first request took 579 ms.
The owner's sync alone took 12 ms and journal sync p95 reached
12 ms. The slowest original run (`small-base-1.json`) included a
162 ms journal sync. All attempts, including these tails, count.

### Time through cleanup and resource cost

The workload timer includes opening the runtime and closing it after
the last assignment. The host records its own CPU time, samples RSS every 10 ms
and reports event-loop lag at p99. Retained size includes the run's
files after shutdown. All memory figures here and below are MiB.
The large queue uses its configured eight slots. A batch or fan-in
includes dependents, so the command p95 alone cannot describe it.

| Workload        |            Wall |   Speedup (range) |        Host CPU |  Host RSS |    Loop p99 | Retained MiB |
| --------------- | --------------: | ----------------: | --------------: | --------: | ----------: | -----------: |
| Node 1          |       238 → 224 | 1.13× (1.05–1.29) |       142 → 119 | 198 → 185 | 14.0 → 12.9 |  0.13 → 0.13 |
| Node 8          |     1,054 → 596 | 1.79× (1.57–1.93) |       801 → 514 | 219 → 201 | 17.0 → 29.6 |  0.95 → 0.95 |
| Node 32         |   4,129 → 1,661 | 2.48× (1.85–2.92) |   2,850 → 1,639 | 234 → 218 | 16.1 → 53.4 |    3.7 → 3.7 |
| Node 64         |   7,165 → 2,771 | 2.35× (2.25–3.18) |   5,689 → 3,199 | 251 → 230 | 17.4 → 44.7 |    7.5 → 7.5 |
| Node chain      |       867 → 528 | 1.81× (0.92–3.44) |       403 → 316 | 212 → 187 | 12.9 → 12.7 |  0.40 → 0.40 |
| Node builder    |       364 → 367 | 0.99× (0.69–1.24) |       204 → 174 | 202 → 186 | 13.5 → 12.6 |  0.20 → 0.20 |
| Node stress-64  |   6,754 → 2,543 | 2.48× (1.91–2.86) |   4,557 → 2,551 | 247 → 218 | 14.9 → 37.0 |    6.1 → 6.1 |
| Node ux-8       |   2,415 → 2,080 | 1.11× (0.93–1.40) |       972 → 628 | 220 → 204 | 16.0 → 20.0 |    1.1 → 1.1 |
| Pi 1            |       219 → 202 | 1.05× (0.99–1.89) |       158 → 131 | 155 → 153 |   3.2 → 4.5 |  0.13 → 0.13 |
| Pi 8            |       844 → 443 | 1.91× (1.62–2.16) |       804 → 544 | 200 → 191 |   3.2 → 9.9 |  0.95 → 0.95 |
| Pi 32           |   3,392 → 1,095 | 3.29× (2.39–3.73) |   2,710 → 1,558 | 250 → 248 |  3.9 → 16.6 |    3.8 → 3.8 |
| Pi 64           |   6,019 → 1,920 | 3.08× (2.44–3.87) |   5,187 → 2,906 | 264 → 296 |  4.6 → 14.9 |    7.5 → 7.5 |
| Pi chain        |       559 → 481 | 1.21× (0.74–1.26) |       405 → 352 | 169 → 159 |   2.9 → 2.3 |  0.40 → 0.40 |
| Pi builder      |       347 → 329 | 1.06× (1.02–1.37) |       236 → 208 | 156 → 155 |   2.0 → 2.2 |  0.20 → 0.20 |
| Pi stress-64    |   5,618 → 1,885 | 2.91× (2.36–3.24) |   4,282 → 2,514 | 262 → 266 |  4.9 → 10.5 |    6.2 → 6.2 |
| Pi ux-8         |   2,567 → 2,085 | 1.23× (1.17–1.25) |     1,665 → 973 | 248 → 198 |   7.1 → 8.6 |    1.1 → 1.1 |
| Node fanin-256  |  18,116 → 6,571 | 3.04× (2.58–3.36) |  14,022 → 8,145 | 296 → 255 | 18.1 → 17.7 |  19.2 → 19.2 |
| Node batches-8  | 42,771 → 13,094 | 3.27× (3.09–3.30) | 35,990 → 16,308 | 425 → 361 | 41.5 → 24.7 |    107 → 107 |
| Node queue-1000 | 84,618 → 33,478 | 2.56× (2.40–2.66) | 73,827 → 43,705 | 439 → 375 | 43.1 → 15.8 |  72.9 → 72.9 |
| Repeat 1        |       234 → 261 | 0.99× (0.62–1.36) |       145 → 129 | 196 → 186 | 16.0 → 13.6 |  0.13 → 0.13 |
| Repeat 8        |     1,168 → 556 | 2.09× (1.44–3.49) |       859 → 525 | 217 → 201 | 15.6 → 25.7 |  0.95 → 0.94 |

The queue completed 11.8 → 29.9 assignments per second. Its first
request arrived after 4.27 → 0.91 seconds and its last after
83.62 → 33.01 seconds. All 1,000 calls and all 26,001 journal frames
remained. The eight batches completed 12.0 → 39.1 assignments per
second. The 256-way fan-in completed 14.2 → 39.1 including the final
dependent assignment.

The biggest slowdowns were inside the workload. In the 64-worker
Node case, time inside `handle.stop` at p95 rose from 23 to 61 ms.
On Pi it rose from 18 to 65 ms. The corresponding figures for
fan-in, batches and the queue were 18 → 101, 21 → 95 and 20 → 30 ms.
Those waits overlap. The wall column already includes them. All the
workers reported confirmed cleanup.

### Dependencies and durable work

The dependency clock starts when the last prerequisite settles.
The preparation and request columns end at different stages. Notify
measures time from settlement to notification. The work counts refer
to the timed host only. The heap column compares the collected heap
after the workload with the collected heap after warm-up. V1 reports
zero for a negative difference.

| Workload       | Ready to request p95 |    Speedup (range) |           p99 | Ready to preparing p99 | Notify p95 |
| -------------- | -------------------: | -----------------: | ------------: | ---------------------: | ---------: |
| Node chain     |          34.1 → 29.5 | 1.05× (0.80–10.44) |   34.1 → 29.5 |              5.0 → 3.9 |  3.0 → 2.3 |
| Node builder   |          38.3 → 33.9 |  0.98× (0.60–1.29) |   38.3 → 33.9 |              4.1 → 5.1 |  3.3 → 2.2 |
| Node stress-64 |            730 → 398 |  1.73× (0.81–3.12) |     730 → 398 |             374 → 67.0 |  177 → 115 |
| Pi chain       |          30.1 → 29.7 |  1.02× (0.68–1.32) |   30.1 → 29.7 |              6.2 → 5.6 |  4.9 → 4.3 |
| Pi builder     |          30.7 → 28.9 |  1.07× (0.77–1.23) |   30.7 → 28.9 |              4.9 → 3.1 |  3.9 → 2.0 |
| Pi stress-64   |            552 → 273 |  1.95× (1.28–2.64) |     552 → 273 |             236 → 41.7 | 155 → 79.7 |
| Node fanin-256 |           103 → 53.3 |  2.25× (1.17–2.64) |    103 → 53.3 |              2.6 → 3.5 |  127 → 165 |
| Node batches-8 |        4,465 → 1,117 |  3.83× (3.72–4.15) | 4,817 → 1,258 |            4,522 → 874 | 165 → 67.7 |

| Workload        | Assignments | Requests | Frames |  Journal syncs | Directory syncs | Artifact syncs | Settled heap Δ MiB |
| --------------- | ----------: | -------: | -----: | -------------: | --------------: | -------------: | -----------------: |
| Node 1          |           1 |        3 |     35 |    29.0 → 29.0 |     29.0 → 29.0 |    15.0 → 15.0 |        0.89 → 0.72 |
| Node 8          |           8 |       24 |    273 |     225 → 66.0 |      225 → 66.0 |    71.0 → 71.0 |          3.7 → 3.5 |
| Node 32         |          32 |       96 |  1,089 |     897 → 79.0 |      897 → 79.0 |      263 → 263 |          5.8 → 5.5 |
| Node 64         |          64 |      192 |  2,177 |    1,793 → 107 |     1,793 → 107 |      519 → 519 |          8.2 → 7.3 |
| Node chain      |           4 |        8 |    121 |    97.0 → 97.0 |     97.0 → 97.0 |    48.0 → 48.0 |          2.2 → 2.0 |
| Node builder    |           2 |        4 |     61 |    49.0 → 49.0 |     49.0 → 49.0 |    26.0 → 26.0 |          1.4 → 1.2 |
| Node stress-64  |          64 |      128 |  1,921 |    1,537 → 124 |     1,537 → 124 |      522 → 522 |          7.7 → 6.9 |
| Node ux-8       |           8 |       24 |    273 |     225 → 74.0 |      225 → 74.0 |    71.0 → 71.0 |          3.8 → 3.6 |
| Node fanin-256  |         257 |      257 |  6,683 |    5,141 → 325 |     5,141 → 325 |  2,066 → 2,066 |         7.6 → 10.4 |
| Node batches-8  |         512 |      512 | 13,313 |   10,241 → 739 |    10,241 → 739 |  4,103 → 4,103 |        29.3 → 27.4 |
| Node queue-1000 |       1,000 |    1,000 | 26,001 | 20,001 → 5,867 |  20,001 → 5,867 |  8,007 → 8,007 |        29.9 → 39.4 |

In the eight batches the wait for the last prerequisite to release a
worker fell sharply. The p95 from release to request improved 3.83×,
short of 10×. In the wide fan-in the one dependent worker reached the
provider earlier, but time to notify at p95 rose from 127 to 165 ms.
The chain was noisy. One pair yielded 10.44× for the dependent request,
but the median was 1.05×. Builder wall time on Node barely changed.

The queue used fewer journal syncs and the same 8,007 artifact syncs.
Its collected heap grew by an additional 9.5 MiB even as peak RSS
fell. The [queue profile](#queue-profile) separates state updates,
durable writes and checkpoint costs. With eight slots occupied by
1,000 assignments over the run, throughput depends on the cost of
releasing and refilling each slot, including setup and finalization.

### Processes, worktrees and viewers

`Loopback` runs HTTP in-process. `Process` uses attached Node workers
over loopback. `Surviving` and `Herdr` use the surviving lifetime.
`Worktree` uses isolated workspaces with the normal scripted provider.
`Observe` attaches the Node viewer. `Pi TUI` runs the native launcher
in a pseudo-terminal. For mixed graphs command p95 covers assignments
without dependencies. Spawn starts when preparation commits.

| Profile           |    Command p95 |     Spawn p50 |           Wall | Wall speedup (range) |       Host CPU |  Host RSS |    Loop p99 |
| ----------------- | -------------: | ------------: | -------------: | -------------------: | -------------: | --------: | ----------: |
| Loopback 1        |    74.3 → 73.7 |   50.8 → 49.1 |      304 → 303 |    1.01× (0.90–1.18) |      186 → 172 | 210 → 207 | 16.7 → 15.2 |
| Loopback 8        |      621 → 209 |     291 → 157 |    1,209 → 676 |    1.99× (1.57–2.16) |      961 → 630 | 226 → 211 | 15.2 → 30.2 |
| Process 1         |      926 → 768 |     901 → 746 |  1,465 → 1,209 |    1.21× (1.13–1.22) |      152 → 184 | 198 → 193 | 11.0 → 10.8 |
| Process 8         |  1,487 → 1,124 | 1,197 → 1,035 |  2,673 → 1,720 |    1.56× (1.17–1.82) |      960 → 867 | 213 → 196 | 13.6 → 12.0 |
| Surviving 1       |    1,021 → 845 |     996 → 823 |  1,548 → 1,308 |    1.14× (0.90–1.36) |      186 → 213 | 201 → 193 | 11.0 → 11.0 |
| Herdr 1           |  3,537 → 2,545 | 3,512 → 2,522 |  5,637 → 4,348 |    1.38× (1.25–1.42) |      555 → 926 | 209 → 195 | 13.1 → 11.0 |
| Worktree 1        |  4,125 → 1,517 |   2,088 → 895 |  4,297 → 1,671 |    2.50× (1.89–2.61) |    1,451 → 670 | 213 → 198 | 13.9 → 12.1 |
| Worktree builder  |  5,625 → 1,997 |   2,113 → 865 |  8,192 → 3,211 |    2.47× (2.29–2.93) |  2,570 → 1,138 | 216 → 200 | 11.8 → 11.3 |
| Worktree chain    |  8,644 → 3,310 |   2,214 → 895 | 16,824 → 6,464 |    2.43× (2.17–2.86) |  4,717 → 2,228 | 216 → 201 | 12.1 → 12.1 |
| Worktree 8        | 15,433 → 6,385 | 4,551 → 2,029 | 16,154 → 6,758 |    2.35× (2.17–3.45) |  8,321 → 3,719 | 226 → 207 | 14.3 → 15.2 |
| Observe 8         |      688 → 238 |     255 → 123 |    1,687 → 747 |    2.50× (2.09–2.71) |    1,495 → 734 | 241 → 213 | 24.6 → 31.6 |
| Observe ux-8      |      671 → 226 |     245 → 145 |  2,866 → 2,319 |    1.23× (1.20–1.38) |    1,705 → 939 | 243 → 213 | 19.1 → 25.6 |
| Observe stress-64 | 11,704 → 1,468 |     608 → 471 | 13,109 → 2,786 |    4.45× (3.30–4.84) | 11,804 → 3,220 | 273 → 248 | 23.9 → 53.7 |
| Pi TUI ux-8       |      649 → 200 |     272 → 129 |  3,243 → 2,402 |    1.36× (1.30–1.69) |  3,036 → 1,719 | 298 → 281 |  7.9 → 10.2 |

The child columns summarize per-worker RSS at loaded provider requests.
Child high is the median of the largest such reading per run. Idle
RSS is the host at the last sample of a separate resource probe.
Warm-up is outside the workload and inside the total process time.

| Workers and history | Tasks | Compactions |            Wall | Initial p95 | Follow-up p95 | Settled heap Δ MiB |  Host RSS | Retained MiB |
| ------------------- | ----: | ----------: | --------------: | ----------: | ------------: | -----------------: | --------: | -----------: |
| History w1-h1       |     1 |           0 |       152 → 141 | 65.7 → 58.4 |             — |        0.33 → 0.25 | 193 → 186 |  0.09 → 0.09 |
| History w1-h128     |   128 |           0 | 13,229 → 10,494 | 73.3 → 51.8 |   57.5 → 43.7 |          2.2 → 4.5 | 255 → 264 |  29.7 → 29.7 |
| History w8-h1       |     8 |           0 |       549 → 334 |   261 → 158 |             — |          3.0 → 2.8 | 212 → 194 |  0.59 → 0.59 |
| History w8-h128     | 1,024 |           0 | 96,992 → 56,515 |   798 → 149 |     519 → 295 |        21.7 → 23.1 | 426 → 406 |    238 → 238 |
| Series w1-h1        |     1 |           0 |       127 → 126 | 52.8 → 52.2 |             — |        0.33 → 0.25 | 192 → 186 |  0.09 → 0.09 |
| Series w1-h8        |     8 |           0 |       728 → 657 | 52.8 → 51.3 |   37.4 → 40.8 |          3.0 → 2.9 | 214 → 196 |  0.68 → 0.68 |
| Series w8-h1        |     8 |           0 |       701 → 291 |   304 → 138 |             — |          3.0 → 2.8 | 215 → 197 |  0.59 → 0.59 |
| Series w8-h8        |    64 |           0 |   4,907 → 2,339 |   301 → 136 |     317 → 187 |          6.0 → 5.7 | 239 → 218 |    5.3 → 5.3 |
| Series w32-h1       |    32 |           0 |     2,849 → 792 | 2,473 → 466 |             — |          4.7 → 4.4 | 221 → 205 |    2.3 → 2.3 |
| Series w32-h8       |   256 |           0 |  16,655 → 7,768 | 1,701 → 521 |   1,728 → 826 |          5.7 → 9.0 | 285 → 239 |  21.3 → 21.3 |
| Series w64-h1       |    64 |           0 |   4,196 → 1,308 | 3,686 → 930 |             — |          6.3 → 5.7 | 241 → 213 |    4.7 → 4.7 |
| Series w64-h8       |   512 |           0 | 36,287 → 15,151 | 3,614 → 997 | 4,260 → 1,880 |        11.9 → 16.8 | 339 → 294 |  42.6 → 42.6 |

For one process worker, backend entry to first request took
884 → 734 ms. On the branch that alone covers almost all of the
768 ms command. Host CPU rose from 152 to 184 ms. Even eliminating
every step before backend entry cannot deliver a tenfold improvement.
See [cold startup and process controls](#process-controls-and-startup)
for the alternatives and ownership costs.

For both attached process scenarios together, CPU fell from
44.88 to 32.78 seconds. Summed peak RSS fell from 2,871 to 2,599 MiB
across the tree. Those figures include warm-up, component workloads
and cleanup. Process startup is still expensive. Compare the same
one-worker scenario on in-process HTTP, where total time remained
near 303 ms.

The surviving process still needed about 0.8 s to spawn. Its whole
workload was slower in at least one pair. The ten complete invocations
including warm-up, checks and exit favored the branch in all five
pairs. During the second and third baseline trials I also checked
disk usage of two result directories. That may have affected I/O.
The other timings on this machine also have normal background noise.

The private Herdr server restored its workspace list and exited
cleanly. Wall fell in all five pairs. The measured host spent more
CPU time per assignment, rising from 555 to 926 ms. Per-worker RSS
at the provider fell from 209 to 192 MiB. Compare those readings
separately from process tree samples. The latter omit the Herdr pane
and its payload when the server starts them.

The viewer totals count requests for composition and cumulative host
work. Navigation p95 covers a sequence of router operations. The
[terminal checks](#what-reached-the-terminal) also measure actual writes.

| Profile           | Activity | Commits |    Requests | Composition |  Projection | Navigation p95 |
| ----------------- | -------: | ------: | ----------: | ----------: | ----------: | -------------: |
| Pi ux-8           |    3,000 |     273 |   581 → 336 |   364 → 104 | 30.6 → 14.7 |    0.12 → 0.09 |
| Observe 8         |        0 |     273 |   570 → 318 |   490 → 120 |  24.0 → 9.4 |    0.20 → 0.09 |
| Observe ux-8      |    3,000 |     273 |   588 → 340 |   521 → 144 | 32.8 → 19.5 |    0.16 → 0.09 |
| Observe stress-64 |        0 |   1,921 | 3,082 → 807 | 5,055 → 460 |  351 → 45.8 |    0.17 → 0.11 |
| Pi TUI ux-8       |    3,000 |     273 |   595 → 340 |   419 → 105 | 43.5 → 23.7 |    0.12 → 0.10 |

### Varying history and width

The first number is the worker count, the second the number of
assignments per worker. Each follow-up waits for the previous group.
These are diagnostics, two pairs per row. Compactions have their own
records. Their costs remain in wall, CPU and usage.

| Profile     |     Spawn p50 | Spawn speedup (range) | Child p50 | Child high |  Idle RSS |       Warm-up |
| ----------- | ------------: | --------------------: | --------: | ---------: | --------: | ------------: |
| Process 1   |     901 → 746 |     1.21× (1.07–1.28) | 196 → 190 |  196 → 190 | 211 → 197 | 1,370 → 1,179 |
| Process 8   | 1,197 → 1,035 |     1.23× (0.92–1.41) | 196 → 189 |  198 → 190 | 219 → 199 | 1,388 → 1,176 |
| Surviving 1 |     996 → 823 |     1.14× (0.89–1.41) | 196 → 190 |  196 → 190 | 213 → 198 | 1,663 → 1,253 |
| Herdr 1     | 3,512 → 2,522 |     1.40× (1.22–1.65) | 209 → 192 |  209 → 192 | 219 → 201 | 5,834 → 4,317 |

Initial p95 covers only the first assignment of each worker, from
the create command to its request. Follow-up p95 starts at the
previous assignment's settlement. It includes the wait for other
workers and the serial issue of follow-ups. With eight workers and
128 assignments apiece there are eight initial requests and 1,016 follow-ups.
For the initial p95 the two original observations were 281 and
1,315 ms. The two on the branch were 127 and 171 ms.

Measured from each follow-up's own command, the same four runs
had p95 values of 337 and 337 ms on the original and
197 and 196 ms on the branch. Later rounds still cost more. Median
latency on the branch rose from 108 and 115 ms in rounds 2–32
to 165 and 162 ms in rounds 97–128. Each workload wrote 27,641
journal frames. See `accept-history-sweep/follow-ups.txt`.

### Cost of running the whole benchmark

Each process row covers one complete invocation with all scenarios
in that profile. It charges fixture creation, import, warm-up,
post-run component and idle probes, validation and exit. Do not
interpret it as one developer operation. The child columns here
are samples over the entire descendant tree. A worker launched
by a separate Herdr server is outside that tree.

| Profile     | Pairs |   Process s |   Speedup (range) |       CPU s |      Tree RSS |     Child RSS | Descriptors |
| ----------- | ----: | ----------: | ----------------: | ----------: | ------------: | ------------: | ----------: |
| `node`      |     5 | 81.1 → 47.9 | 1.67× (1.60–1.79) | 68.1 → 42.9 |     662 → 602 |     573 → 499 |   142 → 161 |
| `big`       |     5 |  195 → 90.1 | 2.16× (2.08–2.25) |   176 → 112 |     813 → 708 |     715 → 617 |   142 → 161 |
| `pi`        |     5 | 72.3 → 42.1 | 1.72× (1.61–1.79) | 64.1 → 42.5 |     652 → 603 |     563 → 499 |   131 → 150 |
| `process`   |     5 | 29.6 → 23.5 | 1.25× (1.18–1.28) | 44.9 → 32.8 | 2,871 → 2,599 | 2,771 → 2,498 |   584 → 587 |
| `loopback`  |     5 | 19.6 → 13.5 | 1.41× (1.32–1.53) |  13.6 → 8.8 |     663 → 588 |     562 → 489 |   143 → 162 |
| `observe`   |     5 | 46.3 → 23.9 | 1.89× (1.86–2.10) | 38.3 → 19.4 |     672 → 619 |     588 → 519 |   142 → 161 |
| `tui`       |     5 | 16.7 → 12.5 | 1.31× (1.24–1.37) |  12.3 → 7.6 |     688 → 628 |     590 → 530 |   136 → 156 |
| `workspace` |     5 | 91.9 → 43.3 | 2.12× (2.05–2.25) | 95.1 → 53.9 | 2,023 → 1,780 | 1,935 → 1,694 |   552 → 543 |
| `detached`  |     5 | 17.8 → 14.6 | 1.21× (1.11–1.28) | 16.2 → 11.7 |     729 → 662 |     630 → 564 |   151 → 163 |
| `herdr`     |     5 | 45.1 → 32.8 | 1.32× (1.22–1.45) | 40.0 → 23.7 |     761 → 650 |     666 → 553 |   181 → 171 |
| `small`     |     9 | 19.7 → 13.2 | 1.50× (1.32–1.57) |  13.2 → 8.2 |     655 → 577 |     555 → 478 |   142 → 161 |
| `sweep`     |     2 |  149 → 95.4 | 1.57× (1.54–1.59) |  138 → 95.2 |     753 → 716 |     656 → 621 |   142 → 161 |
| `series`    |     2 |  127 → 65.0 | 1.95× (1.92–1.98) |  109 → 67.0 |     725 → 655 |     623 → 554 |   142 → 161 |

Raw directory names map to the profile column. `accept-matrix2/` holds
`pi`, `process`, `loopback`, `observe` and `tui`. `accept-matrix3/`
holds `node` and `big`. `accept-matrix4/` holds `workspace` and
`detached` (the surviving process). See also `ship-herdr/`,
`accept-small/` and `accept-history-sweep/`. For each prefix the two
hosts have `-base-N.json` and `-cand-N.json`, with `.json.cells/`
for individual sessions and `.resources.json` for external samples.

The direct comparison finished all **414 cells** across the two
revisions. The audit covered 31,166 assignments, 39,170 workload requests,
9,270 warm-up and idle requests and 850,258 journal frames.
These runs did not trigger compaction. The checker matched the first
request of each assignment by exact key and timestamp and compared
its sequence of provider rounds. It checked the source before and
after, lockfile, parameters, storage, usage, syncs, event counts,
idle resources, lease release, runtime close and supervisor cleanup.
See `check/ship-measurements.audit`.

The peak number of open file descriptors rose in most profiles. For the
full eight-scenario Node invocation the median rose from 142 to 161 as peak RSS
fell from 662 to 602 MiB. The idle checks found stable owned resources.
Those checks cannot prove there is no leak across longer sessions.

### Where the worker at p95 waits

In `accept-service1/` both trees used identical probes. Each worker
made three ordinary requests with a 1 ms token delay. The probes
matched each request to exactly one stream by session and timestamp
and timed it through stream completion. These intervals include delays
when the host is busy. They say nothing about paid inference speed.

| Workers | Requests per run | Active streams, union | Wall outside all streams | Outside, % of wall | Before first request and after last reply, % of wall |
| ------- | ---------------: | --------------------: | -----------------------: | -----------------: | ---------------------------------------------------: |
| 1       |                3 |               52 → 51 |                159 → 134 |            75 → 72 |                                              46 → 42 |
| 8       |               24 |             236 → 203 |                568 → 288 |            71 → 61 |                                              57 → 47 |
| 64      |              192 |         2,998 → 1,394 |            4,245 → 1,345 |            59 → 49 |                                              16 → 27 |

Each row covers five pairs. The calculation merges overlapping service
intervals before subtracting them from wall time. Adding the 192
individual durations would give 3,286 → 6,790 ms. More requests
overlapped and individual streams often took longer. The time outside
all streams includes tool work.

To check the [10% attribution rule](README.md#performance), the audit
counts two disjoint intervals on the same clock. The first goes from command
to the first provider request. The second goes from the last completed
reply to the last settled assignment. They exclude the gaps with reads
and searches, as well as time after settlement. Together these launch
and finalization steps occupied at least 12.3% of wall time in every
one of the 30 runs. The direct v1 comparisons above use the original
drivers without these probes.

To locate the delay, take the median run by command p95 on each side
(`base-5-fanout-64/` and `cand-4-fanout-64/`). In each run `scout-61/1`
was the worker at p95. Times below start at its own command.

| Event on that worker       |  Base | Branch |
| -------------------------- | ----: | -----: |
| Accepted                   |   209 |     63 |
| Committed preparing        | 5,577 |  1,103 |
| Workspace prepare returned | 5,589 |  1,171 |
| Workspace recorded         | 5,687 |  1,299 |
| Launch intent              | 5,692 |  1,535 |
| Backend entered            | 5,692 |  1,540 |
| Enrolled                   | 5,811 |  1,596 |
| First request              | 5,950 |  1,832 |
| Third reply completed      | 6,029 |  2,068 |
| Outcome recorded           | 6,898 |  2,453 |
| Settled                    | 7,103 |  2,555 |

Both runs recorded 2,177 journal frames. Journal syncs fell from 1,793
to 107 and journal-directory syncs fell by the same amount. The wait
from acceptance to preparing fell from 5,368 to 1,040 ms. With that
wait removed entirely and all else fixed, the remaining 792 ms still
exceeds the 550 ms goal. The delay between returning from workspace
preparation and entering the backend grew from 103 to 369 ms. Within
the backend the branch spent 57 ms enrolling, 123 capturing instructions
and 105 recording the model. See `service.json`, `trace.json` and
`breakdown.json` in each directory.

### Why setup still misses its budget

The strict run used Node 24.19.0, Pi 1.5.0 and the CI wrapper
with `--ci --host pi` on `/dev/shm`. The checks used the original
`default-v1` limits and 2× allowance. The copied reports matched the
originals byte for byte. This storage and launcher differ
from the direct btrfs measurements.

**Both revisions exited 1 on timing.** Execution, accounting and
cleanup passed for 878 assignments across the 26 attempts.
The table includes every retry for each missed metric, in order.
The dependency check passed on the branch.

| Metric                                   | Limit | `4f0109f`          | `a55effc`           |
| ---------------------------------------- | ----: | ------------------ | ------------------- |
| 32 workers, setup p50                    |    40 | 70.5, 69.0, 69.2   | 74.5, 64.5, 80.7    |
| 64 workers, setup p50                    |    40 | 82.1, 73.8, 75.8   | 127.9, 129.2, 138.4 |
| stress-64, dependency to preparation p99 |    60 | 106.4, 84.6, 110.5 | 32.2                |

Setup measures backend entry to first request. Spawn starts at committed
preparation. The developer's command starts earlier still. Across the
three 64-worker attempts, median command p95 fell from 2,110 to 855 ms
and wall from 2,549 to 1,267. The first request took 108 → 90 ms,
spawn p50 rose from 118 to 283 and event-loop lag p99 rose from 8 to
19 ms. More workers competed for the event loop at once. Retry counts
depend on the outcomes, so use the paired runs for speedup estimates.

See `strict-sources/base/bench/results/accept-strict-base-*` and
`bench/results/ship-strict-strict-*.batch/`. The earlier candidate
(`552e474`, `strict-sources/cand/bench/results/accept-strict-cand-*`)
missed both setup budgets too. Its three 64-worker medians were
181, 168 and 142 ms.

In `setup-phases1/verified-coverage.txt`, a diagnostic trace at `a55effc`,
mean setup took 155 ms across 64 workers. Enrollment occupied 55.5 ms,
capturing instructions 27.2 and recording the selected model 63.4.
Looking only at the two waits for observations, their overlap with journal
and directory sync calls averaged 2.0 ms. Their overlap with gaps over
3.5 ms on a 1 ms timer averaged 96.4 ms. The latter includes scheduler
and timer noise. Those intervals overlap storage activity, so adding
them would double count. Instantaneous journal sync alone could not
close this gap. The budget is a median. This breakdown uses means of
intervals measured on each worker.

`setup-origin1/summary-recheck` and `setup-pacing1/summary` vary the
number of reservations, combine independent file checks, coalesce pending
identical puts and change how many observations can share a sync. These
are single-run screenings. One reservation per turn cut setup p50
from 157 to 73 ms but moved command p95 from 983 to 1,556 and the last
worker from 1,011 to 1,623. Narrowing the group when workers waited
to start left setup at 84 ms with a 1,383 ms last request.
The first report generator matched a cache directory along with the
results. All eight individual cells passed and the corrected report
uses those original files.

`setup-feedback1/` and `setup-feedback2/` rotate seven alternatives twice
per host. Reserving three after the first worker and then widening from
two to four with the number of active workers cut the first request
from 229 to 166 ms on Node 26 and btrfs. Loop lag p99 fell from 53 to
42 ms. With pinned Pi on tmpfs the same schedule raised command p95
from 876 to 1,096 and wall from 1,331 to 1,622. Adjusting reservations
by outstanding backend starts also failed to clear the budget.

A different experiment let outstanding lifecycle records finish before
a worker entered a tool. This changes who gets to use the event loop
next. All three tools still ran in each round. `setup-effects1/` and
`setup-effects2/` screen eight variants per host, including yielding a
turn and waiting for either the response start or the full observation
queue. The next experiment followed two promising variants through
the second and third requests.

`setup-tools1/rounds.txt` and `setup-tools2/rounds.txt` compare three
rotations on each host. Each worker made three provider requests.
Each gap includes the provider reply and the intervening read, grep and
listing. The p95 columns start at the command. The two gaps are median
times between consecutive requests on the same worker, then medians
over the runs. The first method uses the branch as it stands. The other
two wait before authorizing search. One waits for the response start,
the other for the entire pending observation queue on that worker.

| 64 workers           | First p95 | Second p95 | Third p95 | Gap 1 | Gap 2 |  Wall | Loop p99 |
| -------------------- | --------: | ---------: | --------: | ----: | ----: | ----: | -------: |
| Pi, branch           |     1,017 |      1,156 |     1,225 |   130 |   122 | 1,529 |       23 |
| Pi, wait for start   |       986 |      1,106 |     1,239 |   145 |   252 | 1,549 |       27 |
| Pi, wait for queue   |       775 |      1,020 |     1,220 |   296 |   271 | 1,485 |       33 |
| Node, branch         |     2,192 |      2,363 |     2,502 |   142 |   151 | 3,163 |       49 |
| Node, wait for start |     2,042 |      2,240 |     2,561 |   209 |   526 | 3,183 |       42 |
| Node, wait for queue |     1,711 |      2,268 |     2,661 |   574 |   584 | 3,123 |       47 |

Both alternatives delay the worker's next turn. Waiting for the queue
also moved Node wall at eight workers from 527 to 563 ms. Waiting for
the start moved Pi wall at eight from 267 to 313 ms. Keep the current
behavior. A future test needs to shorten the synchronous search path
itself while preserving tool resolution, cancellation, authority and
cleanup. See the [thread experiments](#moving-blocking-tool-calls-off-the-main-thread).

### Steering one worker

`bench/steering.ts` holds a leader's first answer until Piñata queues
the steering inputs. `launch` sends when the leader and first peer are
ready. `together` holds the peers until all have reached the provider.
It charges that wait. Each row covers seven pairs. The label gives
workers, messages and `codemode`. Send is time from launch to the
burst. The next four columns give p95 from each send to its durable
reply, queued transport, first provider request containing the input
and checkpointed consumption. Wall includes imports, fixture, close,
reopen and checking checkpoint content.

| Case                 |        Send |     Reply |     Transport |      Provider |   Consumption |          Wall | Wall speedup (range) |
| -------------------- | ----------: | --------: | ------------: | ------------: | ------------: | ------------: | -------------------: |
| Launch 1 / 1 off     |     90 → 90 | 4.3 → 4.2 |     7.7 → 7.5 |   10.8 → 10.8 |       41 → 34 |     839 → 752 |    1.11× (1.00–1.18) |
| Launch 8 / 8 on      |   227 → 189 |  47 → 9.8 |      105 → 28 |      120 → 46 |     198 → 118 | 1,404 → 1,136 |    1.22× (1.21–1.26) |
| Launch 64 / 8 on     |   453 → 381 |   53 → 74 |     368 → 480 |     384 → 502 | 3,256 → 1,091 | 5,170 → 2,236 |    2.35× (2.24–2.60) |
| Launch 64 / 64 off   |   391 → 353 |  161 → 90 | 3,607 → 1,049 | 3,797 → 1,153 | 4,372 → 1,466 | 5,650 → 2,614 |    2.26× (2.02–2.61) |
| Together 8 / 8 on    |   325 → 202 |  35 → 8.5 |       53 → 26 |       70 → 48 |     165 → 124 | 1,567 → 1,178 |    1.33× (1.21–1.47) |
| Together 64 / 8 on   | 1,695 → 706 |  199 → 22 |      224 → 51 |      254 → 77 |   2,258 → 176 | 4,891 → 2,090 |    2.35× (2.23–2.69) |
| Together 64 / 64 off | 1,780 → 733 |  340 → 57 |   2,544 → 200 |   2,641 → 355 | 3,069 → 1,128 | 5,800 → 2,600 |    2.23× (2.05–2.64) |

**Eight inputs during 64-worker launch regressed in all seven
pairs.** Time to the provider rose from 384 to 502 ms
(0.70×, 0.63–0.86). When the burst started, a median of eight peers
had reached the provider, up from three. Whole-process CPU fell from 4,526 to 2,748 ms and sampled
peak RSS from 266 to 233 MiB. Those gains leave a real wait at the
keyboard. See the [reservation experiments](#protecting-the-first-response-under-load).

With all 63 peers streaming, the same eight messages reached
checkpointed consumption 13.64× faster (12.19–19.36). CPU fell from
4,289 to 2,535 ms and peak RSS from 267 to 242 MiB. The original
provider-visibility p95 ranged from 220 to 2,501 ms. The branch
ranged from 67 to 82. In both schedules every host made 72 requests,
delivered 7,182 peer activity events and recorded 1,601 revisions.
All messages had one dispatch intent and matching consumption proof.
The 64-input simultaneous case queued transport 13.62× faster
(11.28–16.11) but the wait after releasing the leader grew from 571
to 953 ms. See `host-steer-final/` and `host-together-final/`.

## What reached the terminal

The observer attached to the 64-worker stress case spent 5,055 →
460 ms composing screens, a 10.99× improvement (10.26–12.00).
The entire workload improved 4.45×. Its event-loop p99 increased
from 24 to 54 ms. In the native Pi TUI with eight streams,
composition fell from 419 to 105 ms. The workload through cleanup
fell from 3,243 to 2,402 ms (1.36×, 1.30–1.69). The host measured
the same 3,000 activity events and 273 commits in each run.

I replayed recorded activity, commits and navigation through the
original UI and the new UI at a fixed clock. At `552e474`, before
the Linux-only cleanup fix, all 32,725 pairs of composed screens
had identical hashes. After every commit I also compared the router
state with an independent reduction. No visible change lacked a
refresh. The number of change notifications fell from 23,557 to
5,171. These include navigation. They don't count terminal writes.
See `accept-frames{1,2}/validated.json` and the per-event checksums.

### Keystrokes and actual terminal output

`tui-reviewed/` instruments both copies of the native eight-stream
viewer. I reconstructed row updates from raw terminal bytes and compared
each frame with the 40 lines Piñata composed, ignoring terminal escapes
and right padding. All 1,578 original and 959 branch frames matched.
Each run showed the intended sequence of selected workers, 2, 3, 2, 1.
Every worker had a visible Running row and a Completed row.

| Five pairs                                               |  Before |   After |
| -------------------------------------------------------- | ------: | ------: |
| Event to next render request p95                         |    73.4 |    74.3 |
| Commit to next render request p95                        |     1.7 |    32.2 |
| Commit to terminal update at or beyond that revision p95 |    16.9 |    25.1 |
| Settlement to Completed row p95                          |    15.1 |    13.9 |
| Key sent to render request, pooled p95                   |    4.58 |    7.02 |
| Key sent to selected row in terminal, pooled p95         |    7.19 |    9.98 |
| Composition requests                                     |     460 |     153 |
| Updates writing at least one row                         |     148 |     107 |
| Rows written                                             |     783 |     745 |
| Terminal bytes                                           | 180,031 | 185,717 |
| Total time composing                                     |     252 |      81 |

The **100 ms request target held**. Each side saw 17,165 events,
including 1,365 commits. The five branch event p95s ranged from
73.1 to 75.4 ms. The longest wait was 81.7 ms. The event clock
ends at the next screen request, including for changes outside
the viewport. A commit can be included in an earlier pending paint
without making a new request. That explains why an update can reach
the terminal before the next request. Fewer redraws saved CPU.
Committed revisions reached a frame later, and median terminal
volume rose about 3%.

The key rows pool 20 inputs per side. The slowest branch key took
19.83 ms to appear. Arrival is the first PTY read containing the end
of a synchronized update. This excludes the physical display.
`joins.txt`, `key-event-latency.txt` and the individual `joins.json`
files connect provider requests, attempts, writer turns, journal
revisions, composed rows and terminal byte offsets.

The first trace in `tui-final/` missed the new return expression
in the screen renderer. It also failed to forward an optional
argument to the storage writer. I discarded the comparison, kept
the recordings and repeated both sides with the same method wrapper.
The wrapper now checks its insertion points and forwards all arguments.
The original v1 tables use the unmodified drivers.

### Resize, drafts and stream freshness

The unmodified readiness check passed (`pty-stock/`). In
`pty-final/` I repeated it with eight running workers and 24 queued
ones. Each mode ran five pairs. Steady sends one update per worker
per tick. Burst sends eight. Background traffic usually leaves
the selected worker alone. Ticks are 30 ms apart. Navigation can
shift the number of ticks by one or two. The rows describe observed
latencies and costs at this cadence.

| Traffic and motion | Key to request p95 | Key to frame p95 | Selected activity to PTY p95 |    Frames | Composition |    Terminal bytes |
| ------------------ | -----------------: | ---------------: | ---------------------------: | --------: | ----------: | ----------------: |
| Steady, reduced    |        3.73 → 3.20 |      7.74 → 6.89 |                  4.84 → 4.27 | 109 → 108 |   180 → 133 | 208,493 → 206,134 |
| Burst, full        |        3.37 → 3.36 |      7.17 → 6.92 |                  5.39 → 4.60 | 109 → 108 |   182 → 133 | 290,538 → 290,299 |
| Background, off    |        3.45 → 3.55 |      7.64 → 7.52 |                  5.01 → 4.42 |  109 → 28 |    162 → 61 | 142,419 → 141,528 |

Of 1,440 inputs, 90 returned to Pi. The other 1,350 triggered a
screen request. Keys include mouse actions. Their clock runs from
handling the input to requesting or composing the next frame. On the
branch the slowest request took 4.55 ms. Every tracked marker arrived
at the terminal while following the selected worker (989 → 981
markers). The slowest on the branch took 17.44 ms. Each of the
30 typed drafts on the branch arrived within 9.32 ms of sending it.
Background traffic produced fewer frames, but the p95 cost of a
single composition rose from 2.65 to 6.65 ms.

All parent and worker drafts, overlay, scrolling, palette and
disposal checks passed. I inspected the captured frames in
`shots-final/`. At 120 columns the split view kept the selected
worker and its prompt together. At 60 the inspector moved below
the list. At 30 the composer, steer action and return shortcut
remained visible. The context percentage ended at `12.` there.
The custom card and some syntax colors were hard to read with
One Light and a dark native theme. The affected rows matched
byte for byte across both revisions in all 30 recordings
(`pty-final/panes.txt`).

### Fleet navigation and search

`nav-final/` uses the fixture in `bench/fleet-navigation.ts` with
16 current assignments, eight running and eight queued. The driver
in `navigate.ts` adds uncommon strings, emoji and combining marks
to earlier tasks, freezes the clock and disables motion. I compared
the digest of every sequence including selection, filters, search,
scroll position and rendered lines. All five pairs matched at each
size. These are local timings in a memory terminal.

| Earlier assignments | Operation                                 | Time before → after |       Speedup (range) |
| ------------------- | ----------------------------------------- | ------------------: | --------------------: |
| 1,024               | Arrows in Finished, p95 to composed frame |         3.02 → 0.62 |     4.53× (3.93–6.45) |
| 1,024               | Typing in search, p95 to composed frame   |         4.08 → 1.51 |     2.99× (2.66–4.90) |
| 10,000              | Arrows in Finished, p95 to render request |         4.61 → 0.07 | 67.53× (52.60–110.65) |
| 10,000              | Same keys, p95 to composed frame          |        12.77 → 0.46 |  27.90× (19.95–47.20) |
| 10,000              | Typing in search, p95 to composed frame   |        31.49 → 7.54 |     4.71× (2.81–6.11) |
| 10,000              | Fixture and all 111 operations            |         1,188 → 166 |     7.14× (6.21–7.99) |

The last row includes navigating the current workers, switching
filters, jumping to older work, resizing and three searches.
Including startup and all three sizes in each process, wall fell
from 1,807 to 506 ms, CPU from 2,275 to 733 ms and sampled peak
RSS from 209 to 144 MiB.

### Using the live demo and reopening a run

I drove `pinata demo` and `pinata view` in private terminals. In the
demo I steered the scout from `bin/parse.ts` to `server/parser.ts`,
followed the dependency and sent “Suggest a test” to the reviewer.
The new assignment `review/2` suggested checking the response to an
empty HTTP request body. With `one-light`, “Trace the HTTP ” stayed in
the draft through 120 → 60 → 30 → 120 columns.

Ctrl+X requested cancellation immediately. The scout's partial transcript
stayed visible. The reviewer reported the stopped prerequisite.
My first script expected confirmation and failed. I corrected that
expectation and repeated the interaction. The action to
stop the whole fleet showed its scope and asked for confirmation. Even
at 30 × 14, with color off and ASCII enabled, it showed two workers and
one queued assignment. Escape dismissed it and the demo finished.
See `demo-ship1/`, `demo-resize1/`, `demo-cancel{1,2}/` and `demo-access1/`.

I also compared the same saved run on both revisions. All 20 pairs of
captured screens matched, including color, search, scroll, details,
refresh, help, resize and idle. All 91 files retained their digests.
At 30 columns the read-only badge still fits, but `stream-4/1` becomes
`-4/1` and the hint for reading history is clipped on both revisions.
See `saved-base2/`, `saved-ship1/` and `demo-shots3/`. The first driver
typed into the message box instead of switching to the transcript. The
first two image exports mishandled trailing spaces or line-drawing glyphs.
The corrected export uses a fixed cell per glyph. These are visual
checks. The latency measurements use actual terminal writes.

## Checks beyond the standard workloads

`accept-probes1/` exercises all twelve new benchmark files,
including the agent fixture. These smoke checks used the reviewed
branch. For example, a durable Pi session with 10,000 entries went
through the runtime surface. The first read took 100 queries.
An unchanged checkpoint took one query. Extending the last note by
one byte took two, and editing earlier content took 101. Even the unchanged read still
checked 3,020,288 logical bytes. See `cand-1-session.jsonl`.

The [large result measurements](#the-cost-of-a-block-when-many-readers-ask-for-it)
at `06e8ebb` still apply to the same reader implementation.
Traversing a mixed Unicode dependency on disk took 387 → 34 ms
(11.10×, 9.46–15.97 in seven pairs). The tool result took 2,227 →
383 ms. Logical bytes read stayed the same. Rechecking the current
bytes protects against replacement or corruption between pages.
This leaves the 100× reduction in rereads open.

The measurements in `accept-probes-repeat/` used the same probes
on both revisions in five alternating pairs. Resource
costs cover the whole child process including its fixture and checks.
Phase times cover only the named operations.

The first attempt (`accept-probes-pairs/`) stopped after 27
successful processes. The driver exited on SIGTERM during the
fourth original mention trial. I could not establish the source
of the signal. The five original store files include a claim and
an empty journal. No corresponding worker remained in the process
list. I kept the evidence and repeated the entire comparison in
a separate directory.

The recovery check used a private copy in `mentions-reconcile1/`.
The claim blocked a second owner. An invalid token failed. With
the correct token the copy reopened and closed twice at revision
zero with no accepted command or effect. All five original files
retained their hashes.

### Admission, mentions, notices and transcripts

The admission component starts with the command and definitions
ready. It measures `prepareCommand` and the first `reduce`. A second
pass separately validates the entire nonempty addition. The diamond
has one root, a wide middle and one dependent on the whole middle.
At 2,048 workers that's 4,092 edges.

| Component                                             | Before | After |      Speedup (range) |
| ----------------------------------------------------- | -----: | ----: | -------------------: |
| Admit 8 independent workers                           |   3.25 |  2.97 |    1.13× (0.86–1.22) |
| Admit 512 independent workers                         |   70.9 |  27.3 |    2.47× (2.34–3.16) |
| Admit 2,048 independent workers                       |    775 |   103 |    7.65× (7.04–8.12) |
| Admit 2,048 in a diamond                              |    772 |   107 |    7.70× (7.19–7.86) |
| Validate the same diamond again                       |    630 |  24.4 | 25.56× (24.13–27.56) |
| Open the `@` menu at 1,024 workers                    |    207 |  22.1 |   9.39× (8.35–10.39) |
| Narrow that menu to `@w` after a send                 |    159 |  2.11 | 73.07× (39.42–94.75) |
| Route a mention to the last worker                    |   37.1 |  2.61 | 14.30× (11.48–17.98) |
| Match the first payload of eight notices              |   0.13 |  0.27 |    0.49× (0.42–0.52) |
| Match eight visible notices among 2,048               |   4.79 |  1.29 |    2.89× (2.33–4.07) |
| Match all 2,048 notices                               |    327 |  1.66 | 197.7× (186.8–207.9) |
| Open and compose a 10,000-entry transcript            |    543 |   108 |    5.00× (4.57–5.23) |
| Process four unrelated events and compose after each  |  1,585 |  1.59 |   1,012× (861–1,243) |
| Process two events on the selected worker and compose |    764 | 10.39 | 72.89× (61.97–83.10) |

The 2,048-worker independent snapshot took longer to reindex,
2.08 → 2.64 ms. The diamond took 16.75 → 4.01 ms. Every rebuilt
index returned the expected ready assignments. The mention test
compared all four suggestion digests, checked the active assignment,
retried the send and observed one definition discovery per host.
The notice rows measure the first match at each size. The full
2,048-message payload was 296,802 bytes. Each test also repeated
the match four times and checked the returned IDs in order.

The transcript probe uses a scripted UI source and the disk-backed
conversation reader. The initial load still took 100 queries and
read 4,073,494 logical bytes. The probe composed 40 more identical
frames. Then a second worker started and finished two responses.
These four updates took 400 queries and 16,293,976 bytes on the
original. The branch needed **zero queries and zero reads** for
those events. Each update still advanced the revision and rendered
a complete matching screen. The selected worker's two updates took
200 → 2 queries and 8,146,988 → 2,571,524 bytes.

| Whole probe                                      |        Wall |   Speedup (range) |           CPU |  Peak RSS |
| ------------------------------------------------ | ----------: | ----------------: | ------------: | --------: |
| Admission, both shapes at seven sizes            | 4,424 → 916 | 4.87× (4.37–5.01) | 4,768 → 1,208 | 230 → 206 |
| Mentions with intervening sends                  | 1,736 → 797 | 2.18× (1.75–2.28) | 2,227 → 1,059 | 272 → 224 |
| Notices, nine payloads at five sizes             | 2,670 → 546 | 4.90× (3.63–5.16) |   2,918 → 708 | 216 → 180 |
| Transcript, from startup through all six updates | 3,341 → 377 | 8.81× (6.77–8.86) |   3,997 → 470 | 337 → 126 |

### Delegation with real Pi tools

Each host used 16 children, eight slots and an inherited
parent note followed by 512 messages.
The leader read and edited private memory before delegation. Every
child saw the parent note, lacked the memory tools, read a file and
returned a typed result. The leader requested a second page. The host
checked the retry, gave the leader a follow-up and inspected the
journal after close. The first and last columns for child requests
start at the leader's delegation call. With 16 children the last
request is p95.

| Tool       | First child |    Last child |     Team wait | Whole process | Process speedup (range) |           CPU |  Peak RSS |
| ---------- | ----------: | ------------: | ------------: | ------------: | ----------------------: | ------------: | --------: |
| Direct     |   386 → 209 |   1,824 → 884 | 2,173 → 1,169 | 3,137 → 2,053 |       1.55× (1.44–1.60) | 3,307 → 2,361 | 278 → 251 |
| `codemode` |   428 → 292 | 1,889 → 1,008 | 2,246 → 1,306 | 3,298 → 2,230 |       1.47× (1.39–1.50) | 3,517 → 2,635 | 288 → 266 |

The last direct child reached the provider 2.07× sooner (2.05–2.10).
Opening the host took longer, 45.8 → 56.1 ms for direct calls and
42.6 → 57.1 ms with `codemode`. The request payloads stayed large.
Both paths made 40 scripted tool calls and produced 18 complete
usage records. The direct case measured 7,578,704 → 7,578,791 bytes
of serialized callback input. Tool schemas measured separately
totaled 191,774 bytes.
With `codemode` the corresponding numbers were 7,646,206 → 7,646,126
and 273,004. Journal lengths stayed at 557 and 560 revisions.
The fixture's synthetic output and cache counters matched within
each mode. The separate fresh-context smoke used four children and
checked that none saw the inherited note.

### Committed trees

The tree probe reads the same committed tree twice. Each pass opens
a new supervised Git session and pays for cleanup. After the timer,
it checks every path, mode and published byte. The process clock
includes those checks, repository creation and the second pass.

| Files and unique blobs |   First pass |  Second pass |  Whole process | Process speedup (range) |            CPU |  Peak RSS |
| ---------------------- | -----------: | -----------: | -------------: | ----------------------: | -------------: | --------: |
| 201 / 201              |  2,896 → 605 |  2,677 → 524 |  5,818 → 1,298 |       4.44× (4.04–4.70) |  5,360 → 1,554 | 335 → 274 |
| 1,000 / 16             | 10,397 → 531 | 10,186 → 488 | 20,881 → 1,273 |    16.23× (15.11–16.82) | 17,527 → 1,595 | 393 → 284 |

The 201-file case went from 201 `cat-file` commands to one per pass.
All Git commands together fell from 214 to 16. It still published
201 blobs and 5,116 bytes. With repeated content, `cat-file` calls
fell from 1,000 to one and total commands from 1,013 to 16. The
manifest still covered all 1,000 files. Reusing a verified object
within one read cut publication calls from 1,000 to 16 and submitted
bytes from 24,372 to 390. File descriptors peaked at 88 → 107 in
the unique case and 110 → 91 in the repeated case.

### When the worktree team runs

`*-finish.jsonl` starts with a busy worker. It accepts eight more
workers on a common committed checkout, changes a file in the source,
retries, then accepts a ninth isolated worker in a separate command.
The host raises capacity from one to two and runs all the work.
This exercises actual workspace preparation, provider calls and cleanup.

| Step                 | Before | After |      Speedup (range) |
| -------------------- | -----: | ----: | -------------------: |
| Eight-worker receipt | 24,628 |   618 | 39.66× (28.32–40.63) |
| Later single receipt |  3,013 |   484 |    6.39× (6.13–6.45) |
| Release and wait     | 11,184 | 4,986 |    2.24× (2.09–2.32) |
| Entire process       | 39,919 | 7,007 |    5.76× (5.43–5.91) |

All ten assignments completed, one call each, with confirmed cleanup,
nine separate worktree destinations and 244 journal frames. The user
edit and original index survived. Each worktree had the original
committed content. CPU fell from 43.0 to 12.4 seconds, sampled peak
RSS from 630 to 557 MiB and retained bytes from 5,943,226 to 1,990,986.
The process spent most of its remaining time after releasing the busy
worker. Further changes to the initial receipt alone could save about
0.6 seconds.

## Opening the same saved run

`history-final/` uses a single original journal per size. The
1,000-revision control holds the state at one worker and pads the
history with capacity changes. The larger histories have 100 and
1,000 workers respectively, 40 response turns apiece, results and
notice deliveries. The largest journal was 54,648,620 bytes. Its
run directory occupied 61,352,550 bytes including artifacts and
metadata by apparent size.

Each side started from identical copies at the same absolute path
in five alternating pairs. The audit compared hashes before reading
and after each process. Only opening with ownership added a file under
`owners/`. The saved reader, latest CLI status and live owner agreed
with the original state digest. The exact CLI result matched its
artifact digest. The tail subscription returned the expected ten
revisions. The sources were local. The operating system could cache
files throughout.

The second reader opens through the project catalog while the first
saved reader is still reachable. It rechecks the bytes before reuse.
The next access through the same catalog returns that open reader
after checking the run's location and identity. Subscribing to its
snapshot measures local reconnect. Process reattachment has different
costs and ownership checks.

| Within the host                |      1k fixed |     10k mixed |     100k mixed |      100k speedup (range) |
| ------------------------------ | ------------: | ------------: | -------------: | ------------------------: |
| Open saved source              |   54.4 → 64.8 |     325 → 267 | 12,981 → 1,857 |         7.10× (6.56–7.38) |
| Saved status                   | 0.859 → 0.896 |   5.20 → 2.52 |    67.4 → 13.7 |         4.27× (4.04–5.18) |
| Saved exact result             | 0.224 → 0.237 | 0.224 → 0.259 |  0.338 → 0.391 |         0.86× (0.83–1.03) |
| Saved last ten events          | 0.229 → 0.299 | 0.213 → 0.291 |  0.242 → 0.329 |         0.70× (0.67–0.80) |
| List the project               |   1.38 → 1.47 |   2.72 → 2.08 |    2.11 → 4.45 |         1.22× (0.32–2.37) |
| Open a second saved reader     |   22.0 → 1.97 |    280 → 9.62 |  13,138 → 66.2 |   197.40× (176.94–205.36) |
| Reuse that catalog entry       | 0.818 → 0.756 |  1.69 → 0.791 |   1.27 → 0.648 |        1.95× (1.50–13.01) |
| Subscribe to its snapshot      | 0.179 → 0.077 |  4.15 → 0.091 |   54.4 → 0.076 |   670.99× (524.64–803.98) |
| Reopen with ownership          |   70.6 → 65.2 |     459 → 295 | 13,962 → 2,320 |         6.09× (5.88–6.14) |
| Owner status                   |  0.785 → 1.07 |   5.95 → 4.97 |    47.6 → 56.9 |         0.81× (0.64–1.39) |
| Owner status again             | 0.110 → 0.032 |  6.86 → 0.028 |   53.4 → 0.044 | 1221.94× (907.36–1447.91) |
| Owner exact result             | 0.242 → 0.377 | 0.369 → 0.382 |  0.478 → 0.520 |         0.83× (0.80–1.31) |
| Subscribe since ten events ago | 0.421 → 0.535 | 0.532 → 0.416 |  0.491 → 0.449 |         1.07× (0.88–1.16) |
| Close the owner                |   4.29 → 4.85 |   18.7 → 22.8 |    91.2 → 92.5 |         1.02× (0.89–1.14) |

The second reader fell from 13.14 seconds to 66 ms at 100k revisions.
The first reader still spent 1.86 seconds opening the same journal.
The two timings include validation. A live owner also pays for its
first snapshot. The first status query at 100k took longer, 47.6 →
56.9 ms. The very short repeated query reuses a frozen projection
within the host. Serializing that status for another process costs
more. A saved exact lookup and ten-event query both took slightly
longer once the source was open.

Each CLI row below includes startup, full verification, output to a
file and exit. The saved process includes both readers, listing,
queries and reconnect. The owner process opens independently and
closes after checking the tail. Each of the four programs had an
independent Node compile cache per size and side.

| Fresh process               |           Wall | Wall speedup (range) |            CPU |   Peak RSS |
| --------------------------- | -------------: | -------------------: | -------------: | ---------: |
| 1k Saved checks             |      270 → 202 |    1.31× (0.97–1.41) |      437 → 273 |  121 → 109 |
| 1k Status with `--latest`   |      218 → 167 |    1.26× (0.97–1.41) |      339 → 230 | 115 → 95.0 |
| 1k One exact CLI result     |      215 → 172 |    1.24× (0.87–1.39) |      346 → 240 | 113 → 97.3 |
| 1k Owner checks             |      273 → 216 |    1.20× (0.94–1.40) |      417 → 271 | 120 → 97.0 |
| 10k Saved checks            |      834 → 441 |    1.92× (1.63–2.00) |    1,222 → 592 |  193 → 131 |
| 10k Status with `--latest`  |      515 → 401 |    1.26× (1.10–1.34) |      747 → 530 |  153 → 128 |
| 10k One exact CLI result    |      499 → 391 |    1.23× (1.19–1.41) |      729 → 513 |  149 → 127 |
| 10k Owner checks            |      717 → 481 |    1.47× (1.28–1.63) |    1,077 → 660 |  202 → 135 |
| 100k Saved checks           | 26,908 → 2,270 | 11.66× (11.09–12.55) | 28,359 → 2,950 |  525 → 288 |
| 100k Status with `--latest` | 13,588 → 2,161 |    6.15× (5.87–6.40) | 14,476 → 2,816 |  453 → 284 |
| 100k One exact CLI result   | 13,390 → 2,042 |    6.59× (6.45–6.73) | 14,207 → 2,669 |  420 → 259 |
| 100k Owner checks           | 14,466 → 2,762 |    5.20× (5.19–5.28) | 15,685 → 3,551 |  531 → 385 |

The 1k case exposes startup regressions. First open within the
saved process rose from 54.4 to 64.8 ms and was slower in all five
pairs. With an empty compile cache, the first exact CLI process took
239 → 276 ms at 1k. The other four had a median of 214 → 168 ms.
At 100k the corresponding figures were 13,801 → 2,092 and 13,284 →
2,037 ms. The 100k first saved open ranged from 12,901 to 13,385 ms
on the original and 1,767 to 1,965 ms on the branch. Even if all the
other parts of that exact CLI lookup were free, a first verification
of this duration would still miss a tenfold improvement.

See `history-final/final-pairs.txt`, the per-process JSON lines,
file digests and ownership deltas. The complete comparison used
120 fresh processes after generating the three fixtures.
`history-final-check/` is a separate small trial. The
[replay experiments](#what-is-left-in-a-first-semantic-replay)
compare faster reductions with the cost of validating every frame.

## Worktree admission and patch handoff

### Cancelling 128 queued worktrees

In `team-final128/` the normal host accepted 128 workers behind one
busy slot on a 201-file repository. Each asked for a worktree based
on committed content. The probe changed a source file, preserving
its size and restoring its timestamp. Retrying returned the same
receipt. A separate command added one more worker from a fresh
capture. Cancelling the run stopped all 130 assignments, including
the slot holder, with confirmed cleanup. Only the slot holder called
the provider. The queued workers never materialized worktrees.

| Step, five pairs                 |  Before | After |             Speedup (range) |
| -------------------------------- | ------: | ----: | --------------------------: |
| Accept 128 plans                 | 381,700 |   981 |     401.02× (354.57–432.58) |
| Exact retry                      |    1.79 |  0.89 |           2.01× (1.46–2.65) |
| Add the later worker             |   3,009 |   493 |           6.15× (5.82–6.58) |
| Acknowledge cancellation         |    19.5 |  12.3 |           1.52× (1.37–1.69) |
| Release the slot holder and wait |     587 |   167 |           3.53× (3.28–3.82) |
| Close                            |    17.6 |  17.4 |           0.98× (0.84–1.16) |
| Inspect after close              |    28.9 |  24.5 |           1.18× (1.10–1.47) |
| Whole process                    | 390,044 | 2,624 | **149.48× (125.15–166.75)** |

The first pair used empty Node compile caches and took 387.68 →
3.10 seconds. The other four processes per side had medians of
391.17 → 2.56 seconds. Each ran in a new repository and store.
CPU for the whole process fell from 336.29 to 2.97 seconds,
sampled peak RSS from 455 to 377 MiB and peak file descriptors
from 117 to 108. No observed child survived the host.

Every saved run had 158 journal frames, an empty tail and no
remaining owner. All 129 plans had distinct worktree destinations.
The first 128 plans used one base artifact on the branch, down
from 128. The run retained 54,018,496 → 1,518,497 bytes. The
check compared the original index byte for byte and checked the
user edit. See `final.txt` and `audit.txt` in `team-final128/`.

The speedup comes from sharing that first capture and batching
Git reads within it. A later command still has to check the source.
The cost of preparing a directory, calling the provider and settling each
worker remains. See [the team that ran to completion](#when-the-worktree-team-runs)
for a comparison including that work.

### From one file edit to rollback

These comparisons use `bench/workspace.ts`, the durable store and
real setup. The file count refers to generated source files. The
repository also includes a symlink, ignore and inclusion rules,
ignored files, an untracked file and an unrelated edit. Dirty and
committed specify which starting contents the isolated worker sees.
Both runs preserve the user's changes in the original checkout.

Each process checks shared preparation and two independent freezes.
It sets up one isolated directory, releases and resumes it, previews
a one-file edit, then previews again after changing the contents
while restoring the timestamp and keeping the size. It applies the
second edit, retries with the same ID, rolls back and checks both
Git indexes and the original HEAD. Fixture creation, assertions and
shutdown count toward the whole process. No provider runs here.

| Elapsed ms         |       1k dirty |        10k dirty |    10k committed |
| ------------------ | -------------: | ---------------: | ---------------: |
| Freeze shared      |    3.04 → 3.17 |      2.84 → 3.10 |      2.78 → 2.89 |
| Prepare shared     |    5.83 → 5.41 |      5.25 → 5.51 |      5.46 → 5.33 |
| Freeze isolated    |  5,679 → 1,132 |   53,782 → 5,949 |  154,912 → 4,989 |
| Second freeze      |    3,394 → 665 |   30,762 → 1,928 |  128,831 → 1,063 |
| Prepare with setup |  5,985 → 1,851 |   47,467 → 5,541 |   47,641 → 5,002 |
| Resume             |      535 → 355 |        525 → 366 |        541 → 363 |
| Preview            |    6,285 → 638 |   60,297 → 1,778 |   58,711 → 1,824 |
| Preview after edit |    6,126 → 645 |   58,118 → 1,779 |   57,701 → 1,820 |
| Apply              |   17,182 → 962 |  168,707 → 2,690 |  168,057 → 2,733 |
| Retry              |      518 → 343 |        527 → 354 |        529 → 358 |
| Rollback           |      773 → 442 |        788 → 439 |        760 → 452 |
| Whole process      | 47,020 → 7,339 | 423,381 → 21,781 | 621,281 → 19,664 |

| Repository    |       Freeze speedup |           Prepare |              Preview |                Apply |        Whole process |
| ------------- | -------------------: | ----------------: | -------------------: | -------------------: | -------------------: |
| 1k dirty      |    5.04× (4.44–5.68) | 3.19× (3.17–3.57) |   9.86× (8.98–10.32) | 17.56× (16.90–18.12) |    6.32× (6.21–6.53) |
| 10k dirty     |    8.96× (8.50–9.68) | 8.86× (8.37–9.71) | 33.50× (31.29–35.92) | 61.81× (58.87–63.92) | 18.98× (18.33–20.13) |
| 10k committed | 31.05× (29.50–31.90) | 9.53× (9.27–9.92) | 32.89× (30.21–33.39) | 61.48× (59.76–64.64) | 31.28× (31.02–31.61) |

Each row uses five pairs. The freeze and preview ratios refer to
the first isolated freeze and first preview. The second independent
freeze on the same host and repository improved 15.96× (15.26–16.44)
with dirty files and **121.23× (116.88–124.48)** with committed
content at 10k. The second capture checks the source again and can
reuse objects already in the store. Previewing again after the edit
improved 32.85× (30.14–34.68) and 32.22× (30.54–32.76) respectively.

| Repository    |    First process |  Later processes |              CPU |  Peak RSS | Peak descriptors |
| ------------- | ---------------: | ---------------: | ---------------: | --------: | ---------------: |
| 1k dirty      |   47,020 → 7,571 |   46,965 → 7,291 |   35,006 → 9,627 | 451 → 344 |        100 → 108 |
| 10k dirty     | 411,393 → 22,442 | 425,171 → 21,562 | 281,489 → 33,640 | 521 → 440 |        117 → 108 |
| 10k committed | 609,900 → 19,664 | 622,025 → 19,692 | 426,931 → 29,671 | 512 → 448 |        117 → 108 |

The process columns split the first pair from the next four.
Every process used a fresh repository and store. The 1k and 10k
dirty pairs each began with an empty compile cache per side.
The 10k committed pairs reused the corresponding 10k cache.
The remaining columns cover all five pairs. No sampled child
survived. See `accept-probes-repeat/*-patch.*` and
`workspace-10k-pairs/`, including `final-pairs.txt` and `audit.txt`.

At 10k, preparing the isolated directory still took five to six
seconds, roughly a quarter of the whole process on the branch. Neither
preparation nor the first dirty freeze reached 10× in any pair.
Each first freeze pays for publishing the initial blobs. Preparation
must materialize the selected files, run setup and verify the
destination. The [workspace profiles](#where-the-next-workspace-second-goes)
count those syncs and compare grouping strategies. The next test
should separate the cost of destination writes from identity checks
and setup. Try pipelining independent file writes with verification
while checking replacement, draining failures and preserving every
sync.

## How to repeat the comparisons

Start in a clean source checkout on the performance branch. Use the same
Node, Pi binary and dependencies on both sides. The examples use Bash.
Keep the checkout and the results on the same kind of storage for a
whole comparison. Never use a developer's run directory as a fixture.

```sh
set -eu
base=4f0109f44792d3857668d6faeffa9945c7d5800e
candidate=$(git rev-parse HEAD)
trees=$(mktemp -d)
mkdir -p bench/results
runs=$(mktemp -d "$PWD/bench/results/comparison.XXXXXXXX")
for side in before after
do
  rev=$base
  if [ "$side" = after ]; then rev=$candidate; fi
  git worktree add --detach "$trees/$side" "$rev"
  (cd "$trees/$side" && npm ci --ignore-scripts && git status --short)
done
cmp "$trees/before/package-lock.json" "$trees/after/package-lock.json"
export PINATA_PI="$(command -v pi)"
for i in 1 2 3 4 5
do
  order="before after"
  if ((i % 2 == 0)); then order="after before"; fi
  for side in $order
  do
    (cd "$trees/$side" &&
      NODE_COMPILE_CACHE="$runs/$side-cache" node --expose-gc bench/run.ts \
        --mode lean --viewer detached --repeat 1 \
        --scenario fanout-1 --scenario fanout-8 --scenario fanout-32 \
        --scenario fanout-64 --scenario chain --scenario builder \
        --scenario stress-64 --scenario ux-8 --out "$runs/$side-$i.json")
  done
done
```

Run the original protocols on clean trees first. Repeat the loop with
a new output name and compile cache for each profile. For scale select
`scale-fanin-256`, `scale-batches-8` and `scale-queue-1000`. For Pi use
`--host pi` and the original scenario defaults for mode and viewer.
For TUI select `--host tui --scenario ux-8 --mode observe --viewer attached`.
For process loopback use `bench/process.ts` with `fanout-1` and `fanout-8`.
The [performance guide](README.md#performance) gives the wrapper, storage
and gate commands. Keep the wrapper's original paths and copies together.

The twelve additional files under `bench/` exercise production code
with scripted fixtures. To run a probe missing from the base, put the
same file in both source trees after the clean runs. For example,
this measures accepting worktrees, retrying, cancelling and closing.
The command records elapsed time, including imports and fixture setup.
Read the JSON lines for timings inside that boundary.

```sh
cp "$trees/after/bench/worktree-team.ts" "$trees/before/bench/"
for i in 1 2 3 4 5
do
  order="before after"
  if ((i % 2 == 0)); then order="after before"; fi
  for side in $order
  do
    name="$runs/$side-team-$i"
    (cd "$trees/$side" &&
      { time NODE_COMPILE_CACHE="$runs/$side-team-cache" \
        node --expose-gc --import ./engine/typescript.mjs \
        bench/worktree-team.ts "$name" 128 cancel committed \
        > "$name.jsonl"; } 2> "$name.time")
  done
done
```

For the saved-run comparison, create the history once using the base.
Use the same absolute path each time. Keep the original separate from
ownership changes. For example, use the variables from the first block
and a fresh directory under `runs`.

```sh
cp "$trees/after/bench/history.ts" "$trees/before/bench/"
h=$(mktemp -d "$runs/history.XXXXXXXX")
project="$h/workspace"
store="$project/.git/pinata/runs/retained-mixed-100000"
probe=(node --expose-gc --import ./engine/typescript.mjs bench/history.ts)
(cd "$trees/before" && "${probe[@]}" create "$project" 100000 mixed > "$h/seed.jsonl")
mv "$project" "$h/seed"
for i in 1 2 3 4 5
do
  order="before after"
  if ((i % 2 == 0)); then order="after before"; fi
  for side in $order
  do
    name="$h/$side-$i"
    cp -a "$h/seed" "$project"
    (
      cd "$trees/$side"
      time NODE_COMPILE_CACHE="$h/$side-saved" "${probe[@]}" saved "$project" 100000 mixed > "$name.saved.jsonl"
      time NODE_COMPILE_CACHE="$h/$side-latest" node bin/pinata.mjs status --latest --workspace "$project" --json > "$name.latest.json"
      time NODE_COMPILE_CACHE="$h/$side-exact" node bin/pinata.mjs result "$store" worker-0 1 --json > "$name.exact.json"
      time NODE_COMPILE_CACHE="$h/$side-owner" "${probe[@]}" owner "$project" 100000 mixed > "$name.owner.jsonl"
    ) 2> "$name.time"
    mv "$project" "$name.after"
  done
done
```

Compare each saved and owner state digest with `seed.jsonl`.
Check the status digest and the exact result's artifact digest.
Verify that all files in the original store retain their hashes.
A successful ownership cycle adds a record under `owners/`.
Keep the output trees through review.

The guide shows the nested, steering, patch and history commands.
Other probe arguments follow. Use the same Node flags and substitute
a fresh path for `OUT` each time.

| Probe under `bench/` | Arguments                    | Boundary                                                            |
| -------------------- | ---------------------------- | ------------------------------------------------------------------- |
| `admission.ts`       | `8 64 128 256 512 1024 2048` | Independent workers and diamonds, including nonempty validation     |
| `tree.ts`            | `OUT 201 201 2`              | Two full manifest reads with supervised Git and byte checks         |
| `session.ts`         | `OUT 10000 durable surface`  | Pi checkpoints, paging, append and edit through the runtime surface |
| `transcript.ts`      | `OUT 10000`                  | A live selection during another worker's stream                     |
| `mentions.ts`        | `OUT 1024 updates`           | Pi completion, routing and durable send during updates              |
| `notices.ts`         | No arguments                 | Match notice text against provider payloads                         |

Copy `bench/nested-agents.ts` together with `bench/nested.ts`. Keep the
same fixture, file counts, directory depth, history, token delay and
concurrency. Save each fresh process's output and exit status. A repeat
open occurs inside the same host. A second process can reuse the Node
compile cache and OS file cache, but starts without a live Piñata session.
For a cold compile, allocate another empty compile cache for **each**
side. No measurement here assumes the OS file cache was empty.

The paths in the experiment log identify local, ignored evidence.
They include the supplied brief, instrumented source copies and
diagnostic scripts under `lab/`. Those scripts and raw sessions stay out
of Git. Only the checked-in driver and probe commands above are meant
to run on a fresh checkout. The historical experiments below describe
their own revisions. Use the review tables for the current comparison.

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
- [x] 1. Run the independent baseline (`repro/`), profile admission, queue wait,
      hold, sync, CPU and GC. Cross 1/2/4/8/16 reservations with separate and
      shared barriers. Try speculative selection with revalidation. Aim for
      550 ms command p95 at 64 workers and 10× lower wall time separately.
      Check first, median, last, cancellations, peak memory and starvation.
- [x] 2. Measure large tool and dependency reads and 10k-entry conversation
      invalidation. Compare bounded buffers, immutable chunks and indexes.
      Target 100× fewer repeated bytes and zero unrelated reloads. Reject any
      cache that hides changed bytes or leaks access. Check Unicode offsets,
      seeks, abandonment, reassembly and bounded envelopes.
- [x] 3. Reduce repeated durable work. Try grouping independent observations,
      concurrent immutable publication, bounded verification and vectored I/O.
      Stage against private state and publish only after sync. Retain exact
      request recovery, valid partial prefixes, owner checks and fault hooks.
      Compare 1/8/32/64 workers, stress, chain and builder.
- [x] 4. Scale admission, queue release, inbox and notifications with changed
      entries. Compare queue-1000, fanin-256, batches-8, wide DAGs, follow-ups,
      nested grants and historical scans. Check generated cases against scans
      and baseline effects. Aim for 10× lower ready-to-request tails.
- [x] 5. Measure saved and live status, exact reads, latest, replay, reopen,
      reconnect and subscription at 1k/10k/100k revisions. Preserve semantic
      replay, corruption errors and immutable public values. Reduce copying
      and repeated verification without trusting derived indexes.
- [x] 6. Replace per-file Git startup with bounded supervised batch reads.
      Measure 201, 1k and 10k files, duplicates, dirty and committed bases,
      setup, isolated patch preview, apply and rollback. Target 100× fewer
      blob commands and 10× less elapsed time. Keep independent destinations
      and all conflict, user edit, journal and cleanup checks.
- [x] 7. Profile imports, model registry, bootstrap, sessions, loadouts and
      process handshake. Test code preloading, lazy startup and signal handling.
      Compare cold and warm launches including child resources. Measure typed
      reports, `codemode`, notices, context and memory. Keep credentials, grants,
      sessions and mutable extension state isolated.
- [x] 8. Measure Fleet and transcript work per visible frame, streaming,
      navigation and idle. Try layout reuse and narrower invalidation. Require
      p95 request latency within 100 ms at eight workers, fresh state,
      preserved drafts, Unicode, animation and reduced motion. Check actual
      output, reconnect and resize at 120, 60 and 30 columns. Seek a 100×
      elapsed reduction on a long conversation operation.
- [x] 9. Recheck matched cohorts, adverse cases and regressions. Run focused
      tests per change, full offline suite, static checks, API and reference
      checks, native Pi, package, backend, fault, PTY and prose checks.
      Review the diff, evidence, limits and rejected designs.

Additional hypotheses tested before adoption

- Split the command queue into ordered runs of synchronous transition planners
  separated by ordinary transactions. A pending writer naturally accumulates
  plans with no timer. Predict at least 2× fewer syncs under contention. Discard
  if retries, cancellation ordering or independent errors change.
- For byte-identical JSON, compare native byte equality against hashing and
  parsing every continuation. Predict at least 2× less CPU for large repeated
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
loopback providers only. No paid calls or releases.

## Independent baseline

`repro/runtime.json` recorded 12 successful attempts. Across three fresh hosts
per row, median command p95 and median wall time in ms were 53/214 (one),
411/930 (eight), 6124/8915 (64) and 5142/5845 (stress). At 64 the middle
command p95 worker waited 5522 ms after acceptance. Even eliminating that
interval leaves 602 ms. The 64-worker wall range was 6822 to 9099 ms. Each
attempt synced 2177 frames in 1793 groups. The supplied 5504 ms observation
is a useful reference, but the comparison needs fresh pairs.

## Reservation experiments

The trace in `lab/base/` adds queue entry, commit, subscriber and GC timestamps
to the same scripted engine. Its p95 worker was scout-61. The 5,727 ms path
comprised 198 ms to acceptance, 5,149 ms to preparing, 129 ms to backend and
252 ms to first workload request (rounded). Of the reservation work through
that rank, 4,858 ms went to waiting and 288 ms to holding the queue. Earlier
workspace and launch turns held it for 899 ms, response turns 875 ms, usage
439 ms, outcomes 438 ms, settlement 375 ms and context 362 ms. Removing all
reservation wait alone would still leave about 869 ms.

`lab/waves.jsonl` and `lab/cancel.jsonl` record one diagnostic run per design,
with a separate 64-worker cancellation during first preparation. The first four
times are command to workload request in ms. Cancel is time to receipt in the
controlled fixture. Peak RSS is MiB. Use these runs to choose experiments only.
`lab/wave-plot.svg` aligns the request times with both costs.
`lab/wave-plot.html` compares any of the four timings against
each cost. Rebuild both locally with `python3 -I lab/wave-plot.py`
from the evidence directory.

| Wave | Shared sync | First |  p50 |  p95 | Last | Wall | Cancel | RSS | Journal syncs |
| ---: | :---------- | ----: | ---: | ---: | ---: | ---: | -----: | --: | ------------: |
|    1 | no          |   412 | 2878 | 6084 | 6427 | 7473 |     11 | 268 |          1793 |
|    1 | yes         |   335 | 4887 | 7726 | 7977 | 8763 |     11 | 245 |          1793 |
|    2 | no          |   351 | 2059 | 4674 | 4814 | 6340 |     18 | 264 |          1793 |
|    2 | yes         |   365 | 2091 | 4955 | 5111 | 6777 |     12 | 263 |          1761 |
|    4 | no          |   404 | 1769 | 3677 | 3691 | 6477 |     17 | 255 |          1793 |
|    4 | yes         |   530 | 1935 | 3926 | 3947 | 6938 |     20 | 262 |          1745 |
|    8 | no          |   686 | 1882 | 3077 | 3164 | 6929 |     24 | 260 |          1793 |
|    8 | yes         |  1805 | 3448 | 4939 | 5008 | 8345 |     13 | 252 |          1737 |
|   16 | no          |  1135 | 2035 | 3091 | 3175 | 6775 |     37 | 261 |          1793 |
|   16 | yes         |  1102 | 1824 | 2592 | 2735 | 6330 |     15 | 259 |          1733 |

Large waves move contention into preparation and delay the first worker.
Keep the first worker separate and start with groups of up to four.
The two size-one cells have identical behavior and illustrate timing noise.

## Transcript evidence

`transcript-1/` compares `8c94195` with the baseline plus the identical
`bench/transcript.ts`. Run `node bench/transcript.ts NEW_DIRECTORY 10000`.
Seven alternating fresh process pairs use synthetic response events, a live
router, chunked disk artifacts and a 120 by 40 screen. Each process checks the
composed lines for equality and consumes all revisions. The boundary ends at
composition, before terminal writes. Rows report medians and paired ratios
with the full observed range.

| Operation                                                   | Baseline ms | Candidate ms |    Paired speedup |
| ----------------------------------------------------------- | ----------: | -----------: | ----------------: |
| Initial open                                                |         507 |          506 | 1.00× (0.94–1.02) |
| Cached frame p95 across 40 frames                           |        0.91 |         0.49 | 1.86× (1.18–2.35) |
| Other assignment response to complete frame, median of four |         399 |         0.33 |  1229× (792–1364) |
| Selected assignment, unchanged evidence, median of two      |         382 |         60.9 | 6.46× (5.93–7.17) |

The unrelated event now requires zero queries and zero retained reads, down
from 100 queries and 4,073,494 logical bytes. Peak RSS for the whole process
fell from 329 to 232 MiB. The first page still checks the entire saved chain
on a selected refresh. Gaps prompt a fresh read. The follow-up experiment
will measure changed evidence and the cost of rendering a fresh viewport.

## Paging experiments

`lab/offsets.mjs` covers 101 seeks in 1.2 MB of ASCII, emoji, combining marks
and mixed text. Five runs per shape included index creation. On ASCII the
flat table took 56.1 ms, the tree 56.2 ms and full byte comparison with a
private snapshot 3.1 ms. On mixed text the same medians were 57.7, 58.0
and 3.8 ms. A chunk-only read took 5.9 ms and a resident-only read took
1.5 ms for mixed text. Both miss edits outside the selected range of the
original file. The output of a mutable port alone cannot prove unchanged
content without checking every byte.

`pages-1/` (two exploratory pairs) still paid for the file reader's SHA on
every request. The next experiment moved verification of the built-in read
into the page reader. Wrappers still see every read. Each of the two caches
keeps at most 32 weakly owned snapshots, charging up to 16 MiB for source
bytes and decoded text. A miss, eviction or large result takes the full
validation path. Every request checks authority or a signed cursor and the
entire current artifact.

`pages-2/` contains five interleaved pairs using `lab/paging-raw.mjs`, a
fresh directory, canonical response encoding, exact reassembly, identical
offsets and fresh read counts. These timings include the first page and
all continuations. The tool case includes publication. A dependency is
already published when the worker starts reading it.

| Result and port           | Baseline ms | Candidate ms |    Paired speedup | Logical reads |
| ------------------------- | ----------: | -----------: | ----------------: | ------------: |
| 4 MiB tool, memory        |         462 |         56.7 | 8.04× (7.07–8.81) |           132 |
| 4 MiB tool, disk          |         684 |          202 | 3.37× (3.12–3.68) |           132 |
| 1.2 MB dependency, memory |         174 |         11.0 | 16.1× (14.3–18.0) |           101 |
| 1.2 MB dependency, disk   |         218 |         64.5 | 3.39× (3.28–3.61) |           101 |
| Mixed dependency, disk    |         332 |         55.6 | 5.98× (5.04–6.47) |            77 |

The 101-page traversal needs one full dependency decode and schema parse
when resident. Byte traffic through the original port is unchanged. The
48-way mixed dependency traversal took 203 to 39.5 ms, and abandoning the
first page took 22.4 to 5.4 ms for all 48. The mixed tool first page after
an ASCII traversal regressed from 23.5 to 28.8 ms in memory. Fresh first
page pairs in `pages-first/` showed 26.3 to 28.5 ms (nine pairs). Recheck
separately after removing a duplicate envelope encoding.

After reusing the encoded envelope, eleven fresh pairs in `pages-first2/`
gave 26.2 to 26.5 ms in memory, 29.8 to 30.6 ms on disk and 56.0 to 52.0 ms
with 48 concurrent readers. All three paired ranges span parity.

## Admission, publication and scheduling

Five fresh process pairs in `admission-2/` use `bench/admission.ts` including
a real accepted transition, validation, index rebuild and preparation.
At 2048 workers, admission fell from 776 to 108 ms for independent workers
and 787 to 125 ms for a wide diamond (paired medians 7.20× and 6.33×).
Validation fell from 623 to 32 ms for independent workers. Rebuilding the
diamond index fell from 12.3 to 3.4 ms. The changes build lookup maps once
and copy each changed list once per batch. The later inbox index preserves
message order, including integer keys. Check overall throughput separately.

`lab/speculate.py` tried planning the next group during sync. Exact revision
and owner revalidation discarded 52 of 60 selections at size four, 40 of 56
at eight and 16 of 48 at sixteen. Ordinary selection already took less than
one millisecond total. The first request at eight took 2448 ms. Reject the
added state and wasted work. See `lab/ahead.{jsonl,log}`.

These single 64-worker diagnostic traces include an additional subscriber.
All times are ms. Each row adds to the preceding design.

| Trace                                 | First |  p95 | Last | Wall |  CPU | Journal syncs |
| ------------------------------------- | ----: | ---: | ---: | ---: | ---: | ------------: |
| `lab/base`                            |   312 | 5727 | 5997 | 6956 | 6378 |          1793 |
| `writer-1`, grouped observation plans |   300 | 4610 | 4815 | 5671 | 5221 |          1101 |
| `wave-1`, first alone then four       |   419 | 2565 | 2709 | 4721 | 4187 |           839 |
| `pub-1`, independent artifact writes  |   334 | 2477 | 2491 | 4406 | 4153 |           812 |

Only already queued plans share sync. An intervening command seals the group.
Validation conflicts can split before writing. Uncertain IO fences the group.
Tests inject failures before writing, at each record and on both sides of file
and directory sync. Others join a subscriber in the middle of publication,
cancel during reservation and interrupt one concurrent publication. Pending
puts drain before close. See `check/{writerfault,wave2,pub1}-tests.log`.

The p95 worker in `pub-1` still needed 180 ms to acceptance, 1705 to preparing,
266 to backend and 326 to request. Workspace and launch turns occupied 922 ms
of the queue before its reservation. Next, move artifact IO outside the runtime
queue and revalidate steering, continuation and cancellation at launch intent.

## Launch, settlement and notification evidence

The following are single diagnostic runs, recorded separately from the v1
scorecard. Each run uses the 64-worker scripted fan-out with the original
read, grep, list and report workload. The timings end at first
ordinary provider request and full cleanup respectively.

| Trace                     | First ms | p95 ms | Last ms | Wall ms | Journal syncs |
| ------------------------- | -------: | -----: | ------: | ------: | ------------: |
| `launch-1`                |      329 |   1982 |    2170 |    4071 |           616 |
| `finish-1`                |      321 |   2051 |    2236 |    3159 |           230 |
| `out-1` with CPU profiler |      366 |   2261 |    2586 |    3459 |           118 |

Launch releases the queue during artifact publication. A new message or a
changed session causes one rebuild under the queue. A cancelled assignment
cannot start. Settlement publishes a replacement result if cancellation
changes the reason while the file is written. Unreferenced immutable attempts
can remain after races. Reopening retains the original outcome, settled
result and stable notice. Tests in `check/{launch2,finish1,out1}-tests.log`
also cover grouped sync, replay and deduplicated delivery. The outbox index
rebuilds from replay and receives changes on committed revisions only.

The CPU sample in `out-1/fanout-64` includes 394 hits in Pi's synchronous
tool lookup and 325 launching grep. Pi's installed GrepOperations controls
file reads and directory checks. It does not provide a command resolver.
The tool workload and process lifetime are part of the measurement.

`wave-2/all.jsonl` varies subsequent wave size after the writer changes.
At 32 the p95 reached 776 ms, but the first request took 641 ms, the last
1471 ms and event loop p99 climbed to 193 ms. At four those values were
2726, 325, 2923 and 64 ms. Preserve the smaller group for now. Test ways
to reduce preparation and event loop pressure without delaying early work.

`notices-1/` uses five fresh process pairs. Run
`node --import ./engine/typescript.mjs bench/notices.ts` on each tree.
Each host takes the median of five calls on the same Pi branch and outgoing
payload, with exact ID and ordering checks. This is the production notice
scan component, excluding model service and the subsequent checkpoint.

| Branch entries | Notices in payload | Baseline ms | Candidate ms | Paired speedup (range) |
| -------------: | -----------------: | ----------: | -----------: | ---------------------: |
|              8 |                  8 |       0.020 |        0.026 |      0.97× (0.54–1.93) |
|            512 |                512 |        20.5 |         0.42 |      45.6× (32.3–53.0) |
|           1024 |               1024 |        77.6 |         1.29 |      60.7× (53.6–61.6) |
|           2048 |                  8 |        3.39 |         1.01 |      3.36× (2.69–3.93) |
|           2048 |               2048 |         316 |         1.79 |         176× (109–197) |

At 2048 full notices, CPU fell from 314 to 3.39 ms. Peak process RSS through
the full sweep fell from 212 to 193 MiB. The scan walks the payload once,
indexes eligible branch entries and checks each candidate's complete text
and marker in a single outgoing string. Brackets, nested markers, reordered
and duplicate entries, dropped content and cycles have explicit tests.

## Workspace experiments

Use `node --import ./engine/typescript.mjs bench/tree.ts NEW_DIRECTORY 10000 10000 1`
for a committed tree. In `tree-base/` a supervised capture through cleanup
took 2.72 s at 201 files and 126.47 s at 10,000. Each file started a Git
process. The first prototype in `tree-variants/` grouped up to 2048 objects
and 8 MiB per supervised command. An oversized blob goes alone. For the same
10,000 distinct blobs (268,890 bytes total) there were five commands. This
cuts blob calls 2000×. Serial publication took 23.67 s, eight at a time took
7.36 s and 32 took 5.06 s. These are individual diagnostics. The parser
requires exact ordering, Git identity, type, size, framing and complete output.

`bench/workspace.ts NEW_DIRECTORY 1000 dirty setup` exercises shared and
isolated preparation, dirty and ignored files, a symlink, setup, a resumed
assignment, two previews, application, exact retry and rollback. It checks
the restored file, unrelated edit, HEAD and both indexes. Pass `committed`
in place of `dirty` for a committed base. The 1k traces below instrument
filesystem and Git calls. Each row is one fresh host with the preceding
changes included. Times are seconds through each operation's cleanup.

| Directory          | Freeze | Repeat | Prepare | Preview | Changed preview | Apply |
| ------------------ | -----: | -----: | ------: | ------: | --------------: | ----: |
| workspace-sys-base |   5.95 |   3.49 |    5.72 |    6.18 |            6.48 | 16.72 |
| workspace-stage    |   5.55 |   1.90 |    4.35 |    4.63 |            4.88 |  5.16 |
| workspace-scan     |   1.54 |   1.07 |    2.47 |    1.68 |            1.69 |  2.79 |
| workspace-observe  |   1.36 |   1.15 |    2.46 |    1.32 |            1.33 |  2.18 |
| workspace-preview  |   1.32 |   1.14 |    2.35 |    0.97 |            0.93 |  1.97 |

- Ask Git which objects it has. Verify all retained bytes even on a hit.
  Temporary staging syncs fell from 2008 to four on first freeze and zero
  on repeat. Apply used two blob commands, down from 1004.
- Read independent files concurrently, keeping the two full observations.
  Drain the group before reporting failures. Materialize each link alone
  so it cannot race parent checks on filesystems with aliasing. The count
  of file and directory syncs for 1000 materialized files stayed at 2000.
- Compute identities on both reads and publish only the second observation.
  An edit that preserves file size and restores the modification time still changes the result.
- Keep disposable preview bytes private for one selection. Share a 16 MiB,
  16,384-file allowance across active previews and spill larger inputs to
  disk. Guardian and command evidence stay on disk. Unconfirmed cleanup
  retains the buffered files as well. See `check/preview1-tests.log`.

`workspace-base/` and `workspace-10k1/` are a single 10k comparison without
instrumenting calls. Freeze went from 56.79 to 8.09 s, repeat 32.55 to 5.62,
preparation 49.56 to 6.92, preview 59.08 to 2.33, changed preview 64.81 to
2.32 and apply 185.72 to 10.13. Retry took 562 to 513 ms. Rollback took 785
to 975 ms. The full disposable process, including fixture creation, used
294 to 52 CPU seconds and peaked at 504 to 485 MiB sampled RSS across
processes. Neither left observed children alive. Check rollback and other
short operations in pairs. Measure how much application work comes from
retaining unrelated files in a second store.

### Retaining the patch

The 10k run in `workspace-delta10k/` kept the full run evidence and
verified the complete source selection. The checkout journal kept the
before and after bytes of changed paths and its recovery metadata. This
reduced the checkout's files from 10,018 to 16 for the one-file change.
Apply took 4.29 s, retry 559 ms and rollback 845 ms. The run store still
held 10,079 files. `check/app2-tests.log` includes a changed source between
capture and intent, recovery, unrelated edits and rollback using
the retained delta. Measure repeated application and the owning port in
the final pairs.

## Replay and historical queries

Run `node --expose-gc --import ./engine/typescript.mjs bench/history.ts create NEW_DIRECTORY 10000 mixed`
on the base, then use `saved` or `owner` in place of `create` on that
directory. The CLI comparisons use the actual `status --latest` and
`result` commands. `lab/history.sh` checks the journal and run bytes
after each trial and compares the state digest or exact result. The
owner writes its checkpoint and closes between runs. The fixed shape
varies history with a single assignment. Mixed adds a worker with 40
responses per hundred revisions. Long adds responses to one attempt.

The following are individual diagnostics on 100,000 mixed revisions.
Open and reopen end at a usable source or runtime. CLI times also include
a fresh process, formatting and exit. All times are in seconds.

| Evidence         | Open saved | Reopen owner | Latest CLI | Exact CLI |
| ---------------- | ---------: | -----------: | ---------: | --------: |
| history-base     |      14.09 |        14.30 |      17.32 |     13.99 |
| history-state    |       2.45 |         4.60 |       3.40 |      2.70 |
| history-requests |            |         2.85 |            |           |
| history-blocks   |       2.08 |         2.63 |            |           |

- `replay-variants/` and `replay-all/` isolate the cost of immutable table
  copies. Profiled saved open took 16.57 s before, 6.46 updating attempts
  privately, 3.39 updating more tables and 2.63 using private tables
  throughout replay. Each transition still validates against its own
  predecessor. A saved status snapshot can be frozen once. Event conversion
  only visits the requested revisions. Reopening rechecks the checkpoint
  against actual replay. The writer already knows all past requests and
  can hash a prior transition on a retry.
- At 4,990 responses from a single worker, `history-long/` shows saved open
  falling from 5.99 s to 264 ms and owner reopen from 7.41 s to 323 ms.
  For the 100k fixed shape, saved open already took only 1.37 s at baseline.
  Chain and schema checks dominate that case.
- `journal-base/` and `journal-proto/` compare whole input, copying the
  tail alone and 1 MiB blocks. The first mixed open peaked at 331, 331
  and 279 MiB respectively. The two opens combined still peaked around
  408 MiB in all three hosts. A large frame or torn suffix still needs
  its full size. Tests split a Unicode character, a multi-block record
  and the commit marker. A missing earlier chunk still takes precedence
  over a later invalid frame.
- The completed queue has 26,001 frames and 21,003 references to 8,005
  unique artifacts. `journal-inspect/` contains two trials per design.
  With blocks, serial verification took 1254–1274 ms. Groups of 16 took
  915–940 ms and groups of 32 took 912–927 ms. Keep 16 and bound the
  expected bytes per group.

## Queue profile

On the profiled thousand-assignment run (`lab/queue-base/`, `queue-grp/`),
journal syncs fell from 20,001 to 5,799. First request went from 3777 to
3059 ms, p95 from 73.08 to 49.32 s and wall from 77.81 to 53.40 s. CPU
fell from 71.23 to 61.21 s. Peak RSS rose from 475 to 498 MiB and event
loop p99 rose from 43 to 63 ms. These traces have an extra subscriber and
CPU sampling. The v1 workload excludes the post-run component probes.

The new trace still shows 6690 samples copying reducer tables, 4347 in
checkpoint validation and 2615 serializing projections. Compare a private
batch draft with copying every revision and measure checkpoint encoding
separately. Reject any version that changes a past snapshot, shares an
uncommitted index, masks invalid state or delays control traffic.

### Replacing whole-table copies

- [x] `draft-proto2/` applies the actual 26,001 transitions in 5799
      groups. Compare the final digest and, at each revision, the first
      ready assignment, occupied capacity and queue presence. Copying
      tables per entry took 6327 ms. Copying once per table per group took
      3377 ms. Two full passes took 6442 ms. Rewinding a mutable live
      projection took 454 ms but could expose speculative state. Private
      replay alone took 450 ms without serving observers.
- [x] `draft-mirror/` took 553 ms with both digests intact. Keep one
      private draft, record the changed entries, then publish each
      revision after the store returns. Discard the draft after errors.
      Select inputs before awaiting I/O. Tests compare every callback
      with the pure reducer, including snapshots during sync, failures
      within a group and randomized readiness checks.
- [x] `snapshots-proto/` holds 101 checkpoint positions fixed. Reusing
      unchanged frozen rows cut cumulative capture from 5530 to 607 ms,
      p95 from 88 to 9.7 ms and peak RSS from 533 to 272 MiB. First
      capture rose from 30 to 40 ms. External ports still get independent
      values. The runtime never hands out the writer's mutable tables.
- [x] `checkpoint-proto/` validates and encodes those states. Starting
      from 6107 ms, reusing validated objects took 2578 ms. Reusing
      strings took 1401 ms and peaked at 740 MiB. Direct binary reuse on
      mutable input took 715 ms but lacked an identity proof. Plain
      `JSON.stringify` changed bytes. `checkpoints-final/` includes frozen
      capture, caches only validated bytes by table, key and snapshot
      identity and checks metadata every time. All 639,251,084 bytes
      matched by digest. Cumulative time was 1270 ms, p95 18 ms and peak
      RSS 315 MiB. First encode took 101 ms, up from 49 ms.

| Profiled queue   | First ms | p95 s | Wall s | CPU s | Peak MiB | Loop p99 ms | Journal syncs |
| ---------------- | -------: | ----: | -----: | ----: | -------: | ----------: | ------------: |
| live-mirror      |     2768 | 39.52 |  42.39 | 48.56 |      499 |          62 |          5741 |
| live-checkpoints |     2810 | 34.49 |  36.52 | 43.56 |      447 |          25 |          5613 |

These are individual diagnostics. The traces include asynchronous I/O
and overlapping workers. Treat the differences as guides for experiments.

### Bytes, hashing and partial writes

- [x] `hashing/` checks all recorded chain hashes. Median times for five
      queue passes fell from 220 to 197 ms using one-shot hashing and
      to 168 ms with a sorted loop. Caching arbitrary object keys took
      147 ms but retained caller content. Writing the canonical encoding
      directly would reorder records for another 28 ms over the whole run.
      Keep existing bytes. At 100k fixed revisions the digest pass fell
      from 341 to 240 ms in three trials.
- [x] `audit-scale/` reverses the order of references. Checking membership
      with a set took about 40 ms at 16,384 references, down from 780 ms
      (four trials). The 1003-reference command already took about 29 ms.
      `history-digest/` opened mixed history in 1.86 s saved and 2.28 s
      as owner. Fixed history took 1.13 and 1.29 s.
- [x] `vector-variants/` replays 160 groups of 605 total frames. In three
      trials, separate writes took 247 ms, `writev` 219 ms and combined
      buffers 217 ms. With 32 per group the times were 410, 299 and
      299 ms. Keep combined writes bounded by count and expected bytes
      (`vector-final/`). Preserve individual hooks on instrumented writes,
      including v1. Expect no gain there. `check/combined1-tests.log`
      includes every possible cut in a two-frame Unicode sequence and
      an injected short write. Recovery kept the valid prefix and torn
      bytes. No request received a premature acknowledgment.

Next isolate shared plan resolution, publication syncs and launch costs.
Try independent preparation within one definition, holding model checks
in order. Require identical receipts, readable individual workspace plans
and ordered failures, with no pending I/O after admission returns.

## Shared worker plans and launch order

`lab/resolve.sh` measures actual runtime create through receipt with
execution disabled. It then times close, reopens the journal and verifies
each plan, source, destination and worker identity. On the 1,000-task
queue `freeze-orig/` spent 2341 ms resolving plans and 2579 ms
through receipt. All candidates kept all 1000 availability checks, 1004
artifact file syncs, 1004 logical directory barriers and the same receipt
digest. Individual sizes differ when fixture paths differ.

- [x] `freeze-widths/` invited 4, 8, 16 and 32 simultaneous shared
      plan writes. Through receipt they took 3122, 1200, 1052 and 989 ms.
      Verifying journal references 16 at a time barely changed that.
      Selection, grants and context capture stay ordered. Worktrees
      and nested launches remain serial. Tests reverse completions, drain
      sibling failures and retry after replacing a directory with a file.
- [x] `freeze-advanced/` profiles alternatives. `freeze-rotating/`
      fixes path length and rotates order for three rounds. At 16 plans
      median elapsed fell from 1480 to 1184 ms sharing an in-flight
      workspace lookup. Publication groups fell from 193 to 130 with
      the same number of physical file and directory flushes. Keep 16
      plans. At this stage, publish up to eight files at a time. See
      the later 10k-file tests for the revised small-file group size.
- [x] A single directory sync after all links took 950 ms. At 32 plans
      and 16 files it took 824 ms. This needs a drain barrier even for
      cache hits, early failures and races. `barrier-1/` reverses the
      changes in whole runs. Grouping the directory sync alone shifted
      64-worker wall from 3170 to 3962 ms and p95 from 2058 to 2683 ms.
      Stress wall went from 2954 to 2852 ms. The isolated win does not
      justify the complexity or a change in sync accounting.

### Can reservations run further ahead?

`pipeline-1/` queues several regular transactions, each checking the
latest committed state on entry. It also tests yielding between session
starts. Cancel runs separately during first preparation. Report one
diagnostic per cell. Times are ms. The full matrix includes first, last,
CPU, loop p99, peak RSS and cancellation through shutdown.

| Pending turns | Group size | Yield every | First |  p95 | Last | Wall | Loop p99 | Cancel |
| ------------: | ---------: | ----------: | ----: | ---: | ---: | ---: | -------: | -----: |
|             1 |          4 |           — |   218 | 2005 | 2097 | 2994 |       64 |     12 |
|             2 |          4 |           — |   327 | 1997 | 1997 | 3273 |       65 |     17 |
|             4 |          4 |           — |   491 | 2073 | 2528 | 3573 |       94 |     21 |
|             8 |          4 |           — |   564 | 2072 | 2072 | 3137 |      140 |     40 |
|             4 |          8 |           — |   569 | 1437 | 1516 | 3121 |      106 |     27 |
|             4 |          4 |           1 |   668 | 2286 | 2308 | 3585 |       62 |     23 |
|             1 |         16 |           2 |   478 | 1723 | 1723 | 2976 |      112 |     16 |

Keep one reservation turn at a time. Wider groups cut the time holding
the queue but cost too much at the front and on the event loop. The
first worker in the four-by-eight trial already missed the 550 ms
stretch target for p95. Next instrument competition for the underlying
store writer separately from runtime queuing.

## Context capture and response evidence

`lab/instructions.sh` compares 512 assignments, each with 70 instruction
candidates. The loader found this repository's own instructions in the
first fixture. Retain the failed assumption in `instructions-1/`.
`instructions-2/` includes the inherited file alone, then adds global,
ancestor and local files, including Unicode text. All variants produced
the same artifact digests, bytes and put counts within each fixture.

- [x] `instructions-3/` measured 1066 ms for serial captures and 1072 ms
      in groups of 32. Handling ENOENT through the stat callback and
      comparing the discovery results directly took 691 and 674 ms.
      With four files the same change took 1177 to 769 ms serially.
      A single promise for all callbacks cost 651 ms but needed its own
      drain and error machinery. Keep the simpler per-path callback.
- [x] Reject `throwIfNoEntry: false` because it hid ENOTDIR on Node
      24.19 and 26.14. On 22.19 it still threw ENOENT. Rechecking after
      an edit during publication must fail. Node 22.19 and 26.14 both
      passed the focused context tests. The live loader remains the
      authority for precedence and worktree shadowing.
- [x] A second design coalesced simultaneous discovery on the next event
      loop turn. It cut 32-wide time to 304 ms. Joining an already started
      pass could miss an edit while publishing, so `responses-2/` only
      joins requests before the first stat. Together with coalesced
      duplicate puts, queue wall shifted from 32.49 to 32.17 s and CPU
      from 39.51 to 39.76 s. Skip the extra delay and shared cache.
- [x] A grouped in-process callback for usage, response completion and
      context reduced syncs from 5649 to 5082 and wall to 30.00 s in
      that trace. But it would sample context earlier and could lose
      valid usage evidence on an invalid following observation. At 64
      workers p95 rose from 1937 to 2125 ms. Keep the ordered callbacks.
      See also `responses-1/` and the 712 ms p95 outlier at eight in
      `responses-2/`. All runs finished with confirmed cleanup.

### Following the writer

`writer-detail/analysis.txt` joins store queue entry and exit to runtime
turns. In the 64-worker trace new publication groups occupied 1194 ms,
batches of already published paths 637 ms and journal appends 922 ms.
Of the 421 ms inside reservations, 143 went to new publications and 105
to repeats. Across 1000 tasks, 3116 new groups occupied 14.37 s, 3429
repeat groups 3.70 s, 5741 appends 14.17 s and 101 checkpoints 1.04 s.
The store checked ownership 32,632 times. Time holding the writer
includes contention for the event loop and filesystem.

`writer-variants/` closed a publication group after the initial owner
check and joined identical pending puts on platforms with precise version
checks. In the 64-worker trace repeat groups fell from 188 to 44 and
their occupancy fell from 652 to 206 ms. Wall moved from 2878 to 2893 ms.
On the queue, wall moved from 32.07 to 31.61 s. A second prototype
also let the next publication overlap journal sync after all references
passed validation. Queue wall fell to 29.20 s but 64-worker wall stayed
at 2899 ms. Before accepting this complexity, test cheaper file operations
and verify both acknowledgment order and recovery after an interrupted
publication.

## Process controls and startup

Run `RECOVER=yes bash "$R/lab/control.sh" NEW_NAME 5` from the working
tree with the baseline and results paths exported. This uses the same
fixture as the process tests. It steers a real local scripted Pi worker
six times, retries each message, checkpoints after each input, hands off
ownership halfway and cancels. It checks 14 durable commands, ordinal
order, stopped cleanup and the retained cancellation checkpoint. The
150 ms idle interval is part of the total. `control-base1/` records a
Python import failure before launch. `control-base2/` recovered and
closed cleanly.

- [x] `control-variants/` and `control-variants2/` compare three rotated
      diagnostics per design. The first round of the second set overlaps
      a directory size check. Use separate pairs for claims. Median input
      time per run was 37–38 ms with timers on both ends, about 30 ms
      sending control immediately and 5–6 ms checking authenticated
      payload status before a full enrollment scan. Deferring the first
      liveness check to the polling interval was about as fast but risks
      slower exit detection. Keep the immediate status request. A verified
      matching file remains the only successful response.
- [x] Keep display snapshots coalesced. Test a stalled socket, a final
      flush, dropped notifications, retained partial outcomes, duplicate
      input and disconnected cleanup. `check/signals1-tests.log` passed
      44 tests. A status request does not certify process membership or
      cleanup. Full scans remain on monitoring, slow commands and stop.
- [x] `pid-variants/` compared three fresh hosts, each with 16 self and
      parent identity checks and three checks for a missing PID. On Linux
      selecting one PID took 3.7–4.2 ms vs 23–25 ms listing all processes.
      A missing PID took 27–28 ms vs 24–26 ms due to fallback. Keep full
      scans for descendants and escaped processes. `check/target-pid1-tests.log`
      passed 45 tests. `check/pid22.log` checks the same Linux behavior
      and priority wake at Node 22.19.
- [x] `preload-1/` exposed a probe error. Initial enrollment is observed
      once before starting the payload and again when polling its durable
      stream. `preload-2/` checks the duplicate for equality and verifies
      the contiguous stored ordinals. In three pairs an attached guardian
      starts a one-use worker in a private directory with a reserved
      identity. The worker imports code and waits for an explicit binding
      over stdin. Only then does it enter the project, load models,
      bootstrap the provider and create its session.
- [x] With preloading the first provider marker followed binding by
      100–105 ms versus 815–987 ms for a normal start. But the guardian
      and imports had already taken 691–841 ms. Pi import alone took
      354–494 ms. Model refresh took 27–30 ms and session start 29–30 ms.
      The waiting worker held 167–171 MiB and three pipes. From load
      through the 300 ms hold and binding it used 46–50 ms CPU. Whole
      process wall including controls and cleanup was 1780–1981 ms vs
      1491–1695 ms. Reject preloading. It would shift latency to another
      interval and retain an expensive idle worker.

### Counting startup from outside the process

`startup-cache/` separates imports from creating a worker. In a fresh
process, the SDK alone took 604–646 ms with an empty compile cache.
Two subsequent imports with the same cache still took 379–426 ms.
The first call to an ordinary provider also needs a session, enrollment,
a workspace and a model. An import-only improvement cannot buy 10×
on that path.

- [x] Let Node reuse native TypeScript compilation where supported. Keep
      the scoped hook for disabled stripping and packages installed under
      `node_modules`. Bun still loads its own TypeScript. Check both
      paths with Node 22.19, 24.19 and 26.14, a path with spaces, a cold,
      warm, unavailable or disabled cache and a neighboring source file.
      The native cache costs space. For example, one cold live host cache
      grew from 4.40 to 5.38 MB on disk, counting logical bytes.
- [x] In `startup-variants/` a lazy root wrapper broke the identity of
      `openHost` across public entries. Reject it. In `startup-host/` the
      host itself loads the optional Pi peers at open. The installed
      package test imports the root, runtime and host before linking
      peers. Plain help uses the same text as the parser. Additional
      arguments still go through option validation. Check output failure,
      API and reference generation and a real tarball install with five
      scripted Pi assignments (`check/pkg-early.log`).

`startup-pairs/` measures five alternating pairs per row with Node 26
from process creation through exit. Each pair uses empty compile caches
and then reuses them in fresh processes. File data can be in the OS
cache throughout. The open trial creates a host with an empty workspace,
local agent directory and new store, checks grants and closes it.
Latest and result read the same 1,000-revision fixed journal. CLI bytes
and exported names must match. Times in ms show medians and ranges.
CPU includes reaped children. Memory is median sampled peak RSS in MiB
at 20 ms intervals, which can miss the peak of short commands.

| Operation           |          Base |     Candidate | Ratio |         CPU |       RSS |
| ------------------- | ------------: | ------------: | ----: | ----------: | --------: |
| Cold help           | 177 (172–181) |    24 (23–31) | 7.54× |    273 → 25 |  105 → 53 |
| Warm help           | 150 (146–158) |    24 (22–26) | 6.15× |    246 → 25 |  100 → 50 |
| Cold import root    | 792 (778–823) | 241 (225–259) | 3.29× |  1026 → 385 | 174 → 112 |
| Warm import root    | 561 (524–606) | 122 (117–128) | 4.59× |   800 → 164 |  178 → 85 |
| Cold open and close | 857 (818–880) | 863 (849–982) | 0.99× | 1083 → 1100 | 176 → 181 |
| Warm open and close | 621 (603–655) | 551 (529–572) | 1.13× |   855 → 697 | 181 → 164 |
| Cold latest         | 230 (221–240) | 251 (229–254) | 0.91× |   351 → 377 | 115 → 114 |
| Warm latest         | 203 (194–210) | 154 (141–168) | 1.32× |   327 → 214 |  116 → 95 |
| Cold result         | 256 (213–272) | 291 (236–305) | 0.88× |   399 → 445 | 115 → 126 |
| Warm result         | 239 (199–267) | 187 (164–205) | 1.28× |   383 → 284 | 115 → 104 |

Run `bash "$R/lab/api-startup.sh" NEW_NAME 5 help root host open runtime schema latest exact`.
`startup-installed/` repeats six cases under a physical
`node_modules/pi-pinata` with the same dependencies. Set `INSTALLED=1`
to repeat. Cold root imports fell from 844 to 266 ms. Cold live open
was 954 vs 966 ms. Warm result regressed from 202 to 215 ms. Investigate
the startup cost of small saved reads independently of long-run replay.

### Control latency with handoff

`control-final/` at `58c69d3` covers five alternating pairs with the
first pair cold and the rest sharing each side's compile cache. Median
first scripted turn marker from backend start fell from 1000 (824–1032)
to 877 (735–911) ms. The marker can precede the ready acknowledgment.
The median of six input latencies per run fell from 37.8 (37.5–42.1)
to 7.2 (5.1–8.0) ms. Checkpoint fell from 38.0 to 8.0 ms and handoff
from 39.5 to 6.0 ms. Exact retry was 0.2 ms on both. Reattachment was
6.6 vs 6.1 ms. All runs retained 14 commands with stopped cleanup.

Overall host wall fell from 2169 (1958–2263) to 1618 (1388–1659) ms.
Median CPU fell from 2661 to 2002 ms and sampled aggregate RSS from
412 to 358 MiB including children. No sampled children remained.
Host CPU during 150 ms just after the first turn rose from 1.1 to
2.4 ms. Repeat with a longer settled interval. Cancel through cleanup
took 291 vs 282 ms. The candidate's last stop took 304 ms. Check
control disconnect as a wake-up hint before the final process scan
and keep the grace interval, armed stop artifact and independent
confirmation.

### Choosing the next storage and process changes

- [x] `ownership1/` rotates six implementations through the same
      519 artifacts, 2177 journal frames and 114 original append batches.
      Every file digest and the entire resulting journal must match.
      Change the claim, remove it and add a fence before closing.
      In three trials, 1500 consecutive owner checks took 72 ms originally,
      55 ms using the callback for the usually missing fence, 56 ms also
      using callbacks for file reads and 53 ms also using one-shot hashing.
      Synchronous reads took 39 ms but blocked the host for 40 ms.
      A dedicated Node worker took 85 ms, added 18 ms to open and used
      about 11 MiB more RSS. Keep the smaller asynchronous change that
      also removes duplicate code. `check/optional-stat1-tests.log`
      covers 108 tests, including an empty fence and an invalid parent.
- [x] `ownership-live/` repeats the file trial and two scripted runs
      per size and design. The original and callback medians were 2963
      and 3319 ms at 64 workers, 588 and 582 ms at eight. A design
      delaying parent creation to the first missing path took 2937
      and 567 ms. A slow combined trial took 5633 ms. No stable
      end-to-end advantage. Recheck in the final cohort.
- [x] `stop-variants/` mixed up two filenames after its first control.
      `stop-variants2/` uses distinct paths for five rotated rounds.
      The host can wait for the socket to close before starting
      independent confirmation. This cut median observed descendants
      from 13 to 10 but stop took 271 vs 270 ms. Waiting only during
      grace took 281 ms. Keep the existing confirmation loop for now.
      The 100 ms grace interval alone exceeds a tenth of total stop.
      Do not shorten the interval for a timing target.
- [x] `cli-profile1/` instruments small saved reads. In three cold
      pairs the time from CLI setup to inspection was 153 vs 154 ms.
      Inspection through journal and owner validation was 50 vs 59 ms,
      replay 7 ms on both. All six exact replies matched byte for byte.
      The CPU samples put module loading and validation ahead of actual
      result selection. Check the added inspection cost on short histories.
- [x] `reopen-proto/` estimates what a reader can reuse while a previous
      source remains reachable. Expect at least 10× at 100k revisions.
      A mixed open spent 1291 ms in inspection and 571 ms in replay.
      A separate indexing pass took 37 ms. Reading and hashing the file
      again and verifying all 3001 direct artifacts took 61 ms combined.
      A production version must hash the exact blocks parsed on the first
      pass and recheck both the manifest and owner. Reject a persistent
      checksum, any skipped chunk verification, a reused cursor scope,
      stale state after append or extra strong references to old sessions.

## Second readers and growing journals

`history-pairs-saved1/` compares five alternating pairs on disk. A fresh
process opens the saved run and inspects it. A new project catalog then
opens it independently in the same process. The original reader is still
reachable. The rows show median elapsed ms (range), median paired gain,
median CPU ms and process peak MiB up to each boundary. The last row uses
the external monitor, including startup and shutdown.

| Mixed 100k revisions             | Base                | Candidate        | Paired | CPU          | Peak      |
| -------------------------------- | ------------------- | ---------------- | ------ | ------------ | --------- |
| First saved open                 | 14861 (13216–15888) | 1942 (1824–2068) | 7.63×  | 15596 → 2571 | 417 → 257 |
| Status                           | 76.7 (68.0–89.0)    | 14.2 (13.0–18.1) | 5.33×  | 131 → 16     | 424 → 257 |
| Second verified open via catalog | 14671 (13593–17027) | 65.3 (58.3–76.1) | 229×   | 15232 → 104  | 491 → 259 |
| Reconnect                        | 53.6 (46.6–62.2)    | 14.1 (12.9–15.9) | 3.78×  | 53 → 13      | 499 → 259 |
| Full saved probe                 | 29407 (28362–33451) | 2343 (2217–2455) | 12.8×  | 30955 → 3055 | 515 → 287 |

The second open improved 185–261× across the five pairs. At 10k mixed
revisions it improved 31×. First open of the 1k fixed history took 55 vs
61 ms. The mixed 100k tail query took 0.22 vs 0.28 ms. The speedup depends
on reusing a verified in-memory view. A separate CLI invocation still pays
for full verification and replay. No on-disk index or saved format changed.

- [x] `3b0248a` hashes the actual blocks supplied to the scanner. Reopen
      rechecks the manifest, bytes, referenced artifacts including chunks and
      owner. Each new source has its own cursor secret and checks. Only the
      latest view is eligible. A weak reference allows collection.
- [x] `reopen-tail1/` mostly appended capacity records. In `reopen-tail2/`
      vary the split to include actual responses and a single long worker.
      Two rotated runs compare replay on first-write copies, a full clone
      and immutable reduction per record. Appending 1000 mixed revisions took
      99, 151 and 382 ms. Appending 2999 to the long run took 70, 80 and
      3341 ms. Keep first-write copies. Reject any change to the prior view,
      event IDs, transitions, duplicate checks or final state digest.
- [x] `55f3f8d` rehashes the prefix, then scans new frames through the same
      handle. A mismatch forces full inspection. Retain request IDs for the
      most recent live view only. `reopen-tail-final/` has five fresh processes
      per shape. On the way to 100k mixed revisions the 0/1/31/1000/2999
      additions took 87/89/85/135/136 ms (snapshot separate). The 10k long
      run took 3/5/5/34/71 ms. Compare each transition, old and new snapshots
      and complete journal bytes. Check Node 22/24/26 and Bun in `check/`.
      Repeat the paired cohort with the added duplicate index.

## Pi checkpoint and follow experiments

`bench/session.ts` writes synthetic user and assistant turns with mixed
Unicode through a real Pi session file. Count save, full verification,
query through the router and 120×40 composition separately. Compare the
materialized bytes, every returned entry and every frame with a complete
rebuild outside these intervals. Overall process wall and memory include
setup and the oracle. The in-memory UI source exercises conversation
queries directly. It excludes RPC, runtime scheduling and provider work.

- [x] `session-base/` and `session-profile/` exercise 128, 1000 and 10000
      entries. At 10k, adding a byte inside the last message took 752 ms
      in the first durable trial. This is a file edit. A separate step appends
      a new Pi message containing one character. Check compaction, branching
      and a same-size edit near the beginning. The profile includes the oracle.
- [x] Test parsing only new lines behind a rehashed prefix. Compare tree
      validation with a bounded decoded chunk cache, batched I/O and slicing
      after verification. Aim to remove at least half the traversal time.
      Verify numbers, nested keys, cross-chunk references and every read.
- [x] Reuse only matching text layouts. Compare by position and by text.
      Target 10× faster composition on a one-byte edit. Check theme, controls,
      tool completion, Unicode and all rows after resize and reordering.
- [x] Compare full pagination with resuming at the last verified shared
      chunk after refresh. Target two queries for a one-byte edit at 10k.
      Keep fresh verification, signed cursors, fallback and full public pages.

### Following a growing transcript

- `session-variants1/` compares two runs per design. Checking the private
  JSON tree in place cut the edit's direct traversal from 349 to 99 ms.
  Preserve Zod's exact handling of overflow, deep nesting and special
  keys. A decoded cache shared too much state and had to clone results.
  Parsing slices saved little and complicates validation of other
  lines. Publishing in groups of eight cut the first save from 280 to
  126 ms. Finish each group before publishing the manifest. Rehash the
  prefix through the penultimate Pi record before reusing its validated
  IDs. A failed extension discards the index.
- In `session-variants2/` two trials each put edit composition at 20 ms
  using text lookups and 9 ms by position. Keep only matching text and
  user card layouts for the most recent view, with the same style, width
  and display options. Pair tools and suppress repeated inputs anew.
  `session-surface1/` adds immutable copying and surface validation.
- In three trials each at 10k, `session-resume1/` took 205 ms to query
  all pages after the edit, 47 with a private process-local map, 42
  with an extra embedded cursor and 44 with a compact signature. The
  local map did not cross a process boundary. Use two signed offsets
  within the existing opaque cursor format. An ordinary request still
  returns the next 100 entries. A viewer that already has every entry
  of the exact previous artifact can request the first changed chunk.
  Both signatures bind the assignment, source, artifact and offset.
  A foreign cursor, eviction or mismatched prior view falls back to
  ordinary paging. Invalid signatures fail at the source.
- `session-verify1/` compares a single prefix with retaining ID and
  parent links per digest, including header and entry-count checks.
  Use four reads at a time. Median verification of a same-size edit
  in the first chunk took 7.7 ms vs 36 ms for a single prefix with eight
  readers. These two-run diagnostics include a disk usage scan near the
  end. Recheck on clean hosts. Every fresh load still hashes every chunk
  and checks every parent in order. Checkpoint indexes retain IDs for
  files up to 16 MiB. Verification also limits link reuse to 100k entries.
  Larger files follow the full path without losing content.
- `check/follow2-tests.log` covers 149 checks on Node 26, with 84 each on
  Node 22 and 24. Test changed counts, special keys, cross-chunk parents,
  publication failure, damaged files, wrong runtimes, cursor evictions,
  earlier edits, delayed tool output and Unicode at three widths.

`session-follow-pairs/paired.txt` compares `7458376` with the base. Run
`node --expose-gc --import ./engine/typescript.mjs bench/session.ts NEW_DIRECTORY 10000 durable surface`.
Five alternating pairs per cell, new process for each trial. The table
shows elapsed ms from save through display (range), median paired gain
(range) and median CPU ms. Each trial sums only its own disjoint phases.
The surface mode adds the runtime's immutable copy and wire validation.
The process port uses the process backend's artifact functions locally.

| Entries, port and update   | Base             | Candidate     | Paired gain       | CPU        |
| -------------------------- | ---------------- | ------------- | ----------------- | ---------- |
| 10k durable, first display | 1119 (1070–1229) | 693 (676–754) | 1.63× (1.54–1.73) | 1241 → 928 |
| 10k durable, unchanged     | 778 (737–863)    | 39 (35–44)    | 20.2× (16.6–23.3) | 841 → 60   |
| 10k durable, one byte      | 798 (693–934)    | 50 (46–69)    | 14.0× (13.5–18.0) | 842 → 74   |
| 10k durable, new message   | 814 (709–905)    | 41 (40–45)    | 19.5× (17.4–20.6) | 865 → 48   |
| 10k durable, early edit    | 801 (774–851)    | 245 (238–249) | 3.22× (3.16–3.58) | 871 → 285  |
| 10k process, one byte      | 767 (745–801)    | 57 (49–61)    | 13.2× (12.6–15.8) | 812 → 128  |
| 1k durable, one byte       | 98 (89–104)      | 20 (17–21)    | 4.73× (4.56–5.88) | 107 → 19   |

At 128 entries one byte took 20 vs 15 ms. At 10k the durable edit used
100 vs two queries, 30,384 vs 518 returned cursor bytes, 335 vs 162
artifact reads, 12,587,220 vs 6,008,049 logical bytes. All 80 puts
remained. Peak descriptors rose from 22 to 29, settled heap from 86.4 to
87.0 MB. Host peak RSS fell from 521 to 459 MiB. Including setup, fresh
oracle renders and shutdown, overall host wall fell from 9059 to 4060 ms
(2.28× paired), CPU from 10,480 to 5235 ms.

The first complete layout still costs 310 ms and first query 221 ms.
Removing either alone cannot achieve a tenfold cold gain. Try serving
the visible tail before rendering the rest only if scroll position, search,
tool pairing and time through a complete usable transcript hold up.

## Second workspace experiments

- [x] Exercise the owning store as well as process artifacts. Count
      startup, command service, file observations and publication separately.
      Preserve ancestor, symlink and file identity checks, both full scans
      and every promised sync. Try fewer supervised repository commands and
      fewer duplicate path probes. Target 10% lower small-operation time.
- [x] Compare repeated independent freezes with one base captured for a
      single coordinator command. Preserve unique destinations and setup,
      observe edits and changed inclusions on later commands, keep child
      roots separate and discard failed decisions. Predict a near-linear
      gain with workers for the capture portion. Check actual host receipts,
      application and cancellation before keeping it.

### Where the next workspace second goes

Add `durable` after `setup` to exercise a live owner rather than the
standalone process publication port. Use a new directory every time.
In the instrumented pair in `workspace-owned1/summary.txt`, the first
1k dirty freeze fell from 5.81 to 1.74 s and repeat from 3.54 to 1.03.
With a committed base those times were 15.22 to 1.45 and 13.24 to 0.77.
Materialization and setup took 6.41 vs 2.27 s on the dirty path and the
small apply took 17.08 vs 1.56 s. These helped select further experiments.

- `workspace-variants1/` and `workspace-variants10k/` rotate the order of
  two fresh hosts per design. With 1k files, requesting format, checkout
  root, common directory, Git directory and HEAD in one supervised
  `rev-parse` cut Git calls including close from 273 to 141. Keep the
  separate symbolic reference, index bytes and individual queries on
  ambiguous output. The Git-only change took the median script from
  10.22 to 8.88 s. The regression test covers a linked worktree with
  a line break in its path on POSIX, detached HEAD and an unborn branch.
- After removing the redundant leaf check, combine simultaneous parent
  checks. At 10k files, the second freeze took 2.48 s originally, 2.31
  with Git and leaf changes, 2.06 adding parent reuse. Preview took
  2.27, 2.05 and 1.85 s. Restrict this to one group of simultaneous
  read-only observations. A global map could cross an application
  mutation. The first 1k trial with the restricted design recorded
  2,521 `realpath` and 27,233 `lstat` calls versus 12,241 and 56,672.
  `check/batchPath1-tests.log` covers 241 cases, including replacement
  of a shared parent by a link during a group and across scans.
- `workspace-profile10k2/` instruments the owning store after the Git
  change. The first dirty freeze took 10.66 s, the second 2.85.
  The first still ran 20,022 file and directory syncs for blobs.
  Cold preparation took 5.65 s, including 20,000 destination syncs.
  Inspect the profile separately from runs without instrumentation.
  Compare staging a bounded group of reads before publication,
  changing the publication width and sharing one directory barrier.
  Require the same file sync, failure fencing and complete draining
  of siblings. Reject a complex barrier if width alone captures its gain.

`bench/worktree-team.ts NEW_DIRECTORY 8 cancel dirty` holds the single
execution slot at an ordinary scripted request. It accepts eight
worktrees, edits one file without changing size, restores its timestamp,
retries the command and adds another worker. It checks the frozen bases,
destinations, cancellation, cleanup, source index and durable journal.
Use `committed` to exclude dirty content and `finish` to run all workers
at capacity two after admission and inspect their actual files.

In `team-base1/` and `team-cand1/` the eight separate observations
became one, with eight separate plans. Dirty admission took 10.33 vs
0.82 s, committed 24.44 vs 0.73. Later commands capture again. The
eight-worker finish case still took a further 5.73 s to settle on
the candidate. This changes production host resolution. The existing
v1 resolver still invokes its own freeze callback for each worker.
Confirm with interleaved trials before attributing a speedup.

### Publication size and helper startup

- `workspace-pub1/` counts calls for 1k dirty files. `workspace-pub10k/`
  uses 10k without call instrumentation. Each design ran twice in reverse
  order. At 10k the first freeze took 10.88 s at width eight, 8.33 at
  width 32, 7.16 after submitting each bounded read group together, and
  6.73 with a shared directory barrier. The two barrier trials disagreed
  on the winner for first freeze. The full scripts with the last two
  designs took 25.47 and 26.77 s, using 38.60 and 39.30 CPU seconds.
  Choose the simpler design with independent directory syncs, 32 files
  and at most 8 MiB per group. Larger files go alone. Check the final
  implementation on the actual flows with no instrumented calls.
- A failed 32nd sync still drains the other 31 without acknowledging
  any file or starting the next group. The later failure of another
  group cannot invalidate a completed large write. See
  `check/publication32-tests.log`. The diagnostic run in `pub32-after1/`
  reached command p95 of 43, 210 and 1,870 ms for 1, 8 and 64 workers
  and 1,127 ms for stress-64. No v1 scenario errors were reported.
- `scope-profile1/times.txt` covers 15 supervised four-command scopes
  per variant across three fresh hosts. Median first reply was 264 ms
  and the cycle was 419 ms. Full membership checks during enrollment
  and stop consumed 116 ms. Guardian initialization took 85 ms, Git
  service initialization 91 ms. Isolating host-only cleanup schemas
  reduced guardian initialization to 77 ms and the cycle to 415 ms.
  Treat this as dependency cleanup. Loading Windows support on demand
  and waiting for a disconnect hint before confirming stop reduced the
  cycle to 407 ms. Neither warrants extra platform or timing branches.
  Retain supervision, separate cleanup evidence and positive process
  checks. `check/scope2-tests.log` has 81 passes and seven Windows skips.
  After correcting the SDK argument type in `check/scope2.log`,
  type checking passed in `check/nested-types1.log`. The reference and
  public API checks also passed.

### Paired worktree admission

`team-pairs1/summary.txt` compares 4f0109f with 85f240b in five
alternating fresh-host pairs per cell on btrfs. The first pair starts
with an empty Node compile cache on each side. Later hosts use their
own side's cache. Each host gets a fresh 201-file repo and durable
store. Values are median seconds. Ratios are medians of paired ratios,
with their full range. The last columns cover the entire tool process
and its observed children, including warm-up, checks and shutdown.

| Worktree team | Boundary                |  Base | Candidate | Paired speed         |        CPU s |  Peak MiB |
| ------------- | ----------------------- | ----: | --------: | -------------------- | -----------: | --------: |
| 8 dirty       | Accept                  | 10.51 |     0.735 | 14.43× (11.07–14.76) |              |           |
| 8 dirty       | Full cancellation probe | 12.89 |      2.24 | 5.74× (4.81–5.91)    | 12.93 → 2.80 | 430 → 375 |
| 8 committed   | Accept                  | 26.08 |     0.680 | 38.43× (36.91–43.94) |              |           |
| 8 committed   | Full cancellation probe | 30.77 |      2.09 | 14.62× (13.64–16.54) | 26.18 → 2.62 | 445 → 369 |
| 2 dirty       | Accept                  |  2.97 |     0.706 | 4.23× (4.12–4.41)    |              |           |
| 2 dirty       | Full completion probe   |  9.52 |      4.25 | 2.26× (2.22–2.30)    | 11.23 → 6.55 | 629 → 542 |

The cancellation cases held one shared worker at its scripted request.
No queued worker reached a provider. Cancel receipt medians were 4.7 and
4.9 ms on the candidate. The busy worker and three isolated workers all
ran in the completion case. They took 4.40 vs 2.12 s after release.
One candidate capacity receipt took 59.5 ms, versus its 3.3 ms median.
All exact retry medians stayed under half a millisecond. Run bytes for
the three cases fell from 1.84, 3.84 and 1.40 MB to 0.45, 0.48 and
0.92 MB. No child was seen alive after process exit.

For the same busy-slot test at 64 workers, run
`node --expose-gc --import ./engine/typescript.mjs bench/worktree-team.ts NEW_DIRECTORY 64 cancel committed`.
`team-pairs64/table.txt` compares the base with `4336e75` in five
alternating pairs. The production host accepted all 64 plans before
the retries and cancellation. Only the slot holder called the provider.
This isolates time to a durable team receipt. Running every assignment
adds preparation, model and capture costs for each worker.

| Boundary              | Base ms (range)           | Candidate ms (range) | Paired gain (range)         |
| --------------------- | ------------------------- | -------------------- | --------------------------- |
| Team receipt          | 188,811 (186,410–192,522) | 823 (777–968)        | **226.79×** (194.97–245.80) |
| Later single plan     | 3,043 (2,926–3,064)       | 526 (497–569)        | 5.78× (5.25–5.89)           |
| Settle after dispatch | 314 (301–338)             | 289 (283–313)        | 1.07× (1.02–1.20)           |
| Whole process         | 194,912 (192,439–198,553) | 2,506 (2,466–2,885)  | **78.16×** (67.55–79.47)    |

The 64 distinct base artifacts became one. Every destination and every
worker still has its own plan. Exact retries took 1.20 vs 0.88 ms.
Final revision 94, confirmed cleanup and an empty journal tail matched.
Retained bytes fell from 27,167,336 to 967,001. External CPU fell
from 171.25 to 2.95 seconds, sampled peak RSS from 455 to 370 MiB
and peak descriptors from 117 to 108. The first baseline shared the
machine briefly with two sub-second UI unit checks. No other benchmark
ran during the pairs.

### Durable handoff at 1,000 files

`workspace-durable-pairs1/table.txt` has five fresh alternating pairs
per base on the live owner port. Use
`node --expose-gc --import ./engine/typescript.mjs bench/workspace.ts NEW_DIRECTORY 1000 dirty setup durable`
and repeat with `committed`. Each case includes the untracked and
excluded files, an ignored inclusion, a symlink on Linux, and an
unrelated tracked edit. The committed choice specifies what to freeze.
Keep the user's original HEAD, index and unrelated edit intact.

| Operation (ms)        | Dirty        | Paired gain (range)  | Committed    | Paired gain (range)  |
| --------------------- | ------------ | -------------------- | ------------ | -------------------- |
| First isolated freeze | 5,952→1,133  | 5.04× (4.68–5.51)    | 14,833→1,038 | 14.11× (13.87–14.47) |
| Second freeze         | 3,400→719    | 4.77× (4.49–4.89)    | 12,580→633   | 19.88× (18.77–20.38) |
| Prepare and set up    | 5,978→2,142  | 2.80× (2.71–2.87)    | 6,132→2,146  | 2.79× (2.76–2.99)    |
| Inspect changed patch | 6,127→712    | 8.59× (7.93–9.91)    | 6,299→720    | 8.67× (8.07–9.50)    |
| Apply                 | 16,750→1,013 | 16.71× (15.16–17.50) | 16,911→1,069 | 15.82× (15.24–17.60) |
| Exact retry           | 543→402      | 1.33× (1.29–1.52)    | 526→418      | 1.24× (1.16–1.29)    |
| Roll back             | 779→505      | 1.54× (1.49–1.59)    | 772→512      | 1.54× (1.45–1.60)    |
| Whole process         | 46,661→8,149 | 5.79× (5.62–5.83)    | 65,556→7,960 | 8.21× (7.86–8.28)    |

Whole process includes fixture creation, open, shared freeze and prepare,
release and resume, both previews and closure. CPU fell from 34.5 to
10.8 seconds and 48.6 to 10.5 respectively. Sampled tree peak fell
from 456 to 348 MiB and 437 to 342 MiB. Peak descriptors moved from 117
to 117 and 112. The short shared phases stayed near 3 and 6 ms. A
candidate shared freeze took 7.3 ms. Preparation alone accounts for
about a quarter of the remaining wall. Inspect setup, identity checks
and process startup again before extrapolating these gains to 10k.

## Delegated teams and tool traffic

Use `node --expose-gc --import ./engine/typescript.mjs bench/nested.ts NEW_DIRECTORY 16 on 8 512 inherit`.
The arguments select child count, `codemode` on/off, capacity, earlier
messages and whether children get a fresh or inherited conversation.
The worker with delegation records a memory revision, gives one child
an exact model override, hands off one batch, waits and submits a typed
report. The coordinator retries the original command and follows up
on the exact child assignments. Each child reads a real file and
submits a typed report.
Check worker-only memory and immediate-parent models separately.
With `codemode` on, the Pi extension handles the same submission.
The first probe looked for `data` outside the memory snapshot's `value`.
Keep that failed attempt in `nested-pilot1/`. The corrected cases in
`nested-pilot2/` include the capacity-one blocked wait and a follow-up.

- [x] With 16 children and 512 entries in `nested-profile1/`, parent
      capture generated one 162,811-byte artifact 16 times, costing
      133 ms of the 492 ms from the scripted handoff to the first child
      request. Reuse a single frozen checkpoint within a command.
      Expect at least 100 ms saved here. Do not combine coordinator
      callbacks or imports across commands. Each child must verify
      its seed, project only completed pairs and have a private session.
- [x] Profile pair filtering, duplicate validation and synchronous
      per-message appends. Try linear matching of wide tool batches,
      checking omitted elements directly and writing a fresh Pi session
      in one pass. Aim to halve CPU for long imports. Reject if order,
      omitted fields, link validation, identity or recovery differs.
- [x] Compare immutable loadout reuse within admission and wider pending
      shared plan groups at 8, 64 and 1,000 workers. Keep per-request
      model and grant checks. Require 10% through receipt or simpler code.

The 16-child inherited run cost 40 scripted provider rounds and 7.65 MB
of serialized callback inputs including 273 kB of current tool schemas
counted separately. Schema bytes can overlap the request bytes. Fresh
children reduced that input to 2.34 MB, with the same rounds. Inheritance
is a caller choice. Retain all granted context. The synthetic provider
reports cache counters and zero price. No paid token reduction follows
from those counters or from callback sizes.

### What changed in a handoff

The coordinator can choose context per request. A worker delegates from
one immutable branch in one command. Share the projection promise only
in the second case. In `nested-after-seed1/profile.txt` that took the
16 projections down to one, 133 to 17.6 ms. Reads of the source manifest
fell from 18 to 3, and reads of the resulting seed fell from 33 to 18.
Those counts exclude data chunks. Each child still gets a verified copy.
Three rotations in `nested-variants1/` put the median first request at
496 ms before the change and 342 ms after it. Checking tool pairs without
two full re-encodings brought this to 307 ms.

Index unique call IDs and matching contiguous results once per turn.
Repeated IDs and duplicate matching results remain ambiguous. Filtering
can only remove messages or parts, and each dropped part adds an omission.
Check both counts, including the case of an empty assistant message.
`ctx-differential1/results.json` matched the base on 2,000 seeded cases
with wrong names, reverse order, duplicates, Unicode and malformed data.

`ctx-tools-pairs1/table.txt` has five pairs with a new compile cache
on each launch. The local Pi session exercises redaction and reverse
result order and checks the semantic digest. Freeze, verified read and
import of 4,096 calls in groups of eight improved 1.37× (1.32–1.51).
For an extreme single turn with 8,192 calls, this took 4,739 to 297 ms,
**16.04×** (14.86–16.88). The whole probe including startup and its
oracle improved 5.36× (5.19–5.54). Process CPU fell from 6,083 to 1,507
ms and sampled peak RSS from 359 to 302 MiB. With 16 single calls, it
took 10.93 to 9.91 ms and whole-process time moved from 818 to 825 ms.

`nested-variants2/` and `nested-variants3/` exposed a second cost.
Pi appends to a persistent session synchronously. In `nested-variants4/`,
five rotations of four children inheriting 4,096 messages measured
1,398 ms through the team with linear matching. Passing the verified
seed straight to the importer saved 6 ms. Staging entries in a private
Pi manager, writing once and reopening took 1,253 ms. Median p95 delay
on a 5 ms event-loop probe stayed near 23 ms. Median p99 went from 66
to 35 ms and maximum delay from 119 to 50 ms. External wall time went
from 2,440 to 2,266 ms and CPU from 3,214 to 3,034 ms. The CPU result
misses the 2× goal. Peak RSS rose from 339 to 360 MiB.

Limit staging to new empty persistent sessions with at least 256 messages
and a seed of at most 8 MiB. Keep the original path elsewhere. Use Pi's
entries and the destination header, exclusive file creation, file and
directory sync, and compare every reopened record and the leaf. Tests
include same-size alteration, a competing creator, branch continuation
and identity (`check/seedbulk1-tests.log`, Node 22.19 and 24.19 logs).

### Comparing whole delegated teams

`nested-pairs1/table.txt` compares `4f0109f` and `f583609` in five
alternating pairs per row. Fresh processes share a compile cache per
revision across launches. Times in ms are medians. First and last start
at the lead provider's decision to delegate and end at the corresponding
child's ordinary provider request. At these widths p95 is last. Team
time runs from the parent's receipt through the waits. Wall includes
startup, seed, admission, retry, follow-up, close and inspection.

| Children / slots / messages | Mode              | First   | Last        | Paired last gain (range) | Team        | Wall        | Paired wall gain (range) | CPU         | Sampled MiB / descriptors |
| --------------------------- | ----------------- | ------- | ----------- | ------------------------ | ----------- | ----------- | ------------------------ | ----------- | ------------------------- |
| 2 / 1 / 8                   | Direct            | 146→131 | 231→207     | 1.12× (1.04–1.17)        | 373→350     | 1,215→1,119 | 1.07× (1.04–1.13)        | 1,488→1,272 | 213→194 / 22→22           |
| 8 / 4 / 128                 | `codemode`        | 275→195 | 832→630     | 1.33× (1.30–1.44)        | 1,124→898   | 2,136→1,789 | 1.22× (1.18–1.31)        | 2,476→2,005 | 241→219 / 27→27           |
| 16 / 8 / 512                | Direct            | 382→221 | 1,883→896   | 2.09× (2.05–2.13)        | 2,238→1,214 | 3,167→2,015 | 1.57× (1.52–1.61)        | 3,289→2,342 | 280→249 / 23→41           |
| 16 / 8 / 512                | `codemode`        | 470→301 | 2,032→1,059 | 1.90× (1.83–2.16)        | 2,389→1,379 | 3,414→2,227 | 1.53× (1.43–1.66)        | 3,630→2,584 | 288→260 / 27→43           |
| 16 / 8 / 512                | `codemode`, fresh | 267→240 | 1,230→691   | 1.78× (1.69–1.90)        | 1,547→968   | 2,545→1,788 | 1.42× (1.34–1.48)        | 2,769→2,106 | 247→232 / 27→27           |
| 4 / 4 / 4,096               | `codemode`        | 811→415 | 1,594→889   | 1.82× (1.75–1.97)        | 2,215→1,315 | 3,537→2,337 | 1.50× (1.47–1.58)        | 4,280→3,093 | 384→361 / 27→37           |

The 16-child inherited `codemode` case still sends about 7.65 MB
over 40 local callbacks. Candidate medians were 7,909 bytes of tool
calls, 16 ms inside the callbacks, 1,202 scripted output tokens, 845,106
cache reads and 603,584 cache writes in the scripted usage units.
Revision 560 and about 10.76 MB of run files remained on each side.
Provider delay alone cannot explain the remaining launch time. Even
fresh children needed 691 ms at the tail. Wider publication costs
descriptors, particularly with inherited sessions.

`loadouts1/table.txt` compares three rotations with the same durable
admission. At 1,000 workers, groups of 32 artifact writes instead of
eight took 870 to 753 ms. Reusing a loadout by definition and selection
sources took 746 ms. Raising pending plans from 16 to 32 took 690 ms,
or 699 ms with both changes. All checked availability 1,000 times and
performed 1,004 file and 1,004 directory barriers. At 64, the same five
medians were 79, 69, 67, 64 and 60 ms. At eight, all were 46–50 ms.
Keep the existing 16 plans and avoid a second loadout identity check.
Neither change alone won 10% at scale.

## Terminal work and state age

- [x] Keep the original Pi PTY test. In a separate copy, exercise
      eight simultaneous running workers in a fleet of 32 at 120, 60
      and 30 columns. Sample input to screen request, component return,
      and arrival of unique stream and draft text on the PTY. Count
      visible frames, duplicate redraws, bytes and stale or missing
      updates separately. Reject any stale foreground state, draft or
      focus loss, stalled scroll or changed palettes. Require p95
      input to request within 100 ms. Check full, reduced and off.
- [x] Separate event handling from display work for the original
      attached `ux-8`. Predict at least 30% fewer compositions when
      only off-screen attempt data changes. Compare the previous
      frame with a fresh render after each event at a fixed clock.
      Preserve every transition and activation, progress, visible
      tool, connection, prompt and completion change.
- [x] Compare full layout with measuring the last 8, 24 or 96 entries
      at a time. Aim for a first frame within 20 ms from loaded entries
      at 10k, also under 20 ms for a page through history. Recompute
      cross-page pairs and duplicate input suppression. Charge complete
      traversal, absolute positions, anchor transfer at a new width,
      long jumps and retained memory. Reject visible differences or
      a large regression while reading.
- [x] Measure search, navigation, live and saved viewers, including
      resize, reconnect and idle. Compare state age at the terminal
      against internal frame and request timings.

### Event and terminal probes

`ux-probe1/` adds a second local observer to `runCell` and records a
frame with the current revision and triggering event. Frame timestamps
use the same clock as command admission, queue wait and provider calls.
Keep the first `profile.renderRequests` frames for the measured run.
The subsequent idle workload has its own team and navigation cycle.
Instrumentation retains frame strings and changes timing. Use the v1
harness for acceptance.

- For `ux-8` the 3,000 activity events triggered zero Fleet frames.
  Structured progress triggered 160. All 273 commits still triggered
  composition. Of 585 frames, 165 matched the preceding frame exactly.
  Timed composition totaled 602 ms. Elapsed time, colors and motion
  can change even between two otherwise identical observations.
- At 64 workers the same observer saw 3,670 frames. Of those, 1,993
  were identical. Composition totaled 6,858 ms, including 2,443 ms
  across 1,280 progress events. The full script took 11,402 ms. Even
  removing all that composition would leave over four seconds if the
  other costs held. Check with a fixed-clock replay and a new real run.
- `pty-pilot1/` adds one timestamp per input and a counter per stream,
  instruments the screen and widget requests and records the byte
  offsets of each PTY read. The Pi overlay removes the parent widget
  while open. Retain the original native backgrounds, parent draft,
  independent worker drafts, scroll, keyboard, mouse and disposal checks.
  The extra fixture starts eight attempts through revision 32. After
  each 30 ms interval it publishes a marker per worker. The burst case
  precedes each marker with seven deltas. The background case updates
  the selected worker only every tenth interval. No provider ran.
  All 93 tracked foreground markers reached the PTY in each of the
  steady and burst pilots. Even the background pilot composed 108
  frames for nine tracked selected markers plus navigation. These are
  pilot counts, including all three visits per mode.

### Layout competitors

`tile-variants1/` compares the existing eager layout to 8, 24 and 96
entries per block in a viewer with all pages already available.
Compare frame hashes and charge the cost of asking for an absolute
row, including every skipped block. The first rotation at 10k
plain entries took 315 ms for a cold full frame and 36 ms with blocks
of 24. P95 for a page up went from 0.7 to 2.0 ms. At 2,048 mixed
messages including Pi cards, tools and duplicate inputs, the scripted
traversal took 379 vs 383 ms. At 1,024 mixed entries, a resize while
following took 43 ms vs about 2 ms. Returning to cached widths while
reading history could cost over 80 ms to reestablish the absolute
anchor. Try a faster full layout and stable blocks anchored at the
first entry before accepting this design.

### Which events need a frame

`cdc1e06` reduces every revision and retains progress and activity. Repaint
when the assignment can affect the visible rows, detail fields, selected
transcript or a pending action. A new tool can hide a streaming excerpt
on the main widget. Its last excerpt must still appear when the tool
ends. Evicting an older selected excerpt also needs a paint. Keep the
animation and elapsed-time clocks separate. `check/paint2-tests.log`
passed 141 focused tests including these cases and queued recovery.

`lab/paint-replay.sh` takes identical traces from `ux-probe1/` and compares
the router before and after invalidation. At a fixed clock the probe
forces a composition **after every event** regardless of whether a paint
was requested. It compares the concatenated frame hashes, checks for
changes without a paint request and compares the final state to a complete replay.
These counts include startup, navigation and direct UI requests.

| Trace     | Screen                       | Prior requests | New requests | Frame changes |
| --------- | ---------------------------- | -------------: | -----------: | ------------: |
| ux-8      | Fleet 120                    |            437 |          204 |           185 |
| ux-8      | Fleet 60, details            |            437 |          229 |           190 |
| ux-8      | Transcript 30, details       |          3,293 |          460 |           386 |
| ux-8      | Main widget at 120, 60 or 30 |          3,437 |          142 |           109 |
| fanout-64 | Fleet 120                    |          3,461 |          948 |           873 |
| fanout-64 | Fleet 60, details            |          3,461 |          605 |           340 |

`paint-oracle1/` and `paint-oracle64/` include mixed resize, replay
and motion cases. The initial main widget still requested 3,222 paints.
`paint-oracle2/` narrows these by checking visible actions. All frame
hashes matched for 3,433 and 3,457 events respectively. This measures
work avoided. Pi can combine requests or compose frames on its own.

### Revisit idle supervision

`idle-control1/` records a syntax error in the sampler before it ran.
`idle-control2/` inserts 500 ms to settle and 2.5 s idle in the
surviving-process fixture. It then exercises six input and checkpoint
pairs, exact retries before and after a change of owner, handoff,
reattachment, cancellation and cleanup. The observer samples each
thread's descendants, open descriptors, I/O and CPU in `/proc`
roughly every 20 ms. Very short tasks escape sampling. Linux accounts
reaped children in the parent I/O totals. Avoid adding those records
to the child's as if they were separate work.

- [x] In five fresh pairs, median first request by the local marker
      file was 897 vs 773 ms. Input acknowledgment took 37.9 vs 5.0 ms,
      checkpoint 37.6 vs 6.3, handoff 38.5 vs 5.6, reattach 6.4 vs 6.0
      and cancel 290 vs 263. Idle tree RSS was 400 vs 347 MiB with 79
      descriptors either way. Idle CPU on stable sampled threads was
      17 vs 19 ms over about 2.46 s. This misses most of two short
      `ps` scans. The host alone used about 2 ms either way.
- [x] Drop the control wake channel on both sides and repeat. Recovery
      must consume the same six durable inputs, six checkpoints and
      contiguous observations without relying on a signal.
- [x] On Linux, compare complete membership from `ps` with reading
      process birth, state, parent and group in a single `/proc`
      observation per process. Try asynchronous reads and yielding
      between batches. Expect to eliminate two helper launches per
      idle interval and save at least 25 ms from supervisor startup
      plus shutdown. Keep full descendant, group and escaped PID
      checks, existing recovery identities and zombie handling. Reject
      any missed live identity or blocked control path. Keep macOS and
      Windows on their native paths.

### From the actual command to terminal output

`tui-pairs1/` traces five alternating pairs on the installed Pi launcher
through `cdc1e06`. The copy of `bench/viewer.ts` drives `ux-8` at
120 × 40. `live-trace.py` and `live-detail.py` instrument both sides.
`live-stats.py` applies Pi's cursor-positioned row replacements to
the PTY byte stream. Every screen render matched all 40 rows after
stripping terminal escapes and right padding. Arrival uses the
first PTY read containing the end of the corresponding synchronized
update. This includes the pipe and excludes the display hardware.
`joins.json` in each cell associates the input key, assignment,
attempt, transaction, append, revision, provider session and round,
frame and final byte offset. `live-summary.py` reports medians,
ranges and paired ratios in `table.txt`. `stats-first.txt` is the
partial read made while the third cell was still allocated. Use
`details.txt` for all ten completed cells. Each observed 273 commits,
160 progress and 3,000 activity events. All ten passed the existing
performance and execution checks.

| Instrumented 8-stream TUI  | Original median | Candidate median | Paired ratio, median (range) |
| -------------------------- | --------------: | ---------------: | ---------------------------: |
| Command p95, ms            |             659 |              265 |             2.70 (1.89–3.63) |
| Timed workload, ms         |           3,137 |            2,551 |             1.22 (1.08–1.28) |
| Whole viewer script, s     |           15.64 |            12.48 |             1.22 (1.20–1.32) |
| Whole script CPU, s        |           12.44 |             9.26 |             1.29 (1.22–1.44) |
| Sampled peak tree RSS, MiB |             705 |              644 |             1.08 (1.02–1.13) |
| Peak sampled descriptors   |             136 |              152 |             0.90 (0.87–0.99) |
| Component requests         |             465 |              154 |             3.02 (2.51–3.11) |
| Screen compositions        |             337 |              213 |             1.54 (1.51–1.68) |
| Total composition, ms      |             288 |              216 |             1.31 (1.27–1.49) |
| Updates that wrote rows    |             157 |              113 |             1.39 (1.28–1.46) |
| PTY bytes                  |         183,205 |          174,177 |             1.04 (0.95–1.08) |

The instrumented script includes the host, profiles, idle cycle and
cleanup. Screen totals include time after the measured team settles.
Pi already diffs rows. Fewer render requests save CPU while writing
about the same number of changed rows. A second terminal diff would
at most save the residual repeated writes and could get out of sync
with native input or the editor.

Use the actual p95 worker of the median-p95 run on each side. These
are times since the create command, in ms.

| Event                                     |   `base-2` stream-8 | `cand-3` stream-7 |
| ----------------------------------------- | ------------------: | ----------------: |
| Accepted, first visible row               |          49.8, 66.3 |        32.5, 45.5 |
| Requested, entered, left reservation turn | 263.6, 347.4, 362.3 |  60.7, 60.7, 78.7 |
| Preparing and attempt revisions           |              59, 60 |            20, 21 |
| Prepare invoked, returned, committed      | 362.7, 388.7, 462.3 | 79.4, 99.9, 108.0 |
| Launch intent, enrollment                 |        480.4, 551.5 |      143.5, 163.2 |
| First ordinary provider record            |               659.0 |             264.6 |
| Running committed, visible                |        723.3, 727.7 |      287.3, 310.1 |
| Third stream ended, outcome               |    2,629.9, 2,881.4 |  2,446.7, 2,579.2 |
| Settled, visible                          |    3,063.8, 3,072.2 |  2,693.7, 2,699.7 |

The candidate's first request preceded the running revision. Its
reservation included 11.4 ms appending a batch. Eliminating **all**
reservation work alone could save at most 18 ms of the 265 ms if the
rest stayed fixed. Three non-overlapping provider intervals on that
worker took 1,888 ms from record to stream result, including delays in
the shared event loop. Outside them it took 805 ms to settle, compared
with 1,913 ms inside and 1,151 ms outside in `base-2`. With those
intervals fixed the visible completion floor for this worker is
1.89 s even if every other step costs zero.

Across the five pairs every assignment displayed Running and Completed.
Median per-run p95 delay from commit to that text was 19.3 vs 18.0 ms
for Running and 15.7 vs 16.1 ms for Completed. For **any** revision to
the next composed and delivered frame, p95 rose from 17.2 to 31.4 ms.
Of 120 context and 240 response observations, 62 and 56 waited over
20 ms in the candidate. Many update hidden fields. No composition
waited 50 ms after a measured revision. For two down and two up keys
during the streams, the new selection appeared at pooled p95 8.5 vs
14.6 ms, max 9.0 vs 21.4 ms (20 keys each). The 150 ms send intervals
place keys in different execution phases when startup gets faster.
Keep a separate fixed-stream test for input comparisons. These samples
show no 10× tail improvement. Recheck after reducing per-frame work.

### When control wakes never arrive

In `idle-drop1/` the experiment replaces `ProcessSignals.notify` on
both sides with a no-op. The host-only drop counter stays at zero in
this mode. Display and supervisor lifecycle traffic remain available.
All ten hosts reconciled their durable streams. But cancel took 904 vs
1,272 ms and the candidate's slowest checkpoint exceeded two seconds.
Both sides ordinarily fall back to a one-second check. Removing the
initial enrollment scan lets the host check just before the reply.
It can miss an entire fallback interval.

`wake-variants1/` tests four alternatives. Checking every 50 ms on
the host alone still took 16.1 s through six pairs plus cleanup.
Even with just the worker watching for commands, responses often
waited 54 ms. Compare the three remaining strategies in rotation.
`wake-fault2/` includes 500 ms for startup to settle and 2.5 s idle.
The interval for each run starts at `backend.start`.

| Both directions silent, five runs      | Input ms | Checkpoint ms | Cancel ms, median (range) | Whole fixture, s |
| -------------------------------------- | -------: | ------------: | ------------------------: | ---------------: |
| Worker checks after 20, 50 and 200 ms  |     45.5 |          28.3 |           301 (293–1,497) |             4.85 |
| Three short checks after a missed wake |     53.6 |          53.5 |             318 (308–668) |             4.92 |
| Watch both directories, resync on read |      4.9 |           6.2 |             272 (263–285) |             4.19 |

In `wake-healthy1/` with ordinary signals the four-run median elapsed
was 4.17 s for both the current and watch variants. The prototype
cost one sampled idle descriptor and an extra directory barrier at
each control reader. The host only watched while awaiting the reply.
Sampled idle thread CPU was noisy at 43 vs 20 ms. Recheck this in
production. Watch events can precede completion of a directory sync
or be entirely absent. Keep socket notifications and polling, check each ordinal,
identity and digest and complete the barrier before using a record.
No old run needs to contain empty control directories.

### Fixed-stream controls, focus and resize

`pty-pairs1/` reruns the instrumented readiness test with five alternating
pairs in each mode. Unlike the pilot, the background case also marks the
last foreground interval before navigation. These are the 225 in-screen
inputs per side and mode, pooled. Three further shortcuts per run return
to Pi and produce no Piñata frame. The request and frame timers start
when the component receives the input. Stream age is from tick to raw
PTY arrival, draft latency from sending a draft to its arrival. Count
only markers emitted while following between the first loaded frame
and the end of each hold. The trigger timing varies by one or two ticks.

| Mode            | Request p95, ms | Component back p95, ms | Age p95, ms | Foreground markers visible | Median frames |
| --------------- | --------------: | ---------------------: | ----------: | -------------------------: | ------------: |
| Steady, reduced |     3.78 → 3.96 |            8.82 → 9.48 | 5.33 → 5.53 |                  465 → 463 |     109 → 109 |
| Burst, full     |     4.08 → 3.57 |            9.85 → 9.02 | 5.59 → 5.45 |                  463 → 463 |     109 → 109 |
| Background, off |     4.18 → 3.99 |            9.88 → 9.19 | 6.16 → 5.50 |                    59 → 58 |      109 → 28 |

No tracked foreground marker was missing in any run. With background
traffic total composition fell from 193 to 89 ms and terminal volume
from 153 to 142 kB. Steady and burst composition stayed within 4%.
Worst candidate key to request was 9.35 ms and the slowest tracked
draft reached the terminal in 11.45 ms. All parent and worker draft,
focus, scrolling, selection, background and disposal checks passed.
`pty-shots2/` renders the captured rows for inspection. The first set
used too little horizontal space in Chromium. At 120 columns the split
panes, native backgrounds, syntax colors, wrapped excerpt and draft are
intact. At 60 columns the inspector stacks below the list. At 30 the
composer and keyboard controls remain visible. The native custom card
has poor contrast when a dark Pi theme is combined with One Light.
Its foreground and background escapes match the original. Preserve
the palette and native card behavior in this performance pass.

`4ed49ae` watches the command and response directories for the
handle's lifetime. Keep watches optional and nonpersistent. Stop the
watch, wake pending readers and ignore delayed socket callbacks on
close. `check/control-watch1-tests.log` caught an extra wake after
closing the client. `check/control-watch2-tests.log` passed 57 with
seven Windows skips, including a failed reader sync, a corrupt entry,
no control signal, a missing watch directory, real Herdr and late close.
The publisher still syncs both file and directory. The reader also
completes the directory barrier for a newly visible control record.
Windows retains its file-only guarantee.

| Process fixture, five pairs each          | Base ms | Candidate ms | Paired ratio (range) |
| ----------------------------------------- | ------: | -----------: | -------------------: |
| `idle-drop2/` input with no control wakes |   1,038 |         8.17 |        127 (125–170) |
| Checkpoint                                |   1,037 |         9.08 |         114 (96–188) |
| Handoff                                   |   1,041 |         7.12 |        146 (104–218) |
| Cancel                                    |     889 |          295 |     3.01 (2.60–3.28) |
| Start to stopped including idle           |  18,267 |        4,205 |     4.34 (4.23–4.39) |
| `idle-control3/` healthy input            |   38.95 |         9.07 |     4.31 (3.97–8.26) |
| Healthy exact input retry                 |    0.17 |         1.03 |     0.16 (0.13–0.23) |
| Healthy start to stopped including idle   |   4,817 |        4,361 |     1.12 (0.99–1.13) |

These 100× gains apply only when ordinary control wakes are lost and
local watches work. With a healthy control channel, sampled peak RSS was 413
vs 359 MiB, total CPU 2,802 vs 1,967 ms and idle descriptors 79 vs 81. With both socket and file notifications unavailable, polling can still take
seconds. The reader barrier slowed exact retries. Compare repeating
it with retaining one synchronized path and digest per reader. Expect
at least 2× faster retries. Revalidate the bytes on every read,
including on a miss, a torn frame and a replacement.

### Control retries

`control-proof1/` rotates three approaches five times with 200 ms idle.
Repeating the extra sync took 0.97 ms per exact input retry. Keeping
the last verified path and digest took 0.22 ms. Checking for a response
before notifying the worker again on retries took 0.17 ms. Median
whole-host times were 2,284, 2,102 and 2,133 ms.

`e3af21f` takes the third approach. `check/control-proof2-tests.log`
passed 58 with seven platform skips. Only the last matching path and
validated digest may reuse the completed reader sync. Absence and
validation failure discard that proof. No publication skips a sync.
`idle-control4/` ran another five matched pairs with 2.5 s idle.
Median retries took 0.22 vs 0.15 ms, input 38.2 vs 4.9, checkpoints
37.9 vs 6.3 and cancellation 302 vs 282. Whole host time was 4.96
vs 4.31 s, total CPU 2.76 vs 1.86 s and peak sampled RSS 411 vs 357
MiB. `idle-blind1/` disabled watches as well as both durable relays.
One candidate run reconciled all commands and observations with no
leftover process. It took 18.5 s through cleanup including 1.37 s
to cancel. The fallback works, with the original one-second polling
interval still visible.

### Linux process identity and membership

`proc-table1/` and `proc-table2/` take complete `ps` snapshots on
both sides of each proposed scan. Check every PID whose birth,
parent and group remained stable, plus zombies and the current
process. In the second rotation, 863–867 processes were stable
per host. None were missed. There are four fresh hosts per design,
each with 12 full scans, 16 self and 16 parent queries and three
queries for a missing PID. Sample a 1 ms interval during each scan.

| Linux design                                   | Median full scan, ms | Median largest interval, ms | Test host CPU, ms |
| ---------------------------------------------- | -------------------: | --------------------------: | ----------------: |
| `ps` and targeted `ps -p`                      |                 28.9 |                         6.5 |               961 |
| 32 concurrent async reads                      |                  8.5 |                         2.0 |               529 |
| 8 concurrent async reads                       |                 11.0 |                         2.0 |               603 |
| 32 concurrent callback reads                   |                  7.9 |                         1.9 |               527 |
| 32 serial reads per yield, reusable 4 KiB      |                 13.5 |                         2.0 |               432 |
| 16 serial reads, simpler split and same buffer |                 13.6 |                         1.9 |               431 |

No gain from hand-parsing identities or keeping the scratch buffer.
A single Linux PID lookup took about 0.05 ms vs 4.26. Without a
yield the first rotation saw 15.5 ms scheduling gaps. In
`proc-host1/` rotate the ordinary implementation, a single-PID
change alone and both full scans in groups of 32. With asynchronous
groups cancellation took 230 ms vs 249 serial and 292 through `ps`.
But concurrent reads needed up to 32 simultaneous file handles per
scan. CPU through stop was 1,863 vs 1,685 ms serial vs 1,808 ms
through `ps`. One single-PID-only launch took 2.41 s, of which
177 ms preceded enrollment. Keep the serial scan with bounded
pauses. It eliminated 13 observed helpers per fixture.

`be4a697` reads parent, process group, state and full start ticks
from one stat row. Use boot ID and ticks for both individual and
full Linux identities. Check membership against retained PIDs even
when old start strings differ. Read the whole table and reject
an unrecognized or incomplete stat or a missing observer. Ignore a
disappearing process. For restricted access discard the partial table
and use the original full `ps` observation. macOS and Windows retain
their respective implementations. `check/proc-native2-tests.log`
passed 79 and skipped seven Windows cases. Six focused tests each
passed under Node 22.19 and 24.19. Direct and full self identities
also matched in Node 26 and Bun.

In `idle-proc1/`, five pairs against the original, median first
response marker was 876 vs 799 ms (candidate range 702–1,239).
Cancel took 298 vs 235, an input 37.6 vs 4.8 and the start-to-stop
fixture 4,697 vs 4,102. Peak sampled RSS was 410 vs 365 MiB,
total CPU 2,655 vs 1,667 ms and sampled child count 31 vs two.
During about 2.45 s idle, count time on threads present across
the interval plus child CPU reaped by those processes, the latter
rounded to OS clock ticks. Previously the 19 ms subtotal excluded
about 50 ms spent in the short-lived `ps` helpers. On this measure
the tree took 69.7 vs 38.8 ms, with 79 vs 81 descriptors.

In `idle-drop3/` drop all host and payload `ProcessSignals.notify`
calls, leaving file watches enabled. All five pairs kept six durable
inputs and checkpoints, exact retries around handoff, ordered
observations, reattachment and cleanup. Median input acknowledgment
fell from 1,034.78 to 5.37 ms (median paired 192.5×, 162–210×),
checkpoint from 1,034.16 to 7.08 (145.9×, 101–152×), handoff
from 1,037.16 to 20.66 (50.2×, 45–183×) and cancellation from
879.70 to 245.97 (3.67×, 3.43–4.26×). The whole fixture, including
0.5 s to settle and 2.5 s idle, took 18.22 vs 4.13 s (4.41×,
4.25–4.47×), with 2,947 vs 1,630 ms CPU and 421 vs 352 MiB peak
RSS. These results describe the lost-signal fault. Suppress both
signals and watches in `idle-blind1/` and the same operations
complete in 18.5 s using the existing timer.

### Fleet history experiments

- [x] Hold 16 current rows fixed. Add 1, 1,024 and 10,000 completed
      assignments. Drive real screen input through the active rows,
      jump to the last finished rows, move up and down, resize at
      120, 60 and 30 columns and edit three search terms with Unicode,
      common and missing matches. Compare all rows and selection to
      the previous implementation with a fixed clock.
- [x] Compare rebuilding with caching filter counts and column widths.
      Compare identity scans with an index per tree and incremental
      search with and without saved text. Try building parent paths
      from matched assignments only. Aim for under 5 ms p95 on arrows
      at 10k, under 20 ms while typing and no unrelated work per
      navigation step. Charge the first view and retained heap.

`nav-variants1/` and `nav-variants2/` compare identity scans with
a position index. At 50k prior assignments the last rows needed
7.08 ms per frame at p95 with a scan, vs 2.32 indexed (two profiled
runs each). Keeping a second copy of searchable text added
1.18 MiB at 10k and slowed p95 typing from 12.1 to 18.5 ms. Drop it.

`nav-variants3/` adds a flat path for independent roots and keeps
the projection when a longer search still matches the same rows.
At 10k these lowered typing p95 from 18.5 to 9.0 ms across three
rotations. `nav-variants4/` compares skipping segmentation for simple
rows with reusing actual clipped text. A global map gave no advantage
over retaining 192 short rows per view. Key on the complete styled
text and width. Leave clipping and cell measurement to Pi, including
ANSI at grapheme boundaries. The screen skips caching the editor.
`409e579` and `a36b222` passed 148 and 149 focused tests respectively.
Two sizes of off-screen history now see zero reads of row identities
or execution while moving at the bottom. Exercise branching, escape,
search growth and deletion including Greek final sigma.

`nav-pairs1/` isolates navigation before clip reuse. Five pairs at
10k reduced tail-arrow p95 from 18.83 to 3.78 ms through composition.
With both changes run `bash "$R/lab/nav.sh" <fresh-name> 7 1 1024 10000`.
`nav-pairs2/` alternates fresh processes and hashes every selection,
filter, scroll position, search and rendered frame. Each process
runs three sizes in order. The small case has 25 steps and the two
larger cases have 111 each. Time the first view separately. Report
medians of per-run p95 for the keys, with paired ratios and range.

| Operation                                      | Base ms | Candidate ms | Median ratio (range) |
| ---------------------------------------------- | ------: | -----------: | -------------------: |
| Active arrows, 1 older                         |    3.67 |         0.93 |     3.78 (3.00–4.95) |
| Active arrows, 1,024 older                     |    3.21 |         0.59 |     5.35 (3.74–8.16) |
| Tail arrows, 1,024 older                       |    4.43 |         0.58 |     6.73 (5.48–8.69) |
| First navigation and frame, 10k                |   34.25 |        11.65 |     3.18 (1.97–4.11) |
| Active arrows, 10k                             |    7.10 |         0.58 |   13.54 (7.52–16.38) |
| Tail arrows to render request, 10k             |    7.24 |         0.08 |      120.39 (72–202) |
| Tail arrows through composition, 10k           |   21.23 |         0.94 |  23.37 (16.29–46.75) |
| Typing through composition, 10k                |   48.56 |        11.53 |     4.61 (2.93–8.24) |
| Escape through composition, 10k                |   61.14 |        12.37 |     5.75 (2.67–6.63) |
| All 111 steps including setup and hashing, 10k |   1,842 |          325 |     5.66 (4.28–7.60) |

The first 25 steps took 95 vs 61 ms with almost identical first
compositions (29.0 vs 28.8). For the whole process across all sizes,
including startup, explicit GC and disposal, median wall time was
2,622 vs 733 ms, CPU 3,229 vs 1,039 ms and peak sampled RSS 210 vs
184 MiB. The 10k heap increment after GC was 9.14 vs 9.30 MiB.
These are local key-to-component timings. The render request alone
excludes composition and terminal output.

Force a frame for each of 3,433 events per view in `nav-oracle1/`,
using `be4a697` as the UI control. Six hashes matched with no missing
repaint, including resize, owner snapshots, duplicates, motion,
details and selection changes. The 120-column Fleet composed the
whole stream in 3,425 vs 850 ms. With normal requests and CPU
profiling, `ux-probe2/` to `ux-probe3/` saw 345 vs 244 ms of composition
in `ux-8`, 291 vs 178 at eight workers and 2,065 vs 793 at 64. These
single profiles include scheduling variation. Use paired stock runs
for workflow claims.

### Index reconstruction and fresh work on a long-lived team

- [x] Isolate first and repeated `indexSnapshot` construction. Compare
      immutable bucket changes, a sparse representation, grouping IDs
      on replay and several bucket counts. Check ordered evidence and
      readiness after changes as well as initial construction. The flat
      UI history should need no adjacency entries. Check the opposite
      extreme with real per-assignment evidence and one heavily retried row.
- [x] Add identical completed history to a recorded `ux-8` stream.
      Count how much the projector, committed work and display cost per
      new assignment. Test more than steady-state movement on a fixed tree.

`index-variants1/` and `index-variants2/` replay evidence from a local
workload to build synthetic index fixtures. A dense row carries one
attempt, three effects and one input. Include dependencies, a shared
predecessor, 16 current rows and an extreme case with 8,192 effects
on one assignment. Check a digest of readiness, dependents and
ordered evidence before and after 512 pairs of effect edits (32 for
the extreme case). In the first version spreading the state lost
the non-enumerable index before editing. The first edit included a
rebuild, and GC could collect the previous trial's state. Use the
second version onward for edit and retained heap evidence.

Repeated list copies cost 106 ms at 8,192 effects in `index-variants2/`
vs 2.6 grouping IDs. At 10k dense rows, grouping alone still took
76 ms vs 72. The 50k profiles in `index-dense3/` show most CPU in
rebuild, bucket updates and GC. In `index-variants4/` build lists in
one private pass. Allocate each on first append. This retained about
23 vs 44 MiB with a separate array for every field. A second map to
resolve keys took 304 vs 405 ms on repeated 50k dense rebuilds but
50 vs 52 ms at 10k. It would also need to check every key against
the canonical reference. Keep canonical encoding. `index-variants5/`
hit a prototype generation error. `index-variants6/` compared another
single pass for queue membership and 128 or 256 buckets. Initializing
empty arrays with `push` retained 38 MiB on 50k dense rows.

`index-pairs1/` tried 256 buckets for all runs, at some cost for
small edits. In `index-grid1/`, copying a 16 × 16 tree did little for
short runs. `slice` on a frozen directory took 24.7 ms per small edit
sequence vs 13.9 with spread. Seven rotations in `index-grid2/`
favored 64 buckets on smaller runs and 256 for long ones. A single
growth at 512 assignments kept edit time near both minima, 12.2 ms
with one old row and 22.1 ms with 10k dense rows. Migrate existing
lists without reloading historical effects or overriding new links.

`33ce83a` passed 170 focused tests, including crossing the threshold
with a follow-up and an unresolved effect. Rebuilds use empty
dictionaries without prototypes. Always freeze the published rows,
lists, buckets and directory. `index-pairs2/` compares against the
preceding `a36b222` module only, five alternating pairs. See
`index-pairs2/gains.txt`. First means first timed rebuild per size
in the same process. Heap deltas after GC are too noisy for small
cases.

| Isolated operation              | Base ms | Candidate ms | Median paired ratio (range) |
| ------------------------------- | ------: | -----------: | --------------------------: |
| First, 1,024 dense              |    4.41 |         3.95 |            1.42 (0.78–1.70) |
| First, 10k dense                |    91.5 |         45.0 |            2.08 (1.74–2.31) |
| First, 50k dense                |     774 |          268 |            2.89 (2.55–3.31) |
| Edits after 50k dense           |     369 |          105 |            3.49 (3.05–3.81) |
| First, 50k without evidence     |     512 |         15.8 |         33.19 (31.26–34.85) |
| First, 8,192 effects on one row |    69.7 |         3.25 |         21.28 (18.42–26.62) |

At 50k dense, retained index size fell from 34.2 to 23.0 MiB. The
whole process across all sizes took 5.70 vs 3.02 s, CPU 7.63 vs
4.78 s, sampled RSS 395 vs 326 MiB. At 64 dense rows, edits alone
took 10.38 vs 12.09 ms. Move that case first in `index-short3/`
and run 17 fresh pairs. Median edits took 14.44 vs 13.65 ms,
paired 1.03× (0.70–1.42). Treat short edits as level.

`fleet-burst1/` initially tried to set initial capacity on a run
with history. The reducer rejected it. Put capacity and configuration
in the starting snapshot. `fleet-burst2/` and `fleet-burst3/` correctly
opened on Finished with old work and no active rows. Select Unfinished
explicitly in `fleet-burst4/` for all sizes. Replay 3,433 events
with immediate composition on every request. One profiled run took
121 ms with no history, 312 with 10k completed rows and 1,367 with
10k dense. Only 128 ms of the last run was frame composition. The
leading cost in the profile was `copyAndSet`.

- [x] Compare preserving all tables on every event, keeping private
      edits until a reader takes a snapshot and borrowing a projection
      for synchronous rendering. Compare incremental filter counts and
      open-row selection. Predict a 2× gain on the dense replay before
      observer startup. Include startup, escaped snapshots, interrupted
      updates, hidden attempts, exact events, reattachment and the cost
      of actually reading every revision separately.

### Following a stream with history

In `cursor-variants1/` two rotations took 1162 ms with the earlier
reducer, 682 with private edits and ordinary state reads, 632 after
using temporary reads in the router and 352 with synchronous reads
in both router and renderer. Ignoring retained snapshots took 337 ms
and could corrupt old views. Reject it. In `cursor-variants2/`
starting at 325 ms, using indexed order took 274, querying open work
and counts took 215, and also editing private assignment tables took 123. These are prototypes with 10k dense history. In the retained
design, a read of `router.state` protects every table. A subsequent
edit copies only the affected table. A failed transition restores
private edits in reverse order. Rows and earlier public views never
change. Rendering uses the current projection synchronously.

The first comparison in `cursor-replay1/` took 1126 vs 210 ms.
Forcing a public snapshot on every event (`cursor-publish1/`) took
1224 vs 1151 ms. A consumer retaining each revision still pays for
copies. `fleet-motion1/` checks full and reduced motion separately.
`cursor-oracle1/` compares fresh frames after all 3433 events in five
views, including resize, reconnect, duplicates and changes of focus.
`check/{cursor1,open-fleet1}-tests.log` includes a rejected child
notice after private edits, retained nested responses and counters
for old assignments read when adding work. A failed row stays in
the attention count until its last queued dependent leaves the queue.

Use `lab/fleet-burst.sh` with `ux-probe1/cand-1-ux-8/trace.json`.
Hold the clock fixed, disable motion, choose Unfinished and render
at 120×40 on every request. The captured stream contains 3000
activity events. No waits separate events. Prepend synthetic completed
work for one other worker, optionally with a sample attempt, three
effects and one input per row. Move the original limits and config to
the initial state and shift assignment sequences. Check final state
against full replay. Hash the last displayed frame after **each**
event, even without a redraw. This measures the router and renderer
under a burst, without actual provider or terminal waits.

`fleet-burst-pairs1/gains.txt` and `fleet-32k-pairs/gains.txt`
compare `4f0109f` and `3c4c407` in five alternating fresh pairs.
Times in ms. The first ratio is for handling the stream. The final
column adds constructor, subscribe and navigation times per pair,
including the test source's two complete copies.

| History     | Stream before | Stream after |   Paired gain (range) |  With setup (range) |
| ----------- | ------------: | -----------: | --------------------: | ------------------: |
| Empty       |           485 |          117 |      4.00 (3.98–4.21) |    3.52 (3.45–3.67) |
| 1024 flat   |           798 |          103 |      8.00 (7.34–8.36) |    5.98 (5.48–6.33) |
| 10k flat    |          4160 |           98 |   42.26 (38.45–53.91) | 20.48 (20.21–24.81) |
| 10k dense   |          6474 |          115 |   56.09 (49.89–59.79) | 12.54 (11.38–13.96) |
| 32768 dense |         31527 |          231 | 133.84 (39.42–141.87) |  14.98 (3.96–17.52) |

At 32768, p95 non-activity handling fell from 149 to 0.51 ms.
Requests fell from 437 to 204 and composition from 5198 to 140 ms.
Stream CPU fell from 31.52 to 0.29 s. The final pair slowed to
830 ms on the candidate and 32.7 s on the baseline. Keep that pair.
The entire test process includes imports, fixture construction,
reference replay, forced collection before the stream and assertions.
At 10k dense that took 8.86 vs 2.25 s, CPU 9.65 vs 2.81 s, peak
429 vs 345 MiB. At 32768 it took 41.0 vs 9.26 s (4.27×,
1.98–4.60), CPU 43.13 vs 11.05 s, peak 1067 vs 705 MiB.

- [x] Repeat the noisy large case. Check the cost of a real initial
      subscription and repeat attachments independently of the test
      source. Consider only immutable indexes belonging to the exact
      live or saved projection. Require edited copies to rebuild.
- [x] Compare first and incremental snapshot publication. Try one-pass
      copying, freezing selected private values and detaching response
      maps. Predict 2× lower first publication cost on a large live
      history. Charge later edits and all 101 queue checkpoints.
      Reject any mutation of published or caller-owned data, loss of
      arbitrary record keys, change in v1 bytes or material live slowdown.

### Viewing one frozen revision again

`open-design1/` compares three paths on synthetic history. Build
the index on every attach, remember it after the first build or reuse
the exact reducer's index at publication. Each sample includes two
views of the same snapshot, one from the router and one from
subscription. Two rotations at 10k dense rows in the saved case took
268, 183 and 125 ms from publication through first paint. Repeat
attachment took 109, 2.3 and 4.7 ms. Both reuse variants save most of
the work. Sharing the existing index retained 4.8 MiB less than
memoizing a duplicate and removed the first build. Owner snapshot
creation alone varied from 605 to 1061 ms across designs.

Use `snapshotProjection` for private reducer state only. A weak
association from the deeply frozen public object preserves the
immutable key and count indexes. No private symbols or row references
cross the boundary. Opening external snapshots, even shallow-frozen
copies with the same revision, still builds indexes from their data.
`check/proof1-tests.log` covers both sources and edited copies.

`attach1/` initially compared the two hosts' different control bars
against each other. Compare screen hashes **within** a host, state
digests across both, and journal hashes before and after. Use
`lab/history-open.sh`, real sources and the `history-base/` mixed
runs. `attach-pairs1/table.txt` has five fresh pairs against `3c4c407`,
three repeat visits per host. Times include subscription and a 120×40
Fleet composition in ms. Use the middle repeat within each host.

| Revisions | Host  | Repeat before | Repeat after | Paired gain (range) | Open through first view |
| --------- | ----- | ------------: | -----------: | ------------------: | ----------------------: |
| 1k        | Owner |          2.42 |         1.74 |    1.12 (0.99–1.53) |               169 → 148 |
| 1k        | Saved |          2.78 |         2.12 |    1.30 (0.59–3.21) |               141 → 146 |
| 10k       | Owner |          5.86 |         3.74 |    1.61 (1.12–2.54) |               497 → 490 |
| 10k       | Saved |          4.66 |         3.28 |    1.15 (1.04–1.74) |               387 → 414 |
| 100k      | Owner |         21.04 |         3.83 |    5.45 (2.76–6.58) |             3675 → 4049 |
| 100k      | Saved |         19.93 |         6.19 |    3.05 (2.25–6.19) |             3193 → 2729 |

At 100k, owner reopening alone took 3482 vs 3889 ms. This happens
before publishing or attaching. The complete owner probe including status, exact reads,
tail checks and close took 4.40 vs 4.71 s, CPU 5.73 vs 6.15 s,
peak 390 vs 392 MiB. The saved probe took 3.93 vs 3.32 s, CPU
5.06 vs 4.27 s, peak 291 vs 286 MiB. The paired ranges for opening
through first view include parity. Count only the repeat gain.

### Checking the largest burst again

`lab/fleet-repeat.sh` restores the exact engine, test and benchmark
sources at `3c4c407` and reverses the starting order for another five
pairs. Source hashes and the probe match the original. Every one of
the 20 runs had the same displayed-frame digest and matched full
state replay. `fleet-32k-repeat/ten-pairs.txt` pools all ten. Wall
time for the stream fell from 35.57 s to 249 ms, paired 135.83×
(39.42–188.57). Nine pairs exceeded 100×. The p95 for non-activity
events fell from 164 to 0.53 ms. CPU for the stream fell from
35.65 s to 310 ms.

Adding setup gives 37.99 vs 2.61 s (14.55×, 3.96–20.86). Including
the entire test process gives 46.05 vs 11.87 s (4.16×, 1.98–5.27),
CPU 48.08 vs 13.39 s, sampled peak 1062 vs 719 MiB. That wider
boundary also runs the reference reducer and reconstructs the fixture.
The 136× result describes processing a fixed burst with a large
backlog. It cannot predict a worker team's time to finish.

### First publication from an owning host

The writer changes records and replaces rows. Even when an attempt
row changes, the nested response map can stay at the same address and
gain a new entry. Reuse frozen **rows** across revisions. Reuse shared
children only within a single capture. Copy private JSON arrays and
records and freeze each on the same visit. This preserves string keys
such as `__proto__`, shared references within the new data and the
detachment of every public value. `check/capture1-tests.log` includes
a nested response change across two captures and 303 other passes.

`capture-design1/` ran two rotations. At 10k dense, building a sparse
projection for `structuredClone` took 403 ms. Cloning the whole first
state took 367. Copying and freezing new data in one pass took 153.
Freezing live rows apart from response maps took 163. Treating any
frozen row as reusable took 144. Reject the latter two. They change
the writer's inputs and a shallow freeze alone proves nothing.

`capture-pairs1/` failed trying to patch a retired loop. Run the
actual implementations directly in `capture-pairs2/`. Seven fresh
pairs against `4fa67e0` give the following first snapshot costs.
Held heap is the change after forced collection on both sides of
six visits. At 10k dense it fell from 20.3 to 12.3 MiB.

| Old rows plus 16 current | Before ms | After ms | Paired gain (range) | Publication through paint | CPU through paint |  Peak MiB |
| ------------------------ | --------: | -------: | ------------------: | ------------------------: | ----------------: | --------: |
| 1                        |      0.82 |     0.82 |    1.01 (0.88–1.67) |               29.8 → 28.1 |           34 → 33 | 125 → 125 |
| 1024                     |      42.0 |     12.1 |    3.69 (2.91–4.30) |               45.6 → 15.1 |           54 → 25 | 125 → 125 |
| 10k                      |       367 |      131 |    2.90 (2.00–3.66) |                 374 → 137 |         449 → 146 | 232 → 174 |

At 10k repeat visits went from 2.83 to 3.47 ms (0.73×, 0.50–1.01).
Check the production path in `attach-copy1/`. At 100k revisions on
the real mixed journals, first view after reopening took 139 vs 112
ms (1.21×, 1.08–1.37). Repeat visits took 2.49 vs 2.59 ms
(0.94×, 0.65–1.37). From disk through the first view took 2736
vs 2751 ms (1.00×, 0.94–1.04). Complete owner probe CPU took
4239 vs 4266 ms, peak 392 vs 381 MiB. No cold win. Reopening
already costs about 2.64 s. See the journal experiments above.

For all 101 recorded queue checkpoints, all 639,251,084 encoded bytes
matched by digest. Cumulative capture and encoding went from 1565
to 1324 ms, paired 1.11× (1.02–1.22). Including the 26,001 edits took
2510 vs 2224 ms (1.07×, 0.99–1.17), CPU 2955 vs 2646 ms, peak 299
vs 293 MiB. This records the projection and encoding in memory.
Live queue measurements must include the syncs separately.

### Viewport, wrapping and complete conversations

In `tile-variants2/` the first 10k plain display took 329 ms eager,
36 with 24-entry blocks and 24 with blocks plus a native card template.
The template replaced a sentinel in Pi's styled output. Reject that
shortcut. It assumes the shell around one string also applies to
another and can bypass presentation changes. A user card on screen
still uses the selected renderer.

The hard case is changing width while reading. A fixed position
counts from the **start** of the conversation. Counting only the
visible rows would move that position. Store the measured suffix
in blocks aligned to the first entry. As the reader moves up, grow
the suffix. On transfer or an absolute position request, measure
the missing prefix. Ask the native user card how tall a plain line
is. A different renderer without that method gets full layout.
Always render visible cards, tools, styled text and markup. Rebuild
links on demand for cross-block tool pairs and input suppression.
Keep prior text layouts by block and position with an exact match
on value, kind, style and width.

- `tile-lazy1/` compares eager, incremental, deferred link indexing
  and measuring only the height of hidden plain text. At 1024 mixed
  entries, returning to widths visited while following took 113 vs 19
  ms with the latter change. In `tile-lazy2/` a conservative width
  bound before Pi's full cell measurement cut the equivalent 10k plain
  step from 80 to 8 ms. Specializing the entry loop saved little.
  Disabling the native height hint raised mixed resize to 73 ms.
- `tile-traverse1/` has four rotations traversing 2048 mixed entries.
  Eager took 341 ms. Blocks of 8, 24, 48 and 96 took 372, 357, 358
  and 352 ms. Their page p95s were 1.9, 2.5, 3.6 and 3.8 ms. Keep
  24, near the fastest total with a shorter synchronous page.
- `tile-pairs1/` took 292 vs 228 ms for a mixed traversal following
  larger resize cases (0.79×, 0.75–0.87). `tile-profile1/` at 8192
  mixed showed the opposite, 1065 vs 1134 ms. The candidate profile
  charged 804 samples to clipping, 455 to padding, 623 to native cards
  and 508 to Markdown. Try reducing duplicate width measurement.
- `pad-design1/` and `pad-design2/` compare caching padded rows,
  bypassing redundant clipping, caching headers, skipping control
  scans and directly padding literal text. At 8192 plain entries in
  the second sweep the initial time was 941 ms. Reusing labels took
  935, checking unstyled widths took 849, combining them took 763,
  also skipping control scans took 736, keeping the control scans and
  padding simple literal paragraphs directly took 403. Keep the
  latter. Use Pi's width and retain terminal sequence handling.
- `literal-proof1/` and `literal-proof2/` compare the rules against
  public Pi components, dark and light, widths 1–125 and padding
  0–3. The second used the same 64k generated inputs on Node 22.19,
  24.19, 26.14 and Bun. All four outputs matched for 8177 qualifying
  paragraphs, card heights and 192k clipping comparisons per host.
  `check/{viewport1,viewport2,pad1}-tests.log` includes renderer
  changes, doubled history with at most 24 entry reads for an eight-row
  plain tail, exact Unicode widths, cross-block results, zero-height
  windows, anchor transfer and edits. The final run passed 151 tests.

`lab/tile-pairs.sh` and `tile-pairs2/gains.txt` compare `30abccb`
with `125a79a` in seven pairs. Each trial has the following scenarios
in order. The first screen is cold. Later screens have warm Pi code
with fresh routers and entries. Count every frame hash, charge the
whole action sequence and include full scroll extents on refresh
and resize. The numbers exclude storage and provider work.

| Entries and actions                           | Before ms | After ms | Paired gain (range) |     CPU ms |
| --------------------------------------------- | --------: | -------: | ------------------: | ---------: |
| 10k plain, first screen, 36 arrows, six pages |       393 |     36.1 | 11.29 (10.01–12.99) |   531 → 48 |
| 10k plain, six edits, absolute position       |       379 |     20.3 | 18.47 (14.72–22.45) |   524 → 35 |
| 1024 mixed, resize, tools and details         |       351 |      132 |    2.59 (2.44–3.29) |  494 → 227 |
| 10k plain, resize, tools and details          |      1949 |     48.1 | 41.49 (27.84–45.13) | 2423 → 120 |
| 2048 mixed, traverse and reverse              |       252 |      229 |    1.11 (0.99–1.30) |  369 → 285 |
| 8192 plain, traverse and reverse              |       764 |      331 |    2.41 (1.84–2.88) |  919 → 367 |

The cold first paint took 373 vs 27.4 ms (13.80×, 12.61–16.34),
still over 20 ms. A fresh plain 10k view with warm code in the edit
case took 323 vs 0.53 ms (570×, 419–745). An absolute position after
edits took 0.23 vs 4.65 ms. The already visited widths while reading
took 0.29 vs 7.6 ms plain and 0.37 vs 16.5 mixed. The mixed page
p95 went from 0.62 to 1.72 ms, and cold-sequence arrow p95 from
0.31 to 0.58 ms. This is the cost of deferring layout. Whole hosts
took 5639 vs 1656 ms (3.31×, 2.86–3.43), CPU 8359 vs 2674 ms,
peak 418 vs 248 MiB.

`tile-random1/` and `tile-random2/` compare frame hashes, follow
state and periodic absolute positions with eager layout. In the
second run all 3840 frames matched across 24 deterministic scripts.
These include edits, changes in order, replacements, Unicode, duplicate
tools, late results, changing details and variable-height cards.
Short histories with frequent reflow can still cost more. The second
run took 6.42 vs 6.82 s, CPU 8.42 vs 8.81 s, peak 476 vs 471 MiB.

### Reading a complete retained conversation

`long-pairs1/` uses `lab/long2.sh`, `long.py` and `read-long2.ts`
with the history fixture. For each trial, create a new 100-revision
store on disk with a checkpoint of 10k messages alternating between a
user and a scripted assistant. Start a fresh process. Open the owning runtime and bind its
source, or open the saved source. Use two new routers in turn. In each,
load all 100 pages, paint at 120×40, compare the entry and frame digests,
refresh unchanged, paint again, scroll 5×20 lines and check the absolute
extent. Then close. Creation runs separately. Process totals include
startup, explicit GC, the oracle and teardown. Display here sums the
same trial's load and composition. It excludes startup and terminal
output. `bytes` counts cursor characters, not artifact I/O.

Five alternating pairs per host, base vs `125a79a`. Medians in ms,
paired median and full range. All content and first frame hashes agree.

| Host and boundary   | Base | Candidate |    Paired speedup |
| ------------------- | ---: | --------: | ----------------: |
| Owner first display | 1116 |       325 | 3.27× (2.28–3.79) |
| Owner second router | 1052 |       238 | 4.41× (3.80–4.60) |
| Owner whole process | 5145 |      1505 | 3.31× (2.98–3.79) |
| Saved first display |  996 |       226 | 4.40× (3.09–4.73) |
| Saved second router |  694 |       121 | 6.63× (5.16–8.37) |
| Saved whole process | 4282 |      1407 | 3.44× (2.42–3.64) |

CPU fell from 6.32 to 1.97 s and 5.23 to 1.89 s respectively. Sampled
peak RSS fell from 364 to 249 and 350 to 244 MiB. Reading the first
absolute extent costs 7.34 vs 0.06 ms for the owner and 6.59 vs 0.12 ms
for saved. The five scrolls cost 3.61 vs 8.27 and 3.78 vs 17.67 ms.
We pay for the extent when requested.

Of 299 ms inside the owner's first 100 source calls, about 202 ms
was in the service. `long-pilot1/` flagged copies and validation.
`reply-design1/` stopped at a broken cache variant. `reply-design2/`
rotates eleven approaches three times on this same fixture. The
unchanged load took 328 ms. Freezing the freshly decoded private page
in place took 289. Bypassing redundant parsing and using structured
clone took 233, a JSON round trip 202 and a direct copy of validated
values 168. Sharing an immutable reply took 162 but denied the surface
caller an editable copy. JSON serialization also loses negative zero.
Only the disposable timing probes assume the whole source is trusted.

`570dd3d` detaches the artifact and request references, freezes the
runtime's own result and recognizes just that exact publication by weak
identity. The bound source validates metadata and copies the already
validated entries. Adapters returning other objects, even frozen
lookalikes, still face the full schema. Saved views also detach the
artifact before returning a page, including before their first snapshot.
Tests cover mutable nested values, negative zero, special keys, invalid
numbers and edits to both sources.

`reply-pairs1/` compares five fresh owning hosts per side against
`125a79a`. First load 308→186 ms, 1.57× (1.43–1.72). First display
338→217 ms, 1.48× (1.34–1.62). Second display 230→122 ms, 1.80×
(1.59–2.22). Whole process 1505→1341 ms, 1.10× (1.08–1.22), CPU
1968→1777 ms and peak 249→252 MiB. Use `PRIOR=125a79a bash "$R/lab/long2.sh" new-tag 5 owner-10000`
and `python3 -I "$R/lab/long-stats.py" new-tag` for this comparison.

### Decoding the overlap between pages

Most chunks hold 128 entries but logical pages contain 100. Adjacent
pages often read the same chunk. Rehashing is necessary to detect an
edit between calls. Decoding every other entry again is avoidable.
Keep one bounded set of links per verifier. Record whether every
entry in a chunk passed the JSON check without normalization. The
digest, interpretation, header identity and entry count must match
after a fresh read. Otherwise validate the entire chunk. Retain no
extra transcript content. The four-row test crosses two chunks,
counts two reads and four parses and rejects changes to either file.

- `chunk-design1/` rotates ten strategies three times on the same
  10k-entry owning runtime. First load took 177 ms. Assuming all
  rows already validated took 133 ms, rechecking every selected
  value took 143 and parsing a combined array took 140. Reading the
  overlapping files concurrently took 136 with selected rows. Removing
  the consumer's second hash of each disk read as well gave 128. Keep
  the integrity check for arbitrary ports. These are lower-work
  experiments on known input, not production measurements.
- `reply-design2/` also tried retaining all parsed entries, 129 ms,
  and writing 100 records per chunk, 134 ms. Neither includes the
  cost of filling a long-lived cache or writing more files. Avoid
  those changes to the memory and storage model.
- `chunk-pairs1/` compares `570dd3d` against `dd3490e`, five pairs.
  First display fell from 198 to 178 ms on the owner and 189 to 147
  saved. Second display fell from 116 to 87 and 109 to 69. Whole
  process ratios were 1.03× (0.98–1.10) and 1.06× (1.00–1.17).
  A directory size check overlapped the later saved runs. Use the
  independent runs below for the overall result.

`long-pairs2/results.txt` compares `4f0109f` with `dd3490e`. Use
`bash "$R/lab/long2.sh" new-tag 7 owner-10000 saved-10000`.
Seven pairs per host. Each display includes loading and composing
the full conversation's last screen. Unchanged read is just
`loadConversation`. Its subsequent composition took 264→0.44 ms
on the owner and 252→0.39 ms saved. Adding those two phases within
each trial gives 729→15 ms for a full unchanged refresh on the owner,
46.54× (40.84–59.18), and 578→9.54 ms saved, 61.20× (57.61–66.99).

| Host and boundary    | Base ms | Candidate ms | Paired speedup (range) |
| -------------------- | ------: | -----------: | ---------------------: |
| Owner first display  |     883 |          158 |      5.37× (4.61–6.92) |
| Owner second router  |     727 |           82 |     8.87× (8.21–10.76) |
| Owner unchanged read |     466 |         14.6 |   31.19× (26.68–40.39) |
| Owner process        |    4108 |         1063 |      3.72× (3.33–4.02) |
| Saved first display  |     695 |          138 |      5.01× (4.29–5.57) |
| Saved second router  |     604 |           58 |     9.72× (9.17–11.24) |
| Saved unchanged read |     327 |          9.2 |   36.29× (34.71–39.93) |
| Saved process        |    3344 |          978 |      3.43× (3.36–3.60) |

CPU 5014→1406 ms and 4100→1291, peak 364→245 and 350→244 MiB.
First exact height cost 0.04→6.02 and 0.07→4.60 ms, included in
the process totals. First load alone still took 134 and 110 ms.
A 10× first display would need to beat even those numbers including
composition. The current protocol verifies the entire chain and returns
all 100 editable pages before replacing the previous view.

## Comparing behavior with the base

The local harness in `cross-verified2/` uses the base's scripted backend,
workspace, caller and nested grants in both trees. It writes stores on
tmpfs and archives them in `stores.tar.gz`. These are correctness
checks with no timing claims. The two implementations get the same
commands, seeded graphs, backend responses and fault points. Replay a
case by passing its name from `diff.txt` to
`bash "$R/lab/cross-run.sh" new-tag dag-3-16` in this checkout.

- `cross-pilot1/` caught two harness assumptions. A settled result
  can precede the end of workspace release. Check both. An uncertain
  close retains ownership. Check that a live claim blocks reconciliation.
  Let the failed process exit, confirm the stale claim still blocks a new
  open and reconcile from a fresh process using
  the exact retained identity. Compare the archived claim and all
  recovered states. `cross-pilot2/` waited for a legacy capture that
  ordinary new assignments never request. Use a checkpoint barrier
  for these, keeping legacy capture coverage in the execution suite.
- `cross-pilot3/` separates controlled releases from races.
  `cross-verified1/` misread four hyphenated fault names. The assertion
  that every intended fault fires caught all four. After correcting
  argument parsing, all 43 cases in `cross-verified2/` passed. Per tree,
  235 command replies, 278 accepted assignments, 257 actual launches,
  264 results, 5568 committed revisions. The 14 storage-only cases
  exercise admission and cancellation with execution disabled. Five
  unacknowledged complete journal frames survived those faults and
  returned the exact receipt on retry. None was visible before failure.
- Exercise ten DAGs through 29 initial vertices, repeated source
  observations, simultaneous controls, pinned dependencies, active
  and queued messages, retries including after reopen, and continuation.
  Include parent capacity blocking, descendant cancellation and denied
  sibling access. Interrupt during prepare, launch, enrollment, execution,
  checkpoint, stop and release. Fail before and after artifact write,
  sync, publish and directory sync, and journal write and both syncs.
- Check each visible event against the original frame, digest and revision,
  including replay and an additional subscriber with pending promises.
  Compare live and saved state, history, messages and exact result queries.
  Normalize temporary store names and owner epochs and recompute the
  corresponding names of content-addressed artifacts after verifying the
  originals. Compare grants, messages, outcomes, usage, effects, release,
  resource ownership, state and receipts. All 33 serial cases matched
  in order.
- Across ten concurrent cases compare the command stream and each
  assignment's event order. Retain the original global order too. Verify
  wait ordering against the initial target order and later settlements.
  At each reservation independently scan every pending assignment
  for sequence, capacity, cancellation, worker FIFO and released edges.
  The four controlled releases and two parallel nested cases gave the
  same reservation order. All four simultaneous release cases gave
  different orders for independent work. For example, in `cross-pilot1/`
  the base reserved a follow-up at revision 166 with the last diamond
  prerequisite outstanding until 169. In the candidate the last
  prerequisite settled at 166, so the older diamond took the next slot.
  Each selected the earliest eligible assignment in its actual state.

## Control traffic and the remaining launch delay

Check what happens while a coordinator types, stops a queue or asks a
parent to wait. Keep each scripted workload local. The variants below
use disposable source trees. The main comparison remains `4f0109f`
against the real implementation. Measure incremental wins against
`8f88012` as well.

- [x] Open a Pi address menu with 8, 1024 and 4096 queued workers.
      Narrow four times including the initial `@`. Repeat with a commit
      between keystrokes. Use the installed Pi completion provider, real
      definition discovery and a second assignment behind the last
      worker. Complete the address, send the message and retry it. Require
      identical suggestions, selection, task, receipt and one discovery.
      Expect more than 10× at 1024 by replacing one full assignment scan
      per suggestion with one pass per run. Compare direct single-task
      lookup, a per-menu map, the live scheduling lists and reuse of
      labels on proven frozen snapshots or rows. Reject stale labels,
      especially on a mutable adapter or after ASCII mode changes.
- [x] Hold the only slot and measure 48 sends and exact retries, both
      active and queued. Measure follow-ups and individual additions
      separately. Try skipping irrelevant effect checks and updating
      individual receipts and inputs through the existing projection
      writer. Require receipt identity, exact numeric and special key
      ordering, detached snapshots and the same delivery evidence.
- [x] Cancel the queue with and without concurrent retries. Compare
      publication under the command queue, independent publication
      followed by a new turn, and sharing the observation writer.
      Predict at least 2× lower time from receipt to last result with
      groups of 8–16. Protect the active stop, first result and p95
      controls. Keep every artifact sync, notification and revision,
      including zero usage for assignments that never ran.
- [x] A parent in the only slot asks for the whole child team, the next
      completion and the last child. Compare a chain, independent work,
      a shared predecessor and a final dependency on the running parent.
      Repeated traversal can take quadratic time even with one edge per
      child. Compare one visited set, a single backward walk and the
      reverse index. Seek at least 10× faster waits on a 1024-child chain.
      Check status, exact retry, authority, last-child blocking, close
      and reopen. Separately measure the cost of unrelated workers.
- [x] Replay the original groups for 8, 64 and 1000 assignments. Isolate
      copying and validation from file and directory waits. Compare
      validation once inside a private ownership boundary, changing
      the store reply, a specialized copier and preparing a full
      record before chaining. Keep the exact bytes, every event and
      the final projection. A CPU saving alone does not justify a new
      trusted path. Require 10% on a relevant production boundary.
- [x] Widen reservations after observed progress or low queue delay.
      Compare reserving in an existing observation group. Trace the
      same worker from queue selection through workspace, enrollment,
      instructions, tool and session setup, prompt, input consumption
      and ordinary provider work. Count tool launches and time blocked
      on process startup. Protect the first worker, first settlement,
      cancellation, loop p99, configured capacity and cleanup.

`control-dry1/` through `control-dry3/` and `blocked-valid1/` through
`blocked-valid2/` check the small cases. Use `control-spec1/direct.txt`
for the seven named tests on the prototype. The first sandboxed runner
only reported three test files. The direct run exercised the actual
assertions. Pausing artifact publication allowed an exact retry while
a journal sync held back all results. Interruptions at artifact sync,
the second journal write and journal directory sync retained 0, 2 and 4
frames respectively, with no premature observation or lost claim.
`transfer-dry1/` checked seven in-memory pipelines on the same eight
workers. `start-valid1/` found an ambiguous marker in the launch probe.
`start-valid2/` narrows it to selection and checks three alternatives
against six cancellation, durability, steering and capacity tests each.
These are correctness checks only.

### From a busy slot through 128 isolated plans

Run `node --expose-gc --import ./engine/typescript.mjs bench/worktree-team.ts NEW_DIRECTORY 128 cancel committed`
on both revisions. `team-pairs128/table.txt` compares five alternating
pairs of `4f0109f` and `dd3490e`. Each process creates a fresh 201-file
repository and opens the host. One scripted request occupies the sole
slot while the coordinator adds 128 worktree assignments, repeats the
command, adds one more, checks the plans, cancels and waits. The outer
timer also includes startup, close, preserving the user's edit and index,
and inspecting the journal. Times in ms are medians and full ranges.
The last column uses ratios within pairs.

| Boundary                         | Before                    | After               | Paired speedup              |
| -------------------------------- | ------------------------- | ------------------- | --------------------------- |
| Team receipt                     | 481,066 (436,502–517,326) | 1,190 (1,046–1,332) | **420.64×** (327.80–460.11) |
| Later single plan                | 3,818 (2,988–5,916)       | 500 (497–629)       | 6.86× (5.83–11.91)          |
| Cancel command                   | 27.6 (17.7–30.6)          | 14.4 (12.9–18.7)    | 1.52× (1.23–2.37)           |
| After cancel through settlements | 754 (569–1,773)           | 639 (542–1,029)     | 1.27× (0.68–1.72)           |
| Whole process                    | 491,351 (445,916–527,208) | 3,731 (3,027–4,388) | **132.61×** (106.23–162.30) |

Median CPU including children fell from 397.3 to 3.46 seconds, sampled
peak RSS from 453 to 376 MiB and peak descriptors from 117 to 108.
The team used one common base artifact in place of 128. All 129 isolated
destinations were distinct. Retained files fell from 54.04 to 1.52 MB.
All ten runs finished at revision 158 with one provider call, an exact
retry, confirmed cleanup and no sampled child surviving exit. One
settlement interval rose from 621 to 919 ms. Only the slot holder
reached the model. This measures issuing and withdrawing a large team
on a fixed checkout. Per-worker preparation, edits and capture would
add work if the team ran.

These are local observations with a warm OS cache and a separate Node
compile cache per revision. No other timed cohort ran alongside them.
Low-priority correctness probes, including a differential run on tmpfs,
overlapped parts of this long batch. A search traversed the results
directory for about 15 seconds during the fourth baseline. Check the
result again with the final cancellation implementation.

### Addressing one worker in a large team

`bench/mentions.ts` runs Pi's completion provider with real agent
discovery and a scripted resolver. A second assignment waits behind
the selected worker. The requested prefixes are `@`, `@w`, `@worker-`
and the full address. The sequence sums the four actual calls in one
process. Wall time also includes startup, durable creation, a follow-up,
the checks, applying the completion, sending a message, exact retry
and close. The updates cases commit three additional sends between
keystrokes. No backend starts. Suggestions and receipts have to match
and discovery must run once.

The menu asked for the same run's open assignments once per name.
`traffic-a-menu/` compares three rotations at 1,024 workers. The
sequence took 612 ms, then 103 with one map, 85 with the scheduling
lists and 70 with frozen row labels. On unrelated commits, retaining
labels by snapshot took 103 vs 83 by row (`traffic-a-updates/`).
Avoid an extra persistent worker index. `a92ff3a` uses one selection
per visible run and shares the send rule for active and queued work.
Only an unchanged assignment, worker and ASCII setting on a proven
frozen publication permit label reuse. A mutable adapter gets no reuse.

`traffic-b-menu/` isolates width measurement. After sanitizing a
one-line preview, skip segmentation when even double-width text
fits. With scheduling lists alone this cut 99 ms to 52. A tighter
per-character bound took 57. No gain on long tasks (`traffic-b-busy/`).
`preview-proof1/` compares 100,000 generated cases per runtime with
Pi's own truncation after sanitizing, including controls, credentials,
combining marks, double-width text, standalone surrogates and ASCII
mode. All four digests match on Node 22.19, 24.19, 26.14 and Bun 1.4.5.

`traffic-c-menu/` compares `4f0109f` and `82127dd` in five alternating
fresh pairs per size. Use `traffic-c-updates/` for intervening commits
and `traffic-c-busy/` for those commits with longer tasks. The long
variant uses the same change to both copies of the probe. Each side
has its own compile cache, initially empty. The first process pays
for filling it. Times are medians in ms, gain is the median of paired
ratios with its full range. CPU and sampled peak RSS cover the process.

| Workers and edits             | Four calls before → after |           Paired gain | Whole wall before → after |   Paired wall gain |           CPU |  Peak MiB |
| ----------------------------- | ------------------------: | --------------------: | ------------------------: | -----------------: | ------------: | --------: |
| 8                             |               40.0 → 19.3 |     1.97× (1.75–2.15) |                 789 → 675 |  1.12× (1.06–1.26) |    1059 → 835 | 189 → 163 |
| 1,024                         |                696 → 53.4 |  12.64× (11.42–15.94) |               2114 → 1166 |  1.85× (1.58–2.04) |   2678 → 1643 | 270 → 239 |
| 1,024, updates                |                685 → 59.7 |  11.48× (10.65–14.17) |               2203 → 1085 |  1.95× (1.64–2.12) |   2779 → 1525 | 276 → 237 |
| 1,024, updates and long tasks |                787 → 92.6 |     8.22× (7.83–9.00) |               2418 → 1280 |  1.90× (1.65–2.21) |   2789 → 1591 | 282 → 243 |
| 4,096                         |              12,147 → 159 | 73.92× (53.14–102.12) |             18,335 → 2194 | 8.68× (5.01–11.43) | 19,777 → 2722 | 470 → 345 |

At 4,096 the first menu still took 130 ms, down from 4098.
Narrowing it took 3926 → 10.18 and 4071 → 10.00 ms (386× and
406× paired). The first call includes discovery, an initial snapshot
and every description. Pi requests the complete list. A windowed
consumer could avoid creating descriptions it never displays but
would require a new host contract. At 1,024 the quiet close regressed
from 47 to 70 ms (0.66×, 0.54–0.83). At 4,096 it took 170 vs 161 ms.
Keep teardown in the wall totals and isolate checkpoint costs below.
Run `bash "$R/lab/traffic-c.sh" NEW_NAME menu` to repeat all three
comparisons with the current sources.

### Finding pending work among older revisions

`traffic-a-old/` tries a set of worker names with a history scan,
then reuses the queue and occupied indexes. At 100k revisions the
median next-target capture took 6.58 ms before either change, 0.202
with the scan and 0.174 with the indexes. Three rotations favored
the scan for the whole command loop (135 vs 155 ms), but the index
also cut run-wide control planning from 0.065 to 0.029 ms and bounds
work when almost all assignments have finished. An extra special case
for one cancelled row in the lifecycle reducer saved only 7 ms in the
loop. Leave it out. `91fe609` also skips enumerating all workers for
an unrestricted next wait. Explicit refs still have to exist and
queued and occupied work returns in acceptance order. Cancellation
can still target unconfirmed cleanup, including through a settled
ancestor whose exact assignment matters.

`traffic-c-history/` compares `8f88012` with `82127dd` on private copies
of the same 1k and 100k mixed journals. Verify their source checksums
before copying. Run four follow-ups on 10 or 1,000 old workers. For
25 rounds capture all pending targets and a subset in reverse order,
send a message, cancel a finished worker and check exact retries.
Finish with assignment, worker and run controls, close, reopen and
compare state. A pre-aborted wait times capture and validation alone.
The digest list checks every selection, receipt and the reopened state.

| Boundary in five fresh pairs | Before ms | After ms |    Paired gain (range) |
| ---------------------------- | --------: | -------: | ---------------------: |
| 1k, next selection           |     0.061 |    0.049 |      1.21× (1.03–1.43) |
| 1k, command loop             |       120 |      110 |      1.08× (0.70–1.16) |
| 1k, process                  |       490 |      462 |      1.03× (0.91–1.10) |
| 100k, next selection         |     7.112 |    0.057 | 130.44× (94.57–143.90) |
| 100k, p95 of next selection  |     9.209 |    0.144 |   64.64× (36.78–73.90) |
| 100k, send                   |     2.737 |    1.855 |      1.54× (1.37–1.82) |
| 100k, cancel finished worker |     2.463 |    1.608 |      1.57× (1.28–1.69) |
| 100k, command loop           |       331 |      114 |      2.84× (2.59–3.05) |
| 100k, process                |      6797 |     8041 |      1.03× (0.82–1.11) |

Separate medians put the candidate's 100k process time 18% higher.
The five actual pairs were 6797/6117, 6058/5673, 6621/8041,
8031/8077 and 9172/8943 ms. No defensible process gain. First open
was slower in all five pairs (0.95×, 0.71–0.97). Recheck admission
replay separately. Whole CPU at 1k was 621 → 601 ms, sampled peak
102 → 102 MiB. At 100k CPU was 9086 → 10460 ms, peak 507 → 523 MiB.
Settled heaps both measured 191 MiB. `lab/traffic-c.sh NEW_NAME history`
replays these fixtures against the intermediate revision.

### Next checks on bursts and pauses

- [x] Compare full validation at the journal with parsing the transition
      once and accepting only its privately tracked, deeply frozen identity.
      Separately try validating a complete upcoming record except for the
      preceding digest, then assigning that digest in the writer. Check
      every old receipt, reference, duplicate and malformed record as before.
      Compare first admission on 8, 1,024 and 4,096 workers and control
      traffic with identical journal and checkpoint bytes. Require at least
      10% less elapsed time on a real operation. Charge startup and close.
- [x] Stop 1,000 queued workers and retry after every twentieth settlement.
      This complements the original 5 ms timer and fixed count, which hit
      different parts of the run as throughput changed. Match checkpoint
      revisions to individual stalls. Compare the single-pass first
      checkpoint, sliced validation, capture in the store turn and reuse of
      immutable replies. Aim for sub-100 ms control tails. Retain every sync,
      fence, exact retry, checkpoint opportunity and resource check.

### When the only running parent asks its children to finish

`traffic-a-blocked/` uses three rotations of temporary code on a
1,024-child chain. Changing worker membership to a set alone left
the first wait at 163 ms. Collecting every dependency before a single
search took 19.3. Sharing the visited set as each root is tested took
18.7. Selecting only the detached response inside the serialized turn
reduced this to 2.59. A reverse traversal from the parent took 2.08
with the same selective read. It risks visiting every dependent of the
parent even for a single, unrelated target. Keep the forward traversal
and terminate at the first proof of blocking. No search survives a
revision change.

`traffic-c-blocked/` compares `4f0109f` and `82127dd` with five alternating
pairs. Each starts a real runtime and a scripted parent in the only
slot. The parent adds the team, waits once, repeats three times, asks
for next and then for the last child. It checks status, a forbidden
wait, an exact retry and the reason after a coordinator change. The
process also inspects the closed store and reopens it. Each wait
measures time to a definitive blocked response, with no model latency
or child execution. The probe checks ordered targets, matching digests,
exactly one launch, no workspace leaks, no owner after close, no tail
and all assignments after reopen. `lab/traffic-c.sh NEW_NAME blocked`
uses the same scripted test fixture for both copies.

| Children               | First ms, before → after |     First gain (range) |   Repeat ms |  Repeat gain (range) |  Process ms |       CPU ms |  Peak MiB |
| ---------------------- | -----------------------: | ---------------------: | ----------: | -------------------: | ----------: | -----------: | --------: |
| Chain of 128           |              9.19 → 1.30 |      5.94× (5.19–7.87) | 7.62 → 0.30 | 24.94× (21.12–34.32) |   664 → 506 |    934 → 670 | 143 → 120 |
| Chain of 1,024         |               230 → 3.51 |   65.43× (63.20–78.32) |  200 → 1.52 |    136.91× (119–173) | 3302 → 1399 |  4032 → 1985 | 243 → 212 |
| Chain of 2,048         |               692 → 6.50 | 112.22× (90.65–122.28) |  679 → 3.50 |    193.78× (169–223) | 8623 → 2433 | 10019 → 3506 | 331 → 283 |
| 1,024 sharing a chain  |               185 → 3.20 |   56.16× (43.53–61.96) |  156 → 1.39 |     122.38× (63–124) | 3134 → 1399 |  3706 → 2011 | 245 → 213 |
| 512, last needs parent |              61.3 → 2.07 |   29.27× (14.94–39.70) | 67.7 → 0.69 |     100.75× (69–108) |  1606 → 848 |  2059 → 1158 | 218 → 175 |
| 8 plus 1,024 unrelated |              43.1 → 1.76 |   23.98× (21.53–31.63) | 32.0 → 0.54 |       60.01× (45–77) | 2193 → 1232 |  2887 → 1732 | 229 → 197 |

Repeat uses the within-process median. On 2,048 children the whole
process gained 3.53× (3.41–3.78), with 670 ms still spent on admission
and 700 ms on reopen. Selecting only the last child fell from 64.1 to
2.43 ms. The p99 loop interval for the entire run was still 475 ms,
down from 1362. Admission can stall a run even when individual waits
are quick. Investigate validation, journal transfer and snapshots.

### From a cancel command to the last result

One scripted worker holds the only slot. The others never start.
`traffic-a-cancel/` compares three rotations on a 128-deep queue.
Publishing 16 artifacts while holding the runtime turn reduced time
from receipt to settlement from 631 to 157 ms but pushed p95 retries
from 7.3 to 24 ms. Moving publication out of the runtime turn lets
an exact retry finish even while an artifact write is paused. Compare
taking another transaction with joining the normal observation writer.
The latter lets an active stop and queued settlements share a barrier.

`traffic-b-cancel/` used five rotations, `traffic-b-wide/` two.
At 128, a new transaction for eight results took 269 ms, using 16 in
the observation writer took 216 and doubling from two to 16 took 232.
The fixed 16 delayed active stop from 35 to 45 ms. Sizes 2/8 while
busy/alone took 296 ms with a 34 ms stop. Sizes 4/16 took 219 with a
41 ms stop. At 1,000, 4/16 took 1,599 vs 1,955 with a fixed eight.
Try two while live and 16 when alone (`82127dd`). The sole pump owns
the queue and drains all started publications. Each result still has
an independent artifact, sync, revision, zero usage and notification.
The controls and journal accept only after the same durability checks.

`traffic-c-queue/` compares this branch with `8f88012`, five pairs per
case. Ask for the original receipt again every 5 ms after each response,
up to 50 times, or run without retries. Settlement starts at the original
receipt and ends after the wait, ordered result checks and release.
Active stop starts at the command and ends at the backend's stop reply.
Wall includes creation, shutdown, inspection, matching reopened state
and retry after reopening. All cases require one launch and no residual
workspaces or helpers.

| Queued, retries | Settlement ms | Paired gain (range) | Active stop ms | Retry p95 ms |  Process ms |      CPU ms |  Peak MiB |
| --------------- | ------------: | ------------------: | -------------: | -----------: | ----------: | ----------: | --------: |
| 128, yes        |     745 → 257 |   2.85× (2.46–4.07) |    35.8 → 38.2 |  8.18 → 9.15 |  1267 → 822 | 1272 → 1044 | 124 → 124 |
| 1,000, yes      |   5589 → 1690 |   3.46× (2.17–6.11) |      127 → 128 |  14.9 → 15.1 | 7198 → 3182 | 6174 → 4293 | 250 → 249 |
| 1,000, no       |   5032 → 1085 |   4.37× (3.86–7.25) |      109 → 121 |            — | 6698 → 2494 | 4954 → 3449 | 251 → 247 |

`traffic-c-counted/` counts sync hooks separately. Journal syncs fell
from 136 to 18 and 1,008 to 74 on the first and last rows. Artifact
syncs stayed at 131 and 1,003. The middle row has a latency problem.
The median of the worst retry in each process rose from 17.3 to 158 ms.
The original 50 retries finished before settlement 76. The faster version
reached the first checkpoint while retrying. In four runs the worst
retry crossed settlements 233–249. The fifth hit 569 ms at 9–25.
Overall loop p99 rose from 27 to 124 ms. The worst 5 ms timer interval
overlapping cancellation was 129 vs 124 ms. The shorter runs also have
many fewer samples. Keep both metrics and run the matched milestone test.

### Steering live and queued assignments

`traffic-a-steer/` and `traffic-b-steer/` compare copying untouched
tables, updating one entry and retaining batch copies for multi-row
acceptance. `traffic-b-backlog/` isolates the inbox list. For 1,024
messages, point updates and avoiding irrelevant effect checks cut
2787 ms to 2271. Appending in order unless a new key is an array index
cut this to 1973. `3a33bb9` keeps the integer-key fallback. Tests cover
`__proto__`, `constructor`, leading zeros and 32-bit boundaries, retained
revisions, replay and restoring all four edited tables after rejecting
a follow-up. Backends without active steering still reject input after
launch intent.

`traffic-c-steer/` and `traffic-c-active/` compare `8f88012` against
`82127dd` in five alternating pairs per case. Each command includes an
exact retry. Active sends also wait for the backend to observe the
message. The p95 column measures the original command through receipt
only. CPU, peak and process wall include creation, close and inspection.

| Queue and commands     | Command loop ms | Paired gain (range) |      p95 ms |     Wall ms |      CPU ms |  Peak MiB |
| ---------------------- | --------------: | ------------------: | ----------: | ----------: | ----------: | --------: |
| 1,024, 48 active sends |       687 → 524 |   1.18× (1.09–1.44) | 7.33 → 5.11 | 1477 → 1330 | 1595 → 1447 | 175 → 177 |
| 1,024, 48 queued sends |       179 → 114 |   1.70× (1.50–1.84) | 4.61 → 2.60 |   871 → 813 | 1260 → 1217 | 173 → 176 |
| 1,024, 48 follow-ups   |        149 → 93 |   1.62× (1.53–1.69) | 3.66 → 2.18 |   751 → 702 | 1047 → 1023 | 173 → 178 |
| 1,024, 48 additions    |       184 → 130 |   1.45× (1.05–1.56) | 4.39 → 3.08 |   872 → 842 | 1264 → 1196 | 178 → 176 |
| 8, 512 active sends    |     4415 → 4208 |   1.02× (1.00–1.08) | 3.32 → 2.89 | 4779 → 4615 | 3489 → 3369 | 128 → 124 |
| 8, 1,024 queued sends  |     2986 → 2242 |   1.36× (1.20–1.54) | 4.25 → 2.85 | 3432 → 2646 | 3175 → 2284 | 165 → 131 |

At 1,024, p95 through backend observation fell from 16.36 to
13.88 ms. At eight, a single profiled 512-send run regressed from
4073 to 5165 ms (`traffic-b-active/`). Pairs without the profiler show
little change. Test dispatch costs separately. The queued 48-send process
showed loop p99 of 51 vs 158 ms on just 56 vs 45 samples. The largest
timer gap over the command series was 32 vs 32 ms, but the largest
gap overall grew from 147 to 158 ms. Keep measuring admission.
For each `PRIOR` comparison the snapshot script records the base
manifest first, then replaces its `engine/` with the named Git archive.
Use the `prior` file when reconstructing those comparisons.

### Ordering work at dispatch

The existing capacity test failed once in `check/proof2-tests.log`.
Both later workers were reserved in order. A claim read finished
first for the fourth worker. `order1/` was inconclusive because the
previous release could consume the delay. In `order2/` the probe
arms on the third worker's committed intent. A 30 ms delay before
checking ownership at either prepare or launch reversed both builds
in all five attempts per case. Without intervention, the candidate
reversed once in 25 and the original zero times in 25.

`order-proto1/table.txt` compares three rotations with the pending
transition change in every arm. At 64 workers the median ordinary
request p95 was 1892 ms. Rechecking if overtaken cost 1961 ms.
Waiting on all concurrent reads took 2003 ms and coupled errors.
Sharing a check within a turn took 1859 ms and could still race
the next turn. Grouping waiting checks took 1970 ms. In `c8a8ad0`,
each effect checks the current claim in arrival order. Other
commands, workspace work and backend startup remain independent.
P95 was 1839 ms, wall 2851 → 2771 ms, CPU 3487 → 3282 ms, peak
host RSS 250 → 249 MiB and journal syncs 111 → 111. At eight, p95
was 167 → 163 ms and wall 567 → 554 ms. Treat small differences as
noise. All execution and child checks passed.

`order-final/` kept the expected order in 100 ordinary and 12 + 12
delayed runs. In `check/order-red2.log` both new pause tests fail
without the fix. A first fixture could stall the writer by pausing
an unrelated store call (`check/dispatch-debug.log`). The tests now
delay the execution host only. A slow workspace still allows a later
worker through. `check/dispatch1*` covers 253 tests, static checks,
public API and references.

### Sharing the validated transition

`traffic-a-transfer/` replays the same frames and groups through
seven variations, including an ordinary JS copier, in memory.
At 26,001 requests in 5,613 groups, the prior median of five runs
was 1857 ms. Changing only the copier took 1716 ms. Three variations
on validating once took 1132–1219 ms. The first group alone fell
from 206 ms to 92–101 ms. See `traffic-a-audit/` for frame and state
checks. These numbers exclude disk and worker costs.

The live comparisons in `traffic-d-admission/` are three rotations
at 1024 workers. Admission took 371 ms before changes, 341 ms
returning a shared transition, 320 ms also detaching only its
envelope on entry, 246 ms validating it once and 228 ms also using
it directly in the reducer. Preparing the entire record in advance
reached 214 ms, or 266 ms with an extra defensive copy. At 4096
workers the latter two took 563 and 696 ms vs 913 ms in the control
(`traffic-d-large/`). Keep record checks together in the writer.
Moving them earlier would change error ordering on duplicates and
require a second scheme to bind a prepared revision to its digest.

The runtime passes a detached, recursively frozen schema result.
Only object identities in a private weak set qualify. The record
schema still checks revision, request, payload and references.
Untrusted input, old frames and retries retain their isolation.
The store copies mutable artifact lists before queueing or returning.
`rewrite-storage` tests shallow freezes, missing and conflicting
references, receipt mismatch, concurrent mutation and exact retries.

`admit-proof1/` with a subscriber and `admit-proof2/` without compare
`c8a8ad0` and `fd8f2d5`. Fresh Node processes alternate for five
pairs per size on the checkout filesystem. Each creates the team,
updates it while narrowing a Pi menu, sends a message to the final
worker, retries and closes. The subscriber checks six consecutive
frozen events. Menu digests, discovery counts, journal bytes and
checkpoint bytes matched in every case. Use `table.txt` in each
directory and `admit-proof2/ratios`. Times are medians in ms. The
ratio is the median of paired ratios with their full range. Process
measurements include Node startup, commands and close.

| Workers and subscriber |      Create |     Paired create | First commit |     Process |         CPU |  Peak MiB |
| ---------------------- | ----------: | ----------------: | -----------: | ----------: | ----------: | --------: |
| 8, yes                 | 23.6 → 23.8 | 1.00× (0.73–1.08) |  14.8 → 14.7 |   637 → 656 |   766 → 799 | 166 → 166 |
| 1024, yes              |   235 → 171 | 1.46× (1.30–1.52) |    185 → 119 |   927 → 862 | 1297 → 1190 | 231 → 230 |
| 4096, yes              |   793 → 526 | 1.45× (1.34–1.56) |    648 → 380 | 1750 → 1477 | 2473 → 2086 | 358 → 347 |
| 8, no                  | 25.1 → 24.6 | 1.06× (0.94–1.64) |  15.8 → 14.6 |   687 → 756 |   833 → 916 | 167 → 165 |
| 1024, no               |   280 → 186 | 1.47× (1.37–1.63) |    217 → 127 | 1043 → 1009 | 1452 → 1426 | 232 → 232 |
| 4096, no               |   974 → 568 | 1.51× (1.47–1.92) |    816 → 421 | 2054 → 1658 | 2890 → 2374 | 350 → 341 |

The eight-worker process went the other way in 16 more pairs
(`admit-proof3/` with both engine archives). Process 747 → 702 ms,
paired 1.05× (0.97–1.15), create 27.8 → 25.4 ms, CPU 909 → 870 ms,
peak 166 → 166 MiB. No reliable small-run win. At 4096 with a
subscriber, the largest timer gap still reached a median 279 ms,
down from 412. Look at synchronous validation and capture next.

### Retrying during cancellation

In `traffic-d-marks/stops.txt` a subscriber resubmits the same stop
request after every 20 of 1000 queued settlements. Three rotations
gave a median retry of 8.17 ms and a median worst retry of 130 ms.
Serial settlement kept the retries away from checkpoints but took
6233 ms vs 1729 ms. Caching only the last reply cut the median to
0.29 ms but missed older requests. Reusing the frozen status row
took 0.32 ms and worked with intervening commands. In both cases
the worst retry still exceeded 110 ms.

`ccfad6b` reuses the existing snapshot weak map after validating
caller, claim and payload. Receipt queries still check access. Only
committed state can supply an accepted reply. Reopening builds a
separate snapshot. `check/receipt-row1*` includes 254 passing tests
and the API, reference and static checks. `marks-reply/` compares
five alternating fresh-process pairs against `fd8f2d5`. Use
`stops.txt` and `ratios`. Settlement runs from the cancel reply through
the last result. Wall includes opening, launch, checks, shutdown
and reopening. Every run observed all revisions, stopped the only
active backend once, confirmed cleanup, checked the exact ordered
results and verified both state and the reply after reopening.

| Arrival of retries | Settlement ms |    Paired speedup |           Retry median / p95 / worst ms |     Wall ms |      CPU ms |  Peak MiB |
| ------------------ | ------------: | ----------------: | --------------------------------------: | ----------: | ----------: | --------: |
| None               |   1032 → 1060 | 1.01× (0.92–1.02) |                                       — | 2322 → 2386 | 3339 → 3344 | 233 → 231 |
| 50 by timer        |    1538 → 998 | 1.60× (1.43–1.63) |  8.24 / 13.45 / 129 → 1.10 / 6.52 / 116 | 2769 → 2280 | 3846 → 3294 | 234 → 233 |
| 50 by progress     |   1519 → 1030 | 1.48× (1.44–1.51) | 7.01 / 28.97 / 130 → 0.25 / 23.67 / 111 | 2835 → 2314 | 3927 → 3347 | 234 → 233 |

At matched progress, the paired median retry improved 27.1×
(range 26.6–29.4). Three of 50 overlapped checkpoints. The first
checkpoint took 110 ms. This limits the benefit to the worst case.

- [x] Compare deferring checkpoint capture, pre-encoding changed
      rows, building the checkpoint in a single sliced pass and
      reusing validated data. Test 1k and 4096 queued workers.
      Keep the same write order, owner checks, metadata and byte
      format, including unusual property names. Block and fail a
      projection sync at revision 256. Check new writes, successful
      reads, diagnostic delivery, close and recovery.
- [x] Track exactly which tables a publication changes. Compare
      unchanged table identity, retaining fragments, joining a whole
      table, and waiting for its second use. Include first capture,
      all 101 checkpoints, interleaved status and failed staging.
      Verify every immutable revision. Never infer ownership from
      shallow freezing or a stable mutable object address.

### Keeping live snapshots current without rereading every worker

`table-live1/` compares six alternatives for 32 durable commands,
with a bound viewer taking a fresh snapshot after each. At 4096
workers, reusing rows from a validated acceptance and invalidating
only edited tables cut first capture from 50.8 to 8.3 ms in the
capacity case. All 32 later snapshots took 1.37 ms vs 230 ms.
After sends, the inbox really changes. Later snapshots took
65 ms together. Caching by table address alone would give stale
data. Rebuilding with `Object.fromEntries` added work. The
unchanged table tests use identity only within the writer's current
committed projection. Replacements get a new identity. Point edits
invalidate their destination at publication. A detached snapshot
retains its own rows even if a later group fails.

`table-audit1/` replays the 26,001 frames and 101 original checkpoint
positions three times per arm. With sliced encoding, reusing
unchanged tables took 1389 ms vs 1675 ms. Keeping the fragments
also in a table cache took 1435 ms. Coalescing them on the second
visit took 1448 ms, joining every time took 1709 ms and raised
whole-process peak from 319 to 351 MiB. All 639,251,084 bytes
matched by SHA-256. Keep one copy of each validated row.

`3ab9266` checks every committed revision of a generated history
against the pure reducer. It checks uncommitted groups, earlier
snapshots, nested edits, capacity changes and follow-ups.
`check/tables1.log` caught another meaning of `receipt`, the
artifact for an undelivered input. Reuse command receipts only with
a request identity and an exact reference match. `check/tables2*`
passed 254 tests, static checks, public API and references.

`table-pairs1/table.txt` compares `ccfad6b` with this change.
Five fresh-process pairs per cell. The loop includes each of 48
durable commands and a synchronous live snapshot taken immediately
afterward. Mixed cycles through a send, two capacity changes and
a follow-up, alternating message and control. The reads column
sums only those 48 captures in each run. Compare the first capture
separately. Retained snapshot, journal and final checkpoint hashes
matched. Wall includes startup, opening, admission, proof checks
and close. Time in ms, median paired ratios with extremes.

| Workers, commands | First capture |       Reads |      Paired reads |      Loop |       Paired loop |        Wall |         CPU |  Peak MiB |
| ----------------- | ------------: | ----------: | ----------------: | --------: | ----------------: | ----------: | ----------: | --------: |
| 8 mixed           |   0.76 → 0.67 | 2.92 → 2.25 | 1.31× (1.20–1.68) | 112 → 110 | 1.12× (0.87–1.42) |   743 → 731 |   916 → 905 | 161 → 161 |
| 1024 mixed        |   13.4 → 2.33 |     78 → 23 | 3.51× (3.19–3.67) | 195 → 135 | 1.44× (1.38–1.49) | 1112 → 1060 | 1434 → 1333 | 233 → 230 |
| 4096 mixed        |   62.7 → 9.14 |    365 → 93 | 3.72× (3.42–4.72) | 537 → 215 | 2.37× (2.01–3.46) | 2620 → 2154 | 3270 → 2854 | 395 → 392 |
| 4096 capacity     |   50.0 → 8.42 |  332 → 1.85 |    178× (156–231) | 436 → 101 | 4.75× (1.69–4.93) | 2292 → 1965 | 2965 → 2613 | 405 → 380 |
| 4096 sends        |   54.7 → 8.13 |    336 → 98 | 3.46× (3.33–3.57) | 492 → 240 | 2.01× (1.86–2.26) | 2418 → 1988 | 3017 → 2616 | 396 → 391 |
| 4096 follow-ups   |   53.1 → 7.63 |   329 → 248 | 1.30× (1.22–1.51) | 468 → 385 | 1.17× (0.63–1.33) | 2284 → 2202 | 2967 → 2718 | 405 → 389 |

Capacity touches none of the large worker, assignment, latest or
inbox tables. A follow-up changes three. A durable command took
167.5 ms in the fifth capacity trial. Its slowest capture took
0.15 ms. Keep that trial. The command cost still dominates that
loop after removing the extra scans.

### Reserving sooner vs starting sooner

`traffic-a-start/` and `traffic-b-start/` add per-worker timestamps,
queue intervals, child starts and end-of-stream markers to the Node
fan-out cell. The first summary mishandled an absent dependency
sample. Use the corrected `start-table.py`. In `traffic-b-start/`
each alternative gets one diagnostic run. Starting with four then
adding one reservation per five active workers up to twelve cut
the p95 worker's wait for selection from 1288 to 246 ms. Its
workspace interval grew from 357 to 722 ms, and the interval from
setup to the first request grew from 263 to 754 ms. P95 fell from
1984 to 1790 ms, wall from 3109 to 2969 ms. First request rose
from 218 to 277 ms and loop p99 from 56 to 71 ms. Waiting for a
handle, backend invocation or a prepared workspace gave 2035–2267
ms p95. Adjusting width by turn time took 2353 ms. Joining an
observation group took 2175 ms and complicates re-planning on a
split. Keep the existing width for now.

`lab/provider-stats.py` matches each provider request by session and
timestamp inside exactly one stream. All 64 workers called three
times. In the control, the worker at p95 of first request settled
3049 ms after the call. Its provider intervals occupied 125 ms and
2925 ms fell outside them. Across the run the union of all 192
provider intervals lasted 1465 ms, including time a provider timer
waited for the event loop. This overlaps work by other assignments.

`traffic-b-rg/` isolates the installed SDK's search path in a
disposable agent directory. Before the worker at p95 reached its
first request, earlier workers had run 110, 110 and 111 synchronous
`rg --version` checks. They occupied 510, 465 and 443 ms. The SDK
uses an existing local tool directly. A lab-only link to the same
executable kept all 128 searches and removed 128 probes. In three
pairs, medians for 64 workers were 2244 → 1633 ms p95 and
3319 → 2486 ms wall. At eight only one probe preceded p95, which
rose from 188 to 201 ms. This experiment changes the environment.
Exclude it from production gains. The installed grep operations
can replace directory tests or context reads. Neither replaces tool
resolution. Keep the user's agent directory, PATH and SDK intact.

### Splitting checkpoint work without moving the journal barrier

In `traffic-d-marks/`, slicing validation by itself reduced the worst
timer gap during settlement from 112 to 45 ms against receipt reuse.
It barely changed the worst retry, 118 → 117 ms. Giving back the
runtime turn and validating in slices reduced it to 39 ms. Making
every projection a single full copy took 56 ms but raised p95 from
31 to 43 ms. Making only the first one a full copy moved the cost to
later projections. The runtime must still track the work on close.

`freeze-candidates/` tests 13 variants, three rotations per variant.
A store turn alone took 94 ms at worst for a retry, an extra pass
to prime changed rows took 42 ms and sliced assembly 43 ms. Reusing
validated frozen worker, assignment, message and receipt rows cut
the last figure to 31–35 ms. `freeze-wide/` repeats seven variants
at 4096 queued workers with 204 retries. Single-pass assembly with
frozen rows brought the worst retry from 265 to 34–38 ms. Batches
of 16 with a 2 ms target reached 29 ms but wall rose from 8664 to
9283 ms. Retain 64 rows per schema call and yield after 5 ms of
work. One large row can take longer. Skipping the row schema for
accepted workers shortened the first projection from 182 to 139 ms
but did little for timer or retry tails. Keep full schema checks.

The candidate captures a committed immutable revision and queues
its checkpoint in the existing store writer before returning. A
retry can now use the durable state as soon as the journal sync and
publication finish. The next journal or artifact write waits for
the checkpoint, including file and directory sync. A forced final
capture and owner release also wait. Raw store input still detaches
synchronously. A lost claim during encoding blocks replacement.
The fault tests hold projection sync at 256, fail it, exercise reads,
retry, follow-on writes, diagnostics and close, and check the saved
revision at 257. A separate test forces yields across batches with
numeric keys, a shared row, Unicode, `constructor` and `__proto__`.

`marks-sliced1/` tested the first version against `3ab9266`,
five pairs. A retry every 20 settlements gave 50 samples at 1k
and 204 at 4096. Median worst-case time fell from 93 to 30 ms
and 238 to 34 ms respectively. The encoder had a cost.
`table-checkpoints/` replayed 26,001 frames with 101 captures in
six pairs. Combined copy, validation and assembly time rose from
1461 to 1519 ms. Peak RSS rose from 289 to 312 MiB.

`encode-round1/` compares 12 ways to assemble the same bytes.
Combining rows in blocks took 148 ms in assembly but peak RSS
rose to 352 MiB. Storing a comma with each cached entry and
appending directly to a flat list required less memory.
`encode-round2/` compares three designs over six rotations.
Synchronous encoding took 1302 ms and 287 MiB, sliced 1355 ms
and 324 MiB, and sliced with flat assembly 1264 ms and 305 MiB.
Keep the last one.

`cooperative-live-audit/` checked all 639,251,084 bytes from
`b828251` against independent encodings of those revisions.
`cooperative-live-trace/` alternates `3ab9266` and `b828251`
six times. Total replay including the captures took 2754 → 2776
ms, CPU 3289 → 3299 ms and peak RSS 289 → 309 MiB. Capture work
was 1601 → 1630 ms. Treat this as a latency tradeoff.

`cooperative-live-stops/` repeats the live test five times per
side. The last column gives the paired baseline/candidate ratio
for the worst retry per run and the full range. Times are ms.

| Queued and retry schedule  | p95       | Worst    | Max timer gap | Settlement  | Total wall  | Worst ratio       |
| -------------------------- | --------- | -------- | ------------- | ----------- | ----------- | ----------------- |
| 1k, none                   | —         | —        | 108 → 40      | 1214 → 1173 | 2742 → 2732 | —                 |
| 1k, 5 ms after each reply  | 6.4 → 8.3 | 117 → 37 | 104 → 42      | 1112 → 1218 | 2682 → 2811 | 2.91× (2.76–3.66) |
| 1k, every 20 settlements   | 28 → 17   | 115 → 33 | 106 → 34      | 1181 → 1293 | 2778 → 2905 | 3.50× (2.64–4.18) |
| 4096, every 20 settlements | 44 → 19   | 256 → 32 | 236 → 98      | 4989 → 4468 | 9819 → 9590 | 7.50× (5.53–9.83) |

The extra scheduling helps the worst stalls. It can slow median
requests and settlement. Paired wall ratios ranged from 0.87 to
1.04 with timed retries and 0.93 to 1.28 at 4096 with matched
progress. Peak RSS at 4096 was 557 → 559 MiB. Neither schedule
suggests a reliable throughput gain.

### Bound runtime reads after real commands

`cooperative-live-live/` compares the original base with `b828251`,
five alternating pairs on disk. A bound coordinator source subscribes
to the run. It issues 48 commands one at a time and takes a fresh
snapshot after each. Mixed repeats send, capacity, follow-up and
capacity. The probe keeps earlier snapshots, checks the final one
against status and closes. `cooperative-live/refresh.log` checks
retained digests, journal bytes, final checkpoints and cleanup across
all 60 processes. There is no execution backend in this test.

| Workers and edits | First read, ms | 48 commands and reads, ms | Paired loop ratio (range) | Whole process, ms | Process CPU, ms | Peak MiB  |
| ----------------- | -------------- | ------------------------- | ------------------------- | ----------------- | --------------- | --------- |
| 8 mixed           | 0.69 → 0.65    | 131 → 101                 | 1.29× (1.14–1.78)         | 878 → 797         | 1176 → 1030     | 189 → 161 |
| 1024 mixed        | 34.6 → 2.85    | 1083 → 112                | 9.68× (8.14–10.66)        | 2478 → 1086       | 3156 → 1422     | 287 → 230 |
| 4096 mixed        | 111 → 9.31     | 5839 → 288                | 23.81× (20.29–36.18)      | 12198 → 2589      | 14607 → 3303    | 888 → 392 |
| 4096 send         | 113 → 9.97     | 5292 → 271                | 21.39× (19.45–23.55)      | 11267 → 2379      | 14174 → 3223    | 912 → 392 |
| 4096 follow-up    | 105 → 8.57     | 5374 → 407                | 13.24× (12.03–13.77)      | 11310 → 2487      | 14893 → 3265    | 909 → 389 |
| 4096 capacity     | 128 → 9.30     | 5313 → 113                | 50.79× (11.01–55.80)      | 11140 → 2520      | 14048 → 3224    | 858 → 379 |

The 4096 mixed process improved 4.57× (4.10–6.81). Its 48
snapshot calls alone took 5155 → 119 ms. Capacity changes
invalidate few tables. All 48 reads after capacity changes took
4957 → 2.37 ms, a paired 2110× (1129–2618) for this component.
The commands, first read and final store checks account for most
of the remaining elapsed time. The burst experiment below tests
the other end of the same interface.

### Overlapping inputs

- [x] Group only existing adjacent steering requests. Compare
      4, 16 and 32 per barrier with independent and combined owner
      reads. Predict at least 3× lower p95 reply latency for a burst
      of 128 small sends. Preserve the time to a lone reply and
      bound the delay a large payload can impose on an earlier one.
- [x] Test overlapping delivery against a paused backend, control
      traffic, exact retries, access failures, mixed follow-ups and
      partial journal writes. Require distinct intents and exact
      consumption evidence even across recovery. Preserve prompt
      cancellation and let other workers progress independently.

`steer-fix1/` ran 120 messages, eight at a time. Of 121 scans of
pending inputs, 106 returned no work. Coalescing only until selection
took 15 scans and 1246 owner reads vs 1352 with the same 255 appends.
In `steer-scan1/` that change moved the 256-input loop from 1935 to
2141 ms sequentially, 1832 to 1573 ms at width eight and 1545 to
1800 ms at width 128. Publishing intents through an observation plan
or skipping an unchanged inbox did little better. Three rotations
per cell. A lower scan count alone did not justify the change.

A blocked first input exposed a correctness problem. On `4f0109f`,
`b828251` and the initial draft, a second transaction could dispatch
the third message before the second. Cancelling during that pause also
allowed both later calls through. See `check/overlap-{original,pre-group,draft}.log`.
`b20807c` keeps one sender per active assignment. Commits during a
delivery wake that sender. They do not start another one. Cancellation
does not wait for the backend input call. The sender stops issuing
calls and records undelivered evidence for committed intents it did
not dispatch. Reopening distinguishes the handled input, a retained
intent returned to recorded state and a third input never attempted.
`check/fifo1-tests.log` exercises 260 tests.

`steer-sets2/` compares three rotations of 128 small inputs for one
live worker with eight others queued. The scripted backend checkpoints
each input. Each caller retries with the same ID after consumption.
The loop includes those retries. Reopen and compare state afterwards.
Times below are ms. The first row keeps the sender fix.

| Inputs per journal barrier | First reply | Reply p95 | Through consumption p95 | Loop | Process wall | Peak MiB |
| -------------------------- | ----------- | --------- | ----------------------- | ---- | ------------ | -------- |
| 1                          | 4.7         | 244       | 813                     | 853  | 1314         | 129      |
| 4                          | 7.0         | 94        | 682                     | 710  | 1194         | 129      |
| 16                         | 10.8        | 53        | 627                     | 656  | 1124         | 129      |
| 32                         | 14.2        | 43        | 645                     | 674  | 1115         | 127      |
| 16, serial owner checks    | 10.2        | 57        | 1000                    | 1119 | 1649         | 126      |
| 16, one owner read         | 10.5        | 46        | 642                     | 673  | 1119         | 126      |

Keep an independent owner read for each caller, drain all of them
and leave the store checks intact. Doubling the group from 16 to 32
cost another 3 ms on the first caller and barely changed wall time.
At width eight, groups of 16 gave a p95 of 11.4 vs 19.0 ms and
through consumption 46.8 vs 59.0 ms.

`many-payload1/` and `many-sets1/` use the bound source, eight
queued workers and alternating explicit steer and send commands.
Every caller specifies the expected revision. The test checks all
replies, events, snapshots, journal and checkpoint bytes, and reopens
the run. Three rotations in the second test compare six designs.
With 128 small overlapping sends the first reply took 8.7 ms alone
at the head of a serial queue, 18.0 ms grouped and 8.1 ms alone
followed by bounded groups. Corresponding p95s were 255, 61 and
67 ms. At width eight the last design cut the 128-input loop from
228 to 98 ms. Straight grouping took 69 ms.

With 16 messages of 256 KiB per burst, grouping all of them at
once raised first reply p95 from 20.5 to 68.5 ms and p99 timer
gap from 7.5 to 24.1 ms. Giving the first caller a separate turn
fixed its reply but left a 23.5 ms gap. Limit the total text, sender,
request and message IDs sharing a barrier to 256 Ki code units.
Larger calls retain their original single turn. This kept the gap
to 8.3 ms. At 64 KiB per message, 64 inputs took 139 ms vs 203
serially, with a 3.8 vs 3.8 ms gap. An individual cutoff at 32 KiB
took 218 ms. A wider 512 Ki ceiling took 113 ms and a 4.3 ms gap.
Check the selected design against the same command and live paths.

`bee568f` keeps a caller's position even if a group fails validation.
A retry, a rejected caller or a command that needs a continuation can
still take its individual turn. Validation failures before writing can
split. Uncertain writes fence the whole group. The sender still needs
a separate durable intent before transport. Tests pause the second
barrier and see only the first reply and revision. They fail the second
record or directory sync and compare the retained prefix. Other cases
cover retries, stale revisions, cancellation, follow-up, access, long
Unicode, numeric keys and `__proto__`. All 267 focused tests passed
in `check/steering1-tests.log`.

### What blocks the first request, and what comes later?

`paths-session1/` rotates five prototypes three times on the complete
local tool workload. A speculative owner check runs concurrently
with the previous one and repeats if it finishes out of order. A second
design starts freezing launch inputs while workspace evidence waits
for its turn, still waiting for both before the launch intent. A third
publishes just the Pi session needed for input consumption. Keep the
full assignment excerpt for explicit checkpoints, previews, outcomes
and cleanup. Times below are median ms for 64 workers.

| Design                      | First | p95  | Last | Earliest settlement | Wall | Loop p99 | Process CPU including children |
| --------------------------- | ----- | ---- | ---- | ------------------- | ---- | -------- | ------------------------------ |
| `b20807c`                   | 254   | 2280 | 2550 | 3021                | 3403 | 62       | 10766                          |
| Speculative owner           | 287   | 2425 | 2572 | 3083                | 3484 | 62       | 11213                          |
| Overlap freeze              | 219   | 2318 | 2397 | 2927                | 3433 | 50       | 10941                          |
| Session only at consumption | 266   | 2208 | 2410 | 2905                | 3380 | 48       | 11112                          |
| All three                   | 225   | 2298 | 2435 | 2851                | 3293 | 50       | 10828                          |

At eight workers overlap raised p95 from 198 to 267 ms. All three
together took 244 ms. Keep ordered owner checks and the existing
workspace evidence boundary. The session change moved eight-worker
wall time from 729 to 648 ms. Total CPU did not improve at 64. The
marker at the start of the actual input save falls **after** the
first ordinary request in these runs, regardless of the hook name.

`setup-table.txt` in that directory counts 192 → 128 assignment
excerpt builds and 1029 → 965 publication inputs at 64 workers.
Median full consumption save fell from 52 to 34 ms and p95 from
137 to 90 ms. These intervals overlap. Every backend observation
still names the message, entry and complete session artifact. The
runtime journals the message ID and checkpoint. Previously a failed
excerpt could leave the input at `transport_queued` despite a
durable session. `e2e94af` keeps the assignment failure and the
session, proves consumption from the retained entry and leaves
the fallback viewer working. See `check/only-session-prior.log`
and `check/only-session1-tests.log`. The 264 passing tests included
real Pi with local responses, process supervision, reattachment
and Herdr. Seven Windows tests were skipped on Linux.

### Steering tests against the shipping code paths

In `steering-verify1/` all four jobs passed. `-live` runs 256
steering commands on a live scripted backend with eight workers
queued. `-queued` repeats the size tests at the bound coordinator
source. Both compare with `b20807c`. `-count` wraps the relevant
functions separately. At width 128, for 128 messages the store saw
257 → 145 journal appends, 128 → 128 artifact puts and 1284 → 948
owner reads. One input selection sufficed in both cases. Each command
still checked the owner. There were 112 fewer journal groups, each
with three store checks.

Five alternating disk pairs per row. Each row gives median ms, the
paired reply ratio with range, process CPU and peak RSS. Live loop
times include backend consumption and an exact retry per message.

| Concurrent sends | Reply p95   | Paired speedup     | Consumption p95 | Loop        | Process CPU | Peak MiB  |
| ---------------- | ----------- | ------------------ | --------------- | ----------- | ----------- | --------- |
| 1                | 5.29 → 6.03 | 0.98× (0.61–1.21)  | 15.4 → 15.0     | 2495 → 2544 | 2192 → 2294 | 126 → 125 |
| 8                | 20.0 → 9.77 | 2.09× (1.51–14.22) | 66.9 → 48.8     | 2065 → 1455 | 1815 → 1569 | 125 → 125 |
| 128              | 244 → 69.7  | 3.61× (2.93–4.00)  | 860 → 737       | 1760 → 1544 | 1906 → 1681 | 126 → 127 |

The one-at-a-time loop ratio was 0.97× (0.90–1.14). The width
eight baseline had a large outlier. At 128 the loop improved 1.29×
(0.97–1.34). The p99 interval between timer samples rose from 6.3
to 8.6 ms. The worst gap fell from 17.8 to 16.0 ms. At width eight
the worst gap grew from 11.1 to 13.9 ms.

`steering-verify1-queued/` checks the first reply in a group and
the p99 gap on a 2 ms timer. With 128 short inputs at once, first
reply took 9.7 → 9.6 ms, loop 288 → 80 ms and gap 3.0 → 4.7 ms.
With eight at a time first reply p95 was 6.1 → 7.3 ms. At width 16
the 64 KiB case took 209 → 144 ms for the loop, paired 1.50×
(1.40–1.57). At 256 KiB first reply p95 stayed near 21 ms, gap
near 10 ms and the 32-message loop ratio was 0.95× (0.82–1.11).

`steering-verify1-base/` compares the full branch with `4f0109f`.
The loop includes a fresh live snapshot after each burst. The
process includes startup, creation, follow-up, snapshots, close,
reopen and exact state comparison. Each size had identical journal
and final checkpoint bytes on both sides.

| Workers, sends, width | Loop ms    | Paired loop ratio    | Reply p95 ms | First p95 ms | Reopen ms   | Process ms   | Paired process ratio | Process CPU ms | Peak MiB  |
| --------------------- | ---------- | -------------------- | ------------ | ------------ | ----------- | ------------ | -------------------- | -------------- | --------- |
| 8, 128, 8             | 391 → 125  | 3.09× (2.38–6.00)    | 23.5 → 13.8  | 10.8 → 8.2   | 52 → 49     | 1658 → 1039  | 1.32× (1.25–2.09)    | 1595 → 1154    | 213 → 188 |
| 1024, 256, 128        | 1115 → 160 | 6.84× (6.06–8.31)    | 482 → 75.7   | 9.4 → 8.9    | 765 → 248   | 3408 → 1483  | 2.26× (2.07–2.42)    | 4094 → 2009    | 303 → 243 |
| 4096, 128, 16         | 2084 → 152 | 14.59× (12.03–16.19) | 158 → 21.1   | 23.0 → 9.9   | 4892 → 1081 | 12981 → 3315 | 3.77× (3.55–4.15)    | 14861 → 4816   | 619 → 487 |

### Real Pi sessions during steering

`pi-steer-dry1/` first checked a transcript using only its first
100 entries. At 64 messages the first page did not include every
input. `pi-steer-dry2/` and `pi-steer-pairs1/` follow every cursor.
Use `lab/pi-steer.sh` with a fresh tag, 5 and `1-off 8-off 64-off
8-on 64-on 128-on`. The script uses the original real Pi fixture
and a local faux provider, with no network model. It holds the
first response until every steering command reaches durable transport.
The hold is part of the elapsed time. Every message must appear in
the final model context, the exact consumption checkpoint and the
reopened assignment history in order. Replay must match live state.
Each case has one initial request plus one per input. The 64-input
cases made 65 calls and retained 537 revisions. The 128-input case
made 129 calls and retained 1049 revisions.

Five pairs against the base. Transport p95 is time from burst start
to committed transport observation. Settlement starts at release.
The process includes verification of the reopened transcript.

| Inputs and `codemode` | Reply p95 ms | Paired speedup    | Transport p95 ms | Settlement ms | Process ms  | CPU ms      | Peak MiB  |
| --------------------- | ------------ | ----------------- | ---------------- | ------------- | ----------- | ----------- | --------- |
| 1 off                 | 5.81 → 5.03  | 1.11× (0.98–2.40) | 9.1 → 8.4        | 66 → 75       | 1119 → 978  | 1505 → 1251 | 192 → 167 |
| 8 off                 | 22.4 → 10.7  | 2.34× (1.59–2.51) | 42.5 → 26.1      | 163 → 146     | 1179 → 1062 | 1578 → 1307 | 200 → 175 |
| 64 off                | 141 → 33.1   | 4.14× (3.31–4.73) | 263 → 143        | 649 → 661     | 1887 → 1628 | 2154 → 1752 | 229 → 204 |
| 64 on                 | 147 → 34.6   | 4.17× (3.77–4.75) | 271 → 144        | 763 → 728     | 2043 → 1725 | 2156 → 1725 | 232 → 208 |
| 128 on                | 278 → 67.2   | 4.03× (3.59–4.87) | 549 → 311        | 1451 → 1344   | 3080 → 2490 | 3183 → 2291 | 248 → 224 |

At 128, elapsed from create to close was 2122 → 1761 ms,
paired 1.25× (1.09–1.26). Full process 1.22× (1.12–1.27).
On the candidate, median release to last request took 157 ms,
last request to first durable consumption 920 ms and first to last
consumption 225 ms. These are different endpoints. All 128 refer
to one exact session checkpoint in this workload.

- [x] Check the first caller and later replies under overlapping
      sends. Keep the individual path for oversized inputs and for
      follow-ups or invalid groups.
- [x] Compare processing independent consumption records in groups
      of 8, 32 and 128. A single referenced session should need much
      less than 225 ms for those observations. Keep every entry and
      recover a valid prefix on failure. Measure paired usage and
      response writes separately and challenge the failure behavior.
- [x] Exercise a live host while peers stream, including the time
      from sending to the next provider request that sees that input.
- [x] Compare bounded reference verification across an append,
      simultaneous descriptor and path reads, and a single sync
      for a validated terminal outcome and its session. Charge
      failure splitting, drain and validation. Check full workload
      against the isolated stage results.

### Many inputs in the same Pi checkpoint

`pi-split1/` rotates seven implementations on the same checkout
(`a91f7a2`), three rounds, in fresh processes with a shared compile
cache. `COUNT=1` records append groups. These are diagnostics, not
release comparisons. With `codemode` on and 64 messages there were
always 537 revisions and 65 calls. A single group of 128 submissions
still uses the writer's existing limit of 32 plans.

| Consumption group | Appends | First to last consumption ms | Release to settlement ms | Process ms |
| ----------------- | ------- | ---------------------------- | ------------------------ | ---------- |
| 1                 | 412     | 108.4                        | 693                      | 1674       |
| 8                 | 356     | 24.3                         | 571                      | 1532       |
| 32                | 350     | 12.5                         | 532                      | 1536       |
| 128               | 350     | 13.3                         | 573                      | 1540       |

At 128 messages, groups of 32 cut appends from 804 to 680
and the interval from 199 to 26 ms. Median process time was
2501 vs 2528 ms. Releasing usage and response completion together
cut that workload's appends to 675 without grouping consumption.
That prototype could close a response after rejecting its usage.
Keep both checks and the original order. Context still samples
after those observations.

`5b73783` groups up to 32 inputs that already have entries in
the same durable session. Submit them in order. Wait for all to
finish, forget only the ones acknowledged and report the first
failure. The process adapter still chains its writes by ordinal.
`check/consumeGroup1-tests.log` covers 265 passing tests and seven
Windows skips, including the interrupted group matrix. The first
type check caught an extra parameter in the test observer.
`check/consumeGroup2.log` and `check/consumeGroup2-tests.log` cover
the correction. Drop receipt four after committing a group in a
real Pi session. Shutdown retries just that input before the
remaining nine. The assignment fails with confirmed cleanup and
every input retains one dispatch and one consumption record.

### Sending while the rest of the team streams

Run `node --expose-gc --import ./engine/typescript.mjs bench/steering.ts NEW_DIRECTORY 8 64 on`.
`host-steer-pairs1/` copies this probe to the base and compares it to
`5b73783`. Five alternating pairs on btrfs. Each fresh host uses
the same Pi SDK, a scripted provider, real sessions and an active
subscription. Send when the lead request and first peer activity
are both visible. Hold the lead until every message reaches the
transport journal. Include the hold in the run. Reconstruct each
referenced conversation after closing. A saved message, transport
receipt, next ordinary request containing that message, and saved
consumption are four different observations.

Median per-run p95 ms from the individual send. Columns give worker
count, input count and `codemode`. Each input has its own caller timer.
The paired ratios show median and full range.

| Workload    | Reply     | Paired reply ratio | Transport   | Seen by provider | Consumption |
| ----------- | --------- | ------------------ | ----------- | ---------------- | ----------- |
| 1 / 1 off   | 5.3 → 5.5 | 0.96× (0.34–2.03)  | 9.7 → 9.6   | 13.7 → 13.9      | 52 → 46     |
| 1 / 64 on   | 125 → 37  | 3.51× (3.09–3.55)  | 248 → 153   | 364 → 282        | 863 → 623   |
| 8 / 8 on    | 57 → 15   | 3.69× (3.33–4.41)  | 124 → 39    | 143 → 62         | 353 → 146   |
| 8 / 64 on   | 193 → 47  | 4.08× (3.48–5.55)  | 697 → 180   | 839 → 330        | 1473 → 814  |
| 64 / 8 on   | 53 → 94   | 0.61× (0.51–0.68)  | 402 → 621   | 417 → 646        | 3774 → 1188 |
| 64 / 64 off | 169 → 105 | 1.61× (1.41–2.15)  | 4121 → 1241 | 4293 → 1341      | 4922 → 1704 |

The run spans create through close, including settlement, the original
receipt retry and cleanup. Process time includes imports, fixture
setup, reopening and proof verification. Sample peak RSS every 20 ms.
Each eight-worker run carried 798 peer events, each 64-worker run 7182.
Calls were always workers plus inputs. No sampled children remained.

| Workload    | Revisions | Run ms      | Paired ratio      | Process ms  | CPU ms      | Peak MiB  |
| ----------- | --------- | ----------- | ----------------- | ----------- | ----------- | --------- |
| 1 / 1 off   | 33        | 211 → 224   | 0.94× (0.73–0.96) | 1026 → 1033 | 1332 → 1125 | 197 → 178 |
| 1 / 64 on   | 537       | 1036 → 855  | 1.25× (0.27–1.37) | 1909 → 1588 | 2150 → 1628 | 225 → 202 |
| 8 / 8 on    | 257       | 822 → 611   | 1.48× (1.31–1.61) | 1658 → 1325 | 1929 → 1465 | 219 → 198 |
| 8 / 64 on   | 705       | 1837 → 1066 | 1.60× (1.45–1.83) | 2836 → 1838 | 2979 → 2071 | 227 → 206 |
| 64 / 8 on   | 1601      | 4983 → 1650 | 2.89× (2.63–3.44) | 5964 → 2535 | 5265 → 3203 | 265 → 233 |
| 64 / 64 off | 2049      | 5444 → 2156 | 2.41× (2.31–2.77) | 6495 → 3021 | 5646 → 3514 | 272 → 237 |

The second candidate with one worker and 64 inputs took 3839 ms.
The final input was visible after 328 ms, but p95 consumption took
3442 ms. Keep the outlier. A single input got no clear benefit.
In the 64-worker, eight-input case, 1240 → 5426 peer events arrived
during delivery. First request took 407 → 285 ms and sending began
451 → 418 ms after launch. A faster run came with a slower reply
and transport.

- [x] Trace queue occupancy, publication delay and activity from the
      first send to each transport receipt. Repeat with all peers
      starting their stream together. Compare narrower reservations,
      sharing an observation sync and overlap of metadata probes.
      Preserve each durable intent, fresh ownership check and FIFO
      delivery. Reject any design that holds up controls or hides
      external calls in a separate warm-up.

### Where an overlapping read helps

`paths-ref1/` compares three rotations for 8 and 64 workers.
`prior+ref` submits up to 16 file verifications across consecutive
frames, with an 8 MiB expected working set or one large file.
`prior+dual` reads path and descriptor metadata together after the
owner check. `prior+meta` also overlaps ownership. `prior+finish`
combines the outcome with its original checkpoint and the state
change to finalizing when all three are available. At 64, p95 was
2322 ms in the control, 1956 with shared reference checks, 2145
with concurrent metadata reads, 2076 including the owner check and
2059 combining the final records. The combined prototype took 1954.
At eight all five increased p95 by 5–21 ms.

That first comparison could hide an earlier invalid reference
behind a malformed later request. Two damaged manifests could
each initiate a full batch of child reads. A second design
(`window.ts`) first stages requests, checks earlier references even
if later validation fails, and limits overlap to metadata. Read any
changed bytes and descend into manifests in the original order.
`check/refwindow1.out` covers short groups, corrupt and missing files,
a malformed frame and an empty journal after rejection.

`verify-lanes1/` replays 519 files and 2177 frames in the original
114 batches, five rotations. Each digest and the journal bytes match.
Alter and remove the claim, then add a fence. Every invalid owner
check must fail. Original append time was 313 ms, full overlap 283,
metadata only 314 and also overlapping the claim 290. The original
and full overlap used 289 and 263 ms CPU for appends. Peak RSS was
136 and 134 MiB. These figures exclude setup, publication and close.

`paths-ref2/` rechecks the full workload in five rotations each.
Median p95, wall and event-loop p99 are in ms. Account for the
original v1 per-frame fault boundaries even when several frames
share a sync. The last two rows also let reservations widen from
four to 32 once a handle exists.

| Design             | 8 p95 | 8 wall | 64 first | 64 p95 | 64 last | 64 wall | 64 loop |
| ------------------ | ----- | ------ | -------- | ------ | ------- | ------- | ------- |
| `5b73783`          | 170   | 612    | 216      | 2010   | 2261    | 3042    | 55      |
| Full overlap       | 179   | 577    | 242      | 2059   | 2322    | 3156    | 59      |
| Metadata           | 179   | 622    | 214      | 1995   | 2172    | 2978    | 48      |
| Metadata and owner | 166   | 552    | 223      | 2066   | 2168    | 2998    | 62      |
| Wider reservations | 177   | 577    | 212      | 1519   | 1746    | 3136    | 84      |
| Wider and metadata | 162   | 555    | 226      | 1536   | 1816    | 3098    | 70      |

Keep the simpler ordered verification and the original fences.
Even the favorable 30 ms isolated difference would account for
under 1% of this wall time if it carried over intact. Combining
terminal observations could suppress useful outcome evidence
when a checkpoint fails. Keep them independent.

### Queueing a send during launch

`host-trace1/` and `host-trace2/` add runtime and store queue
timestamps, every append, owner check and artifact group, and
provider arrivals to the real host probe. Files ending in
`.trace.txt` list each turn's request, entry and exit relative to
the burst. Store time, publication time and time inside a runtime
turn can overlap. Don't add them.

In `host-trace1/cand-1-64-8-on.trace.txt`, eight peers had started
when the first peer activity reached the subscriber. Waiting for
previous turns took 71 ms. Writing the eight commands took another
13 ms. One pending reservation, a group of observations, **eight
empty transactions** and four launch receipts preceded the sends.
Sharing transport syncs with any waiting observations took p95
transport from 631 to 604 ms in two trials. Using groups of one
for reservations took 271 ms but moved whole-run time from 1731
to 2385 ms. Keep transport receipts ordered before the next call.

`8ffd47f` checks for queued work before another reservation turn and
for new inputs before placing a delivery on the writer. Recheck at
commit. A message accepted during launch is still delivered after the
backend returns its handle. Later messages already wake delivery.
`check/emptyRed1.out` exposes an empty commit after ordinary startup.
`check/emptyProve1.out` covers both arrival times, FIFO and cancellation.
In `host-trace2/`, three runs per design, skipping idle turns reduced
the queued count at burst start from ten to one and time spent in
previous turns from 83 to 43 ms. Reply p95 was 98 → 78 ms. Checking
only inside the transaction left ten queued and took 88 ms.

`host-cohort1/` repeats the same workload with a barrier inside the
scripted peer responses. Every peer enters the provider before anyone
can stream. The lead still waits for each transport record. Keep the
extra hold in elapsed time. In three diagnostic rotations, launch to
send took 1846 → 1015 ms against `5b73783`. Reply p95 took 292 → 45 ms,
and the next request containing the input took 2109 → 132 ms at p95.
The paired request ratio ranged from 2.13× to 39.59×. This compares
a coordinated stream burst with another coordinated burst. It doesn't
predict steering while half the team is still starting.

`paths-wide1/` and `paths-early1/` repeat the tool workload with
several different triggers for widening. In the latter, three
rotations, dropping empty turns alone took 3219 → 2928 ms wall,
58 → 50 ms loop p99 and 2112 → 2125 ms p95 to first request.
Reserving two and then 60 once a workspace was ready hit 887 ms
at p95. But first rose from 213 to 338 ms, last still took 1507 ms
and loop p99 rose to 177 ms. Widening from two to 40 after a handle
arrived gave 182 ms first, 1498 ms p95, 3079 ms wall and 129 ms
loop p99. Reject both as a default. `host-trace3/` also compares
growing from two to four at 16 active workers and to eight at 24
with narrower batches during delivery. Keep testing for a faster
tail that preserves the first worker and control latency.

### Reusing a read buffer without trusting the path

The previous page reader copied the full file into a fresh buffer
on each request, even for a hit on the decoded value. Expect a
bounded block to save at least half the allocation traffic and
20% of total disk traversal time on a large result. Keep the whole
byte comparison. Test the cost of extra reads and a final EOF probe,
including concurrent and abandoned cursors.

`read-sizes1/` rotates six designs through the same traversals in
five fresh processes each. For a 1.2 MB dependency, `5b73783` took
74.5 ms. One large new buffer per read took 58.9 ms, vectored reads
67.7 ms, reusable blocks of 512 KiB, 2 MiB and up to 8 MiB took
40.8, 33.8 and 29.6 ms. At 4 MiB the tool took 307 → 147 ms with
512 KiB and 139 ms with 2 MiB. Use the smaller block. It uses a
quarter of the space at this size and bounds each synchronous
comparison.

`a32a0e5` reopens the file, compares each block against private
verified bytes and checks for EOF. It uses the ordinary path for a
wrapper, a cache miss or a value too large to retain with a block.
Count one reusable block against the same 16 MiB cache limit.
Concurrent cursors use separate temporary storage. The new test
limits individual reads to 8191 bytes and checks concurrent reads,
append, truncate and restoration. Earlier tests cover a same-size
replacement with restored timestamps and a changed custom port.
`check/idleBlock1-tests.log` passed 345 tests. The corresponding
static, public API and reference checks passed.

`read-pairs1/` compares the original base against `9c914e5`, five
fresh process pairs. Traversal includes the first page and serialization.
Tool timing includes publication. Check exact reconstruction and
time a seek separately. Keep all original cursor offsets, output bytes and
logical source reads. Median elapsed and CPU in ms, paired elapsed
ratios with observed ranges.

| Result           | Port   | Pages | First       | Seek        | Traversal  | Paired gain          | CPU        |
| ---------------- | ------ | ----- | ----------- | ----------- | ---------- | -------------------- | ---------- |
| Tool ASCII       | Disk   | 133   | 26.3 → 27.3 | 7.87 → 0.88 | 901 → 172  | 4.87× (4.62–5.62)    | 1290 → 171 |
| Tool mixed       | Disk   | 305   | 33.2 → 28.3 | 8.10 → 1.32 | 2419 → 504 | 5.48× (4.48–6.86)    | 4371 → 483 |
| Dependency ASCII | Disk   | 101   | 5.91 → 5.17 | 4.73 → 0.37 | 319 → 47.8 | 6.31× (5.64–10.75)   | 479 → 46.5 |
| Dependency mixed | Disk   | 77    | 5.73 → 5.02 | 5.38 → 0.69 | 460 → 50.5 | 9.53× (7.84–13.82)   | 492 → 46.8 |
| Tool ASCII       | Memory | 133   | 14.9 → 13.0 | 2.65 → 0.59 | 419 → 38.6 | 10.87× (9.23–12.18)  | 571 → 45.9 |
| Tool mixed       | Memory | 305   | 28.0 → 31.7 | 7.77 → 0.61 | 1144 → 174 | 6.96× (5.96–7.54)    | 1562 → 179 |
| Dependency ASCII | Memory | 101   | 1.40 → 1.67 | 2.19 → 0.08 | 189 → 9.88 | 20.80× (15.88–28.20) | 259 → 10.5 |
| Dependency mixed | Memory | 77    | 3.54 → 3.82 | 3.98 → 0.12 | 347 → 14.4 | 24.29× (17.55–28.58) | 362 → 16.7 |

The ASCII tool still read 553,677,300 bytes and the dependency
121,222,321. Neither meets the stretch on bytes reread. The
dependency does eliminate 100 of 101 full parses while resident.
On disk, 48 simultaneous readers of nine mixed pages took 278 → 191
ms for tools and 335 → 75 ms for dependencies. Immediate abandonment
took 110 → 83 and 38 → 7.7 ms. Simultaneous midstream tool seeks
regressed from 2.06 to 3.65 ms on the first reader. The mixed
in-memory tool's first page slowed in all five trials, after the
previous traversal. Separate first-page work from garbage collection
and retained data before drawing a conclusion.

The full process ran all sixteen cells and the verification steps.
Elapsed fell from 8048 to 2131 ms, CPU from 11986 to 2726 ms and
sampled peak RSS from 449 to 224 MiB. Both peaked at 68 sampled
descriptors. The cache keeps some memory longer. After the ASCII
tool cell, sampled array buffers with GC rose from 0.2 to 4.7 MiB.

`page-cold1/` starts a fresh process per cell, eleven alternating
pairs. After fixture setup and GC the first mixed tool page took
35.9 → 33.5 ms in memory and 39.3 → 41.7 ms on disk. The paired
median ratios were 1.06× (0.93–1.19) and 0.99× (0.83–1.10).
For mixed dependencies in memory it was 10.4 → 10.9 ms. All six
ranges include parity. Keep the slower result after other traversals
separate from fresh page latency.

`read-pairs-prior1/` swaps just the original reader back in using
`git archive 8ffd47f engine` on the baseline side of seven pairs.
With that reader the ASCII tool took 277 → 162 ms on disk and CPU
535 → 172 ms. The paired elapsed ratio was 1.82× (1.45–2.11).
The mixed case gave 949 → 407 ms, 2.03× (1.61–2.85). The ASCII
dependency took 63 → 32 ms, 1.65× (1.25–2.46). But 48 readers of
a short mixed dependency took 58 → 72 ms, 0.79× (0.72–0.97).
Counting bytes wraps every explicit open and read. Check the
crossover without wrapping either file API.

### Where wider reservations move the wait

`paths-pace1/` rotates ten designs through three tool runs each.
`prior` is the current branch, one worker then groups of four.
`grant` is a disposable probe. After authorization it yields to
the event loop between groups of tool calls which may resolve an
executable synchronously. This measures the effect of redistributing
the calls. It keeps the same tools and all startup costs.

| Approach                                    | First | p50  | p95  | Last | First result | Wall | Loop p99 |
| ------------------------------------------- | ----- | ---- | ---- | ---- | ------------ | ---- | -------- |
| Current                                     | 223   | 1275 | 2318 | 2423 | 2852         | 3306 | 56       |
| Current, yield every three                  | 239   | 1406 | 2383 | 2518 | 2976         | 3377 | 52       |
| Two to eight at 24 active                   | 193   | 1341 | 2178 | 2178 | 2662         | 3173 | 67       |
| Two to 60 when prepared                     | 343   | 786  | 787  | 1358 | 2690         | 2922 | 172      |
| Same, yield every three                     | 391   | 823  | 823  | 1418 | 2838         | 3032 | 39       |
| Same, yield every six                       | 315   | 724  | 725  | 1369 | 2817         | 2996 | 72       |
| Two to 40 after a handle, yield every three | 194   | 1170 | 1702 | 1702 | 2821         | 3130 | 47       |

The best p95 in this screen hid another 644 ms for the last
request. Yielding helps with loop delays but cannot recover the
time the first worker spends waiting for other launches.

### Cancellation while workers finish

- [x] Interrupt a real scripted host on either side of preparation,
      enrollment, the first provider call, response, input consumption,
      cleanup and settlement. Check exact receipts on retry, cancelled
      targets, cleanup and workspace releases, reopen and compare
      the saved snapshot with the final projection.
- [x] Investigate every unsettled wait before choosing reservation
      widths. Require the same end state under a surviving owner and
      after recovery. Keep failed attempts and their journals.

`abort-dry1/` checked three interrupts and the control case
in the local host probe. `abort-phases1/` checks fifteen interrupts
for eight workers on each side. Four processes exited with
unsettled waits. On both `4f0109f` and `9c914e5` this happened
when cancellation started from the first cleanup event or the
first settlement. The other thirteen pairs delivered exact receipts
and replayed the final state with no remaining tasks or leases.

In `prior-1-8-cleanup_observed-1-on/run/journal.jsonl`, revision
152 accepted cancellation. Worker `w-2` reached finalization at 153. Its stop wrote `stopping` at 162, and cleanup was confirmed
at 189. The confirmed result requires the finalizing state. Only
seven results reached the journal. The baseline has the same
sequence for `w-4` at 161, 165, 169 and 189.

`check/lateCancelRed1.out` reproduces the hang with one worker.
A subscriber requests cancellation as soon as finalization starts.
The ten-second test timed out before `423dd4d`. Keep the cleanup
intent, stop and evidence even if the interrupt reaches the writer
during finalization. Don't put that worker back into stopping.
The original validation of confirmed settlement still applies.
The test now takes 31 ms and verifies a single stop, one notice,
a retained completed outcome, a cancelled result, a confirmed
receipt and an exact retry after reopening. `check/lateCancel1-tests.log`
passed 315 tests, including process and Herdr supervision. Static,
public API and reference checks passed.

`abort-phases2/` passed all 23 interrupts. In these single
diagnostic trials the acknowledgments during cleanup, finalization
and first settlement took 13, 18 and 12 ms. The waits returned
after 54, 96 and 59 ms. Keep receipt and drain latency separate.

`abort-replay1/` replays all four failed journals in isolated
copies, changing only the copy's manifest store path. Check that
a second owner and a wrong token fail, then use the exact claim
and the engine's dead-owner reconciliation. The replacement
runtime has no backend and records workspace releases in a test
port. The original journal stays a byte-identical prefix.
All seven pending results reached settlement. All 32 results
and notices survived. The saved projection matched the live one,
and retrying recovery on the next reopen appended nothing.
The original four failed runs still contain their original claims.

### Protecting the first response under load

`paths-pace2/` checks three more rotations. Starting with one,
then two, then up to 16 once a backend returned a handle gave a
168 ms first request, 1566 ms p95, 1643 ms last, 2550 ms first
settlement and 2886 ms whole run. This variant also yielded
between groups of four tool calls. Current behavior took 230,
2456, 2479, 2919 and 3341 ms in the same screen. Loop p99 was
49 → 52 ms, peak RSS 253 → 257 MiB. Widening to 56 as soon
as a backend was invoked gave 978 ms p95 but a 303 ms first
request and a 3601 ms wall time.

`host-width1/` measures steering under the different reservation
schedules. Three rotations, 64 workers and eight inputs, with
all 1601 revisions, 72 calls and 7182 peer events. The suffix
`head` gives the first three peers after the leader a turn
together. This preserves the existing four-slot reservation
test. Each wider group rechecks live capacity and readiness.

| Widening after 1, 3, then 2 | First request | Reply p95 | Transport p95 | Model sees input p95 | Run  |
| --------------------------- | ------------- | --------- | ------------- | -------------------- | ---- |
| Control, 1 then 4           | 263           | 78        | 602           | 626                  | 1662 |
| First handle, up to 16      | 236           | 86        | 610           | 629                  | 1558 |
| Same, two during delivery   | 260           | 90        | 704           | 720                  | 1692 |
| 16 active, up to 8          | 281           | 86        | 633           | 652                  | 1573 |
| 24 active, up to 16         | 271           | 45        | 613           | 636                  | 1540 |
| 32 active, up to 8          | 259           | 46        | 455           | 471                  | 1730 |

The last case overlaps 2686 peer events with transport, versus
5218 for the control. The timing of peer streams matters as much
as how many workers are present. Try the same schedules during
preparation, streaming and late provider entry. Check for a slower
first settlement and increasing event-loop delay on the full tool
workload before adopting a wider group.

`abort-width1/` compares four of the schedules in a different
64-worker scripted host. Three rotations, no failures. Start
cancellation on each named event, even if some other workers
have already finished. Each pair of times below gives command
to acknowledgment and command to wait completion in ms.

| Reservation            | First stream activity | Provider entry 32 | Workspace 16 prepared |
| ---------------------- | --------------------- | ----------------- | --------------------- |
| Current                | 79 / 351              | 113 / 682         | 70 / 320              |
| First handle, up to 16 | 62 / 320              | 158 / 725         | 77 / 376              |
| 24 active, up to 16    | 50 / 300              | 140 / 605         | 50 / 307              |
| 32 active, up to 8     | 53 / 316              | 106 / 594         | 57 / 321              |

The slowest time to acknowledge comes after many launches. On
provider entry 32, the current run reached a median of 33 calls
in total. Widening at 32 reached 44 calls, even with a faster
acknowledgment. All attempted calls count, including ones
interrupted before usage arrived.

### The cost of a block when many readers ask for it

`page-small1/` compares `8ffd47f` with `423dd4d` without counting
wrappers. Seven pairs, 36 disk traversals per process. Vary the
size of a mixed Unicode summary before JSON escaping, 48 through
512 KiB. One reader of a 384 KiB dependency took 12.8 → 8.4 ms.
For 48 concurrent readers it took 232 → 250 ms. At 128 KiB
those 48 readers took 55 → 80 ms, slower in every pair.
Short files need little scratch space and the explicit read
loop competes with other file requests.

`page-small2/` repeats four sizes with five rotations. Compare
reusable blocks for every file, direct reads through one block,
switching to a direct read on contention before opening or after
opening, and a hybrid with a smaller threshold. The direct path
keeps all validation. It still reopens the file per continuation.
In these trials for 48 readers, switching only while a block was
busy led to 3.49 ms for the first midstream dependency seek at
128 KiB. Reusable blocks took 2.36 ms and direct reads 0.85 ms.
Direct reads also reduced total time and CPU, 62 → 50 ms and
111 → 90 ms. The paired elapsed ratio was 1.31× (1.02–1.46).
For 48 tool readers at 384 KiB it was 610 → 522 ms,
1.17× (1.01–1.34). The price is that the single 384 KiB
dependency loses its extra improvement, 8.3 → 11.0 ms vs blocks.

`06e8ebb` uses direct reads when the entire file fits in 512 KiB.
This also saves the cache reservation for one block. The regression
test exercises concurrent continuations of a file exactly that
size and one byte larger, and checks both reject appended bytes.
It failed on the previous code in `check/pageSmallRed1.out`.
`check/pageSmall1-tests.log` passed 391 tests. Static, reference
and public API checks passed.

`read-pairs2/` repeats the 16 cells against `4f0109f`, seven
alternating pairs at `06e8ebb`. Same publication, seek and
verification boundaries as `read-pairs1/`. Times in ms.
Ratios are medians of within-pair ratios with the observed range.

| Port and content        | First       | Seek        | Full traversal | Paired gain          | CPU        |
| ----------------------- | ----------- | ----------- | -------------- | -------------------- | ---------- |
| Disk tool ASCII         | 25.7 → 23.5 | 6.06 → 0.81 | 897 → 141      | 6.10× (5.12–8.82)    | 1371 → 149 |
| Disk tool mixed         | 35.4 → 27.5 | 7.38 → 1.22 | 2227 → 383     | 6.02× (5.07–7.32)    | 4188 → 398 |
| Disk dependency ASCII   | 5.55 → 4.79 | 4.84 → 0.32 | 284 → 35       | 8.01× (6.00–12.04)   | 455 → 37   |
| Disk dependency mixed   | 4.49 → 4.32 | 5.44 → 0.31 | 387 → 34       | 11.10× (9.46–15.97)  | 425 → 35   |
| Memory tool ASCII       | 13.0 → 12.6 | 2.47 → 0.34 | 409 → 37.2     | 10.93× (9.65–15.15)  | 550 → 42.4 |
| Memory tool mixed       | 23.3 → 25.8 | 3.44 → 0.66 | 1071 → 143     | 7.21× (6.34–9.27)    | 1521 → 149 |
| Memory dependency ASCII | 1.37 → 1.38 | 2.06 → 0.06 | 175 → 7.54     | 21.96× (20.57–27.10) | 232 → 8.03 |
| Memory dependency mixed | 3.18 → 3.74 | 3.52 → 0.09 | 285 → 13.9     | 19.57× (17.37–23.70) | 301 → 14.9 |

For 48 readers on disk the mixed dependency took 273 → 52 ms
(5.25×, 4.50–5.73), the mixed tool 238 → 147 ms (1.64×,
1.36–1.76). Their first seeks took 1.25 → 0.70 and 1.51 →
1.19 ms. For all sixteen cells including process startup and
verification, elapsed was 7646 → 1726 ms (4.45×, 3.98–4.81),
CPU 11787 → 2336 ms and sampled peak RSS 448 → 233 MiB.
Both peaked at a median of 68 descriptors. Output and page
positions matched. The logical byte counts are unchanged.

### Moving blocking tool calls off the main thread

- [x] Compare the normal SDK, a call through the same SDK tool
      registered as an extension, and the identical tool definition
      called from one or two Node workers. Keep ordinary authorization
      in the session. Transfer only the approved search and directory.
      Compare creating the thread at the command or on first use.
      Charge every import and wait for every thread to close in the
      timed region. Require clean shutdown, equal provider requests,
      usage coverage, successful tool calls and valid results from
      the same checked-in files. Predict at least 20% off first-request
      p95 at 64 workers but higher memory and slower single-worker
      tools. Reject a new process boundary if cleanup, input safety,
      compatibility, time to the first result or resource costs suffer.

`paths-pace3/` takes the yielding guard out of the comparison.
Three rotations per cell. One then three, then up to 16 with any
backend handle, took 180 ms first, 1322 p95, 1866 last, 2505 first
settlement, 2805 wall and 125 ms of loop delay at p99. The current
reservation schedule took 211, 2107, 2177, 2588, 2983 and 51 ms.
The best simultaneous early steering and cancellation case from
`host-width1/` and `abort-width1/`, widening to eight at 32, reached
1971 ms p95, 2923 ms wall and 63 ms loop p99. Keep testing the
source of the synchronous stalls. Faster requests at the cost of
larger stalls are unsuitable for the interactive host.

`search-dry1/` checks a single worker. Direct SDK calls took 200 ms
through cleanup. Wrapping the same tool took 198 ms. Loading one
thread alongside the command took 719 ms including import and
shutdown. The thread reached readiness after 505 ms and took
86 ms to close. All six searches succeeded. Consecutive searches
can return different matches. The `rg` search stops at the first 20 and
can visit different files in parallel. Check 20 distinct matches
against the corresponding repository lines, check the exact
limit and details and compare each individual returned result
with the text in the session. Check all provider request keys
and rounds, usage coverage and cleanup separately.

`search-threads1/`, three rotations per case, passed all 2160
searches and closed all helpers. At 64 workers creating a thread
at the first search brought request p95 from 1982 to 1130 ms.
Loop p99 went from 43 to 29 ms. But the first search returned
at 1208 ms (247 ms with the extension on the main thread).
First settlement slipped from 2413 to 2481 ms. Through cleanup,
2808 → 2649 ms used 3190 → 4319 ms of CPU. The whole process
took 6713 → 6689 ms with a sampled tree peak of 423 → 763 MiB.
Many searches now ran at once. Starting one thread with the
command yielded 1716 ms request p95, 2557 ms wall, 4143 ms CPU
and 503 MiB peak. Two threads cost more at 1803 ms p95.
For eight workers the stock path took 506 ms, early launch
746 ms and lazy launch 893 ms. Keep the SDK on the main thread.
Moving work off it would add a new ownership and shutdown
boundary for a modest gain at high concurrency and a large
regression at ordinary team sizes.

### How much of a small saved query is startup?

`startup-build-dry1/` checks seven loading paths.
`startup-build1/` rotates them across seven samples each. For each
command compare a fresh compile cache with a second process using
the same cache. The OS may cache file data. Compare bytes on stdout
to the original CLI and rehash the store. Median process times in ms,
cold / warm, on the 1,000-revision fixed journal where applicable.

| Loading path                  |    Latest | Exact result | Named schema |
| ----------------------------- | --------: | -----------: | -----------: |
| Original CLI                  | 292 / 255 |    284 / 253 |    221 / 201 |
| Branch at `06e8ebb`           | 301 / 195 |    307 / 198 |    231 / 131 |
| Strip types before use        | 229 / 186 |    235 / 185 |    163 / 123 |
| Bundle with external packages | 197 / 169 |    187 / 163 |    136 / 108 |
| Bundle including Zod          | 156 / 142 |    155 / 142 |      92 / 81 |

`lab/startup-path.sh NAME 7 latest exact schema` also tests
disabling the cache and forcing the scoped hook. The cold
result at `06e8ebb` used 457 ms CPU and 123 MiB sampled peak,
vs 433 and 114 on the original. The cache grew from 0.52 to
0.94 MiB. The warm command used 278 ms CPU and 100 MiB vs
395 and 113. The cold difference varies. The paired range
was 0.86–1.04×. All seven warm pairs improved (1.12–1.52×).

These builds measure an upper bound for moving TypeScript
work out of the command. Pre-stripping cost 169 ms wall and 295 ms
CPU once. A Bun build with external packages added 689,209 bytes
and took 19 ms. With Zod it added 881,842 bytes, took 43 ms and
cut cold result CPU to 213 ms. Discard these builds for delivery.
In particular, bundling the validator can give a trusted bootstrap
a different Zod constructor. The compiled entry also changes
relative module and resource paths, adds a build dependency and
would need packaging and parity work for all CLI operations.

- [x] Try removing unused imports from saved and discovery commands
      without a separate build. Seek 10% off process time. Check
      the exported API, diagnostics, peer-free installation,
      multiple Node versions, command output and load of bootstrap
      definitions. Measure both source and installed layouts.

`startup-build2/` rotates seven source layouts seven times.
Loading the run catalog on demand cut cold schema time from
281 to 233 ms. Separating the error formatter, Git output parser
and bootstrap imports brought it to 217 ms (paired 1.24×,
1.10–1.43). Warm schema time fell from 158 to 131 ms. The same
variant took 207 vs 183 ms to read a warm exact result and 190
vs 186 ms for warm latest. No clear cold saved-read gain.
Leave this out. The installed comparison and compatibility checks
for these prototypes remain open if the tradeoff improves.

### What is left in a first semantic replay?

`lab/replay-speed.sh NAME 3 100000-mixed 100000-fixed` reads
the original generated histories in separate processes and
checks the final projection and source file digests. Rotate
variants with one compile cache each. `replay-fastdry1/` exposed
a clock name collision in the instrumentation. `replay-loop1/`
covers three rotations with the corrected timers. The mixed
case spent about 201 ms decoding, 493 ms in schema validation,
399 ms hashing, and 127 ms waiting at full verification groups.
The scan took 1395 ms in total, then semantic replay took 588 ms.
The counters themselves cost time. In separate runs without those
counters, the median first open took 2100 ms.

- [x] On full replay the starting projection is private. Test
      changing capacity and response status without cloning a
      tree or refreshing scheduling data. Aim for 10% off first
      open. Compare flat copies with private in-place edits.
      Retain the lifecycle checks and contiguous revision rules,
      including on malformed sequences. Keep the ordinary reducer,
      checkpoint and previous reader isolated. Compare resumed
      work and all readiness indexes against full replay.

The first combined in-place prototype took 1668 ms. Storing
indexes in a weak map cost 2106 ms. Spelling out the canonical
record fields took 1911 ms and duplicated the digest contract.
Decoding a block of lines at once, joining them for one parse
or grouping schema checks took 1936–1967 ms. A joined parse
also risks accepting invalid frame boundaries. Keep parsing
each record separately.

`replay-loop2/`, five rotations of the mixed history, isolates
work on four-field response events and changes in concurrency.
Reusing the state wrapper and skipping an index update while
keeping the general clone took 2215 ms vs 2259 ms. Removing that
clone as well took 1913 ms. Avoiding the replacement of an
attempt row as well took 1968 ms. Keep the ordinary row update
and safe property definitions. Reusing identifiers, bypassing
an empty loop and assigning to some keys directly were within
4% of that result. Repeating the specialized hash on this
prototype took 1834 ms. The small further gain does not warrant
a second representation.

`replay-loop3/`, five rotations per shape, tested a simpler
copy for primitive fields and a single state wrapper across
the two reducer functions. Median mixed first open rose from
2209 to 2506 ms, with a wide 1787–2664 ms spread on the new
path. The in-place variant with a flat copy took 1900 ms.

`replay-fold1/` separates the reducer from reading, decoding and
verifying the journal. Within each process rotate seven variants
seven times over the same 100k verified frames. Collect garbage
before each reduction and check the state digest afterward.
Recheck the original journal and manifest at the end. Mixed
reduction took 613 ms on the branch, 415 ms with the simple
draft and 340 ms with in-place edits and a flat copy. The
corresponding fixed-history times were 228, 98 and 14 ms.
The draft passed the focused isolation and ordering checks.
It reduced deep copies from 66 to one for a checkpoint and
65 scalar events. See `check/flat-replay-{red,green}.out`.
Leave both designs in the lab. Before adoption, compare fresh
opens again, test all replay and recovery paths and confirm
that no reader or scheduling index observes a private edit.
