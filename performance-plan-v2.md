# Piñata performance study, second round

Work on `perf/system-v2-20261213` starts from v0.2.2, commit
`d5175bc740297f4fc7d640b14957146c4a408607`. The [first study](performance-plan.md)
compares an earlier implementation with `4f0109f`. Its gains belong to the
release. This study compares each change with the release itself.

Local evidence paths below start at `bench/results/perf-v2-20261213/`.
The CI wrapper retains its own batches one directory higher. The original
evidence remains in `bench/results/perf-20261212/`. All providers in this
study are scripted or local loopbacks.

The [follow-up on priorities 2–6](#continuing-priorities-2-to-6)
starts at `ee04ead`. Its evidence is in
`bench/results/perf-v2-followup-20261214/`. The time limit
applied to launch work. The first set of results below describes
the branch at that point.

| Follow-up | Where to start |
| --- | --- |
| Finishing work | [Shell cleanup](#stop-the-shell-processes-owned-by-one-worker), [five rounds on one host](#five-turns-on-every-worker-in-the-same-run), [lost acknowledgments](#recovery-after-every-send-loses-its-reply) |
| Cold processes | [First supervised tool](#repeat-the-first-supervised-tool), [idle writes](#keep-the-process-observations-reduce-idle-writes), [installed CLI](#generate-exact-cli-replies-with-the-package) |
| Long sessions | [First open](#recovery-without-three-copies-of-the-run), [large results](#paging-a-result-larger-than-the-cache), [128 rounds](#recheck-128-rounds-on-eight-live-sessions) |
| Workspaces | [10k baseline](#the-unchanged-10000-file-benchmark), [handing off a patch](#applying-after-100000-checkout-operations), [preparation](#preparing-independent-files), [non-Git capture](#discovery-outside-git) |
| Terminal | [Goals](#terminal-responsiveness), [missing decisions](#when-the-second-request-never-appears), [older assignments](#profile-the-active-view-with-older-assignments) |

## What to review first

The biggest improvement is in cancelling and reopening large queued
teams. A parent that queued 10,000 children, cancelled them, waited
for all results and then reopened the saved run went from **86.77
to 7.48 seconds** through exit. Only the parent ran. This result
doesn't predict how fast 10,000 active sessions would finish.

**The strict launch gate still fails.** At 64 workers the first settled
result arrived sooner in Pi and Node, and steering reached the
provider sooner. The clean 32-worker strict retries got slower.
Running the 1,000-assignment queue with eight slots also took longer
in three of four pairs, even as CPU and heap use fell. See
[final verification](#final-verification) for the missed budgets and
regressions. The branch is ready for engineering review.

| Priority | Investigation | Final checks |
| --- | --- | --- |
| Launch and controls | [Setup](#which-work-overlaps-the-40-ms-budget), [worker tools](#worker-tools), [live input](#why-eight-messages-took-half-a-second) | [Controlled](#interleave-launches-on-the-controlled-machine), [direct Pi](#direct-pi-and-the-550-ms-target), [Node](#node-critical-path-and-provider-time), [steering](#eight-inputs-to-a-team-of-64) |
| Finishing work | [Settlement](#settlement-experiments), [supervisor stops](#concurrent-supervisor-stops), [queued children](#when-many-children-finish) | [Cancellation](#cancellation-and-handoff-on-the-final-source), [idle ownership](#after-five-large-queues), [batch release](#fan-in-batch-release-and-queue-throughput) |
| Startup | [Module costs](#which-imports-account-for-half-a-second), [installed workers](#installed-workers-through-shutdown), [first tool](#measure-the-first-real-tool-from-the-provider) | [Packages and runtimes](#compatibility) |
| Long sessions | [Verification](#first-verified-replay), [follow-ups](#why-the-eighth-worker-waits-longer-in-a-continuing-session), [pages](#serial-paging-across-the-cache-boundary) | [Recovery and differential cases](#behavior-and-recovery) |
| Workspaces | [Preparation and patching](#cost-of-independent-worktrees) | [Application and rollback faults](#behavior-and-recovery) |
| Terminal | [Narrow screens](#narrow-terminals-and-native-cards), [reconnect](#reconnect-resize-and-launch-under-load), [search](#editing-a-search-across-finished-work) | [Input to visible output](#from-fleet-input-to-visible-output) |

See [remaining work in order](#remaining-work-in-order) for the next decisions.

These are selected comparisons with v0.2.2 at the implementation
stages named in the linked sections. Times are medians in ms.
The ratio is the median of matched pairs. Each row uses at least
five pairs. The rows overlap and their ratios cannot be multiplied.

| Scripted operation | v0.2.2 | Branch | Paired | What the timer covers |
| --- | ---: | ---: | ---: | --- |
| [64-worker direct Pi](#direct-pi-and-the-550-ms-target) | 1,106 | 849 | 1.25× | Command to first provider request p95, target 550 ms |
| [64 workers in Node](#node-critical-path-and-provider-time) | 2,326 | 1,396 | 1.79× | First settled result on the instrumented profile |
| [Eight inputs while 64 workers launch](#eight-inputs-to-a-team-of-64) | 474 | 170 | 2.79× | Steering to provider p95 |
| [10,000 queued children](#ten-thousand-queued-children-against-v022) | 86,767 | 7,480 | 11.68× | Full process through saved verification and exit |
| [Same team, cancellation](#ten-thousand-queued-children-against-v022) | 45,217 | 4,956 | 9.13× | Request through all results |
| [256 simultaneous readers of one 12 MB result](#serial-paging-across-the-cache-boundary) | 6,150 | 57 | 105.89× | Cold first pages in a single burst, 18.45× through exit |
| [Read an entire 12 MB result](#why-a-small-page-could-keep-megabytes-alive) | 23,755 | 1,394 | 16.49× | Consume each page immediately and verify reassembly |
| [Switch between two open 100k runs](#switching-and-concurrent-saved-readers) | 4,593 | 173 | 27.23× | Four switches after opening both |
| [First saved read, mixed 100k](#first-verified-replay) | 1,702 | 1,400 | 1.16× | Empty process cache |
| [First freeze, 10,000 dirty files](#cost-of-independent-worktrees) | 5,338 | 5,238 | 1.02× | No reliable gain |
| [Compact widget over 50,000 finished rows](#four-active-rows-on-a-long-run) | 44.23 | 0.17 | 271× | In-memory composition p95, excluding first frame |

The long-session cost has several sources. With eight workers over
128 rounds the release gained about 46 ms on the way to the provider.
[The trace](#why-the-eighth-worker-waits-longer-in-a-continuing-session)
splits that increase between command acceptance, waiting for setup
and work inside setup. The store was busy 95–97% of the time.
Restoring longer sessions and rechecking their artifacts holds up
other workers. Storing a single growing transcript reduced some late
costs but increased early delays and nearly doubled the bytes retained.

For correctness, start with the [large-record comparisons](#receipt-equality-and-large-records),
[launch cancellation](#cancellation-between-intent-and-dispatch),
[saved readers](#switching-and-concurrent-saved-readers),
[approved searches](#keep-the-result-page-count-the-rest) and
[workspace copies](#cost-of-independent-worktrees). The investigation
log includes negative results and trials with diagnostic shortcuts.
Only changes on the branch are part of the candidate.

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

### Which work blocked the loop

The Node 26.14 CPU profile in `release/fanout-64-cpu` attributes 391
samples to Pi's synchronous PATH check and 321 to starting ripgrep
itself. The listing tool also made one stat call per entry in order,
up to 25,600 calls in this workload. The run recorded 196 ms of GC
and a 63 ms p99 timer delay. These are diagnostic samples. The
uninstrumented Node 26.14 cell in `release/node-26.json` took 1,728 ms
to reach command p95 and 2,524 ms through cleanup. The corresponding
native Pi cell in `release/pi-26.json` took 1,076 and 1,745 ms. The
native launcher has its own runtime. Both runs report Pi SDK 1.5.0.

I isolated executable resolution with a link to the same ripgrep binary
in a disposable agent directory. All 128 searches still ran. On tmpfs
the Node 24.19 p95 fell from 1,880 to 1,373 ms and the first settlement
from 2,302 to 1,701 ms. Using directory entry types as well gave
1,399 and 1,639 ms. See `screen-node/summary`. The native Pi setup
median was still 103 ms with both changes in `screen-pi/summary`.
The link is diagnostic only. Piñata must leave the user's agent
directory, SDK and PATH alone.

### Competing launch designs

These are single 64-worker screens on tmpfs with the same Pi launcher.
The patches and resource reports are in each mode directory. Reproduce
the modes with `lab2/{screen,pipe,join,stages2,actual,priority,inline,mix,search-exp}.sh`
and the saved patches. The unmodified wrapper remains the gate.

- In `screen-pipe/`, instruction capture during enrollment took setup
  from 108 to 80 ms. Synchronous ownership checks alone took 110 ms.
  Issuing usage, response completion and context observations together
  delayed stop p95 from 31 to 76 ms. The combination of parallel checks,
  shared discovery, overlapping capture and grouped observations still
  took 99 ms in setup. Keep ownership checks asynchronous.
- In `screen-join/`, one writer turn for workspace preparation and
  launch intent cut spawn time but left setup at 114 ms. A yield before
  tools did little. The first version of the enrollment experiment
  rejected the idle profile's follow-ups. The failed cell remains in
  `screen-stages/`. The correction in `screen-stages2/` recorded the
  model and enrollment together after creating a session. Setup took
  66 ms. Delaying the enrollment barrier would also complicate failure
  recovery. Keep that barrier ahead of worker effects.
- In `screen-actual/` the first direct search implementation reached
  675 ms command p95. That version still used Pi's original directory
  tool. Adding the directory change and overlapping capture gave 83 ms
  setup, 722 ms command p95 and 889 ms to first settlement.
- In `screen-priority/`, shrinking speculative reservation groups as
  unfinished launches accumulated and joining waiting observations
  brought setup to 31 ms and first settlement to 525 ms. Command p95
  rose to 976 ms and journal sync groups to 192. The existing launch
  gate alone would reward that trade. Reject this version. Waiting on
  short timers or yielding within session construction also failed to
  improve both ends of the run.
- A loader for explicit inline extensions skipped the package scan.
  It still took 81 ms in setup with capture overlapped, and would need
  to duplicate part of Pi's registration API. See `screen-inline/`.
  Keep Pi's loader. The first scripting errors in `screen-join/` and
  `screen-inline/` matched two code sites. Reruns used the corrected
  edits in `screen-stages2/` and `screen-mix/`.

The Pi trace uses a 1 ms timer and labels the entire interval when the
gap exceeds 3.5 ms. That bounds delayed turns and includes normal time
between callbacks. It cannot identify the responsible code on its own.

### Worker tools

Use Pi's listing definition with per-call directory entry types. Keep
stat for links, inaccessible directories and ambiguous names. Use Pi
unchanged for limits through 16. Yield every 128 hits. Ordinary PATH
searches now start ripgrep once and await exit even on abort. Keep
Pi's definition, rendering, installation, path aliases, custom binaries
and context searches. Binary matches that need file reads fall back to
a second search with Pi. Neither optimization applies on Windows or
with external extension paths.

Seven alternated pairs in `tools-yield/summary` used Node 26.14, Pi SDK
1.5.0 and Btrfs. The paired column gives median release time divided
by candidate time and the full range across pairs. Times are ms. The
outer command includes loading and exit. All output hashes matched.
The first harness in `tools-pairs/` incorrectly expected the 5,000 rows
to fit in one tool reply. The rerun checks Pi's byte truncation metadata.

| Work                               | Release | Candidate |            Paired | Outer command |   Timer p99 |
| ---------------------------------- | ------: | --------: | ----------------: | ------------: | ----------: |
| List 30 directories of 500 entries |     240 |        36 | 6.88× (5.98–7.05) |     651 → 439 | 1.14 → 2.03 |
| List 5,000 entries ten times       |     747 |       104 | 7.22× (6.48–7.37) |   1,149 → 514 | 1.38 → 3.04 |
| Return one entry 30 times          |    10.6 |      10.4 | 1.03× (0.91–1.30) |     420 → 425 | 1.15 → 1.19 |
| Search 500 files 50 times          |     561 |       420 | 1.34× (1.32–1.35) |     985 → 829 | 3.99 → 3.45 |

Without the yield, wide listings took 106 ms with a 13 ms timer p99.
Lists still spend more time in one turn than the release. See
`tools-recheck/`. The five Node service pairs in `v2-tools-service/stats`
measure that earlier version with no yields. At 64 workers, command
p95 fell from 1,826 to 1,374 ms, paired 1.31× (1.27–1.35). First
settlement fell from 2,235 to 1,715 ms and both subsequent request
gaps at p95 fell from roughly 190 to under 80 ms. Cell wall fell from
2,602 to 2,039 ms, CPU from 2,991 to 2,456 ms and p99 loop delay from
38 to 30 ms. Peak RSS was 234 and 232 MiB. Stop and notification p95
rose from 63 to 64 and 56 to 59 ms. Eight-worker launch varied too
much to claim a gain. At one worker first request took 46 and 41 ms.

With the tool changes, one worker at the 64-worker p95 spent 57 ms
in admission, 821 in the queue, 253 in preparation and 243 in setup.
Enrollment, instruction capture and model recording accounted for
60, 117 and 59 ms of that setup. See `v2-tools-service/rows`. A
faster queue alone would leave work on both sides of the 550 ms
target. The direct Pi profile must be measured separately.

### Idle ownership on the release

`lab2/long-host.sh host-release "$R/before" 5` ran the full queue five
times in one Node 26.14 process. Each run produced 26,001 journal
frames and about 75.9 MB of evidence. Time inside the cell ranged
from 28.1 to 31.0 seconds and whole calls from 39.1 to 43.2 seconds.
These include the original log delivery checks. GC took 0.95–1.03
seconds per call. The benchmark still held the results when it
reported 41.6 MiB of collected growth in the first run and 34.9–35.1
in later runs.

After callers released the results and two explicit collections, live
heap measured 53.02, 53.02, 53.11, 53.29 and 53.47 MiB. Two seconds
later it was 52.55 MiB, up from 45.84 at startup. RSS fell from 396
to 237 MiB at idle. V8 found no live runtimes, stores, backends, Pi
sessions, session managers or loaders. Weak references cleared, no
active resources remained and process listener counts were unchanged.
The descriptor count rose once by one. A repeat with two eight-worker
teams in `host-fds/` identified the extra descriptor as `/dev/null`.
See `host-release/{log,resources.json,gc.json}` and `lab2/host.py`.
These runs show a warm footprint and persistent on-disk history.
They cannot exclude slower growth or retention within one open run.

### Where synchronous work moved the delay

The 64-worker Pi screens in `screen-turns/` start at `e586c2f`.
Overlapping capture with enrollment took setup from 105 to 85 ms.
Synchronous journal writes alone then took 80 ms, synchronous metadata
checks took 89 ms and synchronous writes with both syncs took 76 ms.
Running all these operations, ownership checks, discovery and artifact
readback synchronously took command p95 from 666 to 253 ms. It also
pushed setup to 146 ms and p99 loop delay to 111 ms. First settlement
took 862 ms instead of 842. Reducing reservations under pressure and
joining the writer gave 35 ms setup but 840 ms command p95. Reject
synchronous storage. All screens retained the actual file and directory
syncs, per-record hooks and before/after comparisons.

`lab2/spool.sh` isolates only the process startup and line collection of
each search in a small thread. It loads no SDK and starts one ripgrep per
request. The first tests in `screen-exec-{node,pi}/` reached 987 and
583 ms command p95. A conflicting experiment name stopped the next
modes. Reruns in `screen-exec{node,pi}2/` opened the thread at the
second overlapping session and joined it at last disposal. In Pi one
thread reached 576 ms and two reached 583 ms, with setup still above
65 ms. In Node one thread took command p95 from 1,235 to 1,022 ms and
first settlement from 1,467 to 1,235 ms. CPU rose from 2,043 to 2,261 ms
and peak RSS from 296 to 328 MiB. Two threads took 2,448 ms CPU. These
are single screens. Keep that complexity out of the backend for now.

### Settlement experiments

`screen-endings/summary` compares adjacent records sharing a journal
barrier on Node 26.14 and Btrfs. All six cells retained 26,001 revisions
and 8,007 artifact file syncs. One cell per design, with timings in
seconds, gives the following estimates. Early cells overlapped short
test commands. The outer measurement includes startup and evidence.

| Added to the preceding design                | Journal syncs | Queue | Outer | Stop p95 in ms |
| -------------------------------------------- | ------------: | ----: | ----: | -------------: |
| Release                                      |         5,937 | 29.85 | 41.13 |           31.5 |
| Outcome, checkpoint and finalizing together  |         5,106 | 27.07 | 40.11 |           24.9 |
| Include cleanup intent                       |         5,019 | 28.90 | 42.07 |           31.7 |
| Record both cleanup observations together    |         4,463 | 26.66 | 38.20 |           36.2 |
| Overlap enrollment with instruction capture  |         4,060 | 27.06 | 38.09 |           32.1 |
| Queue usage, completion and context together |         3,279 | 24.69 | 38.58 |           31.0 |

The last design still spends 5.1 s inside artifact directory sync
intervals. These intervals may overlap other work. Before adopting a
group, check cancellation during sync, incomplete evidence, shutdown
and whether it delayed another worker's control.

### Simultaneous first reads

The file-backed reader in `lab2/fan-pages.mjs` asks for the first
dependency page or the first tool continuation. Every call checks
the grant or cursor and the reply. Every cell also replaces a file
with changed bytes, restores its timestamps, checks rejection, repairs
it and reads again. Use `lab2/fan-pages.sh` and `lab2/pages-table.py`.
"Cold" here means a new reader and empty verification cache. The file
has just been written and can be in the OS cache.

In `page-costs/`, 64 simultaneous first reads of a 6,002,470-byte
dependency requested 384 MB. The release charged both UTF-8 and decoded
text to its 16 MiB budget, so the result never fit. The CPU profile
under `page-serial/` spent 303 samples in the dependency decoder, 223
in UTF-8 conversion and 167 in hashing. Even one caller walking all
pages took 719 ms at 5.5 MB, 7,090 ms at 6 MB and 32,713 ms at 12 MB.

Combine cold requests only for the same private file reader, digest and
size, before the first open. Remove the pending entry before I/O starts.
Calls arriving during the read must open again. Warm continuations still
check every byte independently through EOF. Wrappers and custom ports
still supply bytes per request. No timestamp substitutes for content.
The result contains only private decoded data. Grants, page offsets,
signatures and assignment identity checks remain per caller.

`page-join/stats` has seven fresh-process pairs per row. `page-wide/stats`
has five at 128 and 256. Node 26.14 and Btrfs, with the same release and
candidate dependencies. Each caller reads one page in a synchronous
burst. The outer command also covers loading, fixture creation, integrity
checks and exit. Rows show medians in ms and the paired range.

| Artifact          | Readers | Release | Shared read |               Paired | Peak RSS in MiB |       Outer |
| ----------------- | ------: | ------: | ----------: | -------------------: | --------------: | ----------: |
| Dependency 1.2 MB |       1 |    8.14 |        8.03 |    1.00× (0.92–1.22) |         92 → 91 |   194 → 192 |
| Dependency 1.2 MB |       8 |    9.71 |        8.75 |    1.10× (0.90–1.24) |        100 → 92 |   199 → 192 |
| Dependency 1.2 MB |      64 |   31.14 |       10.45 |    2.88× (2.68–3.05) |        164 → 92 |   219 → 193 |
| Dependency 6 MB   |      64 |     713 |          24 | 30.42× (28.15–32.49) |       992 → 139 | 1,000 → 265 |
| Dependency 6 MB   |     128 |   1,348 |          28 | 48.57× (45.55–58.18) |     1,723 → 141 | 1,663 → 276 |
| Dependency 6 MB   |     256 |   2,932 |          32 | 89.94× (87.23–94.61) |     3,257 → 149 | 3,331 → 272 |
| Tool 4.2 MB       |      64 |   60.87 |        9.90 |    6.16× (5.18–6.93) |       370 → 130 |   320 → 253 |

At 256, CPU fell from 3,923 to 35 ms, maximum timer delay from 2,638
to 25 ms and first page latency from 207 to 32 ms. The paired gain
through exit was 12.34× (11.76–12.64). At 64, warm 1.2 MB dependency
reads took 22.7 and 23.4 ms. Warm tool reads took 39.8 ms on each
side. The smaller cold dependency burst saw maximum delay increase
from 5.9 to 6.8 ms. These are calls against one artifact in one host.
They say nothing about throughput for 256 independent jobs. Cases
spread over time still need a better representation for large results.

### Serial paging across the cache boundary

The release budget includes both the verified bytes and twice the
decoded string length. At 5.5 MB this fixture fit but left no room for
a reusable block. At 6 MB each page needed another digest, decode,
JSON parse and schema validation. `page-simple/` tested keeping only
verified bytes and the assignment key. That reduced 6 MB traversal
to 2.64 seconds, but still decoded all 6 MB per page. At 12 MB it
took 17.65 seconds. See `lab2/{dep-simple.py,simple-run.sh}`.

For large valid UTF-8 results, keep the verified source and two
32-bit positions every 12,000 UTF-16 units instead. One gives the
start in bytes, the other the exact character offset after backing
up over a split surrogate pair. Decode at most two blocks for an
arbitrary seek. Preserve the original decoder for malformed UTF-8.
Account for the index and scratch space within the same cache limit.
The initial test in `page-index/` left no room for the scratch block
at 5.5 MB. The revised decoder reserves that space when possible.

`page-sparse/stats` reports five alternated Node 26.14 pairs per
size. Each traversal keeps the returned pages and verifies exact
reassembly. Times are ms. The 12 MB case still read 11,458 MiB on
each side. Full-byte comparison remains the floor for independent
continuations under the current storage contract.

| Summary bytes, roughly | Pages |  First page |      All pages |               Paired |            CPU | Peak RSS in MiB |
| ---------------------- | ----: | ----------: | -------------: | -------------------: | -------------: | --------------: |
| 1.2 MB                 |   101 |   8.1 → 7.7 |        42 → 41 |                1.01× |        45 → 45 |         96 → 95 |
| 5.5 MB                 |   459 | 19.8 → 20.7 |      710 → 318 |    2.10× (1.75–2.36) |    1,322 → 335 |       218 → 173 |
| 6 MB                   |   501 | 21.1 → 22.2 |    6,445 → 371 | 17.34× (16.49–18.27) |    7,893 → 388 |     5,941 → 185 |
| 12 MB                  | 1,001 | 39.4 → 40.2 | 30,660 → 1,517 | 20.06× (17.62–21.16) | 37,009 → 1,567 |    18,934 → 258 |

At 12 MB, traversal standard deviations were 626 and 153 ms.
The whole command fell from 32.92 to 1.88 seconds, paired 17.55×
(15.54–18.65). Timer p99 fell from 44 to 1.1 ms and GC from 1,228
to 13 ms. Retaining the returned pages added 23.6 MiB of collected
JS heap on the candidate. The release retained more than 11 GiB
outside that heap. Independent process sampling confirmed the
peak. Check how much of that came from holding the returned strings.

With both changes, 64 simultaneous first reads of the 6 MB result
took 742 and 26 ms, paired 27.97× (26.44–30.87). At 12 MB and 256
readers the same operation took 6,150 and 57 ms, paired 105.89×
(90.18–113.01). Standard deviations were 86 and 6 ms. CPU fell from
8,229 to 61 ms and peak RSS from 6,469 to 227 MiB. First reply took
402 and 57 ms. The whole command took 6,812 and 381 ms, paired
18.45× (17.21–19.84). These figures include the shared cold read
above. They do not multiply the earlier ratios.

### Why a small page could keep megabytes alive

V8 can represent a substring as a view of its parent. In
`page-live/`, 32 independent reads of the first page of an 18 MB
dependency kept 552 MiB of external memory alive after collection.
Both the release and the first index prototype still decoded a whole
string for each page beyond the cache limit. The simpler remedy in
`page-detach/` copied the returned text. That brought external memory
down to 2.75 MiB, but took 1,508 ms against 1,601 ms on the release.

Keep only the small index when the source exceeds the limit. Check
the full input against the digest on every independent read. Attach
the verified bytes to the index for this call alone. The cache still
holds at most 32 entries and charges metadata against its 16 MiB limit.
The reader copies an uncached malformed UTF-8 slice to release its
parent. Valid UTF-8 uses the indexed path for large results.

Five Node 26.14 pairs in `page-metadata/stats` retained 2.70 MiB of
external memory in that test. Peak RSS fell from 1,318 to 253 MiB and
CPU from 1,985 to 614 ms. Elapsed time fell from 1,569 to 459 ms,
paired 3.43× (2.75–3.54), and through exit from 2,029 to 817 ms.
The first reply **slowed** from 58 to 65 ms and maximum timer delay
rose from 50 to 54 ms. Large first reads still need to validate the
whole result and now also build an index.

To remove retained pages from the comparison, consume each page
immediately and check its exact bytes and the full digest. The same
directory includes five alternating pairs per size. Times are ms.
Standard deviations for 12 MB were 748 and 50 ms.

| Stream | Release | Indexed |               Paired |   Through exit | Peak RSS in MiB | Max timer delay |
| ------ | ------: | ------: | -------------------: | -------------: | --------------: | --------------: |
| 6 MB   |   5,721 |     370 | 15.54× (14.58–15.69) |    5,967 → 602 |       303 → 156 |         20 → 18 |
| 12 MB  |  23,755 |   1,394 | 16.49× (16.14–17.16) | 24,092 → 1,690 |       415 → 240 |         38 → 34 |

Copying every returned string slowed the 1.2 MB traversal in all five
pairs (41 to 44 ms). Restricting the copy to uncacheable malformed
text gave mixed results in `page-narrow/stats`. Across nine pairs the
medians were 39.5 and 41.6 ms, paired 1.02× (0.75–1.21). No clear
small-file gain. All 67 focused tests passed, including a custom reader
that mutates a byte outside the requested page, repairs it and attempts
to reuse the same digest for a different assignment.

### How much of capture can run before enrollment?

`screen-guard/` repeated the 64-worker Pi experiment with explicit
ordering checks. Issuing the whole instruction capture at once gave
86 ms setup, but could publish a snapshot even after enrollment failed.
Waiting for the enrollment receipt before any artifact write gave 107
ms, against 105 on the unmodified tool branch. Combining identical
pending puts still gave 107 ms. Reading the immutable loadout earlier
gave 96 ms. Starting discovery alongside the definition read gave 111.
A search thread plus delayed enrollment reached 63 ms and 615 ms
command p95. A patch matched two sites and stopped the last experiment.
The corrected version in `screen-guard2/` also changed how reservations
join observations. It reached 43 ms and 671 ms. Keeping the durable
enrollment boundary gave at least 80 ms setup. None met both limits.
Retain enrollment before worker effects.

### Checking the settlement result in isolation

`lab2/compare.sh` and `lab2/last.py` isolate the final stages in
`screen-last/summary`. Two rotations with the tool changes on both
sides, Node 26.14, Btrfs. The control queues took 26.59 and 30.01 s.
The outcome, its own session checkpoint and finalization in one
record group took 31.97 and 29.77 s. The first result arrived at
1,874 and 1,116 ms vs 862 and 886. Including both cleanup observations
took 28.18 and 31.73 s. Combining the cleanup intent as well took
29.97 and 26.04 s, despite 4,673 and 4,462 journal syncs vs 5,661
and 5,887. Issuing response observations at once took 29.90 and
28.22 s. It can also acknowledge a closed response after its usage
was rejected. All ten queues retained 26,001 revisions, closed and
released their resources. Reject all four designs. The evidence does
not justify changing error or cancellation boundaries.

### Switching and concurrent saved readers

`history-base/` contains new fixed and mixed histories at 1k, 10k
and 100k revisions. Fixed runs have one completed worker followed by
capacity changes. Mixed runs have 40 responses per worker, with 1,000
workers at 100k. `history-before/` rechecks the projection digest and
journal on both fresh read-only and owning opens. The owner still
writes a checkpoint and releases its claim at close.

On the release, opening run B dropped the verified prefix for run A,
even with A still open. Also, concurrent readers could each verify and
replay the entire run. In `read-first/`, keeping A's verification state
cut six switches between 10k and 1k from 346 to 14 ms. Sharing the first
open alone took 343. For eight simultaneous readers of a mixed 10k
journal, sharing cut 1,239 to 226 ms. Retention alone took 1,246.
Starting the readers one event loop turn apart beat the pending group.
Waiting for the first open and rechecking the prefix brought that case
from 1,331 to 296 ms. These are single runs with prototype patches.

Keep a weak reference to the newest verified view of up to eight runs.
Limit the combined journal size covered by live indexes to 128 MiB,
or one larger run as before. This is a bound on indexed input bytes,
not the heap used by the reader. Discard the old request set on eviction.
Share a check only before its manifest read. Later callers for that run
wait for the preceding attempt, then perform a fresh check even if that
attempt failed. Verify the manifest, journal bytes, references, chunks
and current owner. Every caller gets separate capabilities, queries and
cursors. The on-disk format is unchanged.

`lab2/read-pairs.sh` ran five alternating fresh-process pairs on Node
26.14 and Btrfs. Each reader opens a source, gets its snapshot and reads
the last ten events. Switching starts with both sources open. Cold means
no saved view in the process. Staggered reads start one turn apart.
The outer column also includes process startup, preparation, explicit
GC, digest checks and exit. See `read-pairs/stats` and the individual
resource reports for spread, CPU, descriptors, memory and timers.

| Work                                | Release ms | Branch ms |               Paired |      Outer ms | Peak RSS in MiB |
| ----------------------------------- | ---------: | --------: | -------------------: | ------------: | --------------: |
| Six switches, fixed 10k and 1k      |        352 |      13.8 | 25.10× (22.41–31.52) |     691 → 349 |       176 → 124 |
| Four switches, mixed and fixed 100k |      4,593 |       173 | 27.23× (25.99–28.60) | 7,697 → 3,157 |       582 → 334 |
| 64 cold readers, mixed 1k           |        981 |        52 | 19.23× (17.73–19.69) |   1,198 → 247 |        235 → 96 |
| 16 cold readers, mixed 10k          |      2,284 |       215 | 10.46× (10.16–10.89) |   2,593 → 485 |       328 → 124 |
| 16 staggered, mixed 10k             |      2,332 |       223 |  10.37× (9.98–10.73) |   2,636 → 510 |       328 → 125 |
| 16 warm readers, mixed 10k          |         86 |         9 |   9.67× (8.83–10.14) |     569 → 495 |       139 → 126 |
| Eight cold readers, fixed 100k      |      7,153 |     1,005 |    7.00× (6.80–7.49) | 7,461 → 1,212 |       695 → 227 |
| Six serial opens, mixed 10k         |        253 |       253 |    0.99× (0.95–1.05) |     461 → 474 |       128 → 128 |

At 100k the four switches read 187 MiB on each side. CPU fell from
5,601 to 264 ms. Standard deviations for elapsed time were 79 and
6 ms. Maximum timer gaps fell from 470 to 4 ms. Initial preparation
took 2,452 and 2,497 ms, so the paired gain through exit was 2.38×.
The single-run project catalog already keeps open sources. These
numbers represent independent requests to reopen, not moving focus
between two existing tabs. A single cold reader still pays full replay.

`lab2/read-red` and `lab2/read-tests` show the two new failures before
implementation and 94 passing tests afterward. One test changes the
manifest between readers. The late request sees the invalid manifest.
The timing harness retained its final reader on both sides. Repeating
the test outside that stack in `read-lifetime/` cleared every weak
reference in six rounds of 24 readers. With one reader deliberately
held per run, collected heap at round six was 19.5 vs 20.9 MiB.
Releasing them left 12.8 vs 13.7 MiB and 21 descriptors on both sides.

### First verified replay

Every cold reader still has to verify the journal and its references.
Full replay already owns every table, yet it copied the outer state,
cloned the input and visited the scheduler on every response event and
capacity change. Neither event changes the index. The only new values
retained are scalar. Reuse the private projection in just these cases.
Keep the ordinary revision and lifecycle checks. Clone a starting
checkpoint once. Tail replay and live callers still see their previous
state unchanged.

In three rotations in `private-replay/table.txt`, mixed 100k open took
1,608 ms on the release, 1,511 with the private projection but deep
copies, 1,362 with shallow copies and 1,423 without a copy. Fixed 100k
took 974, 896, 810 and 809 ms. The last variant also led on the long
single-worker run. The first study left this idea in the lab. Restricting
it to two transitions keeps the implementation small enough to test
against the live reducer.

`lab/history.sh` used seven release fixtures from `history-base/` on
Btrfs. Each Node 26.14 process opens the same run, compares the state
and checks the journal and manifest digests. Saved opens have no writer.
Owner opens include checkpoint verification and recovery. Times are
medians in ms. The paired columns give the median ratio and range.
`replay-pairs/` has five pairs. `replay-extra/` adds six where timings
varied. `lab2/replay-both.py` combines them in `lab2/replay-stats`.

| Shape and revisions | Pairs |         Saved |            Paired |         Owner |            Paired |
| ------------------- | ----: | ------------: | ----------------: | ------------: | ----------------: |
| Fixed 1k            |     5 |       64 → 65 | 1.07× (0.92–1.14) |       68 → 60 | 1.16× (0.96–1.25) |
| Mixed 1k            |    11 |       60 → 59 | 1.03× (0.84–1.17) |       71 → 69 | 1.05× (0.92–1.14) |
| Fixed 10k           |    11 |     170 → 147 | 1.14× (0.98–1.27) |     173 → 156 | 1.10× (0.95–1.29) |
| Mixed 10k           |     5 |     222 → 195 | 1.14× (0.99–1.23) |     261 → 232 | 1.05× (1.01–1.21) |
| Long 10k            |     5 |     176 → 163 | 1.08× (1.03–1.22) |     202 → 179 | 1.13× (1.03–1.24) |
| Fixed 100k          |    11 |   1,070 → 954 | 1.20× (0.92–1.62) |   1,080 → 972 | 1.23× (0.89–1.30) |
| Mixed 100k          |    11 | 1,702 → 1,400 | 1.16× (1.06–1.52) | 2,061 → 1,852 | 1.12× (1.06–1.25) |

On mixed 100k, saved open CPU went from 2,290 to 1,927 ms, peak RSS
from 256 to 254 MiB and standard deviation from 185 to 154 ms.
Through exit took 2,042 and 1,744 ms. The corresponding owner figures
were 2,680 to 2,531 ms CPU, 347 to 341 MiB, 288 to 226 ms standard
deviation and 2,474 to 2,253 ms through exit. No clear win at 1k.
The new regression test counted 97 deep copies before and one after.
It checks response ordering, a skipped revision, a special property
name, capacity, readiness and checkpoint isolation after failed replay.
All 188 focused tests passed. See `lab2/fold-{red,check,tests}`.

### Stopping the search process and buffering its output

`lab2/reap.sh` compares line buffering, earlier pipe closure, a search
thread and the number of internal ripgrep threads. Each request still
runs a separate search. In one native Pi 1.5.0 run on tmpfs, line
buffering took command p95 from 652 to 610 ms and two internal threads
took 580 ms. The best combination, one helper with one internal thread,
reached 500 ms but still took 76 ms in setup. Node needed 2,386 vs
2,031 ms CPU and 341 vs 301 MiB peak RSS for a 1,211 to 1,122 ms change.
See `screen-reap-{pi,node}/summary`.

Three more rotations on Btrfs took native Pi p95 from 911 to 765 ms,
setup from 163 to 133 and first settlement from 1,168 to 1,005.
Notification p95 rose from 55 to 58 ms. The last rotation overlapped
short test commands. See `screen-reap-disk/summary`. These screens
do not justify a second process owner or a change to search parallelism.

### What a process loads before reaching a tool

`process-first/summary` traces a surviving process on Node 24.19. Two
diagnostic rotations, each with a new compile cache and a second run
using that cache. OS file caches may be warm throughout. From command
to first callback took 939 and 786 ms. Reattaching took 7.5 and 6.8 ms.
Cancellation took 200 and 217 ms. The family of three processes used
81 descriptors and peaked at 410 and 354 MiB. Including handoff, reattachment,
an idle window, cancellation and exit took 2,758 and 2,537 ms. CPU was
1,984 and 1,544 ms.

In separate instrumented runs, the first reply requested a real file
read. The second request had to include the result. The guardian
received authorization at 179 and 129 ms. The worker started at 187
and 136 ms and finished module loading at 802 and 696 ms. Local model
refresh completed at 858 and 752 ms. The model observation reached its
barrier at 881 and 777 ms. Provider entry came at 890 and 785 ms. The
tool ran at 892–895 and 788–790 ms. The next request followed at 896
and 792 ms. See `lab2/process-{turn.sh,marks.py,turn.py}`. The worker
still spends most of its first turn importing the SDK and its own
dependencies. Prestarting a worker would move this cost to a different
part of the command and change the enrollment boundary.

### Preparing the installed TypeScript loader

In `lab2/installed-native/`, Node 22.19, 24.19 and 26.14 all refused to
strip TypeScript in node_modules even with an explicit format hook.
Keeping each source URL and peer import intact, three Node 24.19
rotations in `build-installed/` measured 235 ms for a cold root import.
Precompiled neighbors took 174 ms, a table of JavaScript sources took
172 and a compressed table took 173. All three nearly doubled the
compressed size of the engine, manifest and CLI. In `build-source/`,
native TypeScript with a warm compile cache was already faster than
the tables. Leave native loading alone.

Instead record just the byte ranges that Node blanks or replaces with
a semicolon. Key by the SHA-256 of the original file and verify the
result against the SHA-256 of Node's output before using it. Retain
the same source URL, declarations, module graph and original TypeScript.
An absent or broken index, an edited source or an unsupported transform
uses the existing stripping hook. No new dependency or install script.
Only the isolated package staging step adds the index. An ordinary
`npm pack --ignore-scripts` from the checkout still works without it.

`build-map-{22.19.0,24.19.0,26.14.0}/` compared this change alone on
release source. All three generated the same index. In seven 24.19 pairs
the warm root import went from 202 to 133 ms. Preparing the index once
took 156 ms including startup. `lab2/pack-start.sh` then compared
actual local npm tarballs with all branch changes to this point.
The release used 2,544,423 bytes, the branch 2,595,496. Packing, including
npm's file preview and copying, took 575 vs 1,251 ms, 715 vs 1,645 ms
CPU and 185 vs 219 MiB peak RSS. A second build took 1,320 ms and
produced an identical tarball. See `pack-trials/{summary,*.build}`.

Seven alternating pairs on Node 24.19. Cold means a fresh empty compile
cache for that trial, warm means another fresh process using that cache.
Times in ms include exit. The result lookup uses the same 1k journal.
Open creates and closes the host. Each command checks output or exports.

| Installed path |      Cold |            Paired |      Warm |            Paired |  Warm CPU | Warm peak MiB |
| -------------- | --------: | ----------------: | --------: | ----------------: | --------: | ------------: |
| Contracts      | 152 → 114 | 1.33× (1.30–1.48) |  128 → 94 | 1.39× (1.30–1.55) | 221 → 120 |      102 → 76 |
| Public API     | 253 → 175 | 1.44× (1.35–1.52) | 211 → 141 | 1.52× (1.39–1.66) | 370 → 186 |      111 → 86 |
| Schema         | 217 → 158 | 1.37× (1.25–1.46) | 185 → 123 | 1.49× (1.33–1.52) | 320 → 163 |      110 → 80 |
| Result         | 273 → 198 | 1.36× (1.30–1.45) | 234 → 176 | 1.32× (1.27–1.45) | 405 → 243 |      126 → 99 |
| Open           | 939 → 834 | 1.10× (1.00–1.16) | 666 → 602 | 1.10× (1.01–1.21) | 986 → 759 |     200 → 180 |

Cold standard deviations were 8 and 6 ms on root import and 25 and 43
on open. The package smoke installed a local tarball, first exercising
the CLI without optional peers and then completing 40 scripted commands
with native Pi 1.5. No tag or registry operation. The new loader test
failed on the original loader, then passed on all three Node versions.
It compares exact output, edits the source, damages the digest and
truncates the index. See `lab2/loader-*` and `loader-install-24/`.

### Installed workers through shutdown

`lab2/process-packed.sh` runs the same backend fixture from outside
each installed engine. Each trial starts a surviving worker, waits
800 ms at idle, checks six inputs and retries, requests six checkpoints,
hands off ownership after the third input, reattaches and cancels.
The final proof checks observation order, retained receipts, cancelled
outcome and confirmed cleanup. `process-packed/` has five pairs.
`process-packed-more/` adds seven after a noisy stop result.
`lab2/process-packed-stats` combines all 12. Times are in ms.

| Cache | First callback |            Paired |  Reattach |    Cancel |  Through exit |           CPU | Peak family MiB |
| ----- | -------------: | ----------------: | --------: | --------: | ------------: | ------------: | --------------: |
| Cold  |      931 → 894 | 1.06× (0.88–1.13) | 6.6 → 7.0 | 214 → 217 | 2,777 → 2,719 | 2,059 → 1,802 |       413 → 372 |
| Warm  |      890 → 841 | 1.08× (0.97–1.10) | 6.4 → 6.3 | 214 → 222 | 2,704 → 2,619 | 1,991 → 1,751 |       414 → 357 |

Cold first-callback standard deviation rose from 40 to 53 ms and warm
from 32 to 37. Median host CPU during idle increased from about 1 to
1.3 ms. All trials saw three processes and 81 descriptors at idle.
No sampled descendants survived. The warm stop ratio was 0.95×
(0.85–1.06). In `lab2/process-phases`, file timestamps put 25 vs 32 ms
between cancellation and the outcome file. The delay between guardian
status and armed proof was 95 ms on both sides. These are approximate
write times, not sync receipts. Test process scanning separately.
All three Node versions passed the final package smoke with the
additional check that npm preserved the original file list, sizes and
modes. See `loader-pkg-*/package.log`.

### Concurrent supervisor stops

Each POSIX guardian waits for its grace period before arming the
stop record. During that time the host repeatedly scanned every
process, once per stopping supervisor. Earlier work found little
benefit from waiting for disconnect with a single payload. At 32
payloads the host could spend the entire grace period scanning.

In `stop-designs/`, two diagnostic rotations at 32 took 461 ms on
the release, 562 waiting for disconnect, 659 checking guardian PIDs
first and 406 sharing scans requested on the same turn. Waiting and
sharing together took 387. Scans that started on adjacent turns still
ran at the same time. In `stop-serial/`, three more rotations compared
queueing the next scan behind the current one. At 32 the release took
509 ms. Queueing took 361. Also waiting up to one poll interval past
grace, with disconnect as an earlier wake, took 323. Extending that
wait by up to 100 or 250 ms took 392 and 341. Keep the short wait.

The guardian's grace period, monitoring, authority and stop procedure
are unchanged. The host still requires a new observation, matching
armed record, immutable evidence and no remaining activity. Only
requests already waiting before enumeration starts can share a scan.
Each caller verifies its own guardian, identities, evidence and receipt.
Late arrivals get a new scan even after a failure. Windows keeps its
independent Job Object and process checks.

`lab2/stop-pairs.sh` launches lightweight Node payloads under real
supervision. It waits for every payload to report readiness, requests
all stops together and requires stopped receipts. It checks the armed
records, evidence digests and former guardian identities. Seven
alternating Node 24.19 pairs on Linux, about 710 processes on the
machine before each trial. Scan counts cover confirmation in the host,
excluding each guardian's own monitoring. The timer samples at 1 ms.
See `stop-pairs/summary` and `stop-pairs64/summary`.

| Payloads | Last confirmed ms |            Paired | Host scans | Host CPU ms | Loop p99 ms | Through exit ms | Peak family MiB |
| -------- | ----------------: | ----------------: | ---------: | ----------: | ----------: | --------------: | --------------: |
| 1        |         175 → 168 | 1.04× (1.02–1.08) |      5 → 1 |     92 → 34 | 2.26 → 1.91 |       449 → 434 |       209 → 210 |
| 8        |         214 → 206 | 1.09× (1.04–1.21) |     16 → 2 |    229 → 84 | 6.14 → 2.37 |       510 → 519 |   1,121 → 1,122 |
| 32       |         501 → 321 | 1.52× (1.45–1.91) |     32 → 4 |   555 → 225 | 20.4 → 4.37 |   1,237 → 1,062 |   4,272 → 4,278 |
| 64       |         960 → 538 | 1.78× (1.51–1.90) |     64 → 6 |   990 → 396 | 39.0 → 5.35 |   2,312 → 1,978 |   8,506 → 8,524 |

At 64, stop standard deviation fell from 59 to 51 ms. Through exit
includes launch, checks and fixture work. Total family CPU went from
36.87 to 35.43 s. Median active host descriptors were 214 on both
sides. At exit the probes saw one extra descriptor per host on both
sides and no surviving children. At eight, startup was 12 ms slower
and whole process time rose despite faster stops. All four sizes
used slightly more peak RSS. A smaller process table will cost less
to scan.

`lab2/stop-tests` covers authenticated reconnect, lost guardians,
resistant descendants and disallowed stop evidence. A new test fails
a scan while the next callers are waiting. Another blocks enumeration
after an acknowledged stop. Cleanup stays unconfirmed until independent
reconciliation succeeds. The Linux run passed 48 tests and skipped seven
Windows cases. See `lab2/stop-check` for the repository checks.

I repeated the packed worker handoff and shutdown after the supervisor
change. See `process-poststop/{pairs,stop-phases}`, seven pairs per cache
condition. Cold first request took 976 → 952 ms, cancellation 218 → 213
and wall time 2,851 → 2,771. Warm first request took 894 → 859 ms,
cancellation 225 → 221 and wall time 2,744 → 2,630. Cold cancellation
ratios spanned 0.89–1.11 and warm 0.92–1.09. This single-worker result
doesn't show a reliable latency win. Warm family CPU fell from 2,011 to
1,666 ms, peak RSS from 415 to 356 MiB. All runs reattached, confirmed
cleanup and left no descendants. Both sides used 81 open descriptors
and three processes while detached.

### Slicing the writer and sharing discovery

These diagnostic runs use the controlled Pi fixture and the tool
changes on both sides. `screen-slices/summary` records 15 separate
64-worker trials. The control reached the provider at 746 ms p95,
recorded the first result at 962 ms and had 15 ms loop p99. Synchronous
file operations with real syncs reached 282 ms p95. But setup still
took 125 ms, the first result took 1,010 and loop p99 rose to 100.
Yielding between every group took 799 ms to reach the provider.
Yielding within writes after 1.5 ms of work took 576 ms, with 81 ms
setup and 23 ms loop p99. Leaving syncs asynchronous took 592, 96 and 19. Overlapping reservation and discovery while limiting outstanding
preparations reached 62 ms setup and the first result at 756, but
provider p95 rose to 729. None preserves responsive control under a
slow filesystem. Keep blocking I/O off the coordinator thread.

In `screen-cohort/summary`, sharing the first authorized instruction
sample within a microtask reached 657 ms with 104 ms setup. Waiting
until the next turn took 1,032 and 149. The control took 841 and 139.
Sharing encoded content took 679 and 110. Directory enumeration took
795 and 117 and could miss case aliases. Every worker still needs its
own second observation before accepting the capture. These single
trials test mechanisms. They cannot rank close alternatives.

### Why the eighth worker waits longer in a continuing session

The release trace in `trace-history-rel/` follows eight independent
workers for 128 rounds on Node 26.14 and Btrfs. It measures each
command's own provider request and settlement. The following means
cover 128 calls per window, in milliseconds. See `8-128.stats` and
`lab2/history-trace-table.py`.

| Interval               | Rounds 2–17 | 56–71 | 113–128 |
| ---------------------- | ----------: | ----: | ------: |
| Command to acceptance  |        10.1 |  15.1 |    15.0 |
| Acceptance to setup    |        48.5 |  69.8 |    68.3 |
| Setup to provider      |        44.2 |  65.8 |    65.4 |
| Command to provider    |       102.8 | 150.7 |   148.7 |
| Provider to settlement |       157.1 | 246.5 |   253.7 |

With one worker, command to provider grew from 28.1 to 34.6 ms.
With eight, the store was busy 95–97% of each window. Its operation
count rose from 2,024 to 2,602. Mean service time grew from 2.37 to
2.73 ms and waiting time from 2.52 to 4.21 ms. Command verification
rose from 0.12 to 2.22 ms, launch verification from 0.89 to 4.11,
restoring the session through instruction discovery from 5.61 to
12.77. These are nested spans. Longer work after one request also
holds up other workers' preparation and enrollment.

The first worker switched to chunked storage at round 32, with 132
entries in 83,620 bytes. At round 128 it had 516 entries in 303,705
bytes. In `sweep-screen2/` a 64-round experiment kept every session
as raw bytes. Late median time to the provider fell from 132 to 117
ms and settlement from 341 to 276. Early provider p95 jumped from
128 to 552 ms. Retained artifact bytes rose from 27.0 to 48.9 MB.
That design rewrites old messages every turn. Keeping earlier
validated links across sessions barely moved elapsed time. The
first experiment stopped when a patch expected a reader available
only on the branch. `sweep-screen3/` tests corrected designs with
concurrent chunk reads, seeded validation, grouped writes and
reference checks. Late provider means were still above 120 ms.
Keep the immutable chunks and investigate the continuation work
between checkpoints.

### Cost of independent worktrees

`work-before/` reproduces the official 10,000-file operations on
v0.2.2 with the durable store, setup, Node 26.14, Git 2.56.1 and
Btrfs. Dirty first and second freeze took 5,840 and 1,751 ms.
Preparation took 5,608, release 3, resume 348, preview 1,643,
changed preview 1,668, apply 2,749, retry 320 and rollback 403.
The whole process used 32.59 CPU seconds in 21.47 seconds. Committed
first freeze and preparation took 5,350 and 4,854 ms. No worker
or provider runs in this probe.

`work-profile/` counts calls in a separate dirty run. First freeze
opened 20,000 source files for two authenticated observations and
ran 20,022 blob syncs. Preparation made 20,030 realpath calls, read
20,238 blob files and synced 10,000 new files and 10,000 directories.
Compare a directory sync per batch, distinct preflight and mutation
checks, write-through descriptors, and a separate execution lane
for small-file reads. A run without sync estimates a lower bound
only. Reject any design that skips durable publication, crosses
optional artifact ports or aliases worker destinations.

#### Which calls can the checkout avoid?

I tried sharing a directory barrier only after every file write and
sync in a group had drained. Two rotations on 3,000 dirty files with
setup took 2,539 ms to prepare on the tool and stop branch, 2,522
sharing the directory barrier, 2,601 sharing the path checks on
each side of directory creation and 2,504 combining the two.
Using the runtime's flush-on-close operation took 2,763 and
write-through descriptors 2,506. These deltas are small compared
with the noise. Removing file and directory sync in a disposable
copy still took 1,497 ms to prepare and 1,168 to freeze. The
24-thread libuv comparison used 19.97 CPU seconds instead of
14.86 for the script without an experimental patch. Reject the
extra barriers and global pool changes. See
`work-{surgery,uv24}/summary` and `lab2/work-lab.py`.

`work-reads/` and `work-reads2/` separate verification from
publication. On 10,000 files the diagnostic synchronous reader cut
process CPU from 32.29 to 24.92 s, but could block control for the
duration of a filesystem call. A dedicated thread per scan used
29.24 CPU seconds and took 1,529 ms to preview, against 1,889 for
the control. Starting the next read before the prior publication
completed raised peak descriptors from 108 to 140. Preallocating
small buffers and reading the known length didn't reliably beat
the standard read. Wrapping descriptor callbacks with promises
looked simpler than nesting callbacks for every operation. Compare
it independently against the release before choosing.

#### Copying large assets

The small files above are short source lines. A separate probe
exercises the production materializer, then checks each file's
digest, mode and inode, edits every destination and verifies the
source again. The probe never uses a mutable source as a hard link.
It measures materialization apart from the checks, process startup
and exit. `work-clone/` uses the same input files for all variants,
three different orders. Each trial runs in a fresh Node 26.14
process on Btrfs. At 512 × 64 KiB, forced reflinks took 330 ms
against 288 ms for the ordinary worker path. At 4 × 64 MiB those
times were 294 and 1,023. Omitting only the second digest pass
took 764. An ordinary kernel copy took 293. The API alone can't
tell us whether the filesystem shared extents.

`work-clone-alt/` adds a private staging directory. At 4 × 64 MiB,
an in-memory implementation hashing 512 KiB at a time took 481 ms,
streaming to staging took 371 and requesting a native copy then
verifying the destination took 292. The control took 815. With
64 × 4 MiB those times were 419, 704, 324 and 569 ms respectively.
The native copy cut peak memory and eliminated the long single
hashing turn. Test the crossover on a separate size before using
this for smaller files.

The candidate requests a copy-on-write clone via Linux file
descriptors only for regular files of at least 2 MiB. Only an exact
file reader registered by storage can take this path. A wrapped reader,
a different platform or an unsupported operation uses the normal
artifact port. Exclusive creation sets the worker file's permissions.
The kernel copy can reset them to the store's mode, so restore the
original mode on the new inode. Hash the private copy through EOF in
512 KiB blocks, sync the file and check cancellation and identity
again. Link that verified inode into place without replacement. Remove
the private name and sync the destination directory before reporting
success. Every worker gets an independent file.

In `lab2/copy-red`, cancelling at the last hook still published the file
and a staging replacement was deleted on failure. The final check now
catches both cases and preserves a changed stage. Tests also change the
last byte of the source, race destination creation, compare checkout
modes and use an artifact port that permits tree validation but denies
materialization. See `lab2/copy-tests1` for 231 focused cases and
`lab2/copy-int3-*` for the final six checks on Node 22.19, 24.19 and
26.14. These are Linux results.

`work-clone-pairs/summary` has seven alternating pairs. The longest
loop pause copying four 64 MiB files fell from 60 to 4.7 ms. I added
a final parent check and repeated all four sizes in eleven more pairs.
See `work-clone-final/summary`. The table shows this second run.
Wall includes loading, editing every destination, checking the originals
again and exiting. The 64 KiB case uses the original code path.

| Files        |   Copy ms |  Paired and range |    CPU ms | Peak MiB | Max loop ms | Through exit ms |
| ------------ | --------: | ----------------: | --------: | -------: | ----------: | --------------: |
| 512 × 64 KiB | 221 → 225 | 1.01× (0.77–1.20) | 279 → 281 |  96 → 96 |   4.6 → 4.8 |       502 → 511 |
| 64 × 2 MiB   | 255 → 158 | 1.81× (0.84–2.99) | 450 → 271 | 116 → 98 |   7.5 → 4.5 |       622 → 553 |
| 64 × 4 MiB   | 568 → 297 | 1.86× (1.67–4.46) | 766 → 398 | 139 → 98 |   8.6 → 4.2 |     1,092 → 900 |
| 4 × 64 MiB   | 586 → 289 | 2.17× (1.37–4.25) | 562 → 282 | 150 → 86 |  59.9 → 4.4 |   1,358 → 1,045 |

The 64 MiB copy standard deviation fell from 248 to 36 ms.
The maximum loop pause improved 13.88× paired (11.48–16.24).
Through exit the gain was 1.32× (1.13–1.88). Both processes used
21 descriptors and left no children. The edit and verification
step got slower for 2 and 4 MiB files, from 219 to 254 and 382
to 466 ms. Even with that cost, every 4 MiB pair finished earlier.
This is one part of worker preparation. It doesn't reduce Git's
own verification or the small-file sync cost.

#### Fewer allocations for verified small-file reads

Keep the asynchronous reads and both scans. Use Node's descriptor
callbacks through `promisify` so each file needs no JavaScript
`FileHandle` wrapper. The open flags, identity checks before and after
the read, SHA and Git digests, close and cancellation boundaries
stay the same. The change is local to capture.

Eleven fresh Node 26.14 pairs on Btrfs with the release on both
sides except for this change. The first five showed an 8% median
first-freeze regression. Six more, starting in the opposite order,
showed a gain. The release standard deviation was 803 ms for this
phase. There's no reliable improvement in cold freeze. The second
freeze and both previews improved in every pair. See
`work-pairs-calls2/combined`, `work-pairs-calls/` and
`lab2/work-{read,results}.py`. Values are medians in milliseconds.

| 10,000 dirty files with setup | Release | Descriptor callbacks | Paired ratio and range |
| ----------------------------- | ------: | -------------------: | ---------------------: |
| First freeze                  |   5,338 |                5,238 |      1.02× (0.91–1.38) |
| Second freeze                 |   1,698 |                1,535 |      1.13× (1.01–1.24) |
| Preparation                   |   5,002 |                4,478 |      1.11× (0.96–1.33) |
| Preview                       |   1,608 |                1,368 |      1.15× (1.10–1.26) |
| Changed preview               |   1,505 |                1,330 |      1.13× (1.02–1.28) |
| Apply                         |   2,371 |                2,115 |      1.14× (0.97–1.44) |
| Rollback                      |     401 |                  398 |      1.01× (0.85–1.13) |
| Through exit                  |  20,491 |               18,457 |      1.12× (0.99–1.21) |
| Family CPU                    |  30,236 |               28,824 |      1.05× (1.04–1.10) |

Preparation uses the frozen manifest and never calls this reader.
Its wide spread illustrates how much noise remains from other work.
Peak family RSS rose from 437 to 444 MiB. Both sides peaked at 108
open descriptors. All helpers closed. The release's large gains in
shared capture and Git batching remain separate.

`lab2/capture-check` passed with the existing five warnings.
`lab2/capture-24.19.0` covers 238 checks including cancellation,
path replacement, application faults and rollback. Node 22.19
and 26.14 passed 25 capture and copy checks each.

### Narrow terminals and native cards

I reproduced both defects in the release. At 30 columns the saved
conversation in `screen-old/narrow.txt` showed only `-4/1` and clipped
the focus hint after “rea”. At 60, a dark Pi card in a One Light
overlay inherited dark text, including after inline formatting reset
the foreground. See `v2-old-pty/base-1-burst-reduced/frames.json`.

Prioritize the worker and assignment number, read-only access, status
and the whole percentage. Shorten labels first, then put the status
and access on a second row. Keep both ends of similar IDs. Give
unconfirmed cleanup its own line when necessary. Use Pi's foreground
tokens with its backgrounds, including after Markdown resets. Include
the tokens in layout invalidation. The CLI keeps its own colors.

`lab2/ui-red` reproduces the failures. `lab2/ui-tests2` passed 150
focused checks including 100.0%, a long ID on assignment 999, ASCII
fallback, palette changes and resize. `lab2/ui-check2` passed. I read
the restored name, read-only badge, percentage and transcript position
in `screen-new1/narrow.txt`. All 95 retained file digests stayed
unchanged. The first native prototype increased burst terminal volume
from 287 to 301 kB in a single screen. Look for duplicate palette
application before accepting that cost.

#### Next experiments

- Compare one final paint of the padded line with nested backgrounds.
  Avoid creating native Markdown and syntax themes on unrelated Fleet
  frames. Hold colors, labels, input semantics and marker coverage
  constant. Aim for 10% fewer bytes in a light overlay and no slower
  requests or delayed foreground markers.
- With 50,000 prior assignments `ui-nav-release/base-1.cpuprofile`
  caught the search callback in 268 samples. Typing p95 was 26.5 ms
  vs 0.4 ms on arrows. Compare avoiding case conversion with different
  ways of retaining matches. Check folded Unicode, edits, backspace,
  snapshot replacement, selection, tree identity, full frame hashes,
  time to first view and retained heap. The first study rejected
  caching all lowercase text. Target under 10 ms per edit at 50k.

### Painting a frame once

On the release, both the body and the overlay applied the full
background and foreground to each row, including every embedded
reset. Paint the padded line once at the outer boundary. The direct
renderer still returns complete rows. An early cut built Pi
presentation only for visible conversations. Native theme checks
read the syntax colors directly, including comments and diff lines,
without highlighting a synthetic TypeScript snippet.

`ui-pty-pass/` isolated padding and deferring presentation.
Across five pairs, composing a burst fell from 120 to 98 ms and
the terminal received 297 vs 270 kB. The first Enter took 11.4
instead of 6.9 ms. It now paid to load the TypeScript grammar.
In `ui-pty-restore/` three diagnostic pairs restored eager theme
sampling on Fleet. The first Enter was back within 0.5 ms of the
release, at a cost of 15.5 ms for the first Fleet frame.

`ui-pty-tokens/` uses the actual colors in that early cut. Five alternating pairs
per mode, fresh Pi 1.5.0 processes, Node 24.19 driver. Each session
resizes through 120, 60 and 30 columns with eight concurrent
streams. The provider is offline. Pool 225 requesting keys per
side per mode. Key time starts at component input and ends at
the TUI request. Stream age starts at the worker tick and ends
when the synchronized update arrives on the PTY. Neither measures
the pixels on a user's display. The last two columns give medians
per session. Times are milliseconds.

| Profile | Request p95 | Output age p95 | Total composition | Terminal kB |
| --- | ---: | ---: | ---: | ---: |
| Steady, reduced motion | 2.94 → 3.16 | 4.23 → 3.98 | 110 → 91 | 202 → 189 |
| Burst, full motion | 2.97 → 3.01 | 4.33 → 4.05 | 118 → 92 | 297 → 269 |
| Background, motion off | 3.24 → 3.08 | 4.92 → 4.76 | 63 → 49 | 150 → 141 |

All 979 candidate foreground markers arrived. All requests stayed
under 4.2 ms against the 100 ms p95 target. Trigger timing varies by
a tick or two. In a burst both sides had a median 6,144 events.
The paired ratio for composition was 1.30× (1.19–1.33), CPU 1.04×
(1.01–1.07) and bytes 1.10× (1.10–1.13). The byte saving falls just
short of 10%. Timed holds keep full elapsed near 3.6 s. Peak
family RSS varied. In steady mode it grew from 209 to 232 MiB,
in burst from 215 to 218 and in background it fell from 206 to
199. No observed subprocess survived. See `lab2/pty-bars.py`,
`ui-pty-tokens/paired` and `ui-pty-tokens/table`.

I inspected `ui-shots1/sample-{0,1,2}.png` against the component
rows. Fleet's split view stacks at 60, the tool failure and custom
card remain readable against One Light and the current draft
survives the switch to 30. The native custom body on a dark card
went from about 1.07 to 4.84 luminance contrast in that capture.
These colors depend on the active Pi theme.

There is still a cold tradeoff. A burst's first Fleet composition
fell from 17.1 to 7.1 ms. First Enter to a composed TypeScript
transcript rose from 6.9 to 11.4 ms. Their sum fell from 24.1
to 18.3 ms. Changing just the fence language to text on both
sides of a separate five-pair diagnostic (`ui-pty-text/paired`)
gave 6.2 to 7.1 ms on Enter and 22.6 to 14.3 ms for the sum.
Keep the change for the lower total cost and more accurate
theme checks. Don't count this as faster cold syntax highlighting.
`lab2/ui-tests5` passed 151 checks including coverage for background
painting and syntax-only theme changes.


#### Keep Markdown in Fleet too

Review caught a missed caller. The inspector uses Pi Markdown to
show the last retained message or a result. Skipping presentation
in every Fleet view lost the host's formatting. Pass the host theme
to both the inspector and the conversation. A new check renders a
heading with an unmistakable theme override and finds it in the
overlay. `lab2/ui-tests6` passed all 158 focused cases.
`lab2/ui-check6` passed with the five existing warnings.

`ui-pty-preview/` repeats the five pairs per mode with this fix
and the indexed widget below. All 979 tracked updates arrived.
The p95s for request and synchronized output were 2.96 and
3.91 ms in steady mode, 3.45 and 4.46 in burst, 3.21 and 4.63
with background traffic. The corresponding burst release values
were 3.07 and 4.58 ms. The first Enter cost remains (6.9 to
10.7 ms). The slowest candidate draft arrived in 9.83 ms.
Burst composition took 134 vs 102 ms (1.31×, 1.20–1.35), family
CPU 1,432 vs 1,310 ms, peak RSS 216 vs 207 MiB and volume 296
vs 263 kB. Median steady peak still rose by 12 MiB. Background
CPU rose 2%. The renderer does less work and writes fewer bytes.
Input latency varied by mode.

### Four active rows on a long run

The main Pi widget enumerated and sorted the whole run twice on
each render. Alt+Left sorted it again to find one preceding
assignment. In `ui-cycle-rel/base-1.cpuprofile`, 3,089 of 7,794
samples landed in `assignments`. The compact widget alone read
896 fields from 128 irrelevant rows (`lab2/widget-red2`).

`ui-widget-design/` rotates six designs three times. At 50,000
completed assignments, sorting once cut widget p95 from 45.6
to 29.9 ms. Starting with the existing queue and occupancy
indexes took 0.22 ms. Include any visible finish animations
explicitly and let the tree restore their parents. Uncertain
cleanup still occupies a slot. A synchronous Pi render now reads
the cursor without retaining an extra revision.

The reducer accepts consecutive assignment numbers and records the
last for each worker. Use both directions with wraparound in constant
time. For Shift+Right in Fleet, the first appearance determines order
and the last visible assignment determines the target. Grouping on
every key took 1.50 ms at p95 vs 0.35 with one list per visible tree.
The weak key follows selection, filtering and snapshot replacement.

`ui-cycle-pairs2/table.txt` covers seven fresh alternating pairs on
Node 24.19. Start with 16 current assignments, eight working and
eight queued. Add completed history. Render 45 compact frames across
120, 60 and 30 columns, switch assignments 45 times, switch workers
18 times in conversations and 30 times in Finished. The scripted
source returns one retained message on the next switch. Charge
through the composed frame including the request. All selected
references, filters, scroll positions and plain frames hashed
identically. This measures composition in memory, separate from the
PTY experiment. Table entries give median p95 in ms.

| History | Widget after first | Assignment switch | Shift+Right in Fleet |
| ---: | ---: | ---: | ---: |
| 1,024 | 1.12 → 0.42 | 0.69 → 0.44 | 0.82 → 1.51 |
| 10,000 | 7.21 → 0.24 | 2.65 → 0.21 | 2.35 → 1.02 |
| 50,000 | 44.23 → 0.17 | 17.58 → 0.27 | 5.08 → 0.38 |

At 50k the paired medians were 271× (235–349), 68× (60–112)
and 12.85× (10.54–15.93). The first widget alone fell from 35.5
to 0.34 ms. Including fixture construction and the initial projection,
the whole 50k sequence took 2,715 vs 276 ms (9.88×, 9.08–10.76).
The initial 208 ms is now three quarters of the cost. Switching
workers within conversations at that size took 0.24 vs 0.29 ms.
At 1,024 the slowest Fleet switches moved into the first four keys.
Time to request still fell from 0.16 to 0.05 ms at p95.

Across all three sizes through process exit, elapsed fell from 3,546
to 669 ms (5.27×, 5.09–5.41), CPU from 3,959 to 1,061 ms, sampled
peak RSS from 342 to 225 MiB and collected heap at 50k held at
33.6 MiB above the starting point. Both sides peaked near 20 open
descriptors. No observed process survived. `ui-cycle-pairs2/all`
includes paired spread. `ui-cycle-pairs/` was the first seven pairs
before restoring Fleet's native preview. It gave 264× for widget
p95 and 60× for assignment switching.

`lab2/widget-tests2` and `lab2/ui-tests6` cover the finished
ancestor, zero unrelated reads, reordering on a new snapshot,
filter changes and navigating from Fleet to the transcript.

### Reconnect, resize and launch under load

On a real Pi PTY, the scripted source in `ui-connect1/` drops
the connection during a burst, then publishes a snapshot from a
new owner. The 30-column notice showed `/rec`. The compact version
shows `Disconnected. /reconnect` when the source can reconnect.
The wider notice keeps the pending receipt reminder. Passive
sources only report the disconnection and retained drafts.
`ui-connect2/table` and `ui-connect-shots/` show the transition
at all three widths, with the selection unchanged and the draft
retained. The connection is simulated. This exercises the viewer
port, separate from the installed supervisor reattachment test.
`lab2/connect-tests` passed 155 checks and `lab2/connect-check`
passed.

`lab2/screens.sh` drives isolated tmux sessions. I read the draft,
focus, workspace and controls after a 120 → 60 → 30 → 120 resize,
checked the dependency handoff, follow-up, stopped run and the
ASCII whole-fleet stop prompt, and inspected the saved run after
scrolling and refreshing. The viewer preserved all 95 file digests
and wrote 112,701 bytes (`saved-v2/`). The first HTML export used
the wrong default background under One Light where tmux omits
trailing spaces. The corrected export is in `ui-tmux2/`.

`ui-live-pairs/` drives a second workload in Pi itself. Seven pairs
run the attached ux-8 case with scripted tools and 3,000 activity
events. Four arrow keys go through the PTY while the workers run.
`lab2/live-trace.py` records the cursor's current revision without
retaining the projection. `lab/live-stats.py` reconstructs all 40
terminal rows at each synchronized update and checks them against
the actual component. All 14 cases matched every frame. Each worker
had a visible running and completed state. See `stats`, `table`
and the individual `joins.json` files.

Per-run median composition fell from 42.1 to 35.1 ms (1.19×,
1.09–1.56). Time from composition to the PTY at p95 fell from
1.27 to 1.16 ms. Full elapsed was 10.80 vs 10.76 s, CPU 5.92 vs
5.85 s, peak RSS 721 vs 723 MiB. The cost before composition
warrants more work. Committed revision to PTY p95 rose from 28.2
to 40.4 ms. The slowest of four keys per run took a median 5.6 vs
11.0 ms to appear. Of this, waiting for input dispatch took 3.6
vs 8.9 ms. The paired ratios vary from 0.28 to 2.46. Repeat after
addressing the startup and tool bursts. No case failed a gate.

### Editing a search across finished work

A folded string per assignment would save concatenation at the cost of
a second copy of the tasks. At 50,000 rows the weak map added 4.5 MiB
and barely moved typing p95 (23.6 to 22 ms). An array added 3.1 MiB
and took 17.4 ms. See `ui-search-modes/table.txt`. I tried another
15 combinations over three rotations in `ui-search-two/table.txt`.
Checking the task directly before folding or joining the fields took
14.8 ms. Saving the pre-search tree and one prior result helped
Backspace and Escape but left typing at 20.2 ms. The largest remaining
waste was rebuilding a finished tree when a query eliminated only
unfinished rows.

The router now reuses layout and navigation if the visible assignments
match by identity in order, with no reveal or collapse. While editing
it keeps one tree for Escape and one previous set of matches for
Backspace. A new snapshot or assignment invalidates both. Only a
space can span the lowercase IDs and task, and the search narrows
previous matches only when the folded prefix still matches.

Nine alternating process pairs in `ui-search-pairs/{table.txt,all}`
render 16 current workers with 1, 1,024, 10,000 and 50,000 earlier
assignments. The larger three cases type three queries with common,
rare and absent results, backspace once per query, escape, resize
and navigate the tail. The table shows median per-process p95 in ms
for the largest case. Three samples make p95 the slowest edit for
Backspace and Escape. These are input to composed frame, except
for the request row.

| Operation                | Release | Candidate | Paired ratio |       Range |
| ------------------------ | ------: | --------: | -----------: | ----------: |
| First finished view      |   21.99 |     24.19 |        0.92× |   0.83–1.13 |
| Typing to render request |   16.82 |      5.42 |        3.07× |   1.48–3.66 |
| Typing                   |   21.90 |      6.80 |        3.22× |   1.35–3.39 |
| Backspace                |    9.51 |      0.80 |       12.08× | 10.19–18.70 |
| Escape                   |   17.33 |      0.36 |       48.28× | 41.15–55.10 |

At 1,024 rows typing went from 1.40 to 0.89 ms and at 10,000
from 7.47 to 2.84 ms. Underlying history still costs 32.66 MiB
collected at 50,000. The four sizes together through exit took
1,003 vs 781 ms (1.30×, 1.22–1.31), CPU 1,445 vs 1,150 ms and
peak observed RSS 316 vs 255 MiB. Both peaked at 20 descriptors.
All frame and selection hashes matched. A separate seeded comparison
of 9,000 edits, branch changes, snapshots, resizes and navigation
steps also matched the release with Unicode queries and nested rows
(`ui-search-churn/diff`). The new reuse test failed before the
change. `lab2/search-tests` passed 161 checks and `lab2/search-check`
passed.

### A separate artifact queue

The launch trace showed 450 ms of artifact work during the first
837 ms. Some of that time was waiting for other work on the main
thread. I tested the upper bound from separating the queues in
`screen-lanes/summary`. These are single native Pi trials with 64
workers on tmpfs at `040eee3`. `lab2/lanes.py` is diagnostic. The
independent queues don't enforce the release's full failure order.

| Who waits for publication | Setup p50 | Command p95 | First result |
| --- | ---: | ---: | ---: |
| Release ordering on this branch | 102 | 655 | 843 |
| Check duplicate versions outside the queue | 78 | 645 | 806 |
| Journal and new artifacts run independently | 76 | 614 | 782 |
| Journal waits for already submitted puts | 88 | 633 | 835 |
| All independent puts run at once | 71 | 633 | 790 |
| Independent queues and duplicate checks | 92 | 737 | 934 |

Even a permissive split left much of the wait in place. Moving
enrollment after session creation and recording the selected model
with it took 44 ms in setup but 666 ms to command p95. The production
code still enrolls before session effects.

### Which process launches ripgrep?

`launch-prof/` profiles both revisions with an additional subscriber
on Btrfs. `lab2/launch-prof.py` estimates time per stack from 300 µs
sampling and the stop timestamp. Starting the profiler introduces
about 56 ms of uncertainty at interval boundaries. The profile is for
attribution. Use uninstrumented trials for speedups.

On Node 26.14.0, from the first to last first request, process creation
accounted for about 1,011 ms in the release and 532 ms on the tool
branch. About 507 ms remained inside spawn itself. Pi package resolution
accounted for 89 ms, GC 41 ms, and idle samples 147 ms out of 1,454 ms.
On Node 24.19.0 process creation went from 1,216 to 651 ms. Moving
spawn to a thread earlier freed the event loop but still paid to
start ripgrep from the same large process.

`lab2/children.py` instead starts a small Node process with only
readline and child process imports. It passes separate argument
vectors, cancellation and replies for each search. It launches no
shell, holds no model or session and shares no search result. It
joins at the last disposal. This first design starts at the second
overlapping session, even if nobody searches. It also assumes a Node
executable in native Pi. It needs independent checks for startup
failure, cancellation, lost ownership, process counts and idle cost.

In single tmpfs trials at 64 workers in `screen-children-node/` the
helper took command p95 from 1,267 to 721 ms, setup from 190 to 104,
first result from 1,496 to 934, loop p99 from 33 to 15 and cell
wall from 1,664 to 1,117. The wrapper through exit took 9.85 vs
9.41 s, including 7.80 vs 7.72 s of family CPU. The cell CPU counter
alone fell from 2,058 to 1,612 ms. The peak descriptor count went
from 161 to 237. Two helpers took 747 ms to command p95.
`screen-children-pi/` had a smaller difference (688 to 576 ms),
and the first result took 909 vs 803 ms. The combination with delayed
enrollment and duplicate checks reached 36 ms setup but 573 ms
command p95. Don't infer a strict pass from that experiment.

### Moving file operations off the main thread

`lab2/disk.py` tests a separate thread with no Pi or model imports.
It reads the owner and reconciliation fence, compares both journal
file identities, discovers instructions, reads back new publications
or writes records and performs syncs. The owner still handles each
fault point. The diagnostic assumes a single open store. It starts
a new thread on store open and joins on close.

In `screen-disk-pi/` the control took 718 ms to command p95, 114 ms
in setup and 940 ms to first result. Offloading the owner and journal
metadata checks took 641, 103 and 838. Adding discovery, readback,
writes and syncs took 752, 111 and 954. On Node the first two checks
alone took command p95 from 1,228 to 1,319 ms and CPU from 1,959 to
2,128 ms (`screen-disk-node/`). Don't add a second storage execution
path for this.

### Search startup, ownership and cancellation

Starting a launcher on session count alone spent time and memory
even on teams that never searched. At eight workers on native Pi,
arming it at four sessions took the first result from 175 to 219
ms. Waiting until twelve sessions took 180. See `screen-scope-pi/`.
Using the native spawn API with web streams took 658 vs 601 ms
to command p95 in `screen-native/`. The second design starts a
launcher only after overlapping searches in one large team. It
uses Node IPC and never reuses results, session objects, access
to isolated workspaces or worker credentials.

`ipc-trial0/` records several failures in this design. Waiting for
close after an explicit IPC disconnect could hang. With no open
stdio pipes, waiting for exit worked on Node 22.19, 24.19 and 26.14.
Cancelling one request left the other running. Terminating the
launcher midway lost exit receipts. Killing it outright left both
searches running. The fault harness stopped them and retained the
observations. See `lab2/{ipc-test,ipc-fault}.mjs`.

On Linux, setting a parent death signal stopped a running search,
but missed the interval before the signal was armed. In `ipc-race/`,
24 of 24 children started the test program after immediate parent
death, with or without the signal. Checking the parent's procfs
directory after arming brought that count to zero. See
`lab2/handoff.mjs` and `lab2/handoff-log`. Apply the same guard to
both generations. A missing exit receipt still means unconfirmed
cleanup. The v5 fault runs in `ipc-trial0/*-v5.log` include abrupt
launcher death. No tested search survived. The guard requires Linux
utilities. Keep direct execution available when startup fails.

Three rotations in `ipc-safety/table.txt` measured command p95
of 976 ms for the unsafe variant, 971 with the signal, 963 with
both checks and 1,038 with an extra probe process. No separate
probe is needed if the launcher itself uses the guard. Retiring
at the first gap started ten helpers in one cell. Allow 100 ms
between search bursts, then retire the helper. Join it immediately
on the last eligible session's exit.

The control in `ipc-pairs-isolated/` is `fd7c490`, which already
has the direct search and directory tools. Seven fresh pairs at
each size use Node 26.14 and Btrfs, with the scripted provider
instrumented for attribution. At 64 workers, waiting for launcher
startup improved command p95 from 1,406 to 988 ms and the first
settlement from 1,745 to 1,266. But the first inter-request gap
at p95 rose from 82 to 98 ms. All seven pairs regressed. Excluding
the first eight requests it fell from 82 to 48. The next design
runs searches directly until startup succeeds. This keeps startup
cost in the measurement without queuing the first group behind it.

#### Keep the first search independent

`ipc-pairs-bypass/stats` repeats that comparison against `fd7c490`,
again with seven pairs. Each entry compares the medians of the
per-run values in ms unless marked otherwise.

| Interval | 32 workers | 64 workers |
| --- | ---: | ---: |
| Setup p50 | 182 → 123 | 228 → 161 |
| Command to request p95 | 660 → 497 | 1,356 → 1,031 |
| First request of any worker | 165 → 161 | 198 → 206 |
| First gap p95 | 82 → 74 | 78 → 72 |
| Second gap p95 | 76 → 54 | 66 → 58 |
| First committed result | 981 → 776 | 1,731 → 1,325 |
| Stop p95 | 34 → 34 | 60 → 58 |
| Notification lag p95 | 21 → 20 | 56 → 51 |
| Event loop p99 | 30 → 15 | 25 → 18 |
| Wall outside provider intervals | 563 → 515 | 1,027 → 864 |
| Cell wall | 1,094 → 894 | 2,087 → 1,675 |
| Through process exit | 4,194 → 4,012 | 5,524 → 5,133 |
| Family CPU | 5,126 → 5,225 | 7,137 → 7,181 |
| Peak sampled family RSS, MiB | 402 → 402 | 419 → 422 |
| Collected heap change, MiB | 5.67 → 5.71 | 7.61 → 7.65 |

The paired command p95 ratios were 1.32× (1.26–1.42) and 1.31×
(1.14–1.40). Standard deviations were 23 vs 12 and 48 vs 108 ms.
All 14 cells reached the first settlement and finished sooner.
First gaps improved in 11 pairs. Through exit, 12 were faster.
The first request on its own, notification lag and CPU at 64 are
inconclusive. Family CPU cost about 2% more at 32. The scripted
provider includes delayed event loop turns in its intervals.
Subtracting their union alone misses that effect. Every cell
verified complete usage, lease release, runtime close and no
observed survivors. The one and eight worker controls in
`ipc-pairs-isolated/stats` did not activate the launcher and show
no clear speedup. Reproduce with `lab2/component.sh` and the saved
patch. The full release comparison is separate.

Keep this path for Linux Node hosts with the built-in grep tool,
a shared checkout and a single owner. The threshold of ten active
sessions avoids starting the helper on small teams. A direct call
also handles changed environments and results above 1,000 matches.
The threshold selects a transport and leaves the requested limit
unchanged. The first native Pi trial with a separate Node executable
(`screen-ipc-guard-pi/`) left the choice open. Piñata already
requires Node on the path for process workers.

### How long does a queued observation wait?

`screen-late/summary` tests when the runtime should stop accepting
new plans into the next write. `lab2/{late.py,late.sh}` retains the
variants. These are 13 single 64-worker Pi trials on tmpfs. The
control at `fd7c490` had 104 journal sync groups, 100 ms setup,
664 ms command p95 and the first result at 885 ms. Sealing after
the ownership check took 98 ms setup and 625 to command p95. Also
admitting new reservations to those groups gave 74 syncs, 129 ms
setup and 608 to command p95. Reducing reservations under load took
setup to 60 ms but command p95 to 784. It also changes when a plan
can reject an invalid transition. Keep the original grouping rule.

`trace-depth-rel/` and `trace-depth-v2/` follow each assignment from
the command to settlement, including both tool rounds. These are
two instrumented Pi runs each at 32 and 64 workers, first on
`9025f4f` and then the release. They explain costs. They aren't
paired speed measurements. See `lab2/{depth.sh,depth.py}` and
`depth-table.py`. Each `.spans` file gives mean, median, p95 and
maximum. The corresponding JSON has per-worker timings and ranks.
The second 64-worker trace on each side gives these means in ms.

| Interval | v0.2.2 | Branch |
| --- | ---: | ---: |
| Admission | 31.3 | 30.8 |
| Acceptance to reservation | 172.9 | 139.5 |
| Reserving, through commit | 14.0 | 9.1 |
| Wait for workspace dispatch | 2.0 | 1.5 |
| Workspace preparation | 29.5 | 22.0 |
| Prepared to input capture | 43.1 | 26.1 |
| Capture and publish input | 21.8 | 16.0 |
| Frozen input to committed launch intent and resume | 61.2 | 42.8 |
| Wait for backend dispatch | 5.1 | 3.1 |
| Backend setup to provider | 151.0 | 103.7 |
| First request to second | 135.8 | 46.7 |
| Second request to third | 129.7 | 48.1 |
| Third request to finalization | 433.7 | 328.9 |
| Finalization to backend stop | 70.3 | 60.3 |
| Backend stop invocation to settlement | 64.4 | 59.3 |

The first round of read, grep and ls took 8.1, 15.8 and 83.0 ms
on the release and 5.5, 10.7 and 6.1 on the branch. They overlap.
The scripted provider and turn handling occupied the first 35.4
ms of the branch's 46.7 ms request gap before any tool started.

Inside that 103.7 ms setup interval, enrollment waited 16.1 ms
behind earlier transactions and 6.1 for the store. Its own group
took 10.0 ms including staging, verification, writes, syncs,
publication and resuming the worker. The corresponding model
observation spent 24.3, 8.4 and 12.1 ms. Syncs took 0.16 and 0.45
ms within those groups. Publication of the instruction snapshot
through resuming its caller took 18.2 ms. The other branch trial
saw 28.7 and 40.0 ms of waiting for the two groups and 22.0 ms
for snapshot publication. SDK reload itself averaged 1.2 ms per
worker in the second trial. Other workers still wait while the
coordinator runs that code.

### Capturing instructions while enrollment waits

In `screen-capture/` (`9025f4f`, Pi 1.5, tmpfs), starting discovery
and the immutable loadout read with enrollment and gating all
publication on the receipt took setup from 109 to 97 ms. The first
result went from 863 to 874 ms. Preparing bytes in memory, verifying
them after enrollment and publishing during session creation took
113 ms. Allowing even the model observation to start before that
verification finished took 84 ms, but command p95 reached 754 and
a failed publication could still record a model.

Checking a previously published file independently of the store
gave 77 ms setup and 640 to command p95. Checking it after pending
writes took 107 and 678. The independent check could report success
even if an earlier write failed. Throttling speculative reservations
on top of that unsafe version gave 49 ms setup and 877 to command
p95. These are individual diagnostics. A recursive filename search
in the old evidence overlapped part of the fifth trial. None of
these variants changed production. See `lab2/{capture.sh,capture.py}`.

### Why does a worker scan unused skills?

`profile-jsc-{rel,v2}/` samples the JavaScriptCore thread of the
native Pi 1.5.0 executable (Bun 1.4.4). The profiler runs in the
benchmark extension, with timing markers at both ends. See
`lab2/{jsc.sh,jsc.py,sampling.py,caller-stats.py}`. The two rates
are 240 and 410 µs. With 240 µs sampling, `9025f4f` took 1,050 ms to
command p95 and had 59 ms loop p99, vs 786 and 14 at 410 µs.
Use these runs for attribution only.

In the second run, 92 of 1,054 launch samples included package
resolution and 88 included automatic discovery. On the first,
93 samples between command and last first request had skill
collection as the innermost Pi frame, 53 had context emission
and 42 had session persistence. The SDK scans project and home
skill trees even when the caller asks it to disable all default
resources and supplies an explicit skill list. Each worker then
discards the discovered skills.

#### Give the session its assigned resources directly

I revisited the early inline prototype with separate skill trees.
`lab2/homes.sh` creates one file per skill under a disposable
`HOME/.agents/skills`. No assignment selects any of them. The
`screen-home-{0,256,1024,current}/` fixtures vary only that tree
and the way the worker loads resources. Command p95 at 64 was
596 vs 547 ms with no skills, 1,020 vs 510 with 256, and 2,190
vs 621 with 1,024. These single trials explain why the original
small-fixture screen missed the larger opportunity.

The typed implementation uses Pi's public extension and loader
types. Only Piñata's own synchronous registrations qualify. Each
receives a private handler list, tool registry and fresh SDK
runtime. They see the frozen instructions, explicitly loaded
skills, definition and any authorized memory prompt. Interactive
sessions, codemode, provider extension paths, custom extensions
and explicit reloads keep the full Pi loader. No worker borrows
another's loader or registration.

`assigned-pi-{1024,current}/` alternates five pairs of fresh Pi
processes per fixture. The control is `9025f4f`. Both arms use
Node 24.19, native Pi 1.5 and tmpfs, including the original idle
profile and all 1, 32 and 64 worker cells. `stats` and `pairs.json`
include every trial. See `lab2/{homes-pi.sh,assign-copy.py,paired-cell.py}`.
Use the saved patch and source hashes to reproduce the candidate.
The timed prototype preceded two registry metadata corrections.

| Home skills | Workers | Setup p50 | Command p95 | Paired range | First result | Cell wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Usual | 1 | 5.8 → 4.1 | 15.2 → 13.6 | 1.18× (1.05–1.24) | 96 → 93 | 101 → 98 |
| Usual | 32 | 66 → 47 | 299 → 267 | 1.16× (1.07–1.19) | 467 → 439 | 528 → 496 |
| Usual | 64 | 98 → 85 | 622 → 541 | 1.17× (1.09–1.19) | 829 → 727 | 989 → 896 |
| 1,024 | 1 | 34 → 4 | 44 → 14 | 3.24× (3.11–3.44) | 125 → 94 | 131 → 99 |
| 1,024 | 32 | 407 → 47 | 1,218 → 281 | 4.28× (4.18–4.54) | 1,370 → 465 | 1,450 → 517 |
| 1,024 | 64 | 414 → 93 | 2,409 → 590 | 4.20× (3.79–4.25) | 2,631 → 787 | 2,793 → 941 |

Command p95 improved in every pair. At 64 its standard deviation
went from 20 to 7 ms on the usual home and 68 to 30 on the large
one. On the large home, the two request gaps at p95 fell from 236
and 240 ms to 63 and 64. Loop p99 fell from 75 to 11 ms, CPU from
3,641 to 1,627 ms, peak cell RSS from 314 to 285 MiB and stop p95
from 30 to 28 ms. The whole wrapper including exit took 18.72 vs
13.78 seconds with 19.27 vs 13.87 CPU seconds and 725 vs 719 MiB
of sampled family RSS.

The usual home gave smaller gains and exposed contention. The first
gap at 32 rose from 67 to 82 ms. The middle 16 launches were slowest.
At 64 the gaps rose from 64 and 59 to 66 and 63 ms. Both subsequent
requests still arrived earlier from the command at both sizes. At
64, CPU fell from 1,684 to 1,554 ms, loop p99 from 11 to 10 ms,
peak RSS rose from 286 to 288 MiB and notification lag p95 rose
from 30 to 33 ms. Stop p95 remained 28 ms. Through wrapper exit
the difference was 13.62 vs 13.44 s, with 13.69 vs 13.35 CPU seconds
and 712 vs 714 MiB family RSS. Every cell closed, released its leases
and reported complete usage. The wrapper found no surviving child.
This is a loader reversal on tmpfs. The 541 ms result doesn't
establish the direct Pi goal or a strict pass.

#### Check the collected heap after releasing results

With 1,024 skills at 32 workers, the collected change while holding
the results went from 13.39 to 16.20 MiB. On the usual home it went
from 16.69 to 16.57. I repeated the large-home case in two native
hosts, ten teams per host, with three explicit collections after
releasing each result. See `retention-pi-1024/{stats,gaps}` and
`lab2/{bun-retention,retention-table,turn-drops}.py`. Each run had
1,089 revisions and 262 artifact file syncs. In both hosts all the
weak references to sessions, loaders and managers cleared. Each
kept eight descriptors and 21 listeners. Collected heap after the
first team, after ten and two seconds later was 63.5, 64.4 and
64.4 MiB on the control, vs 58.2, 58.1 and 57.7 on the candidate.
Idle RSS was 251 vs 219 MiB. The candidate reached 64.4 MiB of heap
at seven, then fell to 57.9. This does not establish a permanent
growth rate. Within the candidate host setup fell from 47.8 ms
to 21.7 by team ten. Don't apply that warm result to a fresh host.

The reload comparison initially caught an absent renderer map and
an extra undefined base directory on extension and tool sources.
After correcting both, registry, source, handler, unsubscribe, skill,
prompt and isolation checks matched on Node 22.19, 24.19 and 26.14
(`lab2/assigned-unit2-*`). Another 63 focused tests on 24.19 covered
tool guards, child authority, nested models, typed outputs, recovery,
processes and Herdr (`lab2/assigned-tests1`).

`loading-compat-11` and `loading-compat-15` passed native Pi
scripted smokes on 1.1.0 and 1.5.0 respectively. The latter
also passed code, API and reference checks and the full suite
(914 passed, seven skipped).

### Why eight messages took half a second

The leader in `bench/steering.ts` holds its first provider response
until the subscriber sees **all** transport receipts. Each injected
message gets a separate model request. Acknowledging the command,
enqueuing at Pi, observing the text at the provider and committing
consumption against a saved session measure four different intervals.
The prompt uses codemode on for eight inputs and off for 64. The
64-worker case has 63 streaming peers. The second schedule waits for
every peer to reach the provider before letting them stream.

In `steer-resource-{launch,together}/`, seven pairs against the release,
`3b6ea7c` moved launch provider p95 from 484 to 477 ms at eight
inputs. The tool and resource changes alone didn't help. The first
instrumented run in `screen-steer-queue/` took 80 ms to reply,
141 to commit dispatch intents and 591 to queue the last input.
The last seven transport writes each waited another 26–50 ms for
earlier writer turns. Three rotations on Node 26.14 and Btrfs gave
these diagnostic medians for 64 workers. Times are in ms.

| Variant | Reply p95 | Enqueued p95 | Provider p95 | Consumption p95 | Through close |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 72 | 549 | 561 | 1,167 | 1,562 |
| Let each receipt share an observation group | 68 | 503 | 526 | 1,089 | 1,513 |
| Give delivery one extra turn before reserving more | 65 | 408 | 424 | 984 | 1,366 |
| Pause reservations for the burst | 70 | 320 | 336 | 997 | 1,388 |
| Submit one batch and release the writer | 66 | 151 | 178 | 985 | 1,339 |
| Also hold the writer over the backend call | 71 | 125 | 146 | 959 | 1,328 |

Reject the last design. A delayed backend call would block inspection
and cancellation. Reject pausing reservations for the same reason.
The other controls still require eight trips through the writer.
`screen-steer-buffers/` compares delivery designs in three more
rotations. Submitting all eight at once took 167 ms to the provider.
Awaiting each acknowledgment with one ownership check per group
took 172. Keeping each check took 182. At 64 inputs, groups of eight
took 490 vs 319 with groups of 32. Use the latter bound for an
uninterrupted run of successful local queue acknowledgments.

Pi's streaming custom message path calls the agent's FIFO enqueue
before returning its promise. The backend checks that it is still
streaming for each call. Only this handle advertises synchronous
enqueue. Await every call, validate each reply and recheck ownership
and cancellation before the next. Save adjacent queue receipts with
one ordered write. Flush a pending prefix before reporting a refusal,
uncertainty or cancellation. Never overwrite consumption. An abrupt
failure can leave up to 32 local messages with durable dispatch
intents but no durable transport confirmation. These intents do not
authorize automatic redelivery. Process, Herdr and ordinary backend
calls still wait for each committed receipt. Single sends keep their
old path.

The five new tests pass on 22.19, 24.19 and 26.14 (`lab2/queue-test2-*`).
They contrast the two transport contracts, cancel during delivery and
fail the second record or the directory sync. No receipt was published
after failed sync. The first two or all 32 frames remained on disk
and the last three inputs never reached the backend. Code checks and
150 execution, lifecycle, backend and messaging tests passed on 24.19
(`lab2/steer-check3`, `lab2/queue-focus`).

`queue-buffer-{launch,together}/` compares the branch with the
release in nine fresh alternating pairs per cell. Run
`lab/host-steer.sh` with `MEASURE_THREADS=1`, `STREAMS=launch` or
`together` and `9 64-8-on 64-64-off 8-8-on` on Node 26.14. Then
run `lab2/steer-pairs.py` with both result directories. The `stats`
and `pairs.json` files include p50, p95, p99, standard deviations,
ratios and resource counters. These probes use the real Pi SDK
and a local scripted provider. Median trial p95s follow in ms.
The ratio is the median of the paired provider ratios.

| Schedule | Workers / inputs | Reply | Transport | Provider | Paired range | Checkpointed |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Launch | 8 / 8 | 8.9 → 8.8 | 24 → 14 | 43 → 31 | 1.36× (1.25–2.00) | 105 → 95 |
| Launch | 64 / 8 | 74 → 72 | 532 → 176 | 546 → 205 | 2.66× (2.45–2.94) | 1,087 → 1,099 |
| Launch | 64 / 64 | 96 → 69 | 1,228 → 186 | 1,337 → 324 | 3.82× (3.35–4.77) | 1,711 → 1,341 |
| Together | 8 / 8 | 7.1 → 6.2 | 21 → 11 | 39 → 29 | 1.41× (1.20–1.60) | 103 → 95 |
| Together | 64 / 8 | 22 → 25 | 46 → 31 | 67 → 55 | 1.32× (1.10–1.49) | 156 → 143 |
| Together | 64 / 64 | 53 → 52 | 185 → 68 | 331 → 207 | 1.55× (1.23–2.00) | 980 → 1,120 |

Every pair improved provider arrival. At 64 workers each run
emitted 7,182 peer events and either 1,601 revisions and 72 calls
or 2,049 and 128. Shorter transport meant fewer events overlapped
the burst. At launch for eight inputs the overlap fell from 4,806
to 1,072. For simultaneous streaming it fell from 1,350 to 893.
All workers still ran. Every saved input had one dispatch intent
and checkpoint evidence and every process exited without survivors.

Delivery is only part of the result. At launch with eight inputs
the paired ratio for consumption was 1.03 (0.93–1.10). CPU was
2,934 vs 3,062 ms, RSS 234 vs 232 MiB and elapsed including
exit 2,209 vs 2,278 ms. With 64 inputs it was 3,094 vs 2,872 ms
CPU, 235 vs 238 MiB RSS and 2,830 vs 2,356 ms through exit. At
64 inputs with simultaneous streams the paired consumption ratio
was 0.99 (0.80–1.19), exit 1.02 (0.89–1.10). The interval after
releasing the leader grew in all nine of those trials. Earlier
release leaves more uncommitted observations in flight. Investigate
the time to finish the session separately.

### Separating steering proof from response accounting

The leader in `screen-steer-tail/lead-summary` finished Pi's
eight steered turns 173 ms after sending. Its response queue
drained at 933 ms. The 36 writer groups carrying its observations
spent 337 ms inside appends. Other work filled most of the gap.
At 64 inputs the median backlog was 1,258 ms, including 810 in
258 appends. This provider returns messages locally. It doesn't
trigger Pi's pre-request checkpoint hook for these responses.

Three rotations each in `lab2/{steer-sweep.sh,steer-tail.py,lead-stats.py}`
tested the following hypotheses. Reversing only the local queue flag
took the eight-input provider time from 169 to 459 ms. Writing usage
and response completion together reduced the group count to 27 but
took 968 ms to consumption vs 939. Sampling context earlier too
reduced it to 18 and 890 ms. Both designs complicate ordered failure
handling. Publishing the saved input proof independently of response
accounting gave 269 ms. A directory size scan overlapped the first
part of this diagnostic screen. Use the separate paired runs below.

Only a headless in-process worker that received steering takes
this path. Like the existing pre-request hook, it uses Pi's actual
saved entries and the full durable session checkpoint. It can now
publish consumption before earlier response accounting finishes.
Keep messages in order, and keep model, usage, response and context
events in order on their existing queue. Wait for both before
publishing an outcome, including when saving the proof fails.
Leave supervisor ordinals, interactive sessions and unsteered
assignments alone.

In `screen-proof-end/summary`, doing this for all workers took
64-worker setup from 102 to 111 ms on native Pi. Preparing the
final checkpoint before accounting and reusing it afterward took
114. Reusing the consumption checkpoint alone took 87. Don't skip
shutdown validation or assume the worker file can't change. The
later cells ran substantially slower even before the first request.
These single trials don't establish a throughput change.

`proof-isolate-launch/` compares against `8e16d9e`. With 64 workers
and eight inputs, this change alone reduced consumption p95 from
946 to 257 ms in seven pairs (3.68×, 3.26–4.43). At 64 inputs it
fell from 1,337 to 497 (3.01×, 2.50–3.61). The eight-input process
took 2,013 vs 2,100 ms. There is no measured end-to-end speedup in
that comparison.

#### Both changes against v0.2.2

`proof-release-{launch,together}/` uses the same host protocol
with 11 pairs and adds `1-128-on`. That cell has no peers even on
the second schedule. The table gives median trial p95s in ms, the
paired consumption ratio and range, and full process time including
shutdown, saved replay and verifying the proof. All 176 processes
exited cleanly with matched revisions, calls and peer events.

| Schedule | Workers / inputs | Provider | Checkpointed | Paired range | Process |
| --- | --- | ---: | ---: | ---: | ---: |
| Launch | 1 / 128 | 510 → 342 | 1,190 → 420 | 2.94× (2.43–3.70) | 1,950 → 1,760 |
| Launch | 8 / 8 | 44 → 35 | 109 → 52 | 2.26× (1.80–2.51) | 1,149 → 1,180 |
| Launch | 64 / 8 | 482 → 189 | 1,058 → 257 | 4.09× (2.04–5.42) | 2,172 → 2,101 |
| Launch | 64 / 64 | 1,137 → 330 | 1,440 → 544 | 2.95× (2.58–3.12) | 2,559 → 2,489 |
| Together | 8 / 8 | 40 → 29 | 98 → 44 | 2.33× (2.06–2.48) | 1,060 → 1,087 |
| Together | 64 / 8 | 71 → 57 | 168 → 78 | 2.05× (1.53–2.45) | 2,096 → 2,159 |
| Together | 64 / 64 | 330 → 205 | 978 → 261 | 3.87× (3.30–5.09) | 2,393 → 2,218 |

The 64-worker launch saw eight peers at send. With eight inputs,
reply p95 was 69 vs 75 ms, transport 457 vs 166, provider arrival
2.56× faster paired (1.18–3.88) and post-release settlement 640 vs
883 ms. Process CPU was 2,756 vs 2,762 ms and peak RSS 233 vs
234 MiB. The candidate's eighth trial took 489 ms to reply, 634 to
the provider and 723 to consumption. The commands still occupied
revisions 360–367. Artifact modification times show a 437 ms gap,
but session files continued changing within it. The resource samples
can't identify the cause. That trial stays in the results.

With 64 inputs at launch, CPU fell from 3,075 to 2,923 ms, peak RSS
rose from 237 to 238 MiB and settlement after release took 1,222
vs 444 ms. The leader released much earlier. The whole job improved
little and the peer request tail still warrants attention. With
all peers streaming, eight-input reply p95 rose from 24 to 25 ms
and total process time increased in eight pairs. At 64 inputs that
schedule improved total elapsed in nine pairs.

The new deterministic check blocks the first usage receipt. It
observes the consumed input and checkpoint with no assigned result,
then verifies both usage receipts and confirmed cleanup. All 12
scripted backend tests passed on all three Node versions, including
the lost receipt case with 40 inputs. The first type check caught a
missing phase guard in the new assertion. See `lab2/proof-check2`
and `lab2/proof-scripted-*`.

### Can native Pi delegate only the search syscall?

After reducing resource discovery, a native profile in
`profile-jsc-loader/` still had 105 of 1,531 launch samples in
`native!spawn`. Zod work accounted for 182 inclusive samples,
spread across record, transition, backend and other schemas.
Of 96 structured clone samples, 44 ran inside Pi's context hook.
The profile is for attribution only. A disk inventory overlapped
the end of collection.

`lab2/bun-work.py` tries path resolution, buffering a child stream
and starting one thread on demand. Unlike the earlier SDK worker
experiments, the thread runs only the approved search code. It
starts when searches overlap in a large team. Each search has
a child, an independent scope and Linux parent-death protection.
The 64-worker command p95 in `screen-bun-work/` was 599 ms before,
601 with path lookup, 571 with buffering and 493 with the thread.
Removing the guard took 501 ms. These are single trials.

`bun-lazy-pairs/stats` repeats the guarded thread experiment
against `ec5f6cc` in seven pairs on Pi 1.5, Node 24.19 and tmpfs.
At 64 workers the command p95 fell from 561 to 489 ms, paired
1.17× (1.06–1.28), and setup from 90 to 73 ms. First result fell
from 745 to 670 ms. The second request gap p95 rose from 61 to
68 ms, loop delay from 10 to 12 ms and CPU from 1,570 to 1,718 ms.
At 32 workers CPU rose in every pair, 888 to 1,010 ms. Across both
sizes the full process took 11.38 and 11.33 s and consumed 10.69
and 11.18 CPU seconds. Peak tree RSS stayed near 722 MiB.

Reject the thread. In `native-fault-r1/`, after terminating it
during two concurrent searches, the process IDs still existed.
`native-fault-r2/` shows all 12 were zombies, two repetitions
on Pi 1.1, 1.5 and the installed binary. The parent failed to
reap them while the session stayed open. Correctly reporting
unconfirmed cleanup does not fix the resource leak.

The separate Node launcher with JSON IPC reaped the children even
on forced helper loss (`native-fault-ipc/`). The probes in
`lab2/native-{check.ts,fault.sh}` use disposable child fixtures.
`bun-ipc-disk/stats` measures that alternative in seven Btrfs
pairs, installed Pi 1.10.0 and Node 26.14. At 32 workers the
first result fell from 681 to 617 ms in seven of seven, but both
request gaps worsened in six. At 64 workers the command p95
shifted from 880 to 773 ms, paired 1.07× (0.89–1.31). Wall
improved in three pairs and notifications in one. Full elapsed
time was 14.60 and 14.70 s, CPU 14.38 and 14.48 s, peak tree
RSS 589 and 600 MiB. Leave this transport off on native Pi.

### Cancellation between intent and dispatch

`lab2/abort-timing.{sh,ts}` times both serializers, including
queue entry, start and finish. In the first candidate activity
trace (`abort-trace-v2/trace`, 64 workers on Node 26, Btrfs),
a 71 ms acknowledgment spent 29 ms finishing a reservation,
21 ms in a waiting observation group and 20 ms in the command.
Three journal writes took 11 ms combined. A rebuildable checkpoint
took 10 and 12 publication groups occupied most of the rest. New
writes could still enter the store ahead of the command after its
arrival in the runtime.

`abort-hold-screen/` and `abort-pause-screen/` test six ways
each to defer work. See their local `abort-mode.py` copies.
In three rotations, holding new execution artifacts until the
control returned cut acknowledgment at preparation 16 from 66 to
28 ms and at request 32 from 61 to 40 ms. At first activity it
fell from 91 to 65 but drain rose from 373 to 407. Disabling
checkpoints was diagnostic only. Combining the hold with pausing
new reservations, dispatch and launch capture gave 61 to 18 ms
at preparation 16 and 63 to 34 ms at request 32. First activity
still had a slower drain, 318 to 341 ms. These are screening
results with independent sources of noise.

The `late` variant in the second experiment exposed a race.
If the runtime accepted cancellation during a preparation owner
check, it still called the workspace with an aborted signal.
The built-in workspace threw before starting and the coordinator
correctly refused to assume that an arbitrary throwing port had
done nothing. The lost proof left the run fenced. See the first
`cleanup_observed` with unconfirmed status in
`abort-pause-screen/prior+late-1-64-activity-1-on/run/journal.jsonl`.
The first test checked release too soon. The corrected test
waits for shutdown and reproduced the interrupted result on
`ec5f6cc` (`lab2/dispatch-red2`).

Check the signal before invoking the workspace, as the coordinator
already did before invoking a backend. Only the coordinator knows
that dispatch never happened. Keep the normal evidence requirements
after invocation. The new tests hold both checks open, verify zero
input usage, release of any prepared workspace and confirmed
shutdown. All 119 execution and lifecycle tests passed on Node
22.19, 24.19 and 26.14. See `lab2/dispatch-tests-*` and
`lab2/dispatch-check`.

#### Pause dispatch, retain the observations

`abort-batch-screen/` and `abort-choose/` isolate pausing before
dispatch, deferring new reservations and launch capture, sharing
a write for unresolved effects and input states, and holding new
execution artifacts. In the latter screen the pause and grouped
observations improved both acknowledgment and wait in all seven
pairs at three interruption points. Holding artifacts also helped
first activity, but needs a second publication path to avoid
blocking a preceding transaction on a later control. It had one
555 ms wait at provider entry 32. The draft files incorrectly sum
acknowledgment with the whole wait. Use the corrected `.pairs`
files and `lab2/abort-pairs.py`. Wait already includes acknowledgment.

The implementation waits outside the transaction queue. Only a
coordinator cancelling the run can defer new work. Only a committed
transition aborts it. Active backends and observers can still call
the runtime. A rejected or duplicate cancellation frees dispatch.
The owner check stays immediately before each dispatch. A cancelled
assignment can read its permanent reason without waiting behind
later writers. Other failures still check the queue. Outstanding
intents from one failed launch keep their effect and input order
inside the existing writer group.

`abort-run-dispatch/` compares the implementation against v0.2.2.
Eleven interleaved fresh pairs per trigger, Node 26.14, Btrfs,
64 in-process assignments. Medians in ms. The ratio column gives
paired acknowledgment speedup and range. Wait runs from request
through settled results. Exit includes startup, replay and shutdown.
The last column is peak family RSS in MiB.

| Trigger | Ack | Ratio | Wait | Close | Exit | CPU | RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Workspace 16 | 55.9 → 24.4 | 2.38× (1.99–2.78) | 272 → 178 | 8.2 → 5.9 | 1,067 → 975 | 1,414 → 1,282 | 209 → 202 |
| First activity | 74.4 → 71.2 | 1.09× (0.94–1.16) | 327 → 293 | 7.2 → 7.3 | 1,315 → 1,278 | 1,739 → 1,683 | 212 → 210 |
| Request 32, codemode off | 60.0 → 39.8 | 1.53× (1.26–1.91) | 402 → 342 | 9.3 → 8.6 | 1,577 → 1,464 | 2,125 → 1,930 | 223 → 221 |

The first activity improvement is small and won eight of eleven
acknowledgments. The other two won eleven. The slowest late wait
regressed from 455 to 548 ms. In candidate 10 a 163 ms gap
between assignment state and cleanup had regular 20 ms samples
with a filesystem request outstanding. No proof of which syscall
or why it waited. `stats` gives medians, p95s, standard deviations,
ranges and pair counts.

The journals in all 66 trials have 64 settlements and the same
0, 9 and 33 attempted requests by phase. `accounting` and
`lab2/abort-evidence.py` count a usage observation and two response
records per request. Median complete assignments shifted from
51 to 63, 39 to 46 and 25 to 23. In the last case more attempts
ended before receiving a final total. Keep them incomplete. The
earlier stop also avoided starting some backends. Every prepared
workspace was released. Replay matched the live state. No tasks,
leases or active reservations remained.

`abort-23-dispatch/table.txt` repeated the original 23 interruption
points on eight workers. All 46 fresh hosts passed. Six more
deterministic tests cover stale and repeated requests at preparation
and launch, interrupted writes and failed directory sync. Before
shutdown the interrupted launches published no uncertain transitions.
The store retained its owner and the one or two complete frames
that reached disk. All 172 execution, lifecycle and storage tests
passed on each installed Node version. See `lab2/abort-selection-*`.

### Checking the same session at shutdown

`sweep-completion2/` follows eight concurrent sessions for 64
rounds on `6611b94`. The first patch script collided with another
edit in the combined variant. These single runs compare means
over rounds 49–64 in ms and full workload wall time in seconds.
The strongest diagnostics deliberately omit validation. None of
them changes the delivered checkpoint protocol.

| Experiment | To provider | To settlement | Wall |
| --- | ---: | ---: | ---: |
| Existing checks | 111 | 312 | 20.42 |
| Reuse outcome without a stop checkpoint | 111 | 300 | 21.02 |
| Keep only the outcome transcript | 116 | 319 | 21.36 |
| Save session and transcript together at stop | 112 | 307 | 20.45 |
| Reread the previous immutable bytes on a digest hit | 110 | 291 | 21.45 |
| Group manifests, join duplicates, check versions | 111 | 304 | 20.18 |
| Also seed links and overlap reads and saves | 110 | 281 | 19.58 |
| Omit the second save, reference checks and most readback | 99 | 275 | 18.36 |

Even the last variant grew from 83 to 99 ms to the provider.
Keep the second checkpoint. Concurrent transcript construction can
sample the session before publication, and a matching leaf alone
cannot prove the underlying bytes are unchanged. Continue with the
shared writer and the cost of restoring long records. Scripts and
per-variant diffs are in the result directory.

### Which receipt has to come first?

The setup clock starts on entry to the backend. Reserving an
in-process identity with launch intent took 64-worker setup from
90 to 57 ms in `screen-bind/` (Pi 1.5.0, Node 24.19, tmpfs).
Command p95 moved from 561 to 573 ms and the first settlement
from 751 to 748. This changes the evidence on a failed preflight.
Guessing the effective model at reservation would also miss SDK
fallbacks and could misattribute the choice.

One combination took 14 ms in setup. Discard it. The scripted
provider bypasses the payload callback, so a request can start
before the model observation is durable. In `screen-bind-check/`
I gated the session's context transform before the stream function
and waited on the same receipt before returning a handle. These
are single trials in ms. See `lab2/bind.py` and the saved patches.

| 64 workers | Setup | Command p95 | First settlement | Through cleanup | Loop p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `97c333a` | 84 | 537 | 740 | 903 | 10 |
| Gate the transform and handle | 76 | 538 | 727 | 891 | 11 |
| Also reserve the identity early | 51 | 560 | 750 | 905 | 10 |
| Also overlap opening and join duplicate puts | 54 | 545 | 730 | 879 | 16 |

An independent file check during opening reached 39.5 ms with
reservation and both gates. It still risks acknowledging a put
past a failed writer. Command p95 rose to 562 ms and loop p99 to
17 ms. Keep enrollment, model recording and publication in order.

### What a verifier checks twice

`decode-profile/` instruments the first verified open on Node
26.14 and Btrfs. For 100,000 mixed revisions at `97c333a`, one
1,222 ms scan spent 185 ms decoding, 421 checking
schemas, 355 hashing and 109 on artifact checks. On the fixed
history, decoding took 128 ms, schema checks 312 and hashing 256.
Replay itself took 9.5 ms on the fixed history and 290 on mixed.
These are diagnostic timings. See `lab/replay-speed.sh`.

Every frame must match the exact next revision, the preceding
verified digest and its own SHA-256. Inside this scanner those
equalities also establish the numeric bounds and digest format.
Validate the preceding digest when resuming a saved check. Retain
the public schemas and all other checks, including receipt binding
and referenced artifacts. For two common flat events without
artifacts, construct a record in canonical key order and let
`JSON.stringify` escape and encode it in one pass. Other shapes
still use the general encoder. No storage or writer format changes.

Three rotations each in `decode-special/` and `decode-layout/`
used `lab2/replay-special.{sh,py}`. In the first screen the fixed
case took 814 ms before, 709 with linked checks alone, 741 with
handwritten field ordering alone and 601 with both. Skipping
validation and hashing would still take 267 ms on fixed and 622
on mixed. In the second, composing the ordered object brought
fixed from 815 to 536 ms, mixed from 1,362 to 1,089 and 10,000
long records from 138 to 109. Hand-escaping strings took 547 and
1,074 on the large cases. Keep the simpler encoder. A cache keyed
on user fields retains input-dependent shapes, and an array of
keys as a replacer took 695 ms on fixed.

`chain-release/` uses seven release pairs per workload and
`chain-250k/` extends the mixed case to 2,500 workers in five pairs.
Each fresh process uses the same runtime and compile cache policy.
`lab/history-frozen.sh` clones a byte-identical release fixture for
each side, checks all retained files after each read and allows
only new ownership evidence after reopen. No other files changed.
Times in ms below include schema checks, digests, references and
replay. Ratios are paired medians and full ranges for the first
verified open. CPU and peak RSS (MiB) refer to this open.

| Revisions | Open on v0.2.2 | Open here | Speedup | CPU | RSS | Owner reopen |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1k mixed | 62 | 52 | 1.16× (0.96–1.29) | 117 → 96 | 103 → 100 | 70 → 63 |
| 10k mixed | 215 | 165 | 1.29× (1.23–1.42) | 311 → 256 | 126 → 124 | 255 → 208 |
| 10k long | 212 | 149 | 1.47× (1.37–1.71) | 321 → 248 | 128 → 126 | 223 → 163 |
| 100k fixed | 1,009 | 569 | 1.77× (1.26–1.91) | 1,314 → 855 | 234 → 219 | 991 → 575 |
| 100k mixed | 1,707 | 1,142 | 1.49× (1.43–1.70) | 2,341 → 1,697 | 256 → 253 | 2,091 → 1,543 |
| 250k mixed | 3,582 | 2,474 | 1.45× (1.42–1.51) | 4,356 → 3,319 | 388 → 385 | 4,517 → 3,342 |

Through process exit at 100k mixed, the saved queries took
2,119 → 1,511 ms, latest status 1,999 → 1,396, exact result
1,777 → 1,275 and the owner workflow 2,523 → 2,019. At 250k
those four comparisons were 4,184 → 3,079, 4,042 → 2,860,
3,652 → 2,493 and 5,285 → 4,102. See both `table.txt` files
for spread and short phases that got slower. For example, listing
the fixed 100k run took 1.4 → 5.6 ms. A first open still reads
every record and keeps the history. No claim of constant time or
a substantial reduction in retained memory.

For the incremental effect, `chain-isolate-r2/` compares just
`engine/storage/journal.ts` against `97c333a` in nine pairs. The
first attempt copied an existing seed to a different bound path.
The catalog correctly omitted it. The rerun creates the seed in
place and checks its inventory. See `lab2/chain-isolate.sh`.

| First verified open | Before ± SD | After ± SD | Paired speedup and range |
| --- | ---: | ---: | ---: |
| 100k fixed | 810 ± 17 | 557 ± 16 | 1.45× (1.40–1.57) |
| 100k mixed | 1,341 ± 40 | 1,102 ± 24 | 1.22× (1.17–1.26) |
| 10k long | 142 ± 7 | 110 ± 4 | 1.27× (1.22–1.52) |

Times are medians and sample standard deviations. `dispersion`
in each result directory adds CPU, heap and process measurements
(`lab2/replay-both.py`). At 100k mixed the release and candidate
standard deviations were 132 and 48 ms, at 250k mixed 72 and 111.

The first differential generator allowed NUL in a supposedly
valid identifier. Both readers refused it. With the corrected
generator (`chain-corruption/verify-frame-r2.mjs`), both read 300
complete histories, isolated 34 partial tails and rejected 1,766
others per runtime. All frames, offsets, tails and public errors
matched on Node 22.19, 24.19 and 26.14. Tests cover reordered
Unicode, defaults, receipt and artifact checks, added fields and
broken links on full opens and suffixes. See `lab2/chain-tests-*`
(84 passes per runtime) and `lab2/chain-check`. The earlier type
check caught the test's inferred dictionary type.

### Fewer files or cheaper writes?

Two screens at `97c333a` tried different ways to freeze and
prepare the dirty 3,000-file fixture with setup. These are single
Node 26.14 trials on Btrfs, in ms. They include the complete
workspace benchmark with Git, preview, edit, apply, retry and
rollback. See `work-pack-screen/`, `work-small-screen/` and
`lab2/work-{packed,small}.py`.

| Variant | Freeze | Repeat | Prepare | Exit | CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 2,077 | 904 | 2,508 | 10,113 | 14,109 |
| Store small blobs in containers | 939 | 999 | 2,284 | 9,637 | 13,053 |
| Read ahead one batch | 1,997 | 815 | 2,715 | 9,987 | 13,344 |
| Share a directory sync after linking the batch | 1,941 | 825 | 2,278 | 9,429 | 12,907 |
| Read ahead and share the sync | 2,237 | 771 | 2,414 | 10,203 | 13,565 |
| Second screen control | 2,013 | 962 | 2,598 | 10,252 | 13,591 |
| Batch destination directory syncs | 2,467 | 895 | 2,418 | 10,316 | 13,286 |
| Read artifacts through callbacks | 2,019 | 829 | 2,235 | 9,569 | 13,197 |
| Write with the flush option | 2,470 | 889 | 2,704 | 10,802 | 13,254 |
| Open with `O_SYNC` | 3,179 | 857 | 3,049 | 11,385 | 12,881 |

Packing files up to 8 KiB into 4 MiB containers cuts the number
of durable publications. The prototype checks the container and
every referenced byte on read, but only the worktree base reader
knows how to resolve those entries. A snapshot, its consumers and
an older reader still expect each referenced blob to be readable
independently. Reject this private format. Combining both directory
changes, a cheaper presence probe, callback reads and flushed writes
took 2,090 ms for freeze and 2,227 for preparation. Omitting readback
would give 1,806 and 2,283. Keep readback.

### How much is waiting for another turn?

`screen-floor/` and `screen-clocked/` are single native Pi
trials on tmpfs at `cbd03a1`. All times are ms. The first
screen omitted owner checks, journal metadata checks, reference
checks, readback and record parsing in a **diagnostic** build.
Setup went from 88 to 83 and command p95 from 554 to 489.
Even those omissions don't remove the wait. The final combination
in this screen failed to build when a second edit looked for an
already removed verification call. The remaining trials and
patches are under the mode directories.

Switching file operations to synchronous calls in the first screen
gave 205 ms command p95. The first request itself came at 139 ms
instead of 72. The loop paused for 112 ms at p99, and the journal
needed 1,006 groups instead of 104. The second screen tried giving
back control at different boundaries. The timer starts at the
writer turn. A time slice doesn't bound the CPU spent in callbacks
elsewhere. See `lab2/{floor,clocked}.py`.

| 64 workers | Setup | Command p95 | First result | Cleanup complete | Loop p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 88 | 547 | 730 | 901 | 10 |
| Leave journal writes async | 76 | 555 | 746 | 876 | 18 |
| Leave journal sync async | 66 | 203 | 685 | 805 | 61 |
| Yield after 0.5 ms | 89 | 465 | 721 | 848 | 16 |
| Yield after 2 ms | 69 | 394 | 707 | 803 | 27 |
| Yield after 4 ms | 80 | 243 | 697 | 804 | 46 |
| 2 ms and overlap enrollment with setup | 38 | 414 | 673 | 784 | 31 |
| 2 ms and enroll together with model | 37 | 374 | 684 | 786 | 36 |

The last two also join duplicate puts and open local resources
in parallel. They begin session setup before confirming enrollment.
The first model call still waits for both receipts. Keep these
experiments out of production. Both would pay for earlier requests
with slower controls and a different preflight failure path.

### What the next assignment pays for the same history

`session-large-release/` reproduces `bench/session.ts` at 10,000
Pi entries on Node 26.14 and Btrfs. Seven pairs compare v0.2.2
with `cbd03a1`. An unchanged file still submitted 80 artifacts
and read 6,003,318 logical bytes across verify and query. The
complete save, verify, query and compose took 31 → 32 ms on the
durable port and 45 → 49 on the process port. Process exit across
all cases including branching, compaction, edits and checks took
1,501 → 1,546 and 1,506 → 1,548 ms respectively. The corresponding
paired ratios were 0.98× (0.95–1.04) and 0.98× (0.95–1.00).
These are small losses before the restore change below. See
`lab2/session-pairs.py`, `summary.txt` and `ratios`.

At 50,000 entries in `session-large-prof/`, validateRecords
accounted for 3,248 samples, hashing for 1,980 and GC for 1,664.
The benchmark checks every result against a second parse. A
profile including that check overstates the cost to a real worker.

`restore-stages/` separates four actual Pi restores, one appended
answer per restore and a fresh checkpoint. It checks the branch,
the full original prefix after every reply, the unchanged source
and the last checkpoint's materialized bytes. No provider runs.
For 50,000 entries on v0.2.2, materializing took 42 ms per restore,
grammar checks 123, writing and syncing 9, opening Pi's manager
94, rechecking grammar on save 115 and publication 66. See
`lab2/restore-table.py` for the per-cycle accounting. Exclude
the initial checkpoint from the save spans.

Two rotations at 50k in `restore-paths/` gave these mean cycle
times per process, summarized by the median in ms. See
`lab2/restore-exp.py`.

| Variant | Open | Save | Cycle | Process exit |
| --- | ---: | ---: | ---: | ---: |
| `cbd03a1` | 257 | 187 | 444 | 3,296 |
| Drop a redundant byte copy | 247 | 180 | 427 | 3,175 |
| Hand-check common fields | 275 | 175 | 451 | 3,285 |
| Read chunks in parallel | 276 | 204 | 481 | 3,397 |
| Retain only count and digest | 157 | 210 | 368 | 2,964 |
| Transfer the restore's checked IDs to the next save | 261 | 70 | 331 | 2,717 |
| Also take IDs from the preceding save | 165 | 80 | 245 | 2,484 |
| Skip both grammar checks, diagnostic only | 139 | 64 | 203 | 2,126 |

Keep a single weak hint per artifact port. A matching worker and
checkpoint digest permit a restore to take the previous index.
The worker still retrieves and verifies every chunk and the
assembled content. Hash the actual prefix before using its IDs,
reparse the last record and validate every new parent and ID.
Move the set once, synchronously. A sibling or the original manager
must rebuild if the set has already moved. A failed extension
discards the index. Sessions above 16 MiB still use a full parse.

`restore-weak/ratios` compares with v0.2.2 in seven interleaved
pairs per workload. Each cell averages four cycles, then the table
takes medians and the full paired range. Times are ms. Exit
includes module loading, creating and saving the initial session,
four cycles, correctness checks, GC and close. The process port
uses the process backend's artifact reader and writer in this
driver. There is no supervisor in these timings.

| Entries and port | Open | Save | Cycle | Paired speedup | Exit | CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1k durable | 8.6 → 5.8 | 9.1 → 6.7 | 17.9 → 12.8 | 1.38× (1.32–1.51) | 571 → 553 | 755 → 727 |
| 10k durable | 55 → 36 | 36 → 20 | 92 → 56 | 1.62× (1.60–1.78) | 1,024 → 891 | 1,355 → 1,177 |
| 10k process | 55 → 36 | 39 → 22 | 94 → 59 | 1.57× (1.50–1.64) | 1,010 → 882 | 1,322 → 1,172 |
| 50k durable | 255 → 151 | 179 → 75 | 433 → 227 | 1.92× (1.86–1.97) | 3,098 → 2,276 | 4,455 → 3,408 |

At 50k the standard deviation for a cycle fell from 5.6 to
3.1 ms, sampled peak tree RSS from 528 to 490 MiB, collected
heap from 66.5 to 65.3 MiB and loop p99 from 117 to 89 ms.
At 10k, peak RSS rose from 302 to 306 MiB on durable and 300
to 302 on process. Heap stayed within 0.2 MiB at both sizes
below 50k. Read and write calls and byte counts matched in
every pair. No descendants survived.

`restore-isolate/` compares with `cbd03a1` at 10k durable.
Only `engine/agent/conversation.ts` changes. A cycle took
94 → 55 ms, paired 1.70× (1.63–1.86). `restore-flush/` uses
fresh ports and forces collection before each restore. This
eliminates reuse across sessions. At 50k open alone took 274 →
279 ms, save 188 → 74 and a cycle 462 → 353, paired 1.30×
(1.28–1.42). Process exit took 3,346 → 2,929 ms and collected
heap stayed at 38.7–38.8 MiB. At 10k the cycle took 100 → 74
ms. Both comparisons use seven pairs.

See the frozen drivers in each directory, `lab2/restore-pairs.py`
and `lab2/indexed-restore-*`. The new test opens the same
checkpoint twice, exercises edits, repeated IDs and invalid
appends, then saves the original and both branches independently.
The focused suites passed 38 tests on each supported Node line.

### The 16 MiB boundary

`restore-over/` extends the previous test to 100,000 entries
(about 30 MB). In five pairs on Node 26.14, v0.2.2 took 876 ms
per cycle and `16236e4` took 858. The file exceeded the limit on
retaining a validation index. The full process took 5,735 →
5,721 ms. Sampled peak tree RSS fell from 772 to 708 MiB, but
the full parse returned on every open and save.

In three rotations in `restore-limit/`, limiting the ID count
and length rather than file bytes cut a cycle from 847 to 486 ms.
`index-memory/memory.csv` accounts for its cost. The probe uses
a minimal session file owner and a hashing sink so the collector
can distinguish the index from SDK entries and retained blobs.
On all three runtimes, a live manager with 100,000 short IDs held
about 4.8 MiB more heap after collection. The extra heap disappeared
on release. Multiplying that by every idle manager is unwarranted.

`restore-soft/` tests whether only a weak hint is enough above the
limit. The original took 869 ms per cycle across three more
rotations. A weak set of IDs took 711, a weak reference to the
whole index 489. At the end of a validation, keep a strong index
only for prefixes up to 16 MiB. For longer prefixes the session
manager itself holds only a weak reference. When revalidating
exactly the same prefix length, reuse its freshly checked digest.
Never reuse it for different bytes. `index-memory-soft/memory.csv`
shows 1, 21 and 1 KiB difference between holding and releasing the
100,000-entry manager on Node 22.19, 24.19 and 26.14 respectively.
All managers became unreachable in the probe. See
`lab2/{restore-large.py,restore-weak.py,retain-index.ts,retain-index.sh}`.

`weak-head/ratios` compares this implementation with the release
in seven fresh pairs. On the same 100k workload the initial
checkpoint took 841 → 834 ms. Opening Pi took 562 → 321 ms and
saving the new checkpoint took 351 → 150 ms. Mean cycle time per
process fell from 915 to 470 ms (SD 80 → 24), paired 1.93×
(1.69–2.39). The full process including setup and verification
took 5,928 → 4,256 ms, paired 1.42× (1.33–1.51), and 8,975 →
7,131 CPU ms. Peak tree RSS fell from 747 to 729 MiB and collected
heap was about 93 MiB on both. Although p99 timer delay fell from
211 to 32 ms, the maximum was 298 → 297 ms. The driver includes
the independent parse used to check correctness. Do not infer
input latency from this timer.

A forced miss exposed a cost. `weak-loss/ratios` uses a fresh
artifact reader and forced collection on each restore (five pairs
against `16236e4`). Open took 540 → 590 ms, slower in every pair.
Saving still improved from 386 to 193 ms. At 10k where the original
already indexed the file, the cycle ratio was 1.007× in nine
ordinary pairs (`weak-counted/`).

The missing index meant checking another SHA-256 on the first
load. In three rotations in `hash-cold-screen/`, checking a whole
digest took 571 ms to open and 159 to save. Keeping the prefix
digest via a copy of the in-progress hash took 564 and 172. Simply
deferring the index cost 572 and 419. Keep the prefix. This checks
all bytes of every chunk and the full content digest. It preserves
reuse if the last record changes. Older single-file checkpoints
use the original independent checks. See `lab2/restore-hash.py`.

| Final design, Node 26.14, Btrfs | Open ms | Save ms | Cycle ms, SD | Paired cycle speedup, range |
| --- | ---: | ---: | ---: | ---: |
| 100k, forced miss vs 16236e4, 9 pairs | 525 → 525 | 345 → 148 | 872 → 677, 12 → 16 | 1.28×, 1.24–1.35 |
| 100k, ordinary vs v0.2.2, 7 | 532 → 302 | 343 → 145 | 879 → 448, 20 → 7 | 1.96×, 1.90–2.04 |
| 10k durable vs v0.2.2, 7 | 55 → 32 | 36 → 21 | 92 → 53, 2 → 1 | 1.71×, 1.66–1.75 |
| 10k process port vs v0.2.2, 7 | 57 → 34 | 39 → 22 | 96 → 56, 2 → 3 | 1.74×, 1.62–1.90 |

These are session **entries**. See `lab2/hash-pairs.sh` and
`{hash-fresh,hash-reuse,hash-mid}/ratios`. Each process runs four
restores, appends replies, saves and checks the results. In the
ordinary 100k pairs the full process took 5,863 → 4,184 ms and
8,682 → 6,796 CPU ms. Peak RSS was 735 → 663 MiB, collected heap
93 → 93 MiB, p99 timer delay 206 → 18 ms, maximum 282 → 287 ms.
With forced misses total elapsed was 5,769 → 5,081 ms, CPU
8,524 → 7,469 ms, peak RSS 661 → 667 MiB and collected heap 39 MiB
on both. The result depends on how long the collector leaves the
hint alive. Pi's session load and the full read and write still
scale with history. On Node 22.19, 24.19 and 26.14 all 96 focused
tests passed, including a bad content digest over intact chunks
and the historical format (`lab2/hash-checkpoint-*`).

### Returning to the launch queue

A correction to the timing experiments under “How much is waiting
for another turn?”. All `+artifact` replacements there and the
related shortcuts below in `screen-obs-{coop,adapt}/` performed
file and directory syncs but omitted artifact fault callbacks,
including measurement callbacks. They also simplified error paths.
The journal callbacks remained. Treat those timings only as bounds
on potential work removal. They cannot establish a gate result.

The `16236e4` control in `screen-obs-coop/` reached command p95
at 636 ms, setup p50 at 99 and first settlement at 859. Grouping
three completion observations reduced journal groups from 103 to
90. First settlement improved to 772, but setup took 113 and stop
p95 rose from 36 to 51. Issuing them in parallel took stop to 68.
A cooperative queue which checks a 1 ms slice between continuations
and gives the writer and setup priority took 580, 92 and 757 with
the regular asynchronous store. Loop p99 fell from 10.5 to 5.6 ms.

Giving that scheduler blocking storage and starting sessions during
enrollment reached 242, 33 and 725 (`lab2/obs-coop.py`). In
`screen-obs-adapt/`, repeating that combination took 258, 35 and
721. Restricting the overlap to reading resources took 257, 48 and
711. Waiting for enrollment before reading anything took 337, 65
and 962. Reversing just the journal write or just artifact storage
took command p95 back to 600 or 567. Leaving journal file sync
asynchronous took 241. Removing the time slice took the p99 loop
pause to 96 ms. These are single trials. See `lab2/obs-adapt.py`.

### Speeding up the front can still delay replies

`screen-io-second/` restores every measurement and fault callback.
See `lab2/{io-second,setup-gaps}.py`. A name collision with an
earlier scheduling flag ended `screen-io-slice/` on the third
variant. The rerun rotates through the changes on tmpfs at 64.
The blocking experiment retains the real journal file sync on its
asynchronous path. It still simplifies the error paths, so these
results only screen mechanisms. Times are ms. Each row is a single
trial using Pi 1.5, Node 24.19 and the same faults and warmup.

| Change | Setup | Request 1 p95 | Gaps p95 | Request 3 p95 | First result | Loop p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 16236e4 | 89 | 605 | 58 / 63 | 683 | 795 | 12 |
| Priority slices, early capture, blocking store calls | 48 | 269 | 192 / 184 | 576 | 719 | 11 |
| Also start session before enrollment | 40 | 273 | 205 / 184 | 575 | 733 | 9 |
| Instead wait for enrollment on all reads | 53 | 291 | 211 / 177 | 612 | 787 | 13 |
| Keep all syncs async | 54 | 322 | 182 / 180 | 593 | 761 | 9 |
| Restore async ownership checks | 65 | 450 | 139 / 146 | 587 | 731 | 11 |
| Restore async write via handle | 89 | 529 | 62 / 62 | 605 | 714 | 7 |
| Restore async write via callback | 83 | 512 | 73 / 70 | 594 | 729 | 10 |

The gaps in `gaps` use each worker's provider timestamps, then
take percentiles. They can't be recovered by subtracting the two
endpoint percentiles. The priority rule gave the writer, session
creation and the prompt first choice on each 1 ms slice. That
left active work waiting even on a mostly responsive event loop.

On Btrfs, the same experiment delayed the very first request
from 144 to 208 ms and first result from 1,055 to 1,289 ms despite
a command p95 of 776 → 580. The gaps grew from 51 / 51 to 258 /
178. Loop p99 doubled from 11 to 22 ms. Keeping all syncs async
gave 610 ms command p95, 101 ms setup, 108 / 103 gaps, 1,044 to
first settlement and 11 loop p99. At 32 workers that last design
gave 61 ms setup against 152. Reject blocking storage on the
coordinator. See `screen-io-real/{summary,gaps}`.

### Follow the idle time

`burn-b2/` includes CPU profiles for 64 workers and for 1,000
queued on Node 26.14 and 24.19. `lab2/{burn.sh,burn.py,idle.py}`
align the local profiler with request timestamps, from command to
last settlement. During the Node 26 launch between first and last
provider calls (913 ms), there were about 158 ms idle. Around
44 ms went to direct searches still running before the search
host started, 29 to checking that the host still had the right
environment, 38 to project instructions and 29 to asynchronous
stat calls. The 1,000-assignment trace spent 15.43 of 29.32 s
idle. Journal file sync intervals covered 6.00 s, artifact file
syncs 3.54 s and artifact directory syncs 5.32 s. Intervals
include callback delay, can overlap, and can include CPU work.

`screen-balance/` changes who gets the next turn in the isolated
scheduler (`lab2/balance.py`). Up to 50 ms of priority for active
tools, then the earliest wait, gave 517 ms command p95, 105 ms
setup, 93 and 85 ms gaps, and 829 ms to first result. With a
0.3 ms slice the gaps fell to 77 and 69 at a cost of 113 ms setup.
At 3 ms setup fell to 56 but gaps were 117 and 110, with loop p99
at 18 ms. Yielding after every continuation raised journal groups
from 104 to 489 and setup to 150 ms. The unmodified control at
`b2f8a45` took 671 ms command p95, 110 ms setup, 63 and 64 ms
between requests and 892 ms to first result. No steady choice
of priority gave every ready worker enough service.

`burn-b2/*/idle` classifies those intervals by *outstanding*
method calls. On Node 26 the writer had both an artifact put
and journal append pending (without a checkpoint) for 19.82 s,
including 10.24 s idle. On Node 24 it was 21.17 s with 9.77 s
idle. At 64 on Node 26 it was 1,353 and 362 ms respectively.
The store still runs them in order. The potential gain from
overlapping their work is at most part of those figures.

#### Handing off the filesystem calls

`channel-runtime1/` uses a dedicated thread with an empty
environment, a message channel, and a shared counter to signal
completion. Startup took 11, 23 and 29 ms on native Pi 1.5,
installed Pi and Node 24.19. A 0.1 ms wait limit was enough for
1,600, 1,600 and 1,600 of 1,600 cached six-byte reads. The
median read including the round trip took 17, 15 and 19 µs.
Those limits constrain a single requested wait. Actual wakeup
can be later. See `lab2/channel{.sh,-ping.mjs,-check.ts}`.

`screen-lane/` exercises that protocol in the actual benchmark.
Unlike the earlier thread it can return a ready reply without
another event loop turn. The same thread handles no sessions,
extensions or tools and joins before close. It checks owner and
journal identity, reads back publications, stats references, scans
instruction candidates, writes journal bytes and optionally handles
syncs. These experiments keep fault hooks but simplify errors.
They assume a single open store. With the ordinary async syncs
it took command p95 to 580 ms against 569 and setup to 92 against
92. Adding the syncs gave 276, but 145 ms loop p99 and 1,060 ms to
first result against 11 and 771. Polling ready replies at each
scheduled continuation, with no blocked wait, took 698, 103 and
876 ms for command, setup and first result. Allowing a 25 µs wait
gave 582, 107 and 860. Reject the bridge. See
`lab2/{lane.py,lane-front.js,lane-worker.mjs}`.

#### Does overlapping writes actually help?

The first study's writer prototype lets a new publication start
after the prior journal append has checked its references and
identities. That can overlap the write and both syncs while the
put still awaits its own turn to return. `lab2/cascade.py`
retests that mechanism and compares more permissive schedules.
It preserves hook calls, stores and verifies the real data and
keeps the gate and timing report unchanged. Some variants can
start writes before confirming earlier success. Only run these
against disposable fixtures. The scripts and patches are evidence,
not a proposed change to the recovery protocol.

| Pi, tmpfs, one 64-worker trial | Setup | Command p95 | Gaps p95 | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| b2f8a45 | 98 | 650 | 82 / 89 | 858 | 1,016 |
| Callback reads, grouped reference and stat checks, handle writes | 93 | 570 | 61 / 58 | 753 | 897 |
| Open after journal identity checks | 79 | 546 | 79 / 66 | 748 | 899 |
| Also join duplicates and accept puts until the owner check | 102 | 634 | 86 / 90 | 868 | 1,016 |
| Let those groups start at journal queue entry | 81 | 535 | 65 / 64 | 718 | 872 |
| Remove all dependencies before staging each group | 102 | 640 | 82 / 100 | 848 | 985 |

See `screen-cascade/{summary,gaps}`. The group in the next-to-last
row starts when the journal operation gets its turn. Reaching the
front of the queue does not mean it's safe to write.

In `queue-cascade/summary`, the unmodified Node 26 run of
1,000 assignments on Btrfs took 27.03 s. Starting the next
publication after the journal identity checks took 36.72 s.
The cheaper reads and stat checks took 35.01 s. Opening at
queue entry and joining duplicates took 35.16 s. An independent
artifact queue took 34.29 s. Running every group in parallel
took 45.99 s. Every case produced 26,001 frames and 8,007
artifact file and directory syncs.

There was substantial drift. After the final variant the same
unmodified control took 44.17 s (`queue-bracket/summary`).
Journal sync intervals rose from 5.52 to 12.33 s, artifact
file syncs from 3.28 to 7.77 s and directory syncs from 4.93
to 10.24 s on those controls. CPU changed from 34.88 to 36.62
s. These trials don't establish a regression due to overlap.
Neither screen justifies a more complex failure protocol.

### How much of a directory entry needs an await?

The Node 26 launch profile in `burn-b2/` still charged 23 ms to
Pi's listing loop and 11 to the replacement stat operation between
the first and last provider requests. The release made a kernel
call for each row. The first v2 version avoided that for ordinary
entries but still constructed the full path, looked up each name
again, allocated promises and resumed the SDK loop for every row.

`list-choice2/` compares three rotations on Btrfs with Node
26.14. Each uses the same tool fixture as `tools-yield/` and
checks the hash of the full serialized return values. Times are
per batch of 30 calls with 500 entries or 10 with 5,000 entries.
See `lab2/{list-screen.sh,ls-fast.py}`. The first generated
function in `list-choice/` had an extra return keyword.

| Variant | 500 entries, ms | CPU ms | 5,000 entries, ms | CPU ms | Wide p99 timer delay |
| --- | ---: | ---: | ---: | ---: | ---: |
| b2f8a45 | 35.9 | 49.8 | 112.9 | 139.2 | 4.0 |
| Change only the readdir callback | 37.1 | 51.2 | 112.0 | 140.3 | 3.1 |
| Read entry types and format rows directly | 12.2 | 18.0 | 35.7 | 51.1 | 1.9 |
| Sort by name without cached lowercase keys | 12.8 | 18.6 | 34.1 | 49.5 | 1.9 |
| Format all rows without yielding | 10.4 | 15.7 | 31.5 | 47.5 | 3.9 |

The direct prototype deferred links and partial listings to the
existing implementation. Keep a yield while processing the rows.
Retain Pi for aliases, tiny limits and inaccessible directories.
Use Pi's original definition and renderers. Handle links and
ambiguous names by following and checking the actual path. Keep
the worker's plugin precedence and Windows dispatch unchanged.

The native compatibility probe found a difference the pinned
dependency didn't expose. Pi 1.10 truncates a limit of 17.5 to
17. Pi 1.5 doesn't. Delegate noninteger limits to the installed
tool. `ls-oracle/` retains the mismatch. In `ls-oracle{2,3}/`, all
156 inputs and one abort matched on each of Pi 1.1, 1.5, 1.10
and Node 22.19, 24.19, 26.14 with SDK 1.5. These include aliases,
broken links, missing paths, invalid UTF-8, case, Unicode
and combined limits. All six processes in each verification
exited cleanly. All 23 focused tests passed per Node version,
including abort listener counts. See `lab2/list-{oracle.*,yield-*}`.

`list-final/ratios` has the first 11 pairs against v0.2.2. The
paired speedups were 21.40× and 20.61× within the tool, time
through exit 1.56× and 2.56×. Timer p99 rose from 1.16 to 1.51 and
1.31 to 2.74 ms. `list-prior/` compares with the branch before the
change in seven pairs. The tool still improved 3.31× and 2.71×,
and timers improved relative to that version.

In `list-turns/table` I tried yielding around the sort and the
formatter, sorting with cached lowercase keys, and merging
separately sorted blocks. In four rotations with 5,000 entries
the merge took 46 ms and cached keys 35 ms. Neither improved on
indexed iteration with yields, at 33 ms for the batch. Keep
256-row intervals and separate the expensive steps. A single
native sort can still block control on a very wide directory.

| Final listing vs v0.2.2 | Batch ms, SD | Paired speedup, range | First call ms | Batch CPU ms | Exit ms | Process tree peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 500 entries × 30 | 257 → 12.4, 11.2 → 1.2 | 20.66×, 16.18–23.42 | 11.55 → 2.17 | 295 → 20 | 707 → 461 | 151 → 143 |
| 5,000 × 10 | 734 → 31.6, 24.2 → 2.0 | 23.35×, 21.85–27.66 | 83.09 → 5.53 | 834 → 46 | 1,139 → 436 | 178 → 144 |
| Return one entry × 30 | 11.85 → 11.67, 0.56 → 1.27 | 1.02×, 0.79–1.09 | 2.50 → 2.35 | 21 → 19 | 463 → 474 | 143 → 143 |

`list-release/ratios` covers 11 new interleaved fresh process
pairs on Node 26.14 and Btrfs. Each side uses the same Pi
definition with the same directory contents. The v0.2.2 worker
invokes the SDK directly. The batch includes executing the tool,
checking and hashing its replies. It excludes host startup.
Including startup, exit and setup, the first two paired ratios
were 1.53× and 2.64×. Tree CPU was 927 → 657 and 1,399 → 603 ms.
The p99 timer readings were 1.18 → 1.38 and 1.38 → 2.27 ms.
The extra pause remains visible at 1 ms sampling resolution.
After collection all batch heap changes were within 0.1 MiB at
the median. Every output hash matched, including truncation
metadata. No process remained.

Reversing only this change in nine pairs at `b2f8a45` gave
36.33 → 11.21 ms (3.25× paired, 2.88–3.40) and 125.42 → 35.78
(3.50×, 3.18–4.17). Timer p99 was 2.10 → 1.29 and 3.95 → 2.62 ms.
See `list-reverse/ratios` and `lab2/list-{turns.*,screen.sh,ratios.py}`.

#### Does a faster listing speed up the team?

Reverse just the formatter and row loop against `b2f8a45`. In
`ls-runtime/summary`, nine fresh-process pairs inside Pi 1.5's
own runtime cut 128 listings of 200 files from 44 to 21 ms
sequentially, 28 to 12 ms eight at a time and 27 to 10 ms with
32 calls in flight. At 32 the reply p95 was 6.80 → 2.28 ms and
the p95 interval of a 1 ms timer was 6.52 → 2.24 ms. With four
concurrent listings of 5,000 files the latter rose from 4.75 to
5.57 ms. The full process took 629 → 521 ms and 188 → 157 MiB
peak, including both directory sizes. See `lab2/list-runtime.*`.

On the official Pi fanout workload the first seven pairs were
worrying. At 64 the command p95 rose from 577 to 679 ms, and the
first result from 763 to 930 ms. Starting in the other order for
12 more pairs gave 624 → 599 and 841 → 801. Preserve both series
in `ls-service{,2}/`. At 32 the paired wall ratio in those 12
trials ranged from 0.77× to 1.26×. No change of profiles, storage
or setup between the series. Both use Node 24.19, Pi 1.5 and tmpfs.

| All 19 pairs, ms | Command p95 (SD) | Setup p50 | Gaps p95 | First settlement | Stop p95 | Wall | CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | 284 → 296 (38 → 43) | 47 → 48 | 83 / 79 → 81 / 76 | 461 → 463 | 18 → 17 | 516 → 519 | 943 → 941 |
| 64 | 615 → 621 (92 → 92) | 95 → 100 | 68 / 67 → 61 / 62 | 832 → 830 | 30 → 32 | 998 → 1,011 | 1,695 → 1,703 |

`ls-service-all/stats` combines matching pairs with
`lab2/merge-stats.py`. At 64 the p95 gaps improved in 15 and 13
pairs. The first settlement improved in eight. The two-scenario
wrapper took 11.83 → 11.98 s including warmup, reporting and
shutdown. Keep the independent win for tool calls. Don't attribute
a gain in launch or settlement to this change. The slower command
and stop medians still count against the full branch.

### Reading a page without keeping every line

At v0.2.2, the worker calls Pi's SDK directly. It decodes the
whole file, splits it into lines, slices the requested range and
joins it. Truncation splits the selected text again. In the
400 µs Node 26.14 profile of three default reads of a 21 MB
log, 961 samples were in GC, 390 in the read callback and 136
in the second split. The maximum 1 ms timer interval reached
232 ms. For three explicit 80-line pages it reached 113 ms.
See `read-sdk/`. These timings include profiler overhead.

Try to keep the loop available between reads and beat the default
by 10× on the million-line log. Require the same byte counts, line
counts, notices, content, structured output and error messages.
A page near EOF still needs the total number of lines. A limit
can select a region far larger than the reply budget.

| Two rotations, Node 26 on Btrfs | Log, three default reads | Three pages | Page timer max |
| --- | ---: | ---: | ---: |
| Read everything and count LF without splitting | 130 | 110 | 22 |
| Same file bytes, decode in blocks with yields | 104 | 103 | 1.8 |
| Find LF in a Buffer, validate UTF-8 separately | 158 | 150 | 5.7 |
| Stream 256 KiB at a time | 65 | 66 | 1.9 |

See `read-screen/summary` and `lab2/fast-text.ts`. A 64 KiB
block took 74 ms for the pages. At 1 MiB it took 92. In three
more rotations (`read-overlap/`) reading a single block ahead of
the decoder cut the default log reads from 58 to 44 ms. Decoding
only the selected bytes after scanning for separators saved time
on Unicode pages (37 → 22 ms), but counted the lines twice in a
default read and took 83 ms there. Keep the single-pass decoder.

`read-first-scan/` added a stat before dispatching small reads to
Pi. A hundred reads of 100 bytes took 15.6 → 17.7 ms. Scanning those
with the same explicit file handle and size check used for the
log took 21.9 ms in `read-choice/`. Running the path checks in
parallel took 19.6. Reading a small file in one operation after
the regular readability and MIME checks took 15.2. Keep that
path for files smaller than a block. Use the same formatter.

#### Cancellation and retention changed the design

Racing a pending read against the signal returned quickly. In
`read-hold-before/`, there were still 39 open descriptors against
18 at rest when all 32 aborted calls rejected. Close the file
before returning, including after a short read or exception.
`read-hold-drain/` reached 18 immediately at rejection on all three
Node versions. After firing the abort the final acknowledgement
took 0.92–1.33 ms on local storage. A blocked filesystem operation
can still delay that response.

The first retention test hashed the replies before keeping them.
All 256 took less than 0.4 MiB of additional collected heap. But
serializing the strings released their references to the larger
decoded blocks. Keeping the same five-line pages live *without*
stringifying them retained 35.4 MiB on each Node version against
0.25–0.32 MiB for Pi. Copy just the returned slices. That took
the change in collected heap to 0.23–0.28 MiB. Results, counts at
every 64 pages, handles at cancellation and after release are in
`read-hold-{live,fix}/`. Use `LIVE_PAGES=1` in `lab2/hold-pages.sh`.

`read-plan/` and `read-native-speed/` have nine pairs before that
fix. The former reached 12.14× for default reads in Node and
2.15× including startup and exit. The latter reached 6.51× for
default reads inside Pi 1.5. Neither includes the cost of copying
the slices. Use the following runs for comparisons.

#### Reply compatibility

Reuse the SDK definition, schema, renderers, MIME detector and
truncation logic. Give the installed tool images, missing or
aliased paths, unusual offsets and limits and special files.
Use the original dispatch on Windows, with external extension
paths and in interactive workers where image settings can change.
Keep the current worker's authority and working directory. No
index or file state survives the call.

`read-{shape,oracle-first,oracle-new}/` compared 98 inputs on
each of Pi 1.1, 1.5 and 1.10 and Node 22.19, 24.19 and 26.14 with
the locked SDK. `read-fuzz/` runs 1,000 cases per runtime against
the corrected implementation. All 6,000 comparisons matched,
including deterministic invalid UTF-8, split code points, CRLF,
adjacent byte and line limits, images, aliases, fractional inputs
and out-of-range offsets. See `lab2/read-{native,fuzz}.{ts,sh}`.

#### Copy the reply and charge for it

`read-release/summary` compares the v0.2.2 SDK call with the
worker definition, including copying the selected slices. These
are 11 fresh, alternating pairs per row on Node 26.14, SDK 1.5
and Btrfs. The batch includes executing the tool and hashing the
whole reply. It excludes launching the host. Elapsed through exit
and process tree peak include loading, collection and shutdown.
Each row reads one fixture repeatedly. Explicit pages request
80 lines, starting at 65%, 5% and 91% in the first three calls.
There is no reuse of file contents between calls.

| Batch | Wall ms (SD) | Paired speedup, range | CPU ms | Timer p99 ms | Through exit ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 M lines, default × 3 | 556 → 45 (15 → 3) | 12.14×, 10.67–13.63 | 975 → 64 | 183 → 1.41 | 986 → 459 | 576 → 158 |
| Same log, page × 3 | 155 → 44 (11 → 3) | 3.64×, 3.02–4.18 | 217 → 62 | 30 → 1.62 | 576 → 451 | 283 → 158 |
| 2 M short lines, page × 3 | 337 → 63 (7 → 4) | 5.35×, 4.54–5.68 | 393 → 78 | 121 → 1.61 | 760 → 469 | 329 → 158 |
| 65,536 Unicode lines, page × 6 | 94 → 38 (3 → 3) | 2.63×, 2.22–2.68 | 136 → 46 | 12.6 → 1.75 | 505 → 445 | 207 → 159 |
| 128,000 CRLF lines, page × 6 | 100 → 28 (2 → 4) | 3.51×, 2.65–3.79 | 149 → 42 | 8.9 → 1.76 | 512 → 439 | 239 → 158 |
| 64 oversized lines, page × 3 | 54 → 16 (2 → 2) | 3.44×, 2.52–3.93 | 54 → 21 | 13.6 → 1.75 | 461 → 422 | 218 → 158 |
| 9,600 short lines, page × 40 | 19.1 → 18.1 (1.2 → 0.7) | 1.04×, 0.96–1.27 | 20 → 25 | 1.99 → 1.76 | 428 → 427 | 146 → 152 |
| 100-byte file, default × 100 | 15.1 → 15.3 (1.0 → 0.7) | 0.98×, 0.89–1.22 | 16.9 → 17.1 | 1.98 → 1.72 | 422 → 422 | 141 → 141 |

The first default log call took 199 → 21 ms. Including process
startup and exit the speedup was 2.17× (2.10–2.27) and CPU was
1,600 → 617 ms. With 1 ms sampling, timer p99 improved 126×
paired (106–165). That's a pause during three reads. It doesn't
measure keyboard latency or the speed of a whole assignment.
The small page case increased CPU and peak memory. The tiny file
cost another 2 µs per call at the median. All reply hashes matched.
See `lab2/read-{driver.mjs,compare.sh,compare.py}`.

`read-pi-release/summary` runs the same tools in the Pi 1.5
executable. In 11 fresh pairs default reads took 236 → 36 ms
(SD 13 → 2, 6.48× paired, 5.72–7.85). Log pages took 79 → 37 ms
(2.20×). The timer interval p95 was 70 → 1.86 and 27 → 2.01 ms.
Eight concurrent Unicode reads took 65 → 40 ms to reply at p95.
The tiny file still cost 0.146 → 0.161 ms at p95. Through exit,
including the seven batches in each process, elapsed fell from
939 to 600 ms (1.57×), CPU from 1,182 to 678 ms and peak memory
from 660 to 208 MiB. Every hash matched and every process exited
without survivors. No provider requests in either series. See
`lab2/read-runtime.*`.

All 130 focused reader, listing, execution, model, authority,
resource and backend tests passed on each Node version. The
test includes overlapping pages, a UTF-8 code point across two
reads, edited files, long first lines, GIF fallback and abort.
`npm run check` passed with the same five workspace warnings.

### Whose work is delaying a launch?

I went back to the Pi process at `5a9bba9`. In
`profile-jsc-text/` two recordings at 410 and 640 µs put
70 of 943 and 51 of 618 launch samples in native spawn. Pi
itself (including calling into native code) accounted for 356
and 235. Zod accounted for 104 and 43, spread across observations,
checkpoints and storage. These categories overlap.

The two new `depth-text/` traces at 64 workers agree on 81–83 ms
mean setup. In the second, enrollment took 26.7 ms including 18.8
waiting for an earlier turn or for storage. Model recording took
38.2 including 28.3 waiting. Only 0.12 ms of each interval fell
between the file sync callbacks for its group. Fresh instruction
discovery took 1.83 ms, snapshot publication 12.08, creation of
the SDK session 0.15 and starting the prompt 1.73. The two average
request gaps were 45 and 46 ms. From the final request, reaching
finalization took another 280 ms, reaching stop another 59, and
settling another 58.

`coupled-64/` records the sampler and event timeline together.
`lab2/coupled-stats.py` weights each sample by the number of
workers still waiting in a stage. It aligns the profiler to the
elapsed clock using endpoints with 2–4 ms of drift. The 380 and
640 µs profiles both attribute 35% of weighted samples in
enrollment, capture and model recording to Pi, 15% to running
ripgrep and 8–9% to Zod. A group publishing at least one new
artifact was pending in 37–43% of the enrollment and model
samples. Checking repeat publications accounted for another
9–15%. The journal was writing in 6–22%. These intervals include
unrelated work while a callback waits. Test the file operations
in isolation and in the session.

#### Can both receipts arrive together?

`bound-cohort/gaps` is a counterfactual on the scripted provider.
No guessed selection or reuse of a run's first instruction capture
is eligible for production. An extension, fallback or edit can
invalidate either assumption. Times are from one native Pi 1.5
run each at 64 workers on tmpfs with Node 24.19.

| Change | Setup p50 | Command p95 | Gaps p95 | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 84 | 532 | 54 / 52 | 710 | 865 |
| Begin discovery with enrollment, gate puts on receipt | 86 | 533 | 51 / 56 | 729 | 875 |
| Also join captures until verification | 66 | 509 | 81 / 66 | 687 | 847 |
| Start opening before receipt | 60 | 580 | 56 / 56 | 726 | 878 |
| Defer enrollment until the actual model is known | 54 | 554 | 57 / 60 | 737 | 883 |
| Submit the predicted model with enrollment, gate puts | 48 | 539 | 53 / 57 | 722 | 877 |
| Also reuse the first capture | 30 | 532 | 70 / 68 | 716 | 862 |
| Also group dispatch checks and parallelize stat calls | 31 | 486 | 55 / 56 | 667 | 789 |

In `screen-road/gaps` the control took 90 ms setup, 595 ms
command p95 and 792 to the first result. Starting candidate
checks with enrollment, waiting for enrollment before the loader
and grouping outstanding scans with cheaper storage took 73,
502 and 694. It can join an already started check. Letting
creation proceed even before enrollment returned and gating
the provider and handle on real model confirmation took 59,
566 and 731. Reordering evidence is still a bad trade.

`screen-credit/gaps` tests letting a waiting prompt, search
or next turn resume on every first, fourth or eighth journal
write, with a timer to prevent starvation on slow storage. They
took 89–96 ms in setup against 84. Covering observations as
well, with cheaper storage, gave 432 ms command p95 against
510. But gaps went from 59 / 57 to 128 / 109 and the first
result from 729 to 771 ms. Reject the scheduler. See
`lab2/{bound-cohort,load-road,credit,setup-gaps}.py` and the
corresponding patches. All three screens include cleanup.

#### What if each publication were cheaper?

`store-fast-pairs/` repeats the callback, stat, reference and
write changes from `screen-cascade/` at `5a9bba9` in nine fresh
pairs on the controlled profile. At 64 workers setup went from
84.8 to 81.3 ms. Command p95 went from 528 to 535 ms, paired
1.02× (0.86–1.11). Wall went from 871 to 851 ms, paired 1.00×,
and the first result from 718 to 713 ms. Gaps p95 rose from 57
and 60 to 62 and 62 ms. Loop p99 went from 11 to 10 ms, CPU
from 1,498 to 1,506 ms and stop p95 from 27.8 to 24.8 ms. At
32 workers setup was 45.2 and 45.5, wall 474 and 470, first
result 420 and 417 ms. Full elapsed time for both sizes was
11.37 and 11.32 s. Drop the extra branches and bookkeeping.

I also replayed the 189 actual publication groups in the second
`depth-text/` trace in order, without other work. There are 895
submissions and 518 distinct files. The probe checks digests and
receipts, repeats the groups on the same owner, compares every
file, checks fault hook counts and closes. First-pass times below
exclude those checks outside the replay. See `lab2/stage-probe.*`,
`lab2/stage-fd.py` and `stage-{pi2,node}/summary`. The earlier
`stage-screen/` stopped at a patch mismatch. Each corrected
screen uses three rotations of eleven modes.

- Native Pi 1.5 on tmpfs took 49.8 ms. Verifying through the
  original open descriptor after publication took 53.9 ms. Using
  callbacks and one directory barrier after all the links in
  each group took 53.7 ms.
- Node 26.14 on Btrfs took 349, 355 and 302 ms. The last variant
  used 354 instead of 436 ms CPU. Paired elapsed speedup varied
  from 0.75× to 1.16×.
- `work-stagefd/summary` repeats six versions in the full dirty
  3,000-file setup, inspection, apply and rollback workflow.
  Across two rotations the control took 2,027 ms for freeze
  and 9,723 through exit. Grouping directory syncs gave 1,923
  and 9,396. Adding callbacks gave 1,955 and 9,384. This is too
  small and variable to justify a second synchronization protocol.

#### Can the destination have its own writers?

`work-write-script/summary` and `lab2/work-write.py` try an
ephemeral pool just for exclusive file creation, writing, syncing
and closing. The main thread still checks paths, reads through
the artifact port, verifies the bytes and checks cancellation.
The children take verified bytes, paths and modes as data, with
no inherited environment or SDK. They join before preparation
returns. These are single screens on the same dirty 3,000-file
workflow with Node 26.14 and Btrfs.

| Writers | Prepare ms | Whole process ms | CPU ms | Peak tree MiB |
| --- | ---: | ---: | ---: | ---: |
| Existing async | 2,267 | 9,246 | 12,907 | 408 |
| Callback descriptors | 2,129 | 9,190 | 12,950 | 394 |
| Synchronous main thread | 3,954 | 11,288 | 13,827 | 397 |
| 1 | 4,061 | 11,073 | 13,810 | 399 |
| 2 | 3,935 | 11,312 | 14,189 | 406 |
| 4 | 2,707 | 9,871 | 14,042 | 431 |
| 8 | 2,436 | 9,812 | 13,902 | 445 |
| 16 | 2,515 | 9,948 | 13,864 | 476 |

Making four writers also sync destination directories took 4,032
ms for preparation. Batching path checks and directory syncs
around the same writers took 2,582 ms. Reject the pool. Check the
simpler descriptor changes on the original 10,000-file workload.

`work-presized-screen/summary` compares descriptor callbacks,
direct callback reads and reading just the expected length plus
one byte through a descriptor. The latter still rejects either a
short read at EOF or an appended byte. Across two 10,000-file
rotations only the ordinary callback read looked promising.
In seven pairs against `5a9bba9` in `work-callback-blobs/summary`,
preparation instead took 4,618 → 4,771 ms, paired 0.94×
(0.80–1.63), standard deviations 1,176 and 386 ms. Exit took
18.28 → 18.33 s, CPU 28.75 → 28.96 s, peak tree RSS 435 →
437 MiB and descriptor peaks were both 108. Keep the existing
reader. See `lab2/{work-presized,work-timing}.py`.

#### Who was ahead in the storage queue?

`lab2/{downstream,writer-load}.py` intersects the earlier
`depth-text/` storage spans with every journal group's wait.
In the two 64-worker traces from command through the last first
request (570 and 541 ms), there were 52 and 51 journal groups
whose runtime turn started in that interval. Time waiting on a
group publishing at least one new file was 177 and 142 ms. A
group checking repeat versions accounted for another 57 and 73,
and four checkpoints for 39 and 37. Full journal service took
224 and 212 ms. The final group can extend beyond the last
request. All times include unrelated work on the event loop.
`depth-text/{breakdown,writer-load}` records the groups and the
most frequent repeated digests. Two files account for almost
all waits on repeat publications. Dropping their checks would
still leave most of the queue.

### Live activity without a second copy

The `profile-jsc-text/callers` sample puts 12 of 61 launch
clones in runtime activity publication. A parsed observation is
already private. The assignment reference comes from a frozen
copy, including during recovery. Freeze the fresh event once
for all subscribers. Each router already clears source ordinals
on an owner change. It can use the source directly and remember
the encoded key while the run, worker and assignment are equal.
Keep the ordinal even when a source switches assignments.

`lab2/activity.{sh,ts,py}` uses the scripted surface fixture with
real runtime subscribers. A latch holds worker outcomes until
all handles have signalled and the stream completes. One listener
checks frozen deliveries, ordinals and the total number of text
units. The two-view case adds a coordinator and read-only Fleet
router. The script checks final text after snapshots and deltas,
releases every worker, waits for complete results and confirmed
cleanup, closes and verifies the saved revision. These are event
delivery timings. Fleet needn't request a frame for these deltas.
No terminal or provider is timed.

In `activity-screen/`, freezing the private event took a 64-worker
two-view burst of 196,608 timed updates from 1,110 to 650 ms.
Freezing only the top-level activity event took 586 but would
require future fields to be immutable as well. Skipping validation
is out of bounds. In `activity-source/summary` and
`activity-source-pi/summary`, dropping the epoch prefix and checking
the last key saved more work. A queue of text chunks took the
second Node 64-worker burst from 703 to 550 ms but increased the
retained heap delta with two views from 1.06 to 4.96 MiB. Keep
the current bounded excerpts.

#### Delivery under sustained load

`activity-pairs-{node,pi}/summary` compares the event and router
changes on `dd84e94` with v0.2.2. Each host ran nine alternating
pairs on tmpfs. Node 26.14 and native Pi 1.5 use the same private
fixtures. Each fresh process delivers 16,384 timed updates from
one worker, then 262,144 from 64 with a single subscriber and
another 262,144 with two more subscribers. Yield every 512 events.
Times in ms include all those yields. The timer column shows the
p99 interval on a 1 ms timer, including any delayed callback.

| Host and subscribers | Elapsed | Paired | CPU | Timer p99 |
| --- | ---: | ---: | ---: | ---: |
| Node 64, listener | 900 → 387 | 2.30× (2.14–2.41) | 942 → 430 | 2.12 → 1.71 |
| Node 64, plus two views | 1,517 → 707 | 2.13× (2.07–2.23) | 1,697 → 833 | 5.53 → 3.81 |
| Pi 64, listener | 1,138 → 430 | 2.65× (2.41–3.07) | 1,224 → 515 | 3.46 → 3.25 |
| Pi 64, plus two views | 1,917 → 843 | 2.28× (2.20–2.36) | 2,115 → 1,021 | 7.97 → 5.08 |

The single-worker burst took 70 → 37 ms on Node and 79 → 36
on Pi. Two-view elapsed standard deviations were 42 → 14 and
27 → 10 ms. Including initialization, verification and exit, Node
took 3.22 → 1.87 s and Pi 4.43 → 2.59. CPU fell from 3.87 to
2.48 s and 5.93 to 4.03 s. Node's peak tree RSS was 182 → 181
MiB. The two-view collected heap delta rose from 1.00 to 1.09
MiB. Native Pi's peak RSS was 368 → 400 MiB. The native script
didn't force collection. Test repeated bursts on one host.

#### A small excerpt can retain a whole response

A second fixture sends each of 64 sources one update slightly
over a million UTF-16 code units. Half are snapshots and half
append. The cut leaves a lone low surrogate at the start of the
visible text. Each of three rounds checks every retained code unit
after collection. Timing includes constructing and sending the
strings. This stresses a large single response, not token-sized
deltas. `activity-text-hold/` showed that just slicing the string
kept roughly 129 MiB reachable. Copying the last 4,096 units with
a UTF-16 buffer was cheaper than constructing a code unit array.

`lab2/activity-hold.*` uses the router with its persistent fixture
source. The runtime subscriber and supervisor aren't in the timed
path. The relay and UI now use the same helper and the same count
as the relay offset. Only oversized deltas take the copy path.

- Node 26.14, nine pairs in `activity-hold-final/summary`. The
  collected heap increase after the third round fell from 128.82
  to 0.59 MiB. Peak tree RSS went from 345 to 108 MiB. Round
  times went from 48 → 7.5, 48 → 7.4 and 47 → 4.5 ms. Total
  elapsed fell from 349 to 206 ms, paired 1.66× (1.46–1.78),
  standard deviations 32 and 32 ms. CPU fell from 517 to 355 ms.
- Native Pi 1.5, five pairs in `activity-hold-pi/summary`. The
  same heap increase fell from 128.68 to 2.70 MiB and peak tree
  RSS from 449 to 280 MiB. The third round went from 65 to
  56 ms. Through exit took 926 and 886 ms, paired 0.70–1.74×.
  CPU took 1,765 and 1,759 ms. No reliable win through exit.

`npm run check` passed with the five existing workspace warnings.
All 188 focused tests passed on Node 22.19, 24.19 and 26.14.
New cases cover mutable backend objects, frozen delivery, source
reuse, assignment changes and large split pairs through a real
supervisor reconnect. See `lab2/activity-first-*`.

#### Does the native viewer keep growing?

`activity-series-pi/{cohorts,summary}` repeats the same two-view
setup on the final version. In each process 64 streams stay open
for eight bursts totalling 1,048,576 timed deltas. Force two
collections after each burst and charge them to elapsed and CPU.
In seven alternating pairs on native Pi 1.5, heap after the first
and last collections was 42.15 → 42.23 MiB on the release and
42.21 → 42.28 on the branch. The increase since before the burst
was 1.19 and 1.20 MiB. End-of-burst RSS in the last round was
197 vs 200 MiB. Tree peak RSS still rose from 307 to 346 MiB,
paired 0.94× (0.76–1.12). Treat peak memory in the native stream
as a risk. There's no comparable increase in live heap here.

Delivery took 7,640 → 3,589 ms, paired 2.16× (2.04–2.23),
standard deviations 281 and 109 ms. Timer p99 fell from 8.09 to
5.66 ms. Through exit took 8.80 → 4.71 s and CPU 10.68 → 6.69 s.
The change reduced CPU and wall time in all seven pairs.

### What does a parent pay for one child?

`family-profile/` uses the release's scripted execution fixture
with a parent, a child and a grandchild. The grandchild finishes
while the other two remain active. The coordinator queues unrelated
workers behind the parent. The parent reads the grandchild's
result, checks status, waits by name, retries the exact add,
tries to read an unrelated sibling, then steers the child. A
separate loop exercises target selection. The child finishes and
the script checks its notice, stops the host with the unrelated
work still queued and verifies the saved state. There's no
provider. These are large teams at 128 revisions, distinct from
a long history with few workers.

Even to inspect one descendant, v0.2.2 repeatedly enumerated every
worker until it found no more descendants. In the CPU profile
1,453 of 4,874 samples landed in that loop. For one target,
walk from the target towards the parent instead. Detect cycles.
A cancellation, changed parent or loss of authority must take
effect on the next call. Keep the full ordered enumeration for
requests that actually need the whole subtree.

`family-screen/` and `family-catalog/` compare eight and seven
variants. See `lab2/family.{sh,ts,py}`, each directory's copy of
the experiment, and `lab2/family-report.py`. At 10,000 unrelated
workers, 160 result lookups took 541 ms on the release, 283
building an adjacency list per request, 13 remembering the last
enumeration for one state, 10 sharing an index based on table
identity and assignment count, and 9 following the parent links.
The table can change in place, and a permission must never depend
on refreshing a cache in time. The walk needs no retained data.

#### Seven fresh Node 26.14 pairs on tmpfs

`family-walk-pairs/summary` compares just that change on
`2d35ac2` against v0.2.2. Below are the 10,000 unrelated workers.
Sum the individual call intervals in each process, excluding the
yield after every 16 calls or every steering request. The last
column takes p95 across calls within a trial, then the median
across trials. Times in ms.

| Operation | Count | Sum | Paired | p95 |
| --- | ---: | ---: | ---: | ---: |
| Result | 200 | 685 → 11.8 | 57.96× (48.58–59.47) | 3.54 → 0.074 |
| Status | 50 | 446 → 432 | 1.04× (0.88–1.07) | 10.70 → 9.74 |
| Wait for leaf | 50 | 200 → 29.2 | 6.78× (6.60–7.75) | 5.43 → 0.76 |
| Retry | 50 | 175 → 6.9 | 25.30× (16.34–28.66) | 3.60 → 0.18 |
| Denied read | 50 | 172 → 0.90 | 190.75× (166.80–196.22) | 4.18 → 0.029 |
| Steer | 24 | 210 → 41.4 | 4.92× (4.58–5.40) | 9.50 → 2.06 |

Result CPU went from 686 to 14 ms, elapsed standard deviation
from 8.6 to 0.8 ms and the p99 interval on a 1 ms timer from
108 to 2.4 ms. The same optimization was flat at one unrelated
worker and 1.23× (0.83–1.41) at 1,000. Don't extrapolate the
large object enumeration cost to smaller tables or other engines.

The large trial took 4,182 → 2,792 ms. Startup through warmup took
973 → 961, stop 254 → 256 and verified reopen 871 → 863. The
three sizes together including process exit took 5,053 → 3,631
ms, paired 1.39× (1.24–1.41), standard deviations 63 → 187 ms.
CPU went from 6,409 to 5,041 ms, peak tree RSS from 538 to 532 MiB
and both descriptor peaks were 22. No sampled children survived.
`npm run check` passed with the same warnings. All 159 focused
tests passed on each of the three Node versions. The tests check
membership in both worker orders, missing names, cycles, reparenting,
cancellation, nested grants and inherited models. See
`lab2/family-walk-*`.

#### Scope status and waits to the relevant assignments

A parent with two descendants should not pay for 10,000 unrelated
top-level workers on every poll. In two screening rotations
(`family-catalog/summary`), 50 status calls took 444 ms, 257
with a list of nested worker IDs, 9.7 remembering one response
through the next revision, and 2.0 with the ID list and direct
assignment and inbox lookup. Caching the response holds the
whole subtree and still charges for all workers on a miss.
The list holds only IDs. The reducer appends on acceptance,
snapshots share the frozen list and replay reconstructs it.
Status still checks the caller each time. Earlier parent
assignments can receive notices after later ones, so keep
inbox order across assignments.

`scope-width/summary` compares key construction to filtering
for 1,000 and 10,000 workers and two longer histories, 1,000 ×
16 and 128 × 128 assignments. Read left to right from all workers
through successive halvings down to 1/64. Each cell is a median
of three loops, useful for choosing a crossover. At 1/16 of the
active queue with no follow-ups, lookups won on Node 22, 24 and
26 and Pi 1.5. At 1/16 of a 16-round history they lost on all
four when selecting active assignments. For historical queries
Pi's scan was cheaper than Node's relative to lookups. Use
direct keys up to 1/32 of history or 1/16 of the outstanding
queue. Charge every assignment of the selected workers. Fall
back to a scan for larger selections and unindexed state.
The two paths must agree on acceptance order and include
unconfirmed cleanup. See `lab2/scope-{width.*,report.py}`.

`family-scope-pairs/` repeated the earlier workload. One
candidate trial closed at 134 revisions at 10,000 workers and
one release trial at 132 at 1,000. Admission of a steer does
not guarantee consumption before the scripted backend stops.
Keep those runs. For the comparison below, wait for checkpointed
consumption of both child notices and all 24 steers in order
and verify each saved input after close.

`family-consumed-pairs/summary` now has exactly 134 revisions in
each trial. But the set for a single worker cost an extra 0.16 ms
over 256 selections on the smallest fixture. `family-small/`
reverses that change in five rotations. For 10,000 selections
with one unrelated worker, v0.2.2 took 6.87 ms, the general
lookup 7.99 and omitting the map 8.03. Looking up the only
assignment directly took 3.93. Extending the shortcut to 16
assignments took 3.82 here but can penalize workers with long
histories. Keep the single-assignment case.

#### Nine final pairs with checkpointed inputs

`family-one-pairs/summary` compares the change on `555c1a1`
with v0.2.2. Same Node 26.14, tmpfs, process rotation and
units as above. All sizes closed at 134 revisions. At 10,000
unrelated workers, all nine pairs improved in every row.

| Operation | Count | Sum (ms) | Paired | p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Result | 200 | 686 → 12.2 | 56.52× (46.48–59.51) | 3.66 → 0.078 |
| Status | 50 | 443 → 2.01 | 216.76× (205.16–237.01) | 10.63 → 0.050 |
| Named wait | 50 | 200 → 4.23 | 48.30× (45.98–49.41) | 5.46 → 0.100 |
| Retry | 50 | 177 → 7.19 | 24.32× (21.07–26.69) | 3.65 → 0.167 |
| Denied read | 50 | 172 → 0.97 | 181.63× (149.91–206.30) | 4.21 → 0.030 |
| Target selection only | 200 | 88.6 → 0.15 | 570× (448–761) | 0.497 → 0.001 |
| Durable steer | 24 | 211 → 32.1 | 6.71× (6.19–7.05) | 9.88 → 1.71 |

Status CPU fell from 442 to 2.07 ms, standard deviation of elapsed
time from 12.9 to 0.09 ms and p99 timer interval from 284 to
1.38 ms. Waiting for all remaining steering acknowledgments
took 5.49 → 5.35 ms. The large trial took 4,241 → 2,258 ms
including warmup (1,006 → 956), stop (263 → 260) and verified
reopen (890 → 892). Including all three sizes and exit, elapsed
time fell from 5,127 to 3,076 ms, paired 1.68× (1.64–1.71),
standard deviation 112 → 83 ms. CPU was 6,636 → 4,529 ms, peak
tree RSS 534 → 528 MiB, median descriptor peaks both 22.
No sampled children survived.

At 1,000 unrelated workers, status improved 2.13× and named
waits 2.50×. At one, the shortcut improved selection 1.63×
but 64 status calls cost 2.52 → 2.91 ms and 64 waits
6.13 → 6.37 ms. Steering was flat. A wide subtree still has
to return all its workers and assignments. `npm run check`
and 162 focused tests on each Node version passed. See
`lab2/scope-c-*`, including order across parent follow-ups,
retained notices, unconfirmed cleanup and a long-history
worker in a short queue.

#### Cancelling one worker in a large queue

`family-stop-prof/` has 305 of 3,413 samples in collecting
outstanding assignments and 90 checking ancestry. `family-stop-screen/`
tries four alternatives on the same parent, child and finished
grandchild. Limiting direct lookup to explicit opt-outs from
descendant cancellation saves little for the default. Building
the subtree or including all workers with parents both cut the
time for 250 previews of an unrelated root from 148 ms to 4–5.
Building either set can cost more than the original scan in a
deep team or after most workers have finished.

Use the root and every nested ID as candidates only if they
fit the same lookup limit as a named wait. Check the full
ancestry and exact assignment on every candidate, including
through an ended ancestor. Keep the original scan for run
cancellation, large sets and unindexed state. An instrumented
test rejects reads from an unrelated root in a wide queue,
and compares full receipts with the scan for five scopes.

`family-stop-pairs/summary` is nine interleaved pairs against
v0.2.2 on Node 26.14 and tmpfs. Each size ended at 158
revisions. The preview calls prepare the actual control and
receipt without applying them. At 10,000 unrelated workers,
250 previews with default descendants took 152 → 4.38 ms.
For the first parent assignment, including its child, they
took 146 → 6.02. For an already finished grandchild they
took 140 → 1.67.

Then cancel 48 different queued roots one at a time, including
descendants in two of three requests. Verify the exact durable
receipt, wait for confirmed cancellation and check every saved
result. Acceptance took 57.8 → 24.4 ms total, paired 2.37×
(2.07–2.61), p95 1.74 → 0.59. From there through settlement
took 43.5 → 42.3 ms, p95 1.13 → 1.03. The 48 complete calls
took 101 → 66.9 ms, paired 1.52× (1.33–1.68), standard deviation
4.0 → 2.9 ms, p95 2.73 → 1.68 and CPU 133 → 82 ms. A 1 ms
timer saw a p99 interval of 2.09 → 1.17 ms. At 64 unrelated
workers the calls were flat and at 1,000 they improved 1.08×.

All sizes, previews, fixture work, verified reopen and exit
took 3,900 → 3,077 ms, paired 1.25× (1.23–1.33). CPU fell
from 5,454 to 4,544 ms. Peak tree RSS was 522 → 530 MiB
(paired 1.00×, 0.89–1.03). Descriptor peaks were 22 and no
sampled children survived. These are queued targets. They
don't measure backend stop or launch races. `npm run check`
and 163 focused tests per Node version passed. See
`lab2/family-{stop.py,cancel-ack.ts}` and `lab2/scope-stop-*`.

### When many children finish

A parent adds a team in one request. With capacity one, cancel
the whole run while the parent holds the slot. Check the receipt,
every cancellation and every notice recorded for the parent.
With capacity 32, complete each child when its scripted backend
starts. Wait for each notice to reach the parent's checkpoint,
check child status and complete the parent. For both, subscribe
to settlement events, wait for all results, close the host and
verify the saved journal, including the target and result digest
inside each notice. `lab2/family-many.ts` uses the scripted
workspace and backend from the execution tests. It includes
durable writes and no provider time.

`many-prof/` caught a mistake in the first probe. Even on the
release, the wait can return with one workspace release still
pending. Record that count at wait, require confirmed cleanup
in all results and check every release and zero resources after
close. `many-prof2/` put 1,301 of 7,344 samples in the reducer on
the branch, with similar costs for live staging and replay.
Each settlement that sends a child notice copied every inbox
entry. The number of copies grew with both the team size and
the number of earlier completions.

Use the existing update function, which copies in the public
reducer and can edit a privately owned table in place. Recognize
notice insertion by the actual parent link. Table identity no
longer signals a new row. Stage four notifications together in
a regression test and check each published revision, retained
snapshot, cursor, replay and tail against the public reducer.
The collision test still checks rollback of earlier edits.

In two rotations at 3,000 queued children (`many-screen/summary`),
elapsed time through reopen was 8,271 ms before, 2,059 with
the single update, 2,146 also changing ID list concatenation
and 2,030 with pages of 128 IDs. At 512 executing children
the same figures were 2,301, 2,063, 2,126 and 2,131. Keep
the point update. A 10,000-child profile in `many-ceiling/`
did show fewer GC samples with pages (1,227 → 688) and
9.91 → 9.01 s overall. Test paging separately on longer
histories before adding a second representation.

#### Seven mixed-size pairs

`many-final-pairs/summary` compares the change on `0974786`
against v0.2.2. Node 26.14 on tmpfs. Each fresh process runs
the four sizes in order. Times start just after child admission
for finish, at the verified read for reopen and at fixture
creation for the total, including teardown. When the children
execute, finish includes the parent's status check and
completion. Times in ms.

| Children | Revisions | Finish | Reopen | Total | Paired total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cancel 128 | 150 | 58 → 57 | 36 → 33 | 173 → 168 | 1.02× (0.98–1.05) |
| Cancel 1,000 | 1,022 | 687 → 393 | 501 → 193 | 1,341 → 739 | 1.83× (1.74–1.86) |
| Cancel 3,000 | 3,022 | 4,243 → 1,134 | 3,655 → 597 | 8,275 → 2,118 | 3.88× (3.75–4.07) |
| Execute 1,024 | 20,500 | 4,210 → 3,586 | 1,030 → 610 | 5,406 → 4,400 | 1.22× (1.19–1.26) |

For 3,000 children, admission took 284 → 274 ms and cancellation
acknowledgment 103 → 106. The first child settled at 113 → 114 ms,
the 95th percentile at 3,998 → 1,090. Finish CPU went from
5,018 to 1,764 ms, p99 timer interval from 26.6 to 20.2 ms.
Host close took 29 → 31 ms. For 1,024 executing children, first
settlement took 82 → 80 ms and p95 3,311 → 2,805. All notices
reached the checkpoint at 4,172 → 3,558 ms. Finish CPU was
6,476 → 4,907 ms and p99 timer interval 8.47 → 7.75 ms.
One workspace on each side was still releasing at wait. All
1,025 releases were complete by close (15 → 16 ms).

Across all four cases through process exit, elapsed was
15,376 → 7,626 ms, paired 2.01× (1.95–2.06), standard deviation
154 → 181 ms. CPU fell from 20,016 to 11,028 ms, descriptors
peaked at 37 and no sampled children survived. Peak RSS rose
in all seven pairs, 409 → 455 MiB. Check the cost of retained
readers separately.

#### Did faster settlement keep the last reader alive?

`lab2/many-peaks.py` aligns process samples with phase times
in `many-final-pairs/peaks`. The peak moved from reopening the
3,000-child cancellation to reopening the last run. With that
final fixture still held, collected heap grew from 90.8 to
127.9 MiB.

In `many-held/`, four successive runs of 1,024 executing
children per host held about 91 MiB each on the release, on
`0974786` and after changing insertion. After dropping the
fixture and collecting, all twelve measurements were between
16.03 and 16.22 MiB. No tracked runtimes, stores, scripted
backends, workspaces or weakly held sources survived. Listeners
stayed at three. Two seconds later RSS was 178, 182 and 167
MiB respectively. These runs use forced collections at phase
boundaries to test ownership, so keep them out of timings.

Repeating the mixed sequence with weak references to each
runtime, backend, fixture, snapshot and reader (`many-weak/`)
identified the earlier 3,000-child snapshot. It survived once
on the candidate and disappeared after the next turn. Its
source had already gone. Neither the release nor the candidate
retained any objects from the list at idle.

`many-slots/` changes only how the saved-source cache handles
other runs. Checking a weak reference makes its target reachable
through the current job. Store the size alongside the reference
and skip dereferencing unrelated views. That changed 131.4 MiB
to 96.3 after an immediate collection. Reintroducing only the
lookup brought back 127.1 MiB and the old snapshot. Testing a
small liveness token instead gave 96.3. After a turn and three
collections each case held 91–96 MiB and no older snapshot.
Peak RSS remained 464–469 MiB. The extra live heap in the
mixed case was real but temporary. Do not attribute the whole
RSS difference to the lookup. See `lab2/many-lived.ts`,
`lab2/many-weak.ts`, `lab2/many-slots.py` and `lab2/weak-report.py`.

#### Seven pairs at 10,000 queued children

`many-10k-pairs/summary` uses fresh Node 26.14 processes on
tmpfs with the same scripted cancellation. Each trial reached
10,022 revisions and retained all 10,001 results. Only the parent
starts a backend. Durations in ms from the same boundaries as
above. The settlement percentiles describe the 10,000 children,
then take the median across processes.

| Stage | Release | Branch | Paired median (range) |
| --- | ---: | ---: | ---: |
| Add children | 995 | 1,030 | 0.95× (0.94–1.02) |
| Cancel acknowledgment | 416 | 408 | 1.02× (0.97–1.05) |
| First settlement | 448 | 446 | 1.01× (0.97–1.05) |
| p50 settlement | 18,643 | 3,096 | 6.12× (5.74–6.35) |
| p95 settlement | 41,672 | 5,692 | 7.29× (6.89–7.57) |
| Cancel through results | 44,582 | 6,037 | 7.34× (6.90–7.62) |
| Host close | 80 | 80 | 0.96× (0.92–1.16) |
| Verified reopen and snapshot | 39,732 | 2,418 | 16.43× (15.58–17.18) |
| Entire process | 86,234 | 10,000 | 8.65× (8.11–8.81) |

Elapsed standard deviation was 1,015 → 207 ms, CPU 93,394 →
15,334 ms and peak tree RSS 1,458 → 1,081 MiB. Both peaked at 37
descriptors. No sampled children survived. Collected heap with
the fixture held grew from 235 to 236 MiB. The p99 interval on
a 1 ms timer fell from 86 to 31 ms. The maximum stayed high
(585 → 590 ms). The interval probe only measures while the event
loop runs between samples. It can miss a final synchronous stall.
Admission was slower in six pairs. Investigate admission, peak
stall and checkpoint work separately. `npm run check` and all
220 focused tests passed on each Node version. See `lab2/many-a-*`.

#### Count live checks without pinning prior saved histories

Keep one weak reference per recent index. The reader keeps the
index alive. The index can reach the full view only through a
weak reference and only a lookup of that directory needs the
view. This keeps the eight-entry limit, the 128 MiB allowance
for journal prefixes and the exception for the newest run.
Eviction drops the verification data even for an open reader.
Every new group still verifies the manifest, committed bytes,
owner and referenced evidence.

In `reader-window2/`, keep a 10,000-revision run open and
visit twelve distinct 1,000-revision runs. Drop the short-lived
readers and collect between visits. Skipping liveness checks
entirely counted dead runs against the limit. It cost 114 ms
to reopen the original instead of 6.4. Checking only under
pressure worked here but still touched all views at the limit.
A separate liveness marker and a weak index each preserved hits.
In `reader-saved-views/` both avoided the old snapshot. The weak
index took 93–94 MiB immediately after collection against
127–128 with the previous approach. It needs no separate marker.

`reader-window-proof/summary` compares the implementation to
`44c8514` in seven fresh Node 26 pairs. Reopen took 7.04 → 7.02 ms
(paired 0.99×, range 0.96–1.07). All 14 processes recovered
the same snapshot, collected all twelve temporary snapshots,
kept the original plus seven active peers and evicted the
least recent run on the next insertion. A deterministic test
also checks nine live sources after eviction. The 94 focused
tests passed on all three Node versions, as did `npm run check`.
See `lab2/reader-window.ts`, `lab2/reader-window.py`,
`lab2/compare-ref.py` and `lab2/reader-idx-*`. The first
`reader-window/` harness failed to load due to a duplicate
import. It contributes no timings.

Repeating the full mixed sequence against the release
(`many-index-pairs/summary`, seven pairs), the last collection
with the fixture still held measured 90.8 → 93.7 MiB. The
35 MiB gap is gone. Peak RSS still increased in every pair
(414 → 456 MiB), so this change does not resolve the peak.
Whole-process elapsed was 15,442 → 7,571 ms (paired 2.04×,
2.00–2.07, standard deviation 241 → 165 ms), CPU 20,016 →
10,836 ms and descriptors 37 → 37. The existing settlement
changes account for the speed difference. The saved-reader
change limits temporary retention.

### Worker messages and coordinator decisions

A busy channel exposed two more full-table operations per send.
`mail-prof/branch-1.prof` assigned 3,614 of 8,696 CPU samples
to recording a message, 611 to queries and 320 to selecting
the recipient. Copying every prior message plus the entire
destination table on each send costs quadratic work. A worker
address also scanned every assignment. The profile includes
both the live host and reopening the saved journal.

`lab2/family-mail.ts` binds a real message port to a scripted
sender. A queued recipient gets three out of four sends. The
coordinator gets the rest and two decisions to answer in
reverse order. Check exact retry, changed-payload rejection,
delivery, deduplication, consumption of both answers, first
read, repeated queries, shutdown, recovery and full message
equality. The extra peers wait on the sender. These tests end
the host with the unstarted jobs still queued. Peer delivery
remains recorded in the saved snapshot.

In `mail-screen/`, two exploratory trials at `44c8514` with
10,000 extra peers and 256 sends took 1,200 ms. Just narrowing
the search took 820, just updating individual rows took 686,
both together took 344. For 3,000 sends and one extra peer,
updating rows alone took 1,226 instead of 2,753 and cut
verified reopen from 1,639 to 106. The narrower search alone
did little in that case. A formatter started near the end of
the last control. Keep these as diagnostics. See
`lab2/mail-variants.py`.

Use the same targeting function as steering and autocomplete.
An explicit assignment, parent address or coordinator still
bypasses that choice. The reducer writes only the new message
and its inbox or outbox entry through the projection's update
function. Public reduction still copies each edited table.
Cursor rollback, writer publication, snapshot invalidation and
private replay all use their existing ownership rules. The new
tests cover target selection during cleanup, numeric
and prototype-like IDs, staged sends, retained snapshots and
the reversed decision batch. All 223 focused tests passed on
each Node version. `npm run check` passed. See
`lab2/mail-single-*`.

#### Sends and recovery against v0.2.2

`mail-writes-pairs/summary`, seven interleaved Node 26.14 pairs,
tmpfs. Times in ms. Send totals exclude the harness yield every
16 sends. End and process exit include it. Percentiles are
within a process, then median across trials.

| Extra peers / sends | Step | Release | Branch | Paired median (range) |
| --- | --- | ---: | ---: | ---: |
| 2 / 64 | Send total | 34.1 | 34.1 | 0.99× (0.92–1.12) |
| 10,000 / 256 | Send total | 1,174 | 329 | 3.55× (3.34–3.71) |
| 10,000 / 256 | One send p95 | 5.51 | 0.54 | 10.46× (6.32–11.21) |
| 10,000 / 256 | End | 3,486 | 2,207 | 1.57× (1.56–1.66) |
| 1 / 3,000 | Send total | 2,687 | 1,182 | 2.27× (2.08–2.39) |
| 1 / 3,000 | One send p95 | 1.46 | 0.43 | 3.39× (2.91–3.75) |
| 1 / 3,000 | Deliver notices | 106 | 105 | 1.07× (0.92–1.26) |
| 1 / 3,000 | Verified reopen | 1,558 | 106 | 14.72× (13.46–16.07) |
| 1 / 3,000 | End | 5,091 | 2,150 | 2.36× (2.23–2.48) |

All three together through process exit took 8,890 → 4,683 ms,
paired 1.90× (1.84–1.96), standard deviation 104 → 86 ms.
CPU fell from 10,969 to 6,556 ms. Peak RSS measured 478 → 441
MiB (five wins), descriptors 22 on both, no surviving children.
Each run produced 128, 416 and 4,532 revisions respectively.

The long send at 10,000 peers still cost 198 → 194 ms. The p99
interval on a 1 ms timer during sends **rose** from 7.36 to
31.58 ms with the shorter workload. The maximum stayed near
41 ms. At 3,000 sends, p99 rose from 1.86 to 2.27 ms and the
maximum from 7.56 to 8.24. Count and locate the stalls, check
absolute blocked time and address the long operations. Repeated
polls still cost about 130 ms per 300 calls with one recent
message or no change.

#### Recent messages, including old questions with new answers

In `mail-screen/`, skipping only a poll at the current revision
took care of empty results. A scan of the last 128 journal
records found the last send quickly, but the notification
records pushed the answers outside that window. A lazy sorted
copy per revision, a list linking all changes and a rolling
list of the last 64 edits all looked fast on repeated queries.
Challenge those results by changing the input between polls.

`mail-poll-screen/` makes one query after **each** of 3,000
durable sends. Check the exact new ID before advancing the
cursor. Three rotations against `2111da1` put total poll time
at 628 ms. The sorted copy took 654. The journal suffix,
linked list and rolling list took 37 each. The linked list
retains one record per change indefinitely. The journal suffix
makes the store and both readers reason about which transitions
affect the result and still misses some recent answers.

The first version used a bounded list on the private projection.
It stored an ID and the revision of a send or decision answer.
It shared the list across unrelated transitions, deduplicated
answers and restored the order of integer and string keys. It
fell back to enumeration for a partial batch or a restored table
that could have a different order. No row or original history is
kept alive by an index. The public API, schema and saved bytes
are unchanged. Regression tests compare the scan across
publication, replay, cursor retention, worker filters, numeric
IDs, reversed history and a 67-answer batch. All 233 tests in
`lab2/mail-cursor-*` passed on each of the three Node versions.
`npm run check` passed.

`mail-tail-pairs/summary` repeats the 64, 256 and 3,000 sends
against v0.2.2, seven fresh pairs on Node 26.14 with tmpfs.
Durations for 300 checked queries on the longest channel in ms.

| Query | Release | Branch | Paired median (range) |
| --- | ---: | ---: | ---: |
| Already current | 132.03 | 1.33 | 100.87× (78.66–103.84) |
| Last revision by worker | 132.49 | 2.55 | 52.19× (44.08–54.77) |
| Two new answers and a send | 131.57 | 3.97 | 32.97× (30.78–37.75) |
| Same cursor, peer filter | 131.01 | 3.00 | 44.31× (41.01–46.97) |
| Saved source, both answers and send | 141.05 | 3.69 | 39.91× (34.52–43.71) |

The 3,000 sends, delivery, polls, close, reopen and checks
took 5,130 → 1,535 ms (3.37×, 3.25–3.44). Reopen still won
all pairs at 1,559 → 118 ms (13.24×), though it took 12 ms
more than in the preceding experiment. With 10,000 peers, p95
per send measured 5.30 → 0.55 ms (9.54×). Treat 10× there as
borderline. Across all three cases through exit, elapsed was
8,886 → 4,070 ms (2.19×, 2.15–2.23, standard deviation 81 →
39 ms), CPU 10,978 → 5,925 and peak RSS 479 → 443 MiB. Both
peaked at 22 descriptors. No children remained.

`mail-poll-pairs/summary` isolates the index change against
`2111da1`, seven pairs with one poll per send, then 60 repeated
calls per query. The 3,000 individual queries took 627 → 45 ms
(14.15×, 13.73–14.43). The final 500 took 210 → 6.6 ms and p95
per poll fell from 0.44 to 0.021. The process took 2,492 → 1,753
ms (1.41×, 1.37–1.46), CPU 3,067 → 2,242 ms and peak RSS
189 → 188 MiB. Verified reopen regressed in all seven pairs,
114 → 124 ms. Timer p99 rose from 1.48 to 1.75 ms. Look at the
cost of updating a small frozen array on every send before
accepting this version.

#### Charge the lookup to readers

In `mail-array-screen/`, four rotations, copying 64 frozen
entries by hand, using a preallocated array, spreading first,
using `toSpliced` and keeping only 16 entries each recovered
some time. The fastest median reopen with an index still took
123 ms vs 112 with no index. `mail-lazy-screen/` compared a
separate list of recent IDs for the live host and for each
saved reader. Keeping the work out of the reducer cost 115–116
ms on reopen vs 113 without an index and 126 with the private
projection list. With a poll on each send, query time dropped
from 621 to 35–37 ms. See `lab2/mail-array.py`,
`lab2/mail-lazy.py`, `lab2/mail-poll.ts` and the rejected
`lab2/query-window-primary.patch`.

Use one `MessageQueries` instance per runtime or saved reader.
It tracks up to 64 keys after the first read. The live host
adds a key at durable publication. Dropping a key advances
the oldest supported cursor past its latest answer as well as
its send. An answer outside the list invalidates that range.
An older cursor scans the full table and can refresh the list.
Apply worker filters only after forming this unfiltered result.
Tests check cold and warm reads against enumeration, including
the transition that reintroduces old questions and a restored
table in reverse order. The 233 focused tests passed on all
three Node versions, along with `npm run check`. See
`lab2/mail-active-*`.

`mail-active-release/summary` repeats the same protocol against
v0.2.2 with the on-demand reader, seven fresh pairs. These
supersede the private projection results. Times in ms.

| Step | Release | Branch | Paired median (range) |
| --- | ---: | ---: | ---: |
| 2 peers, 64 sends | 34.9 | 36.8 | 0.94× (0.86–1.01) |
| 10,000 peers, 256 sends | 1,195 | 326 | 3.60× (3.38–3.84) |
| 10,000 peers, send p95 | 6.02 | 0.54 | 10.44× (9.63–13.95) |
| 1 peer, 3,000 sends | 2,761 | 1,192 | 2.27× (2.23–2.37) |
| Deliver | 110 | 100 | 1.12× (1.05–1.17) |
| Close | 14.4 | 12.6 | 1.14× (1.08–1.24) |
| Verified reopen | 1,589 | 107 | 14.76× (13.85–15.21) |
| 300 current queries | 134.75 | 1.39 | 98.40× (91.76–119.27) |
| 300 last-message queries | 134.86 | 2.87 | 45.62× (38.84–49.46) |
| 300 answer queries | 134.36 | 4.18 | 31.72× (30.40–34.75) |
| 300 filtered queries | 132.08 | 2.68 | 49.91× (33.23–57.54) |
| 300 saved answer queries | 140.51 | 3.85 | 36.72× (34.19–40.71) |
| Entire 3,000-send case | 5,248 | 1,504 | 3.41× (3.35–3.54) |
| All cases through exit | 8,952 | 4,028 | 2.25× (2.19–2.27) |

Elapsed standard deviation fell from 168 to 104 ms, CPU from
11,058 to 5,983 ms. Peak RSS was 463 → 445 MiB (five wins).
Both runs peaked at 22 descriptors, with no surviving children.
The shortest case regressed in six pairs, 165 → 170 ms end to
end. No query gains can offset much work on a short channel.
Keep that result with the large case.

`mail-active-poll/` isolates the reader against `2111da1` in
nine changing-poll pairs. Total time inside the 3,000 polls
fell from 629 to 44 ms (14.29×, 13.81–15.22), p95 from 0.442
to 0.021 ms. The last 500 took 213 → 6.1 ms. Exit took
2,518 → 1,732 ms (1.44×, 1.38–1.51, standard deviation
25 → 49 ms). CPU fell from 3,084 to 2,240 and peak RSS
remained near 190 MiB. Send timer p99 rose from 1.53 to
1.83 ms. Reopen took 112 → 117 ms and lost in all nine pairs
despite no message indexing during replay. Do not treat a
difference in the preceding release comparison as proof that
there is no cost.

In `mail-active-small/`, 21 isolated pairs for just the shortest
case, elapsed through verification was 165.1 → 165.9 ms (0.997×,
0.96–1.10). Sends took 34.3 → 35.1 ms, slower in 17 pairs.
Timer p99 measured 1.14 → 1.11 ms, process exit 281.6 → 281.8 ms,
CPU 339 → 341 ms and peak RSS 97.4 → 97.8 MiB. The five-millisecond
end-to-end loss did not repeat. There may be a small cost per
send on very short channels.

`mail-natural/` observed garbage collection during seven more
pairs starting at `2111da1`. Reopen measured 111 → 116 ms.
GC entries account for 5.7 → 6.5 ms. With two forced
collections before reopening (`mail-collect/`, seven pairs),
heap converged to 27.0 MiB on each side and reopen took
114 → 117 ms (five losses). Including collection, 125 → 130 ms.
Process exit still won all 14 pairs. These diagnostics cannot
fully attribute the difference to collection. See
`lab2/mail-cooling.ts`. Keep the reader for the measured poll
and whole-process gains. Retain the small send, interval and
reopen regressions as limits.

### Two long stalls in the first periodic checkpoint

`mail-blocks/` repeats the 10,000-peer and 3,000-send cases
with a timer, checkpoint marks, GC entries and 30 trailing
polls of each kind. Five diagnostic pairs against v0.2.2 at
`2111da1`. Record every interval of at least 3 ms while
sending, and measure counts and excess from all intervals.
See `lab2/mail-blocks.py`, `lab2/checkpoint-trace.py`,
`lab2/check-traces.py`, `mail-blocks/projection` and
`mail-blocks/summary`.

For 256 sends, the number of samples fell from 338 to 150.
Intervals above 5 ms fell from 61 to 28. The sum of their
excess over 5 ms fell from 98 to 79 ms. The two intervals
above 10 ms stayed, with 55 ms of excess on each side.
At 150 observations the second-longest interval sets p99.
That explains why p99 rose from 7 to 33 ms. It still hurts
interaction. For an arrival uniformly distributed over send
time, the estimated wait beyond 5 ms until the next timer
callback grew from 0.95 to 3.08 ms. This estimate sums half
the squared excess of each interval and divides by total
time. It measures timer service, not input delivery. For
3,000 sends, summed excess over 5 ms rose from 8 to 12 ms.
The maximum interval rose from 7.8 to 8.7 ms.

Sends 242 and 243 straddled revision 256. The first trigger
included snapshot capture and the beginning of encoding.
During the second send, the next journal append waited behind
the checkpoint. The single acceptance receipt contained all
10,002 assignments plus their resolved grants. The checkpoint
in `branch-1.json.trace` was 14,789,544 bytes.

| Checkpoint stage in ms | Release | 2111da1 |
| --- | ---: | ---: |
| Entire turn including snapshot | 225 | 227 |
| Capture snapshot | 17.2 | 17.6 |
| Wait for turn | 0.14 | 0.13 |
| Metadata and start of tables | 6.9 | 6.9 |
| Workers | 63.9 | 62.6 |
| Assignments | 41.6 | 40.5 |
| Inbox | 33.9 | 34.3 |
| Receipts | 41.8 | 40.7 |
| Assemble | 6.0 | 5.6 |
| Write through completion | 7.3 | 8.2 |

#### Can the encoder avoid making a second representation?

`pack-screen/` reruns the prior study's exact 26,001 revisions
and 101 checkpoint positions. The implementation at `2111da1`
took 854 ms in copy, validation and assembly combined. Grouping
row bytes into shared buffers with individual slices reduced
assembly from 137 to 100 ms. Validation rose from 368 to 413.
Storing whole blocks with a full block miss on any edit
cut assembly to 88 but pushed validation to 546. The best
combination packed slices, reused whole unchanged tables and
avoided spreading the final vector. Its 792 ms merely matched
the release, with peak RSS of 342 vs 310 MiB. All eighteen
processes reproduced the same 639,251,084 bytes by SHA-256.
Reject extra caches for this evidence. See `lab2/pack-audit.sh`,
`lab2/pack-variants.py` and `lab2/pack-report.py` for the two
rotations, including direct reversals.

#### Separating capture, validation and yielding

In `check-speeds/projection`, two trials per arm, adding an
extra turn before encoding or reducing the slice to 2 ms on its
own left a 42–44 ms maximum interval. Reusing only validated
worker, input and assignment rows took the checkpoint from 216
to 161 ms. Reusing only the exact accepted receipt took 199.
Together they took 127. Timer p99 fell from 33.7 to 12.1 ms.
Adding the shorter slice and initial yield left a 27 ms maximum
interval. Copying the entire projection before encoding still
cost 17 ms. In `proof-many/` the same validation change lost
both trials for 3,000 cancellations followed by 1,024 executed
children (6,742 → 6,890 ms). A first-write win alone is
insufficient. See `lab2/check-speeds.py`.

`check-borrow/projection` used three rotations at `4149a3f`
and traced each stage. The runtime cannot publish the next
transition while the checkpoint holds its serialized store
turn. Read rows within that turn and obtain their detached
copies one at a time. Keep the synchronous input contract for
anyone handing a mutable state to the store.

| Design | Whole checkpoint (ms) | Timer p99 / max (ms) | Excess beyond 5 ms (ms) |
| --- | ---: | ---: | ---: |
| Before | 215 | 34.1 / 42.9 | 77.6 |
| Copy rows during encoding | 221 | 16.7 / 38.4 | 63.8 |
| Read raw private rows | 204 | 15.5 / 42.0 | 58.2 |
| Validated and detached rows | 120 | 13.2 / 15.1 | 25.2 |
| Also slice at 2 ms | 114 | 10.5 / 12.7 | 16.2 |
| Also split the latest-assignment table | 128 | 8.0 / 10.7 | 9.7 |

Reject the raw-row path. It misses the detached receipt, exposes
the encoder to mutable rows and leaves the large stall. In
`check-many/`, three exploratory rotations of 3,000 cancelled
and 1,024 executing children, the combined approach with 2 ms
slices won all three, 6,772 → 6,558 ms through exit and
9,990 → 9,560 CPU ms. Splitting the latest table added
complexity for a narrow benefit. Keep it as a comparison. See
`lab2/table-speed.py`.

`lab2/table-brand.py` tested retaining the validated table name
in the existing snapshot row map. Its `expand` variant also
applied the same processing when the host closed before its
first periodic checkpoint. On three short runs with 10,000
extra peers, close took 261 → 140 ms. The largest timer interval
during close fell from 125 to 31 ms (`check-brand/`).
`check-wide/` repeated 10,000 child cancellations in three pairs
at `4149a3f`. Exit took 9,995 → 9,348 ms and timer p99 fell
from 31 to 14 ms. The maximum remained 578 → 576 ms. Queue
admission and verification still need their own traces.

#### Seven direct reversals and short-run sizing

`row-snap-probe/` interleaves the implementation with a
reversal of all four changed source files to `4149a3f`.
`lab2/mail-timer.ts` adds a second 1 ms timer through final
snapshot verification, splitting intervals at phase boundaries.
It runs 30 checks per query. Each fresh Node 26.14 process
runs all four cases on tmpfs.

| Case and measure (ms) | Before | After | Paired median (range) |
| --- | ---: | ---: | ---: |
| 10,000 peers, 256 sends | 331 | 220 | 1.51× (1.43–1.57) |
| Send timer p99 | 29.78 | 9.04 | 3.27× (2.69–3.98) |
| Send timer maximum | 43.46 | 15.48 | 2.95× (2.25–3.47) |
| Total excess over 5 ms | 79.8 | 17.0 | 5.01× (3.81–6.64) |
| 10,001 peers, 64 sends, close | 249 | 127 | 2.05× (1.79–2.10) |
| Maximum interval at close | 132.03 | 17.32 | 7.39× (6.86–8.06) |
| 1 peer, 3,000 sends, maximum interval | 9.39 | 6.28 | 1.52× (1.35–1.91) |
| All cases through exit | 5,928 | 5,700 | 1.05× (1.03–1.06) |

CPU fell from 8,896 to 8,414 ms, peak RSS from 749 to 560 MiB,
both in all seven pairs. Two peers with 64 sends took 153 →
159 ms end to end. Close there lost six pairs, 18.6 → 20.8 ms.

`row-threshold/` reverses just the runtime choice for a first
checkpoint on close in nine rotations. Each scripted run ends
at revision 38 after four sends. With 1, 8 and 32 extra peers
the two maximum intervals were 5.44 → 5.51, 1.35 → 1.78 and
1.81 → 1.82 ms. At 64, 128, 256, 512, 1,024 and 4,096, both
close and maximum interval improved in every pair. At 4,096,
close took 97 → 55 ms and the maximum interval 49 → 13 ms.
Across the sequence peak RSS rose from 300 to 331 MiB. Keep
the original one-shot close before the first periodic write
on runs with fewer than 32 assignments. There is no change to
capacity, checkpoint frequency or configured limits.

#### Projection ownership and byte checks

Only a live writer's current publication can use its snapshot
cache. Check the publication before encoding and after each
yield. A different publication fails the attempt. Store
serialization still orders checkpoints, appends and close.
Ownership, revision, file replacement, directory sync and
recovery checks stay in place. Public snapshots and raw store
inputs retain their existing isolation.

The cache stores a table name for an exact, frozen worker,
assignment or initial input from a validated acceptance. A
receipt additionally requires its matching digest, the same
validated receipt object and both wrapper keys in schema
order. Other rows still pass through the ordinary table
schema. A shared row at a different key must be encoded at
that key. Continue to let the schema handle `__proto__`.
After each batch of at most 64 rows, yield if 2 ms have
elapsed. This cannot interrupt a single long row or a
metadata parse.

`row-audit/` compared every live encoding with an independent
full parse. `row-live-pairs/` then rotated the release,
`4149a3f` and the live implementation seven times each against
the original journal and batch sizes. All produced the expected
aggregate SHA-256 for 639,251,084 snapshot bytes. This encoder
test includes replay, schema validation of each detached
transition and hashing the encoded snapshots. It excludes
writing checkpoint files and syncing them. See
`lab2/pack-live.sh` and `lab2/pack-pairs.py`.

| 101 checkpoints, ms | Release | Branch | Paired median (range) |
| --- | ---: | ---: | ---: |
| First | 54.48 | 23.93 | 2.32× (2.11–2.42) |
| p50 | 7.12 | 4.61 | 1.52× (1.32–1.68) |
| p95 | 11.80 | 7.27 | 1.57× (1.26–1.83) |
| All captures through assembly | 803 | 517 | 1.55× (1.44–1.65) |
| Entire process | 1,808 | 1,493 | 1.20× (1.14–1.24) |

Against the preceding branch, combined capture and encoding
improved 1.49× (1.43–1.58). Row copies now happen inside
encoding, so the separate copy and validation columns no
longer have comparable boundaries. Against the release,
elapsed standard deviation fell from 57 to 30 ms and process
CPU from 2,209 to 1,870 ms. Peak RSS rose from 303 to 310 MiB,
with four losses. Both peaked at 21 descriptors. No sampled
children survived.

#### Release comparison including file writes

`row-released/summary` compares the combined message and
checkpoint changes against v0.2.2 using the same four cases
and timers as `row-snap-probe`. Seven interleaved Node 26
pairs on tmpfs, ms. The largest runs here have one running
sender, a queued recipient and the stated extra peers.

| Measure | Release | Branch | Paired median (range) |
| --- | ---: | ---: | ---: |
| 2 peers, 64 sends through verification | 153 | 151 | 1.04× (0.91–1.08) |
| 10,000 peers, 256 sends | 1,150 | 213 | 5.29× (5.00–5.70) |
| Send p95 | 5.51 | 0.53 | 9.98× (6.66–13.82) |
| Timer p99 while sending | 7.09 | 9.41 | 0.77× (0.67–0.95) |
| Timer maximum | 43.06 | 15.43 | 2.90× (2.44–3.27) |
| Total excess over 5 ms | 89.70 | 15.60 | 5.98× (4.46–8.31) |
| 10,001 peers, 64 sends, close | 253 | 122 | 2.06× (1.91–2.41) |
| Maximum interval at close | 122.61 | 16.72 | 7.36× (6.97–9.04) |
| 1 peer, 3,000 sends, verified reopen | 1,560 | 110 | 14.09× (13.32–14.76) |
| All four cases through exit | 10,555 | 5,675 | 1.86× (1.79–1.95) |

At 10,000 peers, intervals above 5 ms dropped from 53 to 3,
estimated wait beyond 5 ms from 0.94 to 0.26 ms and total
excess beyond 10 ms from 54 to 5.4 ms. Timer p99 remains
worse in all pairs. At 3,000 sends p99 grew from 1.87 to
2.34 ms, maximum fell from 7.44 to 6.09 and total excess over
5 ms fell from 9.7 to 2.5 ms. The two-peer send timer rose
from 1.18 to 1.72 ms. Process elapsed standard deviation fell
from 230 to 122 ms and CPU from 13,529 to 8,391 ms. Peak RSS
rose from 531 to 568 MiB (six losses), despite improving
against the previous branch. Both peaked at 22 descriptors.
No sampled children survived.

`npm run check` passed. All 249 focused tests passed on each
of the three Node versions (`lab2/row-live-*`). Tests check
checkpoint bytes after each staged publication, retained
encodings, incorrect table and receipt evidence, untrusted
frozen rows and a changed publication across a yield. Existing
tests still force write and sync failures, ownership loss,
reader and retry progress and shutdown behind a checkpoint.

### Where the half-second pause comes from

`many-stages/` traces the 10,000-child case at `a062fc4`.
`lab2/many-max.py` takes the longest instance of each stage
in a trial and then the median across three runs. Admission
blocked timers for 580 ms. In that stretch, building the
acceptance took 176 ms and schema validation with freezing
163. Staging spent 61 checking work before graph validation,
12 matching receipt targets, 94 matching resolved settings
and 49 inserting rows and maintaining indexes. A separate
stall preceded writing the frame. Hashing took 226 ms and
encoding the journal line 60 ms. On cancellation the longest
interval was 289 ms, with 59 preparing the control, 56
validating it and 174 staging.

Reopening the saved run spent 81 ms decoding the 15,290,850-byte
admission line, 113 checking its schema and 220 hashing it.
The longest interval during open was 423 ms. The 5,247,820-byte
control took 19, 42 and 70 ms in these phases. Semantic replay
after scanning took another 1,449 ms. In the separate
`many-sample-fixture/` profile, canonical encoding accounted
for 1,164 of 9,438 samples and hashing another 227. The copies
of the 64, 1,024 and 10,000-child journals and last checkpoints
there are for differential tests. Exclude the copying run from
performance claims.

See `lab2/many-steps.ts`, `lab2/many-steptrace.py`,
`lab2/many-samples.ts` and the per-trial event timestamps.
Test receipt equality without repeated sorting and hashing.
Independently test computing the very same journal digest in
small chunks. Target at least 100 ms off each large admission
and cancellation, and halve the longest interval. Reject any
change in grants, ordering, accepted records or digest bytes.

### Receipt equality and large records

These experiments use the same 10,000-child scripted case,
two fresh rotations per arm on Node 26.14 and tmpfs. They
rank designs. They do not establish a release speedup.

One scratch yield predicate broke cleanup in `receipt-rivals/`.
It tested for a receipt without checking its kind. A cleanup
receipt has no resolved assignments. I stopped that stalled
trial after 28 frames, kept the store in `failed-store/` and
reproduced the exception under a diagnostic catch. The new
predicate applies only to acceptance and control records.
All 14 trials in `receipt-round2/` completed.

| Receipt experiment | Admission | Cancel ack | Reopen | Exit |
| --- | ---: | ---: | ---: | ---: |
| `a062fc4` | 1,026 | 402 | 2,412 | 9,453 |
| Compare canonical strings | 990 | 412 | 2,406 | 9,422 |
| Node structural equality | 929 | 290 | 2,188 | 9,004 |
| Handwritten key walk | 897 | 280 | 2,164 | 9,056 |
| Native JSON string equality | 934 | 281 | 2,141 | 8,970 |

The cost is sorting and encoding more than SHA-256. Use
`isDeepStrictEqual` for the two validated JSON receipt fields.
Fall back to the original canonical digests on a mismatch,
including omitted optional properties. This keeps key order
immaterial and array order significant. The handwritten walk
and ordinary JSON encoder do too little for the whole case to
justify maintaining a second equality rule. The new test mutates
model grants and target order on admission and control and
checks an explicit undefined historical field.

#### Can the writer and verifier agree independently?

`wide-hash-screen/` compares against the canonical digest on
every iteration. For admission and control, hashing a complete
string took 208 and 70 ms. Caching encoded keys took 159 and
56. Recursively sorting into ordinary objects for the native
encoder took 83 and 31. Batches of 256 rows cut that to 67 and
25, or 59 and 20 with key reuse. This isolated test uses the
recorded shape. Any production path must also preserve lexical
order for integer keys and treat prototype names as data.

`stream-hash-screen/` exercises both journal paths including
schema validation, release, scan and semantic replay. The
experiments below include Node structural comparison and
yield at the preparation and validation boundaries, except
for the first row. The synchronous variant removes only the
yields inside hashing. Times in ms.

| Variant | Admission | Cancel ack | Reopen | Exit |
| --- | ---: | ---: | ---: | ---: |
| `a062fc4` | 1,002 | 399 | 2,440 | 9,449 |
| Ordered batches | 825 | 254 | 2,038 | 8,894 |
| Also reuse checked keys | 812 | 252 | 2,002 | 8,776 |
| Also reuse keys, sync | 796 | 240 | 1,948 | 8,679 |
| New reader alone with key reuse | 945 | 297 | 2,012 | 8,945 |
| New writer alone with key reuse | 791 | 239 | 2,189 | 8,928 |

The writer spent 232 → 142 ms hashing admission with only
incremental SHA and the existing encoder. Ordering before
native serialization took 102 ms, checking the previous keys
for the same arity 79. The reader took 211 → 144 → 105 → 76.
Both one-sided changes passed verification with the old
counterpart. This is a useful cross-check on two large records.
Still require corruption and broader shape tests.

**Correction to the maximum timer intervals above.** The
1 ms probe stopped before a timer necessarily had a chance
to fire after the last synchronous replay. The 423 ms above
is the longest measured interval during the scan. It excludes
some or all of the final 1,449 ms of replay. Keep that series
for direct comparison, and add an explicit timer after the
snapshot in `replay-width/` before checking results. Time the
return separately so the extra turn does not enter reopen time.


#### A private replay still copies every transition

Nine variants in `replay-width/`, two rotations each, use
the ordered batches without key reuse as their starting point.
Reopen including snapshot took 2,022 ms. A second JSON parse
instead of structured cloning took 1,816, a recursive copy 1,740
and freezing the reader's own rows 1,839. Giving the saved
projection and history the same private transition took 1,639.
This cannot be extended to calls that expose the source frames.

The last approach reduced the work on revisions 13 and 14 from
330 and 124 to 142 and 56 ms. The final timer interval still took
942 ms. Adding yields between revisions reduced the maximum over
the whole run from 1,299 ms on the control arm to 358. Timer
turns at the two large admission boundaries reduced that to 209.
Reopen still took 1,640 ms. The snapshot itself took 79 ms.

The first 2,000 settlements after revision 2,000 took 95 ms.
The 2,000 after revision 8,000 took 205. The queue is shrinking
but one parent's ordered inbox keeps growing. Repeat the earlier
128-ID page experiment, compare with a persistent list of blocks
and separate copying from freezing and queue removal. Require
the order of `Object.values`, including late array-index names,
on both current and retained projections.


Only the receipt comparison enters this commit. `npm run check`
and 250 focused tests per Node version passed
(`lab2/receipt-matches-*`, 22.19.0, 24.19.0, 26.14.0).

### Separating inbox copies from the shrinking queue

`inbox-variants/` uses the experimental reader and extra timer
above. Two rotations each, 10,000 cancelled children, with
the same message checks, timestamps and digest rules. Times
are ms through process exit.

| Copy method | Exit | Peak RSS MiB | Replay 2,000–4,000 | Replay 8,000–10,000 |
| --- | ---: | ---: | ---: | ---: |
| Spread the old IDs | 8,406 | 949 | 93 | 205 |
| Omit the array freeze (diagnostic) | 8,360 | 962 | 96 | 215 |
| Frozen arrays of 128 IDs | 7,637 | 536 | 62 | 39 |
| Link immutable blocks of 128 | 7,620 | 511 | 61 | 40 |
| Link and slice the queue on removal | 13,180 | 511 | 846 | 159 |

Concatenating IDs took 8,399 ms and copying into a pre-sized
array 8,798. The linked variant with 32 and 512 IDs per block
took 7,606 and 7,628. Key difference from the previous page
screen at 3,000 is the memory cost at 10,000. A first-key
shortcut saved about 49 ms with linked blocks. Do not add
a special case for that. Slicing the frozen queue made it
much slower. Preserve freezing and measure blocks alone.

### Large admission and control in the engine

`wide-real/summary` reverses the runtime, scanner and writer
changes together against `668436d` in seven fresh Node 26.14
pairs on tmpfs. This still uses the original timer endpoint.
Only accepted and control receipts with at least 256 resolved
assignments use the new path. The 64-child cold hash in
`wide-hash-screen/` took 0.74 → 0.79 ms even though repeated
hashing was faster.

| 10,000 children, ms | Before ± SD | After ± SD | Paired ratio and range |
| --- | ---: | ---: | ---: |
| Admission | 860 ± 28 | 727 ± 22 | 1.17× (1.12–1.27) |
| Cancel acknowledgment | 299 ± 7 | 248 ± 7 | 1.20× (1.18–1.27) |
| Cancel through results | 5,444 ± 103 | 5,399 ± 119 | 0.99× (0.98–1.02) |
| Close | 63 ± 4 | 66 ± 5 | 0.96× (0.87–1.11) |
| Reopen | 2,239 ± 139 | 2,040 ± 47 | 1.09× (0.94–1.13) |
| p99 timer interval | 14.41 ± 0.38 | 15.23 ± 0.37 | 0.94× (0.88–0.98) |
| Max interval before final replay | 465 ± 12 | 214 ± 4 | 2.19× (2.08–2.29) |

At 64 and 1,024 children, elapsed through teardown went from
125 → 124 ms and 698 → 710. Including those cases and exit,
9,699 ± 206 → 9,500 ± 183 ms, 1.03× (0.99–1.05). CPU fell
from 14,871 to 14,341 ms in all seven pairs. RSS peaked at
1,000 vs 981 MiB, with wide variation. Collected heap after
the final reader was 244 MiB on both sides. Both had 37 peak
descriptors and no survivors.

#### What happened to p99?

Five more fresh pairs at 10,000 only, with a timer after the
last snapshot in `wide-latency/summary`. Charge the interval
to the phase in which the timer fires. Time beyond 16 ms is
the sum of max(0, interval − 16 ms). This is a diagnostic,
not a change to the render or setup budgets.

| Phase | Intervals >16 ms | Time beyond 16 ms | Longest interval |
| --- | ---: | ---: | ---: |
| Admission | 4 → 5 | 785 → 560 | 515 → 197 |
| Cancellation | 4 → 5 | 255 → 171 | 181 → 69 |
| Settlement | 18 → 18 | 107 → 108 | 66 → 69 |
| Reopen | 3 → 3 | 1,842 → 1,531 | 1,336 → 1,301 |
| Whole case | 31 → 33 | 3,045 → 2,429 | 1,336 → 1,301 |

Admission and cancel each add an interval above 50 ms by
splitting longer ones. Both phases cut the longest wait in
every pair. The median p99 across trials was 14.58 → 14.55 ms
but four of five pairwise p99s rose. Keep this tradeoff visible
and check the combined change. The longest pause is still replay.

#### Compatibility and fault evidence

`wide-proof/record-proof.mjs` and the three Node logs check
ten admission or control frames against v0.2.2's canonical
function and their recorded digests. They include the original
queue of 1,000 and the nested fixtures up to 10,000. An extra
96,030 deterministic JSON rows per runtime stress nested keys,
array boundaries, escaping, negative zero and Unicode. While
hashing the 10,001-target cancellation I changed the owner
token at the first yield. Each runtime fenced the writer with
no journal write or publication. Retained under `record-fault-*`.

`lab2/wide-record-*` records a passing check and 252 tests on
each supported Node. New cases compare canonical bytes across
batches, reject a changed last batch after a verified prefix,
reject a reordered prefix for reuse, read reordered keys on a
fresh scan and subscribe before the admission and cancellation
sync barriers. The runtime keeps its serialized turn. Requests
queued behind an admission still wait for its durable outcome.

#### Do pages penalize repeated scans?

`inbox-hot/` drives the real projection writer from a scripted
parent and checks every selected input, including late numeric
and prototype names. This isolates index costs. It excludes
journal, tools and provider time from the timed writer loop.
Three rotations on Node 26.14.

| Method | 3,000 steers with reads | Of which reads | 500 reads of 10,000 IDs |
| --- | ---: | ---: | ---: |
| Prior | 266 | 112 | 106 |
| Array of frozen blocks, flatten each time | 427 | 284 | 288 |
| Linked blocks, copy into one ID vector | 292 | 145 | 141 |
| Linked, cache the ID vector | 312 | 160 | 109 |
| Linked, fill the message array directly | 244 | 100 | 89 |

The apparent gain at 3,000 did not survive the move to a
typed helper. `pages-final-hot/summary` reversed the index
changes against `7b5129c` in seven fresh pairs. Reading
after each of 3,000 steers took 106 → 118 ms across the
loop and 250 → 254 including the writes. Reads were slower
in all seven pairs. At 10,000, reading after every 64th
steer, the same times were 22 → 20 and 505 → 430 (1.17×,
1.05–1.19). The 500 unchanged reads took 107 → 106. Isolate
the allocation and mapping differences before deciding.

The same revision with blocks in `pages-final-mixed/summary`
tested 128, 1,000 and 3,000 cancellations, 1,024 executing
children and 10,000 cancellations on each fresh host. Seven
Node 26.14 pairs. Elapsed for the first four through teardown
went from 169 → 170, 670 → 665, 1,859 → 1,829 and 4,248 →
4,277 ms. For the last case, 8,292 → 7,864 ms, paired 1.06×
(0.99–1.11). Reopen went from 1,971 to 1,655 (1.20×,
1.14–1.28). Cancel ack rose 251 → 255, p99 timer interval
13.89 → 14.81 and close 64 → 68. Peak RSS fell in every
pair, 1,134 ± 68 → 614 ± 27 MiB. After collecting with the
last reader still held the heap measured 245.8 → 246.1 MiB.
Overall elapsed through exit was 15,432 → 15,029 (1.03×,
0.99–1.07), CPU 22,977 → 23,008 ms. The large benefit is
avoiding allocation at peak. Do not claim a retained heap gain.

In `ids-revisit/` three fresh rotations put the old flat
array at 106 ms of reads, the typed version with a callback
at 113, preallocation with the Array constructor at 114,
a local inbox variable at 111, scanning in reverse order at
112 and double the block size at 112. Caching flattened
prefixes took 134. Looking up each ID directly in the current
inbox took 95, or 94 with the Array constructor. Use direct
lookup and fill the result array backwards by block so the
order *within* each block never changes. Only a newly arriving
array-index key can require reordering older keys. In that case
flatten once and restore the exact object enumeration order.

With direct lookup, `ids-verified-hot/summary` on the same
seven-pair protocol measures 108 ± 2 → 96 ± 3 ms for the
3,000 reads and 252 → 234 for writes and reads together,
paired 1.08× (1.05–1.16). With 10,000 steers and a read every
64th time the loop took 506 → 427 ms, paired 1.19×
(1.13–1.27). The 500 subsequent scans of the same 10,000
messages took 105 → 86 ms (1.23×, 1.19–1.30). Including the
short cases and host shutdown, elapsed time was 1,214 ± 59 →
1,095 ± 45 ms, 1.11× (1.08–1.16). CPU went from 1,524 to
1,394 ms, peak RSS from 182.6 to 183.4 MiB.

The retained page stores the IDs, a cumulative count and an
optional link. It contains no message rows or reference to the
earlier projection. Lookups always return a new array of the
current rows. Regression coverage crosses three blocks, retains
a revision, changes dispatch on an early ID, adds numeric and
prototype names, then checks rebuilding, full replay and tail
replay against scans. `lab2/inbox-direct-*` records 255 tests on
each supported runtime and a passing check, including the saved
reader below. `ids-verified-*` isolates the inbox implementation
on `7b5129c`.

The independent mixed rerun in `ids-verified-mixed/summary`
measured 173 → 169, 680 → 674, 1,836 → 1,857 and
4,253 → 4,199 ms on the first four cases. At 10,000 the
admission and cancel acknowledgment were 791 → 785 and
246 → 247 ms. Finish fell from 5,373 to 4,985, close 69
to 66 and reopen 1,948 to 1,628. Through teardown, 8,349 →
7,649 ms, paired 1.09× (1.07–1.17). The original p99 and max
intervals still rose, 14.43 → 14.99 and 214 → 223 ms.

Through exit, 15,458 ± 391 → 14,727 ± 99 ms (1.04×,
1.04–1.11). CPU 22,974 → 22,386 ms. Peak RSS 1,030 ± 60
→ 589 ± 24 MiB and final collected heap 245.8 → 246.1.
Median peak descriptors were 37 on both. Each pair improved
peak RSS, overall elapsed and the longest case. All hosts
exited without sampled survivors.

### Can a saved projection share its private history?

The saved reader now has a resumable loop over the same
revision checks, reducer and indexes as synchronous replay.
The reader alone owns the frames returned by its scan. It
can retain rows from those transitions and freeze them before
publication. It copies tables on the first edit of a suffix,
including responses inside attempts. It never marks raw
history as a live validated transition. Other callers retain
their detached records. Only a full replay uses the existing
in-place path for scalar observations.

The loop offers a handoff every 64 records and around large
acceptances. The source gives the host a turn after 2 ms at
one of these points. A large individual transition can still
block much longer. Concurrent callers never see a partial view.

`saved-steps-scan/summary` reverses the two source changes
against `7b5129c` without the inbox change. Five fresh Node
26.14 rotations of the official saved workload on the original
retained histories. All 60 final state digests matched. SHA-256
of the manifest and journal matched before and after each group.
See `lab2/replay-steps.sh` and `lab2/history-step-summary.py`.

| First verified open, ms | Prior | Resume and share | Resume but clone | Share synchronously |
| --- | ---: | ---: | ---: | ---: |
| 10k long | 111 | 111 | 107 | 112 |
| 100k fixed | 552 | 557 | 553 | 548 |
| 100k mixed | 1,051 | 997 | 1,090 | 985 |

In the mixed case, paired first-open speedup was 1.06×
(0.99–1.09). First full status cost 10.2 → 17.4 ms, CPU
through open 1,490 → 1,507, peak RSS through open 263 →
244 MiB. Through exit 1,388 → 1,318 ms, 1.06× (0.98–1.07).
The fixed history already had a specialized reducer for
repeated observations. Whole-process speedup was 1.01×
(0.98–1.04), and at 10k long 0.97× (0.96–1.01). No broad
history speedup from this change alone.

In `saved-final-scale/summary`, seven pairs reversing only
the reader on `eae6058`, the 10,000-child reopen and snapshot
fell from 1,656 ± 43 to 1,297 ± 33 ms, paired 1.28×
(1.20–1.38). The longest timer interval including the last
replay fell from 927 ± 26 to 216 ± 11 ms (4.29×,
3.85–4.74). Time beyond 16 ms fell from 2,042 to 1,371 ms,
with 28 → 29 such intervals. Whole-run p99 was 14.50 →
14.63 ms, improving in five pairs. Settlement p99 was
12.60 → 12.74. Neither percentile is a clear win.

The median paired ratios for admission, cancel and finish
were within 0.3% of parity. Through exit elapsed time went
from 7,820 to 7,393 ms (1.05×, 1.03–1.08), CPU 11,401 →
10,716 ms, peak RSS 551 → 496 MiB. All three improved in
every pair. The post-GC heap reading of 123 MiB in both arms
includes an extra timer turn, allowing weakly held history
to expire. Do not compare it with the earlier 246 MiB
reading taken in the same job as the last saved open.

New cases suspend a suffix during response replay, leave it
unfinished, resume independently and reject a bad revision.
Another requests events before the first snapshot, attempts
mutation, appends a wide cancellation and opens two concurrent
readers. The previous snapshot, current state, old event and
detached receipt stay consistent. The check and 255 tests
per supported runtime passed (`lab2/saved-steps-*`,
`lab2/inbox-direct-*`).

### Can the decoder give another turn back?

`decode-turn/summary` rotates three versions on `907e31f` with
the same 10,000 children. For a line at least 1 MiB long,
`lab2/decode-turn.py` yields between JSON decoding and schema
validation. With no extra pause, an immediate or a timer,
reopen took 1,285, 1,283 and 1,341 ms respectively. The longest
timer intervals were 207, 215 and 215 ms. Full-run p99 went
from 14.54 to 14.98 and 15.33 ms, slower in all three rotations.
Drop both variants. Checking a single wide transition still
takes much longer than yielding between ordinary records.

### Ten thousand queued children against v0.2.2

`teams-release-final/summary` compares `d5175bc` with
`907e31f`. Seven alternating pairs used fresh Node 26.14
processes, tmpfs, the same lockfile and one active scripted
parent. The parent adds 10,000 children. With one execution
slot the children remain queued until run cancellation.
All 14 runs reached 10,022 revisions with one backend start
and one released workspace. The harness checked 10,001
cancelled results with confirmed cleanup, closed the host,
opened the saved run, checked inbox order and matched each
recorded notice to its child and result artifact.

Reproduce with `source "$R/env.sh"` and
`REF=907e31f SCENARIO=family-latency COUNT=10000/1 bash "$R/lab2/family-ack.sh" teams-release-repeat 7 base branch`.
Use `lab2/family-report.py` on that output directory.
Numbers are medians ± population standard deviation across
runs. Ratios are paired medians and ranges. Settlement
latencies start at the cancel request and use each run's
child percentiles. Times in ms.

| Stage | v0.2.2 | Branch | Paired speedup |
| --- | ---: | ---: | ---: |
| Add children | 1,003 ± 19 | 810 ± 20 | 1.22× (1.20–1.29) |
| Cancel acknowledgment | 419 ± 13 | 248 ± 6 | 1.70× (1.54–1.82) |
| First child settled | 453 ± 14 | 283 ± 6 | 1.60× (1.48–1.75) |
| Child p50 | 18,928 ± 349 | 2,581 ± 20 | 7.28× (7.17–7.70) |
| Child p95 | 42,177 ± 634 | 4,667 ± 38 | 9.06× (8.88–9.35) |
| Child p99 | 44,535 ± 661 | 4,810 ± 39 | 9.27× (9.09–9.56) |
| Cancel through all results | 45,217 ± 661 | 4,956 ± 39 | 9.13× (8.95–9.42) |
| Host close | 80 ± 3 | 62 ± 1 | 1.26× (1.22–1.40) |
| First verified reopen and snapshot | 40,332 ± 495 | 1,322 ± 27 | 30.36× (29.11–32.07) |
| Entire process through exit | 86,767 ± 930 | 7,480 ± 69 | 11.68× (11.43–11.91) |
| CPU through exit | 93,905 ± 917 | 10,774 ± 124 | 8.67× (8.50–8.92) |

Peak sampled tree RSS fell from 1,426 ± 97 to 487 ± 16 MiB,
paired ratio 2.89× (2.39–3.02). Both peaked at 37 descriptors
and left no sampled processes. Collected heap after checking
the saved results rose from 122.01 to 123.18 MiB. All seven
pairs show this small increase.

A 1 ms timer runs from before creation until the first turn
after the snapshot. Each interval counts in the phase that
saw the callback. The process timing also includes the checks,
collection and teardown. Across the timed phases, p99 fell
from 88.07 to 14.48 ms. Maximum fell from 39,443 ± 480 to
216 ± 13 ms, paired 179× (164–201). Total time in excess
of 16 ms per interval fell from 72,055 to 1,406 ms. During
settlement, 499 intervals above 50 ms became one.

Splitting work exposes more pauses during admission,
cancellation and reopen. Reopen p99 rose in every pair,
4.51 → 15.35 ms, with three → four intervals over 50 ms.
The release spends most of that phase in a single long
pause. A percentile over callbacks gives that pause just
one vote. Neither a healthy p99 nor a large reduction in the
maximum means the user can interact during a wide record.
Even now, the longest admission interval was 196 ms and
the longest cancel interval was 68 ms.

### Which work overlaps the 40 ms budget?

I regrouped `depth-text/` by backend start order instead of
request time. See `lab2/{phase-density,queue-residence}.py` and
`depth-text/{density,residence}`. These are the earlier
instrumented runs at `5a9bba9`. In the second 64-worker run,
the first three groups of four had mean setup of 30, 31 and
35 ms. Groups five and six took 115 and 132 ms, even as the
average number of workers in setup fell from 13 to 12.
An average of 12 peers were now awaiting a second or third
provider call. Later groups still took 70–105 ms.

For the 52 and 51 journal submissions through the last first
request, compare work already running when the store received
the append with work queued ahead of it.

| Storage operation | Already running, ms | Queued ahead, ms |
| --- | ---: | ---: |
| Publish at least one new artifact | 176 / 124 | 1 / 18 |
| Check repeat publications | 18 / 19 | 39 / 53 |
| Checkpoint | 0 / 5 | 39 / 32 |

These durations include unrelated CPU time during a wait.
In the second trace, reservation turns overlapped 5.9 ms of
each enrollment and 6.6 ms of model recording, on average.
Moving all of that work out of the way at zero cost would
still leave about 70 ms mean setup. Test both queue position
and service time. Look for a simultaneous drop in setup,
provider p95, time to first result and wall time. Check both
request gaps and controls before accepting a candidate.

#### Can a repeat publication pass the queue?

`screen-proof-lane/gaps` tests twelve variants of
`lab2/proof-lane.py`, single 64-worker launches on the
controlled profile from `907e31f`. Starting owner and version
checks together in order took 79 ms setup against 82.
Starting checks earlier while waiting for a turn to return
took 80. Keeping a second full check took 74. Letting a
caller see already-published data while an earlier write
remained pending gave 62, but the second request came
later (gap p95 of 65 vs 61) and the full cell still took
880 vs 883 ms. That last variant breaks the failure fence.
Don't change the order of puts. Joining duplicates already
in the same open group, accepting calls until the owner
check and grouping dispatch checks took 487 vs 548 ms to
command p95 but left setup at 81 and both gaps longer.

#### When should the next reservation join the writer?

`screen-arrival/gaps` and `lab2/arrival.py` test the same
profile. After a worker enters backend setup, let the pump
wait for one concrete point in the current write before
joining the queue for its next turn. Leave the choice of
ready assignments, reservation size, execution capacity and
dispatch of every reserved assignment alone.

| Next opportunity, one trial | Setup | Command p95 | Gaps p95 | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 91 | 583 | 62 / 59 | 773 | 941 |
| Before submitting the append | 84 | 544 | 57 / 59 | 734 | 879 |
| After checking the owner before writing | 56 | 515 | 60 / 63 | 693 | 853 |
| After writing bytes | 77 | 532 | 55 / 56 | 710 | 897 |
| After syncing the file | 64 | 535 | 69 / 67 | 727 | 903 |
| Runtime tail, then storage tail | 50 | 608 | 54 / 54 | 655 | 881 |
| Join the next observation group after the runtime tail | 69 | 567 | 54 / 56 | 691 | 865 |

The control took longer than in the preceding screen. Repeat
the promising boundaries. Reject any design that needs to
wait for two more turns on a slow disk just to pass setup.

#### How much does validation explain?

`screen-digest-floor/gaps` uses disposable runs from
`907e31f`. In `lab2/digest-floor.py` the control took
83 ms setup, 554 ms command p95 and 877 ms wall. Removing
the transition parse took 81, 473 and 829. Also trusting raw
backend observations and journal envelopes took 75, 521 and
815. Those probes discard guarantees. The eligible changes
reusing encoded field names, testing the previous digest in
one expression or avoiding a clone of an empty list took
82–88 ms setup and 861–877 ms wall. Each got only one trial.
Nothing here explains the remaining gap to 40 ms. Keep the
checks without introducing another fast path.

#### Try a read instead of a repeat submission

In `screen-instruction-hint/gaps`, an in-process backend
remembered only the most recent digest and owner epoch.
Each worker repeated both instruction scans, hashed its own
snapshot and tried its current artifact reader on a match.
Setup fell from 85 to 66 ms, command p95 from 554 to 530,
and first settlement from 747 to 700. Gaps rose from 54 / 52
to 64 / 64 ms. Also waiting for the runtime tail before
joining the next reservation took 47, 553 and 646 with gaps
58 / 57 and loop p99 15 vs 9. The promising owner-check
boundary from the preceding screen gave 67, 564 and 747 on
its own. See `lab2/hint.py` and the individual patches.

Reject the hint. A successful read could name an identical
replacement that this owner has never flushed. Probe a
separate operation that checks the owner's record of durable
publication. Keep original puts ordered, and keep the cost
of submitting the bytes in the benchmark even on a hit.

#### Reuse proof and callback scheduling

`screen-confirmed/gaps` and `lab2/confirmed.py` compare an
optional port operation on disposable checkouts. It takes
the new bytes after both scans. It can confirm an earlier
publication only while the current owner's live file version
matches. A miss takes the ordinary ordered path. The same
observer counts every submitted byte, including on a hit.
The storage hooks still observe the real syncs. The second
variant also checks final reports. All 64 reports here say
the same thing, which makes that a poor proxy for real use.

| One controlled trial | Setup | Command p95 | Gaps p95 | First result | Wall | Loop p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Control | 90 | 596 | 76 / 75 | 783 | 953 | 9 |
| Check snapshot | 67 | 582 | 64 / 70 | 753 | 904 | 13 |
| Also check report | 66 | 530 | 65 / 67 | 703 | 848 | 12 |
| Check snapshot and join after writing bytes | 55 | 507 | 66 / 70 | 685 | 838 | 17 |
| Check snapshot and join after runtime tail | 48 | 580 | 63 / 58 | 673 | 871 | 14 |
| Check snapshot and join after waiting observation group | 46 | 580 | 69 / 67 | 673 | 872 | 18 |
| Check snapshot and wait for both queues | 49 | 635 | 60 / 66 | 639 | 913 | 11 |

`screen-arrival-pacer/gaps` tests yielding as those callbacks
resume on native Pi 1.5. At most three workers resume in
one batch before opening their conversations and after
recording the model. With the snapshot check and the runtime
tail wait, setup fell from 78 to 42 ms. First result fell
from 717 to 697. But command p95 rose from 556 to 592 and
wall from 873 to 908. Moving the two pauses to just before
loadout and prompt took 47, 670, 567 and 877 ms respectively.
With the earlier join after writing bytes and no additional
pauses, the same four times were 51, 694, 523 and 845. Drop
the callback scheduler in `lab2/arrival-pacer.py` and repeat
the simpler alternatives.

#### Prepare the workspace operation at the same time

`screen-arrival-workspace/gaps` and `lab2/setup-workspace.py`
start the second copy of the initial workspace record while
the store publishes the artifact. The prototype still waits
for the matching receipt before linking the separate file,
runs both syncs and waits for both operations even on failure.
Command p95 moved from 573 to 549 ms, setup from 88 to 85,
wall from 910 to 913. Gaps rose from 57 / 59 to 68 / 77 ms,
loop p99 from 8 to 14. With the snapshot check, setup went
from 67 to 69 and wall from 898 to 932. One combination
with pacing, the runtime wait and the snapshot check gave
42 ms setup, 552 ms command p95, 55 / 56 ms gaps and
873 ms wall. Each was tried once. Keep the publication
order and avoid creating another recovery case.

#### Which gains survive a reversal?

For `arrival-five/` I rotated the control and four alternatives
through five starting positions on the controlled Pi profile.
See `lab2/{confirmed,arrival,screen-compare,paired-cell}.py`.
Two decisions vary independently. Check for already published
snapshots and let reservations join after journal bytes are
written. The fifth version checks snapshots but waits for the
runtime queue as it stood at the time of the request.

These tests estimate what a separate read could save. The
prototype can't go into production. The version map is private
to the writer. A file can enter it while a sibling in the same
publication group can still fail. Readers need to distinguish
versions that have passed the entire barrier. Test that fix
independently, including a failed sibling.
Median times in ms. Each cell has three real calls per
worker to the scripted provider and both rounds of tools.
P95 gaps are consecutive calls from one worker. The remaining
columns are also per-process statistics, then medians over
processes.

| Workers | Change | Setup p50 | Command p95 | Gaps p95 | First result | Wall | Loop p99 | CPU |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | Control | 65 | 254 | 71 / 63 | 407 | 461 | 8.6 | 867 |
| 32 | Check | 31 | 252 | 66 / 67 | 422 | 476 | 8.9 | 885 |
| 32 | Rejoin after write | 48 | 248 | 77 / 68 | 411 | 486 | 12.5 | 900 |
| 32 | Both | 31 | 256 | 67 / 72 | 406 | 465 | 18.8 | 870 |
| 32 | Check and wait for runtime | 31 | 264 | 62 / 64 | 407 | 467 | 15.3 | 868 |
| 64 | Control | 83 | 552 | 64 / 63 | 734 | 894 | 10.5 | 1,533 |
| 64 | Check | 67 | 547 | 65 / 64 | 717 | 869 | 11.3 | 1,497 |
| 64 | Rejoin after write | 58 | 531 | 62 / 64 | 713 | 880 | 12.0 | 1,532 |
| 64 | Both | 59 | 537 | 64 / 65 | 703 | 852 | 10.6 | 1,487 |
| 64 | Check and wait for runtime | 49 | 563 | 62 / 63 | 654 | 849 | 12.7 | 1,492 |

At 64 workers, waiting for the runtime with the check improved
setup 1.59× (1.55–2.22), first result 1.11× (1.04–1.18) and
wall 1.03× (0.97–1.10). The setup SD remained 6 ms. Despite
the lower first gap median, that interval improved in only
two pairs. The second gap improved once. The paired command
ratio was 1.00× (0.92–1.02). Process elapsed including both
sizes fell from 11.51 to 11.43 seconds, CPU from 11.19 to
11.05 seconds, peak tree RSS from 717 to 714 MiB. No
subprocesses remained.

The check on its own improved setup at 32 in five of five but
delayed the first result in **all five**. Joining after writing
bytes without that check helped most at 64, command p95 by
1.03× and first result by 1.04×. It delayed the first result
at 32 in three pairs. No version earned the extra coupling
between the store and the scheduler.

#### Check the failure case before tuning the queue

`lab2/proof-races.mjs` holds the second file at its sync
barrier, waits for the first version to enter the writer's
index, then asks to reuse that version before injecting a
failure. The `arrival-five/src` prototype returned early in
all 15 trials across Node 22.19, 24.19 and 26.14. In
`screen-runtime-turn/src` only a whole confirmed group makes
its versions available for reuse. All 15 requests waited
and rejected with `commit_unknown`. Ordinary queued puts
rejected on both sides. Replacing a file with equal bytes
forced another sync. Each version detected same-size changes,
a lost owner and a closed store. See `proof-fault/` for
both source files, logs and the retained failed stores.
These are prototype tests. No released code exposes that
index to concurrent readers.

`lab2/{observed-version,yield-reservation}.py` compare
scheduling points visible to the runtime alone. A counter
covers just the interval of a backend start. In one 64-worker
run per variant, giving a pending observation group a chance
to start took setup from 82 to 67 ms. Command p95 went
534 → 508, gaps 65 / 68 → 53 / 57, first settlement
707 → 715, wall 850 → 872. With the checked version,
the same policy took 61, 525, 56 / 70, 698 and 847.
Waiting for all queued runtime work with the check took
50, 591, 75 / 73, 703 and 908. Checking ownership and
then the file in series took 52, 588, 68 / 71, 688 and
899. See `screen-runtime-turn/gaps`. None met 40 ms.

### What is slow about a separate search launcher on native Pi?

`screen-wire-search/{gaps,wires}` separates launch, the
environment check, dispatch and the reply for each actual
search. Every call still starts its own ripgrep with the
original arguments, output bounds and abort signal unless a
variant adds line buffering. A single small child runs the
commands for overlapping searches in the same checkout under
the same owner. It still uses Linux parent-death protection.
`lab2/{wire-search,wire-result}.py` compare newline-framed
pipes against Node JSON IPC. These are instrumented single
runs on the controlled profile. The shipped native Pi path
uses neither transport.

| Search launcher | Ready | Sent / 128 | Dispatch to reply p95 | Command p95 | Gaps p95 | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| None | | 0 | | 554 | 51 / 54 | 731 | 882 |
| JSON IPC | 76 | 102 | 64 | 476 | 114 / 102 | 672 | 832 |
| Pipe | 65 | 106 | 41 | 485 | 80 / 80 | 671 | 839 |
| JSON IPC and line buffering | 71 | 106 | 53 | 433 | 98 / 98 | 636 | 797 |
| Pipe and line buffering | 71 | 108 | 98 | 419 | 120 / 144 | 668 | 846 |
| Precompiled JS over pipe | 29 | 115 | 33 | 506 | 63 / 77 | 694 | 852 |

The last line also needs 53 ms of preparation, 63 CPU ms
and 63 MiB peak memory to strip types in a separate Node
command. Precompiling for JSON IPC took 60 ms for a 27 ms
startup and 66 ms response p95. Sending more searches to
the helper earlier can lengthen the queue again. The version
with the earliest first requests also had the longest gaps.
The third request still arrived earlier, at 571 vs 633 ms
p95. Keep both measures.

#### Where does the helper wait?

`screen-wire-spill/{gaps,wires}` sends new calls straight to
ripgrep in the original process when the child is busy. In one
64-worker run, allowing three outstanding calls put 54 searches
through JSON IPC. Reply p95 fell to 20 ms. Command p95 went
from 543 ms without a helper to 501, gaps from 54 / 58 to
55 / 62, first result from 716 to 687 and wall from 866 to
829. The pipe sent 55 searches with 15 ms p95. Its gaps still
grew to 62 / 62. A different fallback, when the oldest request
reached 12 ms, gave JSON IPC a 468 ms command p95 but gaps
of 74 / 79. Dividing the work helped the helper more than
the workers.

`screen-wire-bun/{gaps,wires}` keeps the TypeScript entry point
and Linux supervision, and changes the runtime. This experiment
uses a local installation of Bun 1.4.5. Piñata does not require
Bun. In this single run, the JSON child started in 25 ms,
handled 115 searches with 14 ms p95, and took 6.4 ms total in
the parent to check the execution environment. Setup went
84 → 68, command p95 564 → 459, gaps 57 / 54 → 55 / 58,
first result 737 → 633 and wall 902 → 791. Loop p99 went
8.8 → 7.1 ms. Host CPU fell from 1,562 to 1,429 ms, which
excludes the new child. See `lab2/{spill,bun-wire}.py`.

Can native Pi supply the runtime without introducing a second
installation? `native-runtime-probe/runtime` records the same
TypeScript probe running under the three Pi executables, with
a private home and automatic installation and environment
loading disabled. All three returned the expected file hash
and skipped the test environment file. Check the environment
of the actual tool, local configuration loading, cancellation
and the death of a busy child before using any timings.

#### Yield only to the submitted observation

`lab2/wait-receipt.py` remembers the promise of an enrollment,
model or other observation. The next reservation can wait for
that particular turn once. The worker still sees its own
success or failure. In `screen-wait-receipt/gaps`, one trial
per variant, waiting for the last enrollment gave 62 ms setup
against 81, command p95 of 533 vs 526, gaps of 59 / 60 vs
56 / 58, first result at 664 vs 713, wall of 857 vs 868.
Including the model in that rule gave 59, 562, 60 / 58, 670
and 860. The oldest start receipt gave 78, 614, 62 / 71,
725 and 922. Waiting on the dispatch itself gave 56, 602,
61 / 68, 790 and 956.

Other variants took as much as 2.2 CPU seconds, vs 1.5 in
the control. The last four with the instruction check all
had slower first requests. This single pass can't separate
the effects of the schedule from changes in host speed.
Repeat the shorter waits with the lighter launcher.

#### Test the bundled runtime under failure

`native-fault-own/summary` and the corresponding
`pi-*/results.json` records come from three offline Pi
processes. The fixture runs two overlapping searches, then
checks a failing search and ten pairs of a held and an ordinary
call. The direct and supervised calls saw the same environment
by key and value digest on all three versions. They ignored a
project preload script and local environment file. Cancelling
one call left the other alone. Stopping the scope reaped the
child. Killing the launcher in a separate trial returned two
unconfirmed exits in every case. On the installed Pi both PIDs
were still present at that instant. Neither remained in the
follow-up check. No test command reached its timeout action.
See `lab2/{own-runtime.py,own-fault.sh,own-result.py}`.

`native-fault-wide/summary` repeats the exercise in 26 groups
per Pi process. It also tests an idle launcher and a preload
in the fixture's home directory. Six cancellations per process
stopped both commands independently in 7.2–10.0 ms median across
versions. Six kills, six termination signals and six disconnects
per process produced all 108 expected unconfirmed receipts.
Six PIDs remained at the instant a kill was reported. No PID
remained after polling. None of the fixture preloads ran.
Idle descriptor counts returned to 14, 8 and 8. See
`lab2/{wide-own.py,wide-fault.sh,wide-result.py}`.

#### Is a faster launch buying a slower reply?

`screen-own-runtime/{gaps,wires}` compares the transports and
waits separately. Cases include newline-framed pipes, an early
start, less parsing and reduced runtime memory. The first
64-worker result with JSON IPC and the instruction check took
643 ms vs 819. The wait on the last submitted start observation
gave 621. But the control's gaps of 55 / 55 grew to 71 / 60 and
68 / 62, respectively.

`own-five/` compares five rotations of four uninstrumented
commands each on tmpfs, Pi 1.5 and Node 24.19 at `907e31f`.
Each command includes 32 and 64 workers. The checked instruction
versions include the whole-group fix. See the individual
`*.stats` and `*.pairs.json` for ratios and dispersion.

| Workers | Change | Setup p50 | Command p95 | Gaps p95 | First result | Wall | Loop p99 | Host CPU |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | Control | 55 | 307 | 79 / 70 | 448 | 519 | 10.3 | 940 |
| 32 | Pi's runtime for search | 44 | 249 | 70 / 67 | 411 | 468 | 12.7 | 871 |
| 32 | Also check instruction version | 56 | 224 | 68 / 70 | 390 | 467 | 14.7 | 866 |
| 32 | Also wait for receipt | 33 | 246 | 76 / 70 | 407 | 465 | 14.6 | 860 |
| 64 | Control | 93 | 568 | 59 / 59 | 758 | 924 | 9.5 | 1,580 |
| 64 | Pi's runtime for search | 73 | 485 | 58 / 65 | 651 | 805 | 10.3 | 1,439 |
| 64 | Also check instruction version | 54 | 472 | 74 / 68 | 644 | 804 | 10.8 | 1,457 |
| 64 | Also wait for receipt | 47 | 488 | 70 / 61 | 642 | 816 | 13.3 | 1,457 |

At 64 the helper alone improved command p95 1.16× (1.13–1.20,
SD 26 → 14 ms) and first result 1.15× (1.11–1.20) in
five of five. The median first gap worsened in all five
(46 → 49). The second gap at p95 worsened in three
(0.90×, 0.83–1.21). Across both cells, process elapsed fell
from 11.77 to 11.52 seconds, CPU including descendants from
11.58 to 11.53 and peak sampled RSS from 711 to 701 MiB.
With the check, then with the check and the wait, elapsed
was 11.58 s in each. They took 11.66 and 11.71 CPU seconds
and 711 and 710 MiB. The last version improved setup 1.96×
but raised loop p99 in every 64-worker pair. Reject that
combination. Look inside the request gaps.

#### Which tool is last?

In `lab2/tool-coupled.txt`, two of the earlier profiles
attributed 253 of 256 last finishes to grep. The 640 µs profile
put median time from provider entry to the first tool at 34 ms.
The tools together took 11 ms. Going from the last tool back
to the next provider entry took 0.4 ms. Some of the first
interval is Pi's simulated streaming. Other workers do useful
work during that time.

`lab2/{overlap-tools,which-tool,tool-limits}.py` adds marks
after the benchmark provider appends each request and on Pi's
tool events, then writes them after the cell. Each line in
`screen-own-tools/limits` pools both gaps from all 64 workers.
`stages` gives individual tool times, how often a tool finished
last, and how long it ran after both peers finished. These
are diagnostics with the original 1 ms token delay.

| Median / p95 | Current | Helper | Helper, check and wait |
| --- | ---: | ---: | ---: |
| Record provider request | 0.5 / 2.0 | 0.4 / 1.9 | 0.7 / 5.0 |
| Rest of turn to first tool | 32.4 / 41.4 | 32.7 / 45.7 | 31.3 / 47.7 |
| Run all three tools | 9.2 / 17.1 | 9.5 / 17.8 | 12.3 / 29.2 |
| Last tool to next request | 0.4 / 0.8 | 1.0 / 2.7 | 1.2 / 4.2 |
| Full gap | 41.0 / 54.0 | 45.8 / 60.7 | 46.7 / 82.1 |

Search finished last in every control and helper round.
Overlapping the small read with image detection, checking
readability in parallel, sorting on precomputed keys or
overlapping directory checks gave full gap p95 of 61, 60,
64 and 62 respectively. Even speculative search before
the path check gave 63. Keep the preconditions. Switching
from JSON to the runtime's binary IPC gave 63. No variant
eliminated the wait for streaming or the timer delay while
other workers run.

#### Who checks a search path and wakes its caller?

`screen-search-early/{limits,stages,gaps}` compares one
64-worker run of each `lab2/search-early.py` variant. The path
check still precedes process creation. Moving it to the search
process lets a worker dispatch immediately. In a separate change,
deliver a confirmed reply with `setImmediate`. This lets Pi
process other events between tool replies. Keep the wait for
that callback in the tool time.

| Change | Both gaps pooled, median / p95 | Gaps separately, p95 | Command p95 | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 45 / 54 | 51 / 55 | 542 | 719 | 880 |
| Helper | 46 / 65 | 60 / 68 | 465 | 611 | 760 |
| Deliver in next turn | 46 / 56 | 58 / 56 | 451 | 646 | 801 |
| Check path in child | 44 / 59 | 60 / 58 | 476 | 638 | 807 |
| Both | 44 / 55 | 57 / 54 | 477 | 668 | 833 |

The slowest tenth of pooled gaps averaged 55.7 ms with both
changes, the same as the control. Tools occupied 16.0 rather
than 14.3 ms of that average. The call back to the provider
took 0.6 vs 0.4. Doing only a microtask handoff, using
`nextTick`, closing stdout on reaching the limit, returning
tuples or using line buffering gave gap p95s of 65, 69, 65,
59 and 59 respectively.

`lab2/only-pi.py` restricts the experiment to the two Bun
versions in the three tested Pi binaries and checks for the
compiled Pi entry point. It executes the active binary through
procfs to avoid picking up a different executable after an
upgrade. It supplies a version flag after the entry point,
which the child receives as an ordinary script argument. The
exit, environment and preload checks passed on all three Pi
versions in `native-fault-guarded/`. The reliance on bundled
runtime behavior needs to earn its place in the product.

#### Which writer turns overlap the start of each worker?

`lab2/pipeline-map.py` attributes intervals in the two
`depth-text/` runs by matching the attempt ID and the exact
transition in each writer turn. For the last 48 workers by
first request, the mean enrollment interval overlapped 32
and 33 ms of writer turns. Its own turn accounted for 13 and
15 ms. Reservations accounted for 12 and 7. Model recording
overlapped 36 and 43 ms, its own turn 14 and 17, reservations
9 and 5. That leaves roughly 13 and 21 ms per model receipt
in other observation groups. See `lab2/launch-map`. These
are overlapping durations, including time in the storage queue.
They cannot all be removed. Test grouping before introducing
any other wait.

#### A second machine profile for the native search process

`search-guarded-disk/` has seven rotations on the same machine
with Btrfs, Node 26.14 and installed Pi 1.10.0. Compare the
`907e31f` control, delivery on the next turn, and that delivery
plus the path check in the search process. All calls still
use an independent ripgrep. Every process sample saw at most
one helper. All 21 exits had no observed survivors.

| Workers | Change | Setup | Command p95 | Gap p95s | First result | Wall | Loop p99 | Stop p95 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | Control | 124 | 390 | 65 / 59 | 677 | 824 | 7.4 | 32 |
| 32 | Next turn | 117 | 356 | 62 / 59 | 625 | 757 | 6.5 | 34 |
| 32 | Both | 125 | 354 | 56 / 59 | 641 | 761 | 7.3 | 34 |
| 64 | Control | 150 | 845 | 52 / 53 | 1,113 | 1,469 | 8.9 | 53 |
| 64 | Next turn | 127 | 746 | 52 / 51 | 1,014 | 1,373 | 10.9 | 51 |
| 64 | Both | 123 | 728 | 48 / 54 | 983 | 1,373 | 8.7 | 53 |

At 64 the version with both changes improved command p95
1.16× (1.03–1.24, SD 58 → 63 ms), first result 1.12×
(1.02–1.20) and setup 1.21× (1.04–1.35) in seven of seven.
Wall improved 1.04× in six. Gap p95 improved four and five
times. Loop p99 improved five times with both changes, never
with delayed delivery alone. Host CPU fell 2,432 → 2,259 ms
and collected heap growth fell 18.8 → 17.2 MiB. Full elapsed
for both sizes went 15.23 → 14.72 seconds. CPU including
children went 14.52 → 14.50 seconds (paired 0.99×, improved
twice). Sampled family RSS was 595 MiB on both sides.

At 32 both changes improved first result in five pairs (1.06×,
0.81–1.11). Setup improved in two and stop in one. See
`lab2/ranked-requests.py` and `ranks` for groups of eight by
first request order. The first eight had median gaps of 46 vs
52 ms but settled in 698 vs 662 ms. Among the last eight,
the time from command to backend entry rose from 216 to 238 ms.
They reached the third request at 449 vs 434 ms and settled
at 780 vs 727. The changes affect different parts of each
worker's lifetime.

#### Repeat on the controlled profile and interrupt startup

`search-guarded-ctl/` repeats the same comparison in seven
rotations on Pi 1.5, Node 24.19 and tmpfs. Both changes
improved the 64-worker command p95, first result and setup
in all seven pairs. These cells do not establish the direct
Pi stretch goal, which uses the separate disk profile.

| Workers | Change | Setup | Command p95 | Gap p95s | First result | Wall | Loop p99 | Stop p95 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | Control | 67 | 282 | 87 / 78 | 449 | 512 | 17.2 | 18 |
| 32 | Next turn | 51 | 258 | 77 / 68 | 415 | 481 | 10.5 | 16 |
| 32 | Both | 67 | 243 | 70 / 64 | 413 | 470 | 9.6 | 17 |
| 64 | Control | 91 | 579 | 62 / 66 | 788 | 955 | 12.0 | 30 |
| 64 | Next turn | 76 | 510 | 60 / 56 | 690 | 853 | 8.2 | 30 |
| 64 | Both | 81 | 526 | 63 / 57 | 726 | 884 | 8.9 | 33 |

At 64 the simpler version improved command p95 1.14×
(1.03–1.22), first result 1.14× (1.08–1.22), wall
1.09× and loop p99 1.49×. Its gap p95s improved five
and seven times. The version with both improvements gave
1.10× command p95 (SD 26 → 22 ms) and 1.08× first result.
Its first gap improved twice at p95, the second six times.
The two cells together took 11.87, 11.77 and 11.86 seconds.
Total CPU took 11.56, 11.85 and 12.03 seconds. The first
and last had 704 and 708 MiB peak family RSS. No process
remained. The trade between the two profiles matters. In
particular, delayed delivery on its own gave worse loop p99
in every disk pair at 64.

`native-fault-early/` tests both changes with scripted Pi
1.1, 1.5 and 1.10. See `lab2/early-{fault.sh,owner.py,check.py}`
and `lab2/native-fault-early.log`. For each host, abort two
searches at delays of 0, 1, 4, 9, 16, 23, 37 and 57 ms, four
repetitions each. The helper was ready 12, 16 and 16 times.
All 96 groups confirmed both exits or cancellation before
spawn. Median stop took 8.5, 5.1 and 5.9 ms, maximum 23.4,
13.9 and 14.9. Descriptor counts stayed at 14, 8 and 8.
After the ordinary and failure checks, exit the Pi process
with the helper and two confirmed running searches. The
independent observer found none of the four PIDs left at
its first poll in all three cases.

#### How close would removing both queues come?

`lab2/remove-wait.py` subtracts intervals per worker and then
recomputes the percentiles. It does not change the work or
move one worker's time to another. Use this arithmetic to
locate a limit. It cannot account for new contention, batching
or idle time after a change. See `lab2/wait-removed` for
all eight traces and command p95 before and after removing
the interval from admission to reservation as well.

| Setup p50 / p95, ms in two traces | First at 64 | Second at 64 |
| --- | ---: | ---: |
| `depth-text/`, measured | 86 / 134 | 88 / 132 |
| Subtract wait to enter the enrollment and model turns | 48 / 84 | 45 / 105 |
| Subtract only wait for their journal appends to reach storage | 76 / 116 | 78 / 120 |
| Subtract both waits | 38 / 66 | 31 / 99 |
| Also subtract the interval starting with the instruction put | 23 / 34 | 16 / 64 |

Even taking out the whole runtime queue alone leaves both
medians above 40 ms. Removing both waits in the earlier
`trace-depth-rel/` profiles of v0.2.2 would have left 68 and
75 ms. The service cost of a turn now has more room to fit.
The second trace's enrollment and model turns alone still
took 58 ms at p95 without either queue.

#### Change the cutoff for a group of observations

`screen-flush-window/gaps` runs `lab2/flush-window.py` on
64 workers on the controlled profile. All variants apart
from the control check the instruction version. Each change
groups consecutive submissions without crossing a writer or
reordering commands. Setup was 89 ms in the control and
71 with the version check alone. A fixed limit of 12, 20,
24, 28, 36, 40, 48, 64 or 96 plans took 60–77 ms. Even the
best setup at 96 gave gap p95s of 66 / 75 vs 54 / 55 and
loop p99 of 16 vs 8.

Allowing four more plans from the same kind of start
observation gave 69 ms. Closing after 24 plans unless the
following calls were start or local state observations,
with a maximum of 32, gave 65. The latter took command
p95 from 550 to 512 and wall from 903 to 883, but the
gaps grew to 68 / 69 and loop p99 to 13. These are single
trials. Keep the existing bound and grouping rule.

#### What arrives in a single turn?

`lab2/message-turn.py` records dispatches and confirmed
replies inside the native host. `screen-message-turn/` failed
during instrumentation. In `screen-message-turn2/pressure`,
the helper handled 119 searches in a 64-worker launch. At
reply time, 3 / 8 / 10 requests were outstanding at p50 /
p95 / maximum including that request. Each took 8.5 / 14.1 /
15.2 ms, but **76 of the 118 intervals** between replies
were at most 25 µs. Dispatching approved work to a second
process can still deliver a burst of work to the main loop.

I tested handing a confirmed reply to the next turn only
when more requests were outstanding, letting the helper
check the path type first. The intervals at or below 25 µs
fell to 58. In this one trial the command took 479 ms at
p95, gaps 56 / 52 and first result 649. A zero-delay timer
on every reply with local path checks took 446, 59 / 55 and
642. The unmodified control was unusually slow at 662, 71 /
69 and 883. See `lab2/pressure-report.py` and the patches
for all 20 runs, including a separate microtask and changes
to the helper start threshold. Repeat without tracing.

Seven rotating trials each at 64 workers, medians in ms.
Control here means `907e31f`. Path checks run in the helper
for rows marked remote. Pending hands a reply to the next
turn if another search is outstanding. See
`search-timing-{ctl,disk}/{gaps,ratios,*.stats}`.

| Profile and change | Setup | Command p95 | Gap p95s | First result | Wall | Loop p99 | Stop p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Controlled, control | 87 | 588 | 58 / 59 | 788 | 952 | 10.5 | 30.8 |
| Remote | 84 | 595 | 72 / 64 | 811 | 981 | 13.6 | 35.7 |
| Remote, pending | 85 | 563 | 60 / 62 | 754 | 935 | 10.5 | 31.0 |
| Timer | 83 | 563 | 64 / 66 | 780 | 938 | 10.2 | 29.3 |
| Btrfs, control | 131 | 762 | 49 / 50 | 1,020 | 1,341 | 10.1 | 48.3 |
| Remote | 125 | 726 | 52 / 52 | 980 | 1,304 | 9.1 | 53.8 |
| Remote, pending | 129 | 716 | 48 / 51 | 996 | 1,327 | 9.9 | 51.8 |
| Timer | 123 | 713 | 52 / 56 | 988 | 1,328 | 8.4 | 52.0 |

The timer improved first result in all disk pairs but by only
1.02× (1.01–1.10). CPU for the entire process tree increased
in six of seven pairs on each profile. Full elapsed was
9.99 vs 10.00 seconds on disk and 8.94 vs 8.87 on tmpfs.
Remote with pending improved first result in four of seven
on tmpfs, 1.08× (0.72–1.26). Keep the 2.37-second disk
cell in the distribution. In that trial both journal and
artifact sync p95 reached 11 ms vs 1–2 ms in the other six
for this variant. Host CPU was 2,309 ms, within the range
of the others. The measurements don't identify the cause.

Reject these variants. Also leave the native launcher out of
the product. The best earlier version saved about 100 ms in
large launches, but some smaller runs got slower and the
helper relies on version-specific behavior of the bundled
runtime. The extra scheduling changes haven't protected the
time between requests or the total cost of the process tree.
The Linux Node path remains independent.

### Can an explicit file search avoid starting a process?

The directory workload doesn't answer this question.
`lab2/file-needle.{ts,py,sh}` times Pi's built-in definition
directly (the tool used by v0.2.2), the branch at `907e31f`
and competing scanners. It excludes session creation. After
one cold call, make 64 queries with different terms and limits
on a 40-line TypeScript file, 64 on a 4,600-line log, then
64 alternating between both with eight outstanding at a time.
Compare the entire outputs and then exercise 22 more cases,
abort, missing tools and two replacement executables.

In `screen-file-needle/` on Node 24.19 with the default PATH,
the three sets took 507 / 530 / 443 ms in Pi and 279 / 288 /
203 on the branch. Finding the needle in a decoded string and
working out line boundaries only around matches took 12 /
39 / 18. The timed hashes agreed. The additional checks caught
four mistakes.

- U+2028 and U+2029 in a line affected what Pi's line reader
  could decode from ripgrep's JSON.
- The scanner worked even when Pi should fail offline.
- Checking for an executable bypassed a replacement script.
- Reading an ELF header excluded the script but bypassed a
  different compiled program.

`lab2/bounded-needle.{py,sh}` also checks for PATH entries
before the system executable, opens a regular file of at
most 256 KiB and rechecks size and timestamps. Revert to
ripgrep on a change, ambiguous encoding or nonliteral pattern.
`screen-bounded/` stopped at a patch error. On the corrected
Node run with PATH `/usr/local/bin:/usr/bin:/bin`, byte
searches with these checks took 19 / 31 / 9 ms against 309 /
306 / 215. All checks passed. See `screen-bounded2/table`.
These are single trials on a different installation of
ripgrep. The default PATH here selects another executable
and the conservative scanner would skip every call.

#### A difference between installed Pi versions

`screen-path-{1.1.0,1.5.0,system}/table` first caught the
difference on installed native Pi 1.10.0. The discrepancy
was already present at `907e31f`. `lab2/needle-random.ts`
ran 783 cases, including generated Unicode strings, edited
files, limits, symlinks, aliases and a script or compiled
binary earlier in the path. In `needle-inputs-*/` all
matched Pi 1.1 and 1.5 on their own hosts, but **571**
differed on Pi 1.10. Embedded carriage returns and an exact
number of matches were common in these inputs.

`grep-probe-*/` compares just the branch and SDK. Pi 1.1
differed on two invalid arguments containing NUL and Pi
1.10 on 20 of 81 cases. The installed changelog and the
locally cached 1.5.2 implementation in `sdk-search/` put
the change at **1.5.1**. Newer Pi roots directory searches
at the requested path, drops leading `./` from globs,
rounds fractional limits down, removes only the line ending
and waits for one more match before reporting a cutoff.

I changed the search request to preserve those distinctions.
The helper still checks its parent after arming the death
signal. Only then may it change directories. Pi handles
invalid arguments containing NUL and pre-1.4 installations
with a ripgrep config. Check both the child and direct paths
for a search root containing spaces and for exactly one vs
two matches at a limit of one.

All 81 targeted, 783 generated and 281 additional cases
matched separately on native Pi 1.1, 1.5 and 1.10 and the
locked SDK on Node 24.19. The last set includes relative
globs on symlinked directories, non-UTF-8 filenames and
truncation across an emoji. See `grep-probe2-*/`,
`needle-fixed-*/`, `grep-wide-*/`, `lab2/updated.sh`
and `lab2/{grepprobe,grep-wide}.ts`. All ten focused tests
passed on each supported Node and `npm run check` passed
(`lab2/grep-versions-*`).

Keep ripgrep for explicit files too. The ELF check says
nothing about what a replacement executable does. The 10×
opportunity on small literal searches would depend on
recognizing a particular system installation and carrying a
second matching engine. Those tests also used the older limit
rules. Don't report the prototype's times as a delivered gain.

### Keep the result page, count the rest

`lab2/grep-wide.ts` generates a single 18.7 MB file with
100,000 matching lines. Request up to 100,001. Pi shows a
bounded page, but a complete result includes the actual total
bytes and lines, and a long line anywhere can change the
notices. The initial Node 24.19 run in `screen-bulk-output-node/`
took 356 ms in the SDK and 355 on the branch with 336 and
316 MiB peak tree RSS. The host parsed every JSON match,
kept the rows, then formatted the whole result in one turn.

`lab2/bulk-grep.{sh,py}` makes temporary copies of the code.
It times the SDK, the direct tool, streaming rows to the
formatter, reusing the last displayed path, changing the
line-ending check, and yielding after fixed amounts of input
or a number of matches. The byte counter can skip building
a string once the first overflowing row is retained.

In `screen-bulk-stream-system/`, formatting on receipt alone
left a 211 ms gap between ticks on native Pi 1.10. Pausing
the pipe every 128 KiB and resuming on the next turn brought
that to 4.6 ms. In seven rotations in `bulk-output-pairs-*/`,
that pause took the median longest interval from 169 ms in
the SDK to 7 on Pi 1.10 and from 80 to 9 on Node. Node
peak RSS fell from 321 to 218 MiB. Full elapsed on Pi 1.10
was 568 vs 571 ms.

`screen-bulk-reader-*/` and `bulk-reader-pairs-*/` test
pausing the line reader itself. A pause every 512 matches
avoids a separate listener to count pipe bytes. In seven
rotations on Node the tool call alone took 293 ms in the
SDK, 297 on `1974615`, 244 with the new line-ending check
and the pause, 238 also reusing the last display path, and
224 also counting bytes without building hidden rows.
All variants matched the SDK hash and all children exited.

#### Candidate on a large file

`bulk-candidate-{1.1.0,1.5.0,system,node}/` repeats nine
rotations on the default PATH. Use the sources and runner
in `bulk-candidate-scripts/` with each directory's
`grep-wide.ts`. The `direct` column here is the new code,
`prior` reverses it to `1974615` and `sdk` calls the Pi
tool used in v0.2.2. Compare identical inputs and hashes on
the same host. Identical generated files can be reconstructed
from the fixture, see `lab2/clean-bulk.py`. Results are
medians ± population SD in ms. Ratios are the medians and
ranges of the nine paired ratios from each host's SDK to
the candidate. Every call returned the exact output, with
all 100,000 lines accounted for.

| Host | SDK tool | Candidate tool | Paired | Longest 2 ms timer interval | Paired |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pi 1.1 | 281 ± 14 | 207 ± 13 | 1.35× (1.26–1.55) | 84 → 13 | 6.41× (4.73–12.12) |
| Pi 1.5 | 211 ± 5 | 165 ± 6 | 1.29× (1.23–1.37) | 51 → 9 | 5.86× (4.85–12.00) |
| Pi 1.10 | 212 ± 7 | 176 ± 5 | 1.20× (1.09–1.25) | 204 → 10 | 18.81× (14.88–43.61) |
| Node 24.19 | 317 ± 14 | 233 ± 15 | 1.35× (1.25–1.47) | 76 → 11 | 6.77× (3.70–10.54) |

The timer interval measures how long a callback waited, not
a visible frame or input delivery. The tool timer excludes
host startup, file creation and shutdown. The resource report
includes them all, through exit. Medians, same pairs.

| Host | Elapsed ms | CPU ms | Peak sampled tree MiB | Descriptors |
| --- | ---: | ---: | ---: | ---: |
| Pi 1.1 | 728 → 686 | 1,113 → 1,169 | 401 → 241 | 23 → 20 |
| Pi 1.5 | 560 → 559 | 857 → 961 | 176 → 196 | 16 → 14 |
| Pi 1.10 | 590 → 604 | 896 → 1,039 | 182 → 195 | 16 → 14 |
| Node 24.19 | 808 → 731 | 1,262 → 1,103 | 324 → 222 | 27 → 27 |

The recent native executables used more peak tree memory.
The median OS high-water mark for a single process went
175 → 172 MiB on Pi 1.5 and 163 → 171 on Pi 1.10.
Their full CPU ratios were 1.05× (0.81–1.10) and 1.00×
(0.83–1.14). Don't infer a native CPU or memory improvement.
Node's elapsed, CPU and peak tree memory improved in all
nine pairs. See `table`, `stats`, `measurements.json` and
`lab2/bulk-{summary,stats}.py`. There were no survivors.

#### Can a yielding search stop?

`stream-cancel1-*/` aborts seven individual searches and
another eight together, six rounds on each host. Node also
stops through the worker search scope. Each process finishes
with a successful 100,000-line query. Every cancelled query
reported abort and no child survived the host. The 281 cases
in `wide-candidate-*/` still matched. See `lab2/grep-stop.ts`
and `lab2/cancelled-grep`.

`stream-life-*/` repeats 60 rounds, collecting twice between
rounds. Of 3,600 interrupted queries, none failed an abort
or stop check. These diagnostics retain the timing samples.
Medians in the first and last ten rounds in MiB. Timer p95
is lateness relative to the scheduled abort. Drain p95 starts
when the abort actually fired. See `lab2/grep-life.ts`,
`lab2/grep-life-stats.py` and `lab2/stream-life-stats`.

| Host | Collected heap | RSS | Open descriptors after warmup | Timer p95 ms | Drain p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pi 1.1 | 36.1 → 22.9 | 204 → 193 | 13 | 11.6 | 15.6 |
| Pi 1.5 | 28.0 → 28.3 | 138 → 138 | 7 | 9.4 | 12.0 |
| Pi 1.10 | 28.6 → 28.8 | 134 → 149 | 7 | 10.3 | 13.4 |
| Node 24.19 | 36.7 → 31.7 | 195 → 269 | 21 | 25.8 | 13.8 |

Node's RSS was 268, 269 and 269 MiB in the final three
groups. External memory stayed at 9.5 MiB. The one
additional descriptor points to `/dev/null`. On all three
Node versions, launching `/usr/bin/true` with those same
stdio settings also opened one such descriptor on the
first spawn and none over the next 19. The Piñata probe
reported no active resources when idle. See
`lab2/{process-descriptors.mjs,descriptor-result,process-idle.mjs,descriptor-idle}`.
The shorter probes counted the directory descriptor during
inspection. The long run checks each link after closing
the directory.

#### Do small searches pay for counting the tail?

`bulk-reverse-ctl/` alternates seven pairs at 32 and 64
against `1974615` on the controlled profile. These calls
request 20 matches. At 32 the first result took 443 →
449 ms and wall 497 → 512. Paired ratios were 0.99×
(0.80–1.17) and 0.98× (0.81–1.15). At 64 they were
1.09× (0.94–1.16) and 1.11× (0.91–1.15). The full run
took 11.98 → 11.99 seconds, 0.99× paired. No clear gain.

`lab2/search-format.{ts,py,sh}` isolates the formatter
on 128 replies of 20 matches each, checking equality.
After eight warmups, 64 rotations took a median 1.35 →
1.61 ms on Pi 1.5, 1.96 → 2.18 on Pi 1.10 and 3.50 →
4.11 on Node. Too small to explain the variation. The
final small-reply path lets Pi count the full page as
before, at 1.39, 2.03 and 3.53 ms respectively. See
`lab2/format-grep-results` and `grep-format-*/`.

For searches over 1,000 matches, keep the per-call
formatter in the calling process, where that limit already
selected direct execution. Stop still waits for the same
process. New tests abort on a scheduled reader yield and
check truncated lines found only past the page. All
313 cases including newlines in filenames matched on
each of four hosts, all 52 focused tests passed on each
Node and `npm run check` passed (`wide-small-*/`,
`lab2/grep-stream-full-*`, `lab2/grep-small-check`).

A second comparison with `1974615` varied sharply.
`bulk-small-ctl/` has nine fresh pairs. At 32 workers
the paired command ratio was 0.83× (0.74–1.46), with
only two wins. First result and wall were 0.90× and
0.89×. Even the very first provider call, before the
first tool could run, was 0.90×. At 64 those four
ratios were 0.96×, 0.95×, 0.95× and 0.94×. Combined
elapsed was 11.97 → 12.10 s, 0.98× paired.

To estimate variation with unchanged code I kept two
copies of the control and rotated all three 12 times
at 32. See `bulk-placebo-ctl/placebo`, the inputs and
`lab2/{third-arm,stream-reversal2}.py`. Medians in ms
and the median of paired control / candidate ratios.
Intervals in the file resample whole pairs 5,000 times.

| Metric | Control | Same code | Stream | Paired ratios |
| --- | ---: | ---: | ---: | ---: |
| First request | 63.6 | 64.4 | 66.0 | 0.95 / 0.98 |
| Command p95 | 261 | 261 | 289 | 1.05 / 0.97 |
| Setup p50 | 47.3 | 51.3 | 60.1 | 0.98 / 1.04 |
| First result | 433 | 432 | 438 | 1.00 / 1.02 |
| Wall | 488 | 490 | 501 | 1.01 / 1.02 |
| CPU | 893 | 895 | 927 | 1.00 / 1.01 |
| Whole invocation | 8,280 | 8,259 | 8,361 | 0.99 / 0.99 |

Even the two unchanged arms disagreed on the first
request gap p95 (77 vs 69 ms, paired 1.10×, interval
1.02–1.19). This rules out a confident attribution to
formatting. The higher setup and CPU still warrant a
check with separate code for ordinary replies.

#### Stop consuming data after cancellation

A kill signal can still leave buffered matches. A check
on each line helps, but the decoder keeps splitting the
rest of the pipe. Compare discarding that buffer with
closing the line reader and draining stdout as raw bytes.
In both cases the caller still waits for the process
to close. No change to the normal match limit.

`abort-search-screen-*/` tests eight designs including
a check of the child flag alone and closing stderr too.
`abort-search-pairs-*/{table,pairs}` repeats the three
finalists in nine fresh rotations per host, 90 aborts
and one successful 100,000-match query per process. In
this comparison the control already streams large replies.
All 7,290 cancellation checks passed. No leftover process
or added listener. The one-time Node descriptor remained.
See `lab2/{grep-dispose.sh,stop-alternatives.py,stop-compare.py,rotated-arm.py}`.

| Host | Abort to close p95, ms | Drain raw | Discard | Paired discard speedup (range) | Abort timer p95, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Node 24 | 11.75 | 6.44 | 4.12 | 2.85× (1.82–3.86) | 19.0 → 19.7 |
| Pi 1.5 | 10.32 | 6.84 | 6.48 | 1.51× (1.12–1.85) | 7.5 → 5.1 |
| Pi 1.10 | 9.13 | 6.73 | 6.55 | 1.42× (1.01–1.54) | 6.7 → 5.3 |

Keep the discard. All 27 p95 comparisons improved. Full
elapsed in ms went 1,742 → 1,694, 1,491 → 1,483 and
1,520 → 1,497. Process tree CPU went 2,278 → 2,204,
2,472 → 2,527 and 2,525 → 2,540 ms. RSS went 265 → 219,
258 → 258 and 272 → 269 MiB. Budget a small CPU cost
on native Pi. Timing starts with the actual abort for
the close column. The timer column measures the delay
before that signal could fire. A regression test stops
in the first match callback and checks for any later
delivery, once by abort and once with a formatter error.

`bulk-narrow-ctl/` repeats the ordinary 32-worker workload
after this change. Nine fresh rotations of `1974615`,
the shared formatter and a separate map for small results.
See `lab2/stream-reversal3.py` and the two patches.

| Metric, ms | Prior | Shared | Separate |
| --- | ---: | ---: | ---: |
| Setup p50 | 44.9 | 43.1 | 42.4 |
| Command p95 | 256 | 254 | 253 |
| Gap p95s | 70 / 67 | 73 / 71 | 77 / 71 |
| First result | 425 | 416 | 416 |
| Wall | 482 | 471 | 469 |
| Loop p99 | 11.3 | 14.3 | 15.3 |
| Stop p95 | 16.3 | 16.8 | 18.0 |
| CPU | 886 | 869 | 871 |
| Through exit | 8,213 | 8,207 | 8,193 |

Keep one formatter. First result improved in eight pairs
at 1.02× (0.95–1.11), wall in six at 1.01× (0.95–1.11).
The second gap and loop p99 each got worse in six,
at 0.93× and 0.73×. With the separate map, first
result improved in four pairs, loop still got worse in
six and the first gap in seven. No ordinary launch gain
claimed. Recheck both gaps on the release comparison.

#### Repeat the 100,000-match probe with cancellation support

`bulk-final-*/{table,stats,measurements.json}` runs the same
three-way test with the final reader and handler. Nine fresh
rotations against the SDK path used by v0.2.2 and `1974615`.
Every host and arm returned the same reply digest. The
ordinary 313-case oracle also matched in all four
`wide-last-*/` runs. Tool times in ms are medians ± SD.
The timer column compares the maximum interval between
callbacks in each trial.

| Host | SDK | Candidate | Paired tool ratio | Timer ms | Paired timer ratio (range) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pi 1.1 | 267 ± 8 | 190 ± 9 | 1.41× | 78 → 11 | 8.43× (4.60–20.90) |
| Pi 1.5 | 207 ± 6 | 159 ± 6 | 1.29× | 48 → 9 | 5.28× (4.17–9.92) |
| Pi 1.10 | 173 ± 6 | 157 ± 5 | 1.12× | 167 → 8 | 20.22× (11.59–38.17) |
| Node 24.19 | 294 ± 8 | 220 ± 9 | 1.34× | 67 → 11 | 6.12× (4.50–9.51) |

| Host | Elapsed ms | CPU ms | Peak sampled tree MiB | Descriptors |
| --- | ---: | ---: | ---: | ---: |
| Pi 1.1 | 674 → 650 | 1,037 → 1,099 | 404 → 244 | 23 → 20 |
| Pi 1.5 | 530 → 519 | 809 → 910 | 180 → 194 | 16 → 14 |
| Pi 1.10 | 492 → 516 | 755 → 894 | 185 → 188 | 16 → 14 |
| Node 24.19 | 757 → 666 | 1,162 → 1,004 | 319 → 219 | 27 → 27 |

Across the four hosts, all 36 pairs improved both tool
latency and maximum timer interval. Through exit, native
Pi 1.10 showed a higher median and a paired elapsed ratio
of 1.02× (0.91–1.14), with six wins. CPU had only four wins.
Only Node improved elapsed and CPU in all nine pairs.

`npm run check` and 53 focused tests passed on each of
Node 22.19, 24.19 and 26.14. See
`lab2/{grep-stop-complete-check,grep-check-final-*}`.
`lab2/clean-bulk.py` verified and removed 321 redundant
18.7 MB inputs from the completed comparisons. Each
`identical-inputs.txt` records the paths and hashes.

#### Can cancellation get lost inside spawn?

Yes. Node's synchronous child process diagnostic fires
inside `spawn`. An abort in that callback sets the signal
after the first check but before the child has an abort
listener. Before the fix the caller reported an abort
only after the test child exited on its own. A real search
could stay active much longer. Install the close listener,
check the signal again and kill immediately if it changed.
The regression test asserts the exit signal and listener
cleanup, without a timing threshold.

`lab2/abort-spawn.mjs` uses a 450 ms sleeper in place of
the search. Node 22.19, 24.19 and 26.14 went from 459, 461,
456 ms and natural exit to 7, 6, 8 ms and confirmed SIGKILL
in one deterministic check each. See
`lab2/abort-spawn-{prior,checked}.log`. The timing tables
above precede this listener-order fix.

After this change, all 54 focused tests passed on all
three versions. Each of the four hosts repeated the
313-case comparison and 90 cancellations with another
successful whole search. No mismatches, leaked listeners
or surviving processes. See `lab2/{search-edge.sh,grep-cancel-final*,grep-abort-inside-check}`
and `grep-cancel-final-{oracle,cancel}-*/`. The check
still reports the existing five workspace lint warnings.

### A worker for each open store

The first bridge handed individual filesystem calls to a
worker and sometimes blocked to wait for them. Now try a
whole publication group or journal turn in one message.
Keep the order in the store. Don't poll, block on atomics,
move Pi into the worker, transfer credentials or import the
worker's extensions. Start a thread with an empty environment
when opening the store, and join it before closing the journal.
Count both warmup and idle workloads. Charge every fault
hook a round trip back to the host before the next step.
See `lab2/{turns.py,turn-host.mjs,turn-storage.mjs,turns-report.py}`.

`screen-turn-worker/{gaps,actor}` runs the official launch
workload at 64 on Pi 1.5, Node 24.19 and tmpfs from `1974615`.
One trial each. Times in ms. The idle arm starts the thread,
checks ownership and joins, but never delegates any further
work. The full version keeps manifests in the existing store.

| Delegated operations | Setup | Command p95 | Gap p95s | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 127 | 857 | 66 / 70 | 1,124 | 1,359 |
| Idle | 122 | 737 | 73 / 70 | 974 | 1,179 |
| Verify new files | 130 | 835 | 95 / 84 | 1,071 | 1,299 |
| Reference metadata | 108 | 730 | 73 / 74 | 994 | 1,196 |
| Append | 129 | 839 | 78 / 69 | 1,107 | 1,357 |
| Publish | 92 | 600 | 53 / 55 | 767 | 932 |
| Publish, reference metadata, append | 89 | 622 | 61 / 56 | 812 | 968 |

The last arm made 8,918 hook round trips on the measured run.
It took 13 ms to start and 3 to stop. These checks simplify
error handling, assume local file semantics and compare owner
bytes exactly. They aren't a portable replacement for the
storage port. The slow control also suggests a host effect.

`turn-ctl/{actor,gaps,ratios,*.stats}` rotates the most
promising arms and the idle control eight times. Here
the apparent gain disappeared.

| Delegated operations | First request | Setup | Command p95 | Gap p95s | First result | Wall | CPU | Loop p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| None | 74 | 84 | 547 | 58 / 60 | 726 | 889 | 1,539 | 10.3 |
| Idle | 72 | 84 | 539 | 60 / 62 | 715 | 863 | 1,517 | 9.4 |
| Publish | 89 | 83 | 538 | 65 / 67 | 746 | 920 | 1,614 | 9.4 |
| Publish, reference metadata, append | 94 | 91 | 596 | 61 / 58 | 778 | 937 | 1,642 | 10.3 |

Publishing alone delayed the first request in seven pairs,
first result in five and wall in six. The full variant lost
all eight on first request, setup and CPU. First result had
a paired ratio of 0.94× (0.88–1.03) with one win. Full
elapsed went 8.71 → 8.83 s, CPU 6.61 → 6.78 s and sampled
peak RSS 715 → 721 MiB. The thread started in 12.6 ms and
joined in 3.3. No subprocesses remained.

#### How much do the callback handoffs explain?

`lab2/{turn-team.sh,team-tail.ts,turn-team-report.py,rotated-arm.py}`
uses the workload and fixture from `bench/engine.ts` with a
separate entry point. Warm up, run one 64-worker team, close
and verify the journal by independent replay. Time the first
result, close and verification separately. Check all requests,
notifications, pending leases and errors. In addition to the
standard observer, test the normal store path with the optional
fault callback absent. The latter groups writes as in an ordinary
host. No gate uses these numbers. Elapsed includes verification
and exit but omits the separate idle workload and baseline
accounting in the standard benchmark.

Nine fresh rotations in `turn-noprobe/{actor,table,vsprior,vsprior+hooks}`.
Medians in ms. The timer here reports the p99 interval between
3 ms callbacks. Readiness, timer and warmup differ from the
standard benchmark. Compare only like rows.

| Store | Hooks | Setup p50 | Command p95 | Gap p95s | First result | Wall | Timer p99 | CPU |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | Yes | 88 | 552 | 58 / 58 | 752 | 907 | 14 | 1,556 |
| Full thread | Yes | 93 | 590 | 61 / 59 | 780 | 941 | 15 | 1,614 |
| Original | No | 82 | 527 | 61 / 63 | 706 | 843 | 17 | 1,473 |
| Idle thread | No | 80 | 517 | 65 / 63 | 686 | 853 | 17 | 1,490 |
| Publish only | No | 76 | 534 | 72 / 75 | 724 | 874 | 18 | 1,549 |
| Full thread | No | 62 | 495 | 106 / 100 | 718 | 851 | 23 | 1,518 |

Without hooks, the full thread spent 76 vs 267 ms
waiting on append operations. That also includes the
effect of batching adjacent writes. It improved setup in
eight pairs, 1.28× (0.99–1.49), while losing **all nine**
on timer p99 and both gaps. The first request went
67 → 78 ms. Full elapsed went 1,628 → 1,649 ms, sampled
tree RSS 328 → 330 MiB and peak descriptor counts 49 → 75.
Setup remained over 40 and first settlement showed no
gain. Reject this architecture.

### When a project actually has instructions

The standard shared-checkout fixture has no selected instruction
files. Use a separate team launch with three files of about 2 KB
each. The inputs live in the global agent directory, an ancestor
of the repository and the repository itself. The first check
replays the journal and compares every saved file to its source.
Require a single consistent snapshot, 128 references and all
64 distinct assignments citing it in their settlement records.
The snapshot records the absolute paths in each trial directory.
Keep the normal benchmark untouched.

`screen-ctx-real/table` compares the original path in `1974615`
with three alternatives and combinations. `twin` joins equal
bytes only in the group still accepting calls. `scan` batches
pending scans by owner, global directory and cwd inside a single
shared backend, ending registration before the first stat.
`turn` waits until the next event loop turn to close that group.
`proof` uses the corrected post-publication check on the snapshot
itself. `allFiles` also checks each individual publication. In
`screen-ctx-wave/table`, `whole` includes the SDK's context
loader, returning separate copies. `middle` also groups reads
between discovery and publication. `parallel` publishes selected
files together, waiting for all of them before the final scan.
See `lab2/instruction-{rate,wave}.py`.

| 64 workers, one each, ms | Setup p50 | Command p95 | Gap p95s | First result | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control, first screen | 139 | 537 | 58 / 50 | 720 | 875 |
| Scan, turn and twin | 112 | 467 | 59 / 62 | 668 | 830 |
| Proof for all files plus scan | 67 | 473 | 74 / 64 | 692 | 828 |
| Control, second screen | 126 | 514 | 50 / 56 | 722 | 879 |
| Parallel | 93 | 504 | 64 / 62 | 706 | 847 |
| Whole, middle, turn, twin and parallel | 87 | 493 | 70 / 63 | 669 | 832 |
| Whole, middle, turn, twin and proof for all files | 66 | 520 | 67 / 74 | 694 | 840 |

All snapshots matched. The first control in each screen paid a
cold startup penalty before the measured launch. Later calls
still slowed as the setup queue shortened. Probe deeper paths
and check the prompts independently. Keep worktrees separate.

#### Check every provider call against ten files

Add seven ancestor directories, one file each, for ten
selected files and 70 candidates. In `lab2/checked-depth.py`
the scripted provider also asserts that every heading is
present exactly once and in the order Pi loads it. Keep the
journal, receipt and byte checks. These are separate from
the official workload. `screen-ctx-deep/table` includes a
focus on the file versions. Checking every file with the
combined scan brought setup to 79 ms, but gap p95s to 102
and 109. Nine rotations without that check follow.
See `depth-rotation/{table,vsprior}`. Times in ms.

| 64 workers | First | Setup | Command p95 | Gap p95s | First result | Wall | Timer p99 | CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Prior | 115 | 252 | 618 | 59 / 58 | 823 | 974 | 14.0 | 1,694 |
| Twin | 106 | 232 | 588 | 70 / 71 | 793 | 938 | 16.4 | 1,659 |
| Parallel | 71 | 107 | 576 | 64 / 61 | 782 | 942 | 18.5 | 1,647 |
| Both | 69 | 101 | 575 | 65 / 63 | 777 | 946 | 17.2 | 1,653 |
| Both and shared scans plus middle reads | 65 | 98 | 570 | 66 / 67 | 764 | 933 | 15.7 | 1,607 |
| Whole scan, next turn, twin | 101 | 226 | 531 | 66 / 65 | 745 | 902 | 16.8 | 1,542 |

Parallel alone improved setup 2.34× (2.09–2.59) and
first result 1.04× (1.01–1.11) in all nine pairs. But
the first gap and timer p99 worsened in eight. The last
row improved command 1.15× (1.11–1.28) and first result
1.11× (1.06–1.16), while losing all nine on the first gap.
For the shared scan plus middle reads and both changes
the full elapsed went 1,815 → 1,686 ms, CPU 4,086 → 3,723
and sampled peak 370 → 365 MiB. Timer p99 still lost seven
pairs. Test smaller groups with separate read and put phases.

`screen-ctx-stage/table` checks every selected file in a group
before submitting that group's puts together. The script in
`lab3/context-put.py` keeps the final checks after all puts.
In one 64-worker trial with ten files each, the control took
232 ms setup, 64 / 60 ms gaps and 817 to first result.
Groups of two took 174, 60 / 61 and 820. Four gave 122,
61 / 58 and 780. Six gave 138, 62 / 63 and 856.
Putting all ten together gave 101, 68 / 73 and 815.
Using the loader output if its UTF-8 digest matched
avoided a second file read, but took 121, 64 / 63 and
829. That would remove a chance to detect a concurrent
edit. Keep the check. Repeat the simpler groupings.

`ctx-stage-repeated/{table,vsprior}` has nine fresh
rotations of the unmodified control and four file
group sizes with paired speedup ranges in the latter
file. Times in ms.

| Files at once | Setup | Command p95 | Gap p95s | First result | Wall | Timer p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| One at a time | 248 | 601 | 58 / 59 | 817 | 970 | 14.8 |
| 3 | 162 | 598 | 62 / 60 | 804 | 959 | 14.5 |
| 4 | 141 | 618 | 61 / 57 | 792 | 954 | 15.6 |
| 5 | 120 | 592 | 64 / 64 | 791 | 945 | 16.1 |
| 8 | 125 | 590 | 66 / 62 | 796 | 952 | 17.7 |

Four improved setup in nine pairs (1.84×, 1.56–1.98),
first result in five (1.03×, 0.94–1.15) and wall in
five (1.02×, 0.96–1.14). It lost six on timer p99.
Five and eight each lost seven or more on both gaps.
All four comparisons verified every instruction file.
Keep sequential reads and puts. Each change would allow
another read while the previous file was still being
published. The lower setup numbers alone aren't worth it.

### Measure the first real tool from the provider

Earlier reattachment probes timed the first callback by reading
the file's modification time. Two callbacks can update that file
before the parent notices the first one. The new standalone probe
records a millisecond timestamp at each provider entry, measured
from immediately before calling the process backend. The first
reply requests a file read. The second request must include its
value. Keep the provider pending after that. Send, retry and
checkpoint six inputs, handing off to a new owner and recovering
the supervisor halfway through. Check source ordinals, command
counts and confirmed cancellation. Use the existing 500 ms pause
and an 800 ms idle window. Wall includes both windows, fixture
creation, caller startup and process exit.

`lab3/{process-path.sh,process-path.py,process-evidence.py}`
uses the existing fixture and `lab/{idle-setup.py,idle-stats.py}`.
The guardian always runs Node and requires authorization before
the worker starts. Vary the worker itself. Use a disposable
checkout with no user files. All providers are scripted.
`process-boundary/` has one marked pair on Node 24.19. With
Node, supervisor authorization took 169 ms, imports completed
at 772, refresh at 827, model choice at 848 and provider call
at 856. On the second process those points were 127, 682, 740,
758 and 765. Swapping only the payload executable to Bun 1.4.5
with installs and env-file loading disabled and an explicit
empty configuration took 743 and 500 to first call. Cancellation
went up by 58 and 66 ms. These marks use the runtime's default
transpiler cache. Isolate it for comparisons.

`process-native-host/` instead starts one offline native Pi
extension process for the payload with an empty outer Pi home.
This has no normal extension list, MCP, local skills, session
persistence, templates, themes or context files of its own.
The supervised worker inside still uses its manifest and full
capture. All four handoffs and cancellation checks completed.
Across the first and second processes, Pi 1.5 took 1,282
and 1,188 ms to first call. Pi 1.10 took 1,308 and 1,198.
The corresponding through-exit times were 3.18 and 3.27 s
and 3.14 and 2.93 s. Idle tree CPU was 23–29 ms against
14–15 ms on the Node run. One sample per setting, enough
to stop pursuing this second host.

`proc-runtime-pairs/{table,summary,evidence-*/pairs}` rotates
v0.2.2, `2deaabb` and that commit with a Bun payload. Nine
trials each, each with separate empty Node and Bun transpiler
caches, then a fresh process reusing that pair of caches. The
OS file cache may be warm. Node 24.19, Btrfs, local checkout
rather than staged packages.

| Node from source | First | Paired range | Second with proof | Reattach | Cancel | CPU | Through exit |
|---|---:|---:|---:|---:|---:|---:|---:|
| Cold | 869 → 867 | 1.006× (0.96–1.07) | 876 → 873 | 6.4 → 7.1 | 195 → 201 | 1,890 → 1,833 | 2,685 → 2,681 |
| Warm | 785 → 774 | 1.015× (0.97–1.06) | 791 → 780 | 6.5 → 6.4 | 201 → 205 | 1,530 → 1,479 | 2,505 → 2,500 |

First call standard deviations were 15 and 10 ms cold, 17 and
13 warm. Median time at idle used 14–15 ms of family CPU,
three processes and 81 descriptors either way. Warm peak RSS
was 356 MiB either way. Cold peak was 412 and 414 MiB. Small
gains at best. The Bun arm reached the first call at 690 and
507 ms. Confirmed cancellation moved to 259 and 263.

### Count the worker even when the guardian doesn't reap it

The apparent 567 ms warm CPU cost for the Bun arm was
impossible. Summing sampled thread execution showed more
than a second of work. `lab3/trace-usage.py` and
`proc-usage-screen/` compare the samples and test an explicit
exit after closing the signal poller. That didn't fix it.

Run ten more alternating pairs against `2deaabb`. Have the
outside observer collect any orphaned payloads after the host
exits, checking exit status and accounting for their CPU.
Use Linux subreaper mode in this observer only. No signals,
timeout or status changes in the guardian or host.
`lab3/{collect-cpu.py,reap-report.py}` and
`proc-runtime-accounted/{trace,*-usage/pairs,*.resources.json}`
record both counts.

| Node → Bun payload | First | With proof | Cancel | CPU including orphans | Through last wait | Paired elapsed |
|---|---:|---:|---:|---:|---:|---:|
| Cold | 872 → 702 | 878 → 709 | 202 → 260 | 1,838 → 1,768 | 2,685 → 2,572 | 1.045× |
| Warm | 786 → 516 | 792 → 524 | 202 → 266 | 1,507 → 1,351 | 2,514 → 2,312 | 1.091× |

Warm CPU ratio was 1.12× (1.06–1.14) with the worker included.
Peak sampled RSS fell from 357 to 313 MiB. The reply file
arrived about 27 ms after cancellation on both. From there to
the armed proof took 133 vs 187 ms. Cleanup added another 27
vs 35. In all 20 Node runs the guardian reported drained
output and the observer adopted nobody. In all 20 Bun runs
the guardian didn't confirm output drain, the observer reaped
one process killed by signal 9 and cancellation was slower.
All runs ended with stopped proof and no sampled survivors.
Reject the additional runtime, despite the lower startup cost.

### Which imports account for half a second?

`lab3/{load-profile.sh,load-trace.mjs,load-groups.py}`
records a CPU profile, the time spent in the next resolver
and loader, resolved URLs and their parents. These are
diagnostics in separate Node processes. The tracing hooks,
synchronous loader and 200 μs profiler affect the times.
Counts include builtins. See `load-trace-first/groups`.

| Entry | URLs | Resolve calls | Resolve ms cold | Load ms cold | Total cold | Warm |
|---|---:|---:|---:|---:|---:|---:|
| Guardian contracts | 101 | 232 | 15 | 6 | 107 | 58 |
| Headless main | 178 | 579 | 28 | 6 | 169 | 91 |
| Root | 214 | 880 | 38 | 7 | 212 | 110 |
| Pi AI | 76 | 116 | 10 | 8 | 34 | 26 |
| Pi coding agent | 1,560 | 5,021 | 145 | 48 | 557 | 411 |
| Worker backend with Pi | 1,714 | 5,556 | 157 | 46 | 667 | 487 |

TypeBox alone used 668 modules, 2,330 resolves and 64 ms
in the resolver and loader. This excludes linking, compilation
and evaluation. In the warm Pi run all resolves still took
135 ms. Almost all guardian modules were from Zod.

`lab3/build-peer.sh` uses Bun's bundler in a disposable tree
to combine entries into shared chunks for Node. Redirect just
the corresponding resolved entry URLs. Use the installed
versions, with a separate build for all nine TypeBox entries,
the three frequently used entries, Zod, Pi coding agent with
external peers, and the four Pi roots with dependencies.
`build-modules/` broke a re-export and `build-modules2/`
incorrectly expected a default locale export. All five builds
in `build-modules3/` preserved exported names. The full
TypeBox set cost 32 ms elapsed, 106 CPU, 81 MiB peak RSS and
631 kB on disk. The four Pi roots cost 158 ms, 879 CPU, 349
MiB peak and 12.9 MB. The cost is separate from worker times.
`process-layout/` has one cold and warm run per combination.
All ran the read through cleanup. The three TypeBox entries
alone took 750 and 677 ms to first request vs 876 and 791
with the installed layout. Combining Zod and the full TypeBox
set took 785 and 696. The coding agent alone took 796 and 739.

`process-layout-repeat/{table,trace,*-usage/pairs}` has eight
rotations with the external observer. Same `2deaabb` source on
both sides. Each cell shows cold then warm. CPU includes all
children. Elapsed includes the final observer check.

| Arm | First | Paired first | With proof | CPU | Peak MiB | Through exit |
|---|---:|---:|---:|---:|---:|---:|
| Installed modules | 873 / 765 | 1 | 880 / 771 | 1,841 / 1,466 | 414 / 356 | 2,687 / 2,501 |
| Bundle guardian Zod | 858 / 754 | 1.03 / 1.01 | 865 / 761 | 1,815 / 1,458 | 414 / 354 | 2,673 / 2,482 |
| Bundle TypeBox | 775 / 670 | 1.12 / 1.13 | 780 / 676 | 1,719 / 1,357 | 403 / 345 | 2,590 / 2,402 |
| Bundle Pi and dependencies | 611 / 441 | 1.44 / 1.74 | 617 / 447 | 1,499 / 1,032 | 408 / 318 | 2,429 / 2,178 |

Warm Pi ratios ranged from 1.51 to 1.81 with a standard
deviation of 0.09. Warm TypeBox ranged from 1.02 to 1.17.
One cold TypeBox run took 922 ms. Median warm cancellation
took 201, 206, 202 and 209 ms. All had 81 descriptors and
three processes at idle.

`lab3/peer-identity.mjs` and `build-modules3/*.ident`
show why matching exports and even a complete worker lifecycle
can mislead. Both Pi bundles report Piñata's version and
package directory as Pi's. The four-root build also splits
faux provider, model and event identities from the published
subpaths. The partial TypeBox build splits the types and
format registry. Both the compiled validator and value check
**accept invalid input** for a newly registered format. The
Zod build has two instances of the same locale. The nine-entry
TypeBox build passed this probe. It would still need a build
for the installed peer graph or a new runtime bundler, exact
invalidation and reliable redirection before extensions load.
The 4% elapsed gain doesn't justify it. Ship none of these.

### Can the loader reuse the requested URL?

`lab3/import-probe.{mjs,py,sh}` keeps the peers on disk,
compares exported names and charges startup through exit.
See `import-basics/table` and the eight rotations in
`import-sdk-turn/{table,cold/pairs,warm/pairs}`. Cold SDK
import through exit took 594 ms on Node 24.19. A synchronous
pass-through hook took 610, requiring the resolved ES module
first took 603 and a table of normalized source URLs took
577. Warm times were 403, 418, 399 and 381. That last arm
skipped 2,582 of 5,021 calls in the resolver. Warm paired
speedup was 1.08× (1.03–1.15), family CPU fell from 523 to
497 ms and peak RSS rose from 143 to 144 MiB.

`process-hook-screen/` compared loading the SDK first,
requiring it first, skipping the host cache flush, overlapping
runtime creation and loadout, a pass-through hook and the URL
table. Only the last improved both the cold and warm first call.
`process-url-pairs/` repeated just that arm eight times against
`2deaabb`. Cache only identical resolved source URLs for relative
ES imports and drop the table when the static graph finishes.
The first request took 920 → 871 ms cold, paired 1.07×
(1.01–1.12), and 792 → 764 warm, 1.05× (0.84–1.17). The
median paired gain through exit was 2% cold and 1% warm.

Reject it. A loader can choose different files for the same
relative import in two files in one directory. In
`import-config/`, a configured second import silently became
the default even with the identity check on the first result.
The compatibility probe in `lab3/module-conditions.mjs` passes
with standard resolution and fails with the optimization.

### Final source check

The first full run at `2deaabb` failed the import graph test.
I had imported the structural comparator directly from Node
in core. `cc0350f` puts receipt equality with the contract.
The core sees only the receipt comparison and keeps the same
canonical digest fallback. No test or boundary rule changed.

I edited those files while that first suite was still running.
A recovery child loaded the old contract and the new consumer
and failed to start. The stack is in `ship-v2-verify/test.log`.
The isolated reconciliation test and all 53 contracts and
lifecycle checks passed on Node 22.19, 24.19 and 26.14 with
the finished change. See `lab2/{receipt-boundary,storage-fence}-*`.
Treat only a full repeat on stable source as release evidence.

## Final verification

I initially applied the one-hour launch limit to the whole study
and froze the source at `cc0350f` for
verification. The clean comparison trees are `before/` for
`d5175bc` and `verify-cc0350f/` for this branch. Both use
the same locked dependencies. The first study, its original
archives and the unmerged coordinator branch are unchanged.

### Behavior and recovery

- `ship-v2-main/` passed `npm run check`, the public API and
  generated reference checks, the CLI smoke and `npm test` on
  Linux with Node 24.19. The four suites passed 777, 13, 91 and
  78 tests. Seven Windows cases skipped. The last two suites
  discovered 89 application and 76 rollback fault boundaries.
- The local tarball installed and ran 40 commands across five
  assignments. Native Pi 1.5 completed the scripted smoke and
  the native backend smoke. The PTY kept the worker and parent
  drafts through three visits and three disposals. It exercised
  120, 60 and 30 columns with three palettes. See
  `ship-v2-main/{package,pi,native-backend,pty}.log` and
  `ship-v2-verify/{viewer,coordinator-tools,fleet-navigation}.log`.
- The first attempt to regenerate the original differential
  fixture from v0.2.2 introduced a duplicate import on **both**
  sides. See `ship-v2-cross/`. I used the original study's
  frozen `ship-cross/cross.ts` instead and checked that the
  comparison program was identical. The 43 paired cases cover
  graphs, interruption, fan-out, nested and ordered assignments
  and injected storage failures. All 43 matched. In
  `many-723-8` the global interleaving differed. The lane
  checks, selection order and results matched. See
  `ship-v2-frozen/{cross-frozen.sh,diff.txt,stores.tar.gz}`.
  These were correctness checks under load. Ignore their timing.

### Unchanged performance gates

`ship-v2-main/` passed `npm run bench` and the advisory
engine, process and UX wrappers. Its source tree had only
this study document modified. I repeated all four wrappers
on a clean checkout. The original batch directories and
status records start with `../ship-v2-main-` and
`verify-cc0350f/bench/results/ship-v2-clean-`.

The **strict gate still fails**. Same Node 24.19.0, native
Pi 1.5.0, SDK, lock, Linux machine and tmpfs as the release
reproduction. The profile is `default-v1`, with the original
2× tolerance and up to two retries. Each value is setup p50
in ms from one attempt, in execution order. The effective
limit is 40 ms. Do not combine these retries into a speedup.

| Workers | Release before changes | Branch, plan being edited | Branch, clean checkout |
| ---: | --- | --- | --- |
| 32 | 58.85, 59.73, 58.42 | 48.43, 78.43, 44.17 | 97.06, 60.32, 90.95 |
| 64 | 152.00, 137.15, 115.70 | 102.13, 88.72, 98.37 | 103.96, 107.03, 91.31 |

All three batches finished all 12 attempts. The six setup
medians were the only budget failures in each. On the clean
repeat, every 32-worker result was slower than the original
reproduction, including time to the first answer. The 64-worker
results went the other way. Compare interleaved runs separately.

`lab3/clean-wrappers.sh` and
`ship-v2-clean/{ci-audit.py,matched.audit.json,verification}`
check the original and retained reports, unchanged source
during each run, launcher, lockfile, workload, device, profile
and limits. The clean advisory engine, process and UX wrappers
passed 8, 10 and 1 cells respectively. Counting both strict
batches, the audit covered 43 cells and 986 assignments.
Every attempt had complete usage, matching completed and
attempted sync counts, released leases and confirmed closure.
The audit preserves both nonzero strict exit codes.

### Cancellation and handoff on the final source

`lab3/verify-final.sh abort herdr` repeats every original
eight-worker cancellation point in `cancel-phases-final/table.txt`
on both revisions, then starts separate private Herdr servers.
See `ship-v2-abort/table.txt` and `ship-v2-herdr-*/`.

All 46 cancellation runs passed. Each side recorded 184 results,
183 cancelled targets and 100 provider calls. The release
prepared and released 166 workspaces, the candidate 155. The
difference came from three early cancellations. The other
preparation attempts never started. Complete usage totals were
available for 104 vs 120 results. Interrupted attempts can have
incomplete accounting. The harness checks retries, confirmed
cleanup, no held tasks or leases, the saved state digest, the
final revision and no retained owner or journal tail. A single
run per point checks behavior only.

Native Pi on the inherited Herdr server resolved Node 26.14
in the pane even when the process worker was on Node 24.19.
On the three fresh servers, both workers resolved the requested
22.19, 24.19 or 26.14 runtime. Each produced a completed
result and confirmed cleanup. The workspace list matched the
original and all three isolated servers exited with status zero.

### Interleave launches on the controlled machine

`lab3/controlled.sh ship-v2-ctl 6` selects the same two
fan-outs in the advisory runner. Six fresh pairs in alternating
order on the same tmpfs, launcher and Node version as the gate.
Each revision uses an independent compile cache, initially
empty. There is one successful warm-up per cell. The ordinary
provider log must show all three calls per worker in order,
with the first timestamp equal to the recorded provider time.
These samples are independent of the gate retries.
`ship-v2-ctl/{pi.table,pi.rounds,recheck.stats}` has the raw
comparison. The initial postprocessor reused the field name
`requests` for worker count and stopped. `recheck-stats.py`
uses a distinct field on the same reports.

| Median of six trials, ms | 32 workers | Paired range | 64 workers | Paired range |
| --- | ---: | ---: | ---: | ---: |
| Setup p50 | 76 → 60 | 1.20× (0.74–2.83) | 142 → 97 | 1.39× (1.06–1.61) |
| Command to first request p95 | 338 → 296 | 1.12× (0.68–1.64) | 921 → 646 | 1.41× (1.11–1.54) |
| First result | 625 → 477 | 1.31× (0.90–1.75) | 1,210 → 852 | 1.39× (1.12–1.51) |
| First request gap p95 | 207 → 81 | 2.54× (1.69–3.11) | 177 → 64 | 2.64× (1.89–3.25) |
| Second gap p95 | 178 → 73 | 2.33× (1.45–3.22) | 172 → 62 | 2.74× (1.97–2.97) |
| Result p95 | 680 → 522 | 1.31× (0.90–1.71) | 1,369 → 985 | 1.35× (1.09–1.48) |
| Loop delay p99 | 19.7 → 12.1 | 1.67× (0.71–2.06) | 18.0 → 12.9 | 1.26× (1.03–1.78) |
| Cleanup p95 | 19.5 → 17.9 | 1.00× (0.83–1.36) | 34.3 → 32.6 | 0.99× (0.80–1.30) |
| Cell elapsed | 697 → 536 | 1.30× (0.90–1.70) | 1,402 → 1,014 | 1.34× (1.08–1.47) |
| Cell CPU | 1,194 → 973 | 1.23× (0.92–1.56) | 2,284 → 1,732 | 1.29× (1.08–1.39) |

At 32 workers setup improved in four pairs. Its standard
deviation was 23 → 19 ms. At 64 setup improved in six pairs,
SD 21 → 18 ms. Command p95 SD at 64 was 122 → 100 ms. Peak
cell RSS stayed at 285 MiB. Collected growth fell from 18.6 to
17.9 MiB. Notification p95 went from 38.3 to 33.5 ms. The
whole command, which includes starting native Pi twice, went
from 12.89 to 12.12 s, paired 1.05× (1.00–1.09). Family
CPU went from 13.40 to 12.05 s. Sampled peak RSS went from
702 to 707 MiB and peak descriptors from 209 to 195. No
observed child survived.

### Direct Pi and the 550 ms target

`ship-v2-direct/{pi.table,pi.rounds,pi.stats}` has five
interleaved pairs from the original eight-scenario Pi profile.
Node 26.14, installed Pi 1.10.0, SDK 1.5.0, Btrfs device 54.
Each side had an initially empty compile cache reused across
the five invocations. The first study used Pi 1.9.1 for its
4.78 → 1.16 s result. Use the newly measured release controls
below. All 80 cells passed. Values in ms.

| Workers | First request | Command p95 | Paired p95 range | Setup p50 | First result | Result p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 44 → 43 | 44 → 43 | 1.03× (0.91–1.07) | 13.6 → 13.3 | 167 → 151 | 167 → 151 |
| 8 | 89 → 85 | 117 → 105 | 1.20× (1.12–1.24) | 50 → 34 | 354 → 324 | 398 → 354 |
| 32 | 145 → 151 | 504 → 495 | 1.14× (0.82–1.59) | 181 → 167 | 1,038 → 868 | 1,151 → 1,007 |
| 64 | 164 → 163 | 1,106 → 849 | 1.25× (0.89–1.53) | 211 → 151 | 1,480 → 1,179 | 1,863 → 1,541 |

At 64, the p95 worker reached the provider **299 ms above
target**. Command p95 and first result improved in four pairs
each. SD grew from 95 to 178 ms and 123 to 225 respectively.
The first result ratio was 1.18× (0.85–1.50). The 32-worker
first request slipped in four pairs.

| Workers | First gap p95 | Second gap p95 | Loop p99 | Cleanup p95 | Cell elapsed | Cell CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 42 → 33 | 34 → 29 | 4.2 → 2.8 | 3.3 → 3.1 | 187 → 170 | 154 → 138 |
| 8 | 73 → 53 | 73 → 48 | 17.0 → 5.8 | 17.5 → 17.3 | 433 → 385 | 627 → 543 |
| 32 | 150 → 83 | 138 → 78 | 16.7 → 13.6 | 34.7 → 33.3 | 1,189 → 1,050 | 1,642 → 1,636 |
| 64 | 99 → 56 | 98 → 54 | 15.1 → 11.7 | 65.9 → 63.2 | 1,917 → 1,603 | 3,024 → 2,672 |

Both request gaps improved in all five pairs at all four
sizes. At 64 the paired ratios were 1.90× (1.41–1.96)
and 1.74× (1.34–2.05). Peak RSS was 311 → 306 MiB and
settled heap growth 19.2 → 18.4 MiB. Notification p95
rose from 67.5 to 74.5 ms. The separate ux-8 cell regressed
from 15.4 to 18.2 ms on notification in all five pairs.
Its command p95 went from 131 to 161 ms. Chain elapsed
fell from 553 to 503 ms, builder stayed at 308 and the
64-worker stress cell went from 1,593 to 1,485.

Across all eight scenarios through exit, 41.02 → 40.98 s
was inconclusive, paired 0.99× (0.91–1.06). Family CPU
went from 45.29 to 45.36 s, sampled peak RSS from 613
to 600 MiB and peak descriptors from 150 to 148. The
observer saw no survivors. The whole command includes
harness startup, fixtures, warm-up, evidence and exit.

### Node critical path and provider time

`ship-v2-service/{stats,stats.json,summary.txt,intervals.txt}`
has five interleaved pairs per size on Node 26.14 and Btrfs.
The copied sources mark worker phases and provider service.
For each worker, the first of its three ordinary requests must
match the benchmark timestamp. Times in ms.

| Workers | First request | Command p95 | Paired p95 range | First result | Next two gaps p95 | Cell wall | Cell CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 45 → 48 | 45 → 48 | 1.00× (0.86–1.11) | 177 → 165 | 45, 39 → 35, 32 | 194 → 186 | 126 → 110 |
| 8 | 116 → 111 | 182 → 135 | 1.29× (0.81–1.66) | 503 → 422 | 130, 123 → 66, 70 | 585 → 474 | 544 → 501 |
| 32 | 200 → 175 | 914 → 494 | 1.77× (1.05–2.18) | 1,442 → 827 | 247, 255 → 82, 65 | 1,589 → 945 | 1,632 → 1,098 |
| 64 | 183 → 203 | 1,947 → 1,038 | 1.78× (1.59–2.17) | 2,326 → 1,396 | 192, 195 → 78, 69 | 2,656 → 1,728 | 3,112 → 2,016 |

At 64 the first individual request was later by median, but
the first result improved in every pair, 1.79× (1.60–1.99).
Command p95 SD fell from 184 to 93 ms and first result SD from
191 to 156. The median acceptance, acceptance-to-launch,
launch-to-backend and backend-to-provider intervals went
from 61, 169, 344 and 345 ms to 70, 151, 170 and 158.
These medians can come from different workers. Most of the
improvement came after the worker left the queue.

Time outside the union of provider intervals exceeded 10% at
every size. At 64 the median fraction was 46% → 53%, with
1,179 → 796 ms outside. The union itself fell from 1,502
to 817 ms. Provider timers share the event loop. Do not credit
that entire change to coordination or predict remote service
time from it.

At 64, loop p99 fell from 49 to 20 ms and result p95 from
2,618 to 1,677. Actual stop p95 barely moved, 58.7 → 57.9,
and its SD rose from 14 to 59. Notification p95 was 59.8 →
53.9 with SD 8 → 59. Through exit the 64-worker probe fell
from 6.27 to 5.13 s, paired 1.23× (1.06–1.25). Total CPU
went from 8.48 to 7.71 s. Cell RSS held at 231 MiB, collected
growth fell from 7.61 to 7.44 MiB and **sampled peak family
RSS increased** from 410 to 422 MiB in all five pairs.

### Eight inputs to a team of 64

`ship-v2-{launch,together}/table.txt` repeats the original
steering probe in seven fresh pairs per schedule on Node
26.14 and Btrfs. All 28 runs had 72 calls, 7,182 activity
events and 1,601 revisions. No sampled descendants remained.

| Trial median in ms | During launch | Paired ratio and range | Already streaming | Paired ratio and range |
| --- | ---: | ---: | ---: | ---: |
| Acknowledgment p95 | 68 → 65 | 1.08× (0.50–1.17) | 24 → 23 | 0.99× (0.87–1.67) |
| Transport p95 | 456 → 146 | 2.98× (2.22–3.66) | 48 → 29 | 1.65× (1.24–2.88) |
| Provider p95 | 474 → 170 | 2.79× (2.13–3.29) | 72 → 51 | 1.42× (1.15–2.31) |
| Consumption p95 | 1,054 → 245 | 4.42× (3.22–5.35) | 175 → 72 | 2.50× (1.91–3.86) |
| Release through settlement | 635 → 830 | 0.72× (0.70–0.85) | 607 → 618 | 0.98× (0.91–1.22) |
| Process through exit | 2,220 → 2,128 | 1.03× (1.00–1.15) | 2,103 → 2,082 | 1.04× (0.98–1.21) |

During launch the provider p95 SD fell from 84 to 59 ms.
Acknowledgment SD rose from 10 to 46. The probe releases
the provider after all eight inputs reach the queue. The hold
fell from 556 to 241 ms. That moved more work into the interval
after release, which lengthened in every pair. Launch through
close still fell from 1,459 to 1,321 ms. Family CPU fell
from 2,786 to 2,637 ms, sampled peak RSS rose from 232
to 233 MiB. With all peers streaming, provider SD went from
12 to 8 ms, CPU from 2,635 to 2,555 ms and RSS from
243 to 236 MiB. Acknowledging, delivering, recording consumption
and finishing the team remain separate measurements.

### Repeat the direct 64-worker case

The full Pi profile was noisy. `lab3/repeat64.sh` repeats
only the same 64-worker case in six more alternating pairs.
Keep these samples separate because the process no longer
runs seven other scenarios. See
`ship-v2-repeat64/{pi.rounds,pi.stats,pi.table}`.

Command p95 was 1,161 → 971 ms, paired 1.21× (0.87–1.37),
SD 112 → 140 ms. First result was 1,515 → 1,275,
1.21× (0.88–1.36). Both improved in five pairs. The first
individual request took 155 → 162 ms. Setup p50 was
222 → 182 ms. Both gaps and loop delay improved in every
pair, 118 → 58, 111 → 61 and 18.6 → 14.8 ms. **Notification
and cleanup were slower** in four of six pairs, p95 62 → 72
and 54 → 59 ms. Result p95 still fell from 1,828 to 1,589.

Cell wall went from 1,884 to 1,645 ms, CPU 3,135 to
2,717 and peak RSS 308 to 299 MiB. Collected growth fell
from 19.7 to 18.2 MiB. Through exit the gain shrank to
10.85 → 10.80 s, paired 1.02× (0.93–1.12). Total family
CPU was 9.71 → 9.40 s and peak RSS 606 → 593 MiB.
The isolated case and original profile agree on the
remaining gap to 550 ms and the shorter inter-request waits.
Neither shows a reliable gain in total process time.

### Compatibility

`ship-v2-node22/`, `ship-v2-main/` and `ship-v2-node26/`
record the complete Linux test suite on Node 22.19.0, 24.19.0
and 26.14.0. Each passed 959 tests and skipped the same seven
Windows-only cases. The public API and generated reference
checks, staged tarball install, scripted native Pi and backend
smokes passed with Pi 1.1.0, 1.5.0 and 1.10.0 respectively.
The project lockfile and benchmark code have no diff from
v0.2.2. The five existing lint warnings concern a control
character check in workspace paths and four finally blocks
in workspace cleanup. There were no lint errors.

These are Linux results. The Windows Job Object and macOS
filesystem paths still need their own platform runs. No paid
provider ran and no package or Git ref was published.

### From Fleet input to visible output

`ship-v2-interactive/` has seven alternating pairs in actual Pi
1.10.0 under a pseudoterminal. Node 26.14, Btrfs, 8 streaming
workers, 24 provider calls, 273 committed events and 3,000 activity
events per session. The harness adds timestamps to copies of both
trees. It sends Down, Down, Up and Up while the streams run.
`lab/live-stats.py` reconstructs each synchronized update from the
output bytes and checks it against the corresponding component
rows. All 487 release frames and 473 candidate frames matched.
All 56 keys selected the intended worker. All cells passed.

`requests.py` pairs component input with the first render request
at or after that input. Every request preceded composition at the
same revision. Pooled across 28 keys per side, p95 was 0.43 →
0.41 ms against the **100 ms** target. Start instead at injection
into the PTY and stop at receipt of the last byte of the matching
frame and p95 was 9.70 → 9.10 ms. This measures output available
to the terminal. The monitor and terminal emulator add their own
latency.

The small input sample matters. In the following table p95 is
computed within each session, so it selects the slowest of four
keys or eight workers. Values are medians across sessions, in ms.
See `{table,stats,requests.txt}` for ranges and frame counts.

| Timer | v0.2.2 | Branch | Paired ratio and range |
| --- | ---: | ---: | ---: |
| Injection to input handler p95 | 4.88 | 6.58 | 0.65× (0.41–9.48) |
| Injection to selected row p95 | 6.53 | 8.05 | 0.72× (0.46–6.41) |
| Commit to frame at or past that revision p95 | 26.36 | 22.74 | 1.16× (0.61–2.40) |
| Running to visible Running p95 | 15.11 | 16.69 | 0.85× (0.66–0.98) |
| Settlement to visible Completed p95 | 13.59 | 11.18 | 1.10× (0.88–1.87) |
| Time composing all frames | 31.70 | 28.32 | 1.16× (1.08–1.34) |

Both states appeared separately for every worker. **Running
appeared later relative to its transition in all seven pairs.**
The slowest key in a session also got slower at the median,
though its SD fell from 5.97 to 2.17 ms. The largest delay in
that path was before component input. Composition to PTY p95
was 0.59 → 0.63 ms. Median bytes fell from 98,024 to 95,714.
Family CPU went from 6.23 to 5.78 s and elapsed through exit
from 10.91 to 10.62 s, paired 1.01× (0.98–1.04). Peak family
RSS was 605 → 606 MiB. No observed child remained. These
results give no clear overall improvement in interactive latency.

### After five large queues

`lab2/long-host.sh` ran five queues in one Node 26.14 process
on Btrfs, with 1,000 assignments and capacity eight per queue.
The release host ran before implementation. The candidate host
also recorded descriptor targets at idle. These are two sequences
of calls and **cannot establish a paired speedup**. See
`host-release/`, `ship-v2-host/{log,verified,table,gc.json}`
and `lab3/host-final.py`.

Every run completed with full usage, confirmed closure and
26,001 journal frames. The five sets of evidence on each side
occupy about 379.5 MB. The benchmark still holds the results
when it measures settled heap growth. In the first run this
went from 41.64 to 29.05 MiB. In runs two to five it was
34.86–35.14 vs 24.16–24.36 MiB. After dropping results and
collecting twice, the difference was much smaller.

| Live heap in MiB | Start | After 1 | After 2 | After 3 | After 4 | After 5 | Idle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.2.2 | 45.84 | 53.02 | 53.02 | 53.11 | 53.29 | 53.47 | 52.55 |
| Branch | 46.03 | 52.92 | 52.91 | 52.95 | 53.12 | 53.32 | 52.43 |

No sampled runtime, backend, store, observer, session manager or
Pi session remained after a call. All weak references cleared.
V8 counted one object on the default resource loader prototype
chain **before the first assignment** on the branch. The count
stayed at one. The branch defines a subclass of that loader.
Listeners stayed fixed, active resources were empty and the
descriptor count went from 21 to 22 once, with an extra
`/dev/null`. The five idle CPU samples were each under 1 ms
per 350 ms. After two more seconds RSS fell from 395 to 194 MiB.
This is consistent with a warm host plus a small drift. Five
queues cannot rule out slower growth over a day.

Keep the fifth run. The branch spent 41.42 s in that cell and
57.64 s through the full call, including 1.71 s of GC. The
other four calls took 36.82–41.76 s total. Across all five the
median loop p99 was 14.59 → 13.12 ms. **Total elapsed increased**
from 229.68 to 245.18 s, and family CPU from 287.03 to 310.89 s.
Both hosts peaked near 575 MiB across the family with no observed
survivors. The single slow call warrants a longer repeat before
drawing conclusions about latency over time.

### Loopback

The official one- and eight-worker loopback cases passed on
both clean trees in `ship-v2-smoke-loopback/`. All four cells
completed with zero findings and no observed survivors. This
single pair checks behavior only.

### Fan-in, batch release and queue throughput

`lab3/large-comparison.sh ship-v2-batches` ran the three original
scale scenarios together on Node 26.14 and Btrfs, lean and detached.
Each invocation started a fresh process. The revisions used separate
compile caches and alternated order. The time limit stopped the
series between pairs, after four of the planned five. **These
numbers are descriptive.** All 24 cells passed, with 14,152
assignments, complete usage, closed runtimes, released leases and
no observed survivors. The reports in `ship-v2-batches/` include
all four pairs. See `big.table`, `big.stats`, `big.detail.json`
and `syncs.csv`.

| Scenario | Elapsed in s | Paired ratio and range | CPU in s | Loop p99 in ms | Settled heap growth in MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| 256 roots, one dependent | 5.47 → 5.27 | 0.95× (0.91–1.35) | 6.46 → 5.96 | 15.61 → 13.90 | 10.32 → 9.00 |
| Eight batches of 64 | 11.26 → 11.79 | 0.94× (0.82–1.12) | 14.99 → 13.98 | 22.09 → 21.52 | 25.72 → 23.78 |
| 1,000 at capacity eight | 30.28 → 34.20 | 0.88× (0.82–1.05) | 38.48 → 36.59 | 14.91 → 13.05 | 39.40 → 28.27 |

Medians can hide a loss. Fan-in finished sooner in only one
pair. In the batch case the time from dependency readiness to
launch at p99 was 685 → 674 ms. Its SD rose from 17 to 260 ms.
From readiness to first request p95 was 962 → 963 ms.

On the queue, CPU, loop p99, peak cell RSS (381 → 363 MiB)
and settled heap growth fell in every pair. **Notification p95
rose in all four**, 22.5 → 30.1 ms. Cleanup p95 went from 23.9
to 29.9 ms. Queue elapsed SD rose from 0.87 to 4.52 s. The
two slowest candidate cells took 37.64 and 37.17 s. Both ran
first in their pair. They spent 10.10 and 10.47 s in journal
syncs compared with 5.94 and 5.69 s in their release controls,
despite fewer sync calls. Capacity wait p95 rose to 31.39 and
30.50 s. The storage intervals overlap other work. This sample
cannot tell how much of the change comes from order or storage
load. Keep both runs.

Through exit the **entire profile took longer in every pair**,
76.82 → 83.65 s, paired 0.94× (0.88–0.99). Family CPU fell
from 93.38 to 87.77 s. Sampled peak RSS went from 702 to
699 MiB and descriptors peaked at 161 on both sides. The
throughput goal for this workload remains open.

After verification I cleared 52,757,638 bytes of disposable
Node compile caches in completed final runs. See
`lab3/cleared-compile-caches`. The original study, reports,
journals and failed trials remain available.

## Remaining work in order

1. **Launch and controls.** The 40 ms setup gate and 550 ms direct Pi
   target remain open. The 32-worker clean strict run regressed. The
   next experiment should time one worker's enrollment, capture, model
   receipt and first response while its peers issue tools. Measure the
   queue for each append separately from bytes written and its sync.
   Reversals in this log show the cost of moving contention to the first
   answer. Check first result, both later gaps, interruption at every
   launch phase, steering delivery and final settlement together.
2. **Finishing.** Repeat the scale profile with more pairs, recording
   storage load and order. Reverse the queue changes independently.
   Account for the longer post-release interval during launch and the
   slower direct Pi notification and cleanup tails.
   Repeat the long host with a single run kept open, a held subscriber
   and alternating saved readers. Distinguish caller-held projections
   and required evidence from memory that survives disposal.
3. **Cold processes.** Isolate the SDK imports still paid by a new
   worker before its first read. Verify any smaller entry point with
   third-party extensions, reattachment, first tool output, idle
   ownership and shutdown. The alternative runtime experiment moved
   costs to cancellation and complicated accounting.
4. **Long runs.** First verification of a mixed 100k journal still takes
   about 1.4 s. Test whether a verified prefix can reduce restore work
   across follow-ups while preserving corruption checks after same-size
   edits and interrupted appends. Keep verification time in the result.
5. **Workspaces.** The dirty 10,000-file case still pays for metadata
   and sync on each small file. Measure an actual isolated worker
   in that fixture from first capture through disposal. The large
   comparison times workspace operations separately. Exercise the
   portable copy path on macOS and Windows and the Linux path on a
   filesystem without reflinks.
6. **Terminal.** Running appeared later relative to its transition even
   though composition got cheaper. Extend the synchronized output
   capture to heavier launches with navigation, reconnects and resize.
   Keep the input handler, request and output timestamps separate.

## Review decision

**Ready for engineering review. The performance gates do not support
a release.** Start with the search helper's cancellation and cleanup,
the ordering of live inputs, private replay and receipt equality, then
the verified workspace copies and staged package. Slow launches,
mixed input results and untested operating systems remain risks.

The local branch keeps the original tests, performance profiles, budgets
and tolerances. No live model quality or remote provider latency was
measured. All comparisons above are with v0.2.2 unless explicitly
identified as an experiment against another local revision.

## Continuing priorities 2 to 6

The release remains the primary control. `ee04ead` adds documentation
to the source at `cc0350f`. Use that source as a second control when
isolating a change made here. Keep launch work capped. Paths in this
section start at `bench/results/perf-v2-followup-20261214/`. The
earlier [review decision](#review-decision) records the first stop.

### What to measure next

1. **Finishing.** Repeat the original scale profile in eight alternating
   pairs on Btrfs and sample system I/O pressure. Trace calls after
   the last provider response. Look for a factor of two in finishing
   and ten in any serial stop path. Include evidence publication, lost
   receipts, simultaneous stops and actual process exit. Check whether
   retaining a subscription handle can retain a closed host. Compare
   idle hosts after five large queues with one run kept open.
2. **Cold processes.** Measure a complete tool round, recovery, idle
   costs and exit. Compare narrower dependency boundaries with a
   different way of preparing the immutable runtime. Keep the goal
   of halving cold latency. Reject state sharing or deferred cleanup.
3. **Long runs.** Separate verification, replay, subscription and
   continuation at 1k, 10k and 100k revisions. Seek a factor of ten
   on repeated work. Reject any shortcut that misses a changed byte,
   reuses authority or changes historical events.
4. **Workspaces.** Compare cold and repeated setup with a real worker
   on the dirty 10k fixture. Seek a factor of two on cold preparation.
   Count all destination checks, patch operations and disposal.
5. **Terminal.** Check the delay before the input handler as well as
   the 100 ms p95 request budget. Verify visible output, selection and
   drafts during a busy resize and reconnect. Inspect all three widths.

The original [acceptance criteria](#how-a-change-earns-its-place)
apply throughout, including at least five pairs for headline results.

### Repeat the scale profile before changing settlement

`lab/scale.sh settlement-reproduction 8 big` ran eight fresh alternating
pairs on Node 26.14 and Btrfs. Same scripted in-process provider,
SDK 1.5.0, detached observer, lean mode and separate initially empty
compile caches as the [earlier four pairs](#fan-in-batch-release-and-queue-throughput).
Compare d5175bc with cc0350f. The 48 cells covered 28,304 assignments.
All accounted for usage, closed and released their leases. No child
observed by the sampler remained at exit.

| Scenario | Wall medians in s | Paired median (range) | Faster | CPU in s | Loop p99 in ms | Settled heap growth in MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fan-in, 256 roots | 4.73 → 4.93 | 1.06× (0.51–1.51) | 5/8 | 6.24 → 5.99 | 14.15 → 14.58 | 10.34 → 9.06 |
| Eight batches | 11.34 → 10.30 | 1.10× (0.88–1.37) | 6/8 | 14.79 → 13.80 | 21.61 → 21.13 | 25.72 → 24.07 |
| Queue of 1,000 | 29.06 → 28.39 | 1.01× (0.94–1.17) | 4/8 | 36.22 → 35.50 | 14.33 → 13.15 | 39.46 → 28.46 |
| All three through process exit | 77.37 → 75.11 | 1.03× (0.93–1.04) | 6/8 | 87.92 → 86.18 | — | — |

The earlier four pairs all took longer through exit. Keep both series.
The new queue elapsed SD was 1.51 → 1.91 s. Peak cell RSS fell
379 → 362 MiB and the heap and loop metrics improved in every pair.
Sampled family peak for all three scenarios stayed near 697 MiB,
161 descriptors. Fan-in readiness to launch p99 rose 2.32 → 3.26 ms
and got worse in seven pairs. Batch readiness to launch fell
688 → 609 ms. The queue's notification p95 went 25.71 → 25.01 ms
and cleanup p95 23.89 → 24.15 ms. No general throughput win.

Across the queue, the sum of launch-to-settlement intervals divided
by wall time from first command through last settlement was
7.54 → 7.49 of eight slots. Matching ordered settlements to the
next available slot gave a p95 gap of 14.6 → 16.6 ms. At that
occupancy even immediate replacement would save only about 6% of
elapsed time with the same service cost. The median assignment spent
62 ms from outcome to settlement in both versions. The p95 went
98 → 96 ms. Across 16 cells, elapsed time correlated with that p95
(r = 0.91), artifact sync busy time (0.83), journal sync busy time
(0.74), system I/O pressure (0.51) and CPU (0.32). Longer runs also
allow more unrelated device work. These intervals overlap.

See `settlement-reproduction/{big.stats,big.detail.json,big.table,load}`,
the cell files and `lab/scale-load.py`. The load report gives minimum,
median, maximum and sample SD. Its half-second system samples bracket
the command and last settlement, so they include other processes.

### Where a worker spends its last turn

`lab/endings.mjs` instrumented the original 1,000-item queue on d5175bc
and cc0350f. Both runs committed 26,001 revisions. A separate process
per revision of the software recorded V8 samples every 500 µs. See
`settlement-trace/details` and `settlement-cpu/summary`. These
diagnostic runs add work, especially to retained heap.

The runtime writer was busy 27.82 of 29.02 s on the release, 31.80
of 32.90 s on cc0350f. The nested storage queue was busy 27.21 and
31.61 s. In the release trace, its 6,185 artifact groups averaged
2.43 puts and took 13.50 s to serve. The 5,708 journal groups
averaged 4.56 revisions and took 12.19 s to serve. Other operations,
including checkpoints, took 1.52 s. Before service an artifact group
waited a median 2.72 ms and an append 0.86 ms, p95 8.00 and 6.75 ms.
Waits from multiple callers overlap. The equivalent cc0350f service
times were 16.27, 13.41 and 1.93 s, median waits 3.23 and 2.14 ms.

| Interval in the release trace | Median ms | p95 ms |
| --- | ---: | ---: |
| Provider entry to start of finalization | 58.16 | 85.12 |
| Start of finalization to committed outcome | 12.34 | 21.51 |
| Outcome to stop request | 11.68 | 28.30 |
| Entire stop including intent and observation | 26.57 | 47.98 |
| Backend portion of stop | 12.92 | 24.22 |
| Publish result bytes | 4.99 | 10.34 |
| Commit result | 7.32 | 16.98 |
| Settlement to end of notice delivery | 19.27 | 39.13 |

The provider interval includes several tool rounds. The stop includes
a nested backend wait. Neither is a measure of provider cost alone.
The main thread was idle in 52% and 54% of samples. GC took 5.4%
in both. The highest sampled individual JavaScript function on
cc0350f was canonical JSON at 2.1%. Reducing just that CPU cost
cannot halve end-to-end time. Investigate the number of separate
durable operations and what each one protects.

### Stop the shell processes owned by one worker

Each command has its own guardian. A shell can start a background
process that needs to live beyond its return. Keep the guardian until
the worker stops. In `shell-serial/` the release spent 2.06 s running
16 sequential commands, then 2.46 s stopping their guardians. Each
guardian needed about 150 ms. Its last evidence import took about 5 ms.

I tried starting every stop together, importing the evidence in
series or together, and starting each import as soon as its own
guardian finished. I also tried two sizes of fixed batches and two
sliding windows. See `lab/shell-variants.py` and the two rotations
in `shell-designs/paired`. Against the previous branch's 3,050 ms
for 16 commands, concurrent stops followed by serial imports took
389 ms. Waiting for all stops before concurrent imports took 333 ms.
Concurrent stop and import took 309 ms. Batches of eight and 16
took 469 and 319 ms. Sliding windows took 461 and 316 ms.

With 32 commands, stopping all at once finished in 535 ms but used
10.13 s of family CPU vs 9.19 s on cc0350f. Two batches of 16 took
748 ms and 9.58 s of CPU (`shell-32/paired`). Keep batches of 16.
They bound the number of concurrent file operations per session and
avoid a second scheduler. Every guardian still takes its own fresh
observations and the same grace period. The host waits for all starts,
drains the imports in a batch, returns proofs in the existing order
and drops the handles. The change affects shutdown only.

#### Direct shell scope

`shell-main/paired` compares the release to cc0350f plus the change
to `engine/agent/processes.ts`. Eight alternating fresh process pairs
ran on Node 26.14 on Linux and Btrfs, with separate initially empty
compile caches. Each process ran all four sizes in order. The driver
runs `printf` sequentially through the actual supervised Bash adapter
and writes to a fresh durable store per size. It checks output, exit,
two calls to stop, the owner epoch, ordered identities, matching saved
cleanup and the digest of all three evidence records per guardian.
See `lab/{shell-process.mjs,paired.py,run.sh,measure.py}`.

| Commands | Stop medians in ms | Stop SD in ms | Paired median (range) | Open to close in ms | Paired full ratio | Loop p99 in ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 167 → 170 | 8 → 7 | 0.99× (0.92–1.05) | 329 → 350 | 0.99× | 3.37 → 3.72 |
| 8 | 1,279 → 206 | 93 → 17 | 6.17× (5.46–6.79) | 2,329 → 1,273 | 1.79× | 1.86 → 1.88 |
| 16 | 2,581 → 248 | 181 → 53 | 10.60× (6.35–11.47) | 4,700 → 2,351 | 2.00× | 1.83 → 1.93 |
| 32 | 5,061 → 481 | 451 → 49 | 10.24× (9.38–12.98) | 9,177 → 4,602 | 1.99× | 1.84 → 1.91 |

The tenfold result covers **stop through receipt import**. Each
open-to-close cell includes two forced collections. The process totals
also include imports, independent verification, reporting and exit.
All four sizes together took 16.62 → 8.75 s (paired 1.91×, range
1.82–2.12) and 15.45 → 13.61 s of family CPU. The highest individual
RSS fell 108 → 94 MiB, but summed peak RSS rose 2,803 → 2,847 MiB and
descriptors went 983 → 993. Summing RSS counts shared pages once per
process. No observed child survived. All 16 processes and all 64 cells
completed. I edited the outer shell list while it was running. Bash
reported a syntax error after its final completion line in
`logs/p2-more`. The inner runner and every measured process had already
exited successfully. The list now passes `bash -n`.

#### Evidence failures

A failed proof import previously threw before sibling imports finished.
On a failed launch it could skip the entire cleanup entry. A fault on
enrollment and import made the release report **stopped**. Now every
failed import contributes a reason, the identity remains and successful
proofs stay available. The caller gets **unconfirmed**. The other test
holds five imports open across two guardians and fails the sixth. Both
new tests failed on d5175bc and passed with the change. See
`logs/differential-shell-{old,main}`. The first transplant also
imported a class absent from the release. The repeat used the original
release tests with just the two additions and their imports.

#### Complete Pi tool turns and cancellation

Seven more alternating process pairs used the SDK session fixture,
an in-process worker, a scripted provider and real supervised Bash.
The provider issued one command per turn. The driver verified the
last turn's outputs, the complete saved result, every cleanup digest,
workspace release and closure. It kept the stores. Each process ran
one command, 16 commands, then eight commands ending in cancellation
during the next provider call. See `pi-shell-pairs/{paired,series.json}`
and `lab/pi-shell.mjs`. Cell wall spans the command through runtime
close. Family totals include setup, checks, collections and process exit.

| Boundary | Medians in ms | SD in ms | Paired median (range) |
| --- | ---: | ---: | ---: |
| One command, wall | 479 → 451 | 77 → 95 | 1.05× (0.77–1.53) |
| 16 commands, to final provider call | 2,477 → 2,396 | 95 → 148 | 1.02× (0.95–1.14) |
| 16 commands, shell stop | 2,771 → 250 | 152 → 60 | 10.99× (6.77–11.77) |
| 16 commands, final call through settlement | 2,811 → 292 | 163 → 63 | 9.59× (6.22–10.22) |
| 16 commands, wall | 5,293 → 2,701 | 246 → 158 | 1.92× (1.86–2.16) |
| Cancel after eight, acknowledgment | 4.41 → 3.54 | 2.71 → 0.44 | 1.20× (0.97–3.19) |
| Acknowledgment to settled | 1,444 → 246 | 175 → 21 | 5.88× (5.60–6.29) |
| All three through exit | 9,286 → 5,313 | 645 → 267 | 1.72× (1.65–1.82) |

Family CPU went 9.80 → 7.88 s. Summed peak RSS rose 1,538 →
1,606 MiB and descriptors 508 → 514. On the 16-command case
loop p99 rose in all seven pairs, 2.17 → 3.40 ms, and the median
maximum rose 15.8 → 18.6 ms. The shorter test also has fewer idle
samples. Measure the stop interval separately. The one-command case
remains noisy. No observed descendant survived.

Node 24.19 passed `npm run check` with the existing workspace warnings.
The supervision, backend, process and Windows test files passed
62 cases and skipped seven on Linux. After simplifying one assertion,
all 32 supervision cases passed again (`logs/shell-{v1,edited}.*`).

### A disposed view can keep a closed run alive

A caller that saves the function returned by `subscribe` kept both
the callback and the entire runtime alive after calling it. Removing
the subscriber from the set left the reverse references intact.
A pending callback also kept the runtime through its rejection handler.
This is separate from an open run's necessary history.

I compared detaching the listener alone, adding a weak reference to the
host, and separating late failure reporting from the host. With three
closed runs and pending promises, detaching alone freed the listeners
but kept all three hosts, about 26 MiB. Both other designs released
them. A weak reference could lose a diagnostic after collection.
Keep the error sink. Each inactive handle now points at an empty
subscriber, and a late rejection can still reach the observer and
bounded diagnostics. See `subscriber-designs/`,
`lab/subscription-variants.py` and `lab/subscription-code.py`.

`subscriber-pairs/paired` compares d5175bc and cc0350f with this
change. Five alternating pairs in fresh Node 26.14 processes opened
and closed four copies in succession of the same verified mixed
10,000-revision history per case. Each open subscribed to the initial
snapshot through the runtime source. The probe verified the result
count, revision, close and journal hash. It forced collections on
separate turns and counted live callbacks and hosts with weak
references and V8 object counts. These are retained sizes. Timing
includes intrusive object inspection and has no benchmark meaning.

| What the caller kept | Closed runtimes, all five pairs | Heap growth in MiB, median | SD in MiB |
| --- | ---: | ---: | ---: |
| Already called disposer | 4 → 0 | 33.724 → 0.289 | 0.068 → 0.001 |
| Disposer after close | 4 → 0 | 33.733 → 0.318 | 0.017 → 0.001 |
| Disposer after callback threw | 4 → 0 | 33.631 → 0.166 | 0.026 → 0.003 |
| Unresolved callback after removal | 4 → 0 | 33.601 → 0.183 | 0.012 → 0.004 |
| Closed runtime itself | 4 → 4 | 33.569 → 34.163 | 0.010 → 0.091 |

Dropping everything released the hosts on both sides. The first
probe (`subscriptions-study/`) accidentally kept the last handle
through a loop variable during that control. `lab/subscribers.mjs`
now lets that stack frame return before sampling. Node 24.19 passed
`npm run check` and 134 runtime, execution and event tests, including
a late rejection after close and an observer that also throws
(`logs/sub-v1.*`).

#### Keep the disposers across five 1,000-assignment queues

`lab/held-host.mjs` adds one snapshot subscription per queue to
[the earlier host test](#after-five-large-queues). It unsubscribes
immediately but keeps all five functions until after idle. One
Node 26.14 process per version. Each ran the full scripted queue
five times in its own stores at capacity eight, with 26,001 revisions
per queue. All ten queues passed the execution checks, accounted
for usage, closed and released their workspaces. No sampled child
remained. See `stale-handle-queues/results` and the per-run files.

| Collected MiB | Start | 1 | 2 | 3 | 4 | 5 | Idle | Handles dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Release heap | 45.84 | 116.39 | 177.27 | 237.43 | 299.64 | 360.03 | 359.22 | 56.34 |
| Candidate heap | 46.03 | 52.89 | 52.91 | 52.97 | 53.15 | 53.37 | 52.45 | 52.46 |
| Release array buffers | 0.21 | 22.45 | 44.43 | 66.36 | 88.72 | 110.02 | 110.02 | 0.33 |
| Candidate array buffers | 0.21 | 0.33 | 0.33 | 0.33 | 0.33 | 0.33 | 0.33 | 0.33 |

Each saved function kept one release runtime, store, observer, backend
and model runtime. All five sets disappeared when released. None
remained on the candidate even while the caller kept the functions.
The one loader prototype on the branch was present from the start.
The count of process listeners stayed at 21 and the descriptors rose
from 21 to 22 once. No active resources remained between queues.
Each 350 ms idle sample used under 1 ms of CPU. Disk evidence still
grew by about 76 MB per run. The release took 426 s through exit,
the candidate 245 s. Repeated V8 object counts become especially
expensive with several retained heaps and inflate RSS. Do not treat
these process times as a throughput comparison. The retained object
counts and the separate open/close pairs establish the leak.

The diagnostic observer itself could also throw on every failure.
Only the original failure used the existing 100-entry limit. Passing
both errors through the same limit kept the latest 100, including
observer errors, in the new 150-failure test. The release retained
200. This affects recent in-memory diagnostics only. The object
measurements above precede this last correction. See
`logs/sub-errors-old` and `logs/sub-edited.{check,focus}`.
All 135 focused cases passed after the correction.

### Can the coordinator inspect progress while the shell cleans up?

`pi-stop-intervals` repeats the real Pi SDK sessions with scripted
responses in six alternating pairs, d5175bc against `shell-main`.
`lab/pi-shell-gaps.mjs` records successive 1 ms timer callbacks
and requests status 5, 15, 30, 50, 70, 90, 110 and 130 ms into each
stop. All 192 requests finished before cleanup ended. The last one
still had at least 64 ms to spare. Each run verified the stopped
identities, three proofs per command, terminal result, release and
saved state.

| Median across trials, ms | 16 commands, release | 16 commands, candidate | Cancel after 8, release | Cancel after 8, candidate |
| --- | ---: | ---: | ---: | ---: |
| Command through close | 5537 | 2876 | 2560 | 1473 |
| Stop | 2859 | 342 | 1338 | 207 |
| Whole test loop p99 | 2.53 | 3.78 | 2.23 | 2.76 |
| Stop timer gap p99 | 1.99 | 3.35 | 2.00 | 1.86 |
| Timer gap p99, first 150 ms of stop | 3.12 | 2.31 | 2.05 | 1.66 |
| Longest timer gap during stop | 3.83 | 4.40 | 2.63 | 2.19 |
| Longest status request from invocation | 1.03 | 1.61 | 0.40 | 0.47 |
| Longest delay from scheduled input through reply | 1.15 | 1.52 | 0.86 | 0.98 |

The whole-test loop p99 worsened in all six pairs in both cases.
Removing seconds of mostly idle polling changes the distribution.
The first 150 ms comparison improved in all six 16-command trials.
A busy coordinator still paid a fraction of a millisecond more for
its slowest query in five of six pairs. We did not measure a
terminal frame here. See `pi-stop-intervals/paired` and the
individual `gaps-*.json` time series.

### What a closed run needs to keep

`closed-probe` ran 32 workers for three rounds. Then `closed-queues`
ran one 1,000-assignment queue per tree. The script kept the entire
runtime alive, including a queryable final status. After each pair
of collections it removed one reference in a disposable process.
It verified the status and last three events by digest before
discarding history. It also reopened the durable store after dropping
the host. All results and the last three revisions remained available.

| Heap plus array buffers, MiB | Release | cc0350f |
| --- | ---: | ---: |
| After close and final status | 138.38 | 128.75 |
| Drop the staging writer | 137.92 | 128.28 |
| Also drop 8,007 artifact versions and references to chunks | 133.18 | 123.54 |
| Also drop the checkpoint encoder | 109.14 | 98.37 |
| Also drop the table cache and public view | 102.66 | 91.87 |
| Request the same public view again | 110.36 | 99.56 |
| Drop the request index and in-memory journal | 96.08 | 85.29 |
| Keep the private projection without the public view | 88.35 | 77.56 |
| Release the host | 53.38 | 53.24 |

The rows for the request index and journal are attribution only.
Readers can still query closed hosts. A public view made on demand
costs roughly as much as the first one and must remain immutable.
In contrast, a closed owner can never write its cached checkpoint
rows or reuse its artifact publication proofs. Try releasing only
the latter caches and writer, and retaining only the five fields
that participate in each active file comparison. Keep every byte
check and identity comparison. Reject if late puts, queries,
ownership uncertainty or reopened history differ.

### A parent receives many completions at once

Pi subscribes to completed assignments and coordinator messages. Each
callback requests one notification. On reattach, one call requests
the entire outstanding outbox. Those paths have different bottlenecks.

`lab/make-notices.mjs` generated release stores with complete results
and uncertain deliveries, one per hundred revisions.
`lab/notices.mjs` uses a real SDK SessionManager on disk. Its small
test transport appends custom entries or holds them until the parent
finishes a turn. The direct cases omit the runtime. Runtime cases
time the call through synced delivery receipts. Each also reports
the cost of copying and opening the store, preparing a parent, checking
every ID, retrying against a reopened conversation, closing the runtime
and verifying the saved state. The parent's prior entries contain 192
characters of text each. A separate test exercises Pi's actual send API.

Before timing an implementation against the release, compare surgical
and structural changes against cc0350f. Two rotations per screen.
Here are elapsed medians in ms for a parent with 1,024 prior entries.

| Change | 64 direct calls together | 64 in sequence | Reattach with 128 |
| --- | ---: | ---: | ---: |
| Prior branch | 156 | 215 | 399 |
| Collect IDs while validating each file | 122 | 162 | 273 |
| Hash and reuse a verified prefix | 34 | 107 | 129 |
| Share the synced file only within the current turn | 10 | 226 | 49 |
| Share the memory check too | 7 | 222 | 38 |
| Share both and parse once | 6 | 180 | 38 |
| Share both with prefix reuse | 7 | 109 | 41 |

See `notice-port`, `notice-delivery`, `port-designs2` and
`delivery-designs`. The first variant generator in `port-designs`
used a stale source offset. Exclude that failure. The prefix
experiment retains historical IDs across calls. It helps the
sequential case but adds invalidation and retention costs.

For individually addressed sends, the original outbox serialized
each intent in a separate transaction. A hundred and twenty-eight
concurrent callbacks therefore reached the parent one at a time.
`claim-designs` measured 580 ms for that path. Putting adjacent
intents through the existing ordered writer took 407 ms. Journal
syncs fell from 132 to 8, but now the parent scanned and parsed the
same conversation many times in one turn. The longest timer gap
rose from 5.7 to 79.8 ms. Sharing the file check too took 72 ms.
Sharing the memory check and validating the file just once per
group took 53 ms with a 4.8 ms gap. Read volume fell from 50.0
to 1.65 MiB. The first send slipped from 2.6 to 8.4 ms.

`claim-wide` includes 512 completions and a 10,000-entry parent.
These are single diagnostic runs. Next isolate the first-send
delay, test shorter groups and verify the actual SDK behavior.
Require durable intent before transport, a new check after a group
starts reading, rejection of changed parents and malformed records,
stable IDs under concurrent retries, and no new work after shutdown.
An intent whose sync fails must retain the owner and send nothing.

### Repeat the five queues without a heap census

`lab/held-low.mjs` retains weak references to the five sources,
the unsubscribed functions and the GC timing samples. It skips
the V8 object census. In `stale-handle-light/results` the same
release process retained all five sources. The candidate retained
zero after every round. Each row below comes from one long process
per version. The five queues are successive observations, not
independent paired trials.

| Measurement | 1 | 2 | 3 | 4 | 5 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Release collected heap, MiB | 116.44 | 178.21 | 236.50 | 294.49 | 348.42 |
| Candidate collected heap, MiB | 53.25 | 54.02 | 54.29 | 54.50 | 54.64 |
| Release buffers, MiB | 22.38 | 44.37 | 65.67 | 87.84 | 109.39 |
| Candidate buffers, MiB | 0.33 | 0.33 | 0.33 | 0.33 | 0.33 |
| Release queue wall, s | 27.26 | 29.52 | 28.74 | 29.93 | 29.52 |
| Candidate queue wall, s | 27.71 | 28.84 | 28.09 | 25.79 | 28.35 |
| Release loop p99, ms | 14.7 | 17.5 | 20.8 | 26.9 | 46.5 |
| Candidate loop p99, ms | 13.1 | 13.2 | 12.8 | 13.1 | 13.1 |
| Release reference reducer after settlement, s | 4.84 | 26.98 | 65.04 | 65.42 | 108.40 |
| Candidate reference reducer, s | 4.95 | 4.80 | 4.77 | 4.81 | 4.87 |

The release process used 835 s of CPU in 455 s of elapsed time.
Peak sampled RSS reached 2,625 MiB. The candidate used 237 s
of CPU in 200 s with a 539 MiB peak. The benchmark replays each
frame with the standalone immutable reducer after stopping the
clock for the workload. That step accounts for much of the large
difference in elapsed time. Production readers use a different
replay path. Accumulated GC duration across the whole fifth test
was 40.72 s on the release and 0.85 s on the candidate. Releasing
the five handles after idle dropped the release heap from 348.39
to 59.06 MiB and its buffers from 109.39 to 0.33 MiB. RSS stayed
above 2.3 GiB. Candidate heap remained 54.22 MiB. Both had 22
descriptors, 21 listeners and no active resources at idle.

The 350 ms CPU sample directly after a forced collection included
background work. `idle-windows` repeated the observation on three
closed 100k mixed runs in one host per version. With all unsubscribed
handles held, 42.72 → 1.32 ms of process CPU, 0.20 → 0.17 ms on
the main thread. After another 350 ms, a full idle second used
0.11 → 0.10 ms. Keeping the hosts themselves deliberately retained
all three in both versions. After collection that cost 41.15 →
52.19 ms of process CPU but the later idle second again used under
0.1 ms. There was no continuing polling cost in these samples.

### Discard the writer's caches when the journal closes

`store-stop-probe` isolates the changes on the code at 636451d.
After a 256-item queue, compact file metadata saved 0.72 MiB of
collected heap at the wait. Clearing only the artifact and encoder
caches at close took total heap plus buffers from 69.32 to 62.24
MiB. Combining both and dropping the stage writer gave 62.18 MiB.

`store-depth` compared cc0350f with all three changes. One
256-worker queue and three follow-ups per worker in each process.
Before shutdown, collected heap plus buffers grew from 69.70 to
121.24 MiB over four rounds on the earlier branch, 69.24 to
118.83 MiB on the candidate. At 27,393 revisions, closing took
15.70 → 15.85 ms. After closing, memory fell to 120.77 → 91.52
MiB. Both retained their results, reproduced the same status and
tail on a second query and passed the independent saved reader.
An open history still grows. These samples isolate where and
when memory becomes reclaimable.

Keep the five file identity fields, the change-time check and the
Windows fallback. Drop the encoder and file maps only after closing
the journal. A checkpoint queued behind close now fails before it
can rebuild them. `logs/notices-and-store.{check,focus,additional}`
records the Node 24.19 checks and 268 focused passes, including late
operations, edits after close, failed publication and interrupted
journal writes.

### Rejected shortcut in shared workspace release

The final workspace check reads the operation history and puts
its last record in the artifact store. Preparation already published
the initial record. For a shared checkout with no later operations,
both can be identical. In `release-method` I tried substituting a
read of the bytes named by the exact preparation reference. I also
measured a lower bound that trusted the reference alone. All three
used the full scripted 1,000-assignment queue, one diagnostic run
each. These are comparisons with cc0350f.

| Measure | Existing | Check bytes | Trust reference |
| --- | ---: | ---: | ---: |
| Artifact puts | 15,005 | 14,005 | 14,005 |
| Publication groups | 6,331 | 5,824 | 6,075 |
| Workspace release median / p95, ms | 4.96 / 8.82 | 0.55 / 1.93 | 0.39 / 0.88 |
| Time in at least one release, s | 2.21 | 0.32 | 0.24 |
| Queue wall, s | 27.00 | 26.42 | 26.67 |
| CPU, s | 34.61 | 34.87 | 35.80 |

Most of that wait overlapped other work. More importantly,
`lab/release-failure.mjs` replaced the immutable file between
preparation and release. When the bytes changed without a size
change, d5175bc and cc0350f fenced the writer, failed the next put
and kept the owner at close. The read variant reported a conflict
but allowed the put and released ownership. Trusting the reference
missed the edit. When the replacement had identical bytes the
existing code synced it again. Neither shortcut did. Reject both.
See `release-failure/*/log`, `release-method/details` and
`lab/release-proofs.py`. No change to workspace release.

### How to distribute a burst of notifications

`notices-priority` tests 128 addressed retries with 1,024 previous
entries. Three rotations against cc0350f. Dispatch calls Pi. A
receipt also requires durable evidence. These are medians in ms
using the SessionManager and the scripted transport.

| Design | First dispatch | First receipt | Last receipt | Longest timer gap | Journal syncs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Prior branch | 2.11 | 552 | 562 | 5.72 | 132 |
| Share current checks and group 32 intents | 6.07 | 34 | 44 | 4.72 | 8 |
| Give the first intent its own turn | 2.85 | 34 | 51 | 5.07 | 9 |
| Group only microtasks | 4.90 | 257 | 267 | 49.25 | 8 |
| Groups of eight | 3.44 | 95 | 121 | 4.65 | 32 |

An ownership check does asynchronous I/O. A group closed in a
microtask misses the neighboring replies and repeats most file
reads. Give the first intent its own turn, share adjacent intents
through the ordered writer and collect parent checks until the
next event loop turn. Keep the existing full-outbox rule that all
intents must be durable before sending any.

`lab/sdk-notices.mjs` adds an AgentSession and sends through a
bound Pi extension. Its active-parent cases hold a real scripted
turn, retry while messages are queued and then verify each saved
ID and receipt after the turn ends. For 128 addressed messages
with 10,000 previous entries, `notices-sdk-profile` measured
4,370 → 280 ms in two rotations. The dispatch calls themselves took
121 ms on the candidate. When reattaching a whole outbox those
synchronous calls can monopolize a turn.

In `sdk-input-slices`, three rotations with the same SDK, simply
yielding after 3 ms of sends increased addressed delivery from 275
to 1,002 ms. Reads rose from 16.7 to 123.3 MiB because each partial
group triggered another full validation. Keeping the check open
over up to 16 yields recovered 269 ms, 16.7 MiB, and cut the
longest timer gap from 33 to 27 ms. The equivalent reattach gap
fell from 122 to 23 ms, but elapsed rose from 177 to 189 ms.
Compare a fixed group of ready sends with this time-based approach.
Check continuous arrivals for starvation as well as aggregate speed.

### Holding the closed runtime after a thousand assignments

Six fresh alternating pairs compared d5175bc with 8c5fb72 on
Node 26.14 and Btrfs. `lab/closed-heap.mjs` uses the tasks and
width from `scale-queue-1000`, a separate run ID and explicit
collections. All twelve runs completed 26,001 revisions. The driver
checked status and the last three events before and after close,
let the host go and reopened every saved result. See
`store-closed-pairs/{paired,series.json}`.

| Median | Release | Candidate |
| --- | ---: | ---: |
| Collected heap and buffers before close, MiB | 138.48 | 125.44 |
| Held after close and final queries, MiB | 138.29 | 98.01 |
| Of which array buffers, MiB | 22.38 | 0.33 |
| After dropping the host, MiB | 52.91 | 52.81 |
| Growth attributable to the held host, MiB | 85.36 | 45.20 |
| Queue wall / CPU, s | 30.77 / 37.57 | 29.03 / 35.28 |
| Event loop p99, ms | 15.04 | 13.30 |
| Replay to subscriber, ms | 190.00 | 195.46 |
| Close, ms | 17.87 | 18.94 |
| Through exit, wall / CPU, s | 44.24 / 56.99 | 43.38 / 53.69 |
| Peak sampled RSS, MiB | 574 | 539 |

The closed host's extra memory fell in all six pairs, by a median
factor of 1.89 (1.88–1.89, SD 0.005). This measures all changes
since release. The earlier single-change comparisons separate
the contribution from discarding writer state. CPU and peak RSS
also fell in every pair. Queue elapsed won four, median 1.05×
(0.92–1.17, SD 0.105). Close lost four and replay lost five.
Keep investigating replay. Peak descriptors stayed at 107 and
closed hosts held 22. Saved bytes rose from 76,126,001 to
76,170,304. The tests retained the history.

### Five turns on every worker in the same run

`store-long` extends that driver to five rounds on the same 1,000
workers. This is a capacity and retention check, one run per arm.
Each run reached 134,001 revisions, 5,000 results and 5,000 delivered
notices. The driver charged every collection and the benchmark's
verification pass, checked the final state and event cursor across
close, collected the dropped host and reopened the saved run.

| After each wait | Release, heap + buffers in MiB | 8c5fb72, MiB | Elapsed since driver start, s |
| --- | ---: | ---: | ---: |
| 1 | 139.58 | 127.00 | 26.5 → 27.0 |
| 2 | 201.51 | 194.52 | 58.0 → 56.1 |
| 3 | 265.85 | 257.32 | 90.2 → 87.2 |
| 4 | 331.32 | 320.88 | 125.6 → 118.7 |
| 5 | 394.40 | 382.56 | 162.4 → 154.6 |

The open history still grows by about 64 MiB per thousand
additional results. Close took 54 → 67 ms. Collected heap and
buffers immediately after close fell from 395.54 to 245.22 MiB,
including 111.72 → 0.33 MiB of buffers. After the queries they
occupied 394.69 → 244.50 MiB, after dropping the host 56.72 →
56.57. Both held 22 descriptors and reported no active resources
at that last sample. RSS remained high at 1,090 → 799 MiB.

Queue wall was 164 → 156 s, CPU **233 → 258 s** and event loop
p99 31 → 24 ms. Through independent verification and exit wall
was 325 → 320 s, CPU **417 → 442 s**, peak sampled RSS 3,834 →
3,153 MiB. The CPU increase warrants investigation. The full
subscriber replay alone still took 1,188 → 932 ms. See the
per-arm logs, reports and profiles beside `store-long/paired`.

### Continuous traffic to a real Pi parent

A fixed group of ready senders lets Pi yield after 3 ms without
rescanning the session after every yield. New deliveries wait for
their own group. We check the signal and session again before each
send, and a throwing transport fails only its own request. There is
no subscription, timer or conversation index left after the checks.
A check removes its group from the waiting map before it starts.
A later request gets a new view of memory and a fresh validation
of the saved bytes. A message in memory alone is still uncertain.

Three rotations in `sdk-send-groups` compared this approach with
the earlier shared check. On reattaching 128 messages after 10,000
entries, elapsed went 171 → 168 ms, longest timer gap 120 → 22 ms.
Explicitly waiting across yields took 190 ms, cutting groups at 64
took 184 ms. For 128 addressed requests elapsed went 275 → 277 ms
and the gap went 34 → 27 ms. There is little to gain from extra
coordination here.

`notice-flow` first required every single call to confirm success.
In the third release run, a read caught an incomplete record during
a simultaneous append. All 512 entries were present in the final
file. Keep this failed trial. For `flow-retry` and `flow-final`,
`lab/flow-retry.mjs` records each uncertain result, checks the
entire saved order before retrying, retries those IDs only and
checks again. It requires exactly one send, parent observation
and saved message per ID. One release call in the final 512 case
needed this recovery (message 7, pair 7). No candidate did.

The driver calls the Pi delivery port directly with an AgentSession.
It offers groups 4 ms apart and charges time spent waiting to issue
them, including the delay when synchronous work blocks the timer.
It includes the first saved check and any retries in elapsed. These
eight pairs omit the Piñata writer. All durations below are median
ms across fresh processes. The wait column takes the p95 within
each case. The gap column takes the maximum.

| Messages / prior entries / group | Elapsed | Paired median (range, SD) | Caller wait | Timer gap | Worst input delay |
| --- | ---: | ---: | ---: | ---: | ---: |
| 128 / 1,024 / 8 | 364 → 83 | 4.36× (3.88–4.63, 0.24) | 90 → 16 | 30 → 5.7 | 27 → 3.9 |
| 512 / 1,024 / 32 | 1,857 → 150 | 12.26× (11.03–12.78, 0.62) | 630 → 81 | 202 → 9.9 | 190 → 6.1 |
| 128 / 10,000 / 8 | 3,020 → 260 | 11.43× (10.48–12.64, 0.71) | 2,210 → 206 | 341 → 28 | 337 → 19 |

First dispatch for the smallest case rose from 0.95 to 1.04 ms.
The first caller finished sooner in all 24 cases. CPU in the
512-message case fell from 2,424 to 170 ms, bytes read from 241
to 5.4 MiB. Including initialization, verification, closure and exit,
the three cases took 5.98 → 1.22 s, 8.64 → 1.66 s of CPU,
526 → 265 MiB peak sampled RSS and 170 → 23 descriptors.
See `flow-final/paired` and the individual `trace.json` files.

### Follow progress all the way into the next request

A worker can send many updates during one coordinator turn. The
extension records the exact parent branch represented in the next
provider payload. It used to submit consumption receipts one at a
time. Each receipt reread the entire checkpoint, even when several
records in one write referenced the same bytes.

`lab/parent-progress.mjs` imports the released Pi surface test
fixture, with paths redirected to the tree under test. It starts
the extension, an SDK AgentSession and a real worker with a scripted
provider. While a coordinator turn is held, the worker sends a fixed
number of updates in groups. Every update must be uncertain and
absent from the parent until the turn ends. All must then appear
once, including on reopen. The following prompt must reach the
provider with every ID and a durable receipt for each, in the
actual order of entries, all with the same checkpoint. Finally the
worker finishes, its completion reaches the parent, the runtime
closes and the independent saved state must equal the live state.

Two rotations of `progress-designs` used 128 simultaneous updates
and 10,000 earlier parent entries. These medians in ms compare to
cc0350f. The read column measures process reads in MiB during the
second coordinator prompt.

| Design | End held turn | Next prompt to provider | Of which receipts | Read | Full case |
| --- | ---: | ---: | ---: | ---: | ---: |
| Earlier branch | 3,366 | 702 | 590 | 431 | 4,977 |
| Share intent and parent checks | 228 | 657 | 552 | 431 | 1,461 |
| Also submit 32 receipts at once | 246 | 484 | 382 | 431 | 1,279 |
| Verify each distinct reference once per write | 239 | 131 | 23 | 13.5 | 924 |
| New bulk API in groups of 32 | 236 | 131 | 25 | 13.5 | 932 |
| Bulk API in groups of 128 | 262 | 124 | 10 | 3.4 | 1,007 |

Keep the existing calls. Submit up to 32 in order and let the writer
group them. Drain every pending observation even if one fails. Check
every distinct digest before writing, reject conflicting lengths and
revalidate on the next write. Each notification still has its own
revision and independent consumption proof. No receipt can be inferred
from another marker or from an entry omitted from the actual payload.

Eight fresh pairs in `progress-final` compare the complete candidate
against the release. The interval to the next request starts when
the held coordinator response is released. It includes end-of-turn
processing, checks, two deliberate 4 ms timer sampling pauses and
the next prompt through entry to the provider. The full case includes
setup, preparing the prior history, both sessions, the scripted
responses, settlement, cleanup, reopened verification and a collection.
Results in ms. Ratios are paired, with range and SD.

| Updates / history / group | End held turn | Through next request | Paired median (range, SD) | Full case | CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 / 8 / 1 | 7.08 → 7.33 | 21.05 → 21.06 | 1.00× (0.83–1.13, 0.09) | 320 → 313 | 392 → 387 |
| 32 / 256 / 32 | 45 → 15 | 114 → 38 | 2.94× (2.63–4.04, 0.44) | 391 → 272 | 396 → 299 |
| 128 / 1,024 / 32 | 438 → 69 | 685 → 112 | 6.17× (5.42–6.90, 0.45) | 1,279 → 541 | 1,512 → 648 |
| 128 / 10,000 / 128 | 3,372 → 239 | 4,041 → 386 | 10.54× (9.58–11.09, 0.46) | 4,855 → 951 | 7,717 → 1,136 |

In the last case, sending through uncertainty took 409 → 217 ms.
The longest timer gap during the end of the held turn fell from
2,816 to 163 ms. The next prompt reached the provider in 663 →
134 ms. Receipts took 560 → 24 ms, 128 → 4 checkpoint checks
and 128 → 4 journal syncs. Completing the scripted answer took
676 → 144 ms from that prompt. Time before the first consumption
call rose 102 → 109 ms. The longest timer gap during the second
prompt rose 50 → 53 ms, closing rose 5.47 → 5.91 ms and collected
heap rose 55 → 60 MiB. Investigate context capture separately.

Across all four cases, including imports and exit, elapsed went
7.39 → 2.62 s, CPU 10.78 → 3.13 s, peak sampled RSS 753 →
285 MiB and peak descriptors 150 → 29. The single-update case is
flat. The 10.54× result applies to the interval between releasing
the busy coordinator and entering its next request. That full
case improved 5.09× (4.82–5.49, SD 0.26). No live model was timed.
See `progress-final/{paired,series.json}` and the per-case event
and sync times in `time-*.json`.

#### Five pairs with 512 progress updates

The same driver in `progress-final-long` increased the backlog
to 512. Sending in groups of 32 after 1,024 earlier entries took
1,572 → 838 ms through uncertainty. Releasing the parent through
its next request took 3,193 → 365 ms (8.84×, 8.52–9.62, SD 0.47).
The full case took 5,126 → 1,544 ms and 6,407 → 1,554 ms of CPU.

With 10,000 entries and groups of 128, sending took 2,400 →
854 ms. Ending the busy turn took 13,806 → 826 ms. From release
through the next request took 16,152 → 1,052 ms (15.48×,
14.71–15.53, SD 0.36). The next prompt itself took 2,299 →
212 ms to reach the provider. Receipts took 2,184 → 98 ms.
The full case took 19.22 → 2.31 s (8.14×, 8.13–8.62, SD 0.24)
and 29.82 → 2.46 s of CPU. The longest timer gap during turn end
fell from 12,155 to 672 ms. It rose during the next prompt from
54 to 60 ms. Collected heap rose from 60.3 to 63.5 MiB. Both
cases through exit took 24.86 → 4.46 s, 37.03 → 4.82 s of CPU,
2,182 → 304 MiB peak sampled RSS and 534 → 29 descriptors.

#### A coordinator returns to an interrupted run

`lab/sdk-notices.mjs` reopens a saved run with uncertain delivery
and attaches a Pi session. It verifies that Pi saw each new message
once, the reopened session agrees and a retry sends nothing. Each
case first copies the store and opens the SDK parent. The delivery
column times the runtime call through all its receipts. The full case
also includes preparation, checks, collection, exit from both sessions
and an independent open of the resulting store. A fault observer counts
journal syncs. That preserves individual line writes within each
group. Check ordinary grouped writes separately below.

All values are median ms. Reattach means one request for the whole
outbox. Addressed means simultaneous targeted requests. Serial
waits for each. Held includes a retry while the parent is busy
and another after it finishes. `notices-sdk` ran eight pairs
for the first five rows and `notices-sdk-wide` ran six for the
last four. Each row won every pair on delivery and full case.

| Method, count / history | First send | Delivery | Paired delivery (range, SD) | Max timer gap | Full case |
| --- | ---: | ---: | ---: | ---: | ---: |
| Reattach 32 / 8 | 7.7 → 9.7 | 27 → 19 | 1.47× (1.29–1.77, 0.18) | 6.8 → 5.6 | 317 → 254 |
| Held 32 / 256 | 2.0 → 3.1 | 162 → 37 | 4.37× (4.04–5.29, 0.40) | 5.2 → 5.3 | 363 → 212 |
| Reattach 128 / 1,024 | 13.5 → 17.1 | 458 → 62 | 7.51× (6.97–7.79, 0.31) | 313 → 7.3 | 1,085 → 488 |
| Addressed 128 / 1,024 | 2.1 → 2.9 | 584 → 67 | 8.73× (7.96–9.66, 0.60) | 12 → 5.5 | 1,161 → 471 |
| Serial 32 / 1,024 | 1.9 → 1.8 | 202 → 183 | 1.11× (1.04–1.26, 0.07) | 4.2 → 3.3 | 408 → 343 |
| Reattach 512 / 1,024 | 114 → 126 | 2,559 → 320 | 8.09× (7.50–8.47, 0.36) | 2,032 → 22 | 4,609 → 1,829 |
| Addressed 512 / 1,024 | 2.9 → 4.2 | 3,015 → 324 | 9.26× (8.98–9.65, 0.26) | 14 → 7.0 | 4,919 → 1,635 |
| Reattach 128 / 10k | 15.3 → 15.5 | 3,922 → 165 | 23.82× (23.52–24.84, 0.47) | 3,326 → 22 | 4,714 → 730 |
| Addressed 128 / 10k | 2.3 → 3.3 | 4,228 → 253 | 16.77× (14.44–17.31, 1.06) | 43 → 24 | 4,972 → 841 |

The first send often got later. For 128 addressed updates on
1,024 entries, the first completed caller moved from 568 to 46 ms
and p95 from 584 to 67 ms. Journal syncs fell from 132 to nine.
Sequential calls still needed 64 syncs and read 11.2 MiB on each
side. The two suites through process exit took 3.89 → 2.27 s and
19.73 → 5.50 s, CPU 5.13 → 3.29 s and 26.97 → 7.79 s. Peak
sampled RSS fell 298 → 261 MiB and 904 → 412 MiB. Descriptor
peaks fell 130 → 23 and 534 → 24.

In `notices-port`, six pairs isolated the Pi transport with an
SDK SessionManager and a small append stub. Checking 512 previously
saved IDs in one burst took 1,709 → 5.4 ms (307×, 287–338, SD 19).
It read 252 → 0.49 MiB. Including fixture setup, verification and
closure took 1,785 → 61 ms. That isolated result excludes the
runtime, actual Pi send and journal. A single new ID took 5.09 →
5.37 ms, with three wins. Serial confirmation of 64 improved from
220 to 182 ms. The important recovery question is what happens
after losing real replies and reopening both sessions.

#### Is the remaining turn-end pause necessary?

`turn-counter` wrapped the existing SessionManager operations and
subscribed to public parent events. In three rotations with 512
updates and 10,000 entries, the candidate made 513 calls to build
the session projection at turn end. Those calls took 655 ms.
Appending the 512 custom entries took 13 ms. The Pi 1.5 SDK queues
custom messages while streaming. At turn end it appends them and
refreshes the entire active context after each one. The 3 ms slices
in Piñata can yield between calls into Pi. They cannot interrupt a
synchronous loop inside the SDK.

I prototyped returning all the custom messages as drafts from Pi's
`turn_end` hook. Projection fell to two calls and 3.2 ms. Turn end
fell 857 → 178 ms and its longest timer gap fell 707 → 23 ms. End
of the held turn through the next request took 1,096 → 404 ms. The
same content reached the provider and all receipts survived reopen.
But the public SDK listener lost all 512 `message_start` and
`message_end` pairs and got 512 `entry_appended` events instead.
Other extensions could also miss pending messages in the boundary
preview. Reject this change. A supported bulk append preserving
pending state and event delivery would remove most of this pause.
See `lab/turn-probe.py`, `turn-counter/paired` and the event records
in `time-*.json`.

#### First dispatch versus a lost acknowledgment

`lab/sdk-lost.mjs` forces the transport to lose every reply after Pi
confirms delivery. It checks the uncertain state, closes the runtime
and the SDK session, reopens both, retries and requires zero further
sends. Two rotations in `lost-proof` still counted syncs with the
per-line fault observer. For 512 messages after 1,024 entries the
candidate got through the last intent sync in 92 ms. Its first owner
check finished 10 ms later. It then spent 19 ms admitting all 512
calls at the port before the first send. On release the first caller
proceeded almost immediately at that point.

Giving the first owner check a head start moved the first send
from 120 to 98 ms but took 154 instead of 141 ms to retry. Pacing
the owner reads in groups of 32 reached the first send at 90 ms,
but broke up the conversation checks. It read 12.6 instead of 0.9
MiB on retry and took 195 ms. A single proof of ownership for a
group took 103 and 136 ms. Keep fresh checks before each dispatch.

`notice-handoff` removed the fault observer. `lab/sdk-resume.mjs`
counts syncs at the journal handle with ordinary grouped writes.
Three rotations with 512 messages moved the first send from 119
to 111 or 102 ms when staging 64 or 128 intents at a time. In the
128-intent variant, giving the first owner check a head start
improved this further to 84 ms but slowed recovery for 128 updates
on a 10,000-entry parent from 40 to 64 ms. Check the larger group
alone. It bounds a list of fixed-shape dispatch transitions in
one existing transaction. The outbox still waits for every intent
to become durable before making any send.

#### Recovery after every send loses its reply

`resume-outbox` used eight rotations of three fresh processes each
on Node 26.14 with Pi 1.5 and Btrfs. It kept the release, the
32-intent candidate and a version staging 128 intents per write.
The last version used the same runtime calls, owner checks, transport,
record format and individual revision order. Going from 32 to 128
cut the median first send from 103 to 83 ms for the 512 case,
15 to 11 ms for 128 on 1,024 entries, and 13 to 10 ms for 128
on 10,000. Each won all eight comparisons. Keep 128 for this one
operation. Adjacent targeted calls and consumption still use 32.

Below, compare release and the retained version in ms. First attempt
ends with the durable uncertain receipts. Retry begins **after**
reopening both sessions and checking their state. The full case
includes the initial copy, both attempts, the reopen in between,
checks, shutdown and saved verification. Every retry and full case
improved in every pair. Each retry issued zero messages.

| Updates / history | First send | First attempt | Retry | Paired retry (range, SD) | Full case |
| --- | ---: | ---: | ---: | ---: | ---: |
| 32 / 8 | 6.56 → 8.69 | 26 → 17 | 14.6 → 7.2 | 2.15× (1.71–2.35, 0.21) | 409 → 340 |
| 128 / 1,024 | 10.35 → 10.87 | 430 → 51 | 363 → 22 | 16.68× (14.04–18.56, 1.48) | 1,602 → 691 |
| 512 / 1,024 | 85.53 → 83.07 | 2,508 → 255 | 2,263 → 131 | 17.15× (14.24–18.61, 1.39) | 7,749 → 2,509 |
| 128 / 10,000 | 12.82 → 9.90 | 3,908 → 162 | 3,748 → 42 | 90.40× (77.01–93.09, 5.27) | 8,689 → 989 |

The last case spent 6,286 → 46 ms of CPU and read 433 → 3.4 MiB
on confirmation after reopening. The longest timer gap including
reopen fell from 3,292 to 52 ms there and 2,057 to 249 ms on the
512 case. The first call to Pi took an extra 2.13 ms on the small
32-message case in all eight pairs. All four cases together
through exit took 18.95 → 4.98 s, 27.20 → 6.77 s of CPU,
854 → 412 MiB peak RSS and 534 → 23 observed descriptors.
See `resume-outbox/{paired,series.json}` and `counts.json` for
timestamps at each boundary.

Node 24.19 passed `npm run check` and 245 focused tests in
`logs/receipts-final.{check,focus}`. These include a failure after
syncing the last of 129 intents. Only 128 were visible live,
all 129 were on disk with the owner retained and no message went
out. A lost receipt sync also kept all three affected receipts off
the live projection and retained the proofs for recovery. Other
cases cover a late reply after consumption, duplicates, a bad
neighbor, close during a claim, same-length edits, partial files,
session switches, reentry while reading, abort before send and
delivery of a shared parent checkpoint before the provider sees
the updates. The independent storage tests include edited child
artifacts and conflicting sizes within the same group.

#### A larger interrupted outbox

`resume-heavy` repeated the lost-reply protocol with 512 completions
and 10,000 prior entries. Six alternating fresh pairs kept all
53,248 revisions and closed. After reopen, retrying every ID with
no duplicate send took 16,031 → 161 ms, paired median 100.23×
(92.78–104.00, SD 4.08). This narrow result is sensitive to which
side of 100 a sample falls on. Confirmation used 29.79 → 0.20 s
of CPU and read 1,903 → 3.83 MiB. The first send took 104 → 102 ms
and the first attempt through uncertainty took 16.94 → 0.78 s.

From the initial request through both closures in between,
reopening and verifying all receipts took 33.98 → 1.68 s
(20.21×, 19.03–20.68). The longest timer gap was 15.43 → 0.25 s,
p99 loop delay 134 → 18 ms. With fixture preparation and final
checks the case took 36.36 → 3.45 s. Charging imports and process
exit too gives 36.90 → 3.97 s (9.28×, 9.02–9.67, SD 0.25), CPU
64.55 → 5.29 s, peak sampled RSS 2,347 → 430 MiB and 534 → 23
descriptors. Repeat before drawing a conclusion about the retry
ratio. All five implementation files in this arm match the branch.

#### Twelve pairs with the same 512 lost replies

`resume-heavy-repeat` added six pairs starting with the other
arm. The driver and each arm's source digests matched the first
six pairs. The experimental engine also matched 122b7d7 throughout.
`resume-12` links the original cells in order. Recompute with
`python3 -I lab/paired.py resume-12 notices` from this evidence root.
The median of the paired ratios can differ from the ratio of medians.

| Boundary in ms | Release | Candidate | Paired ratio (range, SD) |
| --- | ---: | ---: | ---: |
| First send | 97.62 | 98.21 | 1.02× (0.93–1.07, 0.045) |
| First attempt, all replies lost | 16,785 | 782 | 21.57× (20.15–23.74, 1.08) |
| Retry after both stores reopen | 15,984 | 156 | 103.38× (92.78–111.67, 5.68) |
| Initial request through verified recovery | 33,736 | 1,665 | 20.26× (19.03–21.69, 0.68) |
| With setup and final checks | 36,118 | 3,370 | 10.66× (10.13–11.14, 0.28) |
| With imports and process exit too | 36,592 | 3,882 | 9.46× (8.92–9.88, 0.29) |

All twelve pairs recovered without duplicate sends and won on
the last five measures. Only confirmation after reopen crossed
100× at the median. Process CPU fell from 63.87 to 5.24 s and
sampled peak RSS from 2,346 to 430 MiB. Peak descriptors were
534 → 23. Between the first attempt and verified recovery, logical
reads fell from 3,839 to 42 MiB and p99 event loop delay from
120 to 18 ms. The longest timer gap fell from 15.24 s to 243 ms.
A user can still notice that pause.

#### Check normal streaming with the final group sizes

`progress-latest` repeated the busy parent test with d5175bc and
122b7d7 in six fresh alternating pairs. Time from releasing the
parent until the next provider request still improves with a
busy session. One notice shows no reliable benefit.

| Notices / history / burst | To next provider in ms | Paired ratio (range, SD) | Whole case in ms |
| --- | ---: | ---: | ---: |
| 1 / 8 / 1 | 20.89 → 21.57 | 1.00× (0.85–1.04, 0.07) | 323 → 324 |
| 32 / 256 / 32 | 110 → 38 | 2.93× (2.76–3.55, 0.35) | 383 → 287 |
| 128 / 1,024 / 32 | 678 → 107 | 6.53× (5.95–8.38, 0.84) | 1,266 → 549 |
| 128 / 10,000 / 128 | 3,944 → 384 | 10.19× (7.26–10.61, 1.27) | 4,823 → 984 |

For the last case, drain lag fell from 2,716 to 168 ms but read
lag rose from 48 to 50 ms. Closing took 5.51 → 5.75 ms. All four
cases through exit took 7.39 → 2.72 seconds (2.75×, 2.58–3.01,
SD 0.14). CPU fell from 10.43 to 3.12 seconds, peak sampled RSS
from 758 to 286 MiB and peak descriptors from 150 to 29.

### Revisit CPU after settlement

`lab/retained-profile.mjs` repeats the long-host study
with the storage and conversation changes through `qb-complete`.
`rr-pilot` checks the recorder. `rr-md` profiles four
rounds of 256 assignments. `rr-lg` profiles three rounds
of 1,000. Reopen from disk after checking the held runtime
and dropping the last strong reference. One diagnostic run
per arm with V8 profiling and GC samples. A directory search
in the old results overlapped part of the first candidate
run at 1,000. Keep these observations out of speed claims.

| 1,000 per round | v0.2.2 | Branch |
| --- | ---: | ---: |
| Queue wall s | 104.66 | 101.78 |
| CPU s | 155.18 | 154.90 |
| Round CPU s, including system time | 40.76 / 56.34 / 53.92 | 39.06 / 54.37 / 58.59 |
| Loop p99 ms | 25.49 | 19.87 |
| Heap and buffers after wait three, MiB | 267 | 257 |
| After close, MiB | 267 | 176 |
| After dropping host, MiB | 57.72 | 57.95 |
| Family elapsed / CPU s | 182.41 / 255.60 | 170.83 / 241.55 |
| Peak family MiB | 2,004 | 1,914 |

At 256, family elapsed was 47.22 → 43.98 s,
CPU 64.16 → 56.84 s. No survivors, up to 107
descriptors per family. The CPU loss after five rounds
remains unresolved. In `rr-lg` the last round alone
cost an extra 4.67 CPU seconds. Both arms took more
minor faults as the run grew, from about 177k in the
first round to 679k and 663k in the third. On the
branch, GC samples rose from 1.71 to 4.22 s, joining
checkpoint buffers from 0.33 to 1.43 s, total capture
from 0.68 to 1.70 s. Release also spent 1.38 s in
buffer concatenation that round. GC samples and GC
observer durations differ. See `round-*.cpu` and
`round-*.json`, including individual follow-up timings.

Test the actual checkpoint writer with the same input
at the same 256-revision spacing. Aim to halve
repeated CPU and reduce p95 input wait below 5 ms.
Require every byte of v1 output to match. Keep sync,
atomic publication, the owner check, error behavior,
the interval between checkpoints and recovery from
older histories. Try direct vector writes against
smaller contiguous groups, identity checks and tracking
only edited groups. Protect the first checkpoint and
small runs. Charge retained memory and cleanup.

#### Stop joining the entire checkpoint

`lab/rr-pack.py` and `lab/rr-dirty.py` build
alternatives to `qb-complete`. Read the same
`store-long/store-final-1/runs/retention-1000-5`
journal sequentially. Check each transition, stage
it and apply the publication with the existing reducer.
Write the initial checkpoint and then one every 256
revisions through the existing synced, atomic file
replacement. The driver supplies a trusted header
from the fixture in place of a separate store and
owner. Exclude replay, independent file checks and
explicit GCs from checkpoint timings. Include all
of them through exit. Input is the delay delivering
lines from an independent Node process at 2 ms
intervals, restricted by their send time. A slow
read after a write can still affect this measure.

`rr-proof-large` checks the final file at 134,001
revisions against the archived checkpoint. `rr-pieces`
and `rd-prove` compare all written bytes with
`JSON.stringify` after an independent full schema
parse. All controls and variants matched. `rr-broad`,
`rd-test` and `rr-large` check every digest including
the intermediate files. The last set has CPU profiles.
These runs also hash a just-written file between each
measurement. In `lab/rr-phases.mjs` V8 could release
the writer before the final GC. Discard those heap
figures. `lab/rr-owned.mjs` keeps both projections,
the encoder and the snapshot owner live and checks
their identity or revision after the final collection.
`rr-owned-{4097,80001,134001}` repeats the controls
with just the final file check.

`rr-prototypes` uses that method. Six fresh rotations,
Node 26.14.0 on tmpfs. First write at 100,353.
24 further writes through 106,497. Every final SHA-256
matched. Read each column as the median over processes.
All times in ms, heap and buffers in MiB.

| Design | Cold / input p95 | Later writes / CPU | Later input p95 / p99 | Capture / I/O | Held heap + buffers | Exit / CPU | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.2.2 | 595 / 188 | 1,767 / 3,846 | 30.64 / 41.90 | 797 / 542 | 105 + 43 | 4,815 / 8,781 | 514 |
| Earlier branch | 477 / 4.1 | 1,472 / 3,429 | 17.3 / 21.2 | 466 / 544 | 104 + 43 | 4,373 / 8,151 | 475 |
| Send individual row buffers, `rr-raw` | 467 / 3.0 | 1,149 / 1,211 | 1.9 / 3.7 | 436 / 713 | 105 + 43 | 4,004 / 5,448 | 414 |
| Group 64 and retain row spans, `rr-piece` | 431 / 3.0 | 605 / 664 | 2.2 / 4.1 | 201 / 405 | 100 + 50 | 3,404 / 4,826 | 407 |
| Omit speculative row copies, `rr-bare` | 315 / 3.1 | 585 / 641 | 2.13 / 3.8 | 185 / 405 | 77 + 50 | 3,228 / 4,532 | 397 |
| Track every edit, `rd-vector` | 329 / 3.1 | 451 / 473 | 1.40 / 2.58 | 57 / 394 | 79 + 50 | 3,136 / 4,438 | 391 |

In the last arm the 24 writes were 3.93× as fast
as on release (3.64–4.71, SD 0.38), CPU
fell by a factor of 8.19 (7.57–9.36, SD 0.64), and
input wait at p95 by 22.32 (18.15–27.55, SD 3.70).
The full process improved 1.54× (1.49–1.72, SD 0.08).
All six pairs won each comparison. Against `rr-bare`,
tracking edits saved 23% on writes (1.29×, 1.22–1.36,
SD 0.05) and only 3% through exit (1.03×, 1.01–1.04).
It needs a positional index, a record of every in-place
change and an order check for new integer keys. Cold
CPU rose in five pairs. All peaked at 46 descriptors.
See `paired` for every direct comparison and both SDs.

In the two `rr-native` rotations on the checkout
filesystem, 16 writes through 134,001 revisions
still charged about 733 MiB to each process.
System CPU rose from 452 ms on the branch to 541
with individual rows. Grouping brought it down
to 124 ms and tracking used 137. Total wall for
those writes was 1,492 → 361 ms from release to
change tracking, minor faults 198k → 1.2k. Keeping
the complete v1 projection puts a floor on bytes
written, even with zero encoding work.

#### Where the extra buffer bytes went

`lab/rs-simpler.py` compares storing whole blocks,
revalidating an edited group, concatenating text,
writing each string to a dedicated allocation and
copying row spans to such an allocation. `rs-check`
verified all 14 arms against full parsing. In the
single `rs-cost` trials through 134,001, packing
64 rows with `Buffer.concat` left 62.61 MiB of
buffers. The allocation pool could keep temporary
neighbors alive. Copying to independent backing
storage reduced that to 46.44 MiB. At revision
24,577 in `rs-smaller` it was 13.54 → 9.79.
Revalidating a full group on any edit used
1,227 CPU ms across 32 writes at the larger size.
Reusing row spans and copying to an independent
buffer took 971. See `rs-weak`, `rs-simple`
and `rs-slow`. No change to the on-disk bytes.

#### A receipt can span an entire team

`rs-prior` links the immutable 10,000-child example
from `perf-v2-20261213/many-sample-fixture`. Two
rows take up 9.24 MB of the 37 MB checkpoint. Both
include a list of targets and their resolved grants.
The control transition carries the same receipt
schema and payload digest as the initial acceptance.
In `rs-children` dropping the copy also lost the
evidence that the receipt wrapper had been checked.
First-write p95 input rose from 57 to 90 ms. Reject
that shortcut. Use only the exact frozen wrapper
from the matching validated publication, in schema
order, including the digest. Keep schema validation
on any miss.

`lab/rt-slice.py` separates those proofs from the
size of the work between yields. `rt-prior` compared
ten arms at all five writes against full parsing and
the archived final file. `rt-children` ran three
rotations with just the final check. All hashes
matched. Exploratory medians for the first write at
5,926 and 16 further writes through 10,022. Times in ms.

| Variant | Cold | Cold input p95 / max | Later writes / CPU | Later input p95 / max |
| --- | ---: | ---: | ---: | ---: |
| Earlier branch | 376 | 50.49 / 69.21 | 1,162 / 1,677 | 16.07 / 21.90 |
| Groups with both receipt proofs | 241 | 28.42 / 40.27 | 567 / 672 | 4.43 / 7.95 |
| Also yield between receipts | 239 | 15.06 / 21.26 | 551 / 683 | 4.38 / 6.88 |
| Split receipt arrays | 232 | 2.60 / 9.12 | 553 / 714 | 4.48 / 7.12 |
| Also split latest assignments, direct strings | 223 | 2.23 / 4.23 | 604 / 688 | 2.35 / 4.17 |
| Split arrays and track edits | 223 | 2.89 / 11.13 | 439 / 474 | 4.06 / 7.71 |
| Also split latest assignments | 226 | 2.37 / 5.13 | 473 / 515 | 2.30 / 4.79 |

`lab/rs-family.mjs` reruns the four earlier
`row-released` cases with the same test, changing
relative imports to the trial tree. `rs-family-smoke`
checks the harness. Two `rt-sends` rotations
put the longest 1 ms timer interval during 256
messages at 14.25 → 5.32 ms with both splits and
tracking. Through verification at 10,000 peers,
1.61 → 1.62 s. The first host checks are in
`rt-host-small` and `rt-host-one`, one run per arm.
At 1,000 assignments queue CPU fell 33.56 → 26.98 s
but wall rose 26.54 → 29.09 s with tracking. Splitting
without tracking took 26.77 s and 27.45 CPU s. No
remaining handles after close. Local formatting
overlapped part of the first two queue trials.
Use those as diagnostics only. Try the simpler
grouped writer first, including the latest-assignment
numbers in the same encoding path as the other tables.

#### Put grouped writes behind the existing owner check

The candidate keeps groups of up to 64, numbered
by their position within each table. Check the key
and row at each position before reuse. On an edit,
reuse encoded spans for the other entries. Keep a
private buffer per group and pass the vector to
the same staged write, sync, rename and directory
sync. Public `encode` returns a fresh buffer. Split
long validated receipt arrays at 128 items and
handle latest-assignment numbers just like other
table rows. Leave the reducer and its hot path
alone. The writer still visits the keys each time.
A public frozen snapshot and a writer's current
publication have different ownership. Raw input
and invalid table shapes go to the full parser.
Each private row needs either a matching validation
proof or a parse by that table's schema. An ordinary
read can still ask for its own frozen snapshot.

The first implementation reused the previous
groups across owners. In `logs/ru-owner-red`, the
same row changed before a second writer received
it. The encoder returned old bytes. Scope the cache
by the snapshot owner and keep immutable views
separate. A weak key allows disposal before store
shutdown. `logs/ru-owner-after` checks the repair,
including an invalid edit. `ru-first-*` belongs
to the discarded implementation. The first attempt
to report that test on Node 24 only named its file.
The in-process test reporter shows the actual
failure.

`lab/p2-scoped.sh` and `logs/ru-scope*` cover
check, 253 tests on Node 24.19.0 and 93 on each
of 22.19.0 and 26.14.0. A new test forces a zero
write and a short write inside a vector, edits
adjacent groups, fails after a partial write and
at sync, retries and verifies the complete old
and new files. Another checks both 257-target
receipts against a full parse. The existing
publication-change, owner-loss and recovery tests
still pass. `ru-scope-{team,gold}` checks independent
full parsing on the original team and the 1,000
worker history. Exact bytes at every position.

Six interleaved Node 26.14 rotations ending at
4,097 on tmpfs (`ru-scope-4097`). First write
58.88 → 29.81 ms. The eight subsequent writes
took 61.06 → 28.54 ms, 2.13× (2.04–2.67, SD
0.24). CPU 81.48 → 35.84 ms, input p95 5.44 →
1.90 ms. Exit 492 → 416 ms (1.18×, 1.14–1.36,
SD 0.08), CPU 761 → 652 ms, peak 204 → 195 MiB.
All six wins. `ru-scope-134001` also showed lower
elapsed, CPU, peak and input wait in all six,
as did the medians of `ru-scope-repo` ending at
80,001 on Btrfs. A separate focused test and a
disk-usage scan overlapped parts of those longer
sets. Repeat them in isolation before attribution.

#### What did grouping save on its own?

`lab/p2-isolate.sh` rotated v0.2.2, `ux-checked`
(code at 6dc236b) and `ru-scoped` (204073d) six times.
Node 26.14.0, fresh processes. Replay the same journal
and replace the checkpoint every 256 revisions. Keep
state and writers reachable. Compare all final hashes
and recheck the source for the team. Time pipe delivery
for lines sent every 2 ms during the measured writes,
even when received later. Exit also charges replay,
collection, the pipe child and cleanup. All 54 final
files matched their respective controls. No surviving
children. Medians in ms, memory in MiB.

| End / storage | Build | First / input p95 | Later writes / CPU | Later input p95 / p99 | Held heap + buffers | Exit / CPU | Peak |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 134,001 tmpfs | v0.2.2 | 1,012 / 344 | 2,659 / 6,008 | 36.10 / 48.30 | 127 + 54 | 7,371 / 13,523 | 546 |
| 24 more after 127,857 | Earlier branch | 622 / 5.96 | 2,263 / 5,586 | 24.64 / 30.20 | 126 + 54 | 6,074 / 12,079 | 529 |
| `ru-iso-large` | Grouped | 399 / 2.89 | 779 / 816 | 2.18 / 3.99 | 92 + 46 | 4,533 / 6,350 | 450 |
| 80,001 Btrfs | v0.2.2 | 515 / 160 | 1,240 / 2,050 | 29.06 / 37.94 | 83 + 33 | 3,795 / 5,946 | 455 |
| 20 more after 74,881 | Earlier branch | 388 / 4.33 | 1,040 / 2,028 | 14.04 / 16.56 | 82 + 33 | 3,459 / 5,805 | 441 |
| `ru-iso-repo` | Grouped | 257 / 3.00 | 407 / 308 | 2.62 / 4.31 | 62 + 28 | 2,606 / 3,545 | 339 |
| 10,022 team tmpfs | v0.2.2 | 464 / 85.13 | 1,406 / 2,493 | 34.13 / 39.90 | 97 + 36 | 41,758 / 45,183 | 683 |
| 16 more after 5,926 | Earlier branch | 362 / 51.64 | 1,141 / 1,673 | 15.52 / 18.68 | 97 + 36 | 3,104 / 5,050 | 456 |
| `ru-iso-children` | Grouped | 253 / 2.23 | 485 / 584 | 2.34 / 3.81 | 74 + 35 | 2,249 / 3,456 | 398 |

At 134,001 the 24 later writes sped up 3.29×
(2.36–4.49, SD 0.77). Input p95 during those writes
improved 16.38× (12.75–21.41, SD 3.14) and exit
1.58× (1.38–1.90, SD 0.19). First-write p95
improved 111.36× (91.45–138.92, SD 20.33).
Most of that first improvement predates grouping.
Against the earlier branch alone the factors are
2.69, 10.69, 1.34 and 2.06 respectively. Minor
faults for the 24 writes fell from 293,943 on
release to 1,690.

On Btrfs later writes improved 2.93× (2.51–3.16,
SD 0.25), input p95 11.10× (9.59–12.10, SD 0.95)
and exit 1.45× (1.37–1.46, SD 0.04). On the
10,000-child team, 2.93× (2.82–3.11, SD 0.10),
14.57× (14.04–16.59, SD 1.02) and 18.57×
(18.40–18.83, SD 0.18). Earlier changes to
replay account for most of that last result.
The incremental exit gains were 1.30× and 1.38×.
Every pair improved on those measures. See each
set's `paired` for all metrics, including maxima.
Delivery after a write can wait on further replay.

`ru-follow-messages` checks the same three builds on
four real message workloads. Six rotations. The
256 sends to a run with 10,000 peers took 1,188 →
217 → 215 ms. The longest 1 ms timer interval during
sends was 40.19 → 14.37 → 4.91 ms. Through verification,
3,493 → 1,556 → 1,473 ms. At 10,001 peers with 64
sends, 2,243 → 1,219 → 1,222 ms. No clear incremental
gain in that case. Through exit for all four, CPU
14.12 → 6.33 → 5.96 s, peak 528 → 410 → 441 MiB.
The new peak is higher than the earlier branch.
All checks matched. A local documentation check
overlapped part of this set. Use it as a cross-check.

#### Back to eight slots and 1,000 assignments

`ru-scale-big`, eight alternating pairs. Clean
d5175bc and 94ad7e1, same dependencies and
unchanged benchmark, Node 26.14.0, Btrfs, lean
in-process scripted provider and detached viewer.
The first launch of the driver stopped at the
clean-tree check on the dependency link. Excluded
that link locally in the test clone as on the
release tree. See `lab/p2-scale-check.sh`, `big.stats`,
`big.summary`, `big.load-details` and the individual
cells. The changes include earlier work on settlement,
publication and history. Use the three-way comparisons
above to isolate the encoder.

Cell wall includes delivery and close. Memory in MiB
is the sampled host peak and change in collected heap.
The wrapper includes startup, warm-up, checks, all
three workloads and exit. Paired ratios refer to wall.

| Work | Wall s | Ratio (range, SD, wins) | CPU s | Loop p99 ms | Peak | Heap |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| 256 parents, one child | 5.24 → 4.61 | 1.12 (0.83–1.49, 0.21, 5) | 6.46 → 5.70 | 14.52 → 14.57 | 255 → 238 | 10.42 → 10.49 |
| Eight batches of 64 | 13.34 → 10.14 | 1.30 (0.76–1.55, 0.27, 6) | 15.58 → 13.37 | 21.86 → 21.12 | 340 → 317 | 25.78 → 24.23 |
| 1,000 queued | 30.07 → 26.44 | 1.15 (1.02–1.32, 0.10, 8) | 38.91 → 28.40 | 14.71 → 12.07 | 380 → 306 | 39.44 → 28.34 |
| Wrapper and descendants | 81.22 → 73.40 | 1.07 (0.98–1.18, 0.08, 6) | 93.97 → 81.87 | — | 697 → 678 | — |

All 48 cells finished with complete usage, released
leases, confirmed close and all syncs accounted for.
Peak observed descriptors across each process tree
were 161 on both sides. No observed survivor. For
the queue, 26,001 committed revisions, 24,610,043
journal bytes and 8,007 artifact syncs in every cell.
The checkpoint sync count had median 101 on both.
Its busy time was 302 → 296 ms. Journal sync p95
was 1.25 → 1.20 ms, paired ratios 0.40–2.44.
Machine-wide I/O pressure during work varied from
459 to 763 ms on release and 462 to 719 ms here.

For the following attribution use each worker's
first committed Preparing event to first request
and committed outcome to settlement. Exclude everything between request and
outcome, including the effects of coordinator load.
Those two coordination intervals made up 62–64% of
summed occupied time for the queue, at least 58%
in both dependency tests. This measures overlapping
worker time. It cannot explain individual seconds
of wall by addition.

- Queue, p95 in ms. Preparing to request 102 → 80,
  request to outcome 115 → 90, outcome to settlement
  108 → 82, cleanup 25 → 21 and notification 26 → 21.
  The full committed subscription and disposal took
  221 → 7 ms. CPU improved 1.32× (1.14–1.42, SD 0.10)
  and loop p99 1.23× (1.09–1.42, SD 0.11).
- Capacity wait p95 fell 24.73 → 21.07 s. The estimated
  occupied slots, summed Preparing to settlement time
  divided by command to final settlement time, went
  from 7.57 to 7.48. All 16 cells reached eight
  concurrent assignments. Pair the first settlement
  with the ninth launch and continue in time order.
  Median refill gap rose 5.55 → 6.14 ms. The p95 fell
  16.76 → 13.32 ms with four wins.
- **First results remain a risk.** Queue admission median
  rose 767 → 854 ms. The first request took 835 → 924 ms,
  first settlement 977 → 1,049 ms (0.93×, 0.33–1.69,
  SD 0.40, three wins). The last settlement improved
  29.79 → 26.32 s, all eight wins. The spread of the
  first times was large relative to the difference.
- Dependency release to request p95 for eight batches
  fell 1,183 → 854 ms (1.30×, 0.72–2.11, SD 0.42,
  seven wins). For the sole join, 44 → 38 ms with
  four wins. The fan-in wall gain is uncertain.

#### Five batches after grouping the checkpoint

`ru-retained`, one long host per build, in order.
Node 26.14.0, Btrfs, lean shared checkout, eight
slots, one initial command for 1,000 and four times
1,000 follow-ups, no viewer. This is a resource
check. For paired times use the shorter queue above.
`lab/ru-once.py` checks each batch and writes
`ru-retained/summary`. The earlier `paired.py closed`
reader expects every row to have a memory total.
This instrument also records timings between censuses.

| Measurement | Release | 6dc236b | 204073d |
| --- | ---: | ---: | ---: |
| Collected heap + array buffers after waits 1–5, MiB | 139, 202, 266, 331, 395 | 126, 194, 258, 321, 381 | 107, 153, 196, 236, 276 |
| Of that, buffers after wait 5 | 112 | 114 | 47 |
| After closing, still queryable | 396 | 246 | 244 |
| After dropping the host | 56.8 | 57.0 | 57.1 |
| RSS at that point, MiB | 841 | 959 | 861 |
| Through close, wall / CPU s | 168 / 246 | 155 / 257 | 138 / 159 |
| Loop p99 ms | 31.77 | 24.30 | 12.95 |
| Last batch CPU s | 53.80 | 64.47 | 30.43 |
| Last batch GC total / max ms | 1,176 / 61 | 1,694 / 27 | 397 / 11 |
| Last batch command p95 / p99 ms | 33 / 95 | 32 / 77 | 29 / 41 |
| Full subscription ms | 1,256 | 33 | 42 |
| Independent reducer s | 149.56 | 146.50 | 141.96 |
| Wall / CPU through verification and exit s | 335 / 436 | 317 / 441 | 295 / 335 |
| Peak observed family RSS MiB | 3,820 | 3,415 | 3,152 |

By the fifth batch the grouped build took 27.96 s,
up from 25.20 s in the first batch. On release
that was 37.46 s, up from 27.91. Counts differ
between first and later batches. Minor faults during
the fifth fell from 1,190,187 to 20,959. Retained
disk use stayed at about 386 MiB. The benchmark's
independent reducer runs after close, one immutable
step per frame. It accounts for nearly half the
elapsed time here. Include it when comparing whole
processes. Do not charge that check to the last worker.

The open run still grows. It keeps the projection,
134,001 request entries and 36,007 artifact records.
After closing, the branch kept the request entries
and zero artifact cache entries. While waiting, one
subscriber, 23 open descriptors including the census,
no outstanding progress, cancellation watchers, active
workers or queued delivery at each boundary. After
closing, no subscribers and 22 descriptors, one above
the cold census. No observed survivor. After dropping
the run and collecting, the difference from cold was
about 10 MiB in all three. The process kept much more
resident memory. RSS did not converge to cold levels.

Each host served the same digest on repeat for its
own status and three tail events, with 5,000 results
and 5,000 delivered notices. Reopening the saved run
verified the result count, revision 134,001 and last
three events. Usage complete and leases released in
every run.

### A cancellation receipt can arrive two seconds before its result

`ic-runtime-live-1000-8` in the [control trials](#control-receipts-results-and-inspection-on-disk)
still needed 1.91 s after the last acknowledgment.
One worker was waiting on the coordinator. The
pump takes two cancelled assignments at a time
when any worker is active. It publishes their
result artifacts, then appends their settlements.
That leaves up to 500 separate writer turns for
1,000 results, even when many cancellations are
already durable.

Try three changes separately. Find an exact
target without scanning every follow-up. Let
adjacent coordinator cancellations for queued
assignments share one sync, as steering already
can. Vary just how many cancelled assignments can
finish per turn. Keep reservations, execution
capacity and concurrency unchanged. Aim to cut
the tail below 500 ms without delaying single
requests, steering, or the first signal to a
running worker. Measure the full run with an
independent producer writing every 2 ms.

#### Separating control cost from publication cost

`lab/if-build.py`, Node 26.14, one process
per variant. The reference for isolating these
changes is 87cf329 (`ic-tested`). In
`if-existing-{children,leaf}`, one worker has
4,096 queued assignments. No nested workers.
The children case requests descendant cancellation.
The in-memory writer took 8,270 ms on release,
1,036 on the reference and 198 with direct
assignment lookup. Without descendants the three
times were 8,307, 989 and 195. Keep the general
search for actual descendants. Retain the rule
that an ended assignment with unconfirmed cleanup
can still receive a cancellation.

`if-bursty` uses Btrfs, 1,000 distinct queued
assignments and one live worker. Await each eight
command replies. Every 32 assignments, steer the
live worker and time delivery to the scripted
backend and its durable consumption checkpoint.
Result time starts at each cancellation. Wall
here starts at the first request and ends after
the live worker settles. Times in ms, single
trials to select further experiments.

| Control sync | Results per turn | Ack p95 | Result p95 | Input to backend p95 | Consumption p95 | Pipe p99 during requests | Wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reference | 2 | 14.96 | 1,813 | 37.32 | 56.77 | 1.77 | 3,653 |
| Separate | 16 | 20.83 | 68 | 37.64 | 76.72 | 1.95 | 2,336 |
| Share after first | 2 | 12.16 | 1,819 | 26.46 | 37.36 | 2.19 | 3,094 |
| Share all eligible | 2 | 11.71 | 1,806 | 23.26 | 52.64 | 2.33 | 2,949 |
| Share all eligible | 4 | 10.10 | 917 | 14.29 | 31.34 | 2.31 | 1,785 |
| Share all eligible | 8 | 18.97 | 692 | 36.95 | 54.39 | 2.50 | 2,053 |
| Share all eligible | 16 | 23.09 | 62 | 34.91 | 67.06 | 2.42 | 1,802 |

The last row gave fast results but lost on
acknowledgment and consumption. `if-ones` with
one outstanding request gave 5.80 → 7.92 ms
ack p95, wall 3.76 → 4.41 s. With 32 at once
(`if-heavy`) it gave 70.51 → 22.23 and
6.30 → 1.13 s. With eight live cancellations
interspersed in 1,024 at width 16
(`if-stop-live`), the signal p95 fell from
34.41 to 31.25 and live settlement from
185 to 101. Stop position cycles through
the first, middle and last request of a group.
Test explicit boundaries around a live request,
one owner check for an atomic group before the
normal append checks, and smaller publications
while a stop or delivery is pending.

`if-order` compared release, the reference,
`if-tail8` and `if-all8`. Each matched on
372 replies and reads, including 20 rejections,
34 retained views, replay, 18 retries after
reopening and the original journal bytes after
retry. All wrote 323 frames. The number of
journal syncs was 319, 319, 171 and 143.
`if-crash` tested all four with throws and
abrupt exits at both sides of write, sync and
directory sync after at least 1, 4 and 9
control writes. All 144 cases recovered a
contiguous prefix, preserved the owner evidence,
refused premature takeover and gave the same
ten revisions after retry. A throw exposed
only acknowledged revisions in memory.

#### Keep a live cancellation out of the group

`lab/is-checks.py` splits a run of queued stops
as soon as a command for a live worker arrives.
Check the target again at the writer since it can
start while waiting. Keep ordinary commands,
steering, descendant searches, exact retries and
ineligible requests on their original paths.

One profile (`is-stop`), 1,024 stops, eight of
them live. p95 signal / settlement for the live
workers was 35.94 / 185 ms on 87cf329, 39.80 /
116 ms sharing the sync for groups of up to 16,
27.61 / 89 ms also separating live requests at
enqueue time. Checking ownership only once for
a whole group gave 26.33 / 90. Keep all checks.
There is a cost in input delay. Pipe p99 went
1.40 → 3.17 → 4.11 → 3.45 ms.

`lab/it-measure.mjs` tracks the span of the
writer, artifact publication, encoding, append
and projection steps during each input delay.
Spans include waits and can overlap. `it-steer`,
1,024 stops at eight outstanding. With the
enqueue check, 9 of 11 delays of at least 2 ms
spent at least half their time in checkpoint
capture. With a 0.5 ms budget per slice only
one of 482 lines took at least 2 ms. Also test
0.15 and 1 ms, especially with steady input.
The file writes themselves vary. In that same
comparison, the slowest append took 104 and
24 ms. Don't credit the slicing for the whole
wall time change.

#### When should the writer record more cancellations?

`lab/iv-service.py` varies maximum group size
for commands and for queued results. Keep the
ordinary limit on active work. `iv-{burst,mix,seq,flood}`
uses Btrfs, two rotations. With eight commands at
once, the p95 receipt on 87cf329 took 17.25 ms.
Recording up to eight commands together and
settling up to six results if at most 16 were
waiting, otherwise 16, took 12.31. Time from
first command through the last result and the
busy worker's completion fell from 4.23 s to
1.25. With live stops mixed in and 16 outstanding,
p95 live abort / result went from 72 / 545 ms
to 18 / 125. For that mixture taking two at
a time below a backlog of 25 did better at
10 / 98 ms, but independent input p99 went
from 0.83 to 2.16 ms.

`lab/jb-tmpfs.sh` isolates disk variance.
A new store in /dev/shm for each process,
moved to the cell after exit. Three rotations.
Node 26.14. Median of each process's p95
in ms except independent input (p99) and
elapsed (first submission through completion).
The third row of each case uses the
six-result design, `iv-six`. It also uses a 0.5 ms target
when yielding during checkpoint capture. Provider
and consumption measure steering to the one
busy worker, not model work. `jb-run-1` sends
512 stops. The other rows send 1,024, with one
steering input for every 32. `jb-mix` includes
eight live stops, so its live p95 is a maximum.

| Case | Build | Receipt | Result | Provider | Consumed | Input | Elapsed |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Release | 1.81 | 5.43 | 9.60 | 12.51 | 8.21 | 667 |
| 1 | 87cf329 | 1.48 | 4.61 | 7.81 | 10.55 | 3.28 | 536 |
| 1 | Six | 1.52 | 4.68 | 7.69 | 10.36 | 1.09 | 551 |
| 8 | Release | 7.62 | 813 | 21.41 | 28.56 | 7.53 | 1,353 |
| 8 | 87cf329 | 4.88 | 523 | 18.10 | 24.69 | 2.17 | 1,059 |
| 8 | Six | 6.87 | 19 | 15.51 | 21.29 | 1.86 | 509 |
| 32 | Release | 30.98 | 849 | 501 | 526 | 6.88 | 1,367 |
| 32 | 87cf329 | 18.99 | 565 | 279 | 293 | 2.41 | 1,063 |
| 32 | Six | 12.37 | 224 | 152 | 157 | 2.34 | 501 |
| Mix | Release | 15.83 | 861 | 171 | 190 | 7.14 | 1,391 |
| Mix | 87cf329 | 10.77 | 535 | 81 | 91 | 2.54 | 1,052 |
| Mix | Six | 8.30 | 175 | 52 | 58 | 2.16 | 536 |

The mix sent abort at 42, 25, 9 ms. Live
results arrived at 109, 75, 44. `jb-kids`
has sixteen live stops in 512 calls and 32 at
once. Live results took 166, 134 and 86.
The grouping helped more under pressure. Even
so, sending eight commands at a time with this design
cost 2 ms at receipt p95 versus 87cf329.
Test fixed group sizes, separate the changes to receipts,
results and checkpoints and check result references in bounded
batches before adding adaptive rules.

#### When preparing results early costs more

`lab/p2-je.sh` separates the changes to controls,
results, checkpoint capture and the lookup of an exact
assignment. `je-separate` uses eight calls at once.
At p95 in two rotations, shorter checkpoint slices
alone changed receipt / result from 5.41 / 541 ms
to 4.98 / 524. Also look up exact stops directly and
publish up to eight results per turn, 6.07 / 307.
Instead share the control sync, 4.99 / 433.
Together, 6.24 / 176. Without direct lookup, 6.30 /
172. The lookup matters more on a worker with
thousands of follow-ups than on different workers.

Taking up to 16 results at once gave 9.38 / 25.
Using four through a backlog of 16 and then taking
16 gave 6.79 / 20. Verifying the known small
references in parallel gave 5.50 / 177 with eight
results. This had little effect on the mixed workload
in `je-reverse`. Keep verification unchanged.
`je-times` includes the individual spans. See
`lab/it-report.py`, `je-four` for fewer pending calls
and `je-order` for the receipt and replay checks.

The first `je-64` stopped on the control build.
It requested steering every 32 commands but
submitted 64 commands at once. The driver emitted
one input at the start of each group and counted
16 against 32 expected. Use `je-interval` and
`jg-more` with an interval of 64. Keep the same
assertions. The failed store is in
`je-64/ix-good-1/captured`.

`lab/p2-jg.sh` tests a different way to reduce
waiting. Once a queued cancellation is durable,
the single pump can prepare the next set directly
from committed state. It can even start publishing
the files for the next set before the current result
records finish. The store serializes publication
and append, so calls can overlap without any disk
parallelism. Drain siblings on failure.

Two rotations, Node 26.14 on /dev/shm, 1,024
stops. The first three numbers are p95 in ms with
eight at once and one live worker (`jg-run`).
The next three are p95 at 16 with eight live stops
(`jg-stop`). The last is p95 at 64 with 16 live
stops (`jg-more`). The timed result includes
journal sync and delivery to the subscriber.

| Build | Receipt | Result | Steer | Live abort | Live result | Steer | Live result at 64 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1efd9c1 | 5.50 | 557 | 18.12 | 23.04 | 75.75 | 84.41 | 242 |
| Eight results | 6.62 | 198 | 14.62 | 4.17 | 43.70 | 48.96 | 124 |
| Four or sixteen | 7.57 | 22 | 17.38 | 10.28 | 48.73 | 61.25 | 141 |
| Next eight from committed state | 8.41 | 16 | 13.95 | 9.83 | 49.16 | 55.69 | 137 |
| Overlap with next eight | 7.84 | 21 | 14.21 | 10.22 | 48.29 | 57.99 | 142 |

Drop the overlap. Compare sizes as the input
and result rates change. Separate fast receipts
from progress on the queue. Require checks on
disk, retries, live targets, stale revisions,
nested workers and interruption at each barrier
before adopting a design.

#### Target the waiting operation

Try frequent turns for the live worker only
during preparation, delivery or a stop. Otherwise
the coordinator can finish more queued jobs
per sync. A queued stop can also share a sync
with up to seven others. `lab/p2-jk.sh`
compares that design (`jk-pending`) with a
fixed eight results per turn (`je-plain`) and
a group size selected by queue length (`iv-six`).
Every variant still reaches the ownership
check for each command. The checkpoint encoder
yields after about 0.5 ms of work between batches.

Three rotations on /dev/shm, 1,024 calls.
As before, steer an already busy worker every
32 calls. p95 in ms. `jk-run` keeps eight
calls outstanding, `jk-stop` 16 with eight
live targets. Abort is when the backend first
observes the signal. Acknowledging a queued stop
doesn't mean its result exists yet.

| Case | Build | Receipt | Result | Steer | Consumed | Live abort | Live result |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Run | 1efd9c1 | 5.64 | 538 | 17.60 | 24.59 | | |
| | Eight | 6.35 | 189 | 12.56 | 17.03 | | |
| | Queue length | 7.61 | 20 | 17.14 | 22.57 | | |
| | Live activity | 5.06 | 246 | 6.54 | 14.66 | | |
| Stop | 1efd9c1 | 10.40 | 536 | 80.85 | 87.91 | 22.85 | 74.49 |
| | Eight | 7.79 | 243 | 47.39 | 52.48 | 3.84 | 42.06 |
| | Queue length | 8.77 | 190 | 60.74 | 65.81 | 10.39 | 45.37 |
| | Live activity | 7.77 | 255 | 41.02 | 45.21 | 19.95 | 45.56 |

The first `jp-build` hit an existing directory.
Leave the old files in place. `lab/p2-jqx.sh`
uses different names and reruns the comparison.
In `jqx-run` doubling the smaller group from
four to eight moved steering from 7.71 to 13.02
but results from 248 to 183. Two rotations.
With four, changing just the capture budget back
to 2 ms increased input p99 from 1.86 to 4.07.

`jqx-disk` and `jqx-live` repeat on Btrfs
with 512 calls and two rotations. Four gave
a faster first response to steering with no
live stops, 17.41 vs 33.07. Eight gave faster
live stops, 8.27 vs 24.58. The last queued
result and worker close matter too. The interval
from the last control batch to the end of the
wait in `jqx-live` fell from 2,515 ms on release
to 1,353 on 1efd9c1, 437 with four and 287
with eight. Change the alignment between controls,
checkpoints and incoming messages before choosing.

`lab/p2-jq-checked.sh` tests the four-result
version. The first test build narrowed a list
of snapshots to an empty array in TypeScript.
Use a length check. The second build passed
`npm run check`, 280 tests, package, API and
reference checks and five focused tests on all
three runtimes. The new tests hold the journal
at the reservation and control barriers. They
compare queries between groups, snapshots
inside publication, accepted revisions, retries,
a different caller and two uncertain writes.

`jq-checked-order-*` took 117 syncs instead of
319 for the same receipts and projections on
22.19, 24.19 and 26.14. `jq-checked-crash`
ran 36 cases each on release, 0a14bec with
the Fleet changes and the candidate. Throw or
exit at write, sync and directory sync on either
side of the call, with three different write
counts. A grouped failure can leave a different
durable prefix. No caller learned of a commit
before the last barrier. Reject an unconfirmed
owner, preserve the claim, reconcile after exit,
retry all nine commands and verify every byte
of the original prefix. All recovered projections
and saved views agreed.

#### Vary the timing of live stops

`lab/p2-jqs.sh`, Node 26.14, /dev/shm.
Compare live work at 1a3db0d with four
results when busy (`jq-checked`) and a
fixed eight when any worker is active
(`jqs-fixed`). Both use 16 once entirely
idle. Hold the control sync and checkpoint
budget constant between those two builds.

Two rotations. Median of p95 in ms, with
steering measured through provider receipt
and live stops through the backend's abort
signal. Include separate aligned and offset
workloads. In `jqs-random` the periods are
fixed at seven calls at once, steer every
35 and stop a live worker every 49. The
name refers to the change in alignment.

| Test | Outstanding | Live stop interval | Steer, previous / four / eight | Abort | Queued result |
| --- | ---: | ---: | ---: | ---: | ---: |
| jqs-fine | 8 | | 15.68 / 7.00 / 12.31 | | 510 / 265 / 198 |
| jqs-shift | 16 | 112 | 88.28 / 45.47 / 55.90 | 22.16 / 20.98 / 4.75 | 563 / 285 / 262 |
| jqs-more | 8 | 48 | 16.63 / 12.04 / 13.87 | 4.93 / 4.83 / 4.48 | 558 / 307 / 218 |
| jqs-random | 7 | 49 | 16.71 / 13.15 / 15.82 | 3.90 / 4.06 / 3.81 | 543 / 274 / 189 |

`logs/jqs-report` pools calls across the
two processes for each arm. In Shift, the two
slowest live stops with four results averaged
16.4 ms overlapping a checkpoint, including
15.2 ms in the encoder. With eight results
the stops landed away from that checkpoint.
In More and Random the apparent 4× advantage
disappeared. In Fine, sharing the sync still
cost time for the receipt alone, 4.89 / 5.54 /
6.31 ms. See `timing.json` for individual spans.
Nested spans overlap. Do not sum them.

I also tried reacting to outstanding deliveries,
queued messages, prepared handles, pending stops
and separate writing and draining flags. See
`lab/jqs-build.py` and `jqs-trace`. No stable
advantage justified tracking more worker state.
Keep comparing the simpler alternatives under
disk pressure. The runtime test for a pending
checkpoint requires later writes to drain
it even when sync fails. Checkpoint cost is
still on the critical path.

#### Exact stops in a long conversation

One worker, its first assignment and 4,095
follow-ups. Cancel each in sequence, asking
to include descendants. There are none. When
there's no nested worker, or when the caller
excludes descendants, read the exact assignment
instead of searching the worker's entire history.
Keep checking worker, assignment, scope and
completion. With descendants, keep walking
exact parent assignments, including through
completed parents.

`jqb-repeat` in `lab/p2-jqb.sh`, Node 26.14,
six rotations. Synthetic projection test in
memory with no execution. It has no group
writes or checkpoints. Old, middle and current
views agree across implementations, including
receipt identity, cancellation order and
readiness. The timer for controls includes
validation, staging and publication. Replay
runs synchronously from the beginning. Cursor
starts from the view before the first stop.
Yield every 64 calls in controls and cursor.

| Medians, ms unless marked | v0.2.2 | 1a3db0d | jqs-fixed |
| --- | ---: | ---: | ---: |
| Prepare | 401 | 371 | 371 |
| Controls | 8,168 | 965 | 187 |
| Of which, resolve and validate | 641 | 866 | 96 |
| Of which, stage | 7,504 | 76 | 69 |
| Controls loop p99 | 182 | 18.86 | 4.61 |
| Replay | 7,703 | 178 | 179 |
| Cursor | 7,547 | 51 | 54 |
| Collected MiB with all views | 35.75 | 38.26 | 38.25 |
| After dropping views, MiB | 11.89 | 13.21 | 13.20 |
| Peak MiB | 261 | 190 | 188 |
| Whole process CPU | 24,886 | 2,488 | 1,664 |
| Through exit | 24,230 | 1,961 | 1,190 |

Against release, 43.81× for controls
(42.47–45.60, SD 1.20), 42.99× on replay
(40.43–45.35, SD 1.65), 139.82× on the
cursor (130.77–150.01, SD 8.58) and 20.30×
through exit (18.84–21.01, SD 0.77). All six
improved. The synchronous replay itself can
block for the entire interval. Its timer
sampler misses that stall. Both branch builds
use more collected heap than the release.
Zero active resources reported after dropping
the views.

The change to exact lookup accounts for
5.19× on controls against 1a3db0d (5.01–5.42,
SD 0.15), including 9.08× on resolving and
validating (8.69–9.34, SD 0.23). It accounts
for 1.64× through exit. The earlier projection
changes already did the work on replay and
cursor. Ratios against 1a3db0d on those two
steps are 1.00× and 0.97×. The four-result
variant differs only in code outside this
workload. Its control time was 192 ms.

## Cold startup and process architecture

Work on launch scheduling remains closed. This section studies
what a single process loads and owns. Use the public CLI, installed
entry points and process backend. Keep imports, setup, attachment,
idle time, cancellation and final exit on the bill. Never contact
a live provider. Measure cold processes with a new compile cache
and warm processes with that cache populated. Leave OS file caches
alone. Compare d5175bc with the latest accepted source, then reverse
individual factors.

1. Repeat the surviving-worker trace, including the point at which
   the provider sees a real tool result. Look for at least 100 ms off
   the cold path and aim to halve it. Compare smaller module graphs
   and independent preparation with a separate process design.
2. Measure how many resources each shell command needs while its
   worker stays alive. Try to remove the idle cost of finished
   commands. Preserve background work, scope ownership, enrollment,
   all evidence and independent cancellation. A single process table
   scan cannot establish that a rapidly changing scope is empty.
3. Measure fresh CLI inspection and API calls with and without Pi.
   Seek twice the speed for common read-only commands. Separate
   dependency load, definition parsing, provider and model setup,
   verification and output. Test edited packages, alternate peers and
   installations without optional dependencies. Reject faster paths
   that depend on another worker's state, break module identity or
   move costs to the next call.

### Repeat the first supervised tool

`lab/transition.sh 122b7d7` ran `process-recheck` and
`process-trace`. Each detached copy used Node 24.19, Pi 1.5 and
the process backend test fixture. The scripted worker read an
actual file. The second request had to include its contents.
We checked six steering inputs and exact retries, six checkpoints,
handoff to a new epoch after input three, reattachment with replay
and a confirmed cancelled outcome. No shell was started by the
worker. The process family is the host, guardian and worker.
An independent Linux observer charged descendants through the
last wait. See `lab/process-compare.sh`, the copied drivers and
`process-recheck/evidence-{cold,warm}/{pairs,summary.json}`.

Eight fresh pairs compared d5175bc and 122b7d7. Times are medians
in ms from starting the backend, after fixture setup. Enrollment
uses the file mtime. Requests use timestamps inside the provider.
Ready measures return to the host, which can follow a request.
Elapsed through exit also charges imports, setup, 500 ms before
checking the tool result, an 800 ms idle window, controls and cleanup.

| Measure | Cold | Warm |
| --- | ---: | ---: |
| Enrollment file | 163 → 161 | 122 → 120 |
| First request | 866 → 865 | 779 → 770 |
| Next request with proof | 873 → 871 | 787 → 776 |
| Paired ratio for proof (range, SD) | 1.002× (0.969–1.028, 0.024) | 1.013× (0.960–1.058, 0.037) |
| Host ready | 876 → 875 | 791 → 779 |
| Input | 4.66 → 4.90 | 4.58 → 4.69 |
| Reattach | 6.40 → 6.31 | 6.22 → 6.56 |
| Cancel through stop | 197 → 201 | 196 → 203 |
| Stable thread CPU at idle | 14.43 → 14.35 | 14.11 → 14.72 |
| Family RSS at idle, MiB | 405 → 407 | 351 → 353 |
| Family CPU | 1,858 → 1,826 | 1,524 → 1,467 |
| Through exit | 2,672 → 2,674 | 2,498 → 2,495 |

All 32 runs held 81 descriptors at the median idle sample and
closed without a sampled survivor. Warm cancellation was slower
in every pair and idle RSS rose in both profiles. The throughput
changes to date give no convincing single-process latency gain.

Two further rotations traced module and session boundaries. On
122b7d7 cold, the guardian entered its loader at 52 ms, finished
imports at 127, became ready at 182 and received authorization
at 198. The payload entered its loader at 228, completed imports
at 818, connected at 836, finished model refresh at 870, started
session creation at 889, prompted at 895 and reached the provider
at 899. Tool execution occupied 901–904 and proof arrived at 905.
Warm, the same loader interval was 156–705 ms. The marks themselves
cost time. Even removing all 198 ms before authorization from that
cold trace would still leave about 707 ms.

### Can a finished shell give its guardian back?

A shell can detach children and redirect all their output before
it returns. The command ending, empty pipes or an empty sample
of processes do not prove the worker is through with its scope.
Compare two disposable designs in `lab/scope-variants.py`. One
knows which exact test commands only print a marker. The other
loads a private Linux N-API experiment at guardian startup.

The experiment asks Linux to [reparent orphaned descendants to
the guardian](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html).
After exit and output drain it tries a non-consuming
[wait for any child](https://man7.org/linux/man-pages/man2/waitpid.2.html).
Only ECHILD allows retirement to start. Both prototypes keep the
grace interval, settle every stop and import all three proofs at
worker shutdown. This probes a lower cost, without establishing
that those proofs suffice in all cases.

Five rotations on Node 26.14 used the scripted Pi adapter, one
successful command, 16 successful commands and cancellation after
eight commands in each fresh process. Compare 122b7d7, the known
commands and the kernel probe. See `shell-empty-scope/paired`,
`lab/{scope-linux.c,build-scope.sh,pi-shell.mjs}` and the recorded
source digests. The experimental helper was compiled separately.

| Median | Current | Known commands | Kernel probe |
| --- | ---: | ---: | ---: |
| One, setup through close in ms | 470 | 438 | 441 |
| Sixteen, last provider call in ms | 2,124 | 2,136 | 2,160 |
| Sixteen, last call to settlement in ms | 268 | 170 | 175 |
| Sixteen, setup through close in ms | 2,425 | 2,347 | 2,374 |
| Sixteen, host CPU in ms | 428 | 609 | 613 |
| Eight, cancel to acknowledgement in ms | 3.4 | 3.8 | 4.1 |
| Eight, acknowledgement to settlement in ms | 226 | 165 | 166 |
| Through exit in ms | 4,760 | 4,628 | 4,620 |
| Family CPU in ms | 7,085 | 7,043 | 7,091 |
| Sampled peak family RSS in MiB | 1,577 | 391 | 385 |

The kernel experiment cut the sampled peak by 4.13× (3.95–4.21,
SD 0.10) but only saved 1.03× elapsed (1.02–1.05, SD 0.011).
`shell-descendants` tested foreground, background, two generations
and an early background exit twice. Both live jobs kept writing
after foreground return in both designs. Both experimental runs
changed their parent, and a child that finished early was still
a zombie at inspection both times. The control had reaped it.
Reject both prototypes. Keep looking for ways to shrink an idle
guardian without changing process ownership or adding a compiled
package dependency.

### An idle worker still writes to storage

`lab/component-cpu.py` compares the first and last inner samples
of each idle period in `process-recheck`, keeping threads present
in both samples. On 122b7d7 cold the guardian accounted for
13.23 ms CPU in 758 ms, including 8.71 on the main thread, 1,262
read calls, about 129 kB read and 993 bytes written. Linux charged
118,784 bytes in `write_bytes`. This is per-process accounting on
Btrfs. Physical device traffic may differ. The median guardian used
32 descriptors and 106 MiB cold, 84 warm. See `per-component`.

`pollObservations` calls `inspect` as a fallback every second.
Each inspect enumerates the process table and replaces a durable
enrollment projection. Keep the cadence and fresh membership
checks. Test avoiding a replace when every byte already matches.
Compare checking metadata, verifying and syncing the open file,
skipping projection and skipping membership entirely. The last
two are diagnostic bounds. Reject any result that misses a
descendant, trusts a substituted file or changes a stop proof.

Four fresh Node 26.14 processes rotated nine ways of observing
about 618 PIDs. Each ran 19 rounds after one warmup. In
`process-floor/paired` the median full scan with membership took
7.20 ms. Enumerating and sorting PID names took 0.74, reading the
stat strings over the fixed PID list 4.86, parsing the saved
bodies with validation 1.29. These independent microbenchmarks
have their own yields. A reusable 8 KiB buffer cut read time to
4.68 ms. Reading just the first few fields would take 0.18 ms on
saved bodies but omits the birth identity. File access alone
prevents a 2× gain from a different parser.

### What does a fresh installation load?

`entries-cold2` packed the release and 122b7d7 and extracted each
under its own `node_modules` with the same locked dependencies in
the enclosing checkout. Packing with the release script's staging
step for the branch took 1,238 ms for 2,621,457 bytes vs 541 ms
and 2,544,423 bytes on d5175bc. Those are single observations.
`entries-cold` stopped before measuring any commands because the
driver omitted thread accounting at pack time. The replacement
checks child exit and descriptors during packing too.

Three rotations on Node 24.19 ran each task with an empty compile
cache, then again in a new process sharing just that cache. Each
has an isolated home and works offline. Compare CLI stdout bytes
including JSON and API assertions including exported names, identity
and returned revisions. Read one saved run of 1,000 revisions.
`define` constructs a real typed definition. `open` creates and
closes a host with an explicit workspace and agent directory. All
times below are medians in ms through exit. These are screening
measurements for choosing experiments.

| Task | Release cold / warm | 122b7d7 cold / warm |
| --- | ---: | ---: |
| Empty Node | 17 / 20 | 20 / 18 |
| CLI help | 21 / 22 | 27 / 24 |
| Contracts | 145 / 128 | 110 / 87 |
| Runtime | 181 / 155 | 132 / 110 |
| Sources | 166 / 142 | 117 / 96 |
| Host API | 226 / 192 | 162 / 122 |
| Define through host API | 240 / 200 | 165 / 127 |
| Root API | 236 / 194 | 165 / 130 |
| Root and saved source | 269 / 236 | 200 / 163 |
| Root, open host and close | 813 / 596 | 756 / 538 |
| One schema | 197 / 166 | 142 / 116 |
| All schemas | 311 / 285 | 261 / 238 |
| Tools | 268 / 219 | 220 / 170 |
| Runs | 181 / 156 | 136 / 110 |
| Latest status | 226 / 201 | 169 / 145 |
| Result | 239 / 208 | 171 / 147 |
| Config explain | 724 / 519 | 705 / 472 |
| Config with agent directory | 191 / 168 | 144 / 110 |
| Doctor | 743 / 526 | 685 / 471 |
| Doctor with agent directory | 188 / 161 | 138 / 108 |
| Agents list | 761 / 511 | 694 / 472 |
| Agents validate | 727 / 511 | 696 / 495 |

The first branch import of `pi-pinata/host` took 118 ms before
3.4 ms to define the agent. The first root import took 117 ms
before 521 ms to open and close. Help is worth watching for
regressions. The agent directory option avoids a full SDK import
in config and doctor. The CLI otherwise calls Pi's `getAgentDir`,
which respects the package's own application name, directory
and path normalization. Agent discovery needs Pi's frontmatter
reader as well. Compare isolating the host implementation, pulling
saved-run code off other CLI paths, precomputing the schema output
and selecting just the SDK functions used. Test an edited SDK
before deciding whether any shortcut is safe.

### Screening smaller supervisors

`guardian-build` failed at the first JIT-less TypeScript guardian.
Node reported that WebAssembly was unavailable for loading TypeScript.
Keep the failed startup log. `guardian-build2` repeated the experiment
in four rotations with the JIT-less flag confined to the JavaScript
build. All payloads ran on stock Node 24.19. The guardian build step
used Bun in a disposable checkout. Bundling eight local modules
cost about 7 ms and produced 45,453 bytes. Bundling the guardian
and Zod combined 103 modules into about 233 kB. Build times, source,
command and patches are beside `compare` and `component`.

| Median | First tool proof, cold / warm ms | Guardian idle RSS, MiB | Warm stop, ms | Through exit, cold / warm ms |
| --- | ---: | ---: | ---: | ---: |
| 122b7d7 | 863 / 797 | 106 / 84 | 203 | 2,652 / 2,512 |
| Local JS bundle | 857 / 779 | 84 / 84 | 199 | 2,656 / 2,492 |
| Include Zod | 821 / 742 | 74 / 73 | 200 | 2,625 / 2,462 |
| Include Zod and disable JIT | 831 / 756 | 62 / 61 | 211 | 2,647 / 2,493 |
| Defer Windows modules | 877 / 791 | 102 / 84 | 205 | 2,675 / 2,512 |
| Optimize for size | 920 / 786 | 98 / 73 | 200 | 2,728 / 2,499 |

Full bundling cut cold enrollment from 159 to 108 ms, cold
family CPU from 1,811 to 1,725 ms. It saved less than 2% elapsed
including exit. There is no extension loading in this process,
which avoids the shared format registry problem in the earlier
payload experiment. The extra build tool, need for regeneration
on edits and separate Windows launcher still cost more than this
saving warrants. JIT-less startup also raised warm guardian idle
CPU from 13.2 to 18.9 ms. Keep the usual module layout and flags.

### Keep the process observations, reduce idle writes

`idle-cost` extended each idle period to 4.2 seconds for three
rotations. These figures are for the guardian, from the inner
samples of each cold process. See `component` for warm runs too.
Linux charged 480 KiB of writes for four refreshes on 122b7d7.
A scratch buffer and simpler split cut read calls from 5,031 to
2,546 and CPU from 46 to 44 ms with the same writes. Dropping
the projection write on inspect left 45 ms CPU, dropping the
whole observation left 0.93 ms. Both cost bounds miss evidence.
Keeping only a version stamp dropped writes to zero but doesn't
establish that the bytes are still exact and durable. Reading
the whole record, comparing bytes and flushing both the file and
directory cut writes to 48 KiB, with 43 ms CPU. That experiment
opened the existing file read/write. Test a read-only descriptor
with access time updates disabled next.

#### A fresh check of the enrollment file

An inspection can reuse a regular Linux file only if it has one
link, private permissions, the guardian's effective UID and the
expected size. Open without following a symlink, taking a controlling
terminal, blocking on a pipe or updating the access time. Recheck
the opened identity. Read at most the expected byte count and
compare every byte. Flush both the file and parent directory and
check that the same version remains at the named path. If reuse
is unavailable, publish the usual atomic replacement. Ordinary
startup, enroll and stop always replace. Keep failures of either
sync visible. Serialize publications in observation order so an
older concurrent write cannot invalidate a successful check.
Membership, payload observation and output remain independent.

`idle-checked` rotated the release, 122b7d7 and the patch in
`guardian-proof-src` eight times. All 48 trials completed every
handoff, control and confirmed stop. See `compare`, `component`
and the `*.resource-pairs` tables from `lab/procpairs.py`. The
idle window is 4.2 seconds. Medians in this table compare the
release with the patch.

| Measure | Cold | Warm |
| --- | ---: | ---: |
| Guardian write calls, bytes requested | 3,964 → 2,524 | 3,948 → 2,516 |
| Guardian Linux write_bytes in KiB | 472 → 32 | 480 → 48 |
| Paired reduction (range, SD) | 10.33× (7.67–34, 11.82) | 10.00× (7.67–34, 9.28) |
| Guardian CPU in ms | 48.61 → 45.27 | 48.01 → 44.68 |
| Idle family RSS in MiB | 406 → 408 | 356 → 356 |
| First tool proof in ms | 882 → 880 | 789 → 786 |
| Reattach in ms | 6.72 → 6.27 | 6.20 → 6.36 |
| Cancel in ms | 196 → 201 | 198 → 203 |
| CPU through exit in ms | 1,926 → 1,867 | 1,561 → 1,532 |
| Through exit in ms | 6,094 → 6,092 | 5,894 → 5,911 |

All 16 paired windows wrote fewer bytes. The paired factor vs
122b7d7 alone was 10× in both profiles. The magnitude varies
with the filesystem. The change addresses writes. It does little
for throughput, elapsed time or the warm cancellation regression.
All three versions used 81 idle descriptors. Additional checks
on the final stat explicitly compare permissions, UID and link
count even if a coarse filesystem repeats a timestamp.

`guard-final-pairs` reran d5175bc against `guard-final-src`, with
those final checks, for six fresh pairs per profile and a shorter
3.2 s idle window. The direction of disk savings held in all 12
pairs. Median Linux writes were 340 → 48 KiB cold (7.58×,
4.58–11.88, SD 2.73), 348 → 48 warm (7.25×, 7.25–22.75,
SD 6.26). Guardian idle CPU was 36.64 → 34.80 and 36.30 →
35.11 ms. Cold tool proof was slower in five pairs, 864 →
884 ms. Warm proof took 768 → 771 ms. Cold cancellation took
194 → 200 ms and lost all six pairs. Warm took 198 → 200.
Through exit was 5,062 → 5,092 and 4,885 → 4,888 ms.
Keep investigating stop latency independently of idle storage.

`logs/guard-final-{check,focus}` passed on 24.19 with five
existing workspace lint warnings, 54 tests and seven Windows
skips. Seven focused checks each passed on 22.19 and 26.14.
Tests cover a same-size edit, replacement during sync, hard links,
symlinks, changed permissions, deletion, failure of each sync and
concurrent inspection and enrollment after a failed publish.
The existing Windows and macOS publication paths still replace.

### What is on the path to a confirmed stop?

`stop-detail` traced the read and reattach workload for five
rotations per profile. `lab/stop-variant.py` added local time marks
and `lab/stop-stats.py` aligned the three processes in `stops.json`.
Over both profiles the 22120ca median was 203 ms from cancellation
to retained results. Elapsed intervals in ms, rounded separately,
include the trace overhead.

| Interval | Median | Includes |
| --- | ---: | --- |
| Ask the backend to stop | 30 | 24 in the worker |
| Request guardian stop | 19 | 11 to observe enrollment |
| Allow graceful exit | 101 | Existing 100 ms grace |
| Arm the stop | 15 | Second enrollment observation of 11 |
| Confirm exit | 18 | 14 in last host observation |
| Check proof and record receipt | 8 | 2 to check, 6 to save |
| Import evidence and output | 10 | Roughly 5 each |

The release used five host scans in all ten stops. The branch
used one in all ten. The earlier scans can overlap grace. Dropping
them saves CPU but shifts the final check onto the critical path.
Watching for disconnection during each wait (`wake`) took 205 ms,
compared with 206 release. Instrumentation changed the ranking.
Use uninstrumented pairs to judge speed.

`stop-parts/compare` screened ten arms, four rotations per profile,
same check for surviving children. In ms, cold / warm, release took
203 / 197 and 22120ca took 201 / 207. Restoring release polling
took 197 / 199. Advancing the first poll by 6 ms took 195 / 195,
at the risk of another scan per process during a busy stop. Keep
the interval tested with larger teams. Concurrent proof import,
concurrent flush of the three output handles and reusing unchanged
Linux enrollment at stop each took 199–201 / 202–203. Together
they took 197 / 199. Also importing all streams in parallel took
196 / 195, at the cost of concurrent writes to a supplied artifact
port and the sum of the three buffers in memory. Reject these
changes. Keep both stop publications, serial writes and the full
grace period. This leaves the single-worker regression open.

### Keep definition imports independent of host construction

`lab/entry-variant.py` split the public host module from its live
implementation. A caller using just `defineAgent` and
`builtinTools` need not load storage replay, Git, supervisors or
backend adapters. The root still exports the runtime and saved
sources. `entry-host` tested the split for four rotations. In
`host-static` five more rotations compared static SDK imports
inside the split module, the existing dynamic SDK imports and
starting the SDK import alongside the host module. None of those
variations cut complete open and close time materially. Keep the
same SDK imports and bootstrap behavior.

`host-pairs` used eight complete three-way rotations of the
installed package on Node 24.19. Each timing includes import,
the named work and exit. The middle arm is 122b7d7. The candidate
uses the two host files in `trees/host-ready` on that same base
to isolate the import boundary. This measurement predates the
Linux enrollment change. All API and revision assertions passed.

| Median ms, cold / warm | d5175bc | Before split | Split | Paired vs release |
| --- | ---: | ---: | ---: | ---: |
| Host subpath | 226 / 192 | 160 / 128 | 84 / 64 | 2.72 / 3.01× |
| Typed agent via host | 233 / 194 | 164 / 129 | 87 / 70 | 2.65 / 2.70× |
| Root | 229 / 194 | 160 / 130 | 134 / 108 | 1.68 / 1.77× |
| Root and saved source | 271 / 233 | 210 / 171 | 179 / 146 | 1.51 / 1.65× |
| Root, open and close | 837 / 608 | 764 / 536 | 764 / 540 | 1.08 / 1.12× |

Typed definition won every pair vs release, 2.51–2.79× cold
(SD 0.11) and 2.64–2.92× warm (SD 0.12). Against the middle arm
the split alone saved 1.88× (1.76–1.96, SD 0.06) and 1.79×
(1.75–1.97, SD 0.08). Cold definition CPU was 373 → 204 → 99 ms,
peak sampled RSS 117 → 87 → 70 MiB, maximum timer gap 191 →
121 → 54 ms. The definition itself still takes 3.3 ms.

Opening a host still does the work. Against the middle arm
the split lost five of eight complete opens in each profile,
0.99× (0.93–1.02) and 0.98× (0.97–1.02). After root import
the open and close step itself rose from 524 to 558 ms cold
and 400 to 421 warm. Cold peak sampled RSS held at 177 MiB.
Cold CPU went from 892 to 905 ms. The longest cold timer gap
also rose, from 490 ms on release to 525 on the candidate.
Check where that pause falls before adopting the change.

Three additional pairs per runtime in `host-compare-22.19.0`
and `host-compare-26.14.0` confirmed the direction. Cold typed
definition took 295 → 77 ms on 22.19 and 219 → 84 on 26.14.
Cold open and close took 935 → 785 and 791 → 738 ms.

`host-gap` moved a real asynchronous boundary between imports.
A single immediate or a top-level await still left gaps of 515
and 520 ms. Reading the retained manifest and resolving the workspace
before loading Pi brought this to 488 ms. A disk usage scan overlapped
that screen. `host-clearance` and `host-fresh` used eight new
rotations. All timings below include import and exit. A default-store
fixture first inherited the enclosing Git directory and collided on
the second open. Moved the first empty run to
`host-clearance/defaultHost/failed-store` after checking its manifest
and empty journal. The replacement creates each Git repo separately
before starting the clock.

| Workload, median ms cold / warm | d5175bc | 122b7d7 | Split | Check location first |
| --- | ---: | ---: | ---: | ---: |
| Reject conflicting run | 821 / 575 | 736 / 517 | 752 / 509 | 178 / 139 |
| Open and close | 843 / 612 | 774 / 549 | 781 / 542 | 777 / 540 |
| Same with store discovery | 851 / 619 | 786 / 550 | 774 / 548 | 779 / 550 |
| Open, close, reopen, close | 851 / 626 | 800 / 563 | 800 / 562 | 801 / 550 |
| Longest gap on one open | 491 / 363 | 493 / 375 | 525 / 387 | 484 / 359 |
| CPU on one open | 1,103 / 890 | 900 / 685 | 927 / 691 | 964 / 735 |
| Peak sampled MiB on one open | 195 / 201 | 177 / 180 | 177 / 185 | 176 / 181 |

Conflict beat release in every pair, 4.68× (4.43–4.80, SD 0.14)
and 4.16× (3.75–4.37, SD 0.19). It returned the same error
and left the store untouched. With a missing SDK as well, the
workspace or manifest error now takes precedence. The live imports
still precede store creation, bootstrap evaluation and opening a
writer. On a valid open the ratios were 1.09× (1.06–1.14, SD 0.02)
and 1.13× (1.10–1.17, SD 0.03) against release. Versus 122b7d7
the full open took about the same time, 0.99× and 1.03×. The
CPU increase against that arm occurred in every pair.

`host-routes` compared five alternatives for four rotations.
Moving validation into the thin entry with a static SDK import
in the deferred module restored CPU to 899 / 679 ms. The maximum
gap grew to 515 / 391 ms. Importing all adapters from the root
just to prepare for a possible open restored both CPU and gap,
but root import alone went back to 172 / 134 ms. A separate
module re-exporting SDK services still took 951 / 719 ms of CPU.

`host-execute` added per-thread CPU to four more rotations.
Against 122b7d7, main-thread CPU before exit was 660 → 667 ms
cold, 512 → 513 warm. Other threads went from 151 to 213 and
149 to 212 ms. Changing the order of SDK imports, interleaving
another tick, starting the manifest read earlier and returning
through another function all left at least 204 ms on other
threads. `host-jit` added optimization and garbage collection
traces. The sum of reported compiler times rose 80 → 93 ms
cold and 82 → 99 warm. Both profiles had 12 young collections
and one → two major collections. This helps explain the CPU
cost. It does not assign every extra millisecond.

`host-loop` repeated the location-first variant with the Linux
enrollment change for six pairs. Directly opening the host subpath
and closing it took 861 → 803 ms cold and 624 → 555 warm versus
the release. This includes import. Starting the clock after import
would give 534 → 611 and 402 → 469 ms. An application that already
paid to import sees that delay. Peak RSS went from 193 to 177 MiB
cold and 201 to 181 warm. Main thread CPU fell from 745 to 677 ms
cold. Compared with 122b7d7, the whole task took 2 ms longer cold
and 1 ms less warm.

Then each process imported the root once, opened 16 new stores,
checked the same grants and closed each one. In order, release,
122b7d7 and location-first took 1,108 / 1,031 / 1,031 ms cold,
887 / 796 / 785 warm. First-close CPU accounted for the extra
work vs the middle arm. The last 15 opens took 246 / 240 / 243 ms
cold. The worst gap on the candidate shrank to 492 ms, but the
extra import left a third visible pause. Median p99 was 8 / 7 / 34 ms
cold and 5 / 7 / 27 warm. Reusing one store for all 16 and charging
two collections after the last close left 46.7 / 43.1 / 43.1 MiB
of heap cold and 46.7 / 43.1 / 42.9 warm. All had one active resource
at the median sample. Keep testing where to load the adapters.

`logs/final-host-*` passed the format and repository checks, public
API, reference, package installation and native Pi 1.10 scripted
smoke, 31 focused tests on 24.19 and the new import and conflict
test on all three Node versions. Vale reported 14 suggestions in
existing README examples.

`host-links` tried splitting process, workspace or both sets of
adapters ahead of or behind SDK loading. In four rotations the
16-store p99 was 12–30 ms cold and 11–22 warm. Loading the platform
adapters with the root, as before the split, took 6.9 / 6.5 ms
against 7.6 / 6.2 ms before. Keep that boundary. The smaller
`pi-pinata/host` still works for definitions. Both entry points
export the same function. Both validate the retained run and
workspace before calling Pi.

`coupled-host` compared the resulting installed package with
d5175bc and 122b7d7 in eight rotations per profile. Each row
includes a fresh process, import, the work and exit.

| Median ms cold / warm | Release | 122b7d7 | Final | Paired vs release |
| --- | ---: | ---: | ---: | ---: |
| Define typed agent | 234 / 200 | 169 / 129 | 88 / 70 | 2.64 / 2.86× |
| Reject conflicting run | 842 / 602 | 770 / 533 | 177 / 137 | 4.77 / 4.27× |
| Root alone | 231 / 197 | 167 / 128 | 171 / 133 | 1.37 / 1.49× |
| Root, open and close | 845 / 616 | 785 / 554 | 779 / 546 | 1.10 / 1.12× |

The definition won all pairs, cold range 2.51–2.79× (SD 0.09)
and warm 2.65–3.00× (0.12). The split itself saved 1.89× and
1.88×. Cold CPU fell from 379 to 100 ms, peak sampled RSS from
117 to 72 MiB and the maximum gap from 192 to 54 ms. Conflict
also won all pairs, 4.52–4.95× (0.14) and 4.12–4.66× (0.18).
Root import lost five of eight pairs in each profile against
122b7d7. The full open used 1,121 → 917 → 908 ms of CPU cold
and 895 → 688 → 679 warm. Peak sampled RSS fell from 198 to
177 MiB cold. Maximum gap on that open still exceeded release
by 6 / 3 ms. There is no further claim of faster SDK startup.

Across 16 new stores the final cold p99 was 7.2 ms vs 5.0 on
release and 7.9 on 122b7d7. Warm was 5.8 vs 6.1 and 6.0.
Cold CPU fell from 1,291 to 1,107 ms. Through exit was 1,087 →
1,018 ms cold (paired 1.06×, 1.04–1.16, SD 0.04) and 868 →
788 warm (1.09×, 0.92–1.30, SD 0.10). Reopening one store 16
times and collecting twice took 1,121 → 1,043 ms cold and 873 →
822 warm, 43.1 MiB of collected heap vs 46.6 / 46.7 on release.
The handle sample still showed one active resource.

`logs/coupled-host-*` passed the repository checks, 37 focused
tests, API and reference checks and package install including
the offline native Pi smoke. The import test passed on 22.19,
24.19 and 26.14. Keep the subpath split for definition-only
programs and reject bad destinations before loading Pi. The
first actual open still pays the remaining platform and SDK cost.

### Why the CLI still asks Pi for the agent directory

`entry-path` linked just the two modules behind Pi's public
exports in a throwaway build. It cut cold config from 687 to
151 ms, doctor from 705 to 145, listing agents from 694 to 174
and validating them from 700 to 182. The three rotation pairs
matched byte for byte with Pi 1.5. The default agent directory
also affects personal settings and grants. A fast wrong answer
can change what a worker may do.

`lab/discovery-custom.py` installed a local peer with the same
version, a public directory choice and a different internal helper.
The public call found the configured worktree. The prototype
silently selected shared checkout. Moving the private file made
the prototype fail with exit 2. The original still found the
worktree. Reject the private path and relying on a peer version
string. See `logs/discovery-shadow` and the captured replies.

### Describe the coordinator tools without a terminal

The CLI loaded the Pi tool renderer to read a list of operations.
`engine/pi/operations.ts` holds the same operation objects used by
the Pi adapter, the CLI and the reference generator. Discovery can
now run without the terminal peer. It never grants the listed tools.

`reply-timing` screened the split. `portable-24.19.0` compared
the release, 122b7d7 and that tree with just the split
(`only-operations`) in six rotations. All 35,897 bytes of
`tools --json` matched. Cold elapsed including exit was 264 →
214 → 148 ms, warm 223 → 169 → 122 ms. The split alone won
all pairs, 1.44× (1.41–1.48, SD 0.02) and 1.41× (1.37–1.43,
SD 0.02). Relative to release that gives 1.76× and 1.82×.
Cold CPU was 409 → 266 → 188 ms. Single-process peak RSS
was 118 → 83 MiB vs release. The split alone did little for
`schema`, 143 → 143 ms for a single cold request.

`logs/tool-schema-*` passed 65 focused tests, the repository
checks, API and generated reference, and the offline package and
native Pi tests. The installed CLI gave identical tool output
before and after linking the peers. A separate import check on
22.19, 24.19 and 26.14 also exercised live generation through
`runCli` without resolving a Pi peer.

### Generate exact CLI replies with the package

The pinned schema registry and operation list have no session
inputs. A full CLI reply is 1,938,450 bytes, including the
newline. The human reference uses shared JSON references and
different formatting. Substituting it would change what scripts
receive.

- `entry-script` moved saved-source imports off the path. Cold
  whole-registry output took 267 → 250 ms in three rotations.
  Reading JSON after loading the CLI took 190 ms. A single
  schema barely changed, 149 → 148 ms.
- `reply-timing` tried generating the actual replies offline.
  Four rotations gave 39 ms for one schema and 37 for tools
  with the file checks. `reply-compact` placed byte ranges
  in the header to avoid a separate copy of each schema.
  Uncompressed, gzip and Brotli added 96,837, 88,224 and
  22,324 bytes respectively to that tarball. All returned the
  registry in 40–42 ms cold. Prefer the smaller package.
- `reply-small` dropped ranges. Parsing all schemas to retrieve
  one took 53 ms and more memory. `portable-*` restored ranges
  and sorted relative names independent of loader order. The
  compressed artifact matched across all three Node versions.
- `reply-floor` compared six paths for five rotations. Returning
  the complete reply as bytes took 35–36 ms vs 43 for converting
  it to text and back. Dropping input checks took 31 ms. An
  unchecked raw file for each of the three requests took 22–24.
  These last two are lower bounds only. Neither handles an edit.

Release staging runs the CLI commands in a fresh subprocess with
no inherited npm token, Node options or personal configuration.
It records every loaded engine and Zod file and the Zod manifest.
The generated artifact contains a checksum, relative paths and
SHA-256 digests, byte ranges checked against canonical JSON and
both complete replies. It contains no executable code, workspace
data, authorizations or absolute paths. A CLI process reads it
only for exact `schema --json`, `schema <name> --json` and
`tools --json` calls. It checks the compressed bytes and reads and
hashes the current files. The checksum detects accidental damage.
The installed package itself must still be trusted.

A source checkout, ordinary npm pack, custom Node options, Bun,
unknown names, other flags and missing or changed inputs take the
live path. The loader now starts only when the CLI actually needs
TypeScript. Validators, Pi registration, embedded APIs and runtime
schema replies never consult the generated artifact.

`installed-24.19.0` compared the release, b6504ab and the package
with this change. Eight fresh three-way rotations. The warm process
reuses its cold compile cache. These numbers include Node startup,
checking files, writing stdout to a file and exit. CLI bytes must
match across arms.

| Node 24.19, median ms cold / warm | d5175bc | b6504ab | Prepared | Paired vs release |
| --- | ---: | ---: | ---: | ---: |
| Command schema | 200 / 171 | 148 / 114 | 39 / 38 | 5.05 / 4.46× |
| All schemas | 318 / 289 | 272 / 242 | 38 / 37 | 8.37 / 7.95× |
| Tools | 267 / 226 | 153 / 121 | 40 / 40 | 6.77 / 5.57× |
| Help | 23 / 23 | 27 / 25 | 21 / 21 | 1.05 / 1.07× |
| List one run | 191 / 160 | 142 / 110 | 141 / 109 | 1.34 / 1.48× |
| Latest status | 234 / 205 | 175 / 147 | 171 / 147 | 1.36 / 1.38× |

The full reply won every pair. Cold range vs release 7.54–9.29×
(SD 0.74), warm 7.22–8.41× (0.48). The incremental gain over
b6504ab was 7.12× cold, 6.49× warm. Cold CPU was 486 → 361 →
42 ms (11.46× vs release, 10.62–12.58, SD 0.82), peak RSS 150 →
128 → 65 MiB. Use `maxSingleMiB` from the kernel for these short
single processes. A 20 ms sample can miss almost all of one.
Latest and runs were essentially unchanged vs b6504ab. Tools
improved 3.84× cold and 3.02× warm from that same control.

`installed-22.19.0` and `installed-26.14.0` used the same eight
rotations. Here are the paired ratios for the complete registry,
including process exit, versus d5175bc. Every pair improved.

| Node | Cold ms | Paired (range, SD) | Warm ms | Paired (range, SD) |
| --- | ---: | --- | ---: | --- |
| 22.19 | 366 → 34 | 10.73× (10.17–11.09, 0.31) | 335 → 33 | 10.33× (8.94–10.84, 0.55) |
| 26.14 | 309 → 40 | 7.89× (6.77–8.21, 0.48) | 274 → 38 | 7.07× (6.34–7.45, 0.35) |

On 22.19 a single cold command schema gained 6.55× and tools
9.25×. On 26.14 those ratios were 4.22× and 6.17×. These
figures apply only to the staged CLI. All three Node versions
built the same compressed data (SHA-256 starting `3786df37f36e`).
`installed-proof-*/checks.jsonl` contains 113 checks per runtime,
including 67 named schemas, argument errors, loader overrides,
reordered flags, same-size edits, a changed dependency, truncation,
corrupt compressed bytes and removal and reinstatement of the file.
See `lab/proof-cli.py`. `logs/pack-cli-*` passed the repository
checks, 30 focused tests, API, reference, isolated package install,
scripted native Pi and one focused test on each runtime.

`cli-pipes` ran another six rotations on 24.19. Reading a real
pipe, the first registry byte arrived after 303 → 33 ms cold,
the process exited at 324 → 38 ms (8.56×, 7.83–9.02, SD 0.43).
Delaying the consumer by 1 ms every 64 KiB gave 367 → 71 ms,
5.06× (4.97–5.54, SD 0.24). No partial responses. Separate
traced runs started a 1 ms event loop monitor before importing
the CLI. Median maximum gap dropped from 287 to 15 ms cold,
228 to 16 for tools. The traced commands had zero active resources
at the median before and after.

The cost at build time is real. `pack-check-1` through `pack-check-6`
alternated b6504ab and the new package on 24.19. Each arm produced
one tarball integrity across six builds. Size was 2,623,184 →
2,645,355 bytes. Elapsed 1,251 → 1,601 ms, paired increase
360 ms (284–393, SD 40). Family CPU 1,657 → 2,176 ms, sampled
peak RSS 217 → 265 MiB, peak descriptors 56 on both sides.
Staging happens once for a release. Installation runs no new script.

### Listing many saved runs

`lab/catalog-data.mjs` built valid v1 manifests on Btrfs with
distinct canonical directories, tied timestamps and one checkout or
32 roots. The latter use local Git pointers to the same common
directory. They simulate registrations, without real working trees.
No worker, artifact or journal history contributes to these timings.
`lab/catalog.mjs` checks the order, total and SHA-256 of every list
against the fixture, then compares every CLI byte to the canonical
answer. Node 26.14, imports outside individual calls. Charge imports,
collection, cross-checks and exit in the whole process.

`catalog-instrument` traced 10k manifests. On a single workspace,
realpath / lstat / readFile calls went from 40,002 / 60,006 / 10,000
to 20,004 / 12 / 10,000. Across 32 roots they went from 59,376 /
79,380 / 29,374 to 20,128 / 260 / 10,062. At most eight operations
outstanding in both. Resolve every directory and the store named by
every manifest. Group by the exact workspace string **only for this
list**. Resolve each group's project after reading the manifests.
Check the project and manifest again on selection, even with a source
already open. A pointer changed between two batches now applies to
both batches. See the failing control at `logs/catalog-red`.

In four rotations in `catalog-vary` the first 1k list across 32
workspaces took 84 ms at 122b7d7. Skipping the current workspace
check took 96, sharing each check within one batch 91, keeping
promises for the list 33 and grouping after all reads 31. Synchronous
reads took 44 ms. In `catalog-order`, 10k took 622 ms. Grouping alone
took 262 ms, parsing dates once as well took 221. Reading four at a
time took 300 and 32 at a time took 170. Keep the same descriptor
bound. Dropping the second realpath took 165 ms but gave up an
independent check on where the manifest points.

`catalog-final` is the first implementation with both checks. Its
whole process fell from 5.22 to 1.90 seconds, but loop p99 on a
shorter list operation sometimes rose. `catalog-input` sent 512
numbered messages over a real pipe at 2 ms intervals in five pairs.
All arrived once in order. Stall traces still showed 14–17 ms near
the beginning. `catalog-delay` varied when to build the paths, parse
dates and yield. Across four rotations the first 10k list took
223 ms with a 17.4 ms maximum gap. Building paths in each batch
took 186 and 7.8 ms. Parsing dates in the same batch took 191 and
4.9 ms. Adding three explicit yields took 194 and 2.4 ms. Keep
the first two changes. They spread work across existing reads and
avoid holding a second list of 10k paths.

`catalog-bounded` has eight fresh rotations of d5175bc, c968bef
and the final implementation. Each scenario does a first and
second listing then runs the in-process CLI. All checks passed.
These first calls are in order within a process. The one-run
call also pays for warming the code.

| Runs and workspaces | First ms, release → branch | Paired (range, SD) | CPU ms | Max loop gap ms |
| --- | ---: | --- | ---: | ---: |
| 1 × 1 | 3.43 → 3.56 | 0.97× (0.89–1.05, 0.06) | 3.71 → 3.84 | 2.23 → 2.02 |
| 8 × 1 | 1.78 → 1.33 | 1.36× (1.26–1.76, 0.16) | 3.13 → 2.03 | 1.54 → 1.42 |
| 128 × 1 | 12.33 → 4.75 | 2.67× (1.96–3.16, 0.36) | 29.5 → 12.4 | 1.40 → 1.55 |
| 1k × 1 | 72 → 24 | 2.89× (2.79–3.26, 0.15) | 190 → 73 | 3.26 → 1.42 |
| 1k across 32 | 82 → 25 | 3.32× (3.02–3.58, 0.20) | 245 → 73 | 2.68 → 1.38 |
| 10k × 1 | 622 → 184 | 3.42× (3.27–3.73, 0.17) | 1,671 → 581 | 27.4 → 6.2 |
| 10k across 32 | 759 → 163 | 4.68× (4.26–4.80, 0.18) | 2,306 → 541 | 27.0 → 5.1 |

Across all 21 operations, process elapsed 5,104 → 1,813 ms
(2.84×, 2.78–2.90, SD 0.05). CPU 13.74 → 4.62 s, sampled
peak RSS 187 → 175 MiB, peak fds about 22. Against c968bef
the same process gained 2.82×. First and repeat 10k across 32
gained 4.65× and 4.41× against that control. Before collection
the 1k calls grew by about 3 MiB more than the release. The 10k
calls grew by 15–22 MiB less. Loop p99 measured every millisecond
rose for 10k across 32 from 1.19 to 1.38 ms in spite of the
shorter worst stall. Check separately against external inputs.

`catalog-responsive` repeats the 512-message pipe test in seven
alternating pairs with the final code. Among **inputs sent during
the operation** on the 10k list across 32, p99 to the handler fell
19.0 → 3.84 ms (paired median 5.14×, 4.06–9.94, SD 2.33).
Selecting the latest and reading status took 819 → 215 ms and
its active p99 fell 22.2 → 2.46 ms. Serializing all 10k runs took
the active p99 to 37.4 → 21.5 ms. Over the fixed entire stream,
including idle time after listing, the list's p99 was 15.37 →
0.64 ms. The shorter operation leaves more idle messages in that
sample. Do not attribute the full ratio to handler improvements.

`logs/p4-third` covers the scoped format and package checks,
`npm run check`, 23 focused tests, API and reference verification,
offline Pi 1.10 and the Git pointer test on 22.19, 24.19 and
26.14. The project listing holds no cross-call identity cache.
A workspace pointer can still move after it was checked. Opening
a listing always checks the selected project independently.

`catalog-packed` launched the installed CLI on 24.19 for this
10k fixture across 32 roots. Eight rotations, cold then warm
compile cache in independent processes, through exit. Every
`status --latest --json` selected `run-00408`. Every
`runs --json` returned the same 3,436,893 bytes.

| Operation | Cold ms | Paired (range, SD) | Warm ms | Paired (range, SD) |
| --- | ---: | --- | ---: | --- |
| Latest | 1,386 → 485 | 2.86× (2.76–2.96, 0.07) | 1,380 → 447 | 3.12× (2.91–3.23, 0.10) |
| List | 1,430 → 506 | 2.83× (2.64–2.97, 0.11) | 1,392 → 480 | 2.91× (2.79–3.02, 0.08) |

Cold CPU fell 3,545 → 1,110 ms and 3,624 → 1,137 ms respectively.
Kernel peak RSS fell 173 → 105 and 189 → 124 MiB. Peak sampled
descriptor count stayed at 28. Against c968bef, the cold commands
improved 2.75× and 2.76×.

## Long-running sessions and verified histories

### Reproduce the shape of a cold read

Use `lab/run-history.py`, the unchanged `bench/history.ts` and
release fixtures in `history-fixtures` on Btrfs. Check SHA-256
of journal and manifest before and after every run, projection
digest, worker result and revision. A saved process reads without
an owner, queries status, result and tail, then opens through a
new catalog while the first reader is still live. A separate
owning process verifies the checkpoint, restores the runtime,
queries it and closes. Use a separate compile cache per arm and
workload on Node 26.14.

Here are screening medians in ms from two rotations of release
and c968bef in `history-round`. `history-extra` adds one diagnostic
pair at one million revisions (422,790,504 bytes). These numbers
include earlier improvements in this branch. Measure any new
change against both controls.

| Shape | First saved | New catalog | Owner reopen |
| --- | ---: | ---: | ---: |
| 1k fixed | 55 → 45 | 1 → 1 | 55 → 48 |
| 1k long | 51 → 36 | 2 → 1 | 60 → 50 |
| 1k mixed | 53 → 47 | 2 → 2 | 64 → 60 |
| 10k fixed | 147 → 101 | 4 → 4 | 154 → 101 |
| 10k long | 166 → 118 | 4 → 4 | 186 → 127 |
| 10k mixed | 203 → 155 | 9 → 9 | 244 → 204 |
| 100k fixed | 971 → 554 | 25 → 26 | 951 → 542 |
| 100k mixed | 1,579 → 993 | 61 → 61 | 1,990 → 1,466 |
| 1M fixed | 8,867 → 4,679 | 218 → 245 | 9,025 → 4,951 |

`history-profile` captured 150 µs CPU profiles of c968bef. See
`lab/cpu-tree.py` and the adjacent `.cpu` files. In the 100k mixed
saved process the nearest engine frame was the journal scan for
535 ms and the specialized digest for 96 ms. Canonical JSON
and GC took another 116 and 172 ms. The owner trace showed a
588 ms maximum loop gap during open, with replay, checkpoint
validation, copying and request indexing still synchronous.
The profiler changes timings. Repeat with independent input.

1. Compare cheaper validation of common records against a different
   representation of a scanned history. Seek a further 20% off
   100k first read and half the peak working memory at one million.
   Include exact semantic, byte offset, malformed and torn cases.
2. Compare slicing the owner's work against removing copies and
   serializations. Seek at least 5× shorter stalls with no change
   in checkpoint diagnostics, recovery or ability to resume.
3. Measure full and partial event delivery, held and abandoned
   readers and suffix updates. Seek 10× on repeated delivery. Keep
   complete byte verification on a new reader. A digest written
   beside editable data cannot authenticate that data.
4. Retest signed continuation, context assembly and growth with many
   turns, including late steering, history damage and interruptions.
   Separate mandatory reads of mutable evidence from work that can
   depend only on the change in history.

### Scanning and keeping only what a reader needs

`lab/history-vary.py` builds isolated variants of c968bef. The
screens in `scan-first` used four rotations and a 1 ms timer.
The first timer interval can include startup. Cold read elapsed
starts at the call. All 128 opens and the subsequent inspections
passed. Rounded medians in ms follow.

| Scanner | Fixed 100k | Mixed 100k | Mixed CPU | Mixed loop p99 |
| --- | ---: | ---: | ---: | ---: |
| Existing | 559 | 992 | 1,500 | 10.5 |
| Narrow Zod schema for two flat events | 505 | 968 | 1,375 | 13.7 |
| Check the decoded fields by hand | 415 | 908 | 1,316 | 8.2 |
| Use the Zod leaf checks | 462 | 950 | 1,348 | 11.2 |
| Check the transition with its whole schema | 487 | 968 | 1,367 | 13.6 |
| Match a restricted capacity wire format | 425 | 1,101 | 1,614 | 8.9 |
| Keep only revision, transition and digest | 553 | 1,005 | 1,507 | 10.9 |
| Reuse digest string identities | 566 | 988 | 1,464 | 10.8 |
| Read 128 KiB blocks | 560 | 1,052 | 1,566 | 4.7 |
| Yield after 2 ms at 128-record boundaries | 575 | 1,012 | 1,513 | 5.7 |
| Hand checks, smaller records, reuse and yields | 407 | 908 | 1,274 | 5.0 |

A second grammar for a restricted subset of the wire format lost
on mixed records and still needed the ordinary parser on unusual
inputs. The fastest validation shortcut duplicates the constraints
on three nested objects and two kinds of transition. Under 10%
off the mixed first read does not justify a second schema. Even
that shortcut left 577 ms maximum owner stalls in three rotations
of `scan-owner`, against 599 on the original. `cpu-verify` shows
another 110 ms building the owner's request index on one million
records directly after checking all the IDs.

`scan-million` and `kept-memory` show why a smaller record during
verification is only part of the answer. Two rotations per
screen. With one million fixed records, keeping only a digest
and a nested revision and transition pair cut peak RSS during
open from 890 to 719 MiB in the latter, but **raised** the live
heap after collection by 40 MiB. The old reader flattens the
record after replay. Keeping the nested pair adds a million objects.
All arms returned to within 1.3 MiB of the initial heap after drop.

`lab/layout.py` compares flat entries, separate digest and transition
arrays, packed binary digests in 64 KiB blocks and sharing up to
32 repeated capacity values. These are first-open experiments, with
no general implementation for appends to a partially filled block.
`layout-sanity` checks the returned IDs, revisions and transition
digests against the journal for 1k mixed frames. `layout-million`
uses two rotations, three collections per boundary and a fresh
process each time. Growth refers to collected heap while the
source is held. External includes buffers and the initial level.

| Fixed one million | Open ms | Growth MiB | External MiB | Process peak MiB |
| --- | ---: | ---: | ---: | ---: |
| 17e03a3 | 5,168 | 227 | 4 | 905 |
| Flat digest and transition | 5,107 | 229 | 4 | 662 |
| Also keep revision | 5,089 | 237 | 4 | 702 |
| Two arrays | 4,839 | 201 | 4 | 606 |
| Binary digests | 4,888 | 115 | 35 | 535 |
| Also share repeated capacity values | 4,777 | 62 | 35 | 430 |
| Flat pair, narrow schema, periodic yields | 4,324 | 230 | 4 | 445 |

The fixed control has just eight capacity values. Sharing these
saves almost nothing on the 100k mixed fixture. In three rotations
of `layout-100k` the ordinary reader retained 37.4 MiB of heap
and took 51 ms for a full event query. Packed digests retained
26.1 MiB plus the extra buffers and took 57 ms. Peak sampled RSS
through the calls including queries rose from 276 to 293 MiB.
Reject a custom digest codec and a cache specific to one benchmark.

### Replaying committed events on a live runtime

`lab/history-events.mjs` checks subscriptions and event queries
with a coordinator identity. The first two runs `event-smoke`
and `event-baseline` stopped on a mistaken harness assertion.
A saved source freezes the array and each event. The owning
runtime freezes the outer query result too. `events-smoke` and
`events-baseline` check both exact contracts. During replay
every event must be frozen with a frozen transition, carry the
current owner epoch and have the next revision. The differential
mode compares every ID and canonical transition digest against
the original journal.

On 100k mixed revisions, a subscriber that failed synchronously
after three callbacks still paid for copying 100k journal frames.
`events-model`, four rotations on 17e03a3, compares the full
operation. Here the first subscriber fails. A second subscribes
from zero, then a full query is repeated while the previous reply
is still held. The process also pays for open, another successful
subscription, queries and subscriptions near the tail, post-GC
samples, status validation, checkpoint, close and final file checks.
The 100k history starts with an acceptance for 1,000 workers.

| Design | Failed listener ms | Full listener ms | Query ms | Repeat ms | Whole ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 307 | 356 | 360 | 387 | 4,218 | 572 |
| Clone 128 frames per batch | 16 | 286 | 287 | 283 | 3,589 | 463 |
| Clone one event's fields | 17 | 308 | 300 | 301 | 3,660 | 475 |
| Freeze the full journal frame on access | 4.6 | 71 | 17 | 13 | 2,483 | 358 |
| Freeze all transitions at open | 0.6 | 10 | 14 | 10 | 2,498 | 358 |
| Freeze requested transitions on access | 4.7 | 32 | 17 | 14 | 2,467 | 355 |
| Also weakly cache a whole query | 5.3 | 34 | 17 | 0.05 | 2,458 | 351 |
| Keep the last full query strongly | 4.5 | 33 | 16 | 0.09 | 2,459 | 353 |
| Yield during the serialized query | 4.9 | 32 | 18 | 15 | 2,469 | 355 |

See `lab/event-vary.py`, `events-screen` and `events-shape`. A
strong cache can retain a large reply until another query, and
a weak one depends on what the consumer still holds. Both changed
whole elapsed by less than 1% vs sharing just the transitions.
Freezing up front added 38 ms to open even for a reader requesting
only the last event. Keep publication on demand. Leave registration
and replay synchronous so a listener can join in the middle of
publishing a group and see each revision exactly once.

#### A first listener that reads to the end

The store keeps parsed transitions private. A published transition
from a live commit is already deeply frozen. After reopening, freeze
a transition before its first publication. Each call gets its own
immutable event envelope with the current owner and the original
transaction ID. The runtime reads up to the captured revision and
stops as soon as a listener is detached. It never exposes the
journal frame, request or artifact inventory. Ordinary storage
callers can still mutate their detached copies.

`events-fresh` has eight rotations of release, 17e03a3 and this
change on the same mixed history. Node 26.14, 100,000 revisions,
1,000 workers. No event was delivered before the first full
subscription. A full query follows with the first subscriber gone.
The next query runs while its predecessor is held. The collector
runs at explicit boundaries. No cached reply. See `lab/run.sh`,
`events-fresh/series.json` and `paired` in that folder.

| Boundary | Elapsed ms | Paired (range, SD) vs release | CPU ms | Max gap ms |
| --- | ---: | --- | ---: | ---: |
| Restore owner | 1,840 → 1,377 | 1.35× (1.32–1.39, 0.03) | 2,402 → 1,933 | 759 → 547 |
| First complete subscription | 348 → 38 | 9.25× (8.71–11.09, 0.76) | 525 → 60 | 350 → 39 |
| Full event query | 342 → 17.2 | 20.09× (18.05–23.50, 1.80) | 515 → 23 | 344 → 19 |
| Repeat full query | 371 → 12.4 | 29.79× (26.53–30.91, 1.40) | 573 → 16 | 373 → 14 |
| Second complete subscription | 348 → 18.4 | 18.95× (17.66–20.43, 0.95) | 520 → 43 | 349 → 20 |
| Last ten events | 0.10 → 0.05 | 2.07× (1.45–2.61, 0.33) | 0.11 → 0.06 | 1.24 → 1.18 |
| Close | 84.8 → 88.2 | 0.96× (0.92–2.22, 0.45) | 116 → 120 | 7.1 → 6.0 |
| Process through exit | 4,624 → 2,457 | 1.87× (1.84–1.93, 0.03) | 7,376 → 4,436 | — |

Every complete replay, query and whole process improved. Close
was slower in seven pairs versus release. Against 17e03a3 open
was flat at 1,380 → 1,377 ms and close 89.3 → 88.2 ms. This
change alone gained 9.61× on the first subscription, 21.45× on
the full query and 1.72× through exit. The shorter owner open
against the release comes from earlier work.

Sampler peak RSS fell 679 → 355 MiB, peak descriptors about 22
in both, no observed surviving descendants. With a full query
held, collected heap growth was 145 → 107 MiB. With all replies
dropped it was 88 → 85 MiB, after close 95 → 90 MiB and after
dropping the host 1.44 → 2.57 MiB. The last figure was 2.56 MiB
before this change. The late subscriber failing after three
callbacks took 319 → 0.20 ms. Its transitions had already been
frozen for earlier readers.

`events-cold` asked for all events before subscribing in seven
rotations of the fixed-state 100k control. That first query
took 277 → 18.9 ms (14.64×, 11.86–16.05, SD 1.54). CPU 413 →
26 ms, worst timer gap 279 → 20 ms. Whole process 3,042 →
1,281 ms (2.35×, 2.24–2.55, SD 0.10), CPU 5,154 → 2,483 ms,
peak 538 → 298 MiB. Close rose 5.37 → 5.81 ms.

`events-failures` ran six more rotations, with a listener
throwing after three callbacks before any other viewer. On 1k
mixed, 10k long and 100k mixed histories that cost 3.50 → 0.84,
20.25 → 0.20 and 323 → 3.54 ms. The paired ratios were 4.27×,
103× and 92×. The first three records on the mixed run include
the large acceptance. The next reader received every event,
taking 373 → 33.6 ms at 100k (10.87×, 10.40–11.61, SD 0.52).
The whole process fell from 5,600 to 3,143 ms (1.78×, 1.74–1.84,
SD 0.04), CPU 9.00 → 5.48 s and peak RSS 566 → 350 MiB. Close
rose 7.0 → 7.4, 6.9 → 8.4 and 85.2 → 86.1 ms respectively.

`events-compare` checked each individual event and the complete
state on 1k fixed, 10k long and 100k mixed. `logs/events-red`
reported only test filenames, so `logs/events-red-same` repeated
the control in one isolate. The new tests failed on distinct
copies and the missing reader. `logs/events-green-same` passed
after the change. `logs/p4-ninth` includes the repository checks,
239 tests, API and reference verification, isolated pack, scripted
Pi 1.10 and the new runtime case on all three Node versions.
Tests cover a nested subscription during publication, a throwing
listener, a shallow-frozen input, mutation via detached copies,
new owner epochs, faulted syncs and real owner loss.

#### After actual workers have finished

For this check `lab/history-real.mjs 1 5` copied the release
journals, checkpoints and artifacts from the single and repeated
1,000-worker queues. Only the manifest location and workspace
changed. The first journal has 26,001 revisions, 24,561,923 bytes
and 8,007 artifact files. The second has 134,001 revisions,
121,868,235 bytes and 36,007 artifact files. Both still have every
result and delivery. `check-real` compared every event ID and
transition digest with the first journal. The fixture hashes and
expected states live in `history-fixtures/create-*-real.jsonl`.

`events-real` ran six pairs through 5f1423e against the release.
First complete subscription fell from 178 to 20.6 ms (8.77×,
7.71–9.52, SD 0.63). The next full query fell from 175 to 5.09 ms
(33.75×, 15.88–38.41, SD 8.43). Heap growth while holding that
answer fell 93 → 72 MiB. Through exit, 3,368 → 2,437 ms (1.39×,
1.36–1.40, SD 0.016), CPU 5,489 → 4,087 ms, peak 436 → 359 MiB,
close 123 → 119 ms. Recovery alone still took 1,405 ms and blocked
the event loop for 727 ms.

Two diagnostic pairs on the larger copy (`events-long`) exposed
that ceiling. A first complete subscription took 916 → 117 ms,
query 939 → 25 ms, whole process 16.36 → 11.01 s, CPU 26.85 →
19.16 s and peak 1,435 → 1,216 MiB. Restore alone took 7.60 →
7.02 s, with a 4.26 → 3.93 s worst timer gap. Collected heap
growth with the answer held fell 435 → 333 MiB. With that answer
gone, both owners still needed about 304 MiB.

#### Work between journal reads

The million-revision trace spent about 114 ms making a second
index of all request IDs after already checking each for uniqueness.
The owner can fill its retry lookup as it verifies the chain and
discard it on any failure. Readers still use sets. We also check
the elapsed time after every 128 frames, returning to the event loop
after about 2 ms. This keeps the IO block size and all validation.
One large record, an artifact and GC can each overrun this interval.

`map-first` and `map-extra` compare that change alone to 5f1423e,
five pairs with the 1 ms loop monitor. The first phase includes
startup in the loop observations. Node 26.14, same files per pair.

| Shape and first open | Elapsed ms | CPU ms | p99 gap ms | Worst gap ms |
| --- | ---: | ---: | ---: | ---: |
| 1k fixed owner | 50 → 51 | 80 → 78 | 27 → 20 | 27 → 20 |
| 10k long owner | 138 → 136 | 224 → 193 | 35 → 25 | 35 → 25 |
| 100k fixed owner | 555 → 556 | 835 → 813 | 18.6 → 6.0 | 39 → 21 |
| 100k fixed saved | 543 → 536 | 809 → 783 | 37.7 → 5.6 | 38 → 18 |
| 100k mixed owner | 1,397 → 1,425 | 1,949 → 1,998 | 11.0 → 6.2 | 588 → 587 |
| 100k mixed saved | 991 → 1,030 | 1,487 → 1,559 | 10.6 → 5.8 | 37 → 40 |
| 1M fixed owner | 4,879 → 4,746 | 6,532 → 6,583 | 30.5 → 5.9 | 126 → 57 |

At 1M the paired p99 ratio was 5.15× (4.01–5.72, SD 0.64).
Peak RSS fell 930 → 888 MiB. Whole time fell 5,061 → 4,946 ms
(1.03×, 1.00–1.03, SD 0.011) while CPU rose 6,733 → 6,786 ms.
Mixed runs took 2–4% longer on this screen. Their largest stalls
survived the scan change. In particular a p99 from a timer running
inside the stalled process can miss nearly all the time waiting.

`lab/recovery-input.mjs` instead sends numbered lines from a
separate process roughly every 2 ms and measures from each write
to its handler and back. Only writes during open count. It checks
order and count through EOF, revision, full state digest, last ten
events on owners, delivery counts where present and confirmed
close. It checks manifest and journal hashes around every child.
This is a control for responsiveness during open. The application
still has to do its own work after receiving input.

`scan-quantum` has four rotations of nine designs from
`lab/scan-quantum.py`. With 100k fixed records, time to the
handler at p99 fell from 33.5 to 15.3 ms. Keeping only the new
index gave 31.4 ms, using 256 KiB blocks 23.5 ms, pausing every
512 records 22.9 ms. Resetting the clock at each block gave
14.7 ms. Waiting 4, 6 and 8 ms gave 16.2, 19.3 and 20.2 ms.
Mixed saved p99 stayed around 30 ms for all nine. In three
rotations at 1M, `pipe-bounds`, the 2, 4 and 8 ms checks gave
16.5, 19.0 and 20.9 ms. The 2 ms version let the fewest lines
wait over 16 ms. Use the same interval as saved projection replay.

`pipe-owner` ran six fresh rotations at 1M. The generator keeps
the same rate for the whole open, so longer opens receive more
lines. The medians below are over per-process observations.

| Measure | v0.2.2 | 5f1423e | Combined scan |
| --- | ---: | ---: | ---: |
| Writes during open | 4,380 | 2,377 | 2,344 |
| To handler p50 / p95 ms | 15 / 1,284 | 8.5 / 31.5 | 1.3 / 4.4 |
| To handler p99 / worst ms | 1,645 / 1,734 | 106 / 143 | 16.1 / 53 |
| Write to reply p99 ms | 1,646 | 107 | 16.1 |
| Open elapsed / CPU ms | 9,009 / 10,626 | 4,889 / 6,626 | 4,810 / 6,637 |
| Through exit elapsed / CPU ms | 9,708 / 11,677 | 5,575 / 7,639 | 5,505 / 7,648 |
| Peak RSS including sender MiB | 1,022 | 1,018 | 979 |

The paired p99 improvement was 101.58× against the release
(89.62–107.71, SD 6.35) and 6.47× against 5f1423e (5.51–7.79,
SD 0.79). Through exit 1.77× (1.72–1.81, SD 0.032) and 1.01×
(1.00–1.02, SD 0.008). Peak 45 descriptors, one reader child
and none left. The million records change capacity in a fixed
projection. An interactive run with real workers has more to do.

`pipe-open` repeated at 100k in six more rotations. Fixed owner
p99 was 170 → 32 → 14 ms, open 956 → 553 → 573 ms. Mixed saved
p99 was 476 → 29 → 30 ms, open 1,587 → 1,054 → 1,046 ms. Mixed
owner p99 was 752 → 576 → 560 ms, open 1,914 → 1,429 → 1,450 ms.
The three processes with checks and sender cost 5,478 → 4,038 →
4,086 ms, CPU 7,191 → 5,744 → 5,817 ms and peak 467 → 451 →
457 MiB. Keep the scan change for the improvement on long streams
of short frames. There is a small elapsed cost at 100k fixed and
no clear gain from this change on the mixed reader. Next target
the half-second checkpoint stall. Aim below 60 ms at p99 with no
loss of semantic validation.

`logs/p4-thirteenth` includes the repository checks, 240 tests
on Node 24.19 and the new retry test on all three runtimes.
A validly rehashed duplicate in frame 257 still fails at the
exact offset. The test also retries the first, middle and last
requests out of order, including a literal `__proto__` ID.
`logs/p4-fifteenth` and `p4-sixteenth` cover the pipe runs.

### Recovery without three copies of the run

`lab/owner-vary.py` separated the costs at 100k mixed. In four
rotations on the version before the event changes (`owner-screen`),
inspection took 745 ms, parsing the checkpoint 19, checking its
schema 56, applying the journal 291, comparing two canonical
digests 217 and copying the resulting state again 46. This
work is on the owner path even when no worker needs to restart.

| Experiment | Open ms | Longest pause ms |
| --- | ---: | ---: |
| Instrumented control | 1,389 | 576 |
| Compare the two JSON strings first | 1,420 | 616 |
| Compare the two objects first | 1,239 | 403 |
| Transfer the private state only | 1,358 | 578 |
| Pause during detached replay | 1,444 | 215 |
| Also compare objects and transfer the state | 1,217 | 127 |
| Also share mutable input | 1,118 | 118 |
| Freeze those inputs first | 1,133 | 118 |
| Skip freezing scalar-only updates | 1,146 | 119 |
| Check tables in groups of 64 | 1,134 | 39 |
| Combine with the bounded journal scan | 1,125 | 39 |

Keeping a mutable event and its row in two places is unsafe.
The recovering owner can freeze the parsed transition before
retaining any rows from it. Scalar capacity and response updates
store no part of the object. A saved reader has private ownership
until publication. It can keep freezing on demand as before. The
ordinary detached store reader must still copy mutable inputs.
Three rotations in `owner-input` isolated the second index on
the 1M control. The full combination reduced the longest pause
from 120 to 20 ms, while opening took 4,906 → 4,706 ms.

#### What happens to a 48,427,872-byte checkpoint?

The one-round and five-round queues reveal a different limit.
See `lab/equal-rows.py`, `lab/encoder-proof.py`, `owner-real`,
`owner-shapes`, `owner-large`, `proof-normal`, `proof-mixed`
and `proof-big`. These are instrumented design screens of two
or three rotations each. On the longer history, the control
spent 2,333 ms on inspection, 223 parsing, 283 on schema checks,
2,114 in replay, 1,436 comparing digests and 453 in the final
clone. The overlapping allocation peaks are costly too.

| Design screen on 134,001 revisions | Open ms | Worst gap ms | Peak RSS MiB | Collected growth MiB |
| --- | ---: | ---: | ---: | ---: |
| Instrumented control | 6,910 | 4,059 | 1,439 | 303 |
| First try object equality | 5,636 | 2,736 | 1,095 | 303 |
| Sliced replay, shared rows and batched checks | 4,516 | 206 | 833 | 168 |
| Compare in groups after parsing all JSON | 4,257 | 220 | 640 | 170 |
| Rebuild the entire file with the existing encoder | 4,131 | 47 | 574 | 169 |
| Validate and compare a group at a time | 4,017 | 48 | 522 | 169 |

The last two avoid a single 47 MiB parse. The existing encoder
keeps bytes to write later. Here we can drop each group immediately.
Serializing raw replay rows lost on valid attempt records because
their key order differs from the schema output. That attempt used
the fallback and took 1,313 ms with a 410 ms pause on 26,001
records. Checking and then encoding the schema output there took
971 ms with a 49 ms pause.

#### Recovery rules to verify

- A prefix can suggest which revision to replay. Require the
  emitted header for that revision and its verified journal link.
  Always run the semantic reducer. Never load a table from the
  checkpoint into the owner.
- On a large v1 core projection, validate metadata and each table
  group from replay. Require unchanged values under the schema,
  the emitted field and row order, all separators and exact EOF.
  Small inputs under 256 KiB use the normal parser directly.
- On any mismatch, including formatting, optional fields or
  older layouts, use the normal decoder and comparison. Compare
  decoded objects before the existing canonical digest. Preserve
  legacy artifact verification and the same warnings on corruption.
- Restore the owner by transferring the private tables once and
  applying any tail to them. Confirm ownership again if work
  continues after the store opens. Do not change detached reads,
  request retry authority or scheduling indexes.

The first two comparisons with 3605609 in `recover-preview`
and `recover-stalls` passed the input target. At 100k mixed,
p99 to the handler was 566 → 30 ms and at 134,001 revisions
3,935 → 22 ms. But the initial 100k close CPU rose 115 → 208 ms
and the larger close used 745 → 826 ms. On both runs the files
being replaced were still the exact values just verified. Test
whether close can republish the same bytes, keeping replacement,
sync and failure behavior, without pinning those files in memory.

#### History benchmark before optimizing close

Six rotations of release, 3605609 and the first implementation
in `recover-first`, `recover-first-saved` and `recover-1m`.
Node 26.14 and Btrfs with the 1 ms monitor. Times in ms. The
saved control uses the same loop for scheduling private replay.
It still never opens a checkpoint.

| Shape | Owner open | First saved | Owner process through exit |
| --- | ---: | ---: | ---: |
| 1k fixed | 53 → 48 → 47 | — | 173 → 169 → 168 |
| 1k long | 60 → 51 → 51 | — | 189 → 178 → 176 |
| 1k mixed | 67 → 62 → 57 | 58 → 47 → 48 | 193 → 183 → 180 |
| 10k fixed | 154 → 104 → 104 | — | 276 → 230 → 225 |
| 10k long | 186 → 130 → 125 | 181 → 108 → 111 | 316 → 278 → 255 |
| 10k mixed | 266 → 211 → 191 | — | 423 → 385 → 350 |
| 100k fixed | 1,015 → 585 → 582 | 951 → 534 → 540 | 1,184 → 757 → 729 |
| 100k mixed | 1,881 → 1,433 → 1,107 | 1,559 → 1,005 → 1,001 | 2,271 → 1,836 → 1,505 |
| 1M fixed | 9,020 → 4,763 → 4,702 | — | 9,208 → 4,982 → 4,895 |

At 100k mixed the paired open ratio against v0.2.2 was 1.69×
(1.64–1.73, SD 0.041). The longest loop gap fell 773 → 41 ms,
18.75× (17.76–20.19, SD 0.89). Through exit 1.50× (1.47–1.55,
SD 0.031), CPU 2,927 → 2,162 ms and peak RSS 385 → 297 MiB.
Versus 3605609, open improved 1.27× and the worst gap 14.17×.
The first status query regressed from 51 → 52 → 57 ms, losing all
six pairs to 3605609. Close took 80 → 78 → 70 ms here, with
different collection timing from the earlier forced-GC screen.

At 1M, open improved 1.92× versus release (1.85–1.95, SD 0.037),
but just 1.01× versus 3605609 (0.98–1.03, SD 0.018). The worst
gap was 1,706 → 57 → 22 ms, p99 45 → 6.2 → 6.4 ms. Still need to
check every frame in this 423 MB journal. Through exit 1.89×
against release (1.82–1.91, SD 0.032), CPU 10,804 → 6,714 ms
and peak 937 → 882 MiB. The tiny projection here takes under
1 ms to read after open.

#### Compatibility and interrupted reads

`lab/recovery-mutations.mjs` copies the 10k mixed fixture to
two separate locations. It checks 103 encodings against the
actual release and the final recovery implementation, including
duplicate members, unusual number encodings, escaped keys, row
substitution, hostile keys, an invalid UTF-8 sequence, truncation,
a later revision, legacy defaults and unknown fields. On each
open compare the verified projection, accepted revision, warnings
and final state. Check that the read left the journal and checkpoint
intact. In `mutations-{22.19.0,24.19.0,26.14.0}`, all six
`cases.json` files have the same SHA-256. Each retained the same
27 projected states and rejected the other 76. They all restored
the same 10,000-revision state from the journal. **All three
directories ran Node 26.14.0.** The driver reloaded the default
path. Its saved `env` identifies the actual runtime. Keep these
as three repeats on that version. The first two labels were
wrong. The version audit found no further name mismatches among
the saved `meta` and `env` files in the follow-up study.

In `lab/p4-thirty-one.sh` the revised runner selects an explicit
binary, checks its version and the child search path, and records
the version in each `recheck-mutations-{22.19.0,24.19.0,26.14.0}/env`.
All six new outputs agree byte for byte across those three
runtimes, with the same 27 accepted projections and 76 rejections.
The SHA-256 of each `cases.json` is
`e42b57b36afd14a5b4c680d988b8501c9908c2f531a4c46e8bffe3385f188d0c`.

`logs/p4-seventeenth` and `p4-eighteenth` cover the first version.
Node 22 did not accept the newer test isolation flag. Both new
tests passed with its experimental spelling in
`logs/recover-bounds-actual-22`. The final version keeps ordinary
synchronous detached reads separate from private cooperative
replay. `logs/p4-twenty-two` covers the repository checks, 244
focused tests including nested models, the new cases on all three
runtimes with default isolation, API and reference checks, the
installed package and native Pi 1.10 with a scripted provider.
`recovered-exact` checked every committed event against the journal
on 1k mixed, 10k long, 100k mixed and both actual scripted queues.

The regression cases replace the owner claim across a forced
yield, check that an invalid large checkpoint stays on disk, make
same-length edits at the end of a group, compare a reordered file
and a trailing newline, restore a tail, retry the original receipt
and accept a new dependent worker. The old snapshot remains
unchanged. The first status cost still needs attention.

#### Can the process still handle input?

`recovered-pipe` rotated v0.2.2, 3605609 and cb459cc six times.
Each run uses a fresh process per history. The independent sender,
2 ms interval and checks are the same as in `pipe-owner`. The
first three columns show time to the handler at p99. Each row
uses medians of process percentiles and the paired ratio against
the release. The last column is open elapsed time with input.
All times in ms.

| Shape | v0.2.2 | Scan only | With recovery | Paired p99 (range, SD) | Owner open |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100k mixed | 741 | 551 | 31.1 | 23.72× (22.38–26.59, 1.49) | 1,881 → 1,130 |
| One queue | 730 | 733 | 41.1 | 18.33× (15.95–19.29, 1.16) | 1,462 → 1,002 |
| Five rounds | 3,952 | 3,955 | 22.6 | 178.61× (165.94–187.75, 7.63) | 7,233 → 4,223 |

For the five rounds the improvement in input p99 over 3605609
alone was 174.90× (169.80–187.09, SD 6.76). Time to the handler
at p50 / p95 went from 442 / 3,664 to 0.8 / 2.8 ms against
v0.2.2. Write to reply at p99 fell 3,953 → 22.6 ms. The median
of the longest waits went from 4,023 to 47.5 ms. The single
worst wait in six runs was 4,187 → 50.8 ms. Of all 21,097 lines
sent during release opens, 12,569 waited over 100 ms. None of
12,376 did after this change. The work that still blocks input
clusters around reading and applying the 1,000-worker acceptance.
More lines fall into these pauses in a short run as a share of all
writes, which explains why p99 is higher with just one queue.

The five-round owner open improved 1.71× (1.64–1.76, SD 0.046).
CPU 9,975 → 5,807 ms, reader peak 1,257 → 522 MiB. With checks
and close that child took 9,147 → 6,146 ms. Across all three
histories and the sender, elapsed 13,549 → 9,350 ms (1.44×,
1.41–1.46, SD 0.022), CPU 18,487 → 13,009 ms, peak 1,500 →
853 MiB. About 47–49 descriptors and no observed children left.
This tests responsiveness during open. The engine still needs
to finish recovery before it can execute commands for that run.

#### Restore a queue with no synthetic input

`recovered-normal` and `recovered-timing` ran six more rotations
per release queue. Same versions as `recovered-pipe`, fresh
process per queue, `EVENT_ONLY_OPEN=1` with explicit GC between
stages. Check status, every result and delivered count, then close
and drop the runtime variable. There is no event query here.
The caller can still hold status data during collection. A final
measurement in this stack is not a test that every reference died.

| Measure | One queue | Five rounds |
| --- | ---: | ---: |
| Open elapsed ms | 1,439 → 978 | 7,139 → 4,072 |
| Open CPU ms | 2,007 → 1,481 | 9,853 → 5,626 |
| Worst open timer gap ms | 739 → 47 | 4,066 → 47 |
| Peak at open MiB | 355 → 228 | 1,426 → 521 |
| Collected growth after open MiB | 66.9 → 36.7 | 306.4 → 170.4 |
| Close elapsed ms | 117 → 123 | 497 → 516 |
| Close CPU ms | 148 → 222 | 744 → 749 |
| Collected growth after close MiB | 76.6 → 44.6 | 349.6 → 204.6 |
| After clearing the runtime variable MiB | 20.0 → 18.2 | 76.3 → 70.1 |
| Whole elapsed ms | 2,163 → 1,675 | 10,453 → 6,724 |
| Whole CPU ms | 3,500 → 2,812 | 16,732 → 10,995 |
| Whole peak MiB | 360 → 278 | 1,425 → 712 |

Open improved 1.47× on one queue (1.42–1.52, SD 0.034) and
1.76× on five rounds (1.68–1.77, SD 0.034). Through exit 1.29×
(1.26–1.34, SD 0.026) and 1.55× (1.48–1.59, SD 0.036). Five
rounds compared to 3605609 took 6,838 → 4,072 ms to open
(1.68×, 1.61–1.72, SD 0.043) and 10,078 → 6,724 ms through
exit (1.51×, 1.42–1.53, SD 0.038). Sampled descriptor peaks
were 22 → 22 and 22 → 23.5 against release. No active resources
after collecting the closed runtimes. On the smaller queue
close lost all six pairs both in elapsed and CPU time.

### Closing an unchanged recovered run

A valid checkpoint already covers every committed revision on
these runs. The 10,465,960- and 48,427,872-byte files come from
the original release queues. `lab/close-history.py` generated
isolated prototypes. `close-hist-screen` and `close-hist-long`
tried three and two rotations respectively. All medians in ms.
The no-write control deliberately omits a flush and serves only
as a lower bound.

| Diagnostic | One queue close | Five rounds close | Five rounds worst close gap | Five rounds through exit |
| --- | ---: | ---: | ---: | ---: |
| Rebuild and replace | 125 | 541 | 24 | 6,771 |
| Omit the checkpoint altogether | 2 | 2 | 2 | 6,304 |
| Synchronous encode | 132 | 557 | 537 | 6,966 |
| Weakly hold the original buffer | 120 | 525 | 25 | 6,937 |
| Keep the buffer and replace | 9 | 23 | 2 | 6,353 |
| Read back and hash in one call | 17 | 89 | 21 | 6,267 |
| Read back and hash with Web Crypto | 23 | 102 | 22 | 6,461 |
| Hash incrementally and replace | 18 | 93 | 7 | 6,321 |
| Hash while reading and replace | 16 | 83 | 4 | 6,328 |
| Verify and flush the existing file | 9 | 28 | 2 | 6,268 |

Holding the file used another 10.0 or 46.2 MiB after GC, and a
weak reference lost it precisely when memory was scarce. The last
design needed one scratch block. Its larger run took 4,104 ms to
open vs 4,029 ms for the first design. Charge this extra hashing
to recovery. Test for a 10× close improvement without increasing
elapsed through exit. Repeat after real edits and a failed sync.

#### Flush a verified file in place

Keep one SHA-256 digest only for an exact, current-format checkpoint
at the last committed revision, at least 256 KiB, on Linux. Compute
it while comparing every encoded row against semantic replay. The
digest is good for the current owner only. It never permits a future
open to skip replay, a schema check or a corruption check.

On forced close, recheck ownership and revision in the store queue.
Open a regular, single-link, mode-0600 file owned by the effective
user without following a link or updating access time. Check the
device and inode, read again through EOF in blocks up to 1 MiB,
compare size and digest, flush the file and directory, then recheck
the name and metadata. The small enrollment record and the large
checkpoint now share that protocol. Keep the usual atomic replacement
on a miss, after a new revision and on other operating systems. A
failed flush still reports a diagnostic. The journal remains authoritative.

`lab/p4-twenty-four.sh` uses Node 26.14.0, Btrfs and the same
release fixtures for all arms. `history-io.mjs` checks the manifest
and journal hashes before and after, identical checkpoint SHA-256
and mode, status digest and repeated snapshot identity. It samples
Linux process I/O at each boundary. Include file checks, collections,
one status and its repeat in elapsed through exit. The middle arm is
`cb459cc`. Medians in ms unless labeled. The last column compares
each pair to v0.2.2.

| Measurement | v0.2.2 | Before flush change | With flush change | Median ratio |
| --- | ---: | ---: | ---: | ---: |
| `io-idle`, eight, one queue open | 1,446 | 981 | 995 | 1.47× |
| First status | 75.9 | 84.9 | 83.3 | 0.91× |
| Close | 112.4 | 112.7 | 9.53 | 12.01× |
| Close CPU | 143.6 | 146.1 | 8.3 | 17.35× |
| Worst close timer gap | 7.61 | 5.85 | 1.58 | 4.78× |
| Through exit | 2,265 | 1,768 | 1,674 | 1.38× |
| CPU through exit | 3,728 | 2,948 | 2,781 | 1.36× |
| Sampled peak RSS, MiB | 353 | 284 | 281 | 1.26× |
| `io-5-rounds`, six, five rounds open | 7,228 | 4,070 | 4,103 | 1.78× |
| First status | 295 | 385 | 374 | 0.78× |
| Close | 503 | 513 | 28.45 | 17.71× |
| Close CPU | 746 | 745 | 26.89 | 27.36× |
| Worst close timer gap | 25.68 | 24.13 | 1.56 | 16.48× |
| Through exit | 11,074 | 6,982 | 6,517 | 1.71× |
| CPU through exit | 18,296 | 12,262 | 11,252 | 1.63× |
| Sampled peak RSS, MiB | 1,453 | 705 | 686 | 2.12× |

Close won every pair, 7.88–12.81× (sample SD 1.59) and
15.78–19.32× (1.14). Against just the previous commit the medians
were 11.86× and 17.83×. Through exit improved 1.06× and 1.07×
against that control in every trial. Opening took slightly longer
by median, with four and two wins. Status still lost all 14 pairs
to the release. Fix that separately.

In the larger case, close read 48,429,294 bytes instead of 5,578
and sent 536 instead of 48,433,452 bytes to write calls. Process
`write_bytes` fell from 48,783,360 to 114,688, a paired 425×
(range 330–747, SD 152). The smaller case went from 10,682,368
to 114,688 bytes. These counters include ownership cleanup. They
do not measure device traffic or predict the cost of a cold disk
read. All 14 unchanged files retained their inode only in this arm.
Collected heap over baseline with the larger owner still held after
close was 350, 205 and 204 MiB.

`logs/p4-sync-check` records formatting, `npm run check`, 280
passing tests and six focused cases on each of Node 22.19, 24.19
and 26.14. Tests cover a same-size change beyond 1 MiB, extra
bytes, unlink, a new revision, a hard link, replacement during
flush, both sync failures, owner removal and reopening.

For a 100,000-revision mixed history without requesting status,
`io-mixed` (six triples) took 1,864 / 1,101 / 1,092 ms to open
and 127 / 137 / 6.33 ms to close. The paired close improvement
was 19.77× (19.11–21.41, SD 0.98), or 22.16× against the middle
arm. Elapsed through exit was 2,450 / 1,660 / 1,527 ms. All six
finished faster with the flush change. Rebuilding the checkpoint
would have required the owner to prepare a full snapshot as well.

`io-typical` (six triples, four runs per process) shows why file
size matters. At 10,000 mixed revisions the 553,447-byte file can
stay in place. Close took 16.64 / 15.95 / 3.28 ms (5.15× vs
release, 4.82–5.89, SD 0.41). At 1,000 mixed, 10,000 long and
100,000 fixed revisions the files were 55,302, 123,904 and 6,164
bytes. All three still used replacement. Close took 7.19, 8.03
and 4.64 ms vs 7.08, 7.32 and 4.63 in the release. The long
history lost all six pairs on close, with no clear change against
the middle arm. Through exit across all four runs took 2,289 /
1,647 / 1,632 ms. Do not project the larger gains onto small runs.

### What the project catalog keeps

The saved reader's weak journal index has its own limit. A project
catalog also had a strong map of every opened source, including
readers the caller had released. The key was just the directory.
Reusing a directory could pass a check against the new manifest
and still return the old source.

Measure with release histories, the catalog still in scope, at
least one collection in a later event-loop turn and explicit weak
references to the readers. Keep callers' open views intact.
Require the last few repeated visits to stay under 2 ms each
at p95 and no retained oversized source after the caller releases
it. Check the cost of a miss. A new reader still has to verify
the journal and referenced evidence.

#### Comparing retention choices

`lab/cat-seeds.mjs` creates 24 distinct v0.2.2 mixed histories
from 10,000 through 12,300 revisions in steps of 100. Move them
to the same project, rewriting only the location in the manifest.
Check journal and checkpoint hashes before and after. Visit each
run, get the full snapshot, check its digest and immediately
reopen the same reader. Hold every eighth reader and check each
one again before releasing it. Repeat the last three runs twice
with explicit collections between visits.

In the first screen, `abandon-view`, the test loop itself kept one
reader alive even after dropping the catalog. Moving those reads
into their own function in `lab/catalog-drop.mjs` removed that
reference. `drop-swap` repeats the experiment. `drop-touch`
instead visits 12 histories, returning to the first after each new
one, then cycles twice among the last four. Two rotations each,
Node 26.14, Btrfs. Elapsed times below include first snapshot on
each revisit. Collection and digest checks are outside these
intervals.

| Treatment on `cb459cc` | 24 visits, heap over baseline after release (MiB) | Six revisits (ms) | Eight revisits, four runs (ms) |
| --- | ---: | ---: | ---: |
| Keep all | 78.4 | 4.9 | 5.6 |
| Weak only | −0.3 | 723 | 883 |
| Three most recently opened, in creation order | 12.2 | 3.8 | 811 |
| Three most recently used | 10.2 | 333 | 836 |
| Four most recently used | 14.0 | 331 | 411 |
| Six most recently used | 21.6 | 4.3 | 5.5 |
| Eight most recently used | 29.0 | 4.1 | 5.5 |

Keep the same eight-run and 128 MiB journal size limits as the
index. This allows switching among the same number of views.
A catalog does not keep a reader above the byte limit alive on
its own. These are input bytes, not a heap allowance. A weak
reference preserves the identity of readers still in use even
after eviction. A late finalizer cannot remove a replacement
that is still alive. Collection timing is up to the runtime.

Use the canonical directory and the entire parsed v1 manifest as
the identity for this catalog. Recheck workspace membership and
manifest before lookup. When replay reads the manifest again,
compare it with the selection before returning or caching the new
source. Explicitly bound sources still take precedence. A saved
source remains an immutable view, including while switching to a
recent view. Open another reader for a new verification. Catalogs
never share source capabilities or cursor signatures.

#### Fresh comparisons

`lab/p4-twenty-seven.sh` runs six rotating triples on each
workload. Each column is a median. The intermediate arm has all
the changes through `d1ddf30`. These tests exercise the catalog,
not the lifetime of separate routers owned by Pi or the standalone
viewer. Include full-file checks, collections, setup and shutdown
in elapsed through exit.

| Metric | v0.2.2 | Previous | Bounded |
| --- | ---: | ---: | ---: |
| `cat-retain`, 24 initial visits (ms) | 3,882 | 2,436 | 2,443 |
| Per-trial p95 visit (ms) | 178 | 118 | 118 |
| Heap after release (MiB over baseline) | 108.9 | 79.8 | 30.5 |
| Six revisits (ms) | 5.38 | 4.47 | 4.14 |
| Through exit (ms) | 5,915 | 4,280 | 3,769 |
| CPU through exit (ms) | 11,737 | 9,053 | 6,597 |
| Peak observed RSS (MiB) | 366 | 339 | 316 |
| `cat-rotate`, 12 plus returns (ms) | 2,044 | 1,309 | 1,307 |
| Heap after release (MiB over baseline) | 53.7 | 41.3 | 29.6 |
| Eight revisits (ms) | 5.58 | 5.72 | 5.71 |
| Through exit (ms) | 3,818 | 2,950 | 2,796 |
| CPU through exit (ms) | 8,207 | 6,759 | 6,023 |
| Peak observed RSS (MiB) | 275 | 256 | 246 |
| `cat-large`, 1M fixed revisions, first visit (ms) | 9,291 | 4,986 | 5,014 |
| Heap while open (MiB over baseline) | 227.0 | 227.1 | 227.1 |
| Heap after release (MiB over baseline) | 227.0 | 227.1 | 0.98 |
| Through exit (ms) | 11,815 | 7,370 | 6,994 |
| CPU through exit (ms) | 18,174 | 14,109 | 12,527 |
| Peak observed RSS (MiB) | 950 | 906 | 918 |

Elapsed through exit improved 1.56× (1.52–1.59, paired SD
0.025), 1.36× (1.34–1.38, 0.014) and 1.69× (1.65–1.73,
0.033) against the release. Forced GC is a significant part of
that measure. The first set of 24 visits alone was essentially
unchanged against the intermediate arm (0.995×). Whole elapsed
against that arm improved 1.13× and CPU 1.36×. The eight visits
in `cat-rotate` lost five of six pairs against v0.2.2 (0.98×,
0.93–1.01, SD 0.027). Per-trial p95 was 0.79 vs 0.77 ms.

After releasing caller references, all six trials of each case
kept 8, 8 and 0 original sources alive, down from 24, 12 and
1. The million-revision journal is 422,790,504 bytes. About
226 MiB of retained heap disappeared when the reader went away.
Do not treat dividing by the remaining 0.98 MiB as a speedup.
The caller pays a cold open on a later miss. Each arm reported
21 descriptors and one active resource at this point. After
dropping the catalog no original sources remained.

`logs/cat-bound-old` shows all three new tests failed on the
previous build. They exercise a different run and a later creation
time at the same path, replacement of the manifest between reads,
concurrent opens, interleaving twelve readers and identity across
catalogs. All passed on Node 22.19, 24.19 and 26.14. The combined
run passed 277 tests, `npm run check`, API and reference checks and
the package smoke. See `logs/cat-bound-*`.

`cat-relist` checks the earlier list change on 1, 8, 128, 1,000
and 10,000 runs. Six rotations compared the exact listing and
CLI output hashes. A first list with 10,000 runs across 32 roots
took 780 / 186 / 185 ms. The first list of a single run took
3.36 / 3.65 / 3.51 ms. Elapsed through exit took 2,952 / 1,064 /
1,075 ms (2.76× vs release, 1.00× vs previous). The grouping
change still accounts for the speedup.

### When does a recovered owner need a public snapshot?

The caller may subscribe immediately, ask for an old receipt
first, or issue a follow-up and only then request status. Between
staging and journal sync, a synchronous subscriber still needs the
previous committed state. A recovered owner can transfer private
data to a reader only if later edits cannot reach it.

The target here is 3× faster first status on the queue, with a
faster first status **plus** first follow-up **plus** second status,
no lost receipts and no later delay at close. Check the reverse
order too. Treat the timer gap of a synchronous subscription and
the responsiveness of an asynchronous query separately.

#### First attempts

`lab/recover-snapshot.py` and `lab/owner-read.py` start at
`cb459cc`. `lab/history-live.mjs` restores the same release
files in an independent directory before each process. Keep the
first view, continue 16 different workers in sequence and read
status after each command. Reissue the first request, check
immutable prior views, original journal prefix and owner removal,
decode the final checkpoint and save the new journal tail. Verify
the input fixture hashes again. Elapsed through exit includes
these checks and forced collections. No model runs.

`adopt-mixed` and `adopt-real` ran three rotations,
`adopt-big` two. Each cell gives the medians for first status,
first follow-up and next status in ms.

| Treatment | 100k mixed | One finished queue | Five finished rounds |
| --- | --- | --- | --- |
| Control | 49 / 5.6 / 5.2 | 78 / 5.7 / 6.1 | 385 / 10.4 / 32.1 |
| Freeze like a saved run | 9 / 6.4 / 53.0 | 15 / 6.4 / 95.9 | 79 / 14.7 / 370 |
| Remember whole tables | 10 / 6.7 / 13.5 | 14 / 6.3 / 12.6 | 83 / 14.7 / 72.8 |
| Remember each frozen row | 12 / 6.4 / 5.1 | 15 / 6.3 / 1.0 | 90 / 14.3 / 8.2 |
| Detach attempt rows and copy tables | 25 / 6.1 / 5.1 | 36 / 5.7 / 1.0 | 164 / 10.5 / 7.7 |

A cheap first read can move the copy into the next one. Remembering
only whole tables also raised close on the largest case from 539
to 705 ms. Preparing everything during open reduced the first query
on one queue to 0.7 ms but charged about 16 ms up front. Skipping
already frozen objects took only 8 ms on the same case. A shallow
freeze says nothing about a nested array or response map. Reject
that shortcut. All 64 runs across these three screens produced
identical first and final state digests, receipts, tail and closing
checkpoint within each workload.

#### A writer starts before publication

`lab/p4-twenty-five.sh` tested the row approach with an extra
check for a prior detached receipt. The first prototype
(`owner-view`) stopped transferring tables before the first
append. Its new test for a first subscriber **during** sync failed
on Node 22, 24 and 26. That reader saw the correct old revision but
a subsequent publication discarded the identity of an unchanged
worker table. See `logs/adopt-final-focus` and
`logs/adopt-final-test-*`. Disqualify this build. The other checks
including the package, public API and generated reference passed.

The diagnostic comparisons below each give release /
`d1ddf30` / disqualified prototype medians in ms. Same digests in
all 81 runs. The identity failure shows why those are insufficient.

| Workload | First status | First write | Next status | Later 15 writes and reads |
| --- | --- | --- | --- | --- |
| `status-follow`, one queue, nine | 78 / 86 / 16 | 6.3 / 5.8 / 6.2 | 6.4 / 6.5 / 1.0 | 45 / 43 / 38 |
| `status-mix`, 100k mixed, six | 39 / 53 / 11 | 6.1 / 5.7 / 6.4 | 5.0 / 5.4 / 4.9 | 44 / 44 / 40 |
| `status-5-full`, five rounds, six | 308 / 372 / 95 | 11.3 / 11.7 / 14.5 | 28 / 32 / 8 | 119 / 131 / 124 |
| `status-hidden`, one queue, six | No query | 6.1 / 5.5 / 5.5 | 76 / 82 / 83 | 48 / 48 / 48 |

The larger case spent another 3.2 ms on its first write in all
six pairs vs release. Its first read still blocked for about
95 ms. The last case lost the entire benefit. Test three changes
individually. Start tracking reusable tables at writer construction.
Offer asynchronous readers bounded steps, preserving synchronous
subscriptions. Compare copying just the editable tables and nested
response maps with freezing all tables and forking on first edit.

#### Yielding during a status query

`lab/p4-twenty-six.sh` starts with `owner-recheck`. Give the
snapshot cache the initial private projection when the writer
starts. The first subscriber during an append now keeps its copy
of unchanged tables across publication. All 247 focused tests,
the version checks on 22.19, 24.19 and 26.14, `npm run check`,
package smoke, public API and generated reference passed. See
`logs/owner-view-fixed-*`.

`lab/status-input.mjs` starts the 2 ms numbered pipe after
opening and samples lines sent during the first query. Check
every reply, the full status digest, source files, release of
ownership, ten recent events and identity across a query and
subscription. In this test the input handler can run independently
of the serialized query. A later write still waits its turn.

`slice-status` tried three rotations on the five-round queue.
Uninterrupted capture took 87 ms. The within-trial p99 time to
process input was 85.5 ms. Slicing after groups of 1,024 rows
took 93 ms with 7.2 ms p99. Groups of 64 took 92 ms with 4.0 ms
p99. Preparing at open left a 1 ms query with too few input
samples to compare and charged the work even to callers that
never asked for a view. In `slice-round`, asking for status
only after the first write still took about 90 ms on one queue
unless the owner prepared it in advance.

`lab/row-share.py` changes what the reader owns. Copy each
mutable table and detach the nested response map from each
attempt. Deep-freeze the other row data in place. Reuse a
previously returned receipt and never infer row validation from
a freeze. Keep the writer's normal publication logic. Apply the
optimization to the first view of a recovered runtime whether
or not it has written.

Two rotations of `row-seek` on one queue, before and after a
write in the same process, gave 21 and 20 ms with sliced row
sharing vs 17 and 90 ms with whole-table freezing. Deep copying
entire attempts took 36 and 33 ms. Always trying to freeze private
rows took 20 and 22 ms. No reason to extend this special handling
to ordinary live writes. In `row-lag`, two rotations on five
rounds, sharing rows took 107 ms with 106 ms p99 handler wait.
Slicing took 110 ms with 7.5 ms p99. The writable tables cost
time when status comes first. Recheck both orders independently.

#### One immutable view of the committed revision

`lab/p4-twenty-eight.sh` and `lab/history-live.mjs` compare
release, `owner-sync` (the sources in `d1ddf30`) and
`view-binding` (only the snapshot and runtime change on that
tree). Each directory below has six rotations on Node 26.14
and Btrfs. Open the same recovered history. Ask for status,
admit one follow-up, ask for status again, repeat the command
to retrieve its receipt, then admit fifteen more with a query
after each. Keep old snapshots for comparison through close.
`view-hidden` skips the initial status. This measures admission
and inspection, with no providers or workers executing the new
tasks. Include fixture checks, hashes, forced collections and
exit in process time.

| Case | First public view, ms | Paired ratio, range, SD | Longest timer gap during view, ms | Next 15 commands and views, ms | Process, s |
| --- | ---: | ---: | ---: | ---: | ---: |
| `view-held`, 26,001 revisions | 77.68 → 42.77 | 1.81×, 1.66–1.92, 0.09 | 78.91 → 4.07 | 58.07 → 46.89 | 3.04 → 2.39 |
| `view-hidden`, same queue | 74.54 → 43.51 | 1.67×, 1.50–1.94, 0.15 | 75.79 → 4.04 | 56.62 → 50.89 | 2.78 → 2.18 |
| `view-mixed`, 100,000 revisions | 38.74 → 25.32 | 1.50×, 1.34–1.62, 0.12 | 39.96 → 4.05 | 40.66 → 37.20 | 3.20 → 2.37 |

Before the snapshot change alone, first views took 85, 82 and
50 ms. The first command with a view already present took 6.22 →
6.95 ms on the queue, faster in three pairs, and 5.68 → 5.89
on mixed history, faster in two. Its updated status took 5.95 →
0.97 and 4.72 → 0.94 ms. Collected heap above startup with the
queue and its views held fell from 76.3 to 39.8 MiB, including
6.4 MiB from this last change. CPU fell from 4.50 to 3.56 s and
peak tree RSS from 415 to 358 MiB on that run. With the first
view delayed, CPU fell from 4.17 to 3.26 s and peak from 410 to
340 MiB. On mixed history they fell from 4.85 to 3.91 s and
434 to 372 MiB. Dropping references left 1.9–2.4 MiB over
startup in these comparisons.

On five rounds (`view-large`, 134,001 revisions), the first
view took 312.6 → 106.3 ms. The paired median was 2.91×
(2.65–3.09, SD 0.15), down from 383.3 ms before this change.
The worst timer gap during the query fell from 314 to 7.2 ms.
The first command took 12.9 → 10.8 ms, the next view 28.0 →
7.8 ms. The remaining fifteen commands and views **slowed**
from 120.3 to 131.6 ms, 0.95× (0.79–1.22), winning one pair.
Before this change they took 134.5 ms. Closing a changed run
still took about half a second. There is no unchanged checkpoint
to reuse here.

With the views held, collected growth was 344.9 → 179.3 MiB
(208.9 before this change), after close 354.1 → 179.0, after
release 3.45 → 3.52. Process time was 14.16 → 9.92 s, paired
1.41× (1.35–1.45, SD 0.04). CPU was 21.57 → 14.56 s and peak
RSS 1,386 → 1,045 MiB. In all four workloads the hashes of
receipts, first updated view, final view, journal extension and
closing checkpoint matched across all 18 processes per history.
Every command returned an acceptance at the expected revision
and each run relinquished its owner claim.

The runtime owns the recovered projection. It now lets readers
keep rows that the reducer replaces wholesale. A writer still
owns every editable table, including nested response maps.
Reusing an immutable receipt preserves its identity. A frozen
row alone cannot stand in for a schema check. The asynchronous
status query gets the same 2 ms steps as replay, checking the
clock every 64 rows. A synchronous subscriber can finish the
same traversal. The next writer still waits for the query.

`logs/cat-bound-*` covers the combined changes, including
277 focused tests, type and style checks, public API, generated
reference and installation. `logs/retained-steps-*` covers the
selected cases on Node 22.19, 24.19 and 26.14. Cases include
an in-flight staged change, subscribing before and during a
journal sync, an attempt already frozen at the top level,
response ID `__proto__`, edits after publication and another
reopen. `view-sanity` checks a synchronous subscriber arriving
while a status request is outstanding.

`view-input` repeats six rotations with a separate process
writing numbered lines every 2 ms during that first status
query on five rounds. Within-trial p50 time to the input handler
was 153.51 → 1.22 ms and p95 was 293.40 → 3.84. At p99 it
was 305.33 → 5.90 ms, paired 51.91× (37.33–53.67, SD 6.56).
The previous branch took 368 ms at p99. The p99 echo took
305.37 → 5.95. Of lines sent during the query, 864/908 on
release and 0/320 on the candidate waited over 16 ms. Each new
query spans only about 53 samples, so p99 is close to the worst
case. This tests dispatch to a handler. Commands that require
the writer still queue, and the test doesn't render a terminal.

The query itself took 308 → 110 ms and 410 → 116 ms CPU. Open
plus query took 7.36 → 4.23 s. Through ownership release,
checks and exit, elapsed time fell from 9.03 to 5.39 s, CPU
from 12.34 to 7.05 s, peak tree RSS from 1,484 to 779 MiB.

`view-normal` keeps the existing synchronous subscription
contract. On one round, first subscription took 94.75 →
43.79 ms, 2.18× (2.03–2.40, SD 0.14). The handler still
waited 43.13 ms at p99, down from 93.69. Of 128 lines,
81 waited over 16 ms, none over 50. Opening and subscribing
took 1.55 → 1.04 s. The process took 2.08 → 1.46 s, CPU
2.76 → 2.01 s and peak tree RSS 490 → 357 MiB. This API
can't yield partway through delivering its first snapshot.

Next, separate command service and view capture in the long
tail on five rounds. Compare updating the changed keys of a
shallow copy against building a table in one pass. Keep the
same keys, order, ordinary object prototypes, synchronous
subscriptions and immutable facts at every committed revision.
Require a repeatable gain on many successive updates.

#### Where the next hundred operations spend their time

`lab/p4-twenty-nine.sh` adds phase boundaries in
`lab/history-stages.mjs`. Measure status separately from a
successful command and the checks of its receipt. `vnext-short`
has three rotations on one queue. `vnext-tall` has two on the
five-round history. These are design screens. The times below
sum the calls after the first new view. They include real
admission, with no running provider.

| Variant in `lab/views-next.py` | 127 commands, ms | 127 queries, ms | 95 commands on five rounds, ms | 95 queries on five rounds, ms |
| --- | ---: | ---: | ---: | ---: |
| Release | 185 | 125 | 154 | 613 |
| Before recovered row sharing | 187 | 136 | 147 | 563 |
| Recovered row sharing | 196 | 113 | 146 | 541 |
| Assign into an ordinary record, guard inherited keys | 193 | 117 | 132 | 234 |
| Define every property separately | 189 | 143 | | |
| Map keys to pairs and use `Object.fromEntries` | 200 | 95 | | |
| Start with no prototype and restore it before freezing | 195 | 58 | 141 | 227 |
| Copy the last frozen table and replace changed keys | 190 | 76 | 137 | 352 |

The costly part of the refresh was spreading a large table,
then walking it again to replace each value. Tracking which
keys changed still paid for a spread. Try building the ordinary
public record in one pass, with no inherited setters during
construction. Also use it on the first recovered view.
Require stable order and prototypes, including opaque IDs,
and check the cost of enumerating the result. Retest the
original fifteen follow-ups. Keep it only with a clear win
on the larger history and no consistent loss with small teams.

#### Capture and the cost of using the record

`lab/p4-thirty.sh` compares release, `view-binding` and the
one-pass candidate `view-pass`. Six fresh rotations with each
driver. Include all admissions and queries in the repeated
interaction time and check the receipt, old views, new
checkpoint and journal extension. Retain the same worker
results and notifications as in the earlier recovery test.

| Measure | `pass-127`, 26,001 revisions | `pass-95`, 134,001 revisions |
| --- | ---: | ---: |
| First query, ms | 74.10 → 19.70 | 312.47 → 96.92 |
| Subsequent admission total, ms | 184.80 → 194.52 | 148.47 → 140.77 |
| Subsequent query total, ms | 126.70 → 55.43 | 539.71 → 226.88 |
| Query p50 / p95, ms | 0.94 / 1.23 → 0.43 / 0.56 | 5.43 / 7.12 → 2.29 / 2.95 |
| Repeated interaction, ms | 313.60 → 250.05 | 689.93 → 366.81 |
| Paired ratio, range, SD | 1.26×, 0.98–1.34, 0.12 | 1.91×, 1.56–2.26, 0.29 |
| Interaction CPU, ms | 280 → 210 | 666 → 335 |
| Worst timer gap in that interval, ms | 2.19 → 1.82 | 9.11 → 4.48 |
| Close, ms | 122 → 128 | 527 → 525 |
| Full process elapsed / CPU, s | 3.24 / 4.76 → 2.56 / 3.79 | 14.82 / 22.16 → 10.08 / 15.09 |
| Peak tree RSS, MiB | 409 → 363 | 1,359 → 864 |

With the last change removed, the first query took 42 and
108 ms, the next 127 and 95 queries 104 and 530 ms. The command
time alone improved in just one pair on the shorter history and
three on the longer one. The query time won all twelve pairs.
Collected heap while holding the runtime and prior views went
from 76.2 to 39.2 MiB above startup and 345.2 to 179.7 MiB.
Dropping them left 2.7–3.8 MiB. Hashes matched in all 36 runs.
`logs/pass-table-*` includes 267 focused passes, checks, package,
API and reference validation, and the new own-key test on Node
22.19, 24.19 and 26.14.

`pass-small` revealed a cost at the point of use. Build teams of
1, 8, 32 and 64 workers. Admit 128 new steering messages for
each team, inspecting and enumerating the resulting records
after each command. Include opaque keys, close and reopen.
The full process took 1,229 → 1,202 ms. All status and order
hashes matched across 18 processes. At 64 workers, query time
fell from 13.34 to 9.03 ms but the checks and enumeration grew
from 0.79 to 3.51 ms. The latter slowed in all pairs at all
sizes. Team time at 64 was 185.69 → 190.50 ms, paired 0.97×
(0.89–1.04). Using a record that starts without a prototype
changes engine optimization of later iteration. Compare keeping
ordinary construction for smaller tables and measure a real
Fleet widget too.

Six new rotations of the original short tail on the long run
(`pass-15`) gave 136.40 → 74.31 ms, paired 1.86× (1.41–2.12,
SD 0.24). With row sharing alone the same tail took 121.66 ms
this time. Removing the second pass cut the 15 views from 95.39
to 49.88 ms. CPU across the full interaction fell from 145 to
76 ms versus release. Admission took 29.29 → 25.05 ms, faster
in five pairs. Process time was 14.17 → 9.79 s, CPU 21.74 →
14.53 s and peak RSS 1,383 → 1,044 MiB. The journal tails,
views, checkpoints and receipts matched again.

#### Keep normal iteration on the small repeated views

`lab/view-choice.py` and `lab/p4-thirty-one.sh` extend the
screen in `table-little`, `table-ui` and `table-many`.
After each of 128 steers on 64 workers, the all-dictionary
version took 8.81 ms total for the queries and 3.42 ms for
the checks. Copying small tables with spread took 14.92
and 0.80 ms. Building small ones with `Object.fromEntries`
took 9.18 and 0.84 ms. Four rotations. On 134,001 revisions,
always building pairs raised the 47-query total to 212 ms,
versus 126 with pairs only below 1,024 keys. Two rotations.
On 26,001 revisions the same choice took 33 ms for 63 queries
and 6.93 for enumeration. The one-pass dictionary took 26
and 9.25 ms. Three rotations.

Keep the pair version on a changed table with fewer than
1,024 keys. On the first recovered read and larger changes,
fill the table without inherited setters and give it the
usual prototype before freezing it. Test own keys and exact
key order on both sides of the threshold, including an
effect named `__proto__` among 4,100 effects.

`lab/p4-thirty-two.sh` has six rotations of v0.2.2,
`view-binding` and `view-final`. All 54 processes agreed
on order and checksums within their workloads. The new tests
pass under all three runtimes in `logs/p4-ready-test-*`.

| `table-final-small`, 128 cycles on each team | 1 | 8 | 32 | 64 |
| --- | ---: | ---: | ---: | ---: |
| Sum of queries, ms | 11.91 → 8.03 | 11.73 → 8.06 | 12.94 → 10.18 | 14.65 → 9.83 |
| Checks including iteration, ms | 1.71 → 1.07 | 0.97 → 0.90 | 0.85 → 0.88 | 0.86 → 0.88 |
| Paired whole interaction | 1.06× | 1.11× | 1.01× | 1.00× |
| Range | 0.89–1.41 | 0.93–1.40 | 0.83–1.47 | 0.92–1.26 |

No reliable gain on the entire small interaction. The full
process took 1,431 → 1,415 ms with 1,436 → 1,403 ms CPU.
The remaining table compares `table-final-one` and
`table-final-many`. `lab/history-render.mjs` admits each
follow-up, queries status, enumerates receipts and inbox,
and calls the real 120-column Fleet widget with motion off.
This times building the widget, without any terminal output.

| Measure | 26,001 revisions, next 127 | 134,001 revisions, next 95 |
| --- | ---: | ---: |
| First query after open, ms | 74.52 → 20.18 | 307.07 → 99.65 |
| Sum of admissions, ms | 189.14 → 184.95 | 160.29 → 145.15 |
| Sum of status queries, ms | 127.16 → 58.47 | 575.26 → 256.18 |
| Query p95, ms | 1.22 → 0.76 | 7.49 → 3.94 |
| Enumeration, ms | 13.62 → 16.07 | 151.05 → 168.30 |
| Widget, ms | 46.12 → 3.92 | 255.60 → 3.36 |
| Whole repeated interaction, ms | 378.26 → 263.78 | 1,151.68 → 568.73 |
| Paired ratio, range, SD | 1.44×, 1.10–1.62, 0.18 | 1.99×, 1.71–2.24, 0.22 |
| Interaction p95, ms | 3.54 → 2.59 | 14.45 → 7.55 |
| Interaction CPU, ms | 352 → 226 | 1,121 → 543 |
| Close, ms | 121 → 127 | 547 → 540 |
| Close CPU, ms | 168 → 256 | 1,093 → 1,107 |
| Full elapsed / CPU, s | 3.34 / 4.98 → 2.66 / 3.96 | 15.08 / 22.52 → 10.45 / 15.54 |
| Peak tree RSS, MiB | 416 → 365 | 1,405 → 958 |

Reversing only the table change raised the repeated totals
to 301 and 855 ms. Keeping it gave 1.14× (0.90–1.26,
SD 0.12) and 1.50× (1.20–1.98, SD 0.25). It reduced the
longest timer gap in the long interaction from 10.72 to
7.93 ms. Without it, enumeration took 13.79 and 161.97 ms,
the widget 3.75 and 3.22 ms. The widget gain comes from
earlier branch work. Enumeration got slower with the new
representation and the smaller close already cost 256 ms
CPU before this change. The full requested interaction wins
in every pair versus release, including iteration and edits.

### Continuing after a saved Pi conversation

#### Separating execution time from queueing

`lab/continue.mjs` calls the existing `historySweep` and
`runCell` on Node 26.14 and Btrfs, with the in-process
backend, shared checkout, attached lifetime, no viewer, faux
provider and 1 ms token delay. Keep the existing serial admission
order in each round. Establish that each cell completes all 1,024
assignments and closes cleanly. Compare rounds 2–17, 56–71 and
113–128 for the same eight workers. The first round includes a
tool and has a different shape. Use wall spans for the user's
wait. Don't subtract the scripted token delay from the span
between the request and settlement.

`rounds-retime` repeats the earlier queue probes using
`lab/trace-continue.py` on v0.2.2 and `d1ddf30`.
`logs/rounds-retime-release` and `logs/rounds-retime-branch`
give the nested spans. The release trace had a noisy first
window with p95 settlement at 1,169 ms. Between the middle
and final windows, command to provider grew from 116 to 139 ms
at p50. The following are means, in ms.

| Release span | Middle | Last |
| --- | ---: | ---: |
| Validate saved conversation for the command | 1.18 | 2.05 |
| Check the continuation before putting the input | 2.33 | 3.59 |
| Restore through instruction discovery | 8.51 | 11.68 |
| Of that, materialization | 1.85 | 2.64 |
| Prompt to provider | 1.54 | 2.23 |
| Provider request to settlement | 194.54 | 230.88 |
| Serialized runtime wait / service | 5.16 / 4.69 | 6.04 / 5.54 |
| Serialized store wait / service | 3.27 / 2.16 | 3.83 / 2.53 |

From the early through final windows the store serviced
2,017, 2,602 and 2,590 operations. The middle and last windows
spent 5,610 of 5,794 ms and 6,558 of 6,859 ms in store service.
On `d1ddf30`, service took 5,785 of 5,929 and 6,405 of
6,596 ms. These include time waiting on I/O. Store spans nest
inside runtime operations. GC on release was 131 and 133 ms.
The cost rises even with almost the same number of operations
after chunking starts. More work per operation occupies nearly
all of a shared writer. A small increase compounds as workers
wait for several turns, including turns to settle earlier work.

`rounds-untraced/window` (`lab/continue-report.py`) shows the
effect without queue instrumentation. Three diagnostic pairs.
Each column is the median trial p50 in ms. The last column
summarizes the changes **within** each trial.

| Span | Early | Middle | Late | Median change, range |
| --- | ---: | ---: | ---: | ---: |
| Release admission | 9.6 | 11.7 | 13.8 | +4.25, 4.13–4.27 |
| After admission to setup | 47.6 | 57.2 | 65.1 | +17.43, 16.23–21.47 |
| From setup to provider | 42.5 | 49.3 | 57.8 | +15.29, 15.06–19.08 |
| Command to provider | 102.4 | 118.2 | 137.0 | +37.51, 31.06–46.48 |
| Request to settlement | 152.4 | 198.6 | 230.9 | +80.07, 77.14–84.88 |
| Whole assignment | 251.4 | 318.3 | 360.8 | +109.33, 104.87–129.13 |
| `d1ddf30` command to provider | 86.3 | 113.5 | 129.0 | +41.01, 28.98–50.97 |
| `d1ddf30` request to settlement | 139.2 | 197.1 | 214.0 | +67.68, 49.45–87.54 |

This accounts for the earlier observation of about 50 ms but
doesn't support a fixed penalty. Release request p95 changed
by −80 to +59 ms. Both versions had 27,641 frames, about 1.365
billion OS read bytes and 249 million retained bytes. Workload
wall time was 47.26 → 45.24 s and loop p99 13.1 → 12.8 ms.
With warmup, checks and shutdown, process time was 56.49 →
56.26 s, CPU 66.32 → 66.97 s and peak tree RSS 587 → 539 MiB.
No claim of an end-to-end throughput gain here.

#### What kept the writer busy over those 128 rounds?

`writer-trace`, one more diagnostic per version using
`lab/history-service.py`, `lab/writer-span.mjs` and
`lab/writer-stat.py`. Keep the original `historySweep`
provider and task shape. Attribute elapsed service time
exclusively, counting overlapping intervals separately.
The spans cover time waiting for I/O and other JS on the
same host. `logs/writer-summary` groups turns submitted in
each window, `logs/writer-spans` gives worker times. Both
finished with 27,641 frames.

| Per 16 rounds, ms except counts | Release 2–17 | Release 113–128 | `ce019f3` 2–17 | `ce019f3` 113–128 |
| --- | ---: | ---: | ---: | ---: |
| Command to provider, p50 | 98 | 138 | 90 | 126 |
| Command to settlement, p50 | 237 | 358 | 229 | 332 |
| Window duration | 4,498 | 6,753 | 4,383 | 6,234 |
| Writer turns | 2,016 | 2,598 | 2,009 | 2,606 |
| Wait per turn, p50 / p95 | 2.02 / 5.41 | 3.24 / 9.21 | 2.11 / 4.76 | 3.04 / 8.10 |
| Service per turn, p50 / p95 | 1.92 / 4.46 | 2.05 / 6.75 | 1.98 / 4.32 | 1.95 / 5.97 |
| Service, sum | 4,387 | 6,451 | 4,285 | 6,056 |
| Of that, immutable publication | 1,553 | 2,671 | 1,539 | 2,527 |
| Checking ownership | 903 | 1,426 | 835 | 1,218 |
| Checking references | 241 | 241 | 153 | 164 |
| Journal file sync | 997 | 1,150 | 1,034 | 1,128 |
| Rechecking manifest files on write | 0 | 36 | 0 | 36 |

Once histories spanned several files, the last window had
384 manifest submissions for 128 assignments, an average
of three per assignment. Of those 384 submissions,
256 already had a publication in this store. Even including
owner checks and the 128 new publications, manifest turns
took 588 ms on release. Eliminating just the final 36 ms
of manifest verification would leave virtually all the
wait intact. The queue grew on both versions as the writer
handled more requests and spent longer publishing files.
The first study's repeated owner check and this branch's
writer overlap and shutdown trials rule out assuming that
removing one check or moving it earlier would solve that.
Keep the final session snapshot and every durability step.

#### Why crossing 16 MiB matters to a viewer

`session-cycle` and `session-huge` reproduce `bench/session.ts`
on the durable port and direct boundary with 10,000 and 100,000 Pi
entries. Use the existing seven steps, including the edit to the first
message. Check every page, restored byte, scroll limit and rendered
screen with the independent oracle. On release the 350 µs CPU profile
at 100,000 entries (`session-huge/release-1/table`) attributed
17.5% of samples directly to validation of Pi records, 13.9% to
parsing storage lines, 8.0% to hash updates, 4.2% to conversation
verification and 3.3% to walking plain entries. Validation includes
the benchmark's independent check.

Unchanged verification read **30,226,778 bytes** and took 302 ms.
Loading the unchanged view still read 30,264,097 bytes and took
285 ms. The saved manifest lets a viewer skip fetching the
unchanged body again. But above 16 MiB or 100,000 entries the
verifier discarded even small entry links and the facts needed
for cheap reads of an already verified page. A fresh first page
parsed the full history each time. Plain page reads decoded the
surrounding records again.

`lab/chunk-choices.py` isolates competing designs in
`session-screen` (two rotations, 100,000 entries) and
`session-screen-10` (three at 10,000). These are screening
observations. All seven steps below include save, verify, load
and compose. Process time includes the oracle. No change in
provider speed is involved.

| Design | Unchanged verify, ms | Append query, ms | All seven, s | Process, s | Peak RSS, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Release | 290 | 290 | 8.07 | 14.35 | 870 |
| Weak link map on large inputs | 294 | 288 | 7.79 | 13.98 | 915 |
| Move the last ordered ID set and undo its suffix | 62 | 69 | 5.65 | 11.89 | 957 |
| Store only the exact chunk order and normalization flags | 54 | 286 | 7.30 | 13.56 | 927 |
| Weak links, more reads at once, specialized Pi link checks | 269 | 255 | 7.37 | 13.52 | 933 |
| Increase put width from 8 to 24 | 296 | 288 | 8.18 | 14.64 | 884 |

A weak hint often disappeared between operations. The order-only
proof can't resolve new parent and duplicate checks. Keeping the
full set cost 6.8 MiB of collected heap here and made an early
edit more expensive on the 10k session. There, the release already
took only 7.6 ms to verify unchanged content and 6.7 ms to query
after an append. This benchmark wraps the file port, so a file-only
shortcut can't explain the result. Keep the tested limits of four
simultaneous reads and eight puts.

`lab/conv-seed.mjs` writes new v0.2.2 histories for the next
screen. Include 1k, 10k, 100k and 200k entries, long IDs and
19 MB of text with just 1,000 records. Keep all four edits and
the original. `conv-mini` stopped after calling a newer internal
Pi loader on release. Repeat using `materializeConversation`
on both sides. Look for at least 3× faster repeated verification
and 20% off all seven operations above the cutoff. Compare
retaining just the IDs of each verified prefix against retaining
each chunk's IDs and references to earlier chunks. Aim for at
most 2 MiB extra collected heap per reader on 100,000 ordinary
entries. Check memory after the reader goes away. Recheck every
file and the combined hash, regardless of reuse.

#### How much of the chain has to survive?

`lab/p4-thirty.sh`, `lab/chunk-choices.py` and
`lab/chunk-packed.py` compare 18 designs on the same 100,000
entries. These are three-rotation screens in `conv-seek`.
Each fresh process verifies in sequence, changes the tail,
appends, branches, edits, returns to the original and verifies
again after forced collection. Times are ms.

| Design | Cold | Repeat | Append | Edit | After GC | Heap held, MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Release | 302 | 273 | 281 | 274 | 297 | 11.2 |
| Before this change | 286 | 268 | 266 | 286 | 298 | 11.3 |
| Weak links | 314 | 77 | 73 | 78 | 294 | 11.3 |
| Strong links | 300 | 80 | 71 | 74 | 87 | 18.4 |
| Transfer a set with the prefix | 311 | 69 | 61 | 314 | 65 | 17.2 |
| Remember only exact order | 305 | 66 | 274 | 274 | 63 | 11.5 |
| Serialize the prefix IDs by chunk | 303 | 68 | 83 | 301 | 61 | 12.5 |
| Serialize complete links | 316 | 101 | 98 | 97 | 101 | 15.2 |
| Serialize local IDs and external parents | 317 | 94 | 89 | 85 | 87 | 12.5 |

`conv-lost` forces collection between operations. The next
verification took 294 ms on release, 305 with weak links,
79 with strong links and 95 with local IDs and external
parents. `conv-big` walked the remaining 999 pages in 581 →
382 ms with the last design. On a 19 MB history of just 1,000
messages, walking the remaining nine pages took 71 → 74 ms.
Both screens have two rotations. The first wrapped-reader
job `conv-observe` failed to start during a driver edit. The
replacement `conv-repeat-wrapped` has two rotations. All
variants made 784 reads for the appended query and 1,749
for the rest of the 100k walk. Those times were 280 → 85 and
579 → 411 ms. Checksums matched across each comparison.

Choose the last representation above the existing 16 MiB
or 100,000-entry limit. A local parent always precedes its
child in this exact validated chunk. A parent outside it
must occur somewhere before the chunk. Rebuild the global
set on each verification to catch missing parents and
duplicates even if the order changed. Key by digest, kind,
expected header and entry count. Recheck the size and
digest of every artifact and verify the combined content.
Remember only a successful verification. The last large
index per owner holds at most 4,096 chunks and 2,097,152
UTF-16 code units of keys and serialized links. Skip entries
that don't fit. Reader collection drops the index. There is
no new on-disk format, permission or cursor.

#### Separate the benefit of the index from file reads

`lab/p4-thirty-one.sh` runs `lab/conv-bench.mjs` on
`conv-source/100000`, 30,527,959 bytes in 782 chunks.
`conv-actual` has six rotations. Each process verifies
eight versions or revisits, walks a real conversation
through the query API, makes fresh first-page requests
on edited versions, checks cursors and materializes three
full sessions. Excludes fixture construction. Includes
comparisons to v0.2.2 hashes, collection and exit.

| Measure, ms | v0.2.2 | `cv-cache` | Paired ratio, range, SD |
| --- | ---: | ---: | ---: |
| Cold verification | 298 | 303 | 0.98×, 0.93–1.07, 0.05 |
| Verify unchanged | 277 | 91 | 3.08×, 2.80–3.26, 0.20 |
| Verify append | 278 | 87 | 3.19×, 3.03–3.55, 0.19 |
| Verify edit | 265 | 77 | 3.43×, 3.29–3.89, 0.26 |
| Verify again after collection | 302 | 77 | 3.81×, 3.58–3.98, 0.17 |
| First page with a new owner | 292 | 286 | 1.01×, 0.98–1.04, 0.02 |
| Remaining 999 pages | 586 | 387 | 1.50×, 1.47–1.60, 0.05 |
| New first page after append | 276 | 81 | 3.39×, 2.96–4.11, 0.44 |
| Full process | 5,804 | 2,871 | 2.03×, 2.00–2.04, 0.02 |
| Full CPU | 7,365 | 4,624 | 1.60×, 1.49–1.62, 0.05 |

Cold verification CPU rose in all six pairs, 363 → 383 ms.
The maximum timer gap was 6.35 → 6.24 ms cold and 3.40 →
4.01 ms on append. Peak process RSS was 335 → 334 MiB.
Collected heap rose 1.2 MiB while holding the verifier and
1.1 MiB while holding the query object and its answers.
After dropping the verifier the difference was −0.02 MiB.
The page walk still kept a complete answer for comparison.
All 30 processes agreed on record digests.

`conv-scope`, two screening rotations, shows the limit.
Repeated verification took 1.31 → 1.36 ms at 1k and 8.23 →
7.84 at 10k. For 19 MB over 1k entries it took 57 → 34 ms.
For 60k entries with 157-character IDs an append took 225 →
190 ms because most IDs didn't fit. At 200k, cold cost
585 → 573 ms and an edit 549 → 215 ms. This still scales
with the bytes to verify and number of IDs.

`conv-cert` and `conv-cert-{22.19.0,24.19.0}` compare
104 cases per arm on three Node versions. 35 accepted, 69
rejected. Same reads, errors and output digest starting
`2ccd78c036bd`. Includes changed headers, Unicode IDs,
missing and duplicate parents, reordered chunks, stale
cursors, eviction, concurrent reads, wrapped ports and
corruption with restored size and timestamps. In
`logs/conv-reversal`, removing the change took 257 parses
to supply five records in the new large-history test.
`logs/cv-work-focus` passed 288 tests. The first type check
flagged missing inference for a cloned manifest in that test.
Give it the manifest type and repeat the checks.

A second change in `conv-actual` looks worthwhile. The
built-in file reader already returned a private buffer
verified against this reference. Removing a duplicate copy
and hash there (`cv-file`) took unchanged verification from
91 to 68 ms, materialization from 97 to 75 and total time
from 2,871 to 2,466 ms. Marginal paired 1.17×, 1.06–1.20,
SD 0.06, CPU 4,624 → 3,726 ms. In contrast, a parallel
handwritten Pi schema (`cv-inline`) gave 1.03× overall,
0.90–1.05. Keep schema parsing. Split the reader from
journal traversal to avoid a module cycle. Require fresh
hashes and private copies from every other port, including
wrappers around the built-in reader. Test replacing the
read method and modifying the reference during an await.

#### Seven real save and query operations

`session-accept` ran `bench/session.ts` unchanged in six fresh
rotations with 100,000 entries. Node 26.14, durable port and
direct query boundary. Sum the seven steps from first save
through unchanged, one-byte change, append, branch, compaction
and early edit. Include all reader checks and rebuilding the
screen at both scroll limits in the process total. The driver
wraps the file port and uses a fresh query owner. It doesn't
get the proposed file shortcut.

| Measure | v0.2.2 | `owner-sync` | `cv-cache` | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | ---: |
| First verify, ms | 295 | 288 | 304 | 0.98×, 0.91–1.00, 0.03 |
| Unchanged verify, ms | 290 | 294 | 89 | 3.28×, 2.81–3.67, 0.39 |
| Query after append, ms | 284 | 282 | 85 | 3.35×, 2.78–3.59, 0.29 |
| Query after edit, ms | 868 | 871 | 475 | 1.81×, 1.77–1.98, 0.08 |
| Saves, ms | 2,924 | 3,014 | 2,957 | 0.99×, 0.97–1.00, 0.01 |
| Verifications, ms | 2,063 | 2,058 | 898 | 2.30×, 2.26–2.46, 0.07 |
| Queries, ms | 3,157 | 3,153 | 1,598 | 1.97×, 1.89–2.01, 0.04 |
| All steps, ms | 8,171 | 8,231 | 5,469 | 1.50×, 1.45–1.51, 0.02 |
| Through exit, s | 14.35 | 14.44 | 11.71 | 1.24×, 1.20–1.25, 0.02 |
| CPU through exit, s | 20.62 | 20.76 | 18.69 | 1.12×, 1.06–1.14, 0.03 |
| Peak RSS, MiB | 877 | 882 | 949 | 0.92×, 0.86–0.97, 0.04 |
| Collected heap, MiB | 198.9 | 198.7 | 200.6 | |

All arms issued 14,472 reads and 5,481 puts inside the steps.
About 558 MB read and 212 MB submitted. Fixture path length
changes a few bytes in each header. Composition took 20 ms
total on both sides. Reversing just the index gave a paired
1.50× on the seven steps (1.48–1.53, SD 0.02). The peak
increase vs release held in all six pairs. Check where the
peak occurs and try avoiding duplicate buffers and line arrays.

Below the cutoff `session-10-durable` and
`session-10-process` have six pairs at 10k. The durable
steps took 488 → 481 ms, 1.00× (0.98–1.03). Full process
time regressed in all six pairs, 1,490 → 1,559 ms, 0.96×
(0.89–0.99, SD 0.04). CPU 2,037 → 2,150 ms, peak 353 →
348 MiB. On the process port through the surface the steps
took 675 → 674 ms, full process 1,677 → 1,689 ms, CPU
2,294 → 2,323 ms, peak 343 → 351 MiB. No improvement there.
Repeat with a reversal and measure the time outside the steps.

`logs/p4-ready-*` includes the corrected check, 303 focused
tests, the new cases on all three Node versions, package, API,
reference and changed prose checks. The file-reader split in
`lab/reader-files.py` is a separate experiment.

#### Use the exact file reader's verified result

`lab/p4-thirty-two.sh` tests the separate file reader built
by `lab/reader-files.py`. Move the existing registry,
comparison buffer, path lookup and file verifier into
`engine/storage/artifact-reader.ts`. Only an exact registered
read can return its own buffer directly. Snapshot the method
and reference before awaiting it, preserve the receiver and
compare the reference on return. An unregistered method,
including any wrapper, keeps the copy and digest check.
Keep custom and runtime-store reads observable. Use the file
reader on saved sources and the existing process and execution
paths. No directory, caller or worker identity is a cache key
for this decision.

`reader-probe`, six rotations of `lab/conv-bench.mjs` with
the same 100,000 entries. Each file still opens for each
read. Times in ms.

| Operation | Release | With compact links and file reader | Paired vs release, range, SD |
| --- | ---: | ---: | ---: |
| Verify cold | 296 | 286 | 1.04×, 0.97–1.14, 0.06 |
| Verify unchanged | 270 | 69 | 3.98×, 3.65–4.47, 0.32 |
| Verify append | 263 | 65 | 4.11×, 3.69–4.61, 0.36 |
| Verify early edit | 275 | 57 | 4.77×, 4.14–5.50, 0.52 |
| Query on append | 274 | 66 | 4.19×, 3.71–4.62, 0.30 |
| Remaining 999 pages | 580 | 343 | 1.68×, 1.59–1.83, 0.09 |
| Materialize original session | 100 | 78 | 1.33×, 1.21–1.49, 0.10 |
| Full reader exercise and exit | 5,784 | 2,439 | 2.38×, 2.33–2.42, 0.04 |
| Total CPU | 7,353 | 3,755 | 1.97×, 1.87–2.07, 0.08 |
| Peak RSS, MiB | 327 | 304 | 1.07×, 1.05–1.09, 0.02 |

Removing only the file change took 2,833 ms, 4,537 ms CPU
and 331 MiB peak. File change alone 1.175× (1.12–1.20,
SD 0.03), about 15% lower elapsed. `reader-audit` matched
all 104 cases across the three arms. No active resources
reported after dropping the reader. Heap growth while holding
the index was 1.22 MiB relative to release and 0.02 MiB after
dropping it. Maximum timer gaps at cold verify were 6.23 →
6.31 ms, after edit 2.98 → 2.26, on the new query after
append 2.94 → 3.50 and while materializing 25.67 → 24.78.
Check the final concatenation and hashing burst next.

`lab/p4-thirty-three.sh` and `logs/p4-reader-*` cover
the integrated change. 347 focused passes, including workspace
copy and recovery, plus checks of types, public API, reference
and actual package install. The package smoke exercised 40
commands, five scripted assignments and Pi 1.10.0.
`reader-real-{22.19.0,24.19.0,26.14.0}` matched all
104 cases on all six arms per runtime, including the proposed
buffer and indexing experiments. Those experimental trees
overlay just the modules under study on `owner-sync`. They
exercise the storage and query APIs, without running a new
runtime on the older snapshot module. Run full integration
on the branch itself.

#### Where the full benchmark reaches its memory peak

`lab/memory-options.py` adds measurements to a separate copy
of the session driver. Collect allocation and CPU counters at
each original timing boundary, then after each independent
correctness check and on both sides of the final collection.
Keep GC traces. `lab/session-load.py` writes per-stage median
tables. Label the interleaved runs by their source copies,
including the isolated module overlays described above.

Four rotations at 10k (`memory-10k`) put peak RSS at 349 MiB
on release and 343 MiB after reader changes. At 100k
(`memory-100k/stages`, three rotations) it was 865 → 961.
Holding the benchmark result after collection cost 199 →
201 MiB. The peaks in all three reader runs occurred between
the compact step's last independent comparison and the start
of the timed edit save. That interval reads the current file
as UTF-8, changes a line, then writes the result back. The
median heap sample rose 271 → 368 MiB in that interval.
The immediately preceding materialization reached 203 MiB
of array buffers. GC took 666 ms on release versus 601 ms on
the reader over the run. Earlier finish with fewer collections
can leave more memory committed. These observations locate
the peak without establishing a single cause.

Give the destination its own buffer at the outset (subject to
a size cap) and peak was 945 MiB. Parse Pi records one at a
time and it was 963. Both together gave 945. Rechecking links
only after the first different chunk gave 964. No reliable fix
for this peak. Keep the full benchmark and separately check the
cost with a live owner and without the independent parse.

`memory-read` tests `processArtifacts` directly. Three
rotations of the 100k query and restore protocol in
`lab/conv-bench.mjs`. All 30 processes agreed. Base session
materialization in ms, including the whole digest and the
prefix digest for validation but excluding Pi. The release
doesn't produce a separate prefix for its manager.

| Strategy | Elapsed | Max timer gap |
| --- | ---: | ---: |
| Release | 104 | 29.05 |
| Verified file reader | 77 | 26.82 |
| Preallocate only | 77 | 14.20 |
| Slice just the final digest | 80 | 17.53 |
| Assemble and hash each part as it arrives | 78 | 2.80 |
| Also read four files at once | 58 | 3.36 |

The four-file version took 2.36 seconds through exit, 3.67 CPU
seconds and 303 MiB peak. This compares with 2.43, 3.71 and
303 on the verified reader. Use the bounded version for a
fuller restore trial. Recompute the checked prefix from zero
if even the final record crosses a chunk boundary.

#### Overlap checked files and hash in order during restoration

`lab/p4-thirty-seven.sh` compares `pg-all`, the integrated
reader before the assembly change, with `pg-complete` and
release. Only the exact built-in file reader may start four
independent reads. Drain siblings on failure. Custom readers
still run in order and can change their implementation between
calls. Cap destination allocation based on the manifest at
64 MiB. For larger sizes wait until the parts have been checked
before concatenating. Compute the complete digest in order as
parts arrive, leaving the final part for the prefix calculation.

`asm-direct` calls the process artifact port. `asm-port`
counts the same reads through a wrapper. Six rotations on
Node 26.14 and Btrfs. Materialize each base, append and edit
in order for the five workloads. Verify all bytes against the
expected digest. The table reports base elapsed / maximum
timer gap, in ms. All checks matched within each comparison.

| Entries | Direct release | Direct prior | Direct candidate | Wrapped prior | Wrapped candidate |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1k | 4.60 / 3.21 | 4.57 / 3.15 | 4.73 / 3.57 | 4.79 / 3.32 | 5.01 / 3.46 |
| 10k | 11.43 / 3.14 | 8.90 / 3.11 | 6.55 / 1.38 | 12.37 / 3.26 | 12.18 / 1.45 |
| 100k | 111 / 26.63 | 88 / 27.21 | 58 / 3.27 | 111 / 26.65 | 106 / 3.01 |
| 200k | 199 / 50.99 | 157 / 50.84 | 112 / 5.61 | 203 / 52.92 | 203 / 5.72 |
| 1k long | 38 / 10.90 | 24 / 10.21 | 29 / 1.94 | 36 / 10.85 | 36 / 1.38 |

Direct 100k against release 1.86× (1.64–2.07, SD 0.18),
200k 1.80× (1.53–3.05, SD 0.54). Overall 1,407 → 997 ms
(1.43×, 1.30–1.53), CPU 1,991 → 1,612 ms and peak RSS
330 → 243 MiB. Up to 23 instead of 21 descriptors. The long
rows lost in all six trials compared with the prior reader
and took more CPU. Wrapped through exit against prior 1,423 →
1,454 ms (0.98×, 0.96–1.02), CPU 2,019 → 2,211 and peak RSS
329 → 268 MiB. Test the long rows first and try copying
a custom reader's input straight into the private destination.

`assembled-{22.19.0,24.19.0,26.14.0}` matched all 104
differential checks across three variants on each Node line.
`logs/asm-*` includes the new split-record and custom reader
tests. 352 focused passes, ten per Node line, package install,
API, reference and static checks passed.

Test session opening with the real SDK in `asm-open` (wrapped)
and `asm-files` (direct). Both use the process artifact port.
`asm-v022` is release, `asm-prior` is the earlier reader and
`asm-final` uses the initial assembly implementation. The extra
`bench/actual.ts` in each measurement tree sets the exact read
method on the port. It lacks the wrapper's read counters.
Start at 100k. Every cycle opens a new session, appends a
scripted answer and saves. Sum those operations over four
cycles and report complete process time separately, including
fixture creation, first save, checks and exit. Six rotations.

| Time in ms | Release | Prior | Initial | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| Four opens, wrapped | 2,232 | 1,243 | 1,225 | 1.83×, 1.78–1.84, 0.03 |
| Four cycles | 3,850 | 1,982 | 1,964 | 1.92×, 1.79–2.19, 0.14 |
| Complete | 6,228 | 4,182 | 4,198 | 1.46×, 1.40–1.60, 0.07 |
| Four opens, direct | 2,291 | 1,157 | 1,110 | 2.08×, 1.91–2.18, 0.11 |
| Four cycles | 3,744 | 1,822 | 1,806 | 2.07×, 1.89–2.34, 0.16 |
| Complete | 5,960 | 4,057 | 3,998 | 1.49×, 1.43–1.62, 0.08 |

Direct CPU 8,629 / 6,068 / 6,245 ms, peak RSS 743 / 724 /
702 MiB. Wrapped CPU 8,689 / 6,391 / 6,281 ms, peak
730 / 675 / 671 MiB. No observed descendants, up to 28
descriptors. The difference from the prior reader for the four
cycles was inconclusive, paired 1.01× (0.88–1.34) direct,
1.00× (0.96–1.08) wrapped.

#### Use a private destination for custom reads too

`lab/assembly-options.py` and `lab/p4-thirty-eight.sh`
test the same copies with different destinations and read
orders. In `asm-bounds`, four screening rotations through
a wrapper, waiting to concatenate left 340 MiB of peak
RSS and a 13.32 ms gap on the 100k base. Limiting early
allocation to 16 MiB gave 335 MiB and 13.13 ms. Copying
straight to private memory before verification gave 244
MiB and 2.62 ms, with 1.82 CPU seconds versus 2.08 when
copying twice. Preserve custom read order and one getter
access per file. Overwrite a shared scratch buffer between
reads in the deterministic test.

`asm-start` and `asm-narrow` put the 1k long fixture first,
then 100k and 200k. Six rotations. All 86 processes across
the three comparisons agreed within their workload. In
`asm-start` the long base took 46 ms with the prior direct
reader and 36 with four simultaneous files, but CPU rose
51 → 75 ms. Serial reads erased the time advantage (47 ms).
Sixteen files took 31 ms and 60 CPU ms but raised the gap
over four (4.09 → 5.50 ms) and process peak (244 → 261 MiB).
Reading directly into slices with a separate file protocol
took 29 and 53 ms. It reduced the peak to 210 MiB, but the
complete run took 915 ms with either four-file approach.
Keep one verification protocol. A zero-filled destination
took 932 ms, peak 248 MiB. Use it for ordinary sessions.

`asm-narrow` isolates the single-copy change through a
wrapper. Long base 61 → 56 ms against prior, paired 1.13×
(0.99–1.17). 200k base 193 → 181 ms, 1.07× (1.01–1.14).
Maximum timer gap 51.40 → 5.79 ms there. Through exit
1,303 → 1,267 ms, 1.03× (1.02–1.06), CPU 1,841 → 1,745
ms, peak RSS 330 → 238 MiB. Recheck the combined choice
on the original five fixtures.

In `lab/p4-thirty-nine.sh`, `asm-safe` matches the reader
and tests committed in `99499ee`. The isolated tree passed
all eleven conversation tests. `asm-wrapped` and `asm-chosen`
each had six rotations, 18 processes with matching checks.
Base materialization medians in ms.

| Entries | Direct release | Direct prior | Direct final | Wrapped release | Wrapped prior | Wrapped final |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1k | 4.68 | 4.46 | 4.33 | 4.80 | 4.78 | 5.12 |
| 10k | 11.07 | 8.59 | 6.11 | 11.63 | 11.30 | 10.30 |
| 100k | 107 | 84 | 55 | 108 | 104 | 89 |
| 200k | 189 | 156 | 106 | 188 | 193 | 177 |
| 1k long | 33.40 | 24.31 | 27.04 | 33.76 | 33.98 | 34.62 |

At 200k, release to final direct 1.74× (1.68–1.86, SD
0.07). Maximum gap 50.36 → 5.48 ms. Through exit 1,340 →
953 ms, 1.40× (1.39–1.43), CPU 1,886 → 1,570 ms, peak
330 → 247 MiB, up to 21 → 24 descriptors. Against prior
1.21× through exit (1.14–1.26), CPU inconclusive. At 1k
long, the direct reader was slower than prior in five pairs
and cost more CPU (25.28 → 44.76 ms), even though the
maximum gap fell 11.12 → 1.88 ms.

Wrapped 200k against release 1.09× (0.97–1.16), maximum
gap 50.56 → 5.45 ms. Through exit 1,348 → 1,295 ms, 1.05×
(0.99–1.07). CPU 1,876 → 1,779 ms, peak 329 → 254 MiB.
The long fixture also cost more CPU here, 33.60 → 40.44
ms. Up to 21 descriptors. No observed descendants in either
comparison. Keep this for responsiveness and the common
direct path. The long-record CPU cost remains a drawback.

#### When the ID set disappears before the answer is saved

Verification for a reader and validation for the Pi manager
have different owners and responsibilities. Trace the manager
with `lab/agent-index.py` and `lab/index-window.py`. The
restore driver comes from the earlier `lab2/restore.py`.
Four consecutive opens of a 100,000-entry Pi conversation,
each followed by appending one answer and saving it. Check
the manager's branch, session ID, count, original file, exact
byte prefixes, full materialization and final validation.
Use the sum over the twelve measured operations. The separate
forced-collection experiment collects twice after the answer,
outside the save interval. Its CPU and wall time still count
through exit.

Two screening rotations (`index-seek`) averaged 884 ms
per cycle on release, 470 with weak reuse, 437 reading one
record at a time, 449 keeping only the latest index strong,
508 replacing its set with JSON, 535 with a delimited list
and 448 with a custom compact set and incremental inserts.
Three `index-flush` rotations revealed the cost of a lost
hint. Total save time 1,413 ms with weak reuse, 581 with
a strong index and 590 with incremental inserts. Avoid the
extra set implementation.

`lab/p4-thirty-two.sh` compares holding a second, compact
copy for just the most recent manager on a port. A live
weak reference takes precedence. Recheck the exact prefix
digest before reuse. Three rotations of `win-score` and
`win-gc`, two of `win-normal`. The last column is the sum
of seven saves on the same open manager in the unmodified
session benchmark. All times in ms.

| Approach | Four cycles | Cycles under GC | Saves under GC | Seven saves |
| --- | ---: | ---: | ---: | ---: |
| Weak only | 1,774 | 2,589 | 1,400 | 3,054 |
| Parse one line at a time | 1,983 | 2,562 | 1,387 | 3,037 |
| JSON fallback | 1,842 | 1,849 | 632 | 2,078 |
| Compress with deflate | 1,895 | 1,989 | 752 | 2,054 |
| Compress with Brotli | 1,891 | 1,885 | 671 | 2,109 |
| Parse by line plus JSON | 1,800 | 1,866 | 644 | 2,104 |


The short cycles didn't justify adding a second copy.
Repeated saves after other work had triggered GC did
benefit. Test whether a fallback can use data that Pi
already holds.

`managers-plain` and `managers-random` use
`lab/manager-memory.mjs` to isolate what the index retains.
Six minimal session holders share one hashing sink, each
with 100,000 short sequential or shuffled hexadecimal IDs.
Count the allocated heap and buffers after collection with
all six present, then after dropping them. This includes
other objects that die between those two points. A small
negative baseline means the difference is below the
measurement noise. Two runs each. All 28 processes agreed
on the artifacts within each shape. The sink received
6,264 puts per process. It doesn't represent disk time.

| Most recent manager only | Held heap, MiB, sequential / hex | Held buffers, MiB | Save latest / older, ms, hex |
| --- | ---: | ---: | ---: |
| Weak | −0.05 / −0.04 | 0 / 0 | 184 / 183 |
| Strong set | 4.74 / 4.76 | 0 / 0 | 70 / 206 |
| Incremental set | 0.61 / 0.82 | 0 / 0 | 51 / 221 |
| JSON | 0.80 / 1.01 | 0 / 0 | 81 / 215 |
| Deflate | −0.03 / −0.03 | 0.21 / 0.48 | 91 / 220 |
| Brotli | −0.03 / −0.04 | 0.23 / 0.44 | 82 / 204 |

Compression left another 0.08 MiB of array buffers after
dropping the managers. Revisiting an older manager still
had to parse its records. Next compare a fingerprint of the
ordered IDs against retaining the IDs themselves. Pi's
installed `getEntries()` API returns a shallow copy. Treat
it as a hint. Check both the order of names and the digest
of the exact file prefix before reusing any name. Fall back
to ordinary validation after a change. Require no new
persistent state, a measurable gain under pressure and no
significant slowdown in ordinary operation.

#### Recover the IDs from a live manager

`lab/proof-options.py` adds a digest of the ordered, validated
IDs, the session ID, count, prefix size and SHA-256 digest.
The candidate limits this to real managers with large sessions.
If the weak hint is gone, collect names from Pi's public entry
list. Trust the reconstructed set only after both the ID list
and the bytes read from the file match their respective digests.
Always check the final record and anything new. Don't restore
this hint from user content or persist it.

`cert-live`, `cert-weak`, `cert-normal` and `cert-sdk` in
`lab/p4-thirty-three.sh` test this on the same workloads as
above. Three screening rotations for the four restores, two
for the seven-save benchmark and the six open Pi managers.
Use the real SDK with shuffled hexadecimal IDs in the last
test. Times in ms.

| When to record the hint | Four cycles | With forced GC | Save portion under GC | Seven saves |
| --- | ---: | ---: | ---: | ---: |
| Never | 1,782 | 2,705 | 1,479 | 3,012 |
| After open only | 1,766 | 1,906 | 678 | 2,946 |
| Open or first save | 1,832 | 1,925 | 681 | 1,970 |
| After each validation | 1,802 | 1,943 | 698 | 2,039 |
| When the prefix changes | 1,804 | 1,858 | 654 | 2,000 |

After each validation, the complete process without forced GC
took 4.13 s versus 4.12 with weak reuse alone. Peak rose
661 → 728 MiB. With forced collection, 5.54 → 4.62 s, CPU
9.23 → 8.29 s and peak 686 → 660 MiB. On the seven saves
including the queries, comparisons and exit, 11.76 → 10.72 s,
18.47 → 17.60 CPU seconds and peak 1,008 → 988 MiB.
Everything through exit includes the work of the benchmark.

Holding all six managers across collection cost 193.32 MiB
versus 193.31 with the per-validation digest. All twelve
processes returned the same artifact references. Saving
the latest took 190 → 70 ms and the oldest 207 → 75.
Both had been around 160–175 ms on release. The first
save still had a maximum timer gap of about 191 ms and a
repeat about 65. Check stale and malicious manager data,
limits on transient memory and the responsiveness cost of
constructing and rechecking the hints before accepting this.

#### Finding the long event-loop turns during save

`lab/checkpoint-slices.py` stopped partway through variant
generation. It expected one more semicolon in a prototype
(`logs/sliced-versions`). No save timings from that attempt.
`lab/checkpoint-slices-two.py` and `lab/p4-thirty-six.sh`
repeat from clean copies. Start with the six-manager SDK test,
then require an advantage in ordinary restores, durable saves
and the presence of other work. All times in ms.

`slices-hold`, three screening rotations per arm, 100k
randomized short IDs on each manager. A hashing sink accepts
6,264 puts totalling 214.46 MiB per process. All 30 processes
agree on the artifact references. Every trial measures save
time through publication, waits four ms for the 1 ms timer
to record the last gap and keeps those four ms outside the
operation. Both repeat saves follow forced collection.

| Variant | First save | Max gap | Save latest | Max gap | Save oldest | Max gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Weak only | 208 | 187 | 197 | 183 | 200 | 194 |
| Also sign ordered IDs | 207 | 186 | 69 | 64 | 64 | 58 |
| Yield while parsing and digesting | 219 | 53 | 71 | 41 | 67 | 38 |
| Decode records in bounded groups | 203 | 61 | 84 | 47 | 80 | 45 |
| Also slice final whole-file hash | 197 | 41 | 84 | 33 | 81 | 33 |
| Hash batches during publication, yield during splitting | 200 | 14 | 84 | 14 | 82 | 14 |
| Also yield while rebuilding IDs | 196 | 14 | 81 | 13 | 80 | 13 |
| Transfer the buffer instead of copying it again | 186 | 10 | 69 | 5 | 66 | 5 |
| Use field checks, keep the copy | 177 | 14 | 85 | 13 | 83 | 13 |
| Bounded checks, keep the copy and weak reuse only | 197 | 15 | 188 | 13 | 188 | 13 |

Heap held by six live managers 193.31–193.34 MiB and no
measurable difference in retained buffers. Avoid the extra
field grammar, and restrict transfers to private snapshots.
`slices-cycle`, three rotations at 100k on the durable port,
put the four ordinary cycles at 1,769 ms before these changes,
1,834 with small steps but a second copy, 1,669 with the
private bytes. Through exit 4.12, 4.16 and 3.95 seconds,
6.69, 6.81 and 6.15 seconds CPU, peak 750, 682 and 664 MiB.

`lab/proof-cases.mjs` opens a Pi manager on 512 records over
16 MiB. `slices-proof` tests a changed prefix, extra and
missing records, reordered and damaged manager data, throwing
accessors, ambiguous delimiters, unusual Unicode, duplicate IDs,
wrong session identity, simultaneous siblings and repair.
The three variants consulted Pi's list 50 times each following
forced GC. All five processes including release produced
53 matching observations, nine required rejections, 3,186
puts and digest prefix `0e2c3bf5f50d30`. Rerun on the
integrated version and on the other Node lines.

`slices-all` repeated the instrumented seven-step workload at
100k. Three rotations, `slices-all/stages`. Release, verified
reader, transfer prototype. Seven saves 2,918 / 2,941 /
1,825 ms. Sum of all original measured operations 8,116 /
5,401 / 4,294 ms. Through exit 14.32 / 11.52 / 10.24 s,
CPU 20.54 / 18.22 / 16.44 s. Sampled peak tree RSS
887 / 965 / 956 MiB, collected heap 199.1 / 200.4 /
200.5 MiB. The transfer experiment reduced the highest
median array buffer sample from 203 to 174 MiB but left
the process peak near the final edit. Do not generalize
the six-manager retained-memory result to this workflow.

#### Isolate and recheck the bytes when saving

`lab/transfer-index.py`, `lab/validation.ts` and
`lab/session-index.ts` in `lab/p4-thirty-eight.sh` bring
the designs together. Compare against release and the
initial restore change. For the next trial take ownership
only of private file data. Split and hash in order and give
a custom writer separate copies of individual chunks. A
retained buffer must not allow a port to modify later
batches. Keep the existing 16 MiB limit for strongly held
prefixes. For larger ones, only a validated prefix up to
128 MiB, 200k names, 128 code units each and 2 Mi code units
in total is eligible for reconstruction. Cap the session ID at
4,096 code units for this hint. These bounds restrict reuse.
They don't limit accepted sessions.

Three screening rotations in `sv-bound`. Each row keeps
six genuine Pi managers through GC. Same 6,264 publications
and output references in all 27 processes. Times in ms
include reading the file, validation and the hashing sink.
Each cell gives elapsed / maximum 1 ms timer gap.

| Implementation | First save | Latest after GC | Oldest after GC |
| --- | ---: | ---: | ---: |
| Release | 199 / 178 | 169 / 162 | 197 / 191 |
| Initial restore | 210 / 189 | 180 / 175 | 201 / 195 |
| Private file, shared views at publication | 183 / 12 | 66 / 5 | 66 / 6 |
| Without the ordered ID digest | 177 / 8 | 176 / 7 | 161 / 5 |
| Without splitting long publication turns | 183 / 42 | 70 / 38 | 63 / 35 |
| With separate publication buffers | 201 / 11 | 80 / 6 | 69 / 5 |
| Also use one copy for custom restores | 201 / 11 | 70 / 6 | 68 / 7 |

The last version cost 2.73 s through exit, 4.98 s CPU and
557 MiB peak versus 2.89 s, 5.45 s and 594 MiB on release.
The private file with shared views cost 2.72 s, 4.87 s CPU
and 538 MiB. Reject it despite the smaller peak. Six live
managers after GC cost 193.32–193.37 MiB relative to release
of the managers across the variants. `sv-test` matched 53
observations on each of five arms. That omitted the case
where a custom writer changes an entire backing buffer.

Three screening rotations per arm at 100k. In `sv-continue`
four normal process cycles took 3,628 / 1,787 / 1,756 ms
for release, initial restore and the combined version.
Across those cycles saving alone consumed 2,183 / 1,455 /
981 CPU ms, but process peak rose 736 / 675 / 747 MiB.
In `sv-removed`, force collection before saving to a
durable store. Four cycles 3,557 / 2,634 / 1,835 ms,
saving 1,413 / 1,419 / 652 ms, peak 700 / 713 / 680 MiB.
The collection itself is included in the complete process
times of 6.34 / 5.19 / 4.51 s.

The final reader and save changes passed 354 focused tests
and six selected tests on each of Node 22.19, 24.19 and
26.14. See `logs/sv-{focus,check,api,ref,package,doc,test-*}`.
Package smoke used Node 24.19, native Pi 1.10, five scripted
assignments and 40 commands. Five existing workspace warnings
from lint. The prose checker found no matching files for
this plan.

`sv-bytes-*` checked 104 observations including 69 expected
failures on release, `asm-safe` and `sv-ready` on each Node
line. All nine digests start with `2ccd78c036bd7b`.
`sv-proof-*` matched release for 53 observations per line,
digest prefix `0e2c3bf5f50d30`, 3,186 puts and 49 calls
to the manager's entry list in each candidate. The small
checkpoint in the script now drops the previous hint.
The deterministic test moves an index to another restore,
then supplies a forged parent, a duplicate ID, an unreadable
manager, an edited prefix and a repaired continuation. A
second test overwrites the caller's input and changes each
chunk's entire backing buffer after storing it.

Six rotations in `sv-owners` on Node 26.14, Btrfs. Same
18 lists of saved references. Six managers each with 100k
entries and 8-digit hex IDs, hashing sink, no provider.
The first save still pays for full validation. Times in ms.

| Operation | Release | Initial restore | Final | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| First save | 201 | 229 | 206 | 0.99×, 0.96–1.02, 0.02 |
| First max gap | 179.77 | 207.16 | 10.95 | 16.85×, 15.79–18.48, 0.99 |
| Latest save after GC | 186 | 195 | 72 | 2.56×, 2.31–2.85, 0.19 |
| Latest max gap | 175.24 | 188.35 | 5.58 | 31.25×, 28.14–35.40, 2.71 |
| Oldest save after GC | 188 | 209 | 68 | 2.79×, 2.50–3.10, 0.23 |
| Oldest max gap | 180.68 | 201.39 | 6.16 | 31.99×, 26.59–37.82, 4.26 |
| Through exit | 3,083 | 3,211 | 2,781 | 1.10×, 1.05–1.11, 0.03 |
| Total CPU | 5,764 | 5,991 | 5,153 | 1.13×, 1.06–1.17, 0.04 |

Release to final, first save lost five pairs on wall
time. The 1 ms timer p99 fell 180 → 7.78 ms. Oldest
save CPU 363 → 111 ms. Peak RSS 590 → 555 MiB, up to 21
descriptors and no observed descendants. After GC the
six managers cost 193.324 → 193.355 MiB above the final
heap with no managers. Array buffers after release were
0.063 MiB above the starting sample on the candidate.

#### Restoring, answering and saving after the changes

`sv-normal` uses the exact process reader and a counted
writer. `sv-gc` uses the counted durable store port and
forces two collections after each answer. These are
different protocols. Compare within each protocol. Six
rotations, 100k entries and a 28.71 MiB starting file,
four cycles with the same checks as `asm-files`. The
initial save precedes all four cycles. Include the forced
collections in the complete process measurements. The
middle column, `asm-final`, has the first assembly change
and earlier optimizations but no new save logic. Times
in ms.

| Process reader | Release | Initial restore | Final | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| Initial save | 784 | 795 | 758 | 1.04×, 0.97–1.26, 0.12 |
| Four opens | 2,339 | 1,125 | 1,163 | 2.01×, 1.88–2.23, 0.12 |
| Four saves | 1,527 | 702 | 626 | 2.50×, 2.16–2.57, 0.15 |
| Four cycles | 3,862 | 1,856 | 1,777 | 2.16×, 2.06–2.34, 0.11 |
| Through exit | 6,277 | 4,140 | 4,015 | 1.55×, 1.45–1.67, 0.08 |
| CPU through exit | 9,108 | 6,452 | 5,984 | 1.51×, 1.42–1.61, 0.06 |

| Durable store with forced GC | Release | Initial restore | Final | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| Initial save | 808 | 843 | 824 | 0.98×, 0.91–1.02, 0.04 |
| Four opens | 2,204 | 1,242 | 1,242 | 1.79×, 1.51–1.81, 0.12 |
| Four saves | 1,475 | 1,473 | 658 | 2.25×, 2.02–2.40, 0.14 |
| Four cycles | 3,719 | 2,716 | 1,893 | 1.95×, 1.67–2.00, 0.12 |
| Through exit | 6,417 | 5,522 | 4,513 | 1.45×, 1.30–1.48, 0.06 |
| CPU through exit | 10,830 | 9,402 | 7,674 | 1.41×, 1.31–1.49, 0.06 |

Against initial restore, normal cycles 1.05× (0.93–1.10)
and their CPU 1.26× (1.15–1.37). Forced GC cycles 1.43×
(1.29–1.55), CPU 1.40× (1.31–1.55). Saving alone after
GC improved in all six pairs, 2.21× (2.11–2.53).
Normal 1 ms timer p99 201 / 17.62 / 5.72 ms and maximum
296 / 302 / 253. With forced GC, p99 245 / 25.73 / 6.49
and maximum 282 / 298 / 258. A small p99 still leaves
long synchronous work during an open.

Sampled peak tree RSS, MiB, 723 / 675 / 742 normally,
730 / 724 / 674 with collection. End heap after collection
91.61 / 91.58 / 91.52 and 93.01 / 92.62 / 92.49.
After the last save before collection, heap was 173 / 162 /
223 MiB normally. Check whether this higher peak persists
across 20 cycles. No observed descendants and up to 28 or
29 descriptors respectively.

#### Original session benchmark on the combined reader and writer

`sv-10` and `sv-100` ran `bench/session.ts` unchanged,
SHA-256 prefix `7dcce6683b10ed6a`, durable port, direct
queries, six rotations each. First save, unchanged,
one-byte edit, append, branch, compaction and early edit.
Check every entry, lengths, exact materialized bytes and
the two ends of the viewport. Each operation sum excludes
fixture creation and assertions. Complete process time
includes them. All arms at 100k asked for 14,472 reads,
5,481 writes, 2,010 queries and 621,664 cursor bytes.
Release and final matched at 558,233,478 logical bytes
read and 211,589,608 submitted to storage. The middle arm's
fixture path adds one character to the header, 23 extra
bytes read and seven written.

At 10k the sum was 511 / 490 / 493 ms for release, initial
restore and final, paired 1.05× vs release (0.99–1.07).
CPU in those operations 743 / 640 / 650 ms. Through exit
1,586 / 1,577 / 1,580 ms (1.00×, 0.97–1.06), CPU 2,185 /
2,235 / 2,119 ms. Sampled peak 353 / 343 / 355 MiB and
collected heap 58.74 / 59.02 / 59.26. No clear elapsed
gain here.

| 100k operation, ms | Release | Initial restore | Final | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| Save | 2,964 | 3,020 | 2,002 | 1.49×, 1.45–1.57, 0.05 |
| Verify independently | 2,121 | 936 | 906 | 2.36×, 2.29–2.52, 0.08 |
| Load conversation | 3,220 | 1,665 | 1,605 | 2.00×, 1.95–2.18, 0.09 |
| Compose | 20.11 | 20.03 | 20.47 | 1.00×, 0.90–1.16, 0.10 |
| Operation sum | 8,368 | 5,673 | 4,526 | 1.85×, 1.80–1.97, 0.06 |
| Operation CPU | 10,658 | 9,469 | 7,876 | 1.32×, 1.30–1.51, 0.08 |
| Through exit | 14,681 | 12,120 | 10,753 | 1.37×, 1.34–1.45, 0.04 |
| CPU through exit | 21,268 | 19,781 | 17,513 | 1.20×, 1.15–1.30, 0.05 |

Against initial restore the saves improved 1.51×
(1.48–1.56) and through exit 1.13× (1.08–1.15).
Peak tree RSS rose from 880 to 939 to 966 MiB. All
six final samples exceeded their release partners.
Collected heap was 198.94 / 200.49 / 200.40 MiB.
Both sizes used up to 29 descriptors without observed
descendants. Keep the CPU and responsiveness changes
with this regression recorded. The earlier instrumented
trials put the high point during the benchmark's edit.
A reduction in peak memory here remains open.

#### Keep reopening and saving on one host

`lab/activity.py`, `lab/activity-log.txt`, `lab/p4-forty.sh`
and `lab/activity-stat.py`. Add a weak reference on each
SDK open, record time in the real synchronous loader and
sample memory after each operation. Use the process port
and a 100k session, append and save 20 replies. No forced
GC during the 20 cycles. Three diagnostic rotations.
`activity-20/summary` gives medians in MiB or ms. Initial
restore has the first assembly optimization.

| 20 cycles | Release | Initial restore | `ce019f3` |
| --- | ---: | ---: | ---: |
| Through exit, s | 20.35 | 11.10 | 11.31 |
| CPU, s | 31.21 | 19.13 | 18.37 |
| Peak RSS | 774 | 734 | 817 |
| Collected heap | 91.76 | 91.49 | 91.58 |
| Array buffers after collection | 86.35 | 86.29 | 86.35 |
| RSS after collection | 557 | 546 | 597 |
| GC events / total time | 304 / 1,093 | 165 / 868 | 154 / 910 |
| Worst 1 ms timer gap | 301 | 313 | 280 |
| Open p50 first five / last five | 556 / 537 | 271 / 272 | 281 / 278 |
| Save p50 first five / last five | 341 / 334 | 144 / 134 | 147 / 132 |
| Open p95 / save p95 | 597 / 373 | 294 / 166 | 319 / 161 |

On the candidate, heap at saves 1, 5, 10, 15 and 20 was
175, 223, 223, 158 and 157 MiB. Array buffers were 84,
158, 157, 98 and 98. All nine processes still held the
original manager and none of the other 20 after collection.
No active resources reported at the final sample, at most
28 descriptors and no observed descendants. No sustained
growth in those checkpoints. The higher peak and 40 MiB
more resident at the end are real costs. This diagnostic
doesn't prove a memory plateau for arbitrary histories.

The SDK took 4.03 s out of 5.82 s of opening time across
20 cycles. It still took about 204 ms in both windows.

#### How much of that stall is in the Pi loader?

`sdk-timers`, six rotations. Take real 1k / 10k / 100k
prefixes in `sdk-prepared` and open each once per process.
Compare Pi 1.5.0's persisted `SessionManager.open` with an
async read and `parseSessionEntries`, either all at once
or in about 256 KiB per batch with a yield after 2 ms.
Use the public in-memory constructor for both alternatives.
Select the same leaf, check entry and context hashes, then
check the original file hash. All 18 signatures agreed.

| 100k, ms unless noted | File | Async read | Sliced parse |
| --- | ---: | ---: | ---: |
| Open through branch | 225 | 252 | 243 |
| CPU | 300 | 360 | 366 |
| Longest gap on a 1 ms timer | 232 | 230 | 33 |
| First context | 63 | 88 | 43 |
| All four contexts | 179 | 246 | 143 |
| Worst gap while building context | 109 | 138 | 78 |
| Live heap increase, MiB | 53 | 53 | 52 |
| Through exit, s | 1.32 | 1.39 | 1.31 |
| CPU through exit, s | 2.19 | 2.29 | 2.08 |
| Peak RSS, MiB | 366 | 455 | 409 |

Open at 1k was 3.3–3.5 ms and at 10k 23–24 ms. At 100k
the sliced version shortened the worst open gap 7.23×
(5.77–8.68, SD 1.07). It took longer in five pairs and
used more CPU during open in all six. It also loses file
persistence. Pi's constructor is private. Keep the public
persisted manager until a compatible load path exists.
The first callback after an async read starts can arrive
quickly even if the following parse monopolizes the host.

`sdk-ceiling` used the loop histogram immediately after
reset and missed the initial stall. `sdk-wall` added a
separate timer but timed the first context callback from
the start of open. Use `lab/sdk-timers.mjs` for both gaps
and callback origins. No descendant processes, at most
21 descriptors, no observed survivors.

#### When adjacent journal records refer to overlapping histories

`lab/manifest-turns.mjs` exercises `DurableStore` directly
with typed `session_checkpoint` transitions. No manager,
lifecycle or provider. Publish the real conversation chunks
and five manifests for the initial, edited tail, appended,
branched and early-edited versions. Time a first reference,
individual durable writes cycling through the versions, then
groups of five. Change two chunks in place, restore their
timestamps and demand both errors in manifest order with no
new revisions. Repair each by replacement. Write a successful
group, close and check owner release. Reopen and repeat after
losing the publication index. Close and verify the journal,
each revision and every reconstructed content digest.

`references-one` counts calls. Two groups of five 1k versions
took 80 checks of published children, although just 12 unique
children occur in either group. Do the 24 checks and always
start over on the next write. `references-pack` compares
three rotations at 10k and 100k before integrating. Node
26.14 and Btrfs. The table shows ms for 100k. See
`lab/refs-variants.py` and `lab/p4-thirty-three.sh`.

| Approach | 12 individual | Four groups | Group CPU | Max timer gap | One group after reopen |
| --- | ---: | ---: | ---: | ---: | ---: |
| Release | 165 | 231 | 255 | 1.69 | 122 |
| `owner-sync` | 172 | 240 | 269 | 1.56 | 126 |
| 16 in flight | 75 | 100 | 214 | 1.67 | 122 |
| Share checks within the group | 173 | 59 | 65 | 1.40 | 32 |
| Both | 71 | 31 | 58 | 1.58 | 33 |
| Both with width 64 | 77 | 30 | 55 | 1.42 | 35 |
| Share and use synchronous stat with yields | 48 | 22 | 22 | 3.85 | 30 |

Synchronous metadata calls risk blocking the event loop for
a slow filesystem. The maximum gap increased even here.
A wider batch offered little. Reuse the replay verifier's
limit of 16 files and 8 MiB expected per batch. Keep a
single oversized file on its own. Drain a failed batch and
report its first error in reference order. Count an exact
digest and size together. Always check the root manifest,
even if the same bytes already passed as a raw chunk.

Six rotations in `manifest-match` and a separate check of
call counts in `manifest-debug` (`lab/p4-thirty-four.sh`).
The integrated implementation on 54ff86e is `ref-ready`.
The count across two groups at 100k fell from 7,820 to
1,572, exactly twice the 786 distinct children. A first write
and two separate writes still checked all 2,346 references.
All 18 timing processes matched on replay, frame digests,
file digests and rejection messages. The three counting
processes also agreed. Medians in ms.

| Entries and references | Release | 54ff86e | Candidate | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| 1k, 24 individual | 35.15 | 36.50 | 31.79 | 1.12×, 0.75–1.57, 0.28 |
| 1k, eight groups | 20.17 | 21.56 | 15.15 | 1.38×, 0.77–2.06, 0.41 |
| 10k, 24 individual | 62.80 | 63.68 | 43.98 | 1.49×, 1.06–1.53, 0.18 |
| 10k, six groups | 51.60 | 47.18 | 13.81 | 3.81×, 3.01–4.01, 0.38 |
| 100k, 12 individual | 169.16 | 161.05 | 76.58 | 2.29×, 2.03–2.54, 0.21 |
| 100k, four groups | 237.22 | 240.89 | 28.15 | 8.65×, 7.64–14.88, 2.70 |
| 100k, after reopen | 127.51 | 124.49 | 33.99 | 3.71×, 3.36–4.33, 0.35 |
| All cases through exit | 3,001 | 2,941 | 2,424 | 1.32×, 1.02–1.44, 0.16 |
| All cases CPU | 3,849 | 3,525 | 2,908 | 1.30×, 1.24–1.48, 0.09 |

At 100k, p95 individual write 16.56 → 7.74 ms and the
slowest group of five 62.86 → 7.89. Across the four
groups, CPU fell 268 → 56 ms, max timer gap 1.61 → 1.51.
Peak tree RSS through exit 217 → 185 MiB, up to 28 descriptors
on both, no observed children. Publication was noisy and its
median rose 875 → 961 ms, paired 0.91× (0.63–1.35). Repeat
the largest case in isolation. The 1k cases are inconclusive.

`logs/p4-pages-*` covers both journal and page changes.
The 351 focused tests include failed group commits,
corruption and concurrent cursors. All passed. Eight selected
checks also passed on each Node line. Public API, reference,
type checks and the installed package passed, including
40 commands and five scripted assignments on native Pi.

The 100k-only rerun in `manifest-more` used nine more fresh
rotations. Four groups 240 → 30 ms (8.06×, 7.62–10.04,
SD 0.95). Individual writes 167 → 81 (2.04×, 1.73–2.56).
A group after reopen 121 → 36 (3.48×, 2.95–4.21).
Total 2,374 → 1,853 ms (1.28×, 1.10–1.50), CPU 3,093 →
2,365 and peak RSS 193 → 185 MiB. Publication took 845 →
896 ms on release versus candidate, but 1,030 → 896 ms
against 54ff86e. Neither comparison establishes a change in
publication. Identical checks across all 27 cells.

### Reading the results of a large dependency fan-in

#### Identify work on every tool call

`lab/depends.mjs` publishes 10,000 different result files with
v0.2.2. One thousand worker IDs, ten assignment numbers each.
The consumer calls the real registered `pinata_dependency` tool
directly on a frozen brief shape. No provider or worker processes.
This measures the read side of fan-in. The scheduler's batch
release and the cost of building the fixture are separate.
List every preview, read the last result once, then time the
requested sequence with byte counts, checks of file identity
and a hash of each complete result. Check denials and withdrawal
before dropping the brief. The first run is in `fan-smoke`.

Every later lookup used to encode a JSON tuple for **each**
preceding reference. Every list operation encoded successively
larger partial pages, then encoded the final page again. Compare
direct lookup, an index and measuring the final encoding once.
Aim for 10× on late references, with the same first match, scope,
page size, record order and output bytes.

`lab/depends.py`, `lab/depends-two.py`, `fan-compare` and
`fan-next` have three rotations each. These are screening
results in ms for 1,024 requests in the last 128 positions
and a full walk of the list of 10,000 previews.

| Approach | Late reads | List pages |
| --- | ---: | ---: |
| Release | 1,339 | 173 |
| Compare three fields in `find` | 151 | 164 |
| Index the first position | 69 | 173 |
| Encode just the full page and trim on overflow | 1,356 | 74 |
| Count each entry and check near the limit | 1,360 | 61 |
| Compare worker name before assignment | 214 | 76 |
| Compare assignment first in a loop | 102 | 76 |
| Reuse the exact final encoding, use that loop | 97 | 49 |

`fan-more` ran the 10k full read twice. Even with a
cached position it took 566 ms, versus 656 for the loop
and 6,726 on release. Reject cached positions. Checking that
the reference still matches at the cached location misses a
new earlier match. `lab/fan-cases.mjs` catches the wrong
result twice per indexed design, once with full results and
once with previews. This also rules out a cache that only
checks withdrawal.

Keep a scan of the current brief. Compare three fields without
allocating a JSON key for each earlier result. Still verify
the artifact and its embedded key separately. Use the sum of
run ID and summary lengths to bound the first encoding attempt.
Each UTF-16 unit requires at least one output byte. Check the
final canonical bytes including escapes and the exact next
offset, dropping one entry at a time on overflow. Reuse that
encoding for the tool text. No change in the eight-entry,
12,000-unit or 32 KiB limits.

`fan-audit-{22.19.0,24.19.0,26.14.0}` agrees with release
on 1,458 cases per runtime, 958 successes and 500 errors,
digest starting `d34244a29ce1`. Includes changing scope
and precedence, corrupt bytes outside the page, repairs,
Unicode, invalid inputs and the exact encoded size boundary.
New deterministic tests check the 9 to 10 offset transition
and that a denial reads no file. Package, reference, public
API and 347 focused tests in `logs/p4-reader-*`.

#### Paired reads on the same retained files

`lab/p4-thirty-three.sh` runs seven fresh rotations of
`fan-match` and seven alternating pairs of `fan-final`.
Check every returned digest and withdrawal. Node 26.14,
Btrfs. Retain warm filesystem cache conditions. All 42
processes agree with release within their workloads.

| `fan-match` span, ms | Release | Current | Paired ratio, range, SD |
| --- | ---: | ---: | ---: |
| List 1,000 with full briefs | 26.1 | 10.0 | 2.57×, 2.29–3.00, 0.23 |
| Read all 1,000 | 134.5 | 71.9 | 1.84×, 1.70–1.97, 0.12 |
| List 10,000 previews | 171.3 | 48.7 | 3.52×, 3.33–3.66, 0.14 |
| First result at the end of this list | 2.43 | 0.72 | 3.21×, 2.94–3.57, 0.24 |
| Read 1,024 near the end | 1,337.8 | 95.1 | 14.18×, 13.21–14.64, 0.52 |
| Per late read p95 | 1.42 | 0.11 | 13.40×, 11.65–14.39, 0.84 |
| 32 denied lookups | 42.0 | 2.4 | 17.63×, 16.63–19.90, 1.39 |
| Full process including both briefs | 1,989 | 474 | 4.15×, 3.75–4.21, 0.16 |
| CPU through exit | 2,207 | 671 | 3.22×, 2.85–3.35, 0.16 |

The simpler loop without reusing the checked wire text took
527 ms through exit. Reusing the text with a callback search
took 549 ms. Late lookup CPU 1,341 → 99 ms and longest
timer gap 2.26 → 1.60 ms. The 1k read had a 1.41 → 1.72 ms
gap. Peak RSS 129.5 → 130.5 MiB.

| `fan-final`, 10,000 independent results, ms | Release | Current | Paired ratio, range, SD |
| --- | ---: | ---: | ---: |
| Load previews and register | 9.89 | 10.30 | 0.99×, 0.81–1.08, 0.09 |
| List | 175.83 | 52.44 | 3.36×, 2.79–3.52, 0.26 |
| Read all results | 6,403 | 645 | 9.93×, 9.45–10.55, 0.34 |
| Read p95 | 1.10 | 0.08 | 13.36×, 12.36–13.90, 0.63 |
| Read p99 | 1.15 | 0.10 | 11.35×, 9.68–12.88, 1.07 |
| Full process | 6,838 | 893 | 7.63×, 7.17–8.04, 0.29 |
| Total CPU | 7,049 | 1,095 | 6.36×, 5.77–6.80, 0.31 |

About 6.71 MB read in both full walks. Timer p99 during the
reads fell from 1.77 to 1.32 ms, maximum 2.16 → 2.04 ms.
The 1,250 back-to-back list calls still produced a 52.82 ms
gap, down from 176.29. Try giving input a turn during such
a chain. Peak RSS rose 150.6 → 154.0 MiB in all pairs.
Collected heap was 23.79 → 23.84 MiB with the list held,
14.73 → 14.80 after dropping the brief and entries. At most
21 descriptors and no observed subprocesses. Finding a later
result still takes linear time. The direct loop reduces its
cost substantially, without a second source of authority.

#### Does a tool that lists pages need to yield?

`fan-gaps`, `lab/fan-yield.py` and `lab/p4-thirty-four.sh`
chain list calls directly through the extension's registered
tool, with no model or terminal between calls. Five rotations,
same checks in all 30 processes. At 10k previews, 1,250
calls took 49.14 ms on `54ff86e` with a 49.32 ms maximum
timer gap. Yield on each continuation, 51.67 / 1.38 ms.
Every 16th list call, 47.29 / 1.67 ms. Every 32nd,
48.79 / 2.75. Every 64th, 49.67 / 5.95. After 1.5 ms,
48.94 / 1.69. The 16-call variant improved the worst gap
28.37× (25.63–35.68, SD 4.49), with wall and CPU
inconclusive. Per-call p95 was 0.07 ms either way.
Process 533 → 531 ms, CPU 777 → 759, peak 130 → 125 MiB.

Leave this out. A real sequential caller has to issue a new
tool request after receiving each offset. These experiments
give no evidence of the same starvation in a live Pi loop.
Deferring only the 16th reply could also let the next
concurrent reply overtake it without moving the synchronous
work off the event loop.

### Paging a result larger than the cache

`lab/page-tail.mjs` creates a fresh retained result, publishes
it through `processArtifacts` and reads it through the actual
dependency reader or `ToolPages`. No model or worker runs.
The dependency starts at offset zero. Tool formatting includes
the initial display page, so the first timed read uses its
continuation. Compare each page to the original text or exact
byte slice. Check the canonical wire cap. Repeat 24 times on
32 MiB, then issue 16 reads together, choosing offsets from
those already returned. Flip one byte near EOF, restore the
timestamps, require rejection, repair by replacement and check
the retry and full file digest. Charge creation, collection
and all checks through exit.

On Node 26.14, Btrfs, `pg-large` uses multilingual dependency
text. `pg-tool` uses escape-heavy tool JSON. Three exploratory
rotations in `lab/p4-thirty-three.sh`. The two diagnostics
separate handing a large digest to the event loop in pieces
from reading the file and hashing in parallel. Medians in ms.

| Strategy | Dependency continuations | CPU | Max timer gap | Tool continuations | Max timer gap |
| --- | ---: | ---: | ---: | ---: | ---: |
| v0.2.2 | 2,739 | 3,069 | 95.62 | 951 | 17.68 |
| `owner-sync` | 956 | 1,176 | 18.79 | 912 | 17.69 |
| Slice the hash | 963 | 1,193 | 4.27 | 918 | 4.18 |
| Web Crypto | 1,453 | 1,711 | 19.55 | 1,359 | 18.24 |
| Read and hash a block at a time | 999 | 1,241 | 1.64 | 907 | 1.69 |
| Start the next read before hashing | 603 | 1,189 | 1.50 | 569 | 1.65 |
| Also keep just the page range | 377 | 433 | 1.47 | 372 | 1.74 |
| Use 128 KiB blocks instead of 512 KiB | 389 | 469 | 1.97 | 386 | 1.50 |

`lab/page-reads.py` stopped on a source indentation mismatch
after making the first four prototypes. It generated no usable
timings for the two range variants. See `logs/read-choices`
and the failed `pg-tiny` and `pg-text` attempts. The corrected
`lab/page-reads-two.py` built `pg-win` and `pg-sel`.
`pg-mini` and `pg-tools` exercised them at 18 MiB first.
Page fingerprints agreed across the 24 processes in each
large run. At 12 MiB the existing reader already keeps file
bytes, so there is less to gain (`pg-medium`, two rotations).

#### Full verification with a bounded destination

`lab/p4-thirty-four.sh` uses six rotations of release,
`pg-before` (54ff86e) and `pg-ready` with just the reader
change. Keep comparison through EOF for cached bytes. Files
over 16 MiB use two 512 KiB blocks. Start the next read as
soon as the prior read completes. Update SHA-256 and copy the
overlap with the requested range before reusing that block.
Hold just the two UTF-16 page spans that cover an arbitrary
dependency offset, or up to 32 KiB from a tool cursor. Only
derive that range from a checked index. Read the whole value
on first use or when simultaneous callers need different
offsets. Group only before opening the file. Custom ports
still go through their own reads, copies and verification.

`page-match` and `page-format` have identical page checks
across the 18 processes within each run. Medians in ms,
paired ratios against v0.2.2. The prior column separates
the cost of the new path from gains earlier on this branch.

| 32 MiB | Release | Prior | Candidate | Paired, range, SD |
| --- | ---: | ---: | ---: | --- |
| Dependency first | 114 | 121 | 109 | 1.07×, 0.93–1.08, 0.07 |
| Next 24 | 2,740 | 926 | 363 | 7.56×, 7.44–7.93, 0.17 |
| Per-page p95 | 119.2 | 41.1 | 16.0 | 7.40×, 6.97–8.38, 0.52 |
| 16 simultaneous | 1,449 | 39 | 28 | 53.30×, 50.87–56.31, 2.13 |
| Process | 5,036 | 1,655 | 1,024 | 4.91×, 4.73–5.02, 0.12 |
| Total CPU | 5,903 | 2,079 | 1,278 | 4.59×, 4.38–4.82, 0.18 |
| Format and publish tool output | 219 | 224 | 217 | 1.01×, 0.98–1.01, 0.01 |
| First tool read | 40 | 41 | 29 | 1.36×, 1.22–1.46, 0.09 |
| Next 24 | 962 | 961 | 376 | 2.58×, 2.49–2.63, 0.06 |
| Per-page p95 | 42.9 | 42.7 | 16.2 | 2.62×, 2.55–2.72, 0.07 |
| 16 simultaneous | 314 | 45 | 33 | 9.25×, 8.71–10.13, 0.51 |
| Process | 2,127 | 1,839 | 1,152 | 1.84×, 1.78–1.87, 0.03 |
| Total CPU | 2,836 | 2,304 | 1,388 | 2.04×, 1.93–2.05, 0.05 |

The change alone sped up the 24 reads by 2.55× (2.51–2.65)
on dependencies and 2.51× (2.39–2.66) on tools. Maximum
timer gap in that span was 96.83 → 1.42 and 18.01 → 1.61 ms
against release. First dependency parse still took a long
turn (88.57 → 79.33 ms). Peak MiB fell 1,372 → 375 and
713 → 334, close to the prior commit. Heap after collecting
the burst rose from 124.36 to 125.20 and 91.84 to 92.75 MiB.
At most 36 → 21 descriptors, no observed children.

`page-usual` keeps the same protocol with a 12 MiB dependency
and 48 continuations. First page 36.26 → 38.69 ms was slower
in every pair. Later reads 1,189 → 86 ms, paired 14.03×
(12.33–18.14), but the prior commit already took 83 ms.
Whole process 2,042 → 421 ms (4.88×, 4.78–5.01) versus
417 ms previously. All three arms used up to 36 descriptors.
Treat the difference from the prior commit as inconclusive.

#### Keep one range for a burst, even with different offsets

The first implementation still allocated a complete destination
for a mixed burst. `lab/page-merge.py`, `lab/page-multi.mjs`
and `lab/p4-thirty-five.sh` compare with that implementation
at 32 MiB. Start with eight sequential reads, then issue eight
bursts of 16 different or repeated offsets. Six fresh rotations.
Use the span from the smallest requested start to the largest
end. This can still be nearly the whole file for distant
pages. For tools, the authenticated cursor already provides a
byte offset, so use the same approach from the first read.

In `pg-merge-dep` the combined burst time fell 228 → 136 ms
(1.68×, 1.57–1.76). CPU fell 337 → 156. Maximum timer gap
rose 2.27 → 2.96 ms in all six pairs. In `pg-merge-tool`,
262 → 173 ms (1.52×, 1.45–1.54), CPU 367 → 194, maximum
timer gap 8.27 → 8.02. Knowing the byte offset on the first
read cut it from 28.49 to 17.59 ms (1.62×, 1.50–1.79).
Both processes improved by 1.10× through exit, 1.15× in CPU.
Peak RSS within 1 MiB. Same output digests in each comparison.

`lab/p4-thirty-seven.sh` repeats the original three workloads
on the final reader, `pg-final`. All 54 processes agreed on
the checks within their workload. Six rotations. Medians in
ms, paired against release. The 16 concurrent requests share
an exact file reader and arrive before open. No sharing across
separate processes, late arrivals or user-provided wrappers.

| 32 MiB | Release | 54ff86e | Final | Paired, range, SD |
| --- | ---: | ---: | ---: | --- |
| Dependency first | 114 | 123 | 108 | 1.03×, 0.98–1.08, 0.04 |
| Next 24 | 2,752 | 906 | 364 | 7.59×, 7.54–7.68, 0.06 |
| 16 simultaneous | 1,456 | 38.3 | 16.7 | 87.44×, 82.21–91.42, 3.03 |
| Process | 5,070 | 1,655 | 1,023 | 4.96×, 4.78–5.03, 0.09 |
| Total CPU | 5,947 | 2,087 | 1,247 | 4.77×, 4.45–4.93, 0.16 |
| Tool first follow-up | 39.6 | 40.7 | 17.0 | 2.30×, 2.19–2.48, 0.11 |
| Next 24 | 915 | 918 | 372 | 2.45×, 2.40–2.67, 0.11 |
| 16 simultaneous | 309 | 43.0 | 21.2 | 14.58×, 14.39–14.82, 0.14 |
| Process | 2,086 | 1,768 | 1,133 | 1.82×, 1.74–1.91, 0.06 |
| Total CPU | 2,765 | 2,219 | 1,363 | 2.01×, 1.91–2.09, 0.07 |

In `page-done` and `tool-done` the per-page p95 over the
24 sequential reads was 119.46 → 15.87 and 40.76 → 16.18 ms.
Max timer gap 97.75 → 1.55 and 17.75 → 1.50. Peak RSS in
MiB 1,379 → 375 and 713 → 334. Heap after collection still
rose 0.84 and 0.91 MiB. No observed children. Up to 36 → 21
descriptors. The initial dependency decode had a 79.72 ms
gap. Tool formatting and publication took 217 → 223 ms.

`below-done` repeated the 12 MiB dependency control.
First page again slower than release, 35.44 → 37.22 ms.
48 further reads 1,209 → 83 ms (14.47×, 11.35–18.46),
16 simultaneous 451 → 12 ms, peak 652 → 193 MiB, overall
2,053 → 417 ms (5.00×, 4.15–5.39). The prior commit took
407 ms overall. The new path is for files above the cache
limit. No claim of an improvement on its predecessor at 12 MiB.

#### Scaling a simultaneous read to 64 callers

`lab/p4-thirty-eight.sh` runs `lab/fan-pages.mjs` at 32
and 64. Six fresh rotations of release, `pg-before` and
`pg-final` each, Node 26.14 on Btrfs. One warm-up access,
then simultaneous requests for the same offset zero page
from one 18,876,838-byte dependency. Compare each answer with
the original text. Alter a byte near EOF, restore times, require
rejection, repair and recheck. The 18 output digests at each
width agreed. No provider or new worker starts during the burst.

| Operation, ms | Release | 54ff86e | Final | Paired vs release, range, SD |
| --- | ---: | ---: | ---: | --- |
| 32 first | 101.56 | 19.11 | 11.14 | 9.23×, 8.85–9.53, 0.26 |
| 32 p95 | 1,331 | 19.13 | 11.16 | 117.79×, 115.30–128.75, 5.50 |
| 32 last | 1,377 | 19.13 | 11.16 | 121.84×, 119.25–131.94, 5.20 |
| 32 through exit | 1,887 | 452 | 414 | 4.51×, 4.28–4.67, 0.17 |
| 64 first | 182.72 | 21.88 | 13.51 | 13.54×, 12.49–14.18, 0.62 |
| 64 p95 | 2,833 | 21.93 | 13.55 | 212.96×, 197.04–219.65, 8.89 |
| 64 last | 2,955 | 21.94 | 13.55 | 222.26×, 207.70–227.47, 8.24 |
| 64 through exit | 3,635 | 478 | 451 | 8.09×, 7.40–8.50, 0.42 |

`burst-18` and `burst-64` include setup, publication, checks,
collection and exit in the process rows. At 64, bytes read
during the burst fell from 1.21 GB to 18.88 MB per Linux
`rchar`. Burst CPU 3,792 → 16 ms, maximum timer gap
2,606 → 3.65 ms. Process CPU 4,551 → 523 ms. Sampled peak
RSS 2,886 → 282 MiB. Up to 84 → 21 descriptors and no
observed descendants. While holding all 64 pages after GC,
heap relative to before the burst changed from −0.87 to
+3.07 MiB. After dropping them, heap was 83.20 → 84.29 MiB
and RSS 1,171 → 161 MiB. For 32, process CPU 2,355 → 478 ms,
peak RSS 1,557 → 300 MiB, maximum gap 1,042 → 1.47 ms.

Much of this came from sharing a verified read before
`bd175bc`. The last change improved burst time by 1.72×
and 1.61× relative to `54ff86e`. Against that version, the
median process peak rose by 13 and 6 MiB. The large ratios
apply to overlapping calls with the same built-in reader.
See the sequential, mixed-offset, wrapper and single-page
cases above for the limits of that comparison.

### Following a live worker through settlement and recovery

`lab/active-query.mjs` uses a scripted backend under the
real Runtime and DurableStore. Publish a full Pi checkpoint
to a live worker, read four times, settle, check the saved
result, walk 100 entries per page and hash every entry.
Reopen, reject the old cursor, read four more times and
start eight readers together. Damage the last file in place
and restore its times. A fresh first page must fail. Repair,
check, close and inspect the owner. The fixture supplies the
checkpoint. It does not run a model or create a new Pi session.

`ar-long`, three screening rotations with 10k then 100k.
At 100k the first live read took 612 ms on release, 622 with
`pg-all` and 565 with an exact file reader for queries.
The next three together took 1,785 / 434 / 355 ms. The saved
walk took 612 / 413 / 367 ms. Through exit 7.44 / 4.28 /
3.86 s and CPU 9.80 / 6.02 / 5.30 s, but peak RSS increased
266 / 314 / 304 MiB. Same checks across all nine processes.

`lab/active-choices.py` and `ar-short`, another three
rotations with six experimental arms. All 18 checks agreed.
Times in ms for the 100k fixture. The last column covers
both sizes including setup, publication, repair and exit.

| Change from the exact reader | First live | Next three | First saved | Concurrent | Process |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 610 | 384 | 62 | 64 | 4,290 |
| Reuse a matching order | 582 | 273 | 42 | 44 | 3,752 |
| Share verified links between checkpoint and page | 377 | 377 | 65 | 71 | 3,821 |
| Share links and reuse order | 344 | 259 | 44 | 42 | 3,487 |
| Only verify once | 303 | 197 | 56 | 58 | 4,134 |
| Once with matching order | 309 | 128 | 43 | 46 | 3,869 |

Reject both single-pass variants. Each live caller previously
checked the backend's checkpoint, checked ownership again,
then entered the page reader. Without its first verification a
fresh caller could join an earlier in-flight page read even
after a file had changed. It also moves failure across the
owner check. The exact reader should be limited to the files
inside a manifest. Keep previews and top-level reads on the
store path where their behavior can still be observed.

#### A missing link in an experimental shortcut

Reject all the initial order variants too. A large ID can
exclude a chunk from the bounded index without excluding
a later one. `lab/conv-gap.mjs` removes that middle chunk
in a second manifest with the correct digest. The resulting
list matches the remaining keys in order but the last entry
has a missing parent. Release rejected it. The experimental
`ar-order` incorrectly accepted it in `vr-gap-bad`.

`vr-gap` compares two replacements. `vr-digest` rechecks
the entire digest and format before accepting unchanged
links. It catches the omission, but changes the reported
error for a missing link combined with a stale digest.
`vr-order` requires the previous index to cover every
chunk exactly once before reusing the sequence. Recheck
the keys during each batch and always verify the individual
and aggregate bytes. All six observations including error
text agree with release for `vr-order`, `vr-guard` (only
share checked links, keep checking their order) and
`sv-ready`. See `lab/active-exact.py`.

#### Does changing verification ownership help repeated commands?

`ar-growing`, one diagnostic per variant at eight workers
and 128 rounds. No viewer. Each closed with 27,641 frames
and no observed survivors. With just the exact query reader,
command to provider p50 went from 84 to 130 ms between
the early and late windows. Weakly grouping verification by
checkpoint gave 82 to 129, by worker 94 to 131, and adding
the rejected order shortcut 88 to 130. Measured workload
times 45.13 / 44.11 / 45.33 / 44.74 s, CPU 57.33 / 54.97 /
55.22 / 53.48 s and loop p99 12.90 / 12.81 / 12.62 / 12.59
ms. No persuasive reason to keep an extra index per worker
or checkpoint in the command path.

#### Keep one independent proof of order, even when links don't fit

In `lab/p4-forty.sh`, `vr-test` extends the earlier adversarial
driver to 110 observations, 38 accepted and 72 rejected. The
digest variant's single difference was the stale digest plus
absent parent. The release digest starts `893674cc77191e46`.

`vr-scan` uses the full Runtime on 10k then 100k again.
All 18 checks agreed. First live read at 100k, ms, 618 on
`ce019f3` (`sv-ready`), 591 with a dedicated chunk reader,
394 with only shared links, 381 with both, 354 also checking
for a complete matching order. That last version reduced
the next three live reads from 423 to 266 ms, the eight
concurrent queries 79 to 44 ms, process time 4.37 to 3.54 s,
CPU 6.13 to 5.19 s and peak 313 to 262 MiB. But after the
index filled at 200k the repeat verification took 193 ms
versus 184 on the earlier reader (`vr-verify`).

`lab/verify-order.py` tests an independent digest of the
keys of **all** chunks in their validated order. Include
each JSON key and a newline. These keys bind the file digest,
source kind, session header for the first Pi chunk and
entry count. Check the sequence before using the hint and
again on the references actually read. Rehash every file and
the full content. Avoid an unbounded scan before the first
read. The integrated version checks for matching content
before scanning up to 4,096 keys and caps the session name
at 4,096 code units for the optimization.

`vr-mal` in `lab/p4-forty-one.sh` matched release on all
110 observations for the complete-index rule (`vr-order`),
the sequence digest (`vr-sequence`) and that digest at 32
or more chunks (`vr-thirty`). All 16 checks matched in
`vr-broad`, four rotations of five verification workloads.
At 100k repeat times 75 / 44 / 42 / 44 ms starting with
`sv-ready`. At 200k, 185 / 185 / 88 / 85 ms. Early edits
at 200k were slower with the digest, 172 / 171 / 182 /
184 ms, reason to skip the lookup when content changes.
Held heap after collection rose 2.23 MiB from the start of
that fixture in each variant. Total CPU seconds 4.61 / 4.57 /
4.59 / 4.51, elapsed 3.20 / 3.19 / 3.07 / 3.06.

`vr-depth`, three rotations of the full Runtime protocol at
10k, 100k and 200k. Nine processes with matching checks.
Last three live requests together at 200k, 1,112 / 522 /
491 ms for `vr-order`, `vr-sequence` and `vr-thirty`.
The walk took 773 / 835 / 795 ms. Eight concurrent requests
after reopening took 179 / 83 / 92. Through exit 10.44 /
8.85 / 8.79 s, CPU 13.99 / 12.53 / 12.33 s, sampled peak
357 / 349 / 373 MiB. No clear case for a minimum size.

#### Integrated live reader

`lab/p4-forty-two.sh`, `vr-live`, six interleaved rotations
of the Runtime protocol above. `sv-ready` is the previous
reader at `ce019f3`, `vr-ready` is `b2abdae`. All 18 page,
repair and recovery checks matched. Times in ms for 100k
unless noted. Process rows include 10k first.

| Step | Release | Previous | Integrated |
| --- | ---: | ---: | ---: |
| Publish | 750 | 738 | 755 |
| First live read | 636 | 617 | 360 |
| CPU for that read | 838 | 788 | 479 |
| Next three live | 1,814 | 451 | 261 |
| CPU for those three | 2,368 | 786 | 545 |
| Worst sampled gap in those three | 5.1 | 4.4 | 4.7 |
| First result read | 301 | 85 | 40 |
| Walk | 616 | 409 | 385 |
| First recovered | 309 | 299 | 292 |
| Next three recovered | 881 | 245 | 128 |
| Eight together | 292 | 84 | 43 |
| Close | 6.89 | 7.47 | 7.14 |
| Through exit, s | 7.46 | 4.31 | 3.46 |
| CPU through exit, s | 9.65 | 6.09 | 5.02 |
| Peak RSS, MiB | 264 | 311 | 255 |

Versus release, first live read 1.79× (1.65–1.98, SD 0.14),
next three 6.96× (6.66–7.53, SD 0.35), through exit 2.16×
(1.72–2.65, SD 0.30). Each won all six. Close won three.
No observed descendants or survivors. At most 29 descriptors.

`vr-more`, six rotations. Compared with `sv-ready`, repeat
verification at 1k, 10k, 100k and 200k went from 1.02 /
6.03 / 69.44 / 188.27 to 0.97 / 5.37 / 43.47 / 87.62 ms.
At 200k the first pass took 573 → 575 ms and the early edit
178 → 189. The 1k large-record repeat went from 20.76 to
22.20 ms and CPU from 36.46 to 53.26. Through exit 3.27 →
3.10 s, CPU 4.66 → 4.63 and peak 222 → 223 MiB. All 18
checks matched. Keep testing large individual entries.

`vr-bytes-{22.19.0,24.19.0,26.14.0}` each matched all 110
observations on the release. The 356 focused tests passed,
including removal of an unindexed chunk and a reference
changed while reading. See `logs/vr-*` for the focused Node
checks, format, lint, types, API, reference and package smoke.

### Following a change near the beginning of a saved conversation

On release the viewer could already skip a common prefix
of complete chunks. After a change in the first chunk it
followed every page again even if all later chunks matched.
The first page had already verified every file, the total
digest and the entire entry chain.

Test whether a second signed cursor can save at least 80%
of that refresh on 10k and 100k. Require the same rendered
entries, a normal 100-entry second page, a fresh complete
verification on every refresh and rejection of stale,
corrupt and cross-assignment requests. A changed history
length or different entry positions cannot authorize tail
reuse. Confirm the signature before changing the screen.
A missing hint must still work with ordinary pagination.

#### Test the tail separately

`lab/share-tail.py` and `lab/head-follow.mjs` use the
production router, conversation reader and a process
artifact port. Drive a full load, repeat, edit the last
entry, append, branch, edit the first entry, undo that edit
and redo it. Hash every displayed record after each step,
including when the router keeps the same page. Direct returns
the reader result. Surface freezes the result and checks the
reply schema. Wire adds JSON encoding and decoding in one
process. None includes network, terminal paint or a provider.

`head-first` exercises both small sizes. `head-small`, four
screening rotations against `sv-ready`, used the surface path.
Skipping any common tail dropped a 1k edit from 15.84 to
4.41 ms and the 19 MB variant from 91.94 to 26.27. Requiring
1,024 shared entries lost both gains. Keep compatibility
with the seven-request 650-entry test. Try a size threshold
as well as an entry threshold.

`head-direct` / `head-wire`, three rotations each. At 100k,
release / order verification / also skip the tail, ms.
Direct edit 945 / 419 / 67. Wire edit 1,918 / 1,370 / 66.
Wire eight-step sum 8,815 / 6,136 / 2,113. All page hashes
matched within each comparison. `jump-surface` (three
rotations, 10k) and `jump-direct` (two, 100k) also tested
the change in `bench/session.ts`. The edit went from about
131 to 9 ms at 10k and 477 to 87 at 100k against the earlier
reader. These are screening runs.

#### Six rotations against the release and the same reader without tail reuse

`lab/p4-forty-three.sh`, `tail-data`. Wire protocol.
Require a shared tail of at least 1,024 entries **or** 1 MiB.
The viewer follows through the changed range and keeps only
the remaining positions. The prior and current artifact
digests and start of reuse determine the digest in a signed
cursor to the end of this exact snapshot. The source checks
it as a separate request. An ordinary caller can still use
the first cursor for the next 100 entries.

| Step, ms except counts | Release | `b2abdae` | `tail-ready` |
| --- | ---: | ---: | ---: |
| Edit, 1k | 18.91 | 17.74 | 19.06 |
| Edit, 1k large | 196 | 135 | 31 |
| Edit, 10k | 146 | 136 | 10 |
| Initial load, 100k | 1,937 | 1,680 | 1,682 |
| Unchanged, 100k | 328 | 42 | 45 |
| Last record, 100k | 325 | 77 | 76 |
| Early edit, 100k | 1,918 | 1,407 | 65 |
| CPU during edit | 2,476 | 1,847 | 89 |
| Worst 1 ms timer gap during edit | 7.76 | 9.98 | 2.93 |
| Requests for edit | 1,001 | 1,001 | 3 |
| Encoded reply bytes for edit | 31,140,472 | 31,140,472 | 61,811 |
| OS logical bytes read for edit | 99,032,163 | 99,032,995 | 30,768,609 |
| Eight steps, 100k | 9,081 | 6,194 | 2,125 |
| Heap after collection holding 100k, MiB | 74.2 | 75.5 | 74.8 |
| Through exit, all four sizes | 12,770 | 9,505 | 4,736 |
| CPU through exit | 17,302 | 12,963 | 6,422 |
| Peak RSS, MiB | 408 | 433 | 367 |

All 18 checks matched, up to 24 descriptors, no observed
descendants or survivors. Compared with release the edit
at 100k improved 29.23× (25.57–31.19, SD 1.83), the sum
4.20× (4.11–4.55, SD 0.18) and through exit 2.65×
(2.63–2.85, SD 0.09). Reply bytes fell over 500× in
that step. File reads are still proportional to the entire
history. Initial load still needs 1,000 pages.

#### Original seven-step workload, including setup and shutdown

Same three variants, six rotations each, unchanged
`bench/session.ts` oracles. `tail-10` runs 10k on the process
port with surface replies. `tail-100` runs 100k on the durable
store with direct replies. Both use the same Btrfs mount. The final column compares
matched trials against v0.2.2. Times in ms.

| Step | Release | Before skip | Tail | Paired, range, SD |
| --- | ---: | ---: | ---: | --- |
| 10k edit refresh | 131 | 126 | 8.75 | 14.70×, 13.84–15.69, 0.88 |
| 10k query sum | 350 | 347 | 230 | 1.51×, 1.47–1.55, 0.03 |
| 10k all measured operations | 703 | 691 | 564 | 1.24×, 1.20–1.28, 0.03 |
| 10k through exit | 1,759 | 1,709 | 1,607 | 1.09×, 1.05–1.12, 0.03 |
| 100k edit refresh | 881 | 467 | 96 | 9.16×, 7.89–10.53, 0.96 |
| 100k query sum | 3,257 | 1,594 | 1,212 | 2.68×, 2.61–2.80, 0.06 |
| 100k all measured operations | 8,417 | 4,490 | 4,099 | 2.04×, 2.00–2.13, 0.05 |
| 100k through exit | 14,843 | 10,821 | 10,393 | 1.41×, 1.41–1.48, 0.03 |
| 100k CPU through exit | 21,443 | 17,619 | 17,091 | 1.25×, 1.21–1.31, 0.03 |

Each of these comparisons won six pairs. CPU through exit
at 10k was 2,421 / 2,365 / 2,212. Peak RSS in MiB was 343 /
343 / 348 at 10k and 895 / 959 / 963 at 100k. The last
case still exceeded release in all six trials. Collected heap
199 / 200 / 200 MiB. At most 29 descriptors, no observed
descendants or survivors. The lower heap during the specific
100k edit (304 → 232 MB) does not solve the high peak.

`logs/tail-*` passed format, check, 357 focused tests, package,
generated reference, API and five selected cases on each
of Node 22.19, 24.19 and 26.14. The new test changes the
signed start and recomputes the public digest, damages an
unrequested file, then exercises normal paging, identity
and recovery checks. It also changes both ends and the
length, with no reuse in either case.

`tail-100-adapt` repeats the 100k session with the process
port and surface replies, six alternating pairs. The edit
refresh went from 1,688 to 113 ms (14.95×, 14.49–15.77,
SD 0.53), CPU 1,864 to 307 ms. Queries 1,001 → 3 and
logical bytes read 97,646,949 → 30,339,737. The sum of
the seven steps went from 10.18 to 4.96 s (2.06×,
1.96–2.14, SD 0.07), through exit 16.57 → 11.25 s
(1.48×, 1.44–1.52, SD 0.03), CPU 24.02 → 18.19 s.
Here peak RSS fell in four pairs, 1,006 → 968 MiB.
Collected heap rose in six, 206.0 → 207.1 MiB. No
descendants, up to 28 descriptors.

#### One edit can leave both ends unchanged

`lab/tail-both.py`, `lab/middle-tasks.py` and
`lab/p4-forty-four.sh`. Editing entry 129 still cost
1,000 requests with the first prototype. It could only
use the tail if the shared prefix fit on one page. Test
two independent signed continuations in the first cursor.
Restore the original prefix format and give the tail its
own field. A viewer that only understands the prefix can
ignore the new field.

`pair-cases` runs `lab/head-proof.mjs` on six history
shapes, including a 300 kB single-entry change. Change the
length and source, shift chunk boundaries, follow two
separate edits, reject a broken parent, evict entries and
reuse an old cursor, reject it on a different reader, pause
and reconnect. All four versions produced the same 97
observations, digest prefix `581bcffeda90efce`.
`pair-ordinary` also matched the earlier direct verifier,
reader and reassembly checks. The local `conv-split`
harness understands the new private return value of
`resumeConversation`.

`pair-short` and `pair-long`, three screening rotations
with matching records in all 21 processes. Load, edit at
129, halfway, 92%, the head, then two places, the end,
append, branch, restore the original. All 100k step times
below include the full verification and JSON round trip
in the same process. The multi-edit case has to read
everything between the first and last change.

| Step, ms | Release | Tail when no prefix | Both ends |
| --- | ---: | ---: | ---: |
| First load | 1,890 | 1,631 | 1,603 |
| Entry 129 | 1,854 | 1,394 | 84 |
| Middle | 1,065 | 717 | 68 |
| Late | 427 | 190 | 65 |
| First entry | 1,794 | 63 | 62 |
| Two changes | 1,816 | 698 | 673 |
| Sum | 11,503 | 6,244 | 4,019 |
| Through exit | 12,842 | 7,630 | 5,455 |
| CPU through exit | 15,463 | 9,744 | 6,708 |
| Peak RSS, MiB | 535 | 416 | 343 |

Middle requests fell from 502 to four. Keep checking
the signed end separately even when the first skip succeeds.
For the integrated version, try reusing eight full pages
or 1 MiB after the last changed chunk. This should help
the 1k case observed in `head-small` and preserve ordinary
paging on short conversations.

#### Check the combined viewer against the release

`lab/p4-forty-five.sh`, `pair-full`, six rotations on
1,152 entries, 347 long entries, 10k and 100k. Same orders
of edits and comparisons as in `pair-long`. All 18 checks
matched. One-process JSON round trip, including the frozen
response and schema validation. `pair-ready` uses the new
eight-page or 1 MiB threshold.

| Step, ms except counts | Release | Tail when no prefix | Both ends |
| --- | ---: | ---: | ---: |
| Near start, 1,152 | 22.92 | 22.55 | 10.46 |
| Middle, 347 long | 44.69 | 35.54 | 27.72 |
| Middle, 10k | 75.31 | 70.86 | 9.76 |
| Open, 100k | 1,872 | 1,607 | 1,615 |
| Entry 129, 100k | 1,916 | 1,415 | 82 |
| Middle, 100k | 1,086 | 740 | 69 |
| CPU for middle | 1,350 | 1,042 | 143 |
| Worst 1 ms timer gap for middle | 5.18 | 12.34 | 3.54 |
| Late | 436 | 187 | 75 |
| First entry | 1,855 | 69 | 59 |
| Two changes | 1,871 | 703 | 722 |
| Last entry | 324 | 62 | 64 |
| Append | 312 | 56 | 69 |
| Branch | 302 | 56 | 69 |
| Restore original | 1,824 | 1,359 | 1,392 |
| Ten steps, 100k | 11,817 | 6,231 | 4,207 |
| Heap holding the 100k view after GC, MiB | 74.7 | 76.0 | 76.0 |
| Through exit, all four | 15,354 | 9,294 | 7,005 |
| CPU through exit | 19,251 | 11,894 | 9,120 |
| Peak RSS, MiB | 474 | 410 | 382 |

Paired against release, entry 129 improved 23.48×
(22.17–26.15, SD 1.61), the middle 15.76× (13.82–16.58,
SD 1.09), ten steps 2.82× (2.78–2.86, SD 0.03), through
exit 2.18× (2.14–2.20, SD 0.02). Each won six times.
The middle edit cut reply bytes 15,636,475 → 93,590 and
logical read bytes 64,962,728 → 30,808,240. Against the
tail-only prototype, 10.71× on that edit (9.32–11.41,
SD 0.87) and 1.33× through exit (1.29–1.34, SD 0.02).
No observed descendants or survivors, up to 24 descriptors.
But the append took longer in all six pairs against that
prototype (0.86×, 0.72–0.92), with the same two queries
and 41,020 reply bytes. CPU 68 → 178 ms. Check GC and
earlier allocations separately.

`pair-head`, six pairs of the eight-step case including
surface validation without the JSON round trip. Release
versus both ends. The 1k edit went from 15.94 to 4.65 ms
(3.40×, 3.04–3.54, SD 0.18), 11 → 3 requests. The long
1k went from 143 to 26 ms, 11 → 2 requests. At 100k
the early edit went from 1,723 to 61 ms (27.84×,
22.28–31.91, SD 3.32), worst gap 7.06 → 2.74 ms.
Append was 314 → 65 ms. Eight steps 8.17 → 1.94 s
(4.25×, 4.02–4.33, SD 0.11). All four sizes through
exit 11.47 → 4.38 s, CPU 15.24 → 6.29 s, peak RSS
438 → 366 MiB. All 12 sets of checks agreed.

`pair-view-{22.19.0,24.19.0,26.14.0}` matched all 97
release observations on each Node version. Added an
interruption after the prefix succeeds but before the
tail response reaches the viewer. The displayed transcript
stays unchanged. `logs/pair-*` includes 357 focused passes,
the separate Node selections, package smoke, API, reference,
format, lint and type checks.

`pair-session` repeats the original 100k process-port
surface test against `30cd47e`. Six pairs. The early
edit refresh took 1,653 → 106 ms (15.63×, 15.25–16.71,
SD 0.51), CPU 1,835 → 290 ms. All loads 4.90 → 1.99 s.
All measured operations 10.23 → 4.75 s (2.13×, 2.07–2.23,
SD 0.05), CPU 13.80 → 7.46 s. Through exit 16.58 →
10.77 s (1.53×, 1.50–1.56, SD 0.02), CPU 24.71 →
17.11 s. Peak RSS 1,067 → 966 MiB, lower in five pairs.
Collected heap 206.0 → 207.2 MiB, higher in six. At most
28 descriptors, no observed descendants in either protocol.
This process-port result doesn't remove the peak regression
in the separate durable-store direct test.

#### Is the append slower on its own?

`lab/audit-middle.py`, `lab/view-gc.mjs`,
`lab/p4-forty-six.sh`. Compare the tail-only prototype
with the integrated viewer, counting GC events that start
inside each refresh. In `view-swaps` the three rotations
reproduced a later append, 58 → 67 ms and CPU 74 → 186 ms.
During that step the medians went from zero collections
to two including a major one. Heap growth went from
+18 to −27 MiB. GC events covered 4.37 ms on the main
thread. That alone cannot attribute the entire CPU change.
Through exit 9.42 → 7.07 s, CPU 12.25 → 9.13 and peak
395 → 397 MiB.

In `view-append`, open at 100k and repeat append, branch,
return four times. Six pairs with matching checks. The
within-trial mean append took 66.4 → 61.9 ms (1.06×,
0.96–1.18, SD 0.10, four wins), CPU 136 → 89 ms, GC
1.19 → 0.11 ms, mean of worst gaps 2.96 → 2.79 ms.
Through exit 4.12 → 4.09 s, CPU 5.47 → 5.25, but peak
339 → 356 MiB, worse in five pairs. Up to 24 descriptors
and no observed descendants. In `view-drain`, two diagnostic
pairs with forced collection before each step of the mixed
100k sequence, the append took 77 → 74 ms and 181 → 183
ms CPU. No consistent extra work on append by itself.
The slowdown at that point of the original sequence remains
part of the result.

### Can an append extend a single hash?

A checkpoint can hash the old prefix to validate its index,
the new prefix to save that index and the complete session
for the manifest. All three operate on **one private read**.
A fourth pass through the immutable storage port belongs to
the publisher. Preserve the port, the file and directory
syncs and the complete new read on every attempt.

`lab/hash-reuse.py` compares `h-plain` (reader at
`b2abdae`), `h-chain` (one running SHA-256 for the two
prefixes), `h-share` (extend it to the complete file) and
`h-match` (also remember a digest of the entire file on
the manager and skip rebuilding the ID index when it matches).
Only reuse a partial SHA on this exact read and start over if
an edit moves the boundary back. No new on-disk format.

`hash-proof` matched all 53 release cases from
`lab/proof-cases.mjs`. `hash-ident` repeats the six-manager
protocol, three rotations. Each process submitted 224,880,688
bytes and all artifact lists agreed. Save the oldest 100k
manager after collection in 65 / 68 / 51 / 44 ms and 102 /
119 / 77 / 71 ms CPU. First save 198 / 192 / 185 / 191 ms.
Worst gap for the oldest 6.0 / 5.8 / 6.6 / 4.9 ms. Through
exit 2.70 / 2.77 / 2.57 / 2.55 s, peak RSS 555 / 556 / 563 /
556 MiB. No clear advantage in keeping a second proof.

`lab/stop-trial.py` adds a second checkpoint to each of
four real SDK restore, answer and save cycles after the
initial setup and publication. Compare the two checkpoints
and the restored and materialized bytes, including the old
prefix and new leaf. The second checkpoint models what
stop does with the session. It excludes the transcript,
notification and process cleanup. Time all the cycles and
processes too. `hash-post` uses the durable port and
`hash-collect` the process port with two forced collections
just before that second save. Three rotations each, ms.

| Durable | Plain | Prefixes | Full SHA | Extra proof |
| --- | ---: | ---: | ---: | ---: |
| First save | 828 | 807 | 811 | 801 |
| Four opens | 1,191 | 1,187 | 1,196 | 1,876 |
| Four answer saves | 586 | 526 | 485 | 477 |
| Four stop saves | 342 | 330 | 288 | 291 |
| Sum of measured cycles | 2,122 | 2,044 | 1,970 | 2,649 |
| Through exit | 4,333 | 4,281 | 4,249 | 4,829 |
| CPU through exit | 7,219 | 7,052 | 6,914 | 7,731 |
| Peak RSS, MiB | 684 | 672 | 677 | 690 |

Process port with collection, plain / full SHA / extra
proof. Four stop saves 518 / 473 / 394 ms, but four opens
1,108 / 1,099 / 1,747. Through exit 4,698 / 4,436 / 4,948
ms, CPU 8,264 / 7,714 / 8,378, peak RSS 588 / 609 / 632 MiB.
At most 29 descriptors with either port, no descendants.
Reject the extra proof. Without the refreshed ID set the
next restore may have to rebuild it. Screen a read that
overlaps hashing with I/O before choosing the smaller change.
Look for 15% faster repeated saves without increasing the cost
of restore, failing a byte comparison or lengthening stalls.

#### One hash per snapshot, kept within the save

`lab/share-digests.py` implements the small version, `h-direct`.
`lab/hash-stream.py` also tries reading the next 256, 512 or
1,024 KiB while hashing the previous block of a regular file
between 1 and 128 MiB. The last partial block and changes to
the prefix can still require another hash. `hash-before`
agreed on all 53 cases for the release, direct and 512 KiB.

Three rotations per screen, in order plain / direct / 256 /
512 / 1,024. `hash-file` oldest save 69 / 52 / 46 / 48 / 46 ms,
CPU 110 / 77 / 77 / 77 / 79 ms. Through exit 2.71 / 2.63 /
2.54 / 2.53 / 2.48 s, peak 555 / 556 / 564 / 589 / 589 MiB.
`hash-normal` durable, four answer saves 600 / 492 / 460 /
458 / 438 ms, four stop saves 333 / 290 / 281 / 263 / 279 ms.
Through exit 4.43 / 4.40 / 4.17 / 4.21 / 4.36 s, CPU 7.15 /
7.08 / 7.02 / 6.96 / 7.00 s, peak 668 / 749 / 668 / 664 /
684 MiB. `hash-more`, process port with collection, plain /
direct / 512 only. Four answer saves 614 / 501 / 525 ms, stop
515 / 470 / 423 ms, through exit 4.67 / 4.41 / 4.38 s, CPU
8.08 / 7.78 / 7.75 s, peak 624 / 587 / 632 MiB. Reject the
custom read loop. Small and inconsistent extra gains across
ports, extra RSS on the first and third screens and potential
changes to how a growing file is read.

Six rotations with fresh processes, Node 26.14, against
v0.2.2 and the plain version. Same paths as above, no stream
overlap. Medians in ms except MiB. The paired ratio, range and
sample SD compare v0.2.2 with the single hash. The later UI
range change is absent from all three arms here.

| `hash-second`, six managers | Release | Plain | Direct | Paired vs release (range, SD) |
| --- | ---: | ---: | ---: | --- |
| First save | 202 | 195 | 189 | 1.08 (1.03–1.11, 0.03) |
| Most recent after GC | 178 | 70 | 55 | 3.25 (2.85–3.50, 0.22) |
| Oldest after GC | 187 | 66 | 53 | 3.53 (2.97–3.80, 0.31) |
| Max gap on oldest | 180 | 6.1 | 5.5 | 34.04 (25.42–36.07, 4.74) |
| Through exit | 2,887 | 2,659 | 2,584 | 1.12 (1.09–1.14, 0.02) |
| Peak RSS | 590 | 555 | 557 | 1.05 (0.99–1.07, 0.03) |

All 18 lists of artifact references matched. CPU while saving
the oldest fell from 350 to 110 to 86 ms, CPU through exit
5.41 / 4.84 / 4.83 s. Heap with the managers alive 229.3 /
229.7 / 229.8 MiB, after dropping them 36.0 / 36.4 / 36.5.
The second step alone bought 1.27× on the oldest (1.16–1.35,
SD 0.08), only 1.03× through exit.

| `hash-stop`, durable | Release | Plain | Direct | Paired vs release (range, SD) |
| --- | ---: | ---: | ---: | --- |
| Four opens | 2,095 | 1,198 | 1,227 | 1.72 (1.52–1.79, 0.10) |
| Four answer saves | 1,331 | 577 | 477 | 2.79 (2.70–2.89, 0.06) |
| Four stop saves | 1,169 | 337 | 283 | 4.11 (4.03–4.37, 0.12) |
| Sum of measured cycles | 4,570 | 2,108 | 1,993 | 2.32 (2.18–2.38, 0.07) |
| Through exit | 6,981 | 4,412 | 4,224 | 1.63 (1.55–1.67, 0.05) |
| Peak RSS | 789 | 700 | 700 | 1.11 (1.06–1.25, 0.07) |

CPU through exit 10.21 / 7.12 / 6.95 s, collected heap 93.1 /
92.6 / 92.6 MiB. The pilot peak increase did not repeat.
At most 21 and 29 descriptors in the two workloads, no child
processes or survivors. Relative to plain, all six answer
saves and stop aggregates improved, respectively 1.23×
(1.16–1.31, SD 0.06) and 1.19× (1.12–1.27, SD 0.05).
Opens went the other way, 0.97× (0.89–1.04, SD 0.05), unlike
the pilot. The sum improved in all six, 1.07× (1.01–1.12,
SD 0.04). End to end only five wins, 1.04× (1.00–1.08,
SD 0.03). Keep the save improvement in `e517a92`. It cannot
eliminate SDK restore, first validation or publication.

`logs/hc-*` include 358 focused passes, nine targeted tests per
Node 22.19, 24.19 and 26.14, and six matching sets of 53
observations across release and integrated build
(`hc-saves-*`, digest starts `0e2c3bf5f50d3095`). The new
test moves a suffix boundary back inside an earlier prefix,
checks the bytes of the new long record, repeats, appends
and rejects a broken branch. Node 24 checks, public API,
reference and installed package with scripted native Pi passed.
The five workspace warnings remain. Changed-docs lint found
no matching paths.

#### Where large readers spend memory during an edit

`hash-durable` repeats the exact v0.2.2 `bench/session.ts`
protocol on Btrfs, 100,000 entries, durable store, direct
replies, six alternating pairs against `e517a92` (`p4-done`).
This script wraps the reader to count bytes and calls. The
first file holds 30,105,728 bytes. Each run saves, verifies,
queries and draws the first, unchanged, one-byte, append,
branch, compaction and early edit steps. Each step also
compares all bytes, entries, output and scroll bounds with
a freshly constructed oracle. Wall and CPU through exit include
this work. The sum of the steps omits setup and the oracle.
Medians in ms except MiB.

| Stage | v0.2.2 | Branch | Paired, range, SD |
| --- | ---: | ---: | --- |
| Append refresh | 285 | 92 | 3.15, 2.81–3.42, 0.24 |
| Branch refresh | 281 | 86 | 3.39, 3.14–3.46, 0.13 |
| Edit refresh | 864 | 99 | 8.87, 8.07–9.49, 0.58 |
| Save sum | 2,912 | 1,859 | 1.58, 1.51–1.63, 0.05 |
| Verify sum | 2,077 | 834 | 2.48, 2.31–2.62, 0.10 |
| Query sum | 3,157 | 1,184 | 2.67, 2.57–2.76, 0.06 |
| Compose sum | 19.3 | 20.0 | 0.97, 0.95–1.02, 0.03 |
| Measured steps | 8,154 | 3,906 | 2.08, 2.05–2.18, 0.05 |
| Through exit | 14,380 | 10,074 | 1.43, 1.39–1.46, 0.03 |
| CPU through exit | 20,600 | 16,209 | 1.27, 1.23–1.30, 0.03 |
| Peak sampled RSS | 881 | 992 | 0.89, 0.84–0.91, 0.02 |

Verification still read 211,589,643 bytes. Query reads
fell from 346,643,950 to 279,336,732 bytes in 2,010 → 1,012
queries. The early edit alone fell from 1,001 to three.
At most 29 descriptors, no children. Peak RSS got worse
in all six. The kernel high water mark also rose from 876
to 998 MiB. Heap after collection rose from 198.9 to 199.8
MiB. Measure the lifetime of transient data separately from
the cost of keeping history open.

##### Reader storage and a changing final chunk

`lab/link-slots.py` tests four alternatives to `30cd47e`
(`pair-ready`). The first (`r-scratch`) reuses four private
slots of up to 512 KiB **within** verification, only for
wrapped or custom readers. Keep the exact copy, size, digest
and reference checks. The other three try to skip rebuilding
the ID set on an append. The last chunk can change if every
preceding chunk has exactly the earlier verified order. Check
the order before use and after reading, and rehash every
file. Save the preceding IDs with a weak reference, a strong
one, or a 256 KiB negative membership filter (`r-index`).
Confirm possible matches against the exact earlier compact
lists. Limit to compact Pi histories up to 200k entries
which fit the reader's existing bounds.

`slots-gap` matched 110 cases for all six readers including
v0.2.2. `slots-check` matched another 53, including unusual
Unicode and escaped IDs, external parents, duplicates,
a future parent, an altered file and a different prefix at
the original chunk count. Both include invalid histories.
`slots-100` and `slots-repeat` matched all checks too.
Three rotations each, 100k entries, ms except MiB. The first
two rows force GC between steps. The repeated interaction
uses an initial load and four cycles of append, branch and
return, with JSON round trips and no forced GC between steps.
The three repeating latencies are medians of per-run means.

| Stage | Control | Slots | Weak | Strong | Filter |
| --- | ---: | ---: | ---: | ---: | ---: |
| Verify append after GC | 63 | 66 | 67 | 44 | 43 |
| Verify early edit after GC | 66 | 61 | 64 | 70 | 75 |
| Process with 10k, 100k, 200k and large entries | 3,721 | 3,754 | 3,723 | 3,743 | 3,682 |
| Append | 64.6 | — | 52.8 | 42.7 | 45.1 |
| Branch | 60.0 | — | 47.9 | 43.2 | 43.3 |
| Return | 59.2 | — | 45.8 | 41.6 | 42.9 |
| All 13 loads | 2,353 | — | 2,231 | 2,160 | 2,160 |
| Heap with view held | 74.9 | — | 74.9 | 79.7 | 74.9 |

Weak references lost their benefit after GC. In the repeated
interaction CPU through exit went from 5.31 to 5.65 s. Strong
ownership cost 4.8 MiB per reader. Reject both. A filter also
needs construction, exact fallback and another index per reader.

`slots-wrapped` exercised the slots in five fresh wrapped
reader pairs. All checks agreed. Elapsed through exit 4.57 →
4.35 s, paired 1.04× (1.04–1.07, SD 0.01), CPU 7.22 → 6.48 s,
1.11× (1.09–1.16, SD 0.02), peak 235 → 231 MiB. But verifying
an append at 200k took 215 → 211 ms with RSS at that point up
203 → 220 MiB and max loop delay up 4.38 → 7.34 ms, both worse
in every pair. `slots-bench`, three rotations of the unchanged
100k durable protocol, compared `30cd47e`, the integrated
hashes and just the slots. Through exit 10.09 / 10.00 /
10.06 s, CPU 16.37 / 16.19 / 15.65 s, peak 981 / 985 / 987 MiB.
Keep the simpler reader.

##### Can a few new IDs use the data we already retain?

`lab/tail-prefix.py` removes the filter. Names from the
old last chunk were absent from its verified prefix. Its
external parents were present. Look up the few other
IDs against the compact lists, decoding all possible
matches. Rebuild the set if there are more than six searches.
`prefix-pass` and `prefix-omit` matched the same 53 and 110
release cases. `prefix-reader`, three rotations with GC at
100k. Verify append 64 / 43 / 44 ms on control, lookup, filter.
Verify edit 63 / 70 / 71 ms. At 200k append took 178 / 183 /
176 ms. The prefix did not fit.

`prefix-many` repeats the 13-load interaction six times.
Lookup reduced append 66.6 → 44.5 ms, 1.52× (1.23–1.60,
SD 0.14), branch 64.9 → 43.7 ms, 1.47× (1.20–1.58, SD 0.14).
Through exit 4.10 → 3.89 s, 1.05× (1.01–1.08, SD 0.02),
CPU 5.56 → 5.13 s, 1.11× (0.87–1.18, SD 0.12). Peak rose
314 → 336 MiB, worse in five. Held heap 74.84 → 74.89 MiB.
`prefix-mixed` includes early edits too, three rotations.
100k middle refresh 76.8 → 78.8, append 71.2 → 42.1,
branch 65.5 → 41.3 ms. Sum 4,116 → 4,073 ms. All checks
matched. Reject a special path for a change to the final
chunk alone. It also risks a single long synchronous rebuild
with many new parents. Try comparing the verified links for
every chunk, with bounded reconstruction on divergence.

#### What changed at the memory peak?

`peak-log`, `lab/peak-session.py` and `lab/peak-read.py`
put memory marks inside the seven-step 100k direct durable
session and its independent assertions. Two trials each of
release, `e517a92` and the next link prototype. In all six,
the largest sampled RSS was just after the benchmark read,
edited and rewrote the source file, before calling save.
From the previous comparison and render through that mark,
RSS went up 139–165 MiB on release and 108–167 on the branch.
In one branch sample with no major GC in that interval, heap
used rose 260 → 424 MiB, array buffers 115 → 144 MiB and
RSS 822 → 989 MiB. Peaks varied even between the two release
runs, 849 and 1,000 MiB. Heap after collection was 199
on release, 200 on both alternatives. This explains where
memory overlapped. It does not establish how much memory
the application could have released earlier. Keep the higher
through-exit peak from `hash-durable` in the comparison.

#### Recheck parent links after either a text edit or an append

`lab/keep-links.py` tries two alternatives to looking up
changes only in the last chunk. For a large Pi checkpoint we
already keep a compact record per chunk. Reuse the same
strings in order only after verifying a whole sequence within
the existing 4,096-chunk and 2 Mi code unit bounds. Rehash
every file and check each changed chunk as before. Reject a
local duplicate before adding its name to the set. This is
essential because two occurrences would otherwise have the
same record as one.

Equal records prove the same ordered names and external
parents. Any parent internal to a chunk must precede its child.
The first divergence determines where we need an ID set.
`s-full` reconstructs all preceding names in batches, yielding
between chunks after 2 ms. `s-tail` uses the same fallback.
If the last record changes, the previous local names were
absent from the unchanged prefix and the previous external
parents were present. For up to four remaining unknown IDs,
skip records without the quoted string. Parse every possible
match and use only decoded names. A reader must not append
more chunks after this sparse lookup. Fail if it tries.
Partial indexes do not certify a chain.

- `links-ident` has 97 changes including a local repeat
  with the same unique IDs, new external parents, forward
  edges, reordered and removed groups, unusual IDs, corrupt
  bytes and collection between reads. `links-omit` repeats
  110 cases with and without full coverage. Outputs matched
  v0.2.2, including errors, on both prototypes.
- `links-trial`, three rotations, 100k entries. Verify an
  append 68 / 64 / 44 ms on `e517a92`, full and tail, an edit
  65 / 44 / 43. At 200k, append 172 / 178 / 184 ms. No win
  beyond this fixture's index limit. `links-editor` and
  `links-append` had matching results over three rotations
  each. Rebuilding everything on any ID change still costs
  too much for a short append.
- `links-many` alternates six pairs of 13 wire loads with
  four append, branch and return cycles. As in `prefix-many`,
  use the mean of each trial's four calls per kind. Append
  67.58 → 44.85 ms, paired 1.51× (1.25–1.58, SD 0.12),
  branch 64.14 → 43.66, 1.49× (1.35–1.62, SD 0.11), return
  61.80 → 42.74, 1.49× (1.32–1.67, SD 0.15). All won six
  pairs. Mean maximum timer gaps 3.28 → 2.50, 3.81 → 2.30
  and 2.83 → 2.36 ms. Through exit 4,136 → 3,875 ms, 1.07×
  (1.03–1.08, SD 0.03), CPU 5,843 → 5,107 ms, 1.15×
  (1.01–1.25, SD 0.10), both six wins. RSS 344 → 344 MiB,
  held heap 74.84 → 74.91 MiB.
- `links-mixed`, six pairs. A middle refresh took 71 → 51 ms,
  1.38× (1.20–1.48, SD 0.12), six wins, though CPU rose
  132 → 148 ms, three wins. First open 1,614 → 1,610 ms.
  Through exit 5,461 → 5,308 ms, 1.03× (1.01–1.06,
  SD 0.02), CPU 6,912 → 6,969 ms, paired 1.02× (0.92–1.06,
  SD 0.05). RSS 370 → 340 MiB, held heap 76.02 → 76.04.
- `links-real` runs the unchanged durable direct benchmark,
  six pairs, 100k entries. Full append step 327 → 274 ms,
  1.20× (1.12–1.30, SD 0.08), branch 329 → 277 ms, 1.19×
  (1.10–1.27, SD 0.06), edit 567 → 512 ms, 1.11×
  (1.11–1.35, SD 0.10), all six wins. Seven steps 3,940 →
  3,678 ms, 1.07× (0.98–1.13, SD 0.05), five wins. Through
  exit 10.17 → 10.01 s, paired 1.03×, CPU 16.33 → 16.01 s,
  RSS 1,005 → 990 MiB, heap after GC 199.76 → 199.79.
  No observed survivors across these three comparisons,
  up to 29 descriptors.

Keep the bounded lookup with the general verified prefix.
This helps repeated interactions within the size limit.
The full workflow gain over the preceding commit is small.

#### Recheck 128 rounds on eight live sessions

`rounds-integrated` compares `e517a92` with v0.2.2. Six pairs
in alternating order on Btrfs, Node 26.14, pinned Pi SDK.
`lab/continue.mjs` uses the unmodified `runCell`, in-process,
eight workers, 128 rounds, scripted provider with 1 ms token
delay, no viewer, no extra instrumentation. Check every result,
assignment count, lease release and runtime shutdown.
`logs/integrated-windows` uses each round's eight individual
samples. Each row below is the median of the six trial p50s.
The windows are rounds 2–17, 56–71 and 113–128. The last
column uses late minus early **within** each trial. All in ms.
Individual medians need not add up.

| Stage | Early | Middle | Late | Change, range |
| --- | ---: | ---: | ---: | --- |
| Release to admission | 9.3 | 11.9 | 14.0 | +4.54, 2.76–5.55 |
| Admission to setup | 44.3 | 58.9 | 67.7 | +23.78, 13.83–26.95 |
| Setup to provider | 39.1 | 50.9 | 58.5 | +19.80, 12.68–24.60 |
| Command to provider | 92.7 | 121.2 | 141.0 | +47.43, 30.43–58.62 |
| Request to settlement | 139.3 | 202.6 | 229.5 | +91.12, 56.31–109.99 |
| Command to settlement | 228.1 | 324.1 | 362.6 | +132.08, 106.93–164.98 |
| Branch to admission | 9.7 | 11.9 | 13.3 | +3.46, 0.33–4.46 |
| Admission to setup | 43.1 | 54.6 | 61.3 | +18.23, 4.26–21.44 |
| Setup to provider | 37.0 | 46.9 | 52.9 | +15.08, 4.14–19.80 |
| Command to provider | 88.5 | 112.1 | 125.8 | +36.97, 12.74–43.79 |
| Request to settlement | 145.0 | 195.4 | 209.7 | +62.75, 12.71–85.16 |
| Command to settlement | 227.4 | 305.3 | 333.7 | +104.81, 25.26–128.13 |

The release reproduces the roughly 50 ms increase, with most
of it between admission and the provider. See the earlier
[writer breakdown](#what-kept-the-writer-busy-over-those-128-rounds)
for the additional service and queueing on both sides of setup.
These intervals include other workers. After the first request
the provider and coordinator both contribute to elapsed time.

Late command-to-provider p95 175 → 154 ms, paired 1.15×
(1.07–1.23, SD 0.06), late settlement p95 419 → 372 ms,
1.14× (1.06–1.23, SD 0.06), both six wins. Early trial p95
medians rose 116 → 138 and 253 → 319 ms, even with four wins.
Individual paired ratios spanned 0.44–1.38 and 0.38–1.61.
All 1,024 assignments together had p95 162 → 147 and 391 →
360 ms. Workload wall 47.69 → 44.73 s, CPU 55.69 → 55.90 s,
loop p99 13.35 → 12.66 ms. Measured RSS 444 → 374 MiB and
settled heap delta 22.6 → 20.1 MiB. Through exit 56.89 →
54.81 s, paired 1.05× (0.97–1.11, SD 0.06), four wins.
CPU through exit 65.46 → 65.22 s, three wins. Peak process
tree 598 → 551 MiB. Each completed with 27,641 frames, about
1.365 billion OS read bytes and 249 million retained bytes.
Up to 107 descriptors, no observed survivors. Repeat in
reverse order because of early variance.

##### Twelve paired trials, both starting orders

`rounds-reverse`, `rounds-combined`, `lab/combine.py`,
`logs/rounds-window` and `logs/rounds-slow` include the
six more pairs. Source checksums, runtime, provider and
measurement code matched. Results below include the first
six. Time in ms. Ratios are paired release / `e517a92`.

| Time to | Release | Branch | Ratio | Range | SD | Wins |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Early request p95 | 118 | 110 | 1.10 | 0.33–2.49 | 0.70 | 8 |
| Early settlement p95 | 261 | 367 | 1.06 | 0.38–5.95 | 1.49 | 7 |
| Late request p95 | 173 | 154 | 1.14 | 1.06–1.23 | 0.05 | 12 |
| Late settlement p95 | 411 | 373 | 1.10 | 0.83–1.23 | 0.11 | 10 |
| All requests p95 | 163 | 147 | 1.11 | 0.99–1.25 | 0.07 | 11 |
| All settlements p95 | 394 | 358 | 1.09 | 1.00–1.17 | 0.05 | 12 |
| Workload end | 48,362 | 44,729 | 1.08 | 0.99–1.11 | 0.04 | 11 |
| Process exit | 57,611 | 53,550 | 1.08 | 0.97–1.14 | 0.05 | 10 |
| CPU through exit | 65,770 | 65,088 | 1.01 | 0.98–1.10 | 0.04 | 8 |

Late minus early p50 time to request was +42.81 vs +37.62
ms, including +4.21 vs +3.51 to admission, +21.68 vs +19.53
until setup and +17.81 vs +16.88 until the provider. Time
from request to settlement added +79.68 vs +64.57. The
history penalty remains. Workload loop p99 13.22 → 12.66 ms,
settled heap delta 22.58 → 20.08 MiB, peak tree RSS 597 →
549 MiB. Up to 107 descriptors and no observed survivors.

`lab/round-slow.py` looks at the early round containing each
trial's p95 settlement. Release trial nine reached 1,453 ms
there. It had a 901 ms gap between recorded lifecycle
events, a maximum artifact sync of 887 ms in that process
and 261 ms of host I/O pressure in the overlapping sample
window. Four branch trials had 158–170 ms gaps near
admission, preparation, setup and settlement. The counters
are host-wide, and the sync maxima cover the full trial.
They cannot attribute every gap to a particular file.
Across the 1,536 early observations on each side, 86 vs 68
settlements exceeded 400 ms. Pooling would give p95 415 →
391 ms, hiding the unfavorable median of the trial p95s.
Keep both. No claim of a predictable early tail.

`f9edb2d` implements the bounded link comparison. See
`logs/chain-*` for the checked source. Node 24.19 passed
`npm run check`, 359 focused cases, public API and reference
checks and package installation including five scripted
assignments and 40 commands on native Pi 1.10.0. Six
targeted cases passed on each of Node 22.19, 24.19 and
26.14. The new regression includes a quoted separator,
a duplicate whose compact representation would match,
a missing old parent and a reader adding another group
at an async boundary.

The formatted implementation also matched the release
digests in `changed-ids` (97 cases) and `changed-omit`
(110 cases).

##### Combined cost against the release

Six alternating fresh pairs each on Node 26.14, v0.2.2
against `f9edb2d`, 100k session entries. Times in ms.

| Direct durable benchmark, `chain-final` | Release | Branch | Paired | Range | SD | Wins |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Save across seven steps | 2,963 | 1,855 | 1.60 | 1.56–1.67 | 0.04 | 6 |
| Verify | 2,100 | 697 | 3.02 | 2.90–3.08 | 0.07 | 6 |
| Query | 3,189 | 1,019 | 3.14 | 3.06–3.31 | 0.09 | 6 |
| Compose | 19 | 20 | 0.95 | 0.92–1.03 | 0.04 | 1 |
| Whole append step | 936 | 269 | 3.50 | 3.37–3.56 | 0.08 | 6 |
| Whole edit step | 1,524 | 503 | 3.04 | 2.96–3.62 | 0.25 | 6 |
| All seven steps | 8,293 | 3,595 | 2.32 | 2.24–2.39 | 0.05 | 6 |
| CPU across steps | 10,671 | 6,345 | 1.69 | 1.56–1.71 | 0.06 | 6 |
| Through exit | 14,597 | 9,797 | 1.49 | 1.46–1.53 | 0.03 | 6 |
| CPU through exit | 21,113 | 15,934 | 1.33 | 1.26–1.35 | 0.03 | 6 |

The first step still needs 1,000 queries. Total 2,010 →
1,012. The benchmark counted 558 → 491 MB read and 212 MB
written on each side. Peak sampled RSS **rose in every
pair**, 881 → 984 MiB. Internal peak 879 → 993 MiB, heap
after collection 198.92 → 199.81 MiB. Keep this regression
open alongside the earlier allocation trace.

`chain-edits` loads ten checkpoints in the UI router, passing
each call through schemas and JSON in memory. All 12 runs
matched every complete transcript. An early edit took
1,840 → 56 ms with 1,000 → 4 calls, paired 33.04×
(30.98–35.09, SD 1.68). Middle edit 1,054 → 49 ms with
502 → 4 calls, 21.42× (20.69–24.79, SD 1.58). The largest
timer gap was 5.74 → 3.84 ms for early and 4.26 → 2.85 ms
for middle. Early p99 tick increased 2.64 → 2.98 ms.
Full loads 11.63 → 3.90 s, 2.98× (2.91–3.05, SD 0.05),
174 → 78 MB of replies. Through exit 12.96 → 5.31 s,
2.44× (2.43–2.49, SD 0.02), CPU 15.70 → 6.73 s, 2.38×
(2.29–2.51, SD 0.09). All five time comparisons won all
six pairs. Peak sampled RSS 524 → 370 MiB, held heap
74.76 → 76.07 MiB. Across both benchmarks at most 29 open
descriptors, no observed survivors. Neither exercise times
visible terminal frames.

### Older conversations in a single artifact

An older backend can supply a Pi JSONL checkpoint or
an assignment transcript as one file. A current native
session switches to chunks above 128 entries or 256 KiB.
Keep these populations separate. In `ConversationQueries`,
a single file over 16 MiB misses the snapshot cache
even on the next page. Each 100 entries can cost
a full read and revalidation of every earlier and
later entry. Below that limit, a fresh query can
still reparse the same bytes.

Measure both formats, direct readers and custom ports.
Try verifying the digest before reusing parsed entries,
then indexing only page offsets above the current bound.
Target 10× lower repeated latency at 100k entries and
keep fresh work responsive. Preserve the complete
first verification, strict identity, parent links,
normalization, caller isolation, cache bound and
cursor signature. Recheck the entire oversized
source for every read, including late corruption.
Include first page, repeat, refresh, release and
an evicted cursor in total cost. Check the common
small and chunked paths separately.

#### What a custom reader can change

Before adding a page index, test what the reader
actually verifies. All four new cases failed on
the previous code (`logs/li-red`). A monolithic
page could use a same-sized replacement from an
external port. A preview could verify the returned
view but decode a different buffer through its
`valueOf`. The preview also shared the request and
artifact references across storage I/O. On restore,
a short view with a shadowed length could leave
zeros at the end of a private chunk destination,
even passing a digest if those were the expected
bytes. The fixture tests byte restoration separately
from Pi's later grammar check.

Bind the requested identity before the read. Use
the same private byte reader for pages, previews
and restore. Only a known file reader already
verified its own returned buffer. For other ports,
check the intrinsic view length and take an immediate
copy before hashing. A custom port now pays for
verification even on a legacy transcript. Hash
large private copies in slices. Keep the preview
limits and full conversation checks separate.

`logs/li-safe.*` and `lab/p4-verify-bytes.sh`
show check and 272 focused tests on Node 24.19.0.
All 25 selected cases passed on each of 22.19.0
and 26.14.0. The borrowed-view experiments on
all three also reproduced the difference between
`Buffer.from` and `Buffer.copyBytesFrom`.

#### Two costly ways to open the same page

`lab/lg-source.mjs` writes Pi session records with LF
delimiters and two assignment layouts, entries last
(`json`) and entries first (`sorted`). Names give entry
count and ASCII padding per entry. All use Unicode,
escaped delimiters and nested messages. `lab/lg-pages.mjs`
checks every page against hashes taken before storage.
Measure first query, next pages in order, repeated second
page, fresh first page and a continuation after clearing
the cache. Include checks, forced collections between
phases and the independent input process through exit.
Measure pipe delay for lines sent at 2 ms intervals
during each query. No UI or provider.

`lg-prior-*-100000-32` has single Node 26.14.0 CPU
profiles on Btrfs. On release a continuation cost a
median 631 ms on Pi and 674 ms on the assignment.
Corresponding input p95s were 595 and 653 ms. Out
of 4,041 sampled ms across six assignment continuations,
976 were in GC, 783 in one schema parser and 1,010
in two Zod memoization functions. Only 64 were in
hash update. Each file was about 25.1 MB.

`lg-try-*-100000-32` used those inputs again without
profiling. One fresh process per arm and workload.
First page and median of seven next pages in ms.
See `lab/lg-build.py`, `lab/lg-module` and the
sources under `trees` for the alternatives.

| Variant | Pi first / next | Assignment first / next |
| --- | ---: | ---: |
| Earlier branch | 696 / 639 | 683 / 704 |
| Check bytes on each read | 675 / 641 | 645 / 705 |
| Also recognize ordinary JSON in place | 328 / 271 | 186 / 165 |
| Parse in pages with full schema conversion | 584 / 12.2 | 561 / 12.3 |
| Keep offsets and check plain entries in place | 191 / 11.5 | 214 / 11.5 |
| Same but read back the entire file into RAM | 198 / 14.3 | 216 / 20.9 |

Re-encoding every assignment page to locate it in
the original file (`lg-emit`) cost 686 ms on open
and only worked when the bytes matched the serializer.
Reject it. For an 8.15 MB file that already fit in
cache, `lg-try-sorted-10000-600` brought first load
and p95 input delay from 132 / 117 to 72 / 4.6 ms by
also parsing smaller inputs in pages (`lg-wide`).

`lab/lh.py`, two rotations. In `lh-open-json-4000-4096`,
jumping between possible closing quotes inside strings
with `Buffer.indexOf` took the first read from 134 to
67 ms. With 501 much larger messages in
`lh-open-sorted-501-36000`, 159 to 88 ms, but input p95
rose 14 to 18 ms. A single page can still take a long
turn. Don't convert every LF into a comma in Pi files.
That can turn an invalid split record into valid JSON.
The version without recursive JSON checks also only
estimates a lower bound.

In `lh-burst-{file,memory,wrapped}` eight simultaneous
requests advanced the same cursor six times. Charging
all eight hashes each time gave 91, 164 and 242 ms
per group. `lh-grain` shared the same checked read
and got 13, 24 and 38 ms. This took the custom port
calls from 48 to six, peak memory to that point from
511 to 224 MiB in memory and 627 to 200 MiB on a
wrapped file. Keep independent JSON objects for each
caller and scope the sharing to a single query service.

#### What the new path has to prove

In the proposed reader, parse every record on the
initial read. A Pi record must fit on one line and its
parent must already exist, including on later pages.
For an assignment, find possible boundaries in the
UTF-8 bytes. Accept them only if each part parses
as an array of the right length. Replacing the entire
array with an empty array and then a single null must
change the root entries exactly as expected. This
excludes nested arrays and duplicate fields that
would override these values. Verify the assignment.
Fall back to the original whole-file parser on doubt
or to report original error paths. Use the existing
plain JSON check, including fallback for omitted
keys, exceptional numbers or deep values.

For oversized sources retain an array of byte offsets,
charged against the existing limit. No entry, message,
file handle or original buffer is needed for the next
page. A built-in file read verifies through EOF and
keeps the requested range. Custom ports still return
the entire file. Both hash the full contents. Smaller
files keep the same checked entries for the signed
cursor. A fresh request still checks the whole file
and a failed check evicts the entry.

`lab/p4-file-test.sh`, `lm-diff-first` compared
the first implementation and two variants with
release and `li-safe` (94ad7e1). All 642 cases
matched, including 299 errors. Compare entry digests,
negative zero, order, every cursor offset, identity,
read count, error code and message. Cases include
repeated fields, control bytes, invalid UTF-8,
escaped names, split records, deep nesting, one
changed delimiter, stale parents and a mismatched
assignment. `logs/lm-first.*` includes 276 tests.

`lm-parts-*`, two rotations. Reversing the in-place
JSON check raised first read of 100k Pi entries from
227 to 571 ms. Checking just the link fields by hand
reduced 227 to 200 ms. On 10k Pi entries copying with
the existing JSON copier cut 48 small continuations
from 17.3 to 9.3 ms. Hashing the 8.15 MB local source
without allocating storage for its entire contents
on a refresh cut ten refreshes from 68 to 43 ms.
Test a narrower schema before keeping two ways to
recognize the same Pi link.

#### Delay sharing until requests are queued, end it before I/O

In `logs/ln-stale-red` a second use of a signed
cursor came in after the first reader had captured
the old content. A one-byte edit preserved valid
JSON. The experimental reader served the previous
answer to both callers. That can hide corruption
until a later query.

While collecting requests for the current turn,
merge their byte ranges. Remove that shared promise
before dispatching the read, even if the port takes
a long time. A later request starts another check.
This limit applies to the new index. Existing
first-page loads retain their own coalescing rules.
A range can include the intervening pages when
concurrent requests are far apart.

`logs/ln-probe.*` has check and 278 passing tests
on Node 24.19.0. They include concurrent first and
later pages, edits away from the current page,
short reads, append, repair, clearing, cursor
rejection and late Pi errors. `ln-same` checks
the 642 cases against all six new alternatives,
with identical results.

`ln-test-*`, three rotations. At 100k Pi entries
parsing only the three required link fields reduced
first open from 235 to 221 ms. Hand checks gave 206,
skipping an intermediate array took 234. At 10k,
72 / 57 / 57 / 63. Below 128 KiB applying the new
scanner gave mixed results on 101 entries. Keep
the whole-file fallback there. In `ln-chunks`,
100k current entries took 326 / 285 / 259 ms
on first open with the original, narrow and hand
checks. Repeat 47 / 45 / 45 ms. Use one narrower
schema in both readers. The handwritten version
does not justify another set of link rules.

#### Queries from a running owner

`lab/lg-active.mjs` supplies the same files through
a scripted backend. Start an assignment, publish
its checkpoint or transcript and finish it. Query
the owner before close, open a saved source and
then resume with a new owner. Verify pages, cursor
rejection across all three readers and owner
release. Costs include creating the assignment,
writing the evidence and opening both readers.
The live runtime uses the general store method
for whole artifacts. Its wrapper can make that
look like an external reader and force a second
copy and digest. Test that boundary separately.

The 66 added cases in `ln-oversized` used 606 MB
of inputs. All 47 successes and 19 errors matched
release on both readers. `ln-host-*` exercised
one worker on each of three sources. At 100k
Pi entries, the median of six continuation queries
took 655 ms on release and 40 with the new index.
Reopening the owner gave 676 and 40 ms on repeated
second pages. But on a saved source that last pair
was 667 and 13 ms. Same placement on Btrfs.

`lab/p4-routes.sh`, three rotations, four variants,
identical page checks. Six live continuation queries
and four first-page refreshes, total ms. Input p95
is for the six queries. Node 26.14.0.

| Which reads recognize the file verifier | Pi queries | Input | Pi refresh | Assignment queries | Input | Assignment refresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Only chunk files | 199 | 5.90 | 130 | 214 | 6.00 | 144 |
| Also continuation pages | 70 | 0.48 | 153 | 70 | 0.47 | 147 |
| Also refreshes | 72 | 0.54 | 48 | 72 | 0.48 | 46 |
| All full conversation reads | 72 | 0.46 | 45 | 70 | 0.47 | 46 |

The last two also cut four 10k Pi refreshes from
56 to 16–18 ms. Use the same file reader for pages
and manifests as for chunks. That trims first
open of the 100k assignment from 229 to 217 ms
and CPU from 277 to 249. Both store routes use
`verifyArtifactBytes` with the same run directory.
The ordinary store method stays in place for
previews. The Pi test now checks that the preview
actually read the assignment artifact through
that method as well as skipping the full checkpoint.
Keep the backend's own check and the separate
runtime owner check. Wrapped and custom readers
never inherit the direct reader's privileges.

The implementation under `trees/lo-tested` passed
check, API, reference and 278 focused tests on
Node 24.19.0 and 36 cases each on 22.19.0, 24.19.0
and 26.14.0. The install test ran 40 scripted
commands across five assignments with Pi 1.10.0.
See `lab/p4-page-check.sh` and `logs/lo-page-*`.

#### How far paging a single file gets us

`lab/p4-file-final.sh`, `lo-running-*-100000-32`.
Six alternating fresh-process pairs on Node 26.14.0,
Btrfs, warm files, one compile cache per version.
The driver uses the same 100,000 entries for both
formats. Each file is 25.09 MB. A scripted worker
reads an existing file into the run and settles.
On the live owner, query the first 100 entries,
advance six times, query the second page three more
times and refresh the first three times. Close.
Open a saved source, read the first page and ask
for the second three times. Repeat after resuming
ownership. Both new readers must refuse the old
cursor. Compare every page to an independent hash.
Include forced collections, a child sending lines
every 2 ms, page checks, ownership changes,
shutdown and exit in the process totals.

| Operation, median ms | Pi session file | Assignment JSON |
| --- | ---: | ---: |
| Create through settlement | 138 → 137 | 145 → 143 |
| First query on owner | 786 → 243 | 776 → 207 |
| Next page, median within six | 682 → 11.64 | 801 → 11.76 |
| Slowest of six | 721 → 12.97 | 877 → 12.47 |
| Repeat second | 714 → 11.63 | 903 → 11.90 |
| Refresh first | 676 → 11.38 | 854 → 11.30 |
| First query on saved source | 700 → 231 | 793 → 212 |
| Repeat second, saved | 751 → 11.93 | 884 → 11.80 |
| First query after resuming | 710 → 224 | 931 → 209 |
| Repeat second, resumed | 686 → 11.73 | 846 → 11.75 |
| Through exit | 15,320 → 1,314 | 18,629 → 1,304 |
| Total CPU | 18,937 → 1,675 | 22,235 → 1,679 |
| Sampled peak MiB, including child | 482 → 226 | 639 → 237 |

Paired through exit, 11.62× (10.06–13.65, SD
1.20) and 14.52× (13.00–15.49, SD 0.96). Next
page 59.88× (54.11–78.18, SD 10.00) and 68.99×
(58.66–82.31, SD 8.57). Input p95 during the six
advances fell from 643 and 773 ms to 0.47 for
both. The pipe measures host delay only. It
doesn't measure a visible frame. All pairs improved
on each of those timings. At most 46 descriptors,
one child, none left. In the Pi case the first
page and cursor stayed in scope after close.
Collected heap plus buffers went from 13.69 to
14.78 MiB then, 14.20 to 14.01 after both readers
and pages were dropped. In the assignment case
25.75 → 14.74 then 26.57 → 14.07. These files
exercise older and custom writers. Current Pi
uses chunks, measured separately.

`lo-lm-{diff,large}-*` repeats the 642 and 66
differential cases against v0.2.2. On 22.19.0,
24.19.0 and 26.14.0 the answer digests agreed
across versions and builds (`e8cc2bdf…` and
`4d18934e…`).

#### Keep the small and the concurrent cases in view

`lo-serial-*` and `lo-multi-*` call the query
object directly. Six alternating pairs, same
host. Unlike the owner case, clear it before
reusing the signed second-page cursor. Advance
once for tiny files, to the end for 10k Pi and
501 assignment entries, and six times for 100k.
Repeat second and first 50, eight, five and three
times respectively. The simultaneous case requests
each page eight times together, with four advances
and two repetitions. Its assignment port supplies
the whole file from memory and owns the bytes.
Every entry check matched. Times in ms.

| File and number of entries | First | Next | After clear | Through exit |
| --- | ---: | ---: | ---: | ---: |
| Pi 101 | 7.76 → 4.71 | 1.53 → 1.52 | 1.10 → 0.65 | 273 → 207 |
| Assignment 101 | 6.32 → 6.59 | 1.36 → 1.22 | 0.70 → 1.52 | 246 → 211 |
| Pi 10k | 160 → 63 | 0.26 → 0.13 | 114 → 52 | 1,305 → 383 |
| Assignment 501, 18.14 MB | 94 → 93 | 58 → 14 | 51 → 65 | 1,323 → 718 |
| Pi 100k | 711 → 236 | 667 → 11.98 | 713 → 233 | 9,959 → 812 |
| Assignment 100k | 653 → 203 | 684 → 11.75 | 692 → 197 | 9,985 → 709 |
| Pi 100k, eight at once | 690 → 212 | 615 → 12.80 | 619 → 224 | 6,484 → 709 |
| Assignment 100k, eight at once | 633 → 201 | 668 → 22.91 | 671 → 195 | 7,168 → 757 |

After clear the 101-entry assignment regressed
in every pair. At 501 the split was even. Both
can be cheaper on release when the reader has
to start from scratch. Collected heap plus
buffers with the first page retained rose by
0.14–1.12 MiB except for 100k assignment
entries, where it fell by about 11–12 MiB.
All six pairs of each complete workflow were
faster. In the two simultaneous cases the
through-exit ratios were 9.13× (8.25–9.22,
SD 0.38) and 9.43× (8.35–10.19, SD 0.65).
On the custom port four advances still required
four full reads in both versions.

#### Advance to the final entry of a file larger than the cache

`lo-every-{pi,sorted}-10001-2400` gives each entry a
longer message. Both files now occupy 26.15 MB.
One caller reads all 101 pages, repeats the second
and first three times each and requests the second
after clearing the cache. Six alternating pairs,
same direct query protocol. All hashes matched,
one pipe process, at most 45 descriptors and no
observed survivors.

| Median, ms | Pi session file | Assignment JSON |
| --- | ---: | ---: |
| First | 217 → 86 | 191 → 74 |
| All 100 continuations | 15,278 → 1,224 | 12,625 → 1,223 |
| Continuation p95 | 165 → 13.20 | 133 → 13.31 |
| Host pipe delay p95 during continuations | 136 → 0.62 | 117 → 0.48 |
| Through exit | 16,854 → 1,687 | 14,030 → 1,659 |
| CPU through exit | 24,185 → 2,219 | 17,253 → 2,210 |
| Sampled peak MiB | 441 → 229 | 511 → 208 |

Paired continuations improved by 12.48×
(12.20–12.63, SD 0.14) and 10.38× (10.16–10.92,
SD 0.30). Through exit, 10.01× (9.60–10.08,
SD 0.18) and 8.47× (8.09–8.96, SD 0.31). Every
pair improved on all four measures. The main
remaining cost follows file size. The cursor
gives the reader an authenticated offset. It
still has to digest every byte on a cache miss.

#### Repeat both 100k chunked comparisons

`lo-durable` runs the same direct durable
`bench/session.ts` and the same independent
assertions as `chain-final`. Six alternating pairs
on Node 26.14.0. The seven measured steps totalled
8,227 → 3,650 ms (2.24×, 2.21–2.32, SD 0.04).
Save 2,986 → 1,899, verify 2,080 → 688, query
3,141 → 1,014. Composition slowed 19.19 → 19.92.
CPU across all steps 10,495 → 6,372. Through exit
14,492 → 9,912 (1.46×, 1.45–1.50, SD 0.02),
CPU 20,715 → 15,996 ms. The first step including
save was only 1.10× faster.

The sampled peak again **rose in all six pairs**,
894 → 1,000 MiB, as did the kernel high water
mark, 890 → 996. Heap after collection 198.92 →
199.90. One process, up to 29 descriptors.
This increase recurs with the independent
100k parse, render and rewrite. Keep it open
even if a viewer alone uses less memory.

`lo-wire`, six alternating pairs on the
`chain-edits` protocol. Each load crosses
the UI schemas and JSON boundary in memory.
All 120 transcripts matched the expected hashes.
An early edit took 1,842 → 56 ms, 32.32×
(29.49–37.11, SD 2.53), a middle edit 1,076 →
51, 21.17× (18.08–24.48, SD 2.30). The first
load improved by 1.16×. The largest timer gap
during the early edit fell from 6.88 to 3.97 ms
but p99 rose in every pair from a median 2.47
to 3.51 ms.

All ten loads per run took 11,719 → 4,020 ms
(2.90×, 2.86–2.93, SD 0.03) and 5,590 → 2,523
queries. Through exit, 13,105 → 5,475 (2.39×,
2.37–2.42, SD 0.02), CPU 16,038 → 6,800. All
six improved. Peak RSS fell in four of six,
479 → 385 MiB, while held heap rose 74.74 →
76.19. At most 24 descriptors, no children.
These two workloads use different checkpoints
and different assertions. Don't subtract their
peaks to estimate viewer memory.

### Admission and replay with a growing backlog

The previous history tests included thousands of
follow-ups, usually after earlier work finished.
What if one or more workers receive many requests
in sequence before they can start? The scheduler
copies the entire ordered key list on every addition.
It can copy most of it again to update its queue.
The keys in both lists never change sequence.

Use a single worker, many distinct workers and 64
workers in rotation. Also try settling a cancellation
before each new follow-up. First profile command
preparation, validation, staging, publication and
semantic replay with no I/O. Then measure the durable
runtime with execution disabled, including individual
receipts, checkpointing, retries, close and two ways
to reopen. Expect more than linear CPU growth in
the first case. Aim to halve the last 1,024 calls
at 10,000 and to keep that cost nearly constant at
larger sizes. Seek 10× in a long replay if the
scheduling index is responsible. Include real queues
and current UI access in the acceptance decision.
Protect admission order, capacity, controls, narrow
queries, frozen older views, nested work and the
original reduction on deserialized state.

#### One slow index and two even slower tables

`lab/p4-queue-original.sh`, Node 26.14, Btrfs.
`ia-{follow,add,rounds,ended,runtime-test}` exercised
the checks at 512 assignments. Retain old views,
compare scheduler queries with a new index rebuilt
from rows, check every accepted task and compare
state digests after replay. The first four stage
real validated transitions through the writer in
memory. The fifth uses the runtime with a real
store and no execution backend. All checks agreed.

`ia-durable` gave no reason to expect a large
gain at 4,096 queued follow-ups. A receipt took
a median 1.42 ms near the beginning and 1.35 ms
near the end on release. At 94ad7e1, 1.36 and
1.36. Admission took 6.06 → 5.73 s, saved open
479 → 344 ms, owner open 766 → 436 ms. No further
revisions after retrying the first, middle and
last commands on the reopened owner. One pair.

`ia-track-*` took profiles at 10,000. No storage.
Treat as diagnostics. In the absence of cancellation
the scheduler dominated the new branch's replay.
For one worker, 36% of samples in `updateBuckets`,
15% in `membership` and 13% in `indexTransition`
itself. For 10,000 workers, 28%, 29% and 11%.
Wall, write / replay in seconds.

| One operation per assignment | v0.2.2 | 94ad7e1 |
| --- | ---: | ---: |
| Follow up on a single worker | 1.23 / 0.68 | 1.25 / 0.69 |
| Add another worker | 1.57 / 1.15 | 1.95 / 1.07 |
| Follow up, cancel, settle | 78.56 / 48.67 | 75.88 / 45.30 |

The last row includes creating and cancelling the
initial assignment. On release one cycle rose from
0.97 ms in the first 1,024 to 16.13 ms in the last.
On the branch it went from 0.79 to 14.07. The
script yields after each 64 cycles. A 1 ms timer
reported p99 gaps of 1,308 and 1,042 ms. Don't use
the timer in the synchronous replay. It can miss
that whole operation.

In that case about 55% of writing samples in both
versions were in the lifecycle reducer, another
38% in the writer's table update. The reducer
alone accounted for 95–96% on replay. A control
copies the entire receipts table, so the writer
forks the new one again on the next admission.
A cancellation also copies every previous mark.

#### Reverse each copy separately

`lab/ib-build.py` keeps all validation. Compare
using the writer's existing per-entry updates
for receipts, for a single cancellation mark,
for both and for every mark even on wide requests.
Public reductions still need a private copy of
each affected table. For comparison, `ib-tight`
puts groups of 256 or more back on the bulk path.

`ib-stages` at 2,000 cycles, `ib-cancel-*-2048`
and `ib-capacity-1-2048`. One run per cell, ms.
No file I/O in the measured loops. Cancel one
worker at a time, same total number of assignments,
changing the number of follow-ups per worker.
The separate capacity case has 2,048 controls.

| Updated one entry at a time | Cycles / replay | Single | Two | Eight | Capacity |
| --- | ---: | ---: | ---: | ---: | ---: |
| Neither (94ad7e1) | 2,860 / 1,436 | 990 | 633 | 224 | 599 |
| Receipt | 974 / 579 | 498 | 325 | 104 | 38 |
| Single mark | 2,344 / 1,001 | 578 | 658 | 204 | 480 |
| Receipt and single mark | 469 / 153 | 130 | 309 | 133 | 47 |
| Receipt and all marks | 468 / 158 | 137 | 83 | 66 | 46 |

At 512 marks on one request, 15 → 16 ms. Little
to distinguish the two paths. In `ib-long` on
the profiled 10k cycle, both changes together took
2.02 s to write and 0.83 s for replay. All checks
matched across alternatives. Check large one-shot
cancellations as well as repeated requests before
choosing a cutoff.

`lab/ib-live.mjs` uses a real store, subscriber,
scripted execution, every receipt and every result.
Hold one busy worker at capacity one, submit 1,000
cancellations, wait for every queued result and
confirm cleanup of the one worker that ran. Compare
old views and all results before and after reopening
and retry accepted and conflicting requests. A
second process measures pipe delivery while controls
arrive. The idle case uses 2,048 assignments with
execution disabled. The capacity variant updates
the limit instead of sending cancellations.

First comparisons in `ib-rt-*` and `ib-disk-*`.
All matched. With eight requests at a time the
controls took 2,156 → 1,772 ms. Time from request
to result was still 1,884 ms at p95. With a single
caller the corresponding times were 4,125 →
3,428 and 15.7 → 13.5 ms. Idle, groups of 16,
4,789 → 2,908 ms. Reopening the owner for the
idle case took 2,446 → 580 ms. With capacity
changes only, one of the two point-update
implementations regressed from 3,250 to 4,041 ms
despite lower CPU. Repeat with fresh processes.

#### Stage receipt and mark changes in the existing writer

`trees/ic-tested` on the single-file implementation
uses the same per-entry updates that carry ordinary
admissions. This keeps each revision's cancellation
marks and receipt together. The public reducer forks
each table on its first edit. The writer and cursor
keep their existing commit and undo rules. There is
no change to the records, receipts, order of validation,
sync boundary or command scheduling.

`lab/p4-controls-check.sh` passed check, API,
reference, package smoke, 273 focused tests on
Node 24.19.0 and 59 cases each on Node 22.19.0,
24.19.0 and 26.14.0. The new test retains earlier
views across a group of overlapping cancellations,
a capacity change and a background request. It
checks receipt order, invalid settings, special
request IDs and reconstruction from the journal.
`ic-group-*`, `ic-small` and `ic-sanity` agreed
across release, cb84f1d and the new writer on
512-assignment cases and a 128-assignment live
queue. Next compare six pairs through exit
including 10,000 marks on one request.

#### One wide control and a long sequence of short ones

`lab/p4-control-pairs.sh` on Node 26.14.0,
`release` and `ic-tested` (87cf329), six alternating
pairs each. `ic-all-10000` cancels the whole team
once. `ic-pair-*-4096` has 4,096 assignments.
With one, two and eight assignments per worker,
cancel 4,096, 2,048 and 512 workers in turn. The
capacity case records 4,096 changes of limit
without touching the queue. All 60 processes
matched on receipts, targets, readiness, order
and snapshots. No execution or sync here.

Times in ms. Controls include parsing, planning,
validation and publication in the private writer.
Replay includes initial admissions. The cursor
starts at the admitted view and applies just the
controls, retaining the halfway and final views.
The last two columns charge everything through
exit including setup, verification, replay, cursor,
explicit GC and command startup.

| Control | Apply | Per command p95 | Replay | Cursor | Through exit | Paired ratio through exit (range, SD) |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| All 10k | 252 → 169 | — | 287 → 153 | 137 → 50 | 1,649 → 1,268 | 1.29 (1.27–1.32, 0.02) |
| One each | 4,046 → 210 | 1.74 → 0.071 | 3,528 → 107 | 3,507 → 62 | 11,660 → 922 | 12.66 (11.88–13.18, 0.46) |
| Two each | 2,661 → 143 | 1.88 → 0.090 | 2,414 → 140 | 2,310 → 41 | 8,117 → 1,000 | 8.12 (7.74–8.29, 0.22) |
| Eight each | 835 → 90 | 2.06 → 0.198 | 866 → 166 | 701 → 28 | 3,139 → 1,017 | 3.08 (3.02–3.23, 0.09) |
| Capacity | 1,798 → 69 | 0.81 → 0.026 | 1,768 → 56 | 1,709 → 14 | 5,827 → 632 | 9.21 (8.48–9.53, 0.39) |

Six wins in each row. CPU through exit in table
order in seconds, 2.73 → 2.05, 12.21 → 1.39,
8.71 → 1.49, 3.62 → 1.46 and 6.24 → 1.04.
Peak RSS in MiB, 342 → 250, 228 → 189, 222 → 186,
206 → 181 and 208 → 182. At most 21 observed
descriptors, zero child processes. The probe yields
every 64 controls. Median worst delay across the
three cancel loops fell from 115, 123 and 129 ms
to 5.9, 6.6 and 13.1. The one-shot request still
occupies the loop for the whole call.

The largest ratio was on the cursor alone,
121.87× (95.53–130.68, SD 12.62) for capacity.
It avoids copying every receipt on every event.
The whole check was 9.21×. On the 4,096 individual
cancellations, the control loop improved 19.30×
(18.76–19.63, SD 0.30). Read the `paired` files
for each interval including loop, CPU and GC.

`ic-cycles` issued the first assignment and 4,999
follow-ups, cancelling and settling each before
sending the next. Include parsing, readiness and
four retained snapshots while writing. The release
spent 16.51 s on the 15,000 transitions and 9.10 s
replaying. The branch spent 0.91 and 0.31 s.
Median per-cycle time over the first and last
1,000 changed from 0.77 and 5.82 ms to 0.22 and
0.15. Cycle p95 was 6.27 → 0.26 ms. The hottest
64-cycle slices still caused stalls. Median worst
timer gap was 425 → 28 ms, GC total 473 → 38 ms.

Through exit, 26.17 → 1.75 s (14.93×,
14.43–15.24, SD 0.33, six wins), CPU 27.75 →
2.56 s and peak 382 → 206 MiB. All checksums
matched across the 12 fresh processes. This is
a reducer workload with immediate queued
cancellation, without file storage or tool calls.

#### Control receipts, results and inspection on disk

`ic-runtime-*`, six pairs, Btrfs. The live variants
run the same 1,000 queued cancellations as above,
one request at a time or groups of eight that must
all acknowledge before the next group. Time each
member from invocation. Both have capacity one.
The idle case has 4,096 assignments with 16 requests
at once, capacity changes have one at a time.
Those last two cases deliberately leave the queue
in storage. Each variant includes the separate
2 ms pipe producer and checks after reopening.

With eight simultaneous requests, command time fell
2,332 → 1,751 ms (1.28×, 1.11–1.53, SD 0.15,
six wins). Acknowledgment p95 fell 19.20 → 14.32
and invoking the subscriber 18.97 → 14.09. But
getting the queued results still took 2,225 →
1,875 ms at p95 (1.06×, 0.74–1.49, SD 0.25,
five wins). The last acknowledgment to finishing
the team stayed at 1,895 → 1,908 ms, one win.
Only two queued results can share a publication
while the other worker is still active.

With one outstanding command, 4,704 → 3,806 ms
for the requests. Acknowledgment p95 was 6.96 →
5.74, result p95 17.88 → 16.18 (1.25×, 0.72–3.48,
SD 1.03, four wins). Less than 21 ms after the
last command on either median. Both live cases
were noisy. Loop p99 during controls stayed near
1.8 ms in both. Worst timer gaps at one and eight
fell from 13.6 and 13.0 to 5.5 and 5.2 ms.
External pipe delivery p99 fell from 4.57 and
4.79 to 1.23 and 1.01 ms, all pairs.

| Workload | Saved open ms | Owner reopen ms | Wall through exit s | Paired wall (range, SD, wins) | CPU s | Peak RSS MiB |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Live, eight | 421 → 180 | 860 → 420 | 6.34 → 4.80 | 1.26 (0.94–1.45, 0.17, 5) | 5.69 → 4.40 | 239 → 215 |
| Live, one | 445 → 185 | 898 → 453 | 6.74 → 5.10 | 1.38 (1.00–1.86, 0.31, 6) | 5.94 → 4.51 | 238 → 221 |
| Idle | 3,941 → 320 | 7,983 → 1,016 | 23.14 → 8.93 | 2.93 (2.11–2.97, 0.42, 6) | 23.13 → 7.09 | 433 → 356 |
| Capacity | 2,174 → 224 | 4,359 → 724 | 16.33 → 6.99 | 2.31 (2.12–2.65, 0.22, 6) | 14.65 → 6.02 | 385 → 321 |

With execution disabled, 4,096 cancellations
took 10.05 → 6.60 s to acknowledge (1.80×,
1.16–2.05, SD 0.38, six wins). The saved reader
gained 12.28× (11.47–12.57, SD 0.44). Pipe
p99 fell 6.14 → 1.21 ms. The heap
in these cases includes the receipt array in the
driver. After dropping the runtime that driver
still held 40.11 → 16.51 MiB of collected heap.
Capacity changes took 8.60 → 5.17 s (1.67×,
1.45–2.08, SD 0.27, six wins) and acknowledgment
p95 was 3.34 → 1.38 ms.

All 48 durable runs checked request identity and
target digests, exact retries and conflicts, old
snapshots and replay of results after owner and
saved open. All matched within each workload.
Every active worker stopped, its workspace was
released and both owners closed. At most 47
observed descriptors in the process tree and no
observed survivors.

#### When the queue itself no longer fits in a small array

`ia-long-*`, fresh Node 26.14 processes on 94ad7e1,
one CPU profile per stage. At 32,768, writing for
one queued worker took 13.05 s. Per-call median
rose from 114 to 727 µs from the first to last
1,024 operations. Distinct workers took 19.12 s,
160 to 1,245 µs. The 64-worker round robin also
reads the first assignment after every addition.
It took 17.14 s. The first two profiles recorded
3.83 and 5.70 million minor page faults during
writing alone. The dense arrays cross V8's
large-object threshold. In replay the membership
and transition functions accounted directly for
62%, 69% and 52% of samples respectively.
Hash buckets took another 20%, 11% and 31%.

First compare array copies and bulk construction.
Then split sorted sets into independently copied
pages, and the entry table into smaller buckets.
Also test keeping derived state out of replay
until needed. Include frequent queries during
writing and costs of the first later scan.
Preserve data in old snapshots, retries, arbitrary
release order, cancellation and execution limits.
Reject a new representation if its gains vanish
at the runtime boundary or it adds material cost
to smaller queues.

#### Competing designs for ordered assignments

`lab/id-group.py`, `ie-order.py` and
`il-layout.py`, one trial per prototype.
`ia-scan.mjs` times the in-memory writer,
including command preparation, validation, staging,
publication and a readiness check after each call.
It yields to the loop every 64 commands. Replay
starts with decoded transitions. Process startup,
the oracle and disposal are outside both timers.

In `id-screen-add`, 10,000 additions on 87cf329
took 1,328 ms to write and 607 to replay. Replacing
spread with concat and slice took 4,371 and 3,527.
Filling a preallocated array by hand took 1,962
and 1,245. Using concat only when appending took
1,765 and 937. Splitting each ordered set into
immutable pages of 128 took 1,010 and 306. Widening
only the hash directory took 1,245 and 505.
Both together took 937 and 221. Widths 32 and
512 took 936 and 991 to write.

A full list now costs more to read the first time.
`id-screen-live` cycles over 64 workers, reads
the first key after every addition and asks for
the first ready assignment every 32. Reference
1,070 ms including 19 ms of queries. Pages
with the wider directory 1,334 including 365 ms
of queries. Check how often the real terminal
needs the first key, count or complete list.

`id-track-follow` used 32,768 assignments on
one worker. The array append prototype took
11,870 ms to write and 9,408 to replay, pages
with the wider directory 2,412 and 822.
Deferring index creation through consecutive
top-level admissions replayed this particular
sequence in 343. This treats some transitions
differently and can still require a full rebuild
before a dependent command. It does nothing for
the incremental writer. Prefer a common path.

`ie-large-follow` replaces the hash buckets
with pages of entries addressed by assignment
sequence. Write 2,401 → 1,943 ms, replay
831 → 429. A second level of indirection
gave 1,911 and 419. With 32,768 distinct
workers (`ie-large-add`) the same three
write times were 2,971, 2,519, 2,512.
The sequence alone is a poor key for arbitrary
external snapshots. Gaps can grow a sparse
array, duplicate numbers can alias entries,
and references can name a missing assignment.
Keep testing the original keys and a two-level
hash directory. In `il-queue-{follow,add,ended}`
on 16,384 assignments, shorter page headers
and sparse directories gave no consistent gain.
`il-check-*`, `il-mixed` and `il-qcheck`
matched on scheduling, cancellation and replay.

#### Why two additions at once can cost more than one

The reducer used to copy the workers, assignments,
latest sequence and inbox tables once per batch
when inserting multiple rows. A writer accepting
one assignment can reuse its draft. At two
assignments every new command copies the previous
history again. The independent reader also paid
for those copies during full replay.

`lab/ik-batch.py`, `ij-order.mjs`. Every new
worker depends on one root. At 4,096 workers,
`ik-write-*` varied the number added in each
call. One Node 26.14 process per cell, time
in ms for admission / replay. The last two
rows use pages for both ordering and entries.
The last row also seals a full tail of the
root's dependent list instead of copying the
prefix on every new link.

| Design | One | Two | All 4,096 |
| --- | ---: | ---: | ---: |
| 87cf329 | 512 / 157 | 3,963 / 3,577 | 225 / 46 |
| Writer updates throughout | 520 / 166 | 394 / 113 | 236 / 46 |
| Bulk copy at least as many rows as the next sequence | 524 / 161 | 443 / 118 | 222 / 46 |
| Same, plus pages | 429 / 97 | 356 / 80 | 238 / 52 |
| Same, plus sealed lists | 419 / 89 | 345 / 71 | 238 / 45 |

`ik-root-1` at 32,768 workers, one at a time.
Paging just the sets and entries took 6,535 / 4,213.
Concat on the root's dependent list gave 6,195 / 3,952.
Sealing that list gave 2,429 / 463. Minor faults
during replay fell from 1,888,566 to 2,446.
At eight per request, `ik-root-8` gave
2,175 / 945, 2,080 / 844 and 1,523 / 312.
The dependency usually has only one successor.
Check the cost of keeping short lists simple
before taking the extra indexing code.

The first `ij-fixture` tried a new internal saved
replay entry point on release. It was absent.
`ij-check` uses the release reducer on the same
frames there. The comparison includes an independent
readiness calculation, capacity changes, shuffled
release, a join, cancellation, old views and restored
indexes. `ik-check-*`, `ik-mixed-*`, `ik-write-*`
and `ik-root-*` agree within each fixture.
`in-check-after` and `in-check-free` repeat
admissions through the durable runtime. All four
arms matched on 140 three-worker commands, retained
views, both kinds of reopen and exact retries.
Extend this to larger histories with the cost of
checkpointing and external input included.

#### How much does the entry table matter?

`lab/ir-build.py`, Node 26.14. All variants use
the writer's updates, including for batches. The
first column is the time to add a single root
and 8,192 dependents in pairs. The second
adds 16,384 dependents in groups of
128. The third adds 8,192 in one command. Entries show admission / replay
in ms, one sample per cell, `ir-wide-*`.
The last two columns are independent tests
of 32,768 follow-ups, including the first
assignment, with four retained views.
`ir-follow`, write / replay in ms and peak
RSS in MiB. No durable I/O in these tests.

| Ordered keys and entries | Pairs | 128 | All | Follow | Peak |
| --- | ---: | ---: | ---: | ---: | ---: |
| Arrays, sealed dependents | 805 / 319 | 754 / 247 | 395 / 78 | — | — |
| Key pages | 677 / 209 | 749 / 223 | 388 / 77 | 3,732 / 2,221 | 500 |
| Plus 2,048 buckets | 621 / 148 | 709 / 166 | 395 / 80 | 2,411 / 766 | 360 |
| Two-level hash | 641 / 177 | 663 / 154 | 389 / 79 | 2,264 / 658 | 312 |
| Direct sequence | 567 / 118 | 641 / 128 | 397 / 95 | 1,875 / 404 | 302 |

`ir-check-*`, `ir-mid`, `ir-small`, `ir-team`
and `ir-settled` matched on state and queries.
For the 4,096-row case with mixed operations,
two samples per arm, the direct design reduced
replay from 771 to 236 ms versus 87cf329.
At 128 rows neither layout stood out.

`lab/in-runtime.mjs` uses the actual durable
runtime with dispatch disabled. One process
per arm for each of the two larger tests. Time
for writes / first saved read / reopen, seconds.
Peak RSS includes reopen. Compare to the
one-change version, `ik-all`, before considering
more code. `in-many` adds 768 groups of eight
with dependencies. `in-pairs` adds 2,048
pairs of independent workers.

| Build | Eight | Peak MiB | Two | Peak MiB |
| --- | ---: | ---: | ---: | ---: |
| v0.2.2 | 4.64 / 2.58 / 3.20 | 493 | 8.71 / 3.88 / 4.27 | 395 |
| 87cf329 | 5.24 / 2.41 / 2.53 | 394 | 9.02 / 3.80 / 3.86 | 299 |
| Writer updates | 1.89 / 0.38 / 0.51 | 336 | 4.89 / 0.34 / 0.43 | 268 |
| Two-level hash | 1.82 / 0.31 / 0.48 | 330 | 6.41 / 0.30 / 0.42 | 262 |
| Direct sequence | 3.89 / 0.31 / 0.45 | 307 | 5.02 / 0.28 / 0.39 | 256 |

The write with the hash layout used 1.77 CPU
seconds and direct entries 1.84 in the first
case, despite the 2 s wall difference. In
`in-small`, two samples with 48 groups of
eight, admission rose from 148 ms on release
to 150, 153 and 158 on the last three designs.
Keep the writer change independent. Test a
bounded directory with a fallback for external
snapshots, omit metadata for roots without
evidence and repeat small and large durable
tests.

#### Keep sequence numbers out of allocation sizes

`lab/jc-build.py` assigns a page by sequence
only when the sorted snapshot has consecutive
positions from one and the next number follows
the last. If that check fails or there are
references to an unknown assignment, use a
dictionary keyed by the complete assignment
identity. Rebuilds make this decision locally.
The normal reducer requires the next exact
position on every addition.

`jc-sparse` matched release on eight fixtures
and 11 builds. Include sequences over 2³⁹,
duplicate positions, orphaned evidence, inbox
keys such as `__proto__`, later admissions,
lookup of absent keys and retention of an older
view. `jc-mixed-{1,131}` and `jc-digit-*`
matched on every shared case. In the first
16,384-worker test with one dependent per
command, admission / replay took 1,347 / 246 ms
without guarding the sequence and 1,391 / 252
with the guard. On the same number of follow-ups,
1,088 / 228 and 1,018 / 227. Single trials.

`jc-first-{add,follow,rounds,ended}` also
compares narrower and wider pages, a separate
single-row update and omission of empty entries.
None gives a consistent advantage. Every ordinary
new worker has an initial inbox record. Even a
root without dependencies normally needs a slot.
Measure a production candidate first with just
the writer change, then with the indexes.

#### Stage repeated admissions without copying the whole run

In `jf-pairs`, the private writer, cursor and
replay code used point updates at every size.
A real runtime accepted 1,024 commands with two
workers each. One Node 26.14 process per build.
On v0.2.2, 1efd9c1 and this prototype, writing
took 3,345, 3,635 and 2,422 ms. Opening a saved
view took 1,071, 1,013 and 192 ms. Recovering
the owner took 1,169, 1,051 and 238 ms.
`jf-live` omitted the parser that supplies an
empty dependency list. Pass every command through
the schema in `jf-live-fixed`.

`lab/p4-jh.sh` found a drawback. For an initial
4,096 assignments the writer went from 320 to
396 ms across ten repetitions. Median publication
rose from 0.84 to 5.17 ms. Each change needed
its own edit at the barrier. Copying each
affected table once for a batch at least as
large as the existing run gave 329 and 0.83 ms
(`jh-all`, two rotations). Two batches of
1,024 assignments repeated 12 times took 226,
270 and 227 ms (`jh-wide`).

Use that rule in the writer and the cursor.
Count both assignments and revisions. A second
worker can arrive after thousands of messages.
Keep single edits on the usual path and replay
into the private tables directly. The public
reducer still returns an independent revision.
Test late rejection, earlier subscribers, inboxes,
dependencies and prototype names as keys.

`0a14bec` is `jl-checked`. `logs/jl-accept-*`
covers check, 274 tests, API, references, package,
prose and focused tests on 22.19, 24.19 and
26.14. `jl-order`, `jl-two` and `jl-views-*`
matched prior behavior, including both successive
controls on the Attention screen.

`jl-hundred` repeats the 128-assignment cursor
64 times. The six pairs against 1efd9c1 all got
slower, 65.72 to 68.25 ms. Reversing the first
pair and running 12 more gave 65.91 to 66.41 ms,
slower in ten. On disk (`jl-128runtime`) the write
took 38.69 to 39.12 ms and reopening took 24.38
to 25.81. The release took 40.13 and 28.11.
Input p99 over the short write was worse against
release, 19.74 to 23.04 ms. Keep that cost in
view when changing the index.

#### Add a few workers at a time, then read and reopen

`lab/p4-jl.sh` and `lab/p4-jl-long.sh`, six
fresh rotations on Btrfs. Each arm uses the
same scripted resolver and no execution adapter.
The second fixture makes every worker added
after the first batch depend on the first worker.
Hold four status views across appends. Check the
checkpoint, saved source and recovered owner
independently, retry three receipts, and compare
the entire unchanged checkpoint and journal size
after close. Times in ms. Write p95 covers one
command, input p99 covers 2 ms lines during writes.
Exit includes the checks and both closes.

| Commands × workers | Build | All writes | Write p95 | Input p99 | Saved | Reopen | Exit |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2,048 × 2 | Release | 8,922 | 7.26 | 6.16 | 3,889 | 4,339 | 18,289 |
| | 1efd9c1 | 8,339 | 6.46 | 3.90 | 3,751 | 3,860 | 16,966 |
| | 0a14bec | 4,433 | 3.19 | 1.80 | 332 | 442 | 6,215 |
| 768 × 8 | Release | 4,657 | 9.46 | 7.59 | 2,503 | 3,084 | 11,804 |
| | 1efd9c1 | 4,227 | 8.64 | 6.47 | 2,357 | 2,556 | 10,539 |
| | 0a14bec | 2,089 | 3.99 | 2.79 | 348 | 521 | 4,330 |

`jl-history/paired`, release to 0a14bec. Saved
open improved 11.79× (11.46–12.36, SD 0.36),
owner open 9.88× and the whole process 2.91×
(2.61–3.38, SD 0.32). CPU fell from 17.77 to
5.50 seconds, observed peak from 417 to 256 MiB.
The last fifth of write latencies at p95 fell
from 7.87 to 3.04 ms. Loop p99 fell from 4.67
to 1.89 ms. Heap with live snapshots went from
33.89 to 32.85 MiB.

`jl-root/paired`, 7.19× on saved open and
2.75× through exit (2.35–3.07, SD 0.27). CPU
13.08 to 5.06 seconds, peak 483 to 337 MiB,
loop p99 7.23 to 2.21 ms. All six wins on
each of these elapsed times in both workloads.
No active resources remained at first close.
The disk receipts and restored projections matched.

On smaller teams the savings mostly predate this
change. In `jl-large` two quick batches of 1,024
wrote in 240 / 205 / 204 ms. In `jl-ordinary`,
48 batches of eight took 164 / 150 / 152.
`jl-48repeat` reversed the order and repeated
12 times, 157 / 160 / 152. Peak RSS was about
2 MiB higher than release in the first set of
48 and in the 128-worker test. At 128 workers
the input p99 regression occurred in all 12
pairs. Those writes fit below the existing
256-row threshold for yielding between admission
steps.

#### Bound reads as well as writes

`lab/p4-jra.sh` compares page directories,
ID lists and iteration strategies. In two
rotations, adding 16,384 workers one at a time
in memory took 1,323–1,363 ms across seven
versions. At 16,384 follow-ups, 1,002–1,057 ms.
No clear reason for a separate path to fill
a flat array. In `jra-width-128` the mixed
4,096-worker test checks the order of the
first reservation after changing capacity,
releasing the root, dropping effects, cancelling
out of order and settling. All seven agreed.
See the Fleet tests for the failed Down key
expectation in `jra-draw-keys`.

One readiness question can get much more
expensive with pages. When almost all of a
queue of 65,537 assignments fit, `jra-good`
walked over 500 pages every time someone asked
about one eligible assignment. `lab/p4-kda.sh`
tests several remedies on Node 26.14. This
synthetic projection contains the initial row
and 65,536 more. Dense keeps them all eligible.
Sparse makes six out of seven depend on the
first. Check every answer. Single trials, ms.

| Implementation | All but one fit | Four fit | Changing capacity | Sparse, all but one eligible row fit |
| --- | ---: | ---: | ---: | ---: |
| Release | 66.75 | 64.58 | 408 | 10.37 |
| Walk pages | 754 | 26.91 | 403 | 111 |
| Flatten | 33.82 | 30.49 | 405 | 6.63 |
| Take prefix | 26.31 | 30.76 | 883 | 7.59 |
| Remember one boundary | 24.83 | 24.92 | 406 | 5.85 |

For fixed limits, three passes over eligible
rows. For changing capacity, 2,048 capacity
commands with one question per command. The
latter includes reducing each immutable
revision. Retain only the last boundary for
the exact set of eligible assignments. A changed
set has a new identity. The first page needs
no cache. Imported snapshots with duplicate
sequence numbers need the key's exact position,
since two different rows can have the same
number but a different answer.

### Taking one parent branch into a fresh Pi session

Measure parent capture, inheritance and actual SDK import
separately. `lab/p4-parent-first.sh` builds a file,
opens it with Pi 1.5.0, then calls `parentBranchArtifact`,
`freezeConversationSeed` and `initializeConversationSeed`.
`ig-parent.mjs` checks the complete parent content against
an independent digest calculated during setup. It checks the
selected branch, tool calls and results, redaction, omissions,
child identities and continuation. Children get separate
managers and files. No provider runs. `ig-check-*` repeats
the parent and freeze steps. `ig-track-*` records CPU
profiles. See each report for fixture, SDK loading, post-run
checks and the next append outside the three steps.

One profile per case. Node 26.14, Btrfs. Milliseconds.
Each pair in the last column gives the p99 delay of
independent input lines sent every 2 ms during the three
stages, v0.2.2 / 87cf329. The event loop monitor can
miss the entire first synchronous turn of a stage.

| Fixture | Parent | Freeze | Import | Input p99 by stage |
| --- | ---: | ---: | ---: | --- |
| 4,096 entries with tools, four children | 159 / 176 | 77 / 84 | 167 / 195 | 51 / 56, 65 / 74, 50 / 54 |
| 4,096 long entries, one child | 223 / 266 | 335 / 197 | 146 / 126 | 136 / 107, 183 / 156, 134 / 113 |
| 100k, child takes three entries | 2,263 / 2,984 | 727 / 677 | 4 / 4 | 991 / 936, 597 / 524, 2.57 / 2.15 |
| 100k, child takes all | 1,993 / 2,661 | 1,388 / 1,169 | 1,435 / 1,357 | 956 / 954, 1,138 / 1,064, 1,416 / 1,334 |

For the last row, `ig-track-straight-100000-1`,
87cf329 spent 325 ms in GC during parent capture.
In freeze, validation took 195 ms of self time.
The SDK parser took another 140 reading the same
records. The 16,290,571-byte child seed exceeds the
8 MiB staging cutoff. Import spent 692 ms in
`writeFileUtf8` and 126 ms in Pi's persistence
method. The time to get the child's first tool call
would include these costs.

Try to bring input p99 below 100 ms at each step,
ideally 10 ms. Preserve the exact artifact and the
SDK's own projection and session identities. Compare
slicing the existing operations with parsing into the
SDK index as part of validation. Measure the cost of
capturing a stable copy before yielding. Compare the
ordinary Pi append path with a private in-memory
manager, exclusive creation, sync, reopen and a full
record comparison. A smaller stall at the cost of
a large peak with simultaneous children is a reason
to keep the existing cutoff. Recheck malformed and
unpaired tools, injected edits, conflicts, repeated
imports, compaction and mixed versions.

## Large checkouts from capture through patch handoff

Return to the 10,000-file case. Use v0.2.2 as control,
`e517a92` as the starting branch. The earlier descriptor
and large-copy results already belong to the branch. Check
the actual checkout, one worktree worker and an explicit
handoff. Keep the shared checkout as the default.

1. Locate the long waits separately in freeze, repeat
   capture, preparation, setup, preview and handoff. Time
   a cold in-process and a supervised worker too. Keep
   the retained worktree after release, as production does.
2. Compare surgical changes to metadata and serialization
   with a different way of reading, publishing and writing
   many independent files. Aim to halve cold preparation
   while keeping CPU and interaction costs down. Check
   twice-read content, path and file identity, ordinary
   Git object semantics, authority, cancellation and sync
   barriers. Never expose a mutable link to the source.
3. Test a second pressure point. At 16,384 files or
   16 MiB of buffered data across simultaneous patch
   previews, new blobs start spilling to private storage.
   Try a large early asset and enough medium files to
   trigger spill without changing the original fixture.
   Look for at least 2× on large previews without a
   bigger buffer or missing evidence after failed cleanup.
4. For a broader change set, check the cost of verifying
   the repository before each mutation. Compare the
   existing supervised commands with a consolidated
   observation. Keep every conflict and recovery check,
   including those during retry and rollback.

`lab/workspace.sh`, `lab/extract-workspace.py` and
`lab/measure.py` record the unchanged `bench/workspace.ts`
results and the full process family through exit. Git 2.56.1,
Linux Btrfs, Node 26.14 unless specified. Alternating fresh
processes with one compile cache per arm per experiment.
Each real repository starts empty. The OS cache is left
alone, so cold refers to the operation and its artifact
store. The scripts check selected and excluded
data, unchanged source HEAD and indexes, a same-timestamp
edit, independent destinations, retry and rollback.
`ws-check` passed both 256-file cases before the large runs.

Diagnostic copies under `trees/w-old` and `trees/w-control`
add phase markers (`lab/work-fixture.py`), supplemental file
shapes (`lab/work-edits.py`) and a separate worker protocol
(`lab/live-fixture.py`, `lab/live-foot.ts`). The worker script
uses the real runtime, Pi SDK and scripted provider. It
starts from the benchmark's fixture and workload functions,
uses a builder with permission to run setup, one write,
a read, search and list, then a submitted result. The tool
calls, worker and patch checks are separate from the original
no-worker benchmark. The helper close and application close
remain charged in both.

### The unchanged 10,000-file benchmark

`ws-base` has six alternating pairs, dirty, setup, durable.
Times are trial medians in ms, ratios are paired
release / branch, SD across those six ratios.

| Phase | v0.2.2 | Before these experiments | Ratio | Range | SD | Wins |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Freeze | 5,219 | 5,173 | 1.03 | 0.98–1.08 | 0.04 | 4 |
| Repeat freeze | 1,679 | 1,525 | 1.13 | 1.02–1.17 | 0.07 | 6 |
| Prepare, setup included | 4,515 | 4,602 | 1.04 | 0.75–1.23 | 0.18 | 4 |
| Release | 2.0 | 2.0 | 0.97 | 0.87–1.29 | 0.15 | 2 |
| Resume | 325 | 317 | 1.00 | 0.91–1.14 | 0.09 | 3 |
| Both inspections | 3,210 | 2,720 | 1.17 | 1.08–1.21 | 0.05 | 6 |
| Apply | 2,363 | 2,144 | 1.14 | 0.99–1.23 | 0.09 | 5 |
| Retry | 302 | 312 | 1.00 | 0.89–1.10 | 0.07 | 3 |
| Roll back | 393 | 381 | 1.03 | 0.92–1.20 | 0.10 | 5 |
| Through exit | 19,284 | 17,979 | 1.08 | 0.96–1.13 | 0.06 | 5 |
| CPU through exit | 29,765 | 28,549 | 1.04 | 1.01–1.09 | 0.03 | 6 |

Peak process tree 437 → 442 MiB. Up to 108 descriptors, no
observed survivors. The branch already helps repeated capture
and inspection. First freeze and preparation are unresolved.
The larger wins over `4f0109f` predate v0.2.2.

### Where the time goes

`ws-profile` and `ws-profile-old` add a CPU profile and
logical call intervals. Use `lab/ws-report.py` to see the
count, sum and wall time covered by at least one in-flight
operation. This includes queueing. Overlaps across labels
and between JS and I/O rule out adding these times together.
In one branch run, in ms,

- 5,503 to freeze. Publication in 319 groups occupied
  3,542. Stage file syncs covered 1,752, blob directory
  syncs 752 and publication verification 486. Each had
  10,011 calls. Both scans also opened 20k source files,
  ran 40k fstats and over 40k lstats.
- 4,698 to prepare. Materialization took 2,916. Independent
  file syncs covered 1,709 and directory syncs 316.
  Resolving worktree paths 20k times covered 216. Git
  command intervals summed to 932 and four closes to 321.
- A 1 ms event loop monitor showed p99 near 2–3 ms. A
  separate timer saw single gaps of 100, 80, 48, 95, 98
  and 89 in capture, repeat capture, preparation, both
  inspections and application. The CPU profile includes
  `readEntry`, `canonicalJson` and `validateManifest`.
  Addressing only file syncs would leave those gaps.
- `w-many-first` changes 96 files in a 256-file checkout.
  On the branch, 202 supervised rev-parses during application,
  195 during rollback, with separate branch lookups. Git
  calls summed to 4.41 of 5.32 s and 4.58 of 5.34 s. Retry
  used one rev-parse. Every changed path was checked.

`ws-micro` rotates isolated methods inside five fresh
processes. Compare exact historical SHA-256 and canonical
bytes, including symlinks, submodules, optional object IDs,
quotes, Unicode and newlines. For 100k entries, the original
fingerprint took 156 ms wall, 283 CPU. Projecting the typed
keys in canonical order took 53 ms. With 256 entries per
hash update it took 26 ms wall, 27 CPU. Checking elapsed
time between blocks and yielding after 2 ms brought the
largest timer gap from 156 to 4.2 ms. At 10k it was 12.8 →
3.8 ms. Full validation still took 39 ms for 10k and 367 ms
for 100k, before changing the implementation. Explore
fingerprinting alone, incremental validation and avoiding
a second validation of a private snapshot. Reject a faster
encoder that changes one byte, skips a malformed object or
opens a window for caller mutations.

### Actual workers and setup

The first `worker-check` and `worker-local` drivers granted
setup tools without installing the in-process supervisor.
The runtime refused before a provider call. `worker-process`
used the process backend and passed. Preserve those trials
and receipts. `lab/live-host.py` and `lab/live-host.ts` install
the same supervisor as the host. Require a completed worker
with confirmed cleanup, three scripted requests, successful
write, read, grep, ls and submit_result in its saved session,
a matching diff and exact contents after application and
rollback. Check ignored and untracked files, the symlink,
a separate inode, the unrelated edit, HEAD and both indexes.

`wh-check`, `wh-local` and `wh-process` passed on 256 files on
both trees. `wh-local` uses the shared checkout and no setup.
`slow-worker` and `slow-process` cover the dirty 10k worktree.
One diagnostic trial per arm, in ms, with 1 ms scripted token
delay. Compare only within a backend. The process case uses
a loopback server. In-process uses the SDK's faux provider.
Preparation includes materialization and the setup program.
The two request gaps include tools and provider work.

| Stage | In-process v0.2.2 | In-process branch | Process v0.2.2 | Process branch |
| --- | ---: | ---: | ---: | ---: |
| Freeze | 5,637 | 5,723 | 5,737 | 6,038 |
| Prepare | 4,416 | 4,685 | 4,488 | 4,358 |
| Materialize | 2,835 | 3,088 | 2,918 | 2,780 |
| Setup intent to outcome | 309 | 304 | 308 | 298 |
| Command to first request | 10,138 | 10,485 | 11,171 | 11,321 |
| First gap | 26 | 29 | 41 | 41 |
| Second gap | 54 | 41 | 72 | 62 |
| First request to outcome | 117 | 107 | 165 | 156 |
| Cleanup | 4 | 4 | 189 | 194 |
| Outcome to settlement | 19 | 19 | 208 | 215 |
| Command to settlement | 10,273 | 10,611 | 11,543 | 11,692 |
| Settlement to notice | 2.4 | 2.7 | 2.6 | 3.1 |
| Inspection | 1,526 | 1,487 | 1,551 | 1,422 |
| Application | 4,376 | 4,238 | 2,678 | 4,322 |
| Rollback | 416 | 378 | 416 | 421 |
| Through exit | 18,652 | 18,703 | 18,234 | 19,843 |
| Family CPU | 26,545 | 25,571 | 27,471 | 27,137 |
| Peak RSS in MiB | 518 | 510 | 560 | 558 |

The longest waits precede any worker request. The actual
setup command checks access to an included file. Do not
extrapolate that cost to installing dependencies. Up to 109
descriptors, no observed survivors.

### How low can the write cost go?

`lab/ws-atoms.mjs` separates the work to make independent
files from the cost to prove the experiment correct. Each
successful method passed readback, content, mode and inode
checks and edits to three destinations left the sources
unchanged. These flat, private files omit the worktree,
path checks and supervisor. For methods reading and hashing
the original bytes, charge through file and directory sync.
For OS copies, charge destination readback, digest and sync
too. A bulk copy alone would leave work uncharged.

Median work in ms. Three rotations of 2,000 small files on
Btrfs, two each of 1,024 files with 4 KiB padding and 2,000
small files on tmpfs. See `atom-btrfs`, `atom-4k` and
`atom-tmpfs`. The order rotates by four methods per trial.
These are screens only.

| Method | Small | Padded | tmpfs |
| --- | ---: | ---: | ---: |
| File and directory sync per file | 424 | 630 | 70 |
| Directory sync per 32 | 427 | 286 | 46 |
| Directory sync per 64 | 407 | 276 | 50 |
| Barrier between each operation, 32 files | 439 | 296 | 45 |
| Already in memory, still hash | 417 | 279 | 58 |
| Node forced clone | 483 | 363 | Unsupported |
| Ordinary copyFile | 508 | 356 | 64 |
| Recursive cp, auto | 651 | 373 | 89 |
| Recursive cp, forced clone | 496 | 363 | Unsupported |

The 630 ms point averages 976 and 284 ms. Grouping directory
syncs saved CPU on the small case (509 → 429 ms) without
a clear wall win. With barriers every 32 small files, groups
spent 311 ms syncing files and 50 syncing directories, 13
reading, 38 opening, 15 writing and 12 closing. Per-group
times summed before taking medians. At this rate 10k file
syncs alone would cost about 1.56 s. On tmpfs the same 2,000
file syncs took 7 ms. These timings depend on the storage
and execution model. The forced copy succeeded on
Btrfs. No claim about how many physical extents were shared.
Do not replace the portable small-file path with shell copies
or change the large-file threshold on these results.

### Manifest, snapshot and patch experiments

Record these screens separately. All use private copies of
the source. Keep the original protocol and controls available
for release comparisons once a candidate is ready.

#### Manifest processing

`lab/manifest-proto.py` first changes only the SHA-256 input
construction, then the complete canonical encoding, then
where the event loop can run. `table-equal` compares both
successful output and rejection details for 188 checks with
`lab/m-validate.mjs`. All eight arms agree, including v0.2.2,
`e517a92`, 255/256/257-entry boundaries, control characters,
UTF-16 surrogates, submodules, empty and absent fields,
duplicate keys, extra keys and unsafe or aliased paths.
`table-initial` checks exact bytes and parsed values for
1k, 10k, 10k with Unicode and 100k. One sample per arm.

| Variant | Read + encode 10k | Largest gap | Read + encode 100k | Largest gap | 100k CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 65 | 65 | 689 | 690 | 1,160 |
| Fingerprint alone | 50 | 50 | 536 | 537 | 792 |
| Ordered encoding and cheaper parent checks | 43 | 44 | 358 | 359 | 464 |
| Yield between blocks | 42 | 26 | 358 | 216 | 455 |
| Also split schema validation | 43 | 12 | 354 | 84 | 408 |
| Also freeze checked objects | 42 | 11 | 367 | 80 | 409 |
| Also fingerprint each observation once | 43 | 12 | 364 | 79 | 411 |

`table-curve` runs each on 1,000 dirty files. `table-wide`
runs four choices twice with 10,000 files, setup and the
durable store. Median maximum gaps in ms across both trials.

| Variant | Freeze | Repeat | Prepare | Preview | Next | Apply | Through exit | CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control | 88 | 79 | 47 | 94 | 102 | 94 | 18,514 | 28,673 |
| Fingerprint | 60 | 50 | 33 | 50 | 55 | 54 | 18,959 | 28,159 |
| Split schema | 21 | 18 | 20 | 19 | 21 | 13 | 19,084 | 28,243 |
| Once | 13 | 7 | 12 | 19 | 20 | 13 | 17,559 | 27,956 |

The last two columns are whole process measurements. Every
arm peaked at 108 descriptors and finished without observed
survivors. Variability is high. Split schema alone took 4.85
and 6.74 seconds for the first capture. Aim to sustain the
smaller gaps in repeated comparisons, keep throughput and
avoid needing a cache of trusted mutable objects. Try
incremental decoding too. The 84 ms gap at 100k is still
large for interactive use.

`lab/m-segment.py` and `window-eq` add four decoders. All
matched the 188 checks. `window-trial` rotates twice with
10k, 10k wide and 100k. At 100k the read and encode together
took the following times. The last column is the change in
live and uncollected heap during that step.

| Variant | ms | CPU ms | Longest timer gap ms | Heap MiB |
| --- | ---: | ---: | ---: | ---: |
| Control | 755 | 1,339 | 755 | 230 |
| Once | 361 | 407 | 81 | 111 |
| Split typical JSON every 64 KiB | 321 | 356 | 30 | 100 |
| 16 KiB | 329 | 366 | 31 | 98 |
| 64 KiB, assemble encoded buffers | 301 | 334 | 13 | 37 |
| Also duplicate the entry schema by hand | 254 | 283 | 13 | 50 |

Reject the duplicate schema. Try the buffer variant on full
workloads. Only split canonical-looking JSON, never text
inside a quoted string. Check each part against the original
strict schema and fall back to the existing whole parser on
an uncertain boundary, bad record or different layout. Add
malformed and mutation cases at the actual split points.

#### Can verified manifests stay responsive during handoff?

`lab/mg-gen.py` reuses the journal's bounded array
decoder, validates entries in groups, checks every path
and computes the same canonical fingerprint directly
from typed fields. Only the reader's private deep-frozen
objects qualify for reuse. Check identity in a weak set.
Never infer trust from a frozen caller input.

All ten arms matched the 188 checks in `mg-equal`.
In two rotations of `mg-table`, a verified read and
encode at 100k entries took 766 → 305 ms, CPU 1,298 →
336 ms and worst gap 766 → 9.7 ms. Growth in live and
uncollected heap during that call went from 122 → 50
MiB. Observed GC time 155 → 13 ms. Filling the final
buffer in steps took 309 ms with a 10 ms gap. Using
JSON.stringify with a list of keys took 381 ms. Keep
the original schema and small direct field projection.

`mg-screen` uses 3,000 dirty files. `mg-big` rotates
four variants twice on 10k with setup and durability.
Medians of maximum gaps on a 2 ms timer in ms.

| Variant | Freeze | Repeat | Prepare | Preview | Next | Apply | Through exit | CPU | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier branch `mg-base` | 96 | 86 | 46 | 95 | 91 | 95 | 18,747 | 29,308 | 462 |
| Always revalidate | 29 | 22 | 25 | 25 | 28 | 20 | 18,771 | 29,939 | 415 |
| Trust private checked objects | 15 | 8 | 6 | 21 | 24 | 11 | 18,367 | 28,974 | 402 |
| Also fill the final buffer in steps | 14 | 7 | 5 | 19 | 22 | 10 | 19,451 | 28,895 | 398 |

With private checked objects, repeat freeze improved
from 1,650 to 1,387 ms and apply from 2,397 to 2,081.
First freeze took 5,153 → 5,204 ms and preparation
4,394 → 4,895. Retest. None of these variants removes
the cost of materialization or durability.

#### Verified manifest reader against the release

`lab/mg-ready.py` combines the candidate with the Git changes.
`trees/m-final` has the formatted implementation. Pass private
copies of artifact references across ports. Check cancellation
again before publishing an encoded manifest or recording
provisioning activity after reading one. Validate every entry,
including the last group and every external object. Recompute
the fingerprint on every file read. Application snapshots
retain their own path, tree and blob checks.

`logs/manifest-slices-*` passed the repository check, 440
focused cases, API, reference, docs and installed scripted
Pi smoke. Fifteen targeted tests passed per Node version.
`mg-check-<version>` matched all 188 cases with the release.
`lab/mg-fuzz.mjs` also compares with the release in the
same process, including the location of schema errors.
`mg-fuzz0` and `mg-mut-<version>` agreed on 865 outcomes
each, with 70 accepted, 514 syntax errors, 187 schema
errors and 94 domain errors. Both sets matched across
Node 22.19, 24.19 and 26.14.

`mg-curve` runs `lab/m-ready.mjs` in six alternating
pairs on Node 26.14. The read starts from supplied bytes.
Check the decoded document and exact encoded bytes in
each cell. Combined read and encode, in ms.

| Entries | Release | Branch | Paired ratio | Range | SD | CPU | Largest gap |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| 256 | 2.56 | 1.93 | 1.32 | 1.21–1.78 | 0.214 | 3.34 → 2.72 | 2.62 → 1.99 |
| 1,000 | 7.46 | 4.84 | 1.64 | 1.34–1.85 | 0.206 | 9.26 → 4.90 | 7.55 → 1.69 |
| 10,000 | 64.1 | 41.1 | 1.54 | 1.50–1.78 | 0.108 | 87.5 → 54.1 | 64.3 → 1.81 |
| 10,000 wide | 69.4 | 41.4 | 1.67 | 1.44–1.78 | 0.131 | 79.3 → 43.4 | 69.6 → 2.41 |
| 100,000 | 722 | 312 | 2.26 | 2.23–2.38 | 0.062 | 1,373 → 353 | 722 → 10.2 |

At 100k the largest timer gap improved 68.43× (63.17–74.05,
SD 4.05), but p99 on the loop monitor went 1.02 → 2.86 ms.
The release often missed the entire call between samples.
Growth in uncollected and live heap went 300 → 51 MiB,
observed GC 122 → 14 ms. Given an arbitrary mutable
object instead of a file, the initial defensive validation
still runs synchronously, 415 → 224 ms at 100k. It must
finish copying before the caller can mutate the input.

All sizes and independent checks through exit took
3,696 → 2,486 ms, 1.49× (1.41–1.55, SD 0.051), CPU
5,952 → 3,444 ms, peak RSS 643 → 465 MiB. Peak descriptors
21, no observed survivors.

#### What changes in a dirty 10k checkout?

`mg-real` repeats the metered durable run with setup in
six rotations. `release` uses the engine from v0.2.2.
`v-proof` reverses only the manifest changes in this
comparison. The last column uses matched release and
full branch pairs, giving the median ratio, range, SD
and number of wins. Times in ms. During the second
release process a small separate set of seven module
checks overlapped for about 1.6 s. Keep that pair and
repeat the full comparison after materialization.

| Worst gap on a 2 ms timer | Release | Without | With | Paired ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- |
| First freeze | 99.63 | 96.76 | 9.38 | 11.16 (5.54–13.12, 2.613) 6 |
| Second | 82.99 | 83.59 | 9.77 | 9.00 (5.67–10.90, 2.493) 6 |
| Prepare | 45.73 | 47.59 | 5.60 | 8.04 (7.09–9.64, 0.844) 6 |
| Preview | 100.01 | 96.48 | 18.66 | 5.28 (4.96–6.57, 0.707) 6 |
| Changed preview | 98.27 | 94.30 | 18.95 | 5.17 (4.63–6.65, 0.692) 6 |
| Apply | 96.16 | 94.59 | 9.61 | 9.73 (6.16–10.92, 2.024) 6 |

The corresponding ratios against `v-proof` were 10.62,
8.54, 8.48, 5.38, 4.80 and 9.61, winning all six in
each case. The p99 loop monitor changed less. First
freeze 2.09 → 1.94, second 3.63 → 2.75, prepare 1.88
→ 1.85, preview 3.72 → 2.44, apply 3.75 → 2.75. The
maximum gaps for resume, retry and rollback stayed near
4–5 ms. These probes measure loop availability. They
say nothing about when a terminal displays a frame.

| Elapsed or resource | Release | Without | With | Paired ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- |
| First freeze | 5,363 | 5,233 | 5,082 | 1.06 (0.97–1.54, 0.208) 5 |
| Second | 1,713 | 1,564 | 1,510 | 1.15 (1.05–1.27, 0.097) 6 |
| Prepare | 4,616 | 4,668 | 4,965 | 0.90 (0.85–1.47, 0.238) 1 |
| Resume | 327 | 326 | 344 | 0.94 (0.87–1.15, 0.100) 1 |
| Both inspections | 3,206 | 2,806 | 2,914 | 1.08 (1.01–1.23, 0.087) 6 |
| Apply | 2,367 | 2,195 | 2,399 | 1.01 (0.77–1.20, 0.187) 3 |
| Retry | 308 | 293 | 316 | 0.98 (0.83–1.02, 0.071) 1 |
| Rollback | 397 | 362 | 372 | 1.07 (0.88–1.22, 0.140) 3 |
| Through exit | 19,817 | 18,477 | 19,310 | 1.00 (0.97–1.20, 0.094) 3 |
| CPU | 30,613 | 29,441 | 28,590 | 1.08 (1.03–1.10, 0.023) 6 |
| Peak tree MiB | 443 | 434 | 408 | 1.08 (0.97–1.12, 0.059) 5 |

Peak descriptors 111 → 108. No observed survivors.
The preparation regression deserves a closer look.
Against the reversal, preparation and elapsed time
each lost five pairs. Keep the responsiveness gain.
No claim for overall time on this fixture.

#### Repository identity on repeated file changes

`lab/g-checkout.py`, `lab/g-test.mjs`, `g-sha` and `g-other`
compare fresh Git replies with separate queries. Cover SHA-1,
SHA-256, a separate Git directory and reftable. Try detached
and unborn HEADs, a literal HEAD filename, linked checkouts
including a line break, changed index, branch aliases and
nested symbolic refs. `git rev-parse` can return the object
and full name in one call. It answered incorrectly in 16
of 110 cases. A competing ref named HEAD can resolve to an
object even though the checked-out branch has no commit.
Even forcing ambiguity warnings failed those cases. Reject
both versions. A guard requiring agreement with the literal
HEAD file, falling back to symbolic-ref on uncertain input,
matched all cases in this screen.

`g-speed` uses 96 changes on 256 files, including an unrelated
local edit, with all destination checks still in place. Two
rotations, control, unsafe joined command and guarded recheck.
Application, retry and rollback together took 10,488 / 5,671 /
6,110 ms. Through exit 15,144 / 9,611 / 10,365, family CPU
13,080 / 9,932 / 10,250. Each ran 202 rev-parses in application
and 195 during rollback. The saving comes from fewer separate
symbolic-ref commands and their supervision records. Require
the same conflict detection after an index change and a branch
change to the same commit. Check ambiguous names in other
namespaces and the cost with many packed refs too.

`g-alias` extends this to 177 repository observations. See
`lab/g-refs.mjs` and `lab/git-glob.py`. The unguarded command
missed 36. The literal file check and two attempts to list
colliding refs matched them all. Median of five consecutive
checks per size in one host, in ms.

| Refs packed | Release | Direct file check | Separate globs | Full path globs |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 18.74 | 9.36 | 9.28 | 9.29 |
| 1,000 | 18.76 | 9.56 | 9.33 | 9.78 |
| 10,000 | 19.94 | 9.51 | 11.17 | 13.67 |
| 100,000 | 18.58 | 9.39 | 27.41 | 50.93 |

Reject both scans. Restrict the direct file check to the
ordinary files backend, a fresh Git reply for the expected
commit and full name, and a bounded read of an unchanged
regular HEAD file. Use Git's separate symbolic-ref lookup
for other layouts, chains and unfamiliar output. Never
reuse the index digest or skip checking the operation lock.

#### Guarded repository checks in application and rollback

`ref-proof-{22.19.0,24.19.0,26.14.0}` rerun both v0.2.2 and
`g-ready` through all 177 observations. The digest matched.
Across this set of deliberately awkward layouts the fallback
raised the total command count 394 → 453. Reuse the freshly
returned commit when the fields are unambiguous, even if Git
still needs to determine the branch. Check the raw HEAD
file only on a clean match with the expected Git commit and
branch in the files layout. `edge-*` repeats all three
versions on this shorter implementation, `g-compact`. Same
digest. Total commands 379.

`git-proof` uses the 96-file change on 256 dirty files.
Six rotations before simplifying the fallback, with the
same measuring hooks for all three builds. Times in ms.

| Stage | Release | Starting branch | Guarded | Release / guarded | Range | SD | Wins |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| Apply | 4,512 | 4,645 | 3,025 | 1.58 | 1.38–2.28 | 0.32 | 6 |
| Retry | 321 | 335 | 331 | 0.97 | 0.93–1.02 | 0.04 | 2 |
| Roll back | 4,104 | 4,071 | 2,643 | 1.56 | 1.47–1.65 | 0.09 | 6 |
| Three stages | 8,955 | 9,171 | 6,003 | 1.54 | 1.40–1.87 | 0.16 | 6 |
| Through exit | 13,084 | 13,364 | 10,236 | 1.31 | 1.23–1.58 | 0.13 | 6 |
| CPU | 12,505 | 12,482 | 9,932 | 1.25 | 1.22–1.28 | 0.03 | 6 |

Peak process tree RSS 327 / 323 / 324 MiB, at most 108
descriptors, no observed survivors. Apply loop p99 1.69 /
1.68 / 1.67 ms. Largest gaps on the 2 ms timer 4.46 / 4.11 /
5.80 ms. This got worse in all six pairs. Check it again
with the compact implementation and the final branch.

`logs/git-loc-*` and `logs/compact-loc-*` passed formatting,
`npm run check`, 247 focused cases, public API, reference
and package checks. Installed native Pi 1.10.0 completed five
scripted assignments and 40 commands on Node 24.19. Five
targeted cases passed on each of the three Node versions.
Tests switch branches at the same commit after syncing a
file, stage an unrelated edit during rollback, then restore
the expected metadata and reconcile. Check malformed replies,
reftable, symbolic chains, an older Git option echo and a
shadowed unborn branch too.

`git-compact`, six new pairs of the same 96-file changes
against `ef2552a`. The comparison uses the compact guard,
including the simpler fallback. Times in ms.

| Stage | v0.2.2 | Branch | Paired | Range | SD | Wins |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Apply | 4,519 | 2,876 | 1.57 | 1.53–1.83 | 0.11 | 6 |
| Retry | 326 | 316 | 1.05 | 0.95–1.16 | 0.08 | 4 |
| Roll back | 4,109 | 2,452 | 1.68 | 1.61–2.11 | 0.19 | 6 |
| Three stages | 8,985 | 5,710 | 1.59 | 1.55–1.75 | 0.09 | 6 |
| Their CPU | 2,188 | 1,703 | 1.28 | 1.24–1.31 | 0.03 | 6 |
| Through exit | 13,005 | 9,729 | 1.35 | 1.30–1.44 | 0.05 | 6 |
| CPU through exit | 12,463 | 9,864 | 1.26 | 1.24–1.29 | 0.02 | 6 |

Apply loop p99 1.66 → 1.69, retry 1.90 → 1.77 and rollback
1.70 → 1.68 ms. Longest timer gaps 4.72 → 4.80, 3.37 →
3.64 and 3.61 → 3.73 ms. Three of six had a smaller maximum
during apply. The larger gaps in the first guard trial did
not reproduce consistently. Peak RSS 330 → 321 MiB, up to
108 descriptors, no observed survivors. No change to how
many times the operation checks its lease and destination.

#### Applying saved snapshots and preparing explicit inputs

`lab/work-snapshot.py` adds capture of the edited worktree,
a second prepared worker using that snapshot as an input,
then application of the saved snapshot, retry, rollback and
inspection of the application journal. It checks both workers,
the source and unrelated changes. This historical path uses
`apply` and `applyInput`. The ordinary benchmark exercises
`applyWorktree`. `sn-check` and `sn-preview` passed with 256
and 3,000 dirty files. One instrumented pair at 3k.

| Stage in ms | Release | Branch |
| --- | ---: | ---: |
| Prepare | 2,831 | 2,562 |
| Capture completed worker | 896 | 822 |
| Prepare with input | 9,035 | 8,762 |
| Apply | 7,337 | 6,120 |
| Retry | 704 | 711 |
| Roll back | 405 | 398 |
| Through exit | 27,638 | 24,977 |
| CPU | 23,644 | 23,200 |

`lab/snap-meter.mjs` shows 5,557 ms inside the two manifest
checks on branch application, 187 ms validating both Git
trees. It flushes more than 3,000 local copies individually
so the journal will outlive the run. Checkout file syncs
covered 1,894 ms, directory syncs 2,220. Retrying reads more
than 12,000 local files again. The input path does the same
work under a separate checkout. Preserve each file and the
independent verification against Git. Test batches of 32
files and 8 MiB at each point, reverse each part, and compare
with a design keeping reads from the originating run serial.
Aim for 3× on saved application and less time to get the next
worker ready. Check missing and corrupt content, failure in
the middle, cancellation and post-recovery rollback.

`lab/snap-proto.py` compares bounded groups of 32 files
and 8 MiB in `sn-multi`. Two rotations, 2,000 dirty files.
Grouping reads while retaining the manifest contents saves
much more than grouping the later verification alone.

| Grouping | Prepare with input | Apply | Retry | Through exit | CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 6,811 | 4,343 | 571 | 19,053 | 17,510 |
| Manifest only | 3,369 | 1,192 | 515 | 12,403 | 16,070 |
| Tree only | 6,271 | 4,507 | 506 | 18,672 | 17,817 |
| Both | 3,316 | 1,171 | 455 | 12,287 | 15,875 |

The manifest-only trial cut process write accounting during
application from 303 and 349 MiB to 59 and 60 MiB. Grouping
allows independent syncs to overlap. The earlier design also
calls custom artifact readers concurrently. Those readers
might reuse storage or depend on invocation order.

`lab/snap-safe.py` and `sn-group` keep calls into the source
in order and take private copies. One rotation with 3,000
files. Prepare with input and apply in ms, concurrent
3,811 / 1,539, ordered 3,943 / 1,506, ordered with direct
field comparison 3,863 / 1,591, 64 files 3,852 / 1,419.
Keep the smaller groups and test failures within them.
Inspect historical journals separately. The retained state
checks can dominate a later application even with one file
in the next change.

#### Fewer changes to retain a snapshot

`lab/app-simple.py` varies which operations overlap.
`snap-slim` runs two rotations on 2,000 dirty files. Times
in ms. Compare the first row with `sn-group` within the
fixture size of each trial.

| Variant | Prepare with input | Apply | Retry | Through exit | CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ordered copies, group both passes | 3,496 | 1,299 | 444 | 12,646 | 16,633 |
| Just group independent writes | 3,376 | 1,294 | 574 | 13,199 | 16,268 |
| Also overlap checkout reads | 3,540 | 1,472 | 517 | 13,209 | 16,293 |
| Start writes as soon as possible | 4,349 | 1,811 | 558 | 14,864 | 17,140 |
| Parallel local reads and tree pass | 4,434 | 1,525 | 487 | 14,193 | 16,393 |

Keep only grouped writes. Read the source serially and
copy before checking the digest and size. Validate every
occurrence, including a repeated digest with a different
declared size. Finish writes for the verified prefix after
a failed read. Group at most 32 files or 8 MiB and let a
single oversized file proceed alone. Recheck tree contents
independently at the later boundary. Follow up on retry.

`journal-adv`, `sr-adv` and `lab/app-adv.mjs` run 14 cases
including mutable references, a shared buffer, existing
corruption, absence, a conflicting publisher, bad sizes and
sync and link failures. The candidate never had two source
reads running. It had up to 32 writes, two for 3 MiB files.
An abort on read four stopped before read five and kept
all four files. No late callbacks observed. A failed sync
in the first group still left 31 complete files and staged
evidence, without requesting the next group.

`logs/retain-app-*` passed `npm run check`, 252 focused
cases, public API and reference checks and an installed
package with scripted native Pi. The five new tests also
passed individually on Node 22.19, 24.19 and 26.14. They
include a blocked sibling during a failed sync and recovery
and rollback after deleting the original run artifacts.

#### Snapshot handoff against the release

`snapshot-proof` compares v0.2.2 and `d2e8c70`, six
alternating fresh pairs, 3,000 dirty files with setup.
The second worktree consumes the first one's saved
snapshot. These timings cover the real checkout layer and
a scripted change, without a provider. Time in ms.

| Stage | Release | Branch | Paired | Range | SD | Wins |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Prepare with input | 8,545 | 4,156 | 2.04 | 1.42–2.12 | 0.28 | 6 |
| Apply saved result | 6,099 | 1,777 | 3.39 | 2.64–3.79 | 0.48 | 6 |
| Retry | 656 | 663 | 1.01 | 0.93–1.03 | 0.04 | 3 |
| Roll back | 379 | 349 | 1.11 | 0.98–1.15 | 0.07 | 5 |
| Apply through rollback | 7,129 | 2,789 | 2.54 | 2.15–2.75 | 0.26 | 6 |
| Their CPU | 3,446 | 2,376 | 1.42 | 1.36–1.50 | 0.05 | 6 |
| Through exit | 24,071 | 15,514 | 1.54 | 1.30–1.63 | 0.13 | 6 |
| CPU through exit | 22,603 | 20,409 | 1.11 | 1.08–1.15 | 0.03 | 6 |

Peak RSS 391 → 393 MiB, up to 108 descriptors, no observed
survivors. Preparation with input had loop p99 1.80 → 1.79,
largest gap 15.71 → 13.85. Apply p99 1.77 → 1.82, largest
gap 7.51 → 8.76. Retry p99 3.11 → 3.52, largest gap
10.01 → 10.80. Rollback p99 1.64 → 1.70, largest gap
3.31 → 4.27, higher in all six pairs. The group reduces
new copies. Retry still has to prove the whole snapshot.

#### Repeated reads of application history

`lab/app-history.mjs` performs a real one-file application
and rollback. It repeats that pair in a synthetic journal,
with distinct operation and lease operation IDs and matching
cursors. Vary the number of changed paths and distinct
retained blobs. Assert that inspection returns the full
canonical contents, leaves the file untouched and releases
the checkout. These results isolate reading the journal.
They exclude the cost of generating the synthetic history.
The through-exit measurements include generating and checking
it. Do not read them as the cost of executing all those
operations.

`lab/app-variants.py` and `journal-preview` first failed to
load the grouped reader due to a duplicate import. Keep
the failed tree as `app-group-import-error`. The corrected
`lab/app-repair.py` and `journal-basics` compare tampered
sizes, bytes, rollback IDs, authority, cursors and paths.
Grouping all blob checks after the structural checks changed
the reported failure for a size mismatch. Reject that order.

`journal-comparison`, two rotations, Node 26.14. Each row
shows the time in ms to return an independent inspection.

| Operations × changed paths × distinct blobs | Starting branch | Check once | Also index, omit clone | Also yield | Group after structure |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,024 × 1 × 2 | 119 | 64 | 47 | 50 | 49 |
| 512 × 8 × 8 | 284 | 56 | 39 | 41 | 40 |
| 128 × 1 × 2 at 256 KiB | 93 | 7 | 5 | 6 | 4 |
| 1,024 × 1 × 1,024 | 109 | 67 | 54 | 52 | 35 |
| 4,096 × 1 × 2 | 458 | 213 | 138 | 131 | 131 |

For 4,096 operations the first change alone reduced process
read calls from 16,432 to 54, but increased the largest
timer gap from 76 to 135 ms. The duplicate reads had also
given the event loop opportunities to run. Indexing removes
the linear search on each rollback. Every inspection owns
a fresh parse, so a second deep copy would repeat that work.
Even after yielding in the verification loop, parsing the
large document in one call still costs 74 ms.

#### Does the savings survive another apply and rollback?

`lab/app-write.mjs` adds a fresh one-file apply, an identical
retry and rollback after each history. It checks status,
revision, checkout contents, unchanged historical prefix and
canonical bytes after each call. The combined time excludes
the fixture, earlier inspection and assertions. One more
reader alone would miss the cost of publishing both intent
and outcome.

`lab/app-doc.py` and `app-writers`, two rotations after 4,096
operations. Wall times in ms. Read and publish are exclusive
of each other but included in the three calls.

| Variant | Three calls | Read | Publish | Worst timer gap |
| --- | ---: | ---: | ---: | ---: |
| Release | 1,959 | 1,177 | 541 | 134 |
| Index and check repeated blobs once | 1,158 | 380 | 560 | 139 |
| Also split decoding | 1,171 | 387 | 580 | 145 |
| Also split encoding | 1,014 | 377 | 410 | 8 |
| Also keep encoded history in a WeakMap | 850 | 389 | 238 | 9 |
| Also reorder keys before stringify | 801 | 383 | 200 | 8 |

Do not keep the map. Even a weak key could keep unrelated
entries alive, and identity alone would allow later reuse
after mutation. Reordering a JavaScript object before
stringify cannot represent the same order for all numeric
keys. The prototype rejected some otherwise valid keys.
Keep the canonical encoder.

`lab/slice-proto.py`, `journal-schedule` and
`journal-latency` test a narrower lifetime. Reuse only
the private prefix from the same locked operation. The active
operation, cursors and revision always go through validation
and encoding. Discard the prefix on return or failure.
Rebuild everything from disk on retry or recovery.

- With 0.5 ms slices, roughly 32 KiB decode blocks and groups
  of eight operations to encode, 850 ms after 4,096 operations.
  Repeating the history work at publication cost 1,034 ms.
  With 2 ms slices and double the block sizes, 848 ms.
- For a read of 10k operations those settings gave p99
  2.5 vs 4.4 ms, largest gap 8.2 vs 10.7. Yielding after
  every block took 321 vs 311 ms with no clear p99 benefit.
  Halving the short settings again took 324 ms with p99 2.2.

#### Read, publish and interrupt the first implementation

`j-direct` adds reference checks for the prefix. The
decoder accepts a split only when the surrounding document
with an empty array matches the canonical header. Decode
successive groups as complete JSON arrays under the existing
row schema. Use the whole parser on older formats or
uncertainty. File replacement and synchronization are
unchanged.

`app-replay` and `app-republish`, six rotations each
against the release. Node 26.14, Btrfs. The last two
columns show the paired median speedup and range, then
the standard deviation of paired ratios. All timing rows
won six pairs.

| Operation | Wall ms | CPU ms | Largest gap ms | Ratio | SD |
| --- | ---: | ---: | ---: | ---: | ---: |
| Read 128, two 256 KiB blobs | 94.5 → 5.8 | 128 → 6 | 2.51 → 1.62 | 16.52 (14.17–18.71) | 1.51 |
| Read 1,024, 1,024 blobs | 111 → 56 | 130 → 66 | 15.3 → 2.3 | 1.99 (1.91–2.18) | 0.10 |
| Read 10k, two small blobs | 1,229 → 316 | 1,391 → 401 | 179 → 8.2 | 3.84 (3.78–4.05) | 0.11 |
| Apply through rollback, 512 × 8 paths | 1,084 → 324 | 1,233 → 315 | 33.9 → 5.3 | 3.35 (3.13–3.49) | 0.15 |
| Same, 256 × 1, two 256 KiB blobs | 809 → 182 | 890 → 138 | 9.8 → 5.1 | 4.36 (4.30–4.46) | 0.14 |
| Same, 4,096 × 1, two small blobs | 1,975 → 789 | 2,390 → 804 | 137 → 6.8 | 2.50 (2.12–2.54) | 0.16 |

For the first row the process read 67,419,322 → 832,895
bytes including file metadata and helper traffic. At 10k
the timer p99 **rose** in all six pairs, 1.79 → 2.82 ms.
The old reader spent much more time waiting for small reads.
An occasional long pause can fall above p99.

Full process families through exit, including fixtures,
checks and all shapes in each run.

| Driver | Wall ms | CPU ms | Peak MiB | Speedup (range, SD) |
| --- | ---: | ---: | ---: | ---: |
| Read | 3,934 → 2,196 | 5,347 → 3,321 | 527 → 495 | 1.78 (1.75–1.84, 0.04) |
| Apply | 6,455 → 3,148 | 8,645 → 4,207 | 411 → 356 | 2.04 (1.98–2.10, 0.04) |

At most 32 observed descriptors, no observed survivors.
`app-regression`, `app-replay` and `app-republish` agreed
within each fixture including failures. The middle arm in
the latter tests the preceding snapshot changes without
this journal work. On the 4,096 case its largest gap was
138 ms. It took 6,269 ms through exit.

`logs/j-actual-*` records the check, 343 focused tests,
API, reference, installed package and documentation checks,
and six targeted cases on each Node. They include interruption
before and after replacement. `lab/j-fuzz.mjs` compares
the decoder and two publications to the release schema,
parser and canonical encoding. Each of `j-fuzz-22.19.0`,
`j-fuzz-24.19.0` and `j-fuzz-26.14.0` agreed on all
361 cases, including 93 valid, 76 schema failures and 192
syntax errors. The probes vary alias keys, UTF-8, escaped
delimiters, historical defaults, truncation and damage near
each split.

#### The remaining stall at 100,000 operations

`lab/app-scale.mjs` generates 1k, 10k and 100k operations
without retaining a second full fixture. It streams a fresh
digest over the returned object outside timing. In
`j-scale-screen`, one pair, 100k took 23.58 → 2.74 s with
a worst timer gap of 1,604 → 64 ms. `lab/j-index.py` and
`index-pilot` test the theory that constructing the ID
index blocks the reader. Two rotations. Constructing the
map directly, inserting in a loop, yielding by time or
checking every 256 rows all left a 59–62 ms worst gap
and 2.68–2.72 s elapsed. Look elsewhere.

`lab/jg-comp.py`, `comp-probe` and `comp-write` isolate
repeated validation and serialization. Two rotations on
10k operations gave 310 ms to read, 292 after using the
lease already validated in each operation, 275 after
comparing reversed file changes directly, 242 after
removing unused digest computations for equality tests,
231 with deep comparison and a canonical fallback, 228
with stringify and the same fallback. At 4,096 operations,
the last two took 679 ms from apply through rollback vs
772 for the sliced index alone. All returned the same
results and failures. Verify negative zero, changed order
and every field of both directions before acceptance.

#### A linear scan before the first yield

`lab/j-end.py` and `jend-screen` timed reading bytes,
locating the end of the operations array, decoding and
indexing separately. The forward search for the end alone
blocked for 61.14 ms on a 239 MB document. Searching
backwards through the short suffix took 0.034 ms. The
largest gap fell from 63.8 to 6.5 ms, with the 170 ms read
and 1,389 ms of decoding still charged. Older and malformed
documents still use the full parser if a split is uncertain.

`jend-cost`, two rotations. With the long scan gone, building
the index without a yield now dominated the worst gap. At
100k, inserting in a loop took 1,838 ms to inspect with a
17.5 ms gap. Yielding by elapsed time every 256 operations
took 1,833 ms with a 6.3 ms gap. Halving the block size and
time slice gave 1,859 ms and 6.1. Doubling block size gave
1,807 and 6.2 with p99 2.9 ms. `jend-cases` returned the
same receipts and errors across all five variants, 668–683
ms at 4,096 operations. Keep the 32 KiB block and 0.5 ms
slice. Compare reversed paths and files in place and use
deep comparison with canonical fallback on schema-checked
snapshot, worktree and cursor data. Keep all content hashes, read every
distinct blob and reject any inconsistent size.

#### Final inspection and handoff measurements

`j-proof`, six fresh pairs on Node 26.14 and Btrfs.
`logs/journal-done-*` covers the check, 344 focused tests,
public API, generated reference, installed package and seven
cases per Node including changed reverse paths, content,
permissions, null endpoints, missing entries, cursor
substitution and negative zero. `j-check-22.19.0`,
`j-check-24.19.0`, `j-check-26.14.0` matched all 361
decoding and encoding cases on each runtime.

`j-history-proof` uses the varied shapes above. The rows
marked “handoff” are from `j-small-proof` and include apply,
identical retry and rollback. Medians, ms. The last column
gives paired median speedup, range and SD. All six pairs
finished faster in every row.

| Operation | Wall | CPU | Worst gap | Speedup |
| --- | ---: | ---: | ---: | ---: |
| Inspect 128, two 256 KiB blobs | 95.5 → 4.3 | 119 → 4 | 2.33 → 1.59 | 22.20 (18.57–24.17, 2.01) |
| Inspect 1,024, 1,024 blobs | 107 → 43 | 124 → 51 | 14.47 → 1.95 | 2.58 (2.14–2.67, 0.20) |
| Inspect 4,096, two small blobs | 459 → 94 | 523 → 119 | 77.80 → 2.86 | 4.87 (4.69–5.04, 0.14) |
| Inspect 10k, two small blobs | 1,227 → 225 | 1,401 → 310 | 178.90 → 3.04 | 5.47 (5.21–5.64, 0.18) |
| Handoff 4 × 1 | 161 → 133 | 97 → 81 | 4.55 → 4.64 | 1.22 (1.15–1.34, 0.07) |
| Handoff 32 × 2 | 189 → 138 | 135 → 93 | 4.29 → 4.75 | 1.36 (1.29–1.50, 0.07) |
| Handoff 64 × 1 | 199 → 140 | 147 → 100 | 6.36 → 4.93 | 1.43 (1.39–1.46, 0.02) |
| Handoff 256 × 1, two 256 KiB blobs | 796 → 170 | 974 → 135 | 10.73 → 5.21 | 4.72 (4.36–4.80, 0.17) |
| Handoff 512 × 8 | 1,055 → 276 | 1,153 → 257 | 31.45 → 5.15 | 3.86 (3.63–4.03, 0.15) |
| Handoff 4,096 × 1 | 1,963 → 683 | 2,427 → 702 | 140.51 → 7.00 | 2.89 (2.72–2.98, 0.09) |

`j-scale-proof` generates a separate three-size series
from the original apply and rollback. It avoids an extra
in-memory fixture copy and verifies a fresh digest of the
entire returned history. Again these are operations in a
synthetic **checkout journal**, separate from run revisions.
The fixtures repeat two blobs. More unique blobs cost more
I/O. Reads still scale with history.

| Operations | Wall ms | CPU ms | Timer p99 | Worst gap | Speedup |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1k | 131 → 37 | 191 → 84 | 14.41 → 2.42 | 31.54 → 3.21 | 3.52 (3.36–4.33, 0.37) |
| 10k | 1,289 → 254 | 1,528 → 365 | 2.06 → 2.61 | 225 → 4.03 | 5.08 (4.88–5.32, 0.15) |
| 100k | 22,521 → 1,827 | 24,111 → 2,626 | 1.42 → 2.92 | 1,656 → 6.27 | 12.42 (11.82–12.93, 0.39) |

At 100k, live plus uncollected heap at return was 804 →
347 MiB. After release and collection, 12.85 → 13.33
MiB, higher in all six pairs. RSS at that point was 946
→ 492 MiB. Full process families from start through exit
including fixtures, validation, earlier sizes and cleanup
had at most 32 observed descriptors and no observed
survivors. All receipts, digests and expected rejections
agreed within each series.

| Series | Wall ms | CPU ms | Peak MiB | Speedup |
| --- | ---: | ---: | ---: | ---: |
| Varied reads | 3,879 → 2,047 | 5,295 → 3,187 | 530 → 498 | 1.89 (1.86–1.94, 0.03) |
| Handoff | 7,223 → 3,579 | 9,469 → 4,690 | 401 → 356 | 2.02 (1.97–2.04, 0.03) |
| Three sizes | 27,363 → 5,524 | 29,613 → 6,861 | 1,636 → 729 | 4.96 (4.82–5.17, 0.14) |

#### Input during inspection

`lab/app-pipe.py` builds `lab/app-pipe.mjs`. An independent
process sends numbered, timestamped lines every 2 ms.
Read all lines and check their order. Measure delay to the
host's line handler for sends during inspection, including
delivery after inspection. Include both processes through
exit. These are input timings below the UI layer. No layout,
rendering or terminal output is included.

The 1 ms event loop monitor ticks only when its host can
run. Its p99 rose in every pair at 10k even as hundreds of
ms of blocking disappeared. `j-input10` sent about 485
lines per second on both arms. Six pairs at 10k gave
handler p50 0.05 → 0.33 ms, p95 163 → 1.38, p99 213 →
2.11 and maximum 225 → 2.17. P95 paired speedup ranged
from 94 to 191. Increase the sample. In one pair at 100k
(`j-input100`), p95 969 → 1.88, p99 1,446 → 2.69, worst
1,670 → 13, p50 0.15 → 0.34. There were 1,387 → 0 lines
delayed by 100 ms or more.

The twelve new pairs in `j-input-repeat` confirm the
tradeoff. At 10k the two senders averaged about 485
lines/s while active. The faster reader saw fewer inputs,
median 628 → 131.5. Input p50 0.05 → 0.33 ms and timer
p99 2.29 → 2.84 both rose in all pairs. Handler p95 162.91
→ 1.54 (107.35×, range 84.84–189.53, SD 29.35), p99
215.16 → 2.22 (97.73×, 78.79–134.00, SD 14.62) and max
227.60 → 2.50 all fell in every pair. The tail improvement
is large. Its exact ratio is noisy.

With the sender and receiver running, inspection took
1,300 → 272 ms. Through exit including both sizes and
processes 2,248 → 1,110 ms (2.03×, 1.86–2.16, SD 0.10),
CPU 2,800 → 1,488, peak 345 → 256 MiB, 45 descriptors at
most and no observed survivors. The full handler delay
samples the monitor missed included more than 100 ms
of waiting on the release. These measurements say nothing
about Pi's time to show the next frame.

#### Can a large handoff avoid the last copy?

`lab/app-commit.mjs` uses the same generated checkout
history, then applies a saved change, retries it and rolls
it back. At each step check the complete prior prefix by
digest, canonical new records, cursors, revision, receipt
and checkout bytes. Include independent checks and fixture
creation in the process figures only. The first harness
(`jv-small`) expected a literal backslash and n instead of
the fixture's newline. `lab/app-commit-fixed.py` fixes that
oracle. The reference passed with the corrected harness.
Keep the failure for comparison.

`lab/jv-proto.py`, `jv-corrected` and `jv-choice` compare
one write per block, small concatenations, one large
allocation filled in steps and vector writes of at most
64 buffers at a time. At 10k operations in two rotations,
publishing the two terminal records took 45.5 ms with
the previous branch implementation and 103.1 writing one
block at a time. Vector writes took 22.8. Only 1,397 →
1,381 ms across the three calls. Reversing the extra
schema pass over the private prior operations reduced
this further to 1,155.

Single 100k-operation trial in `jv-full`. Times in ms.

| Design | Three calls | Of which terminal | Worst timer gap | Through exit | CPU through exit | Peak tree MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.2.2 | 76,878 | 7,688 | 3,927 | 79,810 | 96,543 | 2,301 |
| Earlier change `j-proof` | 11,148 | 387 | 112 | 13,969 | 19,858 | 1,231 |
| Cooperative copy | 11,574 | 395 | 36 | 14,393 | 20,587 | 1,082 |
| 1 MiB groups | 11,184 | 375 | 39 | 13,909 | 21,016 | 1,046 |
| Vector writes | 10,755 | 160 | 34 | 13,590 | 18,459 | 1,018 |
| Also skip duplicate parsing | 9,033 | 164 | 32 | 11,834 | 16,465 | 1,050 |

Test the last design. Each operation still rereads and
validates all prior rows and checks retained artifacts.
Only the private output of that reader can supply the
prefix. The active operation, lease, cursors and header
must pass the complete schema before encoding. Never
reuse history across handoffs. Keep the exclusive staged
file, sync, rename and directory sync. Cap groups by
both bytes and count and handle partial writes explicitly.

#### Vector writes at three sizes

`logs/journal-vectors-*` passed 353 focused cases, the
repository check, public API, reference, docs and installed
scripted Pi smoke. The nine targeted cases passed on Node
22.19, 24.19 and 26.14. They include real short writes at
the start of a block and inside it, zero progress, exceptions
after writing part of a vector and interruptions around
sync. Check the original uncommitted bytes or committed
intent on disk and recover through rollback. Each
`jv-check-<version>` agreed with the release parser across
361 cases (103 accepted, 52 schema failures, 206 syntax
failures), including exact canonical output on success.
`lab/jv-fuzz.mjs` joins the returned buffers for comparison.

`jv-range` rotates all three versions six times. Timings
sum the three calls, in ms. The starting size excludes
the new application and rollback. Numbers in the last
column give the effect of this change on top of `j-proof`.

| Prior operations | Release | `j-proof` | `v-proof` | Paired vs release (range, SD) | Paired vs previous (range, SD) |
| ---: | ---: | ---: | ---: | --- | --- |
| 32 | 184 | 139 | 133 | 1.39 (1.33–1.77, 0.165) | 1.04 (1.01–1.06, 0.018) |
| 512 | 411 | 230 | 209 | 1.99 (1.93–2.07, 0.054) | 1.08 (1.06–1.13, 0.026) |
| 10,000 | 4,779 | 1,393 | 1,151 | 4.18 (4.11–4.22, 0.048) | 1.21 (1.16–1.26, 0.040) |

All six won at each size. At 10k, terminal publication took
661 → 41 → 22 ms and the largest timer gap 339 → 13 → 8.6.
At 32 the gap rose from 4.34 to 4.46 ms. All three sizes
together through exit took 6.14 → 2.49 → 2.22 s, CPU
8.10 → 3.26 → 2.79 s and peak tree RSS 468 → 277 → 259 MiB.
Peak descriptors 32, no observed survivors. All 18 sets
of receipts, revisions and freshness matched.

#### Applying after 100,000 checkout operations

`jv-proof` repeats the large synthetic checkout case in
six alternating pairs against v0.2.2. Two small retained
blobs recur throughout the history. The independent prefix
digest and checkout checks passed in each cell. Times in
ms. Paired ratios use the original full calls including
their own verification. Indented rows describe work and
pauses within those calls.

| Measurement | v0.2.2 | `v-proof` | Paired speedup | Range | SD |
| --- | ---: | ---: | ---: | --- | ---: |
| Apply | 29,722 | 3,566 | 8.20 | 7.74–8.51 | 0.263 |
| Retry | 20,947 | 1,942 | 10.75 | 10.58–11.23 | 0.248 |
| Rollback | 28,191 | 3,444 | 8.17 | 7.70–8.48 | 0.277 |
| Three calls | 78,315 | 8,970 | 8.71 | 8.57–9.00 | 0.155 |
| ↳ Journal reads | 61,928 | 5,363 | 11.55 | 11.28–11.90 | 0.217 |
| ↳ Intent publications | 7,971 | 2,997 | 2.65 | 2.58–2.75 | 0.062 |
| ↳ Terminal publications | 7,704 | 167 | 45.82 | 45.13–46.66 | 0.592 |
| ↳ Worst timer gap | 4,033 | 33.2 | 122.16 | 117.61–133.03 | 5.699 |
| Through exit | 81,126 | 11,642 | 6.96 | 6.89–7.10 | 0.091 |
| CPU through exit | 98,831 | 15,871 | 6.16 | 6.09–6.28 | 0.065 |
| Tree peak MiB | 2,298 | 1,037 | 2.21 | 2.17–2.22 | 0.018 |

Every row improved in all six pairs. Gaps of at least 40 ms
on the 2 ms timer fell from nine to zero. As with inspection
alone the 1 ms loop monitor sampled more short delays and
reported worse p99. Apply 1.59 → 3.06 ms, retry 1.57 →
2.90, rollback 1.50 → 2.82. Live plus uncollected heap
immediately after apply grew from 319 to 351 MiB and after
rollback from 319 to 362. Collected heap after all three
calls with the owner still open grew from 12.92 to 13.45
MiB, array buffers 0.26 MiB on both. Peak 32 descriptors
on both, no observed survivors.

Keep vector writes. Try two further alternatives. Compare
canonical encoders on actual journal shapes. Separately,
test whether a digest of the last successful publication
can remove repeated work without keeping a large object
graph. Charge every byte read and hashed to the caller.
Reject any difference in authorization, corruption checks,
canonical output, errors or cleanup.

#### What is left in application journal publication?

`lab/je-scan.mjs`, `lab/je-a.mjs` and `lab/je-order.ts`
time the prefix encoding by itself. Rotate six methods
inside each of six fresh processes. Check the digest of
every complete byte stream against the original, except
for the deliberately unordered control. Use real snapshot
and rollback records. Extend IDs, changes and cursors to
adjust the size, without changing the serializer. The
first column has 6,144 records. The others have 1,536.
Medians from `je-scan`, ms.

| Method | One path | 32 paths | Eight cursors |
| --- | ---: | ---: | ---: |
| Canonical | 76.5 | 128.8 | 43.1 |
| Existing batch encoder | 49.3 | 92.7 | 23.7 |
| Cache key order by first field | 57.6 | 72.5 | 26.7 |
| Cache key strings | 78.6 | 99.1 | 38.1 |
| Project validated fields in order | 17.4 | 41.8 | 8.4 |
| Unordered JSON, invalid control | 13.5 | 34.4 | 7.1 |

`lab/je-proof.py` generated an invalid duplicate import in
`jp-pass` and `jp-jump`. Keep both errors. `lab/je-retry.py`
corrects the harness. `lab/je-shapes.py` adds the projection
and shared batch encoder. An alternative records a digest
and size for the terminal document. Hash all the bytes again
on the next read, including for a retry, before reusing
earlier encoded operation bytes. The shape experiment also
bypasses part of schema validation after a digest match.
It serves as a cost bound only.

`jq-pairs` rotates twice at 512 and 10k operations.
`jq-full` rotates once at 100k. Same apply, retry and
rollback as `jv-proof`. Compare against the branch
immediately before this experiment. Last five columns
use 100k. Time in ms.

| Design | 10k | 100k | Read | Intent | Terminal | CPU | Worst gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Branch | 1,162 | 9,279 | 5,533 | 3,121 | 179 | 13,805 | 33 |
| Hash only | 1,195 | 9,822 | 5,758 | 3,185 | 396 | 14,482 | 36 |
| Reuse bytes | 1,060 | 8,285 | 5,681 | 1,742 | 378 | 11,731 | 39 |
| Skip shape check | 1,001 | 7,826 | 4,023 | 2,974 | 380 | 11,397 | 37 |
| Both | 862 | 6,709 | 4,139 | 1,665 | 384 | 9,594 | 34 |
| Both and generic encoder | 896 | 6,370 | 4,213 | 1,258 | 391 | 9,227 | 34 |
| Generic encoder alone | 1,078 | 8,154 | 5,417 | 2,119 | 171 | 12,423 | 34 |
| Field projection alone | 916 | 6,866 | 5,243 | 1,004 | 167 | 10,150 | 33 |
| Projection and byte reuse | 909 | 7,075 | 5,578 | 624 | 384 | 9,921 | 33 |
| Projection, byte reuse and skip | 788 | 5,782 | 4,219 | 669 | 382 | 8,254 | 35 |

Reject the cache. With the field projection it bought
little at 10k and cost time at 100k. The fastest further
variant would need a new correctness argument to bypass
schema checks. Keep those checks. `lab/jp-dirty.mjs` and
`jq-invalid` compare v0.2.2 with seven variants across
87 checks. These include worktree and snapshot records,
31/32/33 boundaries, reordered and numeric keys, defaults,
broken leases and cursors, altered retained files and a
valid replacement journal of the same size and timestamp.
All eight agreed, digest `93fb7cdcbd90`. The probe includes
serialization cases separate from valid replay histories.

An isolated typecheck of `trees/jq-typed` failed in the
copied instrumented versions of `bench/work-loose.ts` and
`bench/work-metered.ts`. Both attach timing methods to
globalThis in the harness without TypeScript declarations.
`jq-typed-eq` matched all 87 cases. Keep instrumentation
out of the production source and check the actual checkout.

#### Field projection with validation intact

`engine/application/operation-json.ts` uses a type that
requires listing even optional fields. For unfamiliar
cursor keys use the canonical encoder for that whole
group. This avoids numeric key enumeration and assigning
a prototype. Only earlier operations from the private
validated reader use projection. The live tail, legacy
defaults, schema checks, authority comparisons, artifact
reads, intent publication and recovery retain their
existing boundaries. There is no new disk format or
cache between commands.

`logs/record-keys-*` passed the repository check, 353
focused tests, API, reference, docs and installed package
with scripted Pi 1.10.0. Ten targeted journal tests passed
on Node 22.19, 24.19 and 26.14. These include real worktree
and historical snapshot rows in the same journal, unusual
keys, interrupted writes, sync failures and recovery.
`jr-check-<version>` passed 361 parser and encoding checks
each. `jr-uneven-<version>` repeated the 87 checks against
the release on each runtime.

`jr-sizes` rotates v0.2.2, the branch before projection
(`ms-good`) and the candidate (`jr-good`) six times.
Time in ms. The first three rows include apply, retry
and rollback. The last two columns show paired median
ratios, range, SD and wins.

| Case | Release | Before | After | Release / after | Before / after |
| --- | ---: | ---: | ---: | --- | --- |
| 32 | 185 | 133 | 132 | 1.39 (1.36–1.50, 0.054) 6 | 0.99 (0.97–1.04, 0.024) 3 |
| 512 | 415 | 209 | 195 | 2.11 (2.02–2.19, 0.064) 6 | 1.06 (1.05–1.12, 0.028) 6 |
| 10k | 4,703 | 1,136 | 911 | 5.14 (5.01–5.25, 0.086) 6 | 1.25 (1.18–1.29, 0.044) 6 |
| 10k CPU | 6,245 | 1,420 | 1,197 | 5.24 (5.11–5.29, 0.066) 6 | 1.19 (1.16–1.25, 0.033) 6 |
| 10k intent writes | 662 | 291 | 104 | 6.39 (6.08–6.70, 0.262) 6 | 2.79 (2.63–2.98, 0.124) 6 |
| All sizes through exit | 6,063 | 2,214 | 1,991 | 3.05 (2.89–3.08, 0.072) 6 | 1.11 (1.08–1.13, 0.018) 6 |
| All CPU | 7,948 | 2,778 | 2,534 | 3.14 (2.91–3.15, 0.094) 6 | 1.09 (1.08–1.12, 0.014) 6 |
| Peak tree MiB | 474 | 257 | 273 | 1.75 (1.63–1.98, 0.131) 6 | 0.95 (0.93–1.16, 0.090) 2 |

At 10k the maximum timer gap stayed near 8 ms on both
branch versions, down from 334. P99 was mixed. Release
to candidate, apply 4.94 → 4.88, retry 2.40 → 5.16,
rollback 4.54 → 5.86 ms. Array buffers right after
apply went 22.88 → 26.30 → 48.98 MiB, falling back
to 0.26 on all three after collection. Collected heap
13.26 → 13.98 → 14.01 MiB. Peak descriptors 32, no
observed survivors. Recheck memory at the largest size.

#### Does the projection hold up at 100k?

`jr-large` repeats the same six rotations with 100,000
prior checkout operations. All 18 runs agreed on the
three replies, revision numbers and file checks. A
fresh apply, exact retry and rollback read about 713 MB
in total. Time in ms. Both ratios use the last arm as
denominator. Ranges, SD and wins are across matched
trials.

| Metric | Release | Before | After | Release / after | Before / after |
| --- | ---: | ---: | ---: | --- | --- |
| Apply | 27,926 | 3,478 | 2,537 | 11.04 (10.78–11.33, 0.201) 6 | 1.37 (1.36–1.44, 0.033) 6 |
| Exact retry | 19,654 | 1,843 | 1,864 | 10.57 (10.27–11.19, 0.350) 6 | 0.99 (0.96–1.20, 0.088) 2 |
| Rollback | 27,339 | 3,334 | 2,384 | 11.54 (10.30–11.71, 0.537) 6 | 1.39 (1.31–1.43, 0.044) 6 |
| All three | 75,003 | 8,626 | 6,787 | **11.06 (10.84–11.16, 0.127) 6** | 1.27 (1.25–1.37, 0.044) 6 |
| Journal reads | 59,040 | 5,129 | 5,190 | 11.38 (11.13–11.60, 0.166) 6 | 0.99 (0.98–1.10, 0.045) 1 |
| Intent writes | 7,908 | 2,948 | 1,039 | 7.46 (7.26–7.91, 0.270) 6 | 2.83 (2.70–2.89, 0.065) 6 |
| Final writes | 7,536 | 163 | 159 | 47.18 (44.39–49.63, 1.751) 6 | 1.00 (0.94–1.12, 0.065) 3 |
| Maximum timer gap | 3,994 | 32.3 | 31.9 | 125.49 (114.79–132.85, 6.393) 6 | 0.98 (0.98–1.09, 0.048) 2 |
| Through exit | 77,698 | 11,206 | 9,351 | 8.30 (8.12–8.39, 0.111) 6 | 1.20 (1.18–1.28, 0.036) 6 |
| Tree CPU | 93,233 | 15,197 | 12,650 | 7.34 (7.04–7.46, 0.175) 6 | 1.20 (1.15–1.31, 0.053) 6 |
| Peak tree MiB | 2,298 | 1,044 | 1,001 | 2.29 (2.28–2.33, 0.019) 6 | 1.05 (1.03–1.05, 0.007) 6 |

The projection accounts for most of the last reduction
in intent cost. An exact retry writes no intent. Reading
and validating the journal still takes about three
quarters of elapsed time. This fixture uses synthetic
history and a real edit, durable handoff and rollback.

P99 event-loop delay rose in **every** pair against
release. Apply went from 1.43 to 2.99 ms, retry 1.38 to
2.69 and rollback 1.41 to 2.61. The worst stalls fell
sharply. Neither statistic measures a visible frame.
Array buffers just after apply went from 227 to 261 MiB,
then 0.26 on all three after collection. Collected heap
12.94 → 13.49 → 13.62 MiB, RSS 1,609 → 814 → 770.
Peak descriptors 32. No observed survivors.

#### Preview under buffer pressure

`w-spill-first` adds a 16 MiB minus 1 KiB file sorting before
3k small files. The branch used 2,158 and 2,123 ms to inspect
then refresh. The first inspection made 5,961 scratch syncs
covering 938 ms for about 0.1 MiB of payload. Cleanup reached
2,971 concurrent unlink calls. `w-spill-size` pads 10k source
files by about 2.3 KiB. Inspection and refresh took 3,122 and
2,952 ms. These are single trials. Compare reserving the
buffer for small files, referring to verified run bytes on
overflow, and grouping private overflow files. Change the
run store after capture and test a failed cleanup. The
preview must keep independent evidence, even on failure.

`lab/patch-proto.py` adds three variants. Reserve memory for
files up to 256 KiB, refer to run artifacts if their bytes
match, or group up to 32 small spills in one private file.
Store lengths in each file to identify the members if the
process dies. Check the whole file and each requested range
and write the individual artifacts back if cleanup fails.

`spill-guard` interrupts a 180-file preview after capture.
Every arm returned the same diff with the source intact.
When the run artifact went missing, the shared version
failed to show the preview and left only 179 copies on disk
if a stop was unconfirmed. **Reject sharing.** The private
versions kept 180, detected a one-byte change to spill
storage, reported the unconfirmed stop and showed the right
diff again after recovery.

`spill-big` has the nearly 16 MiB file ahead of 3k small
files. `spill-pad` has 10k padded files. Two rotations each.
`spill-count` crosses the separate 16,384 file limit with
20,384 files, one trial. Times in ms, RSS in MiB. Each
inspection column includes the refresh after a second edit.

| Input | Variant | Inspection | Its CPU | Exit | Tree CPU | RSS |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Large first | Control | 3,693 | 4,928 | 12,109 | 17,677 | 433 |
| Large first | Reserve | 1,761 | 1,583 | 9,969 | 14,067 | 419 |
| Large first | Group | 2,114 | 1,870 | 11,642 | 14,802 | 428 |
| Large first | Both | 1,756 | 1,546 | 10,211 | 14,296 | 416 |
| Padded | Control | 4,962 | 6,981 | 21,445 | 32,463 | 457 |
| Padded | Group | 3,463 | 4,235 | 19,444 | 29,643 | 467 |
| Padded | Both | 3,900 | 4,267 | 20,709 | 29,799 | 461 |
| Count | Control | 10,372 | 11,964 | 41,434 | 58,965 | 601 |
| Count | Group | 6,107 | 8,291 | 35,384 | 56,096 | 603 |

No observed survivors, at most 116 descriptors. Stalls in
other phases include a 7.96 s preparation and an 8.03 s
freeze on the padded input. Prefer the simple reservation
if a more compact spill strategy fails to reproduce the
wider wins or risks losing any cleanup evidence.

#### Isolate the cost of spilling previews

`lab/pv-gen.py` extracts each prototype's actual staging
code. `lab/pv-staging.mjs` puts every input, reads it
back and compares bytes. Repeat the first and last two,
mutate copies, check wrong sizes and still read the
original frozen artifact. Time only filling and reading
all items once. The outer time also includes making
the inputs, checks and scratch removal. Two rotations
in `pv-buffer`. These numbers omit Git and the worktree
scans. The text fixture uses 6,144 different 4 KiB
records filled from engine source. The first column
has a 16 MiB minus 1 KiB file followed by 4,095 tiny
ones. The count fixture has 19,456 tiny files. Time
in ms, peak process memory in MiB.

| Approach | Large first | Text | Text CPU | Max text gap | Count | Through exit | Peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 1,488 | 867 | 1,200 | 18 | 1,295 | 5,878 | 281 |
| Single file cap 8 MiB | 62 | 1,006 | 1,211 | 18 | 1,129 | 4,196 | 290 |
| Reserve 8 MiB for files up to 256 KiB | 62 | 1,888 | 1,219 | 18 | 1,316 | 5,690 | 296 |
| Reserve plus 256 KiB pages | 55 | 229 | 209 | 17 | 242 | 1,727 | 266 |
| Reserve plus 128 KiB pages | 55 | 232 | 196 | 17 | 245 | 1,667 | 268 |
| Reserve plus Zstandard | 54 | 182 | 284 | 182 | 1,017 | 2,524 | 388 |
| Reserve plus Deflate | 57 | 262 | 368 | 262 | 1,069 | 2,702 | 382 |
| Zstandard and pages | 56 | 180 | 288 | 180 | 327 | 1,580 | 376 |

A full buffer put 4,041 files on disk in the large-first
case. Reserving space put one there. With 128 KiB pages,
text needed 64 scratch writes instead of 2,048. Removing
that directory separately took 2.2 instead of 59.7 ms.
Synchronous compression when the buffer passed 8 MiB
was fast for repeated text. But it blocked input for
almost the entire text test, spent more CPU on entropy
and cost about 100 MiB of peak memory. Reject it. All
16 byte checks agreed in `pv-buffer`. In `pv-verify`
the corruption injection never reached disk on the
three compressed arms. They answered normally, so do
not count them as passing that fault test.

`lab/pv-candidate.py`, `lab/pv-spill.ts` and `pb-screen`
repeat with a smaller 1 MiB reservation and a page
header listing each digest and length. A private page
takes up to 32 items from one capture batch. Each read
checks both the whole page and the file. Overlapping
reads can share a pending verification. A later read
still reopens the page. Keep the same shared buffer
limit and spill big items individually.

| Two rotations | Large first | Text | Count | 80 files of 380 KiB | Through exit | Peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 1,476 | 2,421 | 1,192 | 61 | 7,824 | 284 |
| Reserve | 60 | 860 | 1,164 | 91 | 4,073 | 294 |
| Group only | 339 | 252 | 270 | 70 | 1,974 | 256 |
| Both, pages of 128 KiB | 55 | 327 | 255 | 68 | 1,787 | 260 |
| Both, 256 KiB | 58 | 217 | 224 | 64 | 1,642 | 263 |
| Both, 64 KiB | 56 | 286 | 247 | 67 | 1,833 | 255 |

Control text wall time varied more than CPU. Treat these
as screens. On 80 large files the reservation pushed
40 files to disk instead of 37. On the count fixture
the largest timer gap rose from 20.7 to 23.6 ms with
both changes at 128 KiB. No observed survivors.

`pb-guards` uses real Git with 384 files of 8 KiB plus
a large initial asset. The preview still worked after
removing an inherited copy. Altering a byte in scratch
before use failed with a conflict. Cancelling and
concurrent requests passed. On an uncertain stop,
all six arms retained all 385 files. On each grouped
arm an injected conflict when restoring one file kept
the other 384 and reported unconfirmed ownership.
But one bad byte at close affects an entire page.
For example, at 128 KiB the prototype only expanded
369 individual files and left a damaged page behind.
Those bytes are still inspectable. Prefer an approach
that preserves independent recovery as well.

#### What the extra spill code buys

`pb-big` and `pb-thick` repeat the workspace preview,
edit and refresh twice. Use 3k files plus the early
asset, then 6,144 padded by 3,072 bytes. Inspection /
its CPU in ms. Control 3,669 / 5,069 and 2,846 / 3,414,
grouping 2,016 / 1,788 and 2,479 / 2,716. Combine the
reservation and grouping for 1,676 / 1,560 and 2,439 /
2,649. Reservation alone on the first fixture took
1,721 / 1,594.

`lab/pc-live.mjs` starts from a real worker checkout.
Time a preview of new files, change a tracked file
at the same size and timestamp, preview again, then
inspect with two viewers at once. After each, compare
every Git blob ID, displayed patch, source, HEAD and
index. Close the host and check removal. The 32 KiB
display limit stays. In single trials, ms for all four
views combined, with simultaneous ones timed together.

| Trial | Release | Before | Reserve | Both |
| --- | ---: | ---: | ---: | ---: |
| `pc-small`, 128 × 4 KiB plus 1 MiB | 1,664 | 1,610 | 1,701 | 1,694 |
| `pc-heavy`, 2,560 plus the early asset | 8,265 | 6,396 | 2,843 | 2,861 |
| `pc-mass`, 3,072 × 8 KiB | 8,237 | 7,162 | 6,838 | 4,357 |

`lab/pd-build.py` keeps the 1 MiB reservation for
files of up to 1 MiB. `lab/pd-page.ts` also tries
to extract intact files from a damaged page after
a stop failure. Never use these bytes to show a patch.
`pd-bytes-<version>` passed 12 checks on Node 22.19,
24.19 and 26.14. In `pd-guard`, altering a single byte
or truncating the page kept 384 of 385 independent
copies. Damaging the header alone preserved all 385.
But removing one page cost 16 files with 128 KiB pages
and 32 with 256 KiB. Reject this change.

The following two rotations also cover the chance
of spilling too early. Each row times the same four
views as above. Late small files follow an early asset
in `pd-heavy` and `pd-slim`. Sum process IO counters
around the three inspection intervals. These deltas come from
`/proc/self/io` and can include other writes during
the same interval.

| Case | Before ms | Reserve ms | Group ms | Both ms | CPU before → reserve → both | Write MiB before → reserve → both |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| `pd-slim`, 8 files plus 15.5 MiB | 1,832 | 1,877 | — | 1,891 | 777 → 770 → 823 | 117 → 163 → 163 |
| `pd-wide`, 3,072 × 8 KiB | 6,448 | 6,851 | 6,418 | 4,923 | 7,074 → 7,219 → 3,971 | 335 → 328 → 186 |
| `pd-heavy`, 3,072 plus early asset | 7,069 | 3,040 | 3,707 | 3,102 | 9,838 → 2,933 → 2,925 | 410 → 128 → 132 |

The slim case paid for a large scratch write even when
everything fit. In the wide case, grouping helped the
two simultaneous viewers most. The median with grouping
alone for that pair was 1,430 ms instead of 2,763.
But the added code and weaker recovery after file loss
outweigh that win. All 22 trials agreed within each
scenario. No observed survivors. Try choosing when to
reserve space from the first scan or waiting for an
actual overflow.

#### Choose which file to keep

`lab/pe-create.py` tries four alternatives to the
fixed reservation. Cross 32 paths, count file bytes
in the first scan, also reserve when two inspectors
are active, or move one large buffered file to private
storage the first time a file of at most 32 KiB would
overflow. The last option keeps accounting for the
large file until the write succeeds. The byte and count
predictions pass through both selection and capture.

`pe-probe` passed the source loss, corruption, forced
disconnect, cancellation, concurrent and repeat cases
on all six. The following two rotations cover four
inspections as above. Each cell gives elapsed ms and
the change in the process write counter in MiB.

| Approach | 8 tiny files | 512 tiny files | 1,536 tiny files | 768 binary files |
| --- | --- | --- | --- | --- |
| Before | 1,925 / 117 | 2,091 / 70 | 4,565 / 245 | 3,370 / 165 |
| Fixed reservation | 2,036 / 164 | 2,012 / 117 | 2,467 / 122 | 3,600 / 166 |
| Count | 2,709 / 117 | 2,052 / 116 | 2,447 / 121 | 3,755 / 169 |
| Bytes | 2,517 / 117 | 2,096 / 71 | 2,426 / 123 | 3,917 / 172 |
| Bytes or concurrent | 1,988 / 133 | 2,078 / 85 | 2,589 / 121 | 3,306 / 161 |
| Move on demand | 2,004 / 118 | 2,005 / 70 | 2,435 / 123 | 2,719 / 122 |

`pe-tiny` and `pe-middle` start with a 15.5 MiB file.
`pe-big` starts just 1 KiB under the limit. In `pe-binary`
a 13 MiB file comes before 768 files of 8 KiB each.
Moving on demand also reduced caller CPU from 5,279 to
1,907 ms and 2,647 to 1,628 on these last two. Checks
agreed in all 48 runs. Prefer the local decision. Check
the case where one extra small file would displace a
large one. Keep the shared limits across viewers.

There is also a failure case to test. If a helper stop
is uncertain and one buffered item conflicts during
retention, the original serial loop exits. Verify that
the remaining independent items still make it to disk.

#### Preserve unaffected preview files on an uncertain stop

In `lab/pg-handoff.mjs` the real helper stops. The
caller gets an unconfirmed receipt, so this tests the
retention path with no stray processes. After close,
read every scratch copy and verify the index, the
error and each conflicting byte. A confirmed close
must still remove scratch.

`pg-early` tests eight outcomes on six builds. With
96 files and a conflict at the first, both v0.2.2 and
`490d754` left all 95 later files missing from scratch.
With conflicts at 4, 48 and 95 (zero based) they retained
four of 93 good files. Continuing after each error saved
all 93 with each of four designs. All preserved the
conflicting bytes. The worker's own files remain in
its worktree. Cancellation after the stop still left
all 96 available for inspection.

`pg-live` compares 1,024 untracked files with no
conflict, two rotations. Time from returning the
uncertain receipt until reporting the error in ms.
The last column includes creating the fixture, that
inspection, a second confirmed one and closing.

| Policy | Retain | Retain CPU | Loop p99 | Worst gap | Through exit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original serial | 2,009 | 785 | 1.69 | 10.52 | 3,521 |
| Drain batches of 1 | 2,580 | 786 | 1.86 | 11.98 | 4,257 |
| 8 | 711 | 607 | 1.84 | 10.37 | 2,253 |
| 32 | 434 | 482 | 1.78 | 11.08 | 1,996 |

Use the existing batch helper for up to 32 independent
writes and 8 MiB, with larger files alone. Report the
first failure in order, always including the cleanup
status. Peak tree 308–311 MiB, up to 107 descriptors.
No observed survivor. All eight matched. Recheck input
delay and CPU on a longer run.

#### Wait for small overflows before moving the largest file

`lab/pf-variants.py` compares moving immediately, after
eight small overflows or after 32, each against `490d754`.
A move needs a buffered file over 1 MiB. The incoming file
must need at most 32 KiB, fit the count limit and exceed
the byte limit. Count only new digests in this preview.
At 32 such overflows, moving the one file frees at least
a whole batch's worth of space. Wait for durable private
storage before adjusting either count. Other viewers can
still take space, so each pending put checks both again.

Two rotations per shape, each cell gives ms for four
inspections and process writes in MiB. See `pf-near`,
`pf-small`, `pf-heavy` and `pf-grain`. The first three
start 1 KiB under the limit. The last starts at 13 MiB.

| Extra files | Prior | First | 8th | 32nd |
| --- | --- | --- | --- | --- |
| 64 text | 2,057 / 76 | 2,138 / 121 | 2,015 / 121 | 1,995 / 76 |
| 8 × 8 KiB | 1,862 / 121 | 1,950 / 167 | 2,035 / 169 | 1,939 / 122 |
| 2,048 text | 5,452 / 313 | 2,709 / 124 | 2,825 / 125 | 2,805 / 131 |
| 768 × 8 KiB | 4,042 / 170 | 2,732 / 121 | 2,707 / 124 | 2,812 / 128 |

Waiting for 32 largely avoids writing an extra 45 MiB
when just a few files spill. It costs 96 ms at 2,048
against moving immediately. The two simultaneous
inspections alone took 2,367 → 986 ms against the
control. All 32 matched. `pf-guard` passed on the two
delayed variants and the one combined with the cleanup
change. All 385 inputs were available in scratch on both
unconfirmed paths, even with one retained copy removed.

`pg-verify-<version>` and `pf-verify-<version>` run the
two fault probes on v0.2.2, `a87b021` and this change.
On Node 22.19, 24.19 and 26.14, all three builds
agreed on inspection, source loss, conflict detection,
cancellation, two simultaneous viewers and repeat.
Both controls left later files out of scratch after a
conflict. The new code saved every unaffected file in
all eight cases on each runtime. See `logs/preview-close-*`
for check, 454 focused tests, five per runtime, API,
generated reference, package installation with offline
Pi 1.10 and prose. The new tests inspect a failed move,
retry in the same viewer and two conflicts in separate
batches.

#### Two inspections and a stop that needs attention

`pg-proof` rotates three builds six times over 2,048
files. The first preview requires inspection, the next
one stops cleanly. Reopen all file evidence and check
the index. The middle column is `a87b021`. All 18
matched. At most 112 descriptors, no observed survivors.
Unless marked, units are ms.

| Timer | Release | Before | After | Release ratio (range, SD) wins | Before ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| Retention | 3,704 | 3,605 | 626 | 5.64 (5.37–6.58, 0.472) 6 | 5.74 (5.53–6.58, 0.370) 6 |
| Retention CPU | 1,640 | 1,619 | 953 | 1.66 (1.58–1.87, 0.115) 6 | 1.68 (1.65–1.80, 0.058) 6 |
| First inspection | 5,383 | 4,430 | 1,404 | 3.81 (3.40–4.28, 0.288) 6 | 3.13 (2.94–3.50, 0.188) 6 |
| Second | 767 | 629 | 621 | 1.21 (1.14–1.31, 0.057) 6 | 1.02 (0.90–1.09, 0.064) 4 |
| Through exit | 6,444 | 5,371 | 2,340 | 2.76 (2.48–3.06, 0.196) 6 | 2.29 (2.16–2.47, 0.105) 6 |
| Tree CPU | 5,781 | 4,153 | 3,511 | 1.63 (1.56–1.71, 0.052) 6 | 1.19 (1.17–1.21, 0.013) 6 |
| Peak MiB | 322 | 310 | 309 | 1.05 (1.04–1.06, 0.010) 6 | 1.00 (0.99–1.02, 0.008) 4 |

Worst 2 ms timer gaps on the first inspection 29.42 →
9.78 → 11.35. On the second 22.34 → 4.14 → 4.78,
a loss in all six pairs against the preceding branch.
Loop p99 1.75 → 1.75 → 1.67 and 2.24 → 1.87 → 1.78.
The probe records a `rescueCpu` field on the confirmed
case from the previous start time. Ignore that field.
Only the first inspection enters the retention loop.
The stop fault is artificial. This measures how quickly
we can report the problem and keep the available evidence.
It cannot establish that an unconfirmed owner has gone.

#### Inspections under pressure

`lab/pc-live.mjs` rotates the same three builds six times
per shape, one new checkout per process. It checks the
complete tree against each expected Git object, checks
the 32 KiB display limit and verifies HEAD, index, cleanup
and re-reading a same-size edit. Total inspection time
covers two serial previews followed by two together.
CPU through exit includes all descendants. Writes here
are from the process performing the inspection.

| Case | Release | Before | After | Release ratio (range, SD) wins | Before ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| 3,072 text, inspections ms | 9,527 | 7,461 | 3,219 | 2.98 (2.68–3.07, 0.143) 6 | 2.34 (2.20–2.37, 0.076) 6 |
| Writes MiB | 588 | 461 | 137 | 4.29 (3.68–4.62, 0.339) 6 | 3.37 (3.04–3.74, 0.302) 6 |
| Through exit ms | 9,923 | 7,821 | 3,582 | 2.76 (2.51–2.85, 0.125) 6 | 2.19 (2.09–2.22, 0.060) 6 |
| CPU ms | 16,138 | 13,453 | 6,140 | 2.62 (2.51–2.81, 0.100) 6 | 2.21 (2.12–2.23, 0.042) 6 |
| Peak MiB | 619 | 604 | 584 | 1.06 (1.00–1.11, 0.040) 6 | 1.03 (0.98–1.10, 0.040) 5 |
| 768 binary, inspections ms | 3,453 | 3,210 | 2,545 | 1.38 (1.30–1.40, 0.038) 6 | 1.26 (1.23–1.33, 0.034) 6 |
| Writes MiB | 192 | 165 | 127 | 1.50 (1.41–1.61, 0.071) 6 | 1.30 (1.24–1.46, 0.084) 6 |
| Through exit ms | 3,821 | 3,571 | 2,859 | 1.34 (1.27–1.36, 0.036) 6 | 1.23 (1.21–1.29, 0.030) 6 |
| CPU ms | 5,931 | 5,449 | 4,361 | 1.35 (1.34–1.38, 0.013) 6 | 1.24 (1.21–1.27, 0.025) 6 |
| Peak MiB | 545 | 539 | 543 | 1.00 (0.95–1.05, 0.032) 4 | 0.99 (0.96–1.00, 0.019) 2 |

In `pf-proof` the large file comes first and is
1 KiB under the limit. First preview 3,617 → 2,120 →
1,119 ms. Second 2,166 → 1,956 → 901. Two viewers
3,663 → 3,300 → 1,178. The worst gap during the four
previews went from 40.77 to 23.48 to 24.16 ms.
With two viewers loop p99 rose from 2.78 to 3.47 ms
against the release and from 1.95 against the previous
branch.

`pf-wide` starts with 13 MiB and adds 8 KiB binary files.
First preview 1,365 → 1,126 → 1,007 ms. Second 814 →
790 → 669. Two viewers 1,289 → 1,266 → 864. Worst gap
19.75 → 26.80 → 19.58 ms. Two-viewer p99 **3.21 →
2.26 → 6.88 ms**. Check the cost to a regular input
stream. Each inspection still reads and hashes the full
contents twice.

The short cases are controls. `pf-tiny` starts at
15.5 MiB plus eight small text files. `pf-last` starts
1 KiB under the limit and adds eight 8 KiB binary
files. The shared limits still apply to the two
simultaneous reads.

| Eight files | Release | Before | After | Release ratio (range, SD) wins | Before ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| Text, through exit ms | 2,127 | 2,128 | 2,155 | 1.00 (0.93–1.02, 0.038) 3 | 1.00 (0.93–1.03, 0.034) 3 |
| Text, writes MiB | 115 | 115 | 116 | 1.00 (0.99–1.01, 0.007) 3 | 1.00 (0.99–1.00, 0.005) 1 |
| Binary, through exit ms | 2,173 | 2,170 | 2,176 | 0.99 (0.97–1.03, 0.026) 3 | 0.99 (0.96–1.02, 0.023) 2 |
| Binary, writes MiB | 120 | 121 | 121 | 0.99 (0.97–1.01, 0.013) 3 | 1.00 (1.00–1.01, 0.004) 4 |

Text CPU 3,087 → 3,127 → 3,109 ms, peak 543 → 549 →
548 MiB. Binary CPU 3,224 → 3,228 → 3,226 ms, peak
542 → 535 → 544 MiB. P99 during the pair 12.93 →
12.80 → 11.87 ms and 8.39 → 9.06 → 7.43 ms. All 72
processes in the four groups agreed within each shape,
with at most 197 open descriptors, no observed survivor.

#### Untracked files and the cost of staging

The ordinary dirty fixture already has most objects in Git.
`lab/work-loose.py` commits two source files and two control
files. Almost every source blob needs to reach Git during
the first capture. Vary the object format, number of binary
files and total bytes. Check every prepared and original
source file, Git refs, both indexes and `git fsck --full`.
Include Unicode, NUL and command-like strings inside the
file contents.

Try the existing one-file-per-digest staging design, a
length-delimited import and a larger import with more
memory. Keep the regular path for binary or large files in
the experiment. Verify every returned object ID. Reject
any execution of file contents, ref mutation, missing
helper evidence, weakened durability or unbounded increase
in retained workspace contents.

`loose-test`, `loose-256`, `loose-pilot` and `loose-chars`
found a harness error. I asserted that refs would never
change, including after creating the worktree and applying
its patch. Piñata deliberately retains the base commit and
applied tree. `lab/loose-recovery.py` checks unchanged refs
at freeze, then checks exactly those additions by name and
object ID. Keep the failed fixtures. `u-test` and `u-256`
passed after the correction.

`lab/loose-proto.py` sends Git only counted blobs and mark
queries, then a required end marker. Compare every returned
ID with the object hash computed independently from the
artifact. Keep the original path for non-UTF-8 bytes. In
`u-pilot` on 3k files, two trials each, freeze took 3,519 →
2,287 ms. Through exit 11,283 → 10,396. In `u-chars`,
one trial on 4,096 padded files including 256 binary files,
7,291 → 3,345 with 512 KiB groups and 2,759 with 4 MiB.
But peak RSS rose from 421 to 467 and 520 MiB.

More importantly, the Git service retains its requests.
`logs/u-retained` shows 2.57 → 8.00 MB and **3,840**
copies of the marker from file contents. Reject this
transport. The checkout already has its own artifact store.

#### Can a staged group keep the evidence small?

`lab/spooled.py` stages concatenated bytes privately and
sends lengths in the request. The live notice carries
the expected request digest. The Git helper checks it
and the staged digest and constructs the import stream
itself. This version accepts binary files too.
`ub-check` and `ub-check256` passed. `ub-flood` ran two
rotations on 4,096 padded binary files. All times in ms
with peak process tree RSS in MiB. Control is the earlier
branch at `e517a92`.

| Method | Freeze | Exit | CPU | RSS |
| --- | ---: | ---: | ---: | ---: |
| Stage one file per blob | 5,061 | 14,429 | 19,032 | 411 |
| Groups near 512 KiB | 3,982 | 12,464 | 16,337 | 411 |
| Groups near 1 MiB | 3,131 | 11,763 | 16,486 | 422 |
| Groups near 4 MiB | 3,377 | 13,336 | 16,599 | 417 |

`ub-write`, one 10k binary run per method, 10,770 →
5,420 ms to freeze and 24.80 → 17.88 s through exit.
CPU 37.97 → 29.50 s. Peak RSS 460 → 430 MiB. Up to
112 descriptors and no observed survivors. The request
files shrank from 6,235,210 to 3,588,278 bytes and
contained no source markers. See `logs/ub-bytes`.

#### What about repeated changes?

`lab/git-bursts.mjs` tests real tree creation with synthetic
in-memory artifacts in one process and one Git scope. It
retains samples of old object IDs and requests them again
with the new ones between writes. Assert exact trees,
clean refs and index, full object verification, no remaining
successful staging directories and confirmed scope shutdown.
Disable Git auto maintenance in the isolated fixture to
expose accumulation. Keep user repositories out of that
experiment.

- `burst-check` and `burst-check256` matched on both object
  formats. `burst-natural` ran 64 batches of 128 unique
  binary files in two rotations against the release. Total
  time writing trees 7,371 → 4,187 ms. Typical writes in
  the first eight took 111 → 63, last eight 117 → 66.
  Read p95 16.1 → 14.1. Exit 8,487 → 5,106, CPU 9,634 →
  4,585, peak RSS 340 → 336 MiB.
- That left **64 packs** plus 128 loose objects vs 8,320
  loose objects. `burst-unpacked` forced Git to unpack the
  imported objects. All loose again, but 11.71 seconds
  through exit. Never repack a user's repository to hide
  these costs. Reserve imports for larger groups.
  `uc-small` confirmed 12 batches of 128 still used
  the original method.

#### Who should frame the data?

`lab/uc-proto.py` puts lengths and delimiters in the staged
file instead of the retained request. Only a digest, size
and stage identity need cross the private request boundary.
Try sending the same data encoded through the live connection
as a separate control. Keep all existing size limits.

`uc-check` passed on SHA-256. The inline arm disconnected
on both `uc-bytes` and `uc-count`. The first input alone
was 1,109,020 bytes before base64, over the existing
1,048,576 character limit. Cleanup reported stopped.
`lab/uc-limit.py` reduces the target to 256 KiB with
individual files up to 8 KiB on that path. `ucl-safe`
passed. Two more rotations each on the padded 4,096 files
(`ucl-flood`) and the 10,000 small files (`ucl-count`).

| Variant | Padded freeze | Padded exit | 10k freeze | 10k exit |
| --- | ---: | ---: | ---: | ---: |
| Lengths in request, near 1 MiB | 2,701 | 10,977 | 6,343 | 20,056 |
| Staged stream, near 1 MiB, up to 8,192 files | 2,873 | 11,200 | 5,574 | 18,452 |
| Inline, near 256 KiB | 3,153 | 11,841 | 7,792 | 21,483 |
| Force packing, near 1 MiB | 3,990 | 12,919 | — | — |
| Force packing, near 4 MiB | 2,546 | 11,205 | — | — |

The 10k inline freezes differed by 3.62 s. No firm ranking
of close alternatives. The 10k staged stream used two Git
requests totaling 1,659 bytes for these imports, without
recording the source marker (`logs/ucl-retained`). Its
CPU through exit was 29.69 vs 30.61 s inline. No observed
survivors, peak 435 vs 427 MiB. Retain staging for the
next trial. Preserve evidence if Git fails and verify all
source artifacts before importing the first group. Keep
the installed Git's choice about unpacking. Test missing
commands and old flags before attempting any import.

#### Check cancellation on both sides of Git dispatch

`lab/ut-gen.py` and `lab/ut0.ts` through `lab/ut4.ts`
assemble a candidate with one capability query, a single
private file per import, one request digest supplied over
the supervised connection and complete verification before
dispatch. Group up to roughly 4 MiB or 8,192 small blobs.
Keep larger files and custom Git adapters on the old path.
Use the installed Git's object format. The candidate
requires an affirmative help response for the required
end marker, requests file synchronization and checks every
mark. It never retries a real import failure as a different
command.

`ut-bad` and `ut-bad256` failed the cancellation assertion.
Aborting inside the write to the control connection still
allowed a Git object to appear. No branch, index or checkout
changed. The service stopped, retaining its failed stage.
The handler requested closure synchronously but then waited
on an already resolved startup promise before stopping the
live service.

`lab/ut-guard.py` and `lab/git-stops.mjs` distinguish abort
during publication, at dispatch and after sending. The
control `ut-original` observed dispatch after abort during
request publication. Checking again immediately before the
send fixed that case in `ut-boundary`. Reversing only the
synchronous stop still allowed a blob during reentrant
cancellation inside dispatch. Keep both guards. If a command
has already reached Git, expect a possible unreferenced
object. Require unchanged workspace, refs and index, and
confirmed stop in every case.

`ut-stops-22.19.0`, `ut-stops-24.19.0`,
`ut-stops-26.14.0` and `ut-stops256` passed all 23 cases
each. They include arbitrary binary content, empty and
repeated files, old and absent commands, a custom executor,
a corrupt last artifact after staging, lost or changed
staged input, a symlink, changed proof and request, missing
proof, an inconsistent command, simulated failure and
wrong or short Git replies. A hook would have rejected
a ref update. The checks compare unchanged refs, index
and source, full post-run Git verification, failed stage
retention, success cleanup and the stop receipt. Preserve
the failing controls above. The cancellation guards apply
also to the existing commands.

`logs/git-cancel-*` tests the stop fix independently on
the branch. The dispatch regression requires that a
cancelled Git write retain its request, accept no input,
produce no results and confirm the stop. All 199 focused
tests, targeted reruns on Node 22.19, 24.19 and 26.14,
the repository check, API, reference and installed package
passed. The package smoke used scripted Pi 1.10.0 on Node
24.19. No launch scheduler change.

#### Full Git import with an authenticated input

In two rotations of the prototypes, `ut-threshold` took
2,437 → 710 ms to write eight trees of 512 new blobs each.
`ut-ceiling` took 9,774 → 1,021 ms to write two SHA-256
trees of 10k new blobs each. Smaller groups of 2,048 or
1 MiB took 1,265 ms for the latter. Yielding every 512
frames took 1,070. Keep larger groups. Let other work
run between blocks when a millisecond has elapsed.
`ut-import` tested padded binary contents in a dirty
4,096-file checkout. Freeze went from 5,341 to 2,795 ms
and exit from 14.40 to 12.09 s, but the worst timer gap
during freeze rose from 45 to 59 ms and peak tree memory
from 405 to 407 MiB. Retest after splitting manifest work.

`lab/git-ready.py` and `trees/ut-go` include both stop guards.
Stage verified copies in manifest order. The helper reads
the stream once from the checked file into a bounded private
buffer. Only a live request digest can authorize this input.
Git gets the verified buffer. The retained request records
the stage ID, length and digest. Check every output object
ID in order. Unchanged blobs still need verification.

`logs/import-git-*` passed the repository check, 432 focused
cases, public API, reference, documentation and installed
package smoke with scripted Pi 1.10.0. New tests cover a
mixture of binary, empty, duplicate and large blobs, file
content resembling Git commands, modified bytes and changed
request metadata. Targeted tests and all 23 stop and
integrity cases passed on Node 22.19, 24.19 and 26.14
(`ut-go-<version>`). `ut-go256` repeats the latter on SHA-256.

`lab/git-bursts.mjs` times a sequence of tree writes on a
single supervised service. Its source reads from memory.
Git uses real files. Compare identical tree IDs, sampled
object queries, index and ref checks, full Git verification,
confirmed stop and process exit. Six alternating pairs on
Node 26.14. Times in ms.

| Fixture | Write time | Paired ratio | Range | SD | Wins | Process elapsed | CPU | Peak tree MiB |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `ut-bench128` SHA-1, 16 × 128 | 1,685 → 1,756 | 1.00 | 0.91–1.41 | 0.181 | 3 | 2,307 → 2,371 | 2,925 → 2,968 | 293 → 292 |
| `ut-bench512` SHA-1, 8 × 512 | 2,239 → 700 | 3.19 | 2.74–3.74 | 0.359 | 6 | 2,906 → 1,354 | 4,050 → 1,595 | 309 → 292 |
| `ut-bench256` SHA-256, 2 × 10,000 | 9,350 → 1,085 | 8.62 | 7.59–11.90 | 1.490 | 6 | 10,338 → 1,861 | 16,881 → 2,671 | 473 → 421 |

The first case never tried an import. The second ended
with eight packs, 16 loose objects and sampled p95 query
time 11.1 → 9.8 ms. The third used four packs, four loose
objects and sampled p95 38.2 → 11.9 ms. Very few queries
here. Use the longer sequence above to assess accumulation.
The largest case improved 5.48× through exit (5.11–7.42,
SD 0.855), 6.14× in CPU (5.71–6.52, SD 0.280). Peak
descriptors 107 → 88. No observed survivors. These
measurements do not include source capture or preparation.

#### Does that help a full checkout?

`lab/work-loose.py` changes the initial index in the
workspace harness. Keep the first two files and metadata
tracked. Fill the remaining numbered files with distinct
binary data, NULs and text that resembles Git commands.
Read them all again in the prepared checkout and original
source. Require Git verification, unchanged refs, the
original index and the usual inspection, edit, application
and rollback checks. Six alternating pairs with identical
fixtures on Btrfs, setup and the durable owner. This
compares the cumulative branch to v0.2.2. `u-old` has the
release engine. Only the preceding burst test isolates the
Git path from source capture and materialization.

| Phase, ms | `ut-raw` SHA-1 10k | Paired ratio (range, SD) | `ut-raw256` SHA-256 4,096 padded | Paired ratio (range, SD) |
| --- | ---: | --- | ---: | --- |
| Freeze | 10,236 → 5,542 | 1.72 (1.21–2.37, 0.420) | 4,304 → 2,991 | 1.45 (1.34–1.61, 0.091) |
| Repeat | 1,788 → 1,537 | 1.17 (1.08–1.22, 0.049) | 1,088 → 986 | 1.10 (1.00–1.23, 0.074) |
| Prepare | 5,002 → 4,793 | 1.03 (0.76–1.46, 0.236) | 2,988 → 3,019 | 1.02 (0.91–1.46, 0.207) |
| Both inspections | 3,360 → 2,943 | 1.15 (0.98–1.26, 0.104) | 2,184 → 1,942 | 1.16 (1.07–1.21, 0.052) |
| Apply, retry, rollback | 3,497 → 2,990 | 1.20 (0.93–1.35, 0.158) | 2,436 → 2,073 | 1.18 (1.12–1.21, 0.040) |
| Through exit | 24,805 → 19,702 | 1.27 (1.09–1.60, 0.194) | 13,767 → 11,804 | 1.17 (1.14–1.35, 0.081) |
| CPU through exit | 39,480 → 30,065 | 1.32 (1.28–1.35, 0.027) | 20,292 → 16,858 | 1.21 (1.19–1.24, 0.018) |

First and repeat freezes, elapsed and CPU won all six
pairs in both cases. Preparation won three each. No
claim for that phase. Peak RSS went 458 → 436 MiB and
400 → 420 MiB respectively. Peak descriptors 112 → 108
and 108 → 108, no observed survivors. First freeze p99
loop delay went 1.89 → 1.94 ms and 1.87 → 2.02 ms.
Worst gaps 95 → 92 and 51 → 60 ms. Keep the throughput
change and address those gaps in the manifest work.

`logs/ut-bytes-proof` counts retained workspace helper
requests. For instance, the first 10k pair used 2,650,908
bytes to name individual staged files. Three fast-import
requests including help took 2,230 bytes. Across all
workspace requests, 6,204,631 → 3,555,953 bytes. The
source marker never appeared in these import requests.
These sizes exclude the temporary input and Git output
records. Process measurements include both.

#### Recheck binary checkouts after splitting manifest work

`mg-binary` and `mg-binary256` use the same protocols as
`ut-raw` and `ut-raw256`. `m-end` points to `trees/m-final`.
These are six fresh alternating comparisons against v0.2.2.
The preceding tracked run isolates the manifest changes.
Times in ms.

| Phase | SHA-1 10k | Paired ratio (range, SD) wins | SHA-256 4,096 padded | Paired ratio (range, SD) wins |
| --- | ---: | --- | ---: | --- |
| Freeze | 10,701 → 5,426 | 1.93 (1.55–2.19, 0.265) 6 | 4,464 → 3,029 | 1.43 (1.35–1.58, 0.080) 6 |
| Second | 1,869 → 1,420 | 1.29 (1.25–1.52, 0.111) 6 | 1,057 → 942 | 1.12 (1.03–1.20, 0.067) 6 |
| Prepare | 4,772 → 4,682 | 1.04 (0.85–1.53, 0.275) 3 | 2,982 → 2,901 | 0.97 (0.90–1.13, 0.093) 3 |
| Both inspections | 3,344 → 2,720 | 1.22 (1.17–1.40, 0.082) 6 | 2,031 → 1,775 | 1.15 (1.04–1.24, 0.066) 6 |
| Apply, retry, rollback | 3,464 → 2,884 | 1.20 (1.09–1.25, 0.057) 6 | 2,361 → 2,074 | 1.15 (1.04–1.28, 0.090) 6 |
| Through exit | 25,836 → 18,400 | 1.40 (1.31–1.56, 0.089) 6 | 13,520 → 11,584 | 1.18 (1.12–1.22, 0.046) 6 |
| CPU | 39,677 → 29,645 | 1.34 (1.32–1.39, 0.023) 6 | 19,838 → 16,120 | 1.23 (1.21–1.25, 0.016) 6 |
| Peak tree MiB | 462 → 424 | 1.10 (1.06–1.18, 0.047) 6 | 401 → 396 | 1.01 (0.95–1.06, 0.039) 5 |

Worst timer gaps on freeze went from 98 to 12 and 49 to
6.7 ms, all pairs. On preparation, 51 → 6.1 and 27 → 5.6.
The freeze loop p99 **increased in every pair** from 1.89
to 1.93 ms and 1.87 to 1.96. On second freeze p99 went
3.48 → 2.50 and 3.25 → 2.45. Peak descriptors 108,
no observed survivors. No clear effect on preparation time
or on the retry alone. The gain on the full script came
mostly from importing new objects more efficiently.

### Preparing independent files

The old measurements identified roughly three seconds
in materialization. Separate it from setup, Git work and
the cost of checking results. `lab/mat-stage.mjs` calls
the same method on a fresh destination with the process
artifact reader. Validate digests, types, permissions
under this umask, unique inodes and preserved source
bytes after editing the destination. Also check symbolic
links, executable files, submodule directories and
hooks in `mt-test`. All nine variants passed the 128-file
screen. `lab/mat-proto.py` records the changes.

`mt-compare` uses 2,048 small files on Btrfs and two
rotations, ms. Split distributes each 32 over as many
directories. Deep uses seven levels. Memory supplies the
bytes directly, keeping the destination writes and syncs.
The last column is CPU on the first fixture only. Results
on a single scenario exclude fixture creation and checks.

| Design | Basic | Split | Deep | Memory | CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before | 654 | 1,055 | 839 | 623 | 805 |
| Move second path check to publication | 590 | 966 | 794 | 603 | 796 |
| Also request mkdir once per directory | 583 | 1,026 | 698 | 539 | 784 |
| Share initial parent check and mkdir | 518 | 988 | 596 | 528 | 643 |
| Group directory sync only | 621 | 989 | 859 | 609 | 773 |
| Share parent checks and group directory sync | 590 | 945 | 607 | 519 | 636 |
| Share parent checks and group same-turn sync | 551 | 1,031 | 593 | 490 | 616 |
| Combined with flush-on-close callback | 529 | 951 | 635 | 506 | 572 |
| Combined with 64 files instead of 32 | 526 | 711 | 606 | 472 | 569 |

Retain 32 as the limit. Moving to 64 doubled simultaneous
reads. Grouped directory sync delays completion callbacks
behind slower siblings and changes which files report a
successful sync when another fails. Sharing the first
parent observation seems worth exploring, provided each
leaf still passes its own check before a read and again
before a write.

`mt-pools` changes only the global libuv pool in a fresh
diagnostic child. Three rotations, 2,048 files, ms.

| Pool | Basic | CPU | Memory | Deep | Padded |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 | 701 | 793 | 692 | 951 | 927 |
| 8 | 633 | 1,011 | 484 | 669 | 556 |
| 16 | 388 | 1,178 | 345 | 490 | 403 |
| 32 | 340 | 1,293 | 335 | 468 | 336 |
| 64 | 429 | 1,353 | 321 | 460 | 343 |

Doubling throughput here costs 63% more CPU on basic.
Do not impose a global thread pool or require anyone to
change their environment. These trials isolate file IO,
without any competing application work.

#### Destination changes while preparing

`lab/mt-change.mjs` exercises stop, read and sync failures
at the materializer itself. A controlled hook moves a
parent directory and puts a link in its place. All paths
in the experiment stay in its private scratch tree.
In `mt-adv` both the before-write and the custom-read
variants wrote one file through that link on v0.2.2.
Checking immediately before writing refused both. A
new leaf still failed without overwriting the file.
A failed file sync let 31 siblings finish as before.
Grouping directory syncs changed completion notices on
a failed directory sync from 31 to 0. The 64-file arm
failed the group assertion with 63 instead of 31.
Keep both the limit and the per-file barriers.

`lab/ms-gen.py`, `lab/ms-adversary.py`, `ms-guard`
and `ms-compare` add root replacement before a group,
during a write and reuse of a reader's byte buffer
inside a hook. The release and `m-final` could write
changed bytes. A private copy before verification fixes
that. A built-in file reader already returns a private
verified buffer. For each write, check the resolved
path against the original planned destination, including
on a fallback from cloning. Recheck cancellation before
creation. The new check narrows a race. It cannot make
path lookup and file creation one atomic operation.

All five guarded variants passed the 15-case screen.
The flat variant touches the reader before rejecting
an existing leaf link. Reject it. Two rotations at
2,048 files, in ms.

| Variant | Basic | CPU | Split | Deep | Deep CPU | Memory |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier branch | 626 | 787 | 1,064 | 834 | 1,042 | 599 |
| Guard | 634 | 842 | 1,068 | 891 | 1,077 | 615 |
| Share only mkdir | 722 | 824 | 1,042 | 695 | 960 | 580 |
| Share initial parent checks and mkdir | 581 | 738 | 1,006 | 709 | 880 | 539 |
| Also group syncs | 1,301 | 679 | 1,598 | 611 | 735 | 523 |
| Also try callback writes instead of grouped syncs | 552 | 684 | 1,028 | 625 | 776 | 547 |

`ms-full` rotates twice on 3,072 dirty tracked files
with setup. Preparing took 2,415, 2,504 and 2,408 ms
respectively for control, guard and sharing initial
parent checks. The latter cut preparation CPU by
about 85 ms against control. Too little evidence for
a throughput claim. `ms-safe` also saw an unusually
slow first freeze, before any materialization.

`logs/fresh-write-*` verifies the guarded production change
without combining writes. The repository check, 442 focused
cases, API, generated reference, documentation command and
installed package smoke passed. Scripted Pi 1.10.0 on
Node 24.19. Eight targeted tests and all 15 materialization
checks in `ms-safe-<version>` passed on Node 22.19, 24.19
and 26.14. Reversing just the change in `ms-prev` failed
both new regressions, as expected (`logs/ms-negatives`).
The end-to-end test confirms the stop, preserves the
unrelated file and refuses to rebuild an incomplete
destination. Keep this fix independently of timing.

#### Does the extra check cost time?

`ms-prove` runs six rotations of `lab/mat-stage.mjs`.
Use v0.2.2, `ms-good` with the guards on this branch
and the shared initial checks prototype `ms-init`.
Each cell materializes 2,048 new files per layout.
Time and CPU are in ms. The last column compares the
guarded branch to the prototype only.

| Layout | Release | Guard | Shared | CPU for all three | Guard / shared (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| Basic | 597 | 710 | 666 | 785 → 827 → 714 | 0.98 (0.26–1.43, 0.397) 3 |
| Split | 981 | 1,139 | 1,146 | 1,031 → 1,001 → 955 | 0.93 (0.39–1.13, 0.271) 3 |
| Deep | 778 | 879 | 708 | 1,062 → 1,095 → 783 | 1.20 (1.04–1.63, 0.216) 6 |
| Memory | 582 | 630 | 624 | 690 → 752 → 643 | 1.00 (0.74–1.24, 0.181) 3 |
| Through exit | 3,612 | 4,037 | 3,743 | 4,863 → 4,960 → 4,390 | 1.03 (0.54–1.13, 0.219) 3 |

Against release, total elapsed on the guarded branch
was worse in five pairs (0.91, 0.85–1.08, SD 0.084).
The prototype used less CPU in all six pairs against
both other arms, but peak RSS went 118 → 129 → 140
MiB. Peak descriptors 52, no observed survivors.
Medians of maximum timer gaps stayed within 2.9–3.4
ms across layouts. Seek a cheaper way to do the checks.

#### Can the guards run more cheaply?

`lab/mt-reduce.py` and `ma-wave` run three rotations
of the same 2,048-file materialization cases. CPU and
wall in ms. Share the initial parent checks and mkdir
only. Even with sharing, resolve again after each
reader or hook and before every creation attempt.

| Method | Basic | Split | Deep | Deep CPU | Memory source | Through exit | Tree CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Guarded | 703 | 1,144 | 940 | 1,019 | 639 | 3,942 | 4,706 |
| Callback metadata | 660 | 1,113 | 857 | 1,068 | 549 | 3,901 | 4,725 |
| Resolve missing leaf without throwing | 708 | 1,117 | 954 | 1,093 | 622 | 4,116 | 4,836 |
| Share initial checks | 554 | 1,158 | 720 | 751 | 780 | 3,878 | 4,347 |
| Callback writes with flush | 771 | 1,110 | 938 | 988 | 566 | 3,947 | 4,771 |
| All except callback writes | 604 | 1,087 | 646 | 744 | 580 | 3,468 | 4,125 |
| All | 610 | 1,135 | 582 | 728 | 622 | 3,722 | 4,153 |
| Skip final leaf check | 658 | 1,072 | 653 | 715 | 715 | 3,641 | 4,236 |

`ma-fault` and `ma-flush` inject 15 cases on each.
Skipping the final leaf check changed the reported
error on a substituted symlink to EEXIST. Reject it.
The remaining variants agreed including the two
failed syncs. No missing files or changed checks on
any `ma-wave` run. Peak descriptors 52, no observed
survivor. The seven other arms used 117–131 MiB.
Keep testing sharing. Avoid changing the entire path
API for very little gain.

`lab/mb-gen.py` separates creating directories from
running custom callbacks. The early version can call
a reader while preparing a sibling's parent. Prefer
finishing initial checks and mkdir for all siblings
before a reader or hook can move a parent. Preserve
the first error in input order while still draining
each unaffected write. Repeat the full path check on
every real attempt to create a file. `mb-guard` and
`mb-shape` agreed on the 15 faults and on seven layouts,
including links, submodules, padding and empty files.
Three rotations of `mb-scale`, 2,048 files per layout.

| Method | Basic | Split | Deep | Deep CPU | Through exit | CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Guarded | 597 | 954 | 801 | 1,037 | 3,538 | 4,854 |
| Early | 519 | 915 | 593 | 740 | 3,120 | 4,157 |
| Share mkdir only | 574 | 955 | 657 | 899 | 3,331 | 4,582 |
| Finish upfront | 544 | 913 | 608 | 740 | 3,209 | 4,313 |
| Also callback metadata | 514 | 902 | 571 | 731 | 3,039 | 4,065 |
| Also resolve missing leaves instead of callbacks on all metadata | 530 | 904 | 594 | 744 | 3,185 | 4,203 |
| All | 533 | 912 | 600 | 735 | 3,119 | 4,251 |

All 21 runs agreed. Maximum timer gaps were typically
3 ms. No observed survivors. Peak descriptors 52.

`mb-full` runs the basic 3,072-file dirty checkout
with setup and a durable store three times. Preparation
2,307 → 2,261 ms, CPU 1,469 → 1,331. Also switching to
callbacks took 2,283 ms and 1,314 CPU. Keep the ordinary
filesystem APIs in the next trial.

#### Sharing only the initial work

`mb-prove` rotates the release, the guarded branch
at `490d754` and the change six times. Each process
materializes 2,048 files in each of four layouts.
`lab/mat-stage.mjs` wraps the reader to measure
concurrency. It checks paths, byte identities, modes
and inodes, then edits selected destinations and reads
the original bytes back. CPU and elapsed in ms.

| Layout | Time release → before → after | Release ratio (range, SD) wins | Before ratio (range, SD) wins | CPU release → before → after |
| --- | --- | --- | --- | --- |
| Same directory | 687 → 676 → 704 | 0.98 (0.86–1.13, 0.116) 3 | 0.97 (0.79–1.37, 0.193) 1 | 796 → 774 → 692 |
| Split | 1,208 → 1,161 → 1,122 | 1.05 (0.97–1.09, 0.041) 5 | 1.06 (0.76–1.26, 0.179) 5 | 998 → 976 → 922 |
| Deep | 940 → 974 → 734 | 1.31 (1.08–1.53, 0.151) 6 | 1.35 (0.94–1.61, 0.247) 5 | 1,058 → 1,046 → 742 |
| Memory reader | 659 → 672 → 617 | 1.09 (1.02–1.48, 0.179) 6 | 1.11 (0.90–1.30, 0.129) 5 | 673 → 737 → 605 |
| Through exit | 4,047 → 3,994 → 3,744 | 1.09 (1.06–1.17, 0.043) 6 | 1.04 (0.97–1.25, 0.119) 5 | 4,768 → 4,830 → 4,229 |

Whole CPU improved in all six rotations against both
controls. Peak RSS got worse in every one. 117 →
129 → 142 MiB, mostly in the last layout. Loop p99
medians were between 1.65 and 1.76 ms. The worst gap
on split files went 3.14 → 3.01 → 3.34, one win against
either control. Up to 52 descriptors, no observed
survivor. All 18 matched. `mb-cover` matched seven
layouts at 840 files, including links and empty files.

`mb-verify-<version>` matched the guarded code on all
15 fault cases on Node 22.19, 24.19 and 26.14. Two new
tests move a directory between batches and mix a write
failure with a parent error and an independent write.
The earlier error wins in manifest order. The other
writes finish. See `logs/create-parents-*` for 450
focused tests, six selected per runtime, check, public
API, reference, prose and installation with scripted
Pi 1.10.

`mb-proof` uses `bench/work-metered.ts` on 4,096 dirty
files, including setup on persistent storage. Same order
of columns. All 18 checks matched. Paired ratios against
`490d754` isolate this change.

| Measurement | Release | Before | After | Release ratio (range, SD) wins | Before ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| Prepare ms | 2,930 | 2,748 | 2,572 | 1.12 (0.98–1.24, 0.097) 5 | 1.03 (0.98–1.20, 0.082) 4 |
| Prepare CPU ms | 1,934 | 1,954 | 1,742 | 1.13 (1.04–1.18, 0.060) 6 | 1.11 (1.06–1.18, 0.045) 6 |
| Prepare worst gap ms | 21.27 | 5.51 | 4.87 | 4.32 (3.97–5.52, 0.672) 6 | 1.12 (0.97–1.55, 0.221) 5 |
| Through exit ms | 12,040 | 10,673 | 10,712 | 1.11 (1.07–1.19, 0.043) 6 | 0.99 (0.98–1.13, 0.059) 2 |
| Tree CPU ms | 16,066 | 15,356 | 15,165 | 1.05 (1.02–1.10, 0.029) 6 | 1.01 (0.98–1.05, 0.023) 4 |
| Peak MiB | 392 | 373 | 363 | 1.08 (1.02–1.10, 0.030) 6 | 1.02 (1.01–1.06, 0.021) 6 |

Loop p99 during preparation 1.82 → 1.81 → 1.83 ms.
No surviving descendants observed, at most 117 open
descriptors across the tree. Keep the CPU saving and
the barrier before invoking a reader. No clear change
in total elapsed time against the guarded code.

`lab/mc-memory.py` measures heap spaces and forces three
collections on separate turns after each case. In
`mc-gc` (three rotations) the last layout used
20.01 → 27.59 → 27.79 MiB of heap before collection and
14.24 → 14.71 → 14.72 after. The latter are within 0.01
MiB of that layout's starting point. RSS after collection
114 → 114 → 115. Clearing the parent maps early or
splitting the function changed collected heap by at most
0.03 MiB. This diagnostic changes collection timing.
It leaves the higher uninstrumented peak to budget for.

In two `mc-many` rotations with 8,192 files and a
memory reader, the collected delta was 0.30 → 0.34 →
0.32 MiB. That includes the probe and the live test
fixture. The second control and candidate took much
longer than their first trials. Use these as retention
checks only. Both alternatives retained about the same
amount and would add code solely to shorten the lifetime
of maps already scoped to at most 32 manifest entries
and their ancestors. All 25 memory checks agreed.

The staging directories inherit a `REV` file from the
starting archive. Later experiments layer the individual
patches on top. I compared the full `engine` and `test`
trees again. `dd-good` matches `490d754`, `mb-good` adds
these parent checks and `gi-good` adds the Git service
changes below.

#### A real package manager

`lab/npm-fresh.py` creates a local lockfile and 128
deterministic package archives with six files each.
`lab/npm-work.py` adds these to an instrumented copy of
the workspace probe. Start with an empty home directory
and a workspace-local cache. The project selects offline
mode, disables install scripts and specifies an unused
loopback registry. Use the existing lockfile detection
and setup command, check all 128 installed entry points
after resuming and verify that none exists in the source.
Keep the setup grant, included file and other assertions.

`dep-seen` first tries 512 dirty files and one run per
tree. Setup ran exactly once on each. On v0.2.2 the
1,975 ms preparation included 701 ms between durable
intent and command return, then 82 ms until the outcome.
`m-final` took 1,968, 648 and 111 ms. Resume took 309
and 322. The command interval includes dispatch. It
does not estimate a network install.

### Discovery outside Git

Shared workspaces can have no Git checkout. The release
visits every listed name, resolves the root again and
checks each ancestor before it even knows whether it
will descend. The actual scan does those checks again.
Measure the two costs separately. Continue to check
every opened file, including the second scan and each
fresh capture.

`lab/ng-work.mjs` prepares a shared workspace, captures
it twice through the normal layer and verifies the full
snapshots and manifests. Between captures edit a file
without changing size or mtime. The source is under
/tmp on tmpfs, outside any repository. Publish artifacts
through the durable owner on Btrfs. Each of the three
screens rotates once with IO counters. `ng-first` has
128 files four levels down. `ng-tall` has 1,024 at
depth 16. `ng-many` has 384 and a separate directory
per file at depth six. All eight arms matched all three
sets of checks.

`lab/ng-gen.py` compares sharing checks for adjacent
names with using directory entry types, yielding at
intervals, iterating the directory and visiting groups
of directories at once. Both captures together in ms.
The last three columns use the tall fixture. Count
promise and callback lstat calls together.

| Method | First | Tall | Many | CPU | realpath | lstat |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Release | 830 | 2,448 | 1,414 | 2,484 | 4,300 | 84,846 |
| Branch | 829 | 2,365 | 1,395 | 2,389 | 4,300 | 84,846 |
| Batch path checks | 821 | 1,569 | 1,510 | 1,433 | 392 | 17,994 |
| Directory entry types | 828 | 1,685 | 1,172 | 1,404 | 200 | 11,110 |
| Also yield | 783 | 1,357 | 1,179 | 1,273 | 200 | 11,110 |
| Iterate open directory | 809 | 1,387 | 1,364 | 1,294 | 200 | 11,110 |
| Visit 16 directories | 801 | 1,373 | 1,071 | 1,294 | 200 | 11,110 |
| Also group parents | 856 | 1,423 | 991 | 1,326 | 200 | 11,110 |

`ng-dirty` found one difference in 57 cases against the
release. When a filename contained an undecodable byte,
skipping the first lookup changed an immediate ENOENT
into an unstable snapshot. Keep the old lookup when
a name contains a replacement character. A valid name
can include it too. Repeat the comparison with multiple
errors to test ordering. See `lab/ng-check.py`.

`ng-vectors` found one difference with directory
iteration and two with grouped traversal. Both could
report the wrong first invalid path. Grouped traversal
could also replace a missing-file error with a later
invalid-path error. Keep depth-first traversal. Use
directory entry types, validate each name, check each
directory before descending and yield periodically.
On a filesystem that omits entry types Node may still
need extra lookups. No change to Git discovery.

In `ng-pilot`, two rotations with 2,048 files at depth
12, the two captures together took 3,562 ms on v0.2.2,
3,501 before the change and 1,830 with it. CPU went
4,096 → 3,994 → 2,223 ms. Sharing parent checks took
1,859 ms and 2,200 CPU.

`logs/file-discovery-*` passed the repository check,
446 focused tests, API, reference and installed package
with scripted Pi 1.10.0. The documentation command
passed. Thirteen selected tests passed on each of
Node 22.19, 24.19 and 26.14. `ng-same-<version>`
matched all 60 outcomes against v0.2.2 on each.

#### Capture after a same-size edit

`ng-small` and `ng-tower` rotate the release, `jr-good`
and `ng-good` six times on 256 files one level down
and 2,048 files twelve levels down. `ng-spread` uses
six pairs on 2,048 files, one per directory under eight
levels. An extra symlink in each. Capture starts with
a confirmed stop receipt. Both calls read each file
twice. Reading the returned snapshot, checking every
saved file and removing the source are charged only
in the outer time. Times in ms, ratios against v0.2.2
with range, SD and wins.

| Shape | Phase | Release | Before | After | Paired |
| --- | --- | ---: | ---: | ---: | --- |
| Small | First | 491 | 523 | 538 | 1.02 (0.50–1.06, 0.214) 4 |
| | After edit | 364 | 373 | 361 | 1.07 (0.72–1.26, 0.180) 4 |
| | Both | 859 | 884 | 922 | 1.01 (0.65–1.13, 0.171) 4 |
| | Capture CPU | 483 | 479 | 418 | 1.16 (1.14–1.21, 0.025) 6 |
| | Through exit | 1,122 | 1,148 | 1,233 | 1.03 (0.68–1.09, 0.151) 4 |
| Tall | First | 2,363 | 2,312 | 1,577 | 1.55 (1.24–1.74, 0.179) 6 |
| | After edit | 1,383 | 1,430 | 587 | 2.45 (1.99–2.66, 0.229) 6 |
| | Both | 3,728 | 3,718 | 2,165 | 1.77 (1.45–2.00, 0.186) 6 |
| | Capture CPU | 4,014 | 3,947 | 2,292 | 1.79 (1.71–1.87, 0.053) 6 |
| | Through exit | 4,111 | 4,103 | 2,557 | 1.66 (1.38–1.83, 0.152) 6 |
| Spread | First | 2,837 | | 2,237 | 1.25 (1.13–1.37, 0.096) 6 |
| | After edit | 1,903 | | 1,207 | 1.57 (1.48–1.66, 0.077) 6 |
| | Both | 4,797 | | 3,435 | 1.38 (1.26–1.44, 0.075) 6 |
| | Capture CPU | 5,027 | | 3,687 | 1.37 (1.34–1.44, 0.038) 6 |
| | Through exit | 5,220 | | 3,855 | 1.35 (1.23–1.40, 0.067) 6 |

The paired and independent medians disagree at 256
files. No claim for latency there. On the tall input the
two captures improved 1.83× against just the preceding
branch (1.50–2.36, SD 0.331, six wins). Peak RSS vs release
in MiB went 273 → 275, 333 → 302, 334 → 305. Tree CPU
1,347 → 1,306, 5,286 → 3,571 and 6,390 → 4,997 ms.

Maximum 2 ms timer gaps during the two captures were
5.56 → 5.04, 31.74 → 5.80 and 28.57 → 4.38 ms. On
the tall tree the preceding branch was already at 5.41.
There, p99 loop delay rose from 1.80 to 1.95 ms on
first capture and 1.70 to 1.98 on the second. The
latter lost all six pairs. Retest with external input.

`ng-large` extends this to 10,000 files at depth
16 plus two levels per group of 32 files. Six fresh
alternating pairs. All pairs agreed on the checks.

| Phase | Release | Branch | Paired | Range | SD |
| --- | ---: | ---: | ---: | ---: | ---: |
| First | 11,510 | 6,158 | 1.86 | 1.70–2.02 | 0.112 |
| After edit | 7,274 | 1,875 | 3.89 | 3.52–4.01 | 0.185 |
| Both | 18,754 | 8,079 | 2.31 | 2.13–2.46 | 0.116 |
| Capture CPU | 23,419 | 11,353 | 2.06 | 2.04–2.13 | 0.035 |
| Maximum gap | 148.25 | 19.52 | 7.56 | 6.77–7.73 | 0.350 |
| Through exit | 19,735 | 8,895 | 2.20 | 2.05–2.33 | 0.102 |
| Tree CPU | 25,906 | 13,605 | 1.91 | 1.87–1.96 | 0.029 |
| Peak tree MiB | 394 | 395 | 1.00 | 0.96–1.09 | 0.045 |

Every row except RSS improved in all six pairs. P99
delay was worse in all six pairs. First 1.72 → 1.89,
second 1.19 → 1.65 ms. Gaps over 16 ms per two
captures fell from six to three. No observed survivors,
108 descriptors at most across the four fixtures.

`ng-small-more` repeats 256 files in 12 fresh alternating
pairs. Both captures 930 → 870 ms (1.04, 0.84–1.26,
SD 0.103, ten wins). CPU 483 → 399 ms (1.24,
1.10–1.29, SD 0.061, 12). Through exit 1,195 → 1,142
(1.03, 0.90–1.11, SD 0.067, nine). Peak 273 → 274 MiB.

#### Input arriving during capture

`ng-keys` adds `lab/ng-keys.py` to the tall case. Another
process sends numbered lines every 2 ms, about 485 per
second in both arms. Measure from the sender to the
host's line handler for each line sent during capture.
Drain the pipe and reap the sender. Eight pairs. Within
each trial compute the percentile, then compare across
trials. Time in ms. No rendering in this test.

| Percentile | Release | Branch | Ratio | Range | SD | Wins |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First p50 | 0.023 | 0.030 | 0.76 | 0.73–0.83 | 0.042 | 0 |
| First p95 | 0.295 | 0.329 | 0.84 | 0.75–0.96 | 0.077 | 0 |
| First p99 | 7.59 | 1.15 | 5.88 | 3.59–11.02 | 2.362 | 8 |
| First maximum | 30.34 | 3.39 | 9.33 | 1.82–12.63 | 3.333 | 8 |
| Edited p50 | 0.022 | 0.035 | 0.68 | 0.54–0.77 | 0.078 | 0 |
| Edited p95 | 0.254 | 0.437 | 0.56 | 0.47–0.91 | 0.149 | 0 |
| Edited p99 | 11.53 | 1.89 | 6.43 | 4.88–8.38 | 1.339 | 8 |
| Edited maximum | 25.75 | 3.19 | 8.21 | 6.47–9.66 | 1.049 | 8 |

Keep the discovery change. All eight trials lost by
fractions of a millisecond on median and p95 delivery.
The p99 and maximum waits fell by several milliseconds
and both captures finished earlier in all eight pairs.
Through exit 4,401 → 2,690 ms, CPU 5,508 → 3,638,
peak 390 → 357 MiB. At most 131 descriptors, no observed
survivors. All 40 runs in these two repeats agreed with
the matching release checks.

### Repeated file content

`lab/d-generate.py` tries sharing a publication for
identical bytes at the durable writer. Each logical
call still needs a result. A repeated digest currently
ends the group, so alternating a common line with a new
file can leave only two independent writes per barrier.
`ds-publications` runs two rotations of
`lab/d-apportion.mjs`, 2,048 puts in groups of 32,
then the same again. Reopen and check each result.
Node 26.14, Btrfs, ms.

| Design | One value, repeat | Four, repeat | Half unique, cold | Half unique, repeat | Unique, cold | Unique, repeat |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.2.2 | 116 | 51 | 2,157 | 80 | 734 | 22 |
| Earlier branch | 116 | 49 | 2,217 | 85 | 684 | 21 |
| Combine only if one distinct value | 8 | 50 | 2,015 | 80 | 705 | 21 |
| Close after repeats | 8 | 11 | 1,760 | 56 | 863 | 22 |
| Share within 32 calls and 8 MiB | 8 | 11 | 542 | 19 | 860 | 22 |
| Ignore group limits for repeats | 9 | 12 | 562 | 17 | 812 | 23 |
| Skip version check, unsafe | 76 | 39 | 3,512 | 77 | 829 | 10 |

`ds-files` and `ds-mix` used 2,048 actual files, setup
and a durable owner. One run each. For mostly empty
files, bounded sharing moved freeze from 1,095 to 904
ms and time through exit from 7,713 to 7,752. For mixed
files those moved from 2,808 to 1,657 and 9,539 to 8,657.
Closing on the next distinct value took 3,455 ms for
the latter freeze.

`ds-recover` and `ds-crash` got the recovery procedure
wrong. Uncertain close returned `commit_unknown`, and
the owner claim remained after the child exited. The
next open failed with `owner_unconfirmed`. Preserve the
stores. `lab/ds-reconcile.mjs` waits for exit, inspects
and explicitly reconciles the recorded token. Check
every acknowledged value on reopen, then retry all of
them.

`ds-reconcile` runs 18 cases on each of six trees.
In the A, A, B sequence, fail B before sync, after
publication or after directory sync. In all three,
the release and control acknowledged just the first A.
Closing a group after the repeated value acknowledged
both copies. The other three prototypes acknowledged
neither. Reject all four, even though retries worked.
Changing the writer changes the recovery boundary for
independent callers.

#### Combine identical files within one capture

One capture already drains the whole batch and fails
as a unit. `lab/dc-gen.py` keeps all reads, paths,
permissions, links, Git IDs and the second scan.
Combine only byte-identical publications within that
batch. Compare three ways to find matches. Times to
freeze in ms, 3,072 paths. `dc-mix` rotates twice,
`dc-empty` and `dc-unique` once each. Each fixture keeps
two different source files for patching.

| Method | Alternating duplicate | CPU | Second freeze | Empty | Unique |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before | 4,293 | 2,665 | 901 | 1,316 | 2,201 |
| SHA-256 | 1,529 | 1,859 | 742 | 1,009 | 1,937 |
| Existing Git ID where available | 1,859 | 1,859 | 817 | 979 | 2,276 |
| Compare list of equal sizes | 2,017 | 1,952 | 776 | 922 | 2,304 |

`dc-fault` tested all four and the release. On each,
33 checks covering SHA-1, SHA-256 and no Git exercised
errors, interruption, changing files between scans,
permission differences, symlinks and same-length edits
with the original mtime. With 96 equal entries all 192
observations still ran. Publications fell from 96 to
three. The control had fresh roots so compare entry
digests separately from root-dependent observations.

`lab/dd-publish.py` defers the physical puts to a
microtask. All comparisons finish before a custom port
can change a buffer. Compute the Git object ID before
publishing and reuse it to find candidates. Outside Git
use SHA-256. Compare the full bytes, create independent
validated references and drop the lookup table before
moving to the next batch. No change to durable storage.

`dd-vectors-<version>` matched digests over all 96
entries or the error for each of the 33 cases on
Node 22.19, 24.19 and 26.14. `dd-select-<version>`
also passed nine selected checks on those prototypes.
The first filter missed the new success case. Include
that name explicitly on the production source.

`dd-trial` and `dd-plain` run two preliminary rotations
with 3,072 files, setup and durable storage. Use release,
`ng-good` and `dd-test`. In ms.

| Fixture | First freeze | Second | Prepare | Through exit | CPU through exit |
| --- | --- | --- | --- | --- | --- |
| Mixed | 4,259 → 4,676 → 1,778 | 938 → 825 → 769 | 2,273 → 2,222 → 2,460 | 11,819 → 11,670 → 8,921 | 13,293 → 12,620 → 11,970 |
| Unique | 2,547 → 2,016 → 2,166 | 941 → 778 → 832 | 2,859 → 2,182 → 2,710 | 11,118 → 9,084 → 10,007 | 13,793 → 13,070 → 13,221 |

The unique fixture got slower compared to the preceding
branch. Most of the difference came later in preparation.
Repeat on fresh trees.

#### Recheck equal contents on fresh repositories

`dd-repeated` and `dd-unique` rotate v0.2.2, the
preceding branch (`e484040`) and the change (`dd-good`)
six times each. The first has 3,072 files alternating
a repeated line with a fresh one. The second has 1,536
unique files. Keep the setup, dirty source and durable
owner. Times are medians in ms. Ratios, ranges and SD
compare each matched control to the change.

| Mixed files | Release | Before | After | Release ratio (range, SD) wins | Before ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| Freeze | 3,845 | 3,816 | 1,484 | 2.58 (2.43–2.77, 0.122) 6 | 2.55 (2.44–2.67, 0.088) 6 |
| Second | 923 | 870 | 730 | 1.26 (1.11–1.35, 0.081) 6 | 1.17 (1.07–1.23, 0.058) 6 |
| Prepare | 2,188 | 2,213 | 2,285 | 0.95 (0.92–1.02, 0.035) 1 | 0.96 (0.95–1.03, 0.029) 1 |
| Through exit | 11,176 | 10,796 | 8,354 | 1.33 (1.27–1.37, 0.036) 6 | 1.28 (1.23–1.32, 0.035) 6 |
| CPU through exit | 13,040 | 12,527 | 11,702 | 1.11 (1.10–1.13, 0.010) 6 | 1.07 (1.05–1.08, 0.013) 6 |
| Peak tree MiB | 386 | 365 | 374 | 1.03 (0.98–1.09, 0.050) 3 | 0.99 (0.95–1.03, 0.025) 1 |

Mixed freeze loop p99 rose from 1.73 on both controls
to 1.89. Worst gaps 35.9 → 4.1 → 4.7. Preparation runs
after capture and got slower in five pairs against
each control. Check it separately in the parent lookup
experiment.

With unique files, freeze went 1,228 → 1,177 → 1,166,
1.08× (1.00–1.12, SD 0.048) against v0.2.2 and 1.01×
(0.99–1.07, 0.030) against the preceding branch.
Preparation took 1,791 → 1,769 → 1,791 and exit
7,189 → 6,960 → 7,003. The latter ratios were 1.04×
(1.02–1.09, 0.025), 0.99× (0.98–1.04, 0.023).
CPU through exit 9,629 → 9,391 → 9,418. Peak tree
363 → 346 → 347 MiB. Freeze p99 1.94 → 1.98 → 1.94,
worst gaps 21.0 → 4.1 → 4.5. No clear advantage for
unique files over the preceding branch.

`dd-empty` has 2,048 mostly empty paths. Six release
pairs. Freeze 877 → 688, 1.23× (1.15–1.35, SD 0.066),
repeat 828 → 674, 1.26× (1.05–1.32, 0.099).
Through exit 7,338 → 6,851, 1.07× (1.03–1.11, 0.030).
CPU through exit 10,031 → 9,466, peak 371 → 366 MiB.
Freeze p99 2.31 → 2.38, worst gap 24.8 → 4.5. All
48 runs in the three comparisons passed the workspace
checks. Up to 115 descriptors. No observed survivors.

`dd-exact-<version>` repeated all 33 cases against
the release on each runtime. All matched. The ten
selected tests per version also passed. See
`logs/batch-content-*` for those, 448 focused tests,
format, check, API, reference, prose and installation
with scripted Pi 1.10 on Node 24.19. Keep sharing
identical bytes within a capture batch only.

### Do adjacent files need separate directory syncs?

`lab/af-gen.py` keeps the same immutable files, stages,
sync points and owner checks. Split up the first 2,048
unique puts, followed by those same puts, then repeat
in a second store with 4,010 bytes of padding per file.
`af-pass` first tried 64 entries. `af-perf` runs two
rotations. All 26 agreed on bytes and checks after
reopening. At most 53 descriptors, no observed survivors.
CPU and wall in ms. Times exclude generation and readback
unless labeled exit.

| Variant | Small, cold | CPU | Repeat | Padded, cold | CPU | Exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 866 | 1,103 | 27 | 688 | 1,062 | 2,005 |
| Wait one turn for more links | 705 | 1,134 | 26 | 699 | 1,111 | 1,848 |
| Wait 1 ms | 672 | 1,022 | 22 | 682 | 1,015 | 1,777 |
| Wait for all the links | 693 | 1,030 | 28 | 699 | 1,052 | 1,832 |
| Create directory once per group | 716 | 1,095 | 25 | 669 | 1,080 | 1,824 |
| Callback probe for existing content | 675 | 1,121 | 23 | 668 | 1,073 | 1,767 |
| Callback verification | 675 | 1,117 | 22 | 677 | 1,102 | 1,779 |
| Callback write | 756 | 1,138 | 24 | 752 | 1,099 | 1,945 |
| Callback write with flush when unobserved | 753 | 1,117 | 28 | 756 | 1,081 | 2,061 |
| Callback directory sync | 810 | 1,161 | 23 | 684 | 1,122 | 1,930 |
| Callback probe, verification and write | 669 | 1,096 | 22 | 641 | 1,025 | 1,740 |
| Also one mkdir and wait a turn | 632 | 1,070 | 26 | 644 | 1,045 | 1,716 |
| Also one mkdir and wait for all | 626 | 951 | 25 | 623 | 919 | 1,678 |

Control small times were 971 and 762 ms. Don't assume
the 866 ms baseline would repeat. `af-order` matched the
release exactly on the 18 recovery cases for all 13
arms. `lab/af-turns.mjs` instruments the start of each
directory sync, identifying files already linked
and ready before it starts. Test a held file, a late
arrival during a sync, failed file and directory syncs,
changed bytes, conflicts and a partly populated store.
`af-guard` omits only the variant using a different
file interface for the sync.

A full barrier takes 32 directory calls down to one.
But hold the first file until another file reaches
directory-sync completion and the group can't progress.
The probe released it after 180 ms. Reject both full
barriers. They would deadlock without this release.
Waiting one turn made 25 calls in that ordinary group,
waiting a millisecond made three. Try closing the
window as soon as the last file is ready or when a
directory descriptor opens.

`lab/ag-gen.py` accidentally removed the only mkdir
from a prototype that creates the directory once.
Both `ag-fault` and `ag-perf` hit `ENOENT` and the owner
reported `commit_unknown`. Keep those stores and discard
the timings. `lab/ag-fix.py` preserves mkdir. `ag-fixed`
ran all nine scenarios on nine arms without a stall.
The ordinary group needed one to three physical directory
syncs instead of 32. All logical barriers still waited
for a sync starting after the corresponding link.

`ag-confirm` repeats the small and padded shapes in
four rotations, ms. Timers release early on the last
arrival except for the fixed 1 ms comparison. Combined
variants also use callbacks and one mkdir.

| Method | Small | CPU | Group p95 | Repeat | Padded | CPU | Exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 679 | 1,085 | 15.1 | 24 | 677 | 1,054 | 1,812 |
| Fixed 1 ms | 715 | 1,089 | 14.3 | 23 | 700 | 1,066 | 1,849 |
| During directory open | 669 | 1,020 | 12.9 | 23 | 664 | 1,002 | 1,745 |
| Up to 1 ms | 739 | 1,074 | 15.5 | 21 | 726 | 1,057 | 1,893 |
| Up to 2 ms | 803 | 1,091 | 16.4 | 26 | 726 | 1,023 | 1,975 |
| Up to 1 ms for at least 16 | 765 | 1,067 | 15.4 | 22 | 721 | 1,040 | 1,927 |
| Combined, open | 714 | 1,012 | 14.2 | 25 | 699 | 974 | 1,857 |
| Combined, 1 ms | 748 | 1,066 | 14.8 | 26 | 746 | 983 | 1,897 |
| Combined, 2 ms for at least 16 | 721 | 1,017 | 14.1 | 24 | 744 | 1,014 | 1,909 |

All 36 agreed on bytes and reopening. Up to 53
descriptors, no observed survivors. Peak RSS 131–135
MiB. Even the best variant saved only 10 and 13 ms
in the two cold writes. Sharing the descriptor also
makes it harder to reason about directory replacement
between two links. Keep the per-file barriers. The
original cold freeze remains dominated by file work.

### Cost of supervising each Git command

`lab/gt-round.mjs` alternates an explicit rev-parse
with a full repository recheck through a live service.
Compare the returned identity to the fixture. After
close, reopen every retained request and result, compare
canonical bytes and hashes, then compare the same rev-parse
with a bare child process. That last measurement lacks
enrollment, recovery and durable records. Use it only
as a floor.

`gt-check` passed 18 commands per arm. In `gt-profile`,
three rotations of 192 calls on `ng-good` took 1,656 ms.
Command p50 8.52, p95 9.27. The explicit command alone
took 8.34 at p50, direct child 2.50. Close 64.6 ms.
Instrumentation took the loop to 1,693 ms. Its 195
records, including initial observation and one sample,
still took 236,950 bytes. See `lab/gt-timing.py`,
`lab/gt-summary.py` and `gt-profile/phases`. Median
spans in ms, overlapping where indicated.

| Span | p50 | p95 |
| --- | ---: | ---: |
| Start through request encoding | 0.03 | 0.06 |
| Publish request | 1.68 | 1.85 |
| Notify helper | 0.13 | 0.18 |
| Validate | 0.10 | 0.14 |
| Directory and environment | 0.50 | 0.59 |
| Open both output files | 0.10 | 0.14 |
| Spawn to child close | 2.73 | 2.99 |
| Finish draining and syncing | 1.11 | 1.19 |
| Publish result | 1.57 | 1.71 |
| Notify caller | 0.32 | 0.42 |
| Result metadata | 0.07 | 0.10 |
| Verify both outputs | 0.06 | 0.09 |

Spawn accounted for 1.85 of the 2.73. Stdout sync
typically began 0.03 ms before child close and took
1.12 ms. The caller's own write completed in 0.19 ms,
overlapping receipt and validation. In `gt-long`,
one SHA-256 run of 1,200 alternating operations went
from 15,973 to 10,508 ms against v0.2.2. Recheck p50
17.61 → 8.87, 1,803 → 1,203 total commands. The earlier
branch check accounts for most of this gain.

`lab/gx-gen.py` and `gx-smoke` try reusing immutable Git
environment defaults within this operation only, overlapping
preparation of the result with output syncs, reading the
three files together, or writing one self-contained record
of framed stdout and stderr plus digests and status for
this particular observation. Setup programs stay on the
normal path. `gx-checkout` rotates three times with SHA-1,
`gx-other` twice with SHA-256. Totals and p95 in ms.

| Method | 128 calls | p95 | 96 calls | p95 |
| --- | ---: | ---: | ---: | ---: |
| Control | 1,108 | 9.42 | 843 | 9.65 |
| Scope defaults | 1,103 | 9.43 | 831 | 9.67 |
| Overlap result | 1,021 | 8.73 | 757 | 8.60 |
| Single record | 961 | 8.26 | 720 | 8.31 |
| Parallel reads | 1,130 | 9.48 | 856 | 9.73 |
| Overlap mkdir | 1,143 | 10.00 | 859 | 9.70 |
| Combined with early result | 975 | 8.27 | 722 | 8.46 |
| Single record plus defaults and mkdir | 903 | 7.64 | 688 | 8.27 |

Returned data and retained output checks agreed within
each run. The fastest design increased stored bytes from
159,585 to 172,485 in the first shape and needed another
recovery format. Even the smaller change to overlap syncs
adds failure paths between writing and publishing the
result for a saving under 1 ms per command. Leave the
format and publication order intact.

#### Retention between commands

`lab/gh-count.mjs` holds the same live service, sends 12
warmup hash-object commands, then checks every response
against the Git hash. Count observers registered on the
two lifetime promises, weakly track inputs and outputs,
and collect three times over separate event-loop turns
at each checkpoint. Check all records again after close.

In `gh-inputs`, 640 further commands left 652 reactions
on each promise. `lab/gh-life.py` replaces a race per
call with one observer on each promise for this service.
Keep one pending ID, since the command queue is serial.
Record a failure if the service dies between requests.
An already delivered reply still passes through output
verification. An input failure cannot leave a rejected
promise behind.

`gh-steady` alternates the prior branch and this change
alone six times. Collected heap above warm, in MiB.

| Point | Before | After | Paired ratio (range, SD) wins |
| --- | ---: | ---: | --- |
| 128 commands | 0.38 | 0.29 | 1.32 (0.80–2.10, 0.433) 5 |
| 512 | 1.09 | 0.71 | 1.52 (1.52–1.52, 0.001) 6 |
| 1,280 | 1.69 | 0.87 | 1.95 (1.95–1.97, 0.006) 6 |
| Closed | 0.86 | 0.88 | 0.98 (0.98–0.99, 0.005) 0 |

Registrations before close 1,292 → 1 per promise.
Close took 89 → 62 ms, 1.24× (0.69–1.47, SD 0.315),
four wins. Through exit 11,679 → 11,688 ms, 1.00×
(0.97–1.04, 0.027), three wins. CPU 9,518 → 9,411,
peak tree 338 → 335 MiB. No observed survivor. In
`gh-long`, one 4,096-command run, open delta 4.11 →
1.14 MiB. After close, 1.22 → 1.21. The control drops
these reactions once the process exits.

One weak reference survived even on the new code.
The queue retained the last successful result. A
`catch` on a fulfilled promise forwards that result.
`lab/gh-queue.py` keeps only a completion signal while
returning the full promise to the caller. `gh-held`
runs four independent services, each returning an
8 MiB Git blob, then an 8 MiB setup output. Hold the
service objects after close but drop all replies.
Check all retained evidence and read each output back
from disk. Three rotations.

| Treatment | Live Git buffers | Live setup buffers | After close |
| --- | ---: | ---: | ---: |
| v0.2.2 | 32 MiB | 32 MiB | 32 MiB |
| Prior branch | 32 | 32 | 32 |
| Observe once | 32 | 32 | 32 |
| Completion only | 0 | 0 | 0 |
| Both | 0 | 0 | 0 |

All 15 runs agreed on content. A caller that releases
the entire service on successful cleanup need not retain
those bytes even on the release. A caller still holding
the reply should retain them. `gh-repeat` separately
checks that discarding the last output leaves 492
lifetime reactions after 480 commands and warmup unless
we also change the observer.

`gh-switch` failed on v0.2.2 after five good commands.
Cancellation at dispatch still left a sixth result
directory with both outputs and result metadata. The
earlier dispatch fix already addressed this. Keep that
failure. `gh-history` records the release separately,
including a count of complete results. Both release
repeats did it again. On both branch arms the supervisor
refused the input and left only five results.

`gh-controlled`, `gh-actions` and `gi-races` use the
original strict assertion. All 18 cases passed on
each variant. Exit, disconnect, completion immediately
before exit, abort before and after delivery, failed
delivery and tampering with result metadata, stdout or
stderr. Run each on a fresh service and after five good
commands. Check both queued rejections, removal of abort
listeners, identical simultaneous close receipts and
every evidence reference.

`gi-verify-<version>` runs the same strict comparison
against `26449bc` on 22.19, 24.19 and 26.14. All 18
passed on both arms in all three. `gi-check-<version>`
repeats the Git and setup output check with three
services returning 4 MiB each. Both controls kept
12 MiB after close. The new queue let all three buffers
go on every runtime. Checks on disk matched across all
three arms. See `logs/scope-replies-*` for check, 452
focused tests, five direct cases per runtime, API,
reference, prose and the installed scripted package
on native Pi 1.10.

#### Check both Git changes together

`gi-repeat` rotates the release, `26449bc` and both
changes six times. Each scope does 12 warmups and 640
more commands with an eight-digit ID and
512 more characters. All 18
sets of checks matched. Medians and paired ratios.

| Measurement | Release | Before | After | Release ratio (range, SD) wins | Before ratio (range, SD) wins |
| --- | ---: | ---: | ---: | --- | --- |
| Open heap delta MiB | 1.13 | 1.13 | 0.65 | 1.74 (1.73–1.74, 0.004) 6 | 1.74 (1.73–1.77, 0.016) 6 |
| Closed heap delta MiB | 0.77 | 0.78 | 0.77 | 1.00 (1.00–1.03, 0.013) 3 | 1.01 (1.01–1.03, 0.012) 6 |
| Close ms | 71 | 75 | 63 | 1.15 (1.09–1.68, 0.225) 6 | 1.20 (0.97–1.53, 0.274) 3 |
| Through exit ms | 6,061 | 6,039 | 5,993 | 1.01 (1.00–1.02, 0.007) 5 | 1.00 (0.98–1.02, 0.013) 4 |
| Tree CPU ms | 5,155 | 5,164 | 5,105 | 1.01 (0.99–1.03, 0.013) 5 | 1.00 (0.99–1.04, 0.016) 4 |
| Peak MiB | 305 | 307 | 306 | 1.00 (0.99–1.04, 0.018) 2 | 1.00 (0.99–1.05, 0.022) 3 |

Both lifetime counters stayed at one up to close
instead of 652. Shutdown added one disconnect observer
on both branch builds. No surviving helper observed.
Up to 88 descriptors. In `gi-long` with 4,096 further
commands the counters still read one each, the last
output was collectible and heap increased by 1.13 MiB
before close and 1.21 after.

`gi-live` repeats four services returning 8 MiB Git and
setup responses, holding the services through close.
All six rotations preserved the output and cleanup
evidence. Both controls retained about 32 MiB above
warmup in array buffers. All four released on the new
code at each of the three checkpoints. Peak RSS 1,117
→ 1,119 → 1,088 MiB, CPU 2,714 → 2,733 → 2,774 ms.
Through exit 859 → 862 → 903 ms, 0.95× against the
release (0.92–1.32, SD 0.162, two wins), 0.97× against
the prior branch (0.94–0.97, SD 0.012, zero wins).

`gi-hold-again` reverses the order. `gi-dozen/sources.json`
maps all 12 rotations back to their samples. Retention
agreed throughout. Peak 1,127 → 1,119 → 1,089 MiB,
11 wins against each control. Through exit 866 → 891 →
918 ms, 0.95× (0.92–1.32, SD 0.118, two wins) and 0.97×
(0.93–1.09, SD 0.042, two wins). Close 89 → 106 → 108 ms.
Most of that difference against v0.2.2 already existed.

`gi-unforced` repeats without forced collections. Nine
rotations, 27 matches. The services themselves from
warmup to close took 536 → 541 → 553 ms. Paired 0.99×
(0.85–1.06, SD 0.058, four wins) and 0.98× (0.89–1.05,
0.048, three wins). Through verification and exit
817 → 817 → 848 ms, 0.98× (0.89–1.02, 0.040, three wins)
and 0.96× (0.90–1.02, 0.037, two wins). CPU 2,594 →
2,525 → 2,612 ms. Peak 1,127 → 1,115 → 1,119 MiB.
Both probes reached 337 descriptors, no survivors.
Keep investigating the small slowdown with large
outputs. The change bounds ownership even when
callers keep closed services around.

`gi-many` runs three rotations on 256 files with
96 edits. All nine checks matched. Apply 4,472 →
2,900 → 2,864 ms. Rollback 4,069 → 2,512 → 2,456.
Worst gap during apply 3.78 → 3.70 → 3.74, slightly
worse than `26449bc` in all three. Through exit
12,894 → 9,697 → 9,575 ms, CPU 12,311 → 10,034 →
9,895 ms and peak 326 → 324 → 323 MiB. At most 108
descriptors, no observed survivors. The earlier
repository check explains most of the time saving.

### Where the service time went

`lab/gi-variants.py` reverses each of the two changes
independently. Keep the same output, read the evidence
and hash every retained file after close. Leave collection
to V8 and observe it. The spot check passed. Medians in
ms, including all four variants. The columns are the
previous branch, queue change alone, lifetime observation
alone and both. All 112 main samples agreed on the files
and evidence. No surviving helpers observed.

| Series and operation | Before | Queue | Observe | Both |
| --- | ---: | ---: | ---: | ---: |
| `gj-factor` 4 × 8 MiB, service including warmup and close | 606 | 592 | 589 | 637 |
| Read evidence | 49 | 48 | 50 | 49 |
| Read retained stdout | 47 | 43 | 67 | 68 |
| Collection during run | 10.6 | 9.6 | 13.7 | 15.9 |
| Through exit | 877 | 857 | 890 | 921 |
| `gj-small` 1 × 1 MiB, service | 425 | 378 | 407 | 491 |
| Read retained stdout | 2.32 | 2.26 | 2.22 | 2.29 |
| Through exit | 583 | 504 | 568 | 648 |
| `gj-repeat` 16 × 4 × 2 MiB, service | 1,065 | 1,067 | 1,129 | 991 |
| Read retained stdout | 132 | 129 | 125 | 108 |
| Collection during run | 29.8 | 30.0 | 27.2 | 22.5 |
| Through exit | 1,371 | 1,384 | 1,425 | 1,296 |

With the big replies, service 0.99× (0.79–1.18, SD
0.107, six of 12 wins). Close 112.8 → 113.0 ms.
The subsequent check of stdout slowed down every
time, 0.69× (0.62–0.86, 0.059). The difference
tracks the change in lifetime observation. The timing
of collection and reuse of freed buffers could explain
some of it. We cannot attribute it all to GC. Delay p99
7.85 → 7.72 ms. Through exit 0.98× (0.83–1.08, 0.072,
three wins), CPU 2,641 → 2,674 ms, peak 1,121 → 1,120 MiB.

In eight smaller rotations the service got faster in
six, despite a worse median. CPU 625 → 635 ms, peak
315 → 309 MiB, p99 2.74 → 2.71 ms. In eight repeated
batches, Git 550 → 504 ms (1.05×, 0.91–1.80, 0.282,
six wins). Through exit 1.01× (0.93–1.39, 0.148,
five wins), CPU 4,423 → 3,932 ms, peak 1,069 →
1,067 MiB, p99 3.85 → 3.73 ms. Retain both fixes for
bounded ownership. Neither this nor the lifetime
probe establishes a throughput improvement.

### Input while inspecting two large patches

The preview change raised the tail on binary inputs.
`lab/pk-input.mjs` adds a separate process writing
numbered lines every 2 ms. Start at its timestamp and
end at the parent's line handler. Drain after the
boundary, check every sequence number and require
clean exit. Use the 13 MiB leading asset and 768
8 KiB binary files with two overlapping calls. Include
the earlier single and edited calls in process totals.

`pk-wide` has six rotations of release, `a87b021` and
`c2f5c86`. All 18 matched. Parallel inspection 1,339 →
1,266 → 869 ms. Paired against release 1.51× (0.85–1.61,
SD 0.287, five wins). Through exit 3,953 → 3,704 →
3,015 ms (1.33×, 1.30–2.09, 0.308, six wins). CPU
6,149 → 5,703 → 4,605 ms, peak 594 → 600 → 597 MiB.
At most 216 descriptors and no surviving subprocesses.

Input p95 5.54 → 4.67 → 8.14 ms, p99 11.87 →
13.10 → 14.63, worst 16.51 → 17.32 → 17.74.
The last branch lost to release at p99 in every pair.
The median sum of waits stayed around 448 ms on
both branch builds, across 614 → 420 lines. The same
pauses occupied more of a shorter window. In
`pk-focus`, parallel profiles at 250 µs had 376
and 384 self samples in hash update. Check incremental
hashing of private bytes, a single yield, Web Crypto
and reuse of an existing digest. Require the same
Git object IDs, content digests, guards, cancellation,
recovery and cleanup.

### Large checkouts with all workspace changes

Use `c2f5c86` as the combined source. Return to
the original 10k fixture, repeated admission with
128 plans, a local package install, real workers in
both workspace modes and the copy controls. Keep
CPU, ownership and resource accounting through exit.

#### Queueing 128 worktrees

`lab/team-replay.mjs` invokes the real `bench/worktree-team.ts`
from each tree and adds whole-process sampling. Hold one
slot with a gate worker. Queue 128 others, edit the source,
restore its mtime and repeat the exact command. Admit
one more worker before cancelling. In a separate case
allow two slots after admitting eight and the late
arrival. Run all the workers. Check each resulting
worktree and confirmed cleanup, then close and inspect.

Six pairs in each series. Times in ms, against v0.2.2.
Ratios with range, SD and wins. Dispatch is run
cancellation for the first two rows, a capacity change
for the last.

| Series | Admission | Retry | Later | Dispatch | Settlement | Close | Inspect | Through exit | Paired exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `team-128` committed | 968 → 944 | 1.06 → 1.40 | 498 → 488 | 15.11 → 7.95 | 175 → 175 | 18.93 → 18.28 | 24.17 → 21.01 | 2,489 → 2,470 | 1.01 (0.94–1.15, 0.068) 5 |
| `team-dirty` | 880 → 863 | 0.70 → 0.76 | 469 → 465 | 8.35 → 8.28 | 165 → 157 | 19.57 → 13.35 | 16.98 → 22.15 | 2,274 → 2,235 | 0.98 (0.92–1.12, 0.075) 2 |
| `team-live` dirty | 653 → 621 | 0.25 → 0.25 | 486 → 484 | 2.85 → 2.57 | 4,911 → 5,041 | 10.92 → 11.11 | 12.78 → 13.92 | 6,869 → 7,118 | 1.00 (0.87–1.06, 0.069) 4 |

Admission ratios 1.02 (0.94–1.44, 0.180) five wins,
0.99 (0.87–1.16, 0.113) three and 1.02 (1.01–1.11,
0.040) six respectively. CPU 2,900 → 2,978, 2,508 →
2,580 and 11,061 → 11,129 ms. Peaks 377 → 378,
378 → 379 and 551 → 560 MiB. Up to 108 descriptors
on cancellation, 143 → 155 on completion. Dirty
inspection CPU rose from 23 to 38 ms in all six
cancellations, about the time saved on closing.
All 36 agreed on the number of calls, revisions,
common bases and independent destinations. No survivors.
The large speedup for 128 queued plans belongs to the
release. This comparison finds little change overall.

#### Installing local dependencies

`dep-final` repeats the 512-file dirty checkout with
the npm setup from `lab/npm-work.py`. Each checkout
has a separate home and cache, 128 local packages,
an offline lockfile and scripts disabled. Confirm the
install ran once, read every module after resuming,
check the source tree and do the full patch exercise.
These checks extend `dep-run` and the first process
worker in `wh-each`, which both passed.

Six pairs. Setup command 635 → 623 ms, cleanup
83 → 102 ms. Other preparation work 1,351 → 1,269 ms.
Full prepare 2,075 → 1,973 ms, 1.05× (0.89–1.14,
SD 0.101, four wins), CPU 530 → 466 ms, 1.13×
(1.08–1.21, 0.055, six wins). Prepare delay p99
1.73 → 1.71 ms. Resume 315 → 333 ms. First freeze
924 → 878 ms, worst timer gap 12.98 → 4.57 ms.
Through exit 6,848 → 6,694 ms, 1.02× (0.95–1.11,
0.059, four wins). Total CPU 8,341 → 8,088 ms,
1.03× (1.02–1.04, 0.008, six wins). Peak RSS rose
from 413 to 416 MiB, all six. At most 487 → 481
descriptors. No survivors. Little change in installed
wall time. Skipping or sharing mutable installations
would change the setup contract.

#### Independent destinations and wrapped readers

`lab/copy-pairs.sh` reuses the earlier copy fixture.
Select the process artifact port in both builds since
the internal file reader moved. Run six alternating
pairs for each size and medium. Initialize once with
random files. Each trial creates a fresh destination,
checks inode, link count, modes and every digest, edits
all the copies, rechecks all the sources, then exits.
For a wrapped reader always call the port, even though
this particular wrapper returns its result unchanged.
`summary` in each directory has raw medians and population
SD. `copy-pairs` adds sample SD, ranges and wins.

Wall, CPU and longest loop delay in ms, peak in MiB
at the end of copying. Wall through exit includes the
extra independent check, including its full file reads.
The pairs compare v0.2.2 with `c2f5c86`.

| Files, MiB unless marked | Copy | Paired (range, SD) wins | CPU | Peak | Max delay | Through exit |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| `copy-final`, Btrfs 512 × 64 KiB | 449 → 334 | 0.96 (0.54–1.79, 0.451) 3 | 311 → 287 | 96 → 99 | 4.75 → 3.93 | 729 → 616 |
| 64 × 2 | 378 → 179 | 1.97 (1.27–3.32, 0.738) 6 | 478 → 278 | 116 → 105 | 6.74 → 4.60 | 736 → 583 |
| 64 × 4 | 497 → 294 | 1.69 (1.53–1.84, 0.119) 6 | 769 → 403 | 131 → 102 | 8.50 → 4.35 | 1,004 → 884 |
| 4 × 64 | 1,338 → 288 | 4.79 (1.95–8.77, 2.217) 6 | 565 → 278 | 151 → 86 | 61.00 → 3.63 | 2,107 → 1,054 |
| `copy-tmp`, tmpfs 64 × 2 | 177 → 113 | 1.56 (1.52–1.71, 0.073) 6 | 405 → 276 | 118 → 102 | 8.14 → 4.08 | 555 → 519 |
| 4 × 64 | 529 → 336 | 1.57 (1.49–1.62, 0.047) 6 | 600 → 338 | 151 → 86 | 60.93 → 3.84 | 1,336 → 1,146 |
| `copy-fallback`, Btrfs wrapped 64 × 4 | 845 → 1,094 | 0.50 (0.41–1.67, 0.503) 2 | 804 → 949 | 120 → 159 | 8.39 → 10.04 | 1,394 → 1,671 |
| 4 × 64 | 1,272 → 1,200 | 0.98 (0.55–1.60, 0.406) 3 | 571 → 787 | 151 → 212 | 60.24 → 89.55 | 2,065 → 1,970 |

All 96 finished. With the built-in reader, all 30
large-copy pairs won. The four biggest files cut
the maximum loop delay by 16.53× on disk
(13.55–19.69, SD 2.08), 15.91× on tmpfs
(13.18–16.69, 1.28). The p99 on disk rose from
1.31 to 1.90 ms. On tmpfs it fell from 57.51 to
1.57. The disk control was particularly variable,
including a full-process time ratio between 1.22
and 3.10, median 1.98×. On tmpfs, median 1.16×
(1.12–1.20). The separate verification work pushed
the whole-process peak up from 215 to 278 MiB on
disk, 214 to 278 on tmpfs. All 12 pairs lost at
that boundary. This repeats the native copy design
measured earlier in this study. No claim that all
filesystems share extents or that a large copy
predicts a large worktree win.

With the wrapper, CPU, peak at the end of copying
and worst loop delay regressed in all 12 pairs.
The library has to own the returned bytes before
another caller can reuse them. It also has to verify
them even if a custom port happens to delegate to
a built-in reader. Investigate the time spent on
each copy and each verification separately. Test
whether the input delay can fall below that on
release without relying on a cooperative reader.

#### Back to the original 10,000-file workload

`ws-final` is the unaltered durable benchmark, dirty
checkout with setup. Six interleaved pairs. Node 26.14.
Times in ms. Compare the same release, storage and
fixture on each side. A cold freeze is the first
one on that fixture, with no OS cache flush. Paired
median ratios can differ from the ratio of medians.

| Step | Release | c2f5c86 | Ratio (range, SD) wins |
| --- | ---: | ---: | --- |
| First freeze | 5,318 | 5,489 | 1.04 (0.63–1.51, 0.298) 4 |
| Second freeze | 1,681 | 1,382 | 1.23 (1.07–1.37, 0.100) 6 |
| Prepare | 4,853 | 4,477 | 1.08 (0.98–1.41, 0.164) 5 |
| Release | 2.15 | 2.11 | 1.02 (0.82–1.12, 0.122) 4 |
| Resume | 344 | 317 | 1.07 (1.02–1.26, 0.086) 6 |
| Preview | 1,645 | 1,283 | 1.25 (1.13–1.36, 0.089) 6 |
| Preview after edit | 1,611 | 1,379 | 1.20 (1.12–1.30, 0.085) 6 |
| Apply | 2,379 | 2,072 | 1.18 (0.95–1.56, 0.196) 5 |
| Retry | 313 | 300 | 1.05 (0.86–1.19, 0.113) 4 |
| Roll back | 415 | 356 | 1.18 (0.93–1.35, 0.153) 5 |
| Through exit | 20,328 | 18,672 | 1.15 (0.93–1.25, 0.130) 4 |
| Family CPU | 30,027 | 27,694 | 1.09 (1.03–1.10, 0.028) 6 |
| Peak MiB | 443 | 403 | 1.08 (1.03–1.12, 0.038) 6 |

Preparation CPU fell in all six from 4,518 to 4,008.
First freeze CPU 8,633 → 8,355. Combined inspection
3,258 → 2,652, 1.22× (1.12–1.32, 0.086), six wins.
Patch with retry and rollback 3,120 → 2,732, 1.18×
(0.94–1.43, 0.158), five wins. At most 117 descriptors,
no survivors. Clear savings on subsequent freeze,
inspection and total CPU. No consistent reduction in
cold freeze latency.

In a separate six pairs with a 2 ms timer, GC and
I/O sampling (`ws-final-io`), first freeze went in
the other direction, 5,735 → 5,167 ms. Preparation
was slower in four, 4,574 → 5,123, 0.86 (0.71–1.08,
SD 0.159), though CPU fell in every pair. The largest
timer gaps on freeze, repeat and preparation fell from
97.80, 75.90 and 47.03 to 10.28, 9.13 and 5.62 ms.
Ratios 9.45, 9.53 and 8.43, all 18 lower. Loop p99
was 2.00 → 1.95, 3.51 → 2.63 and 1.84 → 1.87.
Through exit 19,964 → 18,575, CPU 30,338 → 28,334,
peak 436 → 408 MiB. This probe did not wrap individual
filesystem calls. Use `COUNT_IO=yes` separately to
locate the long waits.

`ws-final-example` adds an almost 16 MiB asset to
3,000 files with setup. Edit one file and change
another between inspections, restoring the mtime.
Six pairs. Inspection 3,996 → 1,824 ms, 2.17×
(1.83–2.86, SD 0.344), patch 2,278 → 2,070, 1.10×
(1.00–1.16, 0.054). The worst timer gaps on the two
previews fell from 34.32 and 32.25 to 22.40 and
20.46 ms. First freeze 2,100 → 2,005, prepare 2,370
→ 2,361. Through exit 12,614 → 10,018, 1.25×
(1.03–1.46, 0.141), CPU 18,215 → 14,177, peak
429 → 412 MiB. All six faster through exit.

#### The same checkout with a real worker

`wh-stream` and `wh-loop` repeat the worker protocol
above, using the SDK faux provider in-process and
loopback in a supervised process. Each has one worker,
three requests, the same five successful tools, a
checked session and confirmed cleanup. Six pairs
per backend. Repeat with the default shared checkout,
no setup or patch, in `wh-shared` and `wh-external`.
Medians in ms. The first two gaps and the time from
first request through outcome include provider work.

| Boundary | Worktree, in-process | Worktree, process | Shared, in-process | Shared, process |
| --- | --- | --- | --- | --- |
| Freeze | 5,404 → 5,909 | 5,827 → 5,730 | 3 → 3 | 3 → 3 |
| Materialization | 2,954 → 3,466 | 2,835 → 2,783 | — | — |
| Setup intent to outcome | 327 → 343 | 319 → 334 | — | — |
| Prepare incl. setup | 4,534 → 5,123 | 4,455 → 4,312 | 5 → 5 | 5 → 5 |
| Command to first request | 10,075 → 11,216 | 11,058 → 10,945 | 92 → 84 | 839 → 854 |
| First gap | 28 → 27 | 41 → 41 | 28 → 27 | 41 → 41 |
| Second gap | 53 → 40 | 74 → 63 | 49 → 38 | 75 → 63 |
| First request to outcome | 119 → 108 | 165 → 154 | 111 → 100 | 164 → 150 |
| Cleanup | 4 → 4 | 185 → 185 | 3 → 3 | 193 → 185 |
| Outcome to settlement | 21 → 24 | 200 → 202 | 17 → 17 | 208 → 200 |
| Command to settlement | 10,213 → 11,438 | 11,429 → 11,304 | 222 → 199 | 1,203 → 1,204 |
| Notice after settlement | 2.9 → 2.9 | 2.8 → 2.7 | 2.9 → 2.6 | 2.6 → 2.7 |
| Loop p99 | 2.36 → 1.98 | 1.98 → 1.94 | 7.12 → 7.00 | 2.67 → 2.49 |
| Maximum loop delay | 96.6 → 14.8 | 98.6 → 13.5 | 12.3 → 8.3 | 7.8 → 7.3 |
| Preview | 1,675 → 1,376 | 1,615 → 1,319 | — | — |
| Apply | 4,021 → 3,847 | 4,009 → 3,287 | — | — |
| Roll back | 431 → 366 | 433 → 358 | — | — |
| Through exit | 20,069 → 18,242 | 19,209 → 19,370 | 1,717 → 1,681 | 2,668 → 2,607 |
| CPU | 25,984 → 24,720 | 27,169 → 25,793 | 2,245 → 2,222 | 3,579 → 3,438 |
| Peak MiB | 514 → 492 | 548 → 531 | 204 → 204 | 479 → 481 |

In-process worktree materialization lost four times.
Paired 0.91 (0.71–1.12, SD 0.175). First request
0.97 (0.79–1.35, 0.203), three wins. Through exit
1.03 (0.95–1.20, 0.107), three wins. In a process
1.02 (0.77–1.07, 0.110), five wins to first request,
1.01 (0.83–1.19, 0.133), three through exit. Shared
checkout through exit 1.02 and 1.01, four wins each.
A faster clock after the first call doesn't get back
the time spent on the checkout.

Across the 12 worktree pairs, lower peak, lower CPU,
shorter preview and smaller maximum loop delay every
time. Delay ratios 6.59 (1.04–6.90, SD 2.307) and
7.41 (1.19–10.92, 3.153). Every check matched within
each series. At most 116 descriptors, no survivors.

#### Separate the cost of hashing large files

`lab/pl-hash.py` tests where to yield between 1 MiB
blocks on owned inputs of at least 2 MiB. Keep Git
prefixes and both object formats. Pairs here are
exploratory. `pl-shape` checks smaller trees and
`pl-comparison` uses the 768-file, two-reader input
probe. Three rotations, medians in ms on the
overlapping calls. CPU belongs to the host.

| Change from c2f5c86 | Time | CPU | Input p95 | p99 | Worst |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 1,057 | 845 | 7.45 | 13.70 | 17.93 |
| Yield once per digest | 864 | 843 | 5.25 | 10.17 | 14.93 |
| Slice capture | 1,070 | 923 | 4.12 | 10.53 | 16.01 |
| Carry digest into spill | 1,046 | 859 | 7.08 | 13.70 | 18.94 |
| Both and slice preview | 935 | 851 | 1.88 | 10.38 | 16.66 |
| Also slice artifact reads | 1,027 | 846 | 1.35 | 6.13 | 9.81 |
| Also slice Git blobs | 1,021 | 874 | 1.24 | 4.96 | 10.15 |
| All except digest reuse | 1,082 | 926 | 1.61 | 5.78 | 9.99 |
| All with 512 KiB slices | 1,001 | 935 | 1.04 | 5.69 | 10.82 |
| All with 2 MiB slices | 1,083 | 953 | 1.71 | 6.00 | 8.82 |
| Web Crypto | 1,144 | 1,032 | 9.46 | 17.78 | 21.81 |

In `pl-again`, two rotations with only 64 files
and a nearly 16 MiB asset, adding Git slicing cut
p99 from 9.39 to 6.52 but increased inspection time
699 → 821. Web Crypto again had the highest p99
(21.55). `pl-integrity` matched on six variants,
including loss of ownership and corruption. Continue
with the reader and the wrapped materialization case
before deciding. Avoid borrowing mutable buffers
over an await.

#### What holds up a large copy?

`wt-count/by-layer` has three diagnostic pairs on the 10,000-file
worktree. Each pass through preparation still did 10,000 file
syncs and 10,000 directory syncs. Materialization took
6,214 / 4,390 / 4,959 ms on release, 4,133 / 3,016 / 4,014
on `p5-master`. On freeze, 319 groups of 10,011 publications
occupied 3.6–5.6 s on release and 3.6–7.0 s on the branch.
The calls within each group overlap. A single file sync
took up to 605 ms on release in preparation. Keep the
unmodified benchmark above for the comparison.

`lab/pm-copy.mjs` timestamps input in a child every 2 ms
during materialization. Check every mode and digest, edit
the destinations and recheck the original files. The
memory reader loads all sources first. Compare input,
CPU and full process time as well as the copy interval.
Four 64 MiB files, wrapped reader, three rotations
in `pm-move-disk`. Under `pm-low/pm-profile-1` 31% of
samples landed in hash updates and 16% in Buffer construction.

| Change at c2f5c86 | Copy ms | CPU ms | Worst timer ms | Input p95 / p99 ms |
| --- | ---: | ---: | ---: | ---: |
| Release | 597 | 611 | 60 | 50 / 57 |
| Verify a private copy | 722 | 789 | 92 | 79 / 87 |
| Yield once before the copy | 918 | 791 | 90 | 75 / 86 |
| Slice the second digest only | 865 | 816 | 65 | 53 / 61 |
| Slice both digests | 723 | 802 | 32 | 22 / 28 |
| Hash as the file arrives, slice the second digest | 656 | 725 | 31 | 22 / 29 |
| Read straight into final storage | 692 | 801 | 31 | 22 / 29 |
| Yield during the copy | 666 | 797 | 6 | 0.38 / 0.60 |

Reject the last row. A reader could reuse the source
between slices. `pm-guard` also rejected borrowing the
array without copying. Try preparing private pages before
reading, then snapshot in one step, then hash in slices.
In three rotations of `pw-memory` (same four files)
the worst timer went from 61 ms to 34 with sliced hashing,
33 with reuse alone and 6 with prepared pages and reuse.
Peak process RSS sampled before the oracle went from
468 to 405 MiB. In `pw-small`, input p95 was already
under 2 ms with sliced hashing on 64 × 4 MiB wrapped
reads. Preserve batching on these. Time varies with
filesystem stalls. Repeat after fixing the reader boundary.

#### A byte copy can share storage

`pw-adapter` reproduced a wrong worktree file on v0.2.2
and the branch. A custom port returned a Uint8Array whose
`valueOf()` exposed the backing ArrayBuffer. `Buffer.from`
followed that conversion and verified a view of the
reader's storage. A write hook then changed the bytes
before Piñata wrote them. A second case in checkout
retention needed only an ordinary reused buffer.
`logs/pw-red-*` reproduced six failures and one passing
control on each of Node 22.19, 24.19 and 26.14.

`a0f3f64` takes private copies directly from typed
arrays before verification and before queued publication.
That also protects restored conversations, the byte
comparison behind a warm page, setup, skills and
included files. Only selected Git blobs need to outlive
the object ID check. The exact built-in file reader
already owns its result. Wrapped ports still run.
`logs/own-view-*` has all seven cases passing on
all three runtimes, 504 focused tests, package,
type, format, lint, API and reference checks.
`own-view-guard-*` has 18 probes per runtime.
`own-view-patch` covers corruption, missing blobs,
interrupted cleanup, cancellation and another good preview.
Three rotations of `own-view-compare` gave 1,075 → 1,177 ms
first preview and 1,117 → 987 ms for two concurrent previews.
This is a correctness fix.

#### Prepare the destination before calling a custom port

In `px-disk` and `px-memory` I reversed the changes
individually for the same four 64 MiB files. Three
rotations per fixture. The first row keeps the
required ownership fix. Later rows add a pipelined
file read and sliced hash. The last three vary the
destination. Peak is process MiB before the oracle.
`lab/px-build.py` has the variants.

| Variant | Disk CPU ms | Disk worst timer ms | Disk input p95 / p99 ms | Memory CPU ms | Memory peak | Memory worst timer ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `pw-good` | 936 | 99 | 79.79 / 95.14 | 410 | 469 | 61 |
| `px-source`, pipeline only | 837 | 65 | 45.61 / 60.17 | 413 | 469 | 61 |
| `px-alone`, both hashes sliced | 897 | 40 | 18.01 / 31.49 | 415 | 470 | 33 |
| `px-area`, reuse only | 677 | 33 | 0.89 / 20.06 | 250 | 404 | 30 |
| `px-single`, prepare only | 908 | 9 | 1.02 / 3.30 | 383 | 481 | 6 |
| `px-pages`, prepare and reuse | 751 | 10 | 0.97 / 4.82 | 284 | 405 | 6 |

The first fault into each page accounted for much of
the remaining pause. Prepare pages in 1 MiB steps
before asking a wrapper for bytes. Copy once on
receipt with no intermediate await. Digest the owned
view in slices. Reuse only across drained single-file
batches in this materialization. No sharing among
workers. Cap the eager allocation at 64 MiB. Larger
custom inputs still require one uninterrupted copy
and can stall, especially on first touch. A direct
file reader needs none of this scratch space.

`py-{wrapped,memory,direct,small,short}` use Btrfs
and six fresh-process rotations of release, `pw-good`
and `py-share`. These are the pilot results before
hardening the size check. The release saved CPU
and memory by leaving the reader in control of bytes
after verification. Do not use it as the correctness
oracle on a mutable port.

| Reader and files | Copy ms | CPU ms | Peak MiB | Worst timer ms | Input p95 ms | Input p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Wrapped 4 × 64 MiB | 976 / 1,338 / 687 | 599 / 810 / 624 | 152 / 215 / 218 | 60 / 91 / 6 | 46 / 73 / 0.88 | 56 / 86 / 3.64 |
| Memory 4 × 64 MiB | 582 / 379 / 559 | 212 / 394 / 253 | 340 / 467 / 404 | 32 / 61 / 6 | 23 / 54 / 0.56 | 28 / 59 / 3.39 |
| Direct 4 × 64 MiB | 658 / 287 / 286 | 604 / 281 / 282 | 151 / 86 / 86 | 60 / 5 / 5 | 50 / 0.27 / 0.29 | 57 / 0.34 / 0.35 |
| Wrapped 64 × 4 MiB | 1,008 / 866 / 615 | 890 / 993 / 1,041 | 117 / 150 / 155 | 9 / 9 / 6 | 4.01 / 4.93 / 2.40 | 7.24 / 7.67 / 4.09 |
| Wrapped 512 × 64 KiB | 290 / 226 / 267 | 306 / 306 / 340 | 97 / 108 / 107 | 6 / 6 / 6 | 2.17 / 2.43 / 2.44 | 2.89 / 3.50 / 3.64 |

The 64 MiB wrapped file input p95 ratio to release
was 48.46× (24.66–56.38, SD 11.99, six wins).
Through initial loads, checking, user edits and exit,
1,931 → 1,500 ms (1.21×, 0.97–2.33, SD 0.59,
five wins). With sources already in memory the
input ratio was 36.49× (12.26–62.47, SD 17.69,
six wins), but through exit 1,600 → 1,643 ms,
0.97× with only two wins. Timing against the
ownership fix was even less convincing for this
case. Repeat on tmpfs and recheck small files.

#### Check every byte even when a view lies about its length

I kept the stale suffix test in
`test/engine/rewrite-copy.test.ts`. After a successful copy a
port returns one byte less and shadows `byteLength` with
the expected size. The last byte left over from the prior
file completes the digest. `logs/py-red-*` reproduced
the erroneous success on 22.19, 24.19 and 26.14.
`py-fit` checks the intrinsic typed array length before
copying. It releases large scratch when a multi-file
batch starts. A whole file at least 2 MiB uses the same
streaming verifier as a window, including EOF and the
final reference check. No new cache or disk format.

`logs/copy-hardened-*` passed check, 507 focused
cases, eight targeted on each Node line, API, reference,
installation and docs. `py-accepted-*` reran the
18 fault and ownership cases. `py-shm-*` use the same
Btrfs sources and a fresh tmpfs destination per process
(`lab/py-shm.mjs`). Six rotations, same three columns
as above, with `py-fit` last. All 180 Btrfs and tmpfs
samples agreed within each fixture on every digest
and passed inode, mode, independent edit and source
checks. No observed survivors.

| Reader and files | Copy ms | CPU ms | Peak MiB | Input p95 / p99 ms on release | Input p95 / p99 ms on branch | Full elapsed ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Wrapped 4 × 64 MiB | 598 / 691 / 491 | 705 / 862 / 662 | 152 / 216 / 218 | 52.16 / 57.64 | 1.03 / 3.99 | 1,546 / 1,648 / 1,380 |
| Memory 4 × 64 MiB | 236 / 367 / 298 | 239 / 460 / 320 | 339 / 467 / 404 | 27.59 / 29.44 | 3.65 / 6.82 | 1,400 / 1,498 / 1,523 |
| Direct 4 × 64 MiB | 555 / 352 / 354 | 639 / 360 / 362 | 151 / 86 / 86 | 51.62 / 56.61 | 0.26 / 0.31 | 1,435 / 1,221 / 1,260 |
| Wrapped 64 × 4 MiB | 403 / 478 / 484 | 750 / 890 / 965 | 133 / 165 / 152 | 5.67 / 8.09 | 3.12 / 4.59 | 1,040 / 1,110 / 1,105 |
| Wrapped 512 × 64 KiB | 92 / 94 / 98 | 194 / 188 / 210 | 97 / 109 / 109 | 2.44 / 2.72 | 2.96 / 3.83 | 405 / 416 / 431 |

For 64 MiB wrapped files input p95 improved 50.11×
(38.56–56.05, SD 6.78), copy 1.17× (1.13–1.37,
SD 0.09), full elapsed 1.06× (1.04–1.26, SD 0.09).
All six improved. Worst timer 61 → 6 ms. The 203×
input change on direct reads (167–217, SD 17) was
already present before this particular change. After
the oracle, whole family peaks were higher even there,
215 → 279 MiB. The memory reader paid 26% more copy
time than release, lost all six on full elapsed
(0.91×, 0.85–0.97, SD 0.04), but beat the ownership
fix in all six copy intervals (1.28×, 1.18–1.42,
SD 0.10). The 4 MiB case also lost all six on CPU
and copy time to release. Even the smallest case had
higher input p95 on six pairs. Check whether the extra
private copy can cost less across many files.

#### Keep the terminal available while previewing a binary patch

Finish deriving the batch key from the owned file
during capture. For Git that key includes its blob header
and uses the repository algorithm. Check byte equality
too. Publish all siblings together as before. Hash the
preview's private input in slices. If it needs to spill,
publish with that digest through the same immutable
writer. A borrowed Git input still has to be checked in
one turn. Only the trusted file reader and a private
staging copy can yield during a Git hash.

`px-check` used three rotations of the 13 MiB case.
For two concurrent previews, input p95 / p99 went from
7.42 / 13.74 ms on `pw-good` to 5.73 / 12.82 with the
reader, 1.92 / 6.09 with sliced capture and preview
and 1.31 / 5.33 with digest reuse and Git slicing.
In `pz-solo` reversing just Git slicing moved first
inspection p99 back up from 5.35 to 10.23. Reversing
preview changes too raised parallel p95 from 1.39
to 5.30. Keep both. See `lab/px-build.py` and
`lab/p5-capture-hash.sh`.

`lab/pk-input.mjs`, six fresh rotations per size.
Inspect, make a different edit of equal length,
restore the timestamp, inspect again, then run two
at once. Compare v0.2.2 with `pz-final`. The pipe
and timer run during inspection. Whole family time
also pays for the fixture, checking each tree, cleanup
and exit. Medians in ms except family peak in MiB.
`paired` includes all controls, variability and wins.

| Fixture | Four calls | Parallel input p95 / p99 | Worst timer | Full elapsed | Family CPU | Peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `pz-review`, 768 × 8 KiB and 13 MiB | 4,388 → 2,993 | 5.77 / 13.96 → 1.49 / 5.94 | 22.3 → 11.1 | 4,856 → 3,449 | 7,270 → 5,050 | 593 → 602 |
| `pz-solo`, 64 text files and 16 MiB less 1 KiB | 2,104 → 2,065 | 10.98 / 17.42 → 1.34 / 7.00 | 24.1 → 14.9 | 2,504 → 2,501 | 3,534 → 3,538 | 593 → 582 |
| `pz-small`, 768 × 512 bytes | 2,744 → 2,228 | 1.54 / 6.55 → 0.54 / 2.00 | 16.6 → 8.5 | 3,139 → 2,847 | 4,619 → 3,705 | 544 → 534 |

Parallel input p95 paired ratios were 3.92×
(1.80–8.21, SD 2.21, six wins), 8.58× (5.91–11.01,
SD 2.07, six) and 2.63× (0.99–3.79, SD 1.11, five).
For full elapsed the ratios were 1.39× (1.09–1.61,
SD 0.19, six), 1.01× (0.83–1.19, SD 0.12, four)
and 1.14× (0.97–1.35, SD 0.15, five).

Most of the throughput gain predates this change.
Against `pw-good` the same parallel input ratios were
5.18×, 10.68× and 1.09×, full elapsed 0.98×, 1.04×
and 0.93×. On small inputs the branch lost five pairs
on full elapsed and worst timer. Timed work and family
CPU split three each. No throughput claim against
the earlier branch. The 13 MiB parallel event loop
p99 fell 6.07 → 2.80 in all six pairs.

All 72 samples agreed within each fixture on the
patch digest, Git trees and entry count. The harness
checked HEAD, index, user file and scratch cleanup.
`pz-recovery-*` repeated corruption and uncertain
cleanup on all three Node versions. See
`logs/hashed-preview-*` for check, 508 focused tests,
six per Node line, API, reference, installation and
docs. The new test mutates the port's bytes after
publication and checks both Git identities independently.

### Reuse checkout space only after the writes finish

The extra private copy for a custom reader still hurt the
common case between tiny files and singleton batches. For
64 files of 4 MiB each, try to recover half the extra CPU
without delaying input or trusting the returned storage.
Use the checkout's existing batch boundary. The calls in
a batch reserve separate ranges before the first await.
Only a caller using a custom reader allocates storage.
Each checkout owns its own array, drops oversized arrays
on small batches and never pools more than 64 MiB. It
checks the exact length and copies the borrowed bytes
in one turn. Verification and all destination writes
finish before the next batch can touch those bytes.

In three rotations of `qa-host`, reusing space reduced
median copy CPU from 617 to 326 ms. Pre-touching new
large ranges in slices and using the short digest path
gave 297. In `qa-small` the corresponding results were
1,108, 833 and 941. Keep the slices for input latency
and use the same digest function for every size.
`qa-pool` stopped before a reader call in `qa-guard`.
Node Buffer.fill rejects a final offset past the end
of an uneven range where Uint8Array.fill clamps it.
Drop that variant. See `lab/qa-copy.py` for the other
read and allocation experiments, `qa-retry` for the
reader-only control and `lab/p5-buffer.sh` for the
checks and matched runs.

Six rotations each, Node 26.14, v0.2.2 / `pz-final` /
`qb-complete`. The middle column of each triple
retains all previous protections but only reuses space
for singletons. Custom readers return either a resident
array or a file through a wrapper. Sources on Btrfs,
fresh destinations in shared memory except the last
two on Btrfs. Times in ms. Input p95 measures independent
lines emitted every 2 ms during checkout.

| Run and reader | Copy | Copy CPU | Input p95 | Family to exit | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| `qb-host`, resident 64 × 4 MiB | 193 / 278 / 223 | 256 / 532 / 296 | 3.70 / 4.08 / 1.85 | 1054 / 1157 / 1161 | 414 / 461 / 460 |
| `qb-small`, wrapped 64 × 4 MiB | 393 / 488 / 439 | 741 / 1010 / 847 | 5.33 / 2.74 / 1.92 | 1046 / 1133 / 1096 | 188 / 207 / 198 |
| `qb-tiny`, resident 512 × 64 KiB | 83 / 82 / 74 | 169 / 158 / 144 | 1.68 / 2.00 / 1.69 | 473 / 486 / 476 | 176 / 189 / 181 |
| `qb-short`, wrapped 512 × 64 KiB | 89 / 89 / 88 | 187 / 182 / 179 | 2.13 / 2.60 / 2.20 | 387 / 397 / 387 | 151 / 164 / 158 |
| `qb-large`, resident 4 × 64 MiB | 225 / 279 / 279 | 230 / 301 / 298 | 26.68 / 2.53 / 3.46 | 1368 / 1427 / 1480 | 471 / 535 / 535 |
| `qb-big`, wrapped 4 × 64 MiB | 560 / 498 / 491 | 647 / 663 / 670 | 51.21 / 1.08 / 1.14 | 1415 / 1403 / 1413 | 225 / 279 / 279 |
| `qb-direct`, built-in 4 × 64 MiB | 571 / 398 / 353 | 660 / 408 / 362 | 51.51 / 0.26 / 0.25 | 1505 / 1368 / 1237 | 216 / 279 / 279 |
| `qb-disk`, wrapped 64 × 4 MiB | 905 / 886 / 927 | 971 / 1378 / 1132 | 4.37 / 3.77 / 1.96 | 1568 / 1588 / 1601 | 174 / 205 / 188 |
| `qb-plain`, wrapped 512 × 64 KiB | 235 / 264 / 258 | 334 / 340 / 326 | 2.25 / 2.67 / 2.29 | 589 / 610 / 611 | 150 / 164 / 156 |

For 4 MiB resident / wrapped / wrapped on disk, paired
CPU ratios against the previous safe copy were 1.77× (1.64–2.68, SD 0.39, six wins),
1.18× (1.03–1.55, SD 0.18, six) and 1.11× (0.99–1.56,
SD 0.21, five). The corresponding
input ratios were 2.14×, 1.45× and 1.65× with six wins
each. Disk elapsed split three wins each, 0.95×
(0.72–1.21, SD 0.20). Keep the change. It recovers more
than half the excess median CPU in all three cases.
Release still took less CPU and memory. At 64 MiB
the earlier changes already account for the gain.
The built-in path bypasses this scratch space entirely.
Do not attribute either control's speed to reuse.

`lab/py-shm.mjs` and `lab/pm-copy.mjs` check distinct
inodes, destination bytes and original data after edits.
All 162 families matched by fixture, none left a child.
See each `paired` for the timer, tails, process CPU and
full distributions. `logs/batch-space-*` covers 509
focused tests, check, reference, API, package, docs and
nine focused tests per Node. `qb-oracle-*` passed 18
adverse cases each on 22.19, 24.19 and 26.14. Added
a reversed-order test with unequal slices, partial
final chunks and an empty file.

### Verify the bytes used for application and recovery

`wi-baseline` uses a temporary checkout, one output
and a custom artifact port, including subarrays,
wrong bytes, equal-length substitutions, reference
edits, early EOF and a refused read. In the final
case the port supplies the right contents and reuses
the array on the hook just before staging the write.
On both d5175bc and 87cf329 the output was `edit`
even though the verified bytes were `base`.

A different valid manifest passed its own fingerprint.
A different valid workspace plan passed the root and
assignment checks. In both cases the bytes differed
from the requested digest. Changing the reference in
the reader could also affect later checks on setup
evidence and parent seeds. These cases use adapters
under test, outside the normal file reader.

Try the private byte checks already used by conversation
paging. Preserve error categories and reader binding,
including wrapped file readers. Avoid a redundant hash
and copy only for the precise file reader that verifies
its private buffer. Compare patch throughput and input
delay with ordinary and wrapped reads. Check setup,
recovery, user edits and refusal paths.

The low-level writer probe passes a custom reader
directly. `wj-check` adds the actual checkout artifact
adapter and calls `WorkspaceLayer.prepare` through
release. When the checkout already had a retained
copy, application wrote the expected bytes on both
versions. With a missing copy and a reused source
buffer, it wrote `edit` on release but `base` on 87cf329.
The earlier private-copy change already protects
that fallback. Shared preparation accepted the
alternate plan on both. Across all 53 checks per
arm, 16 release and 14 branch cases missed the
expected behavior, including conservative refusals
of a valid view. These counts cover repeated cases
at different boundaries.

#### Which copy pays for the hash?

`wl-profile-files/ic-tested-1`, Node 26.14 on
Btrfs. Four changes to one file, 16 MiB plus one
byte, alternating two different artifacts. The
timer here covers `writeApplicationFile`, including
syncs. There is no Git command or journal transition
in this probe. The CPU profile attributes 107 ms
to SHA updates. Existing checkout bytes account
for 47 ms. Verifying the new contents takes 30 ms
in the caller and 30 ms in the artifact reader.
They both hash the same bytes.

Compare three ways to avoid blocking input.

1. Take the verified result of the checkout
   reader directly. Identify the precise function
   by identity, as for the run's file reader. No
   new capability for a wrapped or replaced read.
2. Yield between parts of the hash on the already
   allocated file. The temporary and final buffers
   still have to be allocated and filled.
3. Verify while reading. A check of the existing
   checkout only needs its length and digest, so
   keep two blocks and reuse them. Start the next
   read before hashing the current block. Keep
   the final length, identity, path, mode and
   change checks on the open destination.

`wm-stress` repeats the probe with 64 MiB plus
seven bytes. Four reads of retained artifacts,
then four writes as above. An independent process
sends numbered lines every 2 ms. Tail is p99
from sending a line to receiving it during the
write phase. One process per prototype, ms.

| Change from 87cf329 | Reads | Writes | CPU for writes | Tail |
| --- | ---: | ---: | ---: | ---: |
| None | 419 | 974 | 1,161 | 54.32 |
| Private copies at remaining boundaries | 541 | 1,135 | 1,424 | 59.21 |
| Plus exact checkout reader | 295 | 947 | 1,154 | 29.77 |
| Instead slice both retained and destination hashes | 538 | 1,094 | 1,370 | 27.92 |
| Both | 300 | 868 | 1,070 | 0.54 |
| Both, verify retained contents while reading | 214 | 772 | 988 | 0.90 |

`lab/wm-build.py` and `wm-verify-*` cover
all 53 adapter checks for each design on Node
22.19, 24.19 and 26.14. `wm-wide-*` includes
profiles with file, wrapped and reused views.
`wm-narrow` keeps 4 KiB reads in the comparison.

#### Do we need a whole buffer to check a destination?

`wn-wide`, same large fixture, three trials.
Medians, ms for four writes. All designs check
the full SHA and read through EOF.

| How to read the files | Wall | CPU | Input p99 |
| --- | ---: | ---: | ---: |
| Previous best, full destination | 784 | 984 | 0.94 |
| One 512 KiB block for destination | 544 | 636 | 0.98 |
| Two alternating blocks | 527 | 613 | 0.92 |
| Two blocks and read directly into result for full artifacts | 541 | 723 | 0.60 |
| Same with one shared file loop | 491 | 709 | 0.61 |
| Same with 2 MiB blocks | 485 | 720 | 2.38 |

A separate request into each slice of the
output saved some wall time and cost at least
96 ms more CPU. Keep the alternating blocks
for both paths. In `wn-wrapped`, using the
same reader behind a wrapper still caused a
pause while copying the borrowed view. Preparing
the pages of the private destination in 1 MiB
slices *before* requesting the view took p99
from 16.47 to 2.52 ms during five 32 MiB reads.
Wall 286 → 282 ms, CPU 490 → 485. The copy
after receiving the bytes must remain immediate.
Retain the checkout buffer's 64 MiB ceiling on
advance allocation. `wn-reuse-view` also reads
successive artifacts through one recycled view.

Test this combination separately. Check busy
input as well as CPU, peak memory, close and
exit on both small and large files. Repeat with
the actual store, its Git helper and recovery
journal. In particular, change the staged file
after the write, after sync and before rename.
Check the first bytes that reach the user's
checkout as well as the state after recovery.

#### Private bytes and alternating blocks together

In the first integration I moved a checkout slice
from Uint8Array to Buffer. Its fill still asked for
a full MiB at the end of every file. Buffer rejects
an end past the boundary. Three existing tests failed
on uneven sizes, including two on all three Node
versions. `logs/wn-out-of-range.patch`,
`logs/wn-checked-*`. The fix shares the bounded
loop with the new reader and keeps the abort check
before borrowing the contents.

`logs/wo-checked-*` passed check, 540 focused tests
on Node 24.19, 25 focused results each on 22.19,
24.19 and 26.14, API, reference, scripted package
and docs commands. Vale selected no prose. The
new combination (`wn-good`) passed all 53 checks
in `wn-outcome-*` on each runtime. `wn-pw-*` and
`wn-file-*` repeat the materialization and
recycled-view probes on each.

`lab/p5-window-pairs.sh`, six fresh rotations per
workload, Node 26.14 on Btrfs. Medians in ms from
v0.2.2 to the candidate. Read the manifest three
times. Alternate two contents eight times through
the source, retain both, read eight times from
checkout storage, then write the destination four
times. The last column uses four reads per reader.
The 16 MiB files have one extra byte, the 64 MiB
files seven extra. Check the last contents, edit
them and verify refusal to remove the file. The
whole process includes setup, checks, reporting,
an independent input process and shutdown.

| Metric | File | Wrapped file | Recycled view | 64 MiB file |
| --- | ---: | ---: | ---: | ---: |
| Source reads | 168 → 100 | 167 → 199 | 175 → 218 | 417 → 223 |
| Input p99 during source reads | 15.70 → 1.40 | 16.18 → 3.09 | 20.59 → 6.33 | 57.19 → 1.22 |
| Checkout reads | 159 → 86 | 157 → 92 | 166 → 91 | 430 → 219 |
| Writes | 199 → 134 | 201 → 131 | 201 → 133 | 991 → 511 |
| CPU for writes | 267 → 179 | 278 → 180 | 266 → 187 | 1,174 → 620 |
| Input p99 during writes | 13.95 → 2.16 | 14.51 → 2.30 | 15.24 → 2.14 | 55.81 → 0.97 |
| Whole process | 1,087 → 803 | 1,108 → 918 | 1,110 → 964 | 2,835 → 1,695 |
| CPU | 1,491 → 1,194 | 1,515 → 1,386 | 1,501 → 1,462 | 3,367 → 2,211 |
| Peak sampled MiB | 308 → 276 | 308 → 293 | 332 → 295 | 275 → 274 |

`wo-files`, `wo-wrapped`, `wo-reuse` and
`wo-stress`. The last one's paired write speedup
was 1.93× (1.89–2.02, SD 0.05). Input p99
during writes improved 57.94× (54.06–64.45,
SD 3.57). Whole process 1.68× (1.64–1.71,
SD 0.03). All six pairs improved. Compared with
87cf329 alone these were 1.95×, 57.60× and 1.56×.
These are input and file timings for the low-level
writer. The complete application also checks the
repository, selection, journal and final destination.

The private copy costs time on both custom ports
in all six pairs. They can recycle a view after
a read. Bypassing that copy gave the wrong contents
in the adapter test. Peak also rose from 276 to
293 MiB against 87cf329 in `wo-wrapped`.
The 4 KiB workloads use 1,024 reads. Whole process
326 → 324 with files, 325 → 328 with the wrapper,
peak 146 → 148 and 145 → 151 MiB. No clear small
file speedup. All 108 processes in the six series
agreed on checks within their workload and left no
observed descendants. See `wo-short` and `wo-retry`.

To check checkout buffer reuse, repeat the earlier
materialization probes, six rotations each. Times
below compare 87cf329 with the new reader. On
tmpfs, four 64 MiB copies took 257 → 256 ms
from memory, 328 → 332 from the built-in reader.
Wrapped reads of 64 × 4 MiB took 429 → 420 ms.
The same wrapper on Btrfs took 870 → 975 ms
(CPU 954 → 975). Paired wall ratios spanned
0.54–1.79. With 512 × 64 KiB on disk, p99 input
delay rose 2.71 → 2.97 ms, slower in all six
pairs. `wo-shm-{large,wrapped,tiny,direct}`,
`wo-disk`, `wo-plain`. All 108 agreed on content
within the series and left no observed descendants.
Repeat the disk comparison to separate changes in
the read path from variance in durable writes.

#### Eighteen disk trials with a wrapped reader

`wr-disk`, `wr-plain` add 12 rotations each.
`wr-all-*` has both series and the mapping to
their inputs. Node 26.14, Btrfs, v0.2.2 →
87cf329 → adf7266. The read wrapper delegates
to the built-in file reader. It still requires
a private copy and a digest check since the
caller doesn't own returned buffers. The test
compares every inode, mode and digest. It edits
every destination and checks the original again.

| Files | Copy ms | Copy CPU ms | Pipe p99 ms | Exit ms | Exit CPU ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 64 × 4 MiB | 1,210 → 1,330 → 1,322 | 880 → 957 → 981 | 6.84 → 2.20 → 2.14 | 1,812 → 1,952 → 1,895 | 1,673 → 1,833 → 1,865 | 176 → 190 → 189 |
| 512 × 64 KiB | 432 → 315 → 380 | 297 → 286 → 291 | 2.68 → 2.83 → 2.97 | 734 → 614 → 679 | 713 → 704 → 714 | 152 → 156 → 156 |

For 4 MiB inputs versus release, paired copy
0.92× (0.26–3.27, SD 0.619), exit CPU 0.89×
(0.80–1.00, 0.057), input p99 2.99×
(1.74–3.64, 0.612). CPU and input went in
opposite directions in all 18 pairs. The last
change alone gave 1.03× copy, 1.00× exit CPU
and 1.00× input. For the short files, 1.13×
copy versus release (0.36–3.26, 0.694), input
0.92× (0.63–1.23, 0.183). The last change
slowed input in 13 of 18 pairs. Against
v0.2.2, memory rose in all 18. Separate
verification, allocation and the extra snapshot
from the time to write and sync.

#### Did the wrong bytes ever reach the checkout?

`wp-edits` uses the actual store and its snapshot
fixture. Replace, truncate or edit the final byte
of Piñata's private staging file at three points.
The points are just after writing, just after
sync and just before rename. The source artifact
was correct in every case.

On v0.2.2, 87cf329 and the reader candidate,
all nine changes reached the checkout. The final
check detected the conflict too late. The operation
remained pending and a new owner correctly refused
to overwrite a third version. In three controls
that edited the checkout directly, all owners kept
the edits. Three unmodified controls applied and
rolled back. This requires interfering with a
private file during application. There was no
unexpected write on an ordinary successful path.

`wp-check-*`, `wp-large-*` compare saved snapshots
and selection from a real worktree. Check the Git
index, every changed byte, unrelated files, the
recorded patch, retry of the snapshot request,
inspection after reopening, rollback and staging
contents. The fixture runs Git directly. Its
helper doesn't charge production supervision.

`lab/wq-build.py` tries comparing the still-open
file against the verified buffer, reopening it for
a second hash and reopening it for a direct byte
comparison. Check modes and identity through the
pre-rename hook. All three caught the nine changes
before publication and could complete the pending
operation on reopen. `wq-guards` covers 60 cases
including a fourth build with single-file recovery
preflight performed in the writer. The helpers
check every path up front in multi-file operations
to avoid changing one path before finding a later
conflict. With one change, the writer can perform
that exact check when it reads the path.

`wq-size`, two rotations. Low-level writes
took 503 ms with the reader change alone,
544 comparing bytes through the descriptor,
632 with a second hash and 541 reopening
for comparison. CPU 610, 658, 776 and 658 ms.
A reopened path needs a second safe open and
identity checks. Prefer the original descriptor.
In `wq-one`, `wq-worktree` and `wq-short`,
two trials each, moving just the single-path
preflight and comparing on the descriptor gave
443 → 434, 558 → 548 and 445 → 446 ms over
the patch commands. The first two have one
16 MiB change. The third has 16 short files.
Too much variation for a timing claim. Expand
the tests to link substitution and rollback.

#### Check the copy before replacing the checkout

f338bda keeps the staging descriptor open
through the last source and destination checks.
Read from byte zero even though the write left
the offset at EOF. Compare the whole copy with
the verified artifact, including the first byte
beyond its expected end. Check permissions, link
count, the directory chain and the identity of
the name to be renamed. Check cancellation again
before removal or replacement. A single changed
file gets the recovery preflight in the writer.
For two or more, check **all** paths before
resuming work on the first one, as before.

These checks catch a change up to the last
observation. They do not make the check and
rename atomic with respect to another process.
The original conflict check after application
and prior to the terminal record remains necessary.
A failed attempt keeps both the staging evidence
and the journal. Never use that old copy to
finish an interrupted operation.

`logs/wu-before-*` failed seven new tests on
all three runtimes before the fix. They include
a final-byte edit on apply and replacement with
an identical file on rollback. `logs/wu-checked-*`
passed check, 550 focused tests, API, reference,
prose, installation and 20 selected tests per
runtime. `wu-stage-*` repeated the 15 cases
on 22.19, 24.19 and 26.14. No modified stage
reached the checkout. A fresh owner could
finish all nine interrupted applications and
still refused to replace all three user edits.
`logs/wu-last-*` repeated check and 17 tests
per runtime after adding empty-file creation
and cancellation at removal. Linux only. The
new hard link, mode and directory link tests
need POSIX. `logs/tree-wu-ready-f338bda6.json`
matched the code in these timing trials.

`wu-{snapshot,worktree,batch}`, then
`wv-{snapshot,worktree,batch}` in reverse
order. `wv-all-*` maps back to the two sets of
six rotations. Node 26.14, Btrfs. Same direct
Git fixture as `wp-flow`. Compare v0.2.2,
1efd9c1 and f338bda. One 16 MiB + 1 byte change
or 16 changes of 93 bytes. Commands sum apply,
inspection, retry for a saved snapshot, first
inspection on reopen, rollback and inspection
after rollback. Exit also charges initialization,
fixture creation, content checks, reopening and
shutdown. Times in ms, peak RSS in MiB. Ratios
are medians of the 12 release pairs, range,
sample SD and wins.

| Work | Release | Before staging check | With check | Paired |
| --- | ---: | ---: | ---: | --- |
| Snapshot apply | 242 | 193 | 192 | 1.27× (0.67–1.66, 0.221) 11 |
| Snapshot rollback | 164 | 106 | 94 | 1.75× (1.59–1.85, 0.081) 12 |
| Snapshot commands | 628 | 436 | 421 | 1.50× (1.06–1.66, 0.167) 12 |
| Snapshot exit | 1,137 | 945 | 935 | 1.21× (1.02–1.33, 0.080) 12 |
| Worktree apply | 440 | 434 | 434 | 1.00× (0.84–1.08, 0.070) 6 |
| Worktree rollback | 175 | 105 | 97 | 1.85× (1.29–2.00, 0.230) 12 |
| Worktree commands | 704 | 584 | 566 | 1.22× (0.98–1.31, 0.094) 11 |
| Worktree exit | 1,094 | 970 | 954 | 1.13× (0.98–1.24, 0.066) 11 |
| Short files, commands | 674 | 500 | 490 | 1.39× (1.28–1.57, 0.082) 12 |
| Short files, exit | 1,115 | 934 | 916 | 1.22× (1.09–1.36, 0.073) 12 |

For those three cases, release → f338bda
through-exit CPU was 1,397 → 1,162, 1,362 →
1,211 and 1,113 → 913. Peak 212 → 211, 208 →
196 and 157 → 155. Worst loop delay across
commands, median of runs, 22.1 → 7.5, 16.8 →
8.2 and 6.6 → 6.3 ms. No clear difference in
worktree apply. The preceding branch already
had most of the savings. Relative to that build
the changes gave 1.03×, 1.01× and 1.05× over
all commands. All three ranges straddle parity.

The extra read costs time. `wu-stress` isolates
four low-level replacements with 64 MiB + 7 bytes
each, no Git. Six rotations, 989 → 513 → 545 ms.
Relative to 1efd9c1, 0.93× (0.77–1.22, 0.148)
and CPU 609 → 645 ms, higher in all six.
Against release 1.84× (1.47–1.88, 0.156), CPU
1,157 → 645, longest loop delay 59.6 → 1.89 ms,
p99 on the independent 2 ms input pipe 55.39 →
0.92 ms, 59.97× (47.18–63.95, 6.32). Exit
2,827 → 1,755, CPU 3,308 → 2,207, peak 276 →
275. `wu-files` at 16 MiB + 1 byte gave 207 →
140 → 161 ms. `wu-small` at 4 KiB with the
wrapped reader had a 0.97× paired result through
exit, CPU 376 → 400 and peak 145 → 151 versus
release. These cases include manifest and reader
work in whole-process measurements. Every arm
agreed on the checks. Up to 63 descriptors across
the six timing cases and no observed survivors.
Test a descriptor copy from the retained artifact
on Linux. It still has to verify the actual
destination, preserve the mode and support
legacy imports and custom ports.

## Terminal responsiveness

Start with the last stop's open issue. Running arrived
later relative to its transition in all seven live Pi
pairs, even though composition took less CPU. Repeat
the exact eight-worker trace before changing the UI.
Extend it to 32 and 64 in separate, named scenarios.
Keep the original workload, budgets and profiles.

1. Separate injection to handler, handler to render
   request, composition, and receipt of the last byte
   of the corresponding terminal update. Retain the
   **100 ms p95** input-to-request gate. Aim for a full
   update within 50 ms at p95 on navigation and within
   100 ms on visible activity. Check every selected row.
   Count coalesced changes and missed frames separately.
   The terminal emulator and physical monitor add delay.
2. Look for history-dependent work while fresh events
   arrive. Profile input on live and saved runs with
   1k, 10k, 50k and 100k older assignments. Try a local
   change and a different way of projecting the visible
   rows. Seek 10× on a real interaction beyond 10 ms.
   Include the first view, closing, retained memory and
   the cost of invalidating any index.
3. Exercise conversation switching, wheel and keyboard
   scrolling, editing, dependency navigation, messages,
   inspector updates, recent runs, disconnects and
   recovery. Compare the real Pi overlay to the
   standalone viewer. Test regular and reduced motion
   at 120, 60 and 30 columns. Check saved and live
   access, exact identity, percentages and tool colors
   with both native theme polarities.
4. Keep an optimization only after comparing complete
   output and state. That includes drafts, selection,
   focus, all entries and controls, completion effects
   and candy. Repeat bad cases with fault injection.
   Keep visible changes supported by direct inspection
   of terminal frames.

### The next Fleet update in a real terminal

`ui-eight` repeats the seven interleaved pairs of
`ux-8` on v0.2.2 and `c2f5c86`. Same trace and input
schedule as `ship-v2-interactive`, Node 26.14, native
Pi 1.10, repository SDK 1.5, scripted streams. Include
the warmup and idle period in the host totals. Match
each of 943 composed frames to all 40 rows as of the
corresponding synchronized update in the PTY. In each
process connect each worker to its three actual calls.
Observe one snapshot, 273 committed revisions in order,
160 progress events and 3,000 activity updates.
Verify Down, Down, Up, Up against the selected worker
and the visible row each time.

`requests.txt` gives pooled p95 for 28 keys per side.
Handler to request 0.355 → 0.345 ms. From the PTY write
to the corresponding output bytes 9.12 → 3.92 ms.
The worst key took 12.71 → 8.94 ms. A committed event
to the first frame covering it, pooled over 1,911
events, took 32.65 → 27.38 ms at p95. Median 249
revisions per session shared a frame with later work.

`lab/ui-pair.py`, `ui-series.json` and `ui-pairs`
keep whole processes as the units of comparison.
For a p95 of four keys or eight workers, each session
contributes its worst value. Times in ms. Ratios are
paired medians with range, sample SD and wins.

| Measurement | Release | Branch | Paired |
| --- | ---: | ---: | --- |
| Injection to handler p95 | 4.34 | 2.43 | 1.78 (1.14–3.14, 0.680) 7 |
| Handler to request p95 | 0.324 | 0.303 | 1.07 (0.78–1.28, 0.180) 4 |
| Injection through request p95 | 4.64 | 2.72 | 1.68 (1.12–2.94, 0.622) 7 |
| Injection through output p95 | 5.72 | 3.58 | 1.54 (1.03–2.56, 0.524) 7 |
| Commit to covering update p95 | 34.27 | 23.71 | 1.36 (0.82–2.41, 0.578) 5 |
| Running to visible p95 | 15.75 | 16.99 | 0.90 (0.76–1.77, 0.341) 3 |
| Settled to visible p95 | 14.80 | 13.73 | 1.08 (0.79–2.69, 0.667) 4 |
| Command to visible Running p95 | 171 | 151 | 1.15 (0.54–2.33, 0.543) 6 |
| Command to visible Completed p95 | 2,034 | 1,927 | 1.04 (0.99–1.12, 0.042) 6 |
| Total composition | 27.00 | 25.09 | 1.11 (0.92–1.30, 0.131) 6 |
| Workload | 2,035 | 1,959 | 1.04 (0.97–1.13, 0.050) 6 |
| Runtime CPU | 1,147 | 1,006 | 1.13 (1.09–1.17, 0.026) 7 |
| Loop p99 | 7.55 | 4.68 | 1.59 (0.93–1.98, 0.381) 6 |
| Through host exit | 10,591 | 10,486 | 1.01 (1.00–1.07, 0.027) 7 |
| Process tree CPU | 5,718 | 5,509 | 1.04 (0.99–1.05, 0.019) 6 |
| Peak MiB | 606 | 608 | 1.00 (0.98–1.00, 0.008) 3 |

Running to event delivery 0.64 → 0.67, delivery to
composition 14.14 → 15.48 at p95. The latter accounts
for most of the remaining wait. Settled to event
delivery was also slower, 0.94 → 1.18 in all seven.
Frames 66 → 67, rows written 504 → 496 and bytes
96,004 → 94,389. All controls stayed within budget.
No execution or cleanup failures. Up to 156 descriptors
and no observed survivors. These times stop at the
terminal stream. The monitor can show a change later.

### Did the activity itself appear?

`lab/ui-audit.py` follows the worker and assignment
on each row, checking that even shortened IDs have
only one possible match. Join each progress ordinal
to the first synchronized frame that actually shows
that action on that row, before the next ordinal.
Count updates replaced before composition, off screen,
visible without a label and visible with a label
separately. Keep per-session counts and distributions
in `row-check.json`, `row-status` and `row-pairs`.
The time starts at the session's millisecond progress
stamp, which can precede delivery to the viewer.

Same seven `ui-eight` pairs. Medians of per-process
p95, ms. Eight workers contribute to the queue column.
A visible time requires an actual label. Do not add
the percentiles.

| Model turn | Start to event | Event to bytes | Start to bytes | Paired start to bytes |
| --- | --- | --- | --- | --- |
| First | 2.55 → 2.70 | 35.50 → 27.66 | 36.49 → 28.61 | Different coverage |
| Second | 34.02 → 69.97 | 13.36 → 10.57 | 40.01 → 74.22 | 0.52 (0.44–1.29, SD 0.349) 2 wins |
| Third | 22.73 → 70.94 | 10.75 → 11.49 | 26.95 → 82.69 | 0.33 (0.26–1.28, SD 0.364) 1 win |

The first label was absent in 8 of 56 cases on the
release, 16 on the branch. Fleet could have live
progress while the last committed phase still said
Preparing. All second and third labels appeared.
The branch spent longer waiting upstream, particularly
on turn three. The short tool actions changed again
before drawing in all 616 cases per side. A covering
frame cannot tell us which activities were visible.

`lab/ui-loaded.py` keeps the scripted provider and
per-worker workload. Add a separate scenario for each
team. Send arrows from the PTY on a fixed clock starting
55 ms after the first worker appears. In `ui-width-*`,
send four at 108 ms spacing per width and resize
120 → 60 → 30 → 120 with real terminal size changes.
In `ui-pressure-64` keep 120 columns and send 32 keys
45 ms apart. These four pilot pairs check the method,
with one observation per build and case. All keys
reached the intended row. Times in ms at p95.

| Workers | Key through request | Key through bytes | Resize through bytes | Running shown | Completed shown |
| --- | --- | --- | --- | --- | --- |
| 8 | 11.98 → 6.89 | 12.97 → 8.05 | 15.66 → 2.68 | 8 → 8 | 8 → 8 |
| 32 | 17.44 → 3.86 | 18.18 → 7.86 | 19.43 → 10.34 | 32 → 32 | 32 → 32 |
| 64 | 18.76 → 8.73 | 19.46 → 9.56 | 22.77 → 22.24 | 34 → 34 | 50 → 48 |
| 64 fixed | 28.59 → 16.61 | 30.51 → 17.82 | — | 33 → 33 | 58 → 51 |

At fixed width, 33 third turns per side appeared.
Start to event for all 64 was 801 → 571, event
to bytes for visible actions 25 → 13 and start to
bytes 812 → 578. Output grew from 389 to 415 kB.
In the resize run, waiting to see an action includes
waiting to return to a wider layout. The 33 visible
third turns took 933 → 892. Inspected the 64-worker
frames at all three widths, including after restoring
the width. The selection, status, candy and row range
survived. At 30 columns the short ID in the list
matched the full worker name in the header.

Test showing the latest action during Preparing while
retaining the assignment phase. Compare immediate,
deferred, batched and ordinary display requests under
the same key schedule. Trace the operations that
precede each observation. A shorter render interval
alone cannot recover the time before the viewer
receives the event.

### When the second request never appears

The first probe found a regression in the branch.
`lab/uf-count.mjs` shows four running workers. Have
each send a request for a decision or start with one
normal note. Exercise Unfinished and Attention, with
and without retaining each revision. Compare what the
filter and active tab show to the current messages and
the filter definition on the current rows.

In `uf-first` v0.2.2 showed all four. Both the earlier
performance branch (`cc0350f`) and `c2f5c86` missed 12
of 32 updates. Three stale counts in each case where
we did not ask for a retained revision. Six of those
also omitted newly waiting workers from Attention.
The stored requests were intact. The first event forked
the message table. Later events could edit that private
table in place. Both the counts and the visible tree
used the identity of the table to decide whether the
open questions could have changed. Retaining the
revision forced a fresh copy and hid the bug.

### Profile the active view with older assignments

`lab/uf-work.mjs` extends the Fleet navigation fixture.
Use 16 current workers, 140 columns, 38 rows. Include
an older failed assignment every 487 rows and a truncated
one every 1,337. Use a controlled presentation clock.
At each of eight steps emit a committed transition,
compose a frame, move through the list with arrows and
repaint, then repaint again. For Attention, wait for
three questions before moving. Let completion effects
expire at the end. Include structured cloning, opening
and subscription in the initial view. Measure handler
through request and composition separately. Keep raw
samples, selection and frame hashes. This is an in-memory
fixture including the real cursor and reducer. It does
not perform provider work or measure the terminal.

`uf-try-*` starts with 1,000 older assignments and
125 messages. Complete, spare, finished and message
match on both sides. Question and pick show the stale
counts. `uf-prof-*` takes one CPU profile per side
and case. These diagnose work and are too few for speed
claims. Timings on `c2f5c86`, in ms. The two counts
give older assignments and messages in thousands.

| Profile | History | First view | Event p50 / max | Key p50 / max | All steps | Worst 2 ms gap |
| --- | --- | ---: | --- | --- | ---: | ---: |
| Visible finishes | 50 / 0 | 364 | 24.68 / 57.99 | 20.26 / 24.04 | 575 | 164 |
| Switch to finalizing | 50 / 0 | 374 | 0.51 / 23.10 | 0.42 / 2.12 | 38 | 29 |
| Same, Finished tab | 50 / 0 | 431 | 28.89 / 61.17 | 0.47 / 2.04 | 271 | 98 |
| New notes | 1 / 50 | 236 | 13.40 / 31.74 | 0.54 / 2.26 | 138 | 50 |
| New decisions | 1 / 50 | 251 | 15.18 / 40.56 | 0.57 / 2.19 | 165 | 64 |
| Same on Attention | 50 / 50 | 610 | 14.18 / 42.58 | 0.55 / 2.00 | 155 | 59 |

During completion, checking finished status, membership
of the animation and assignment keys took about 80%
of self samples together. Navigating uses rows that can
receive a key, drawing adds the finishing ones. Switching
back and forth involved all assignments. On Finished,
rebuilding the lookup for the selected row alone took
17%. With 50,000 older messages, grouping decisions
took 62–67% of self samples even for a new note.
The first table copy explains much of the initial
20 ms pause on finalizing.

Compare changing just the invalidation key with keeping
a decision index across commits. Also test discarding
layout on each question and forcing copy-on-write before
every message. Require correct decisions even for a
cursor with no retained readers. Aim for under 2 ms
median work per new note, completion and arrow at
50,000, with the original rows, ordering, details
and animation.

### Keep questions current without rereading old notes

`lab/uf-build.py`, `uf-repro`, `uf-eval-{message,question,pick}`.
All six alternatives pass the four-worker check.
Three rotations. Median of eight-step totals in ms.
All three start with 50,000 messages, including older
answered questions. Notes and questions use Unfinished
with 1,000 older assignments. Attention has 50,000.

| Change | Note | Question | Attention |
| --- | ---: | ---: | ---: |
| v0.2.2 | 337 | 291 | 322 |
| c2f5c86, stale | 171 | 192 | 193 |
| Force a retained revision | 323 | 263 | 354 |
| Discard tree and counts | 205 | 169 | 274 |
| Check revision | 206 | 165 | 256 |
| Carry groups until next decision | 44 | 179 | 238 |
| Add new decisions eagerly | 44 | 39 | 122 |
| Keep IDs and resolve as needed | 36 | 36 | 110 |

Use the group identity in both caches. Carry groups
only after a successful cursor advance. Append the
stored message to a fresh sender list on a question.
Use a fresh view per state for open versus closed,
since phase and cancellation can change without a
message. Rebuild on answers, which can change several
questions and require table enumeration order to break
ties. Reset on a snapshot or owner change. No viewer
references from the writer. No changes to the wire
format or the reducer.

`uf-time-*` compares this implementation (`uf-new`)
to the release and `pf-good` (the preceding branch).
Six rotations, fresh Node 26.14 processes. A step is
the event through composition, with nearest-rank p50
or p95 within each trial. Eight steps include navigation,
repaints and expiry, starting after the first view.
Through exit includes the fixture, open, forced GC,
view, disposal and saving the report. Times in ms.

| Metric | Notes | Questions | Attention |
| --- | --- | --- | --- |
| First view | 226 → 223 | 239 → 243 | 681 → 738 |
| Step p50 | 27.42 → 0.42 | 28.91 → 0.56 | 42.08 → 8.51 |
| Step p95 | 32.66 → 19.58 | 35.13 → 21.45 | 50.06 → 33.14 |
| Event to request p95 | 17.46 → 18.59 | 19.77 → 19.72 | 47.53 → 30.35 |
| Arrow p50 | 0.56 → 0.42 | 0.48 → 0.36 | 0.50 → 0.47 |
| Eight steps | 232 → 32 | 260 → 35 | 359 → 107 |
| Eight steps CPU | 255 → 38 | 289 → 41 | 412 → 130 |
| Loop p99 | 32.83 → 1.67 | 35.52 → 1.79 | 49.32 → 11.77 |
| Worst 2 ms gap | 63.78 → 24.06 | 68.90 → 25.89 | 97.73 → 47.12 |
| Through exit | 873 → 638 | 907 → 698 | 1,798 → 1,571 |
| CPU through exit | 1,556 → 1,280 | 1,580 → 1,420 | 3,557 → 3,188 |
| Peak MiB | 243 → 207 | 244 → 206 | 319 → 308 |

Paired median speedups from release (range, SD) wins.

| Metric | Notes | Questions | Attention |
| --- | --- | --- | --- |
| Step p50 | 64.50 (42–87, 14.37) 6 | 50.61 (34–64, 10.22) 6 | 4.70 (2.40–8.38, 2.074) 6 |
| Eight steps | 7.69 (5.53–9.43, 1.372) 6 | 7.23 (6.04–9.25, 1.238) 6 | 3.14 (1.98–5.04, 1.054) 6 |
| Through exit | 1.38 (0.98–1.49, 0.184) 5 | 1.29 (1.23–1.40, 0.061) 6 | 1.13 (0.99–1.40, 0.141) 5 |

Against the preceding branch, eight steps took
139 → 32, 159 → 35 and 184 → 107. Its question
counts were wrong. The first edit still pays for a
private message table. Opening Attention lost five
of six against the release, 0.96 (0.83–1.12, SD 0.097).
Opening retained 37.46 → 37.28 MiB of viewer heap in
that case. No observed survivor and at most 21 open
descriptors. The next question on Attention still
traverses older assignments.

`logs/uf-red` reproduces the missed worker,
`uf-green` verifies the fix. The test covers earlier
notes, integer IDs, answer ordering, a retained view,
cancellation and an owner change. `uf-snapshot`
checks all 32 counts, `logs/uf-suite` passes 181 tests.

#### Check the two different inspector frames

In `uf-time-message` and `uf-time-question`, one of
six candidate hashes in each differed from all six
release runs. Each also appeared once in the release
profile. `lab/uf-timers.py` controls only the timeout.
Use `uf-timers-<case>-{pending,early,follow}` to leave
it pending, fire it 75 ms after opening, or advance
it in 44 ms increments through the arrows.

Both exceptions reproduce exactly with early delivery.
The preview of the selected assignment had already
arrived, shifting the prompt in the inspector. With
the same schedule, all 156 raw frames, selected refs,
counts and preview requests match the release. See
`lab/uf-audit.py`, `logs/uf-timer-comparison` and
the raw rows in each report. Keep real timers in
the elapsed comparison.

### Work proportional to what is still happening in Fleet

`lab/ug-build.py` tests the next operation after the
message fix. Keep the same fixture, mock only the
inspector delay and compare hashes of every frame.
`ug-warm-*` keeps the timer pending. Three rotations,
50,000 older assignments, 16 current. Medians, ms.

| Visible completion strategy | Event p50 | Arrow p50 | Eight steps | Worst gap |
| --- | ---: | ---: | ---: | ---: |
| 8b2b7b8 | 22.80 | 17.96 | 518 | 159 |
| Compare assignments in a set | 10.90 | 6.40 | 224 | 86 |
| Two caches for navigation and drawing | 21.37 | 0.47 | 204 | 70 |
| Active rows plus finishing rows | 0.63 | 0.48 | 32 | 23 |
| Also reuse finished alerts | 0.63 | 0.48 | 33 | 23 |

With 50,000 earlier messages as well, the new
questions on Attention took 58 → 61 ms using the
active list only on other tabs. Bringing in the
existing set of finished alerts took 28 ms. On
Finished, moving unrelated workers to finalizing
took 292 ms. Replacing a position lookup with
linear search took 187. Comparing all included
rows after the filter took 133. Keeping a tree
whose positions prove the changed row is absent
took 35. All alternatives matched the prior frames.

`ug-count-*` adds profiles with both histories and
a moving timer. Of 1,317 self samples during visible
completion, 372 went to finished status, 342 to
checking animation and 262 to assignment keys.
With `ug-both`, 154 samples remained, 57 in the
initial copy-on-write. The capture is too short
for precise attribution.

Use the core's existing ordered outstanding list,
including workers waiting for cleanup. For an
unsearched tab, add just the finishing successes
and, on Attention, the finished alerts. The sets
are disjoint. Retain the sequence order. Search
keeps its full set of matches. Finished can reuse
a tree only for an edit to a worker outside that
tree that still doesn't belong in Finished. A
visible active parent or revealed dependency will
have a position. Defer to a full rebuild if the
positions are unknown. Clear on admissions,
snapshots, new owners and changes to a branch.

#### Paired interaction tests

`ug-time-{complete,pick,finished,spare}`. Six fresh
processes per arm, Node 26.14. Same as above except
advance the inspector timeout 44 ms per step and
keep all frames. Presentation time advances with
the script. This measures work needed to paint the
same series of views. The PTY tests measure actual
cadence and delivery. Release → `ug-new`, in ms.

| Metric | Completions | Attention | Finished |
| --- | --- | --- | --- |
| First view | 364 → 348 | 547 → 552 | 418 → 432 |
| Event through composition p50 | 22.49 → 0.64 | 34.92 → 0.58 | 27.88 → 0.40 |
| Same p95 | 45.83 → 18.14 | 39.53 → 16.59 | 50.13 → 19.74 |
| Event to request p95 | 18.34 → 16.91 | 38.24 → 15.77 | 44.76 → 18.63 |
| Arrow through composition p50 | 17.24 → 0.48 | 0.45 → 0.39 | 0.43 → 0.37 |
| Eight steps | 490 → 35 | 290 → 33 | 266 → 35 |
| Eight steps CPU | 502 → 41 | 337 → 39 | 288 → 41 |
| Loop p99 | 87.36 → 20.83 | 40.48 → 17.24 | 52.76 → 22.53 |
| Worst 2 ms gap | 87.47 → 20.97 | 40.91 → 17.66 | 52.87 → 22.75 |
| Through exit | 1,324 → 807 | 1,448 → 1,165 | 1,138 → 941 |
| CPU through exit | 2,075 → 1,505 | 2,772 → 2,432 | 1,977 → 1,796 |
| Peak MiB | 242 → 242 | 319 → 310 | 286 → 263 |

Paired medians (range, SD), all six won per cell.

| Boundary | Completions | Attention | Finished |
| --- | --- | --- | --- |
| Eight steps vs v0.2.2 | 14.05 (12.09–17.64, 1.918) | 9.02 (8.58–9.51, 0.373) | 7.48 (7.09–11.27, 1.591) |
| Same vs 8b2b7b8 | 14.24 (13.31–16.30, 1.108) | 2.17 (1.89–2.29, 0.149) | 8.67 (5.10–9.62, 1.647) |
| Through exit vs v0.2.2 | 1.60 (1.51–1.75, 0.096) | 1.23 (1.22–1.28, 0.027) | 1.21 (1.09–1.45, 0.129) |

Opening Finished was slower four times (0.96,
0.86–1.15, SD 0.100). Peak on completion rose by
0.54 MiB, five losses. On the control, Unfinished
with no animation triggered by a change to finalizing,
eight steps 32.79 → 32.30 against the prior branch,
0.99 (0.74–1.09, 0.127), three wins. All 66 process
checks match within each series. At most 21 descriptors,
no observed survivors.

#### Do costs still grow with history?

`ug-limit-{1000,10000,100000}` and the completion
case above. Six pairs per row, same 16 current
workers and eight updates. Times in ms. All six
faster per row on the updates.

| Earlier assignments | Open | Event p50 | Event p95 | Arrow p50 | Eight steps | Paired (range, SD) | Through exit |
| ---: | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 33 → 33 | 1.21 → 0.79 | 4.15 → 3.61 | 0.84 → 0.53 | 32 → 23 | 1.36 (1.19–1.53, 0.125) | 303 → 289 |
| 10,000 | 86 → 86 | 3.19 → 0.64 | 9.27 → 6.20 | 2.47 → 0.48 | 79 → 23 | 3.41 (3.17–3.85, 0.249) | 445 → 386 |
| 50,000 | 364 → 348 | 22.49 → 0.64 | 45.83 → 18.14 | 17.24 → 0.48 | 490 → 35 | 14.05 (12.09–17.64, 1.918) | 1,324 → 807 |
| 100,000 | 768 → 750 | 47.65 → 0.65 | 88.79 → 46.74 | 35.07 → 0.47 | 1,017 → 64 | 16.14 (14.04–18.05, 1.375) | 2,469 → 1,547 |

At 100k, p95 for an arrow and composition 41.38 →
1.88, 21.01× (19.12–25.67, SD 2.213). CPU through
exit 4,023 → 3,172, peak 343 → 343 MiB. Through
exit 1.61× (1.53–1.68, 0.052). Largest interval
163 → 50 ms. Opening and the first event still
scale with history. The source used here clones the
whole state for each snapshot. An in-process live
runtime can share a frozen projection.

#### Rebuild the same views independently

`lab/ug-mixed.mjs` checks every visible row twice
against a fresh filter and tree, with and without
the rows finishing their animation. Compare exact
assignment, order, status, position and prefix.
Generate nested teams, earlier failures still
blocking a dependent, unconfirmed cleanup, new
questions and answers, cancellations, parent edits,
search and navigation, gap recovery and reconnect.
Repeat with and without retaining old revisions and
with full, reduced and disabled motion. Check the
old messages and assignments again after all edits.
Keep hashes of rows, hit targets, selected refs,
scrolling, drafts, focus and complete frames.

`ug-mixed`, Node 26, 18 seeds, 108 sessions, 11,970
frames per arm. All positions and interactions agree
on all three builds. All frames agree between the
previous and new branch code. The 648 differences
from the release are exactly the disconnect and
five post-reconnect screens in each session. The
branch already changed the connection notices.
`ug-projection-{22.19.0,24.19.0}` match on 3,480
frames per build and runtime. The preliminary
`logs/ug-attempt` tried to hash an undefined
question list. `logs/ug-after` includes it in a
tuple and preserves an empty answer.

`logs/fleet-rows-*` has 182 focused tests, four
selected tests on each runtime, check, public API,
generated reference and an install with scripted
Pi 1.10. The new assertions count reads of
unrelated historical rows and require an active
parent on Finished to update immediately.

### Does the viewer need to redraw sooner?

`lab/ui-display.py` instruments the live procedure
from `ui-loaded.py`. These are separate experiments
in the copied trees. For `ut-8-show`, enable
the live action while the stored phase is still
Preparing. Both sides showed all eight first turns
in this pair. Start through update p95 33.89 →
11.58 ms. Key to output 4.45 → 7.44. Repeat for
coverage before deciding.

For each other `ut-<team>-*` pilot keep that change
on both sides. Compare the normal TUI requests to
these additional calls, coalescing same-turn requests
and clearing any pending timer on paint or disposal.

- `urgent` calls Pi's renderNow for visible model turns,
  transitions to Running and settlements.
- `all` calls it for every Fleet request.
- `gap` skips the urgent call within 7 ms of a render.
- `pulse` starts a timer to reach the 7 ms mark instead.
- `wrap` defers until the next immediate callback
  and checks whether a render is still needed.
- `key` requests an immediate render after input only.

One fresh pair each. At 64 streams, 32 arrows 45 ms
apart. Wall time and loop p99 are for the workload.
The two key columns start at PTY injection. The last
two columns start at a progress event in the viewer
and stop at the matching terminal bytes. Latencies
are p95 in ms. `lab/ut-summary.py` reads `ui-pairs`
and `row-pairs`.

| Mode | Wall | Loop | Frames | kB | Request | Output | First turn | Third turn |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Urgent | 3,295 → 3,309 | 23 → 23 | 144 → 168 | 425 → 492 | 16.8 → 20.3 | 17.8 → 23.5 | 13.2 → 3.3 | 7.5 → 2.9 |
| All | 3,360 → 3,945 | 17 → 32 | 152 → 376 | 453 → 810 | 16.6 → 22.3 | 17.6 → 23.1 | 13.6 → 3.1 | 8.6 → 2.7 |
| Gap | 3,442 → 3,467 | 22 → 21 | 151 → 177 | 463 → 492 | 13.3 → 18.1 | 14.3 → 18.9 | 13.3 → 8.3 | 11.1 → 3.0 |
| Pulse | 3,475 → 3,302 | 16 → 20 | 149 → 149 | 448 → 448 | 25.9 → 12.0 | 27.0 → 15.5 | 14.3 → 17.5 | 10.8 → 10.7 |
| Wrap | 3,347 → 3,301 | 20 → 20 | 147 → 151 | 443 → 465 | 11.8 → 13.7 | 12.8 → 14.7 | 13.2 → 17.9 | 12.7 → 6.8 |
| Key | 3,307 → 3,281 | 23 → 18 | 143 → 149 | 432 → 453 | 26.0 → 19.0 | 27.1 → 20.1 | 11.2 → 13.2 | 9.2 → 13.1 |

Of the 704 short tool progress events on the urgent
arm only 14 appeared. Its third-turn total went from
533 to 508 ms. At eight workers, the same approach
cut event to output on turn three from 21.42 to
1.81, but key to output rose from 5.53 to 17.11.
Calling renderNow for every request took 71 → 135
frames. Pulse had lower key latency only on the larger
team. On the keyboard-only arm the 64-worker p95
was 18.9 ms through the handler entry, 20.1 ms
through output. Avoid another
scheduler and keep the ordinary cadence.

### The previous response can hold up the next visible turn

`lab/ui-service.py` records enqueue, entry and return
for each operation on the existing serial observation
queue per session. Match every progress ordinal to the
source event. For each new turn, intersect the wait
from enqueue until service with the operations ahead,
the serialized writer turns and durable appends. Keep
per-worker times in `service-trace.json`. Time in a
previous operation can also be time in the writer.
The columns overlap.

`ut-8-show`, stream 1, third turn. 67.58 ms in queue,
63.32 finishing the previous response, 64.12 in the
wall interval of eight appends. 0.24 ms to the event
after service began. On the 64-worker urgent arm
stream 18 waited 505.66 ms. 24 operations ahead,
412.31 on prior response endings. 19 appends with
560 revisions overlapped the wait.

`lab/ui-handoff.py`, `lab/uh-ledger.py` and `uh-*`
add markers immediately around both syncs. Verify
three ordered sequences per worker of response start,
usage, response end, context. Hold render scheduling
constant. No changes to admission or launch. Normal
compares release and branch. Pair starts with the
branch plus live action display. It tries one
validated, ordered recordAll plan with two revisions,
usage and response closure, followed by the ordinary
context call. Triple includes context in that plan.
Neither variant submits independent writes that could
accept a close after rejecting usage.

One pair per team and variant, p95 in ms. Third
turn queue and overlaps cover the whole team. Visible
latency starts at the original session stamp and
requires that worker's row and action on screen.

| Team | Test | Appends | Third turn queue | Append overlap | File sync | Directory sync | Second visible | Third visible | Wall |
| ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 8 | Normal | 65 → 63 | 2.5 → 37.9 | 0.8 → 36.4 | 0.4 → 7.3 | 0.2 → 0.5 | 31.6 → 43.1 | 19.9 → 57.3 | 2,021 → 1,997 |
| 8 | Pair | 69 → 58 | 63.4 → 72.1 | 59.1 → 69.1 | 10.3 → 8.7 | 4.2 → 0.6 | 64.3 → 75.9 | 75.1 → 90.7 | 2,059 → 2,146 |
| 8 | Triple | 69 → 55 | 102.6 → 53.7 | 87.4 → 38.9 | 37.4 → 3.9 | 3.0 → 1.1 | 97.2 → 41.8 | 105 → 59 | 2,360 → 2,025 |
| 64 | Normal | 172 → 174 | 654 → 599 | 595 → 527 | 28.3 → 23.9 | 14.4 → 9.5 | 391 → 344 | 663 → 607 | 3,841 → 3,490 |
| 64 | Pair | 164 → 153 | 507 → 511 | 458 → 450 | 21.6 → 27.5 | 10.2 → 6.9 | 299 → 333 | 532 → 519 | 3,414 → 3,806 |
| 64 | Triple | 158 → 142 | 691 → 463 | 612 → 419 | 22.1 → 20.9 | 9.9 → 17.5 | 398 → 312 | 696 → 475 | 3,936 → 4,416 |

At 64 the pair spent less of the third wait on
prior endings (428 → 377), more on response starts
(71 → 123). Triple increased key latency 30.5 →
34.1 and loop p99 28.0 → 47.2. It also sampled
the mutable session earlier. First recorded context
went from roughly 4,363 to 3,336 tokens at 64, from
3,334 to 2,344 at eight. The current call records
the session at service time. It can already include
activity from the next turn. See the three values
per assignment in `ledger.json`. Reject both. Keep
the separate failure and cancellation boundaries.
Measure the unaccounted part of the append interval.

#### Behind the append

Three diagnostic passes separate time inside the
append, time waiting to enter the store and time
spent ahead of it. These are traced single pairs.
The hooks overlap and change scheduling. Read the
clock intervals as attribution clues. Do not add
p95s or treat process CPU as the cost of a single call.

1. `ui-time-{8,64}`, `logs/ui-ledger` and
   `logs/ui-portions` record each stage of the
   append. At 64 the third turn waited 566 → 537 ms
   at p95. About 512 → 472 overlapped append, of
   which 334 → 333 was waiting to enter the store.
   Rechecking ownership took 52 → 59, file sync
   25 → 20, directory sync 13 → 6. Discard the zero
   event loop utilization readings under this Pi host.
2. `ui-wait-{8,64}` and `logs/held` label the
   operation holding the store. At 64 workers both
   sides ran 272 publication groups. Those occupied
   1,850 → 1,627 ms. The 154 → 166 appends held it
   for 1,272 → 1,195 ms and nine checkpoints for
   138 → 140. Of 1,493 → 1,322 ms spent waiting
   across all appends, publication occupied 1,364 →
   1,198 and checkpoints 123 → 120. On the branch,
   169 groups with no new file took 357 ms, including
   257 for ownership and 86 for metadata checks.
   Batches with multiple files and at least one write
   took 1,148 including 510 for ownership, 583 for
   flush and 49 for verification.
3. The p95 third turn in that pass waited 770 → 709 ms.
   Executing appends overlapped 275 → 298 and their
   queue overlapped 444 → 369. Of that queue, publication
   took 415 → 329. At eight workers the third wait
   rose 30 → 73, mostly inside the append (28 → 67)
   with only 0 → 2.5 ms behind publication. In
   `ui-source-{8,64}` the added stacks and digests
   put 364 of 577 ms at the 64-worker branch p95
   (`stream-7`) on publishing instructions,
   workspace state and intent. See `logs/ui-puts`.
   This explains some contention during launch.
   Leave that work within the agreed launch cap.

Through shutdown in the last 64-worker capture, the
branch put 195 session blobs and 131 assignment blobs.
130 and 66 respectively repeated a digest. These short
sessions save at input consumption, outcome and stop,
with additional viewer reads. A previous save cannot
vouch for a mutable session at the next boundary or
for the continued presence of the file. Retain the
checks and the independent close path. Revisit the
cost of obtaining and serializing each snapshot
separately from the queue it waits in.

### Keep drafts and history visible across disconnects

I used scripted Pi sessions in a PTY and the real viewer
in tmux. `ui-pty-test` checks system Pi, `ui-pty-native`
the installed SDK's Pi 1.5.0. `ui-network` runs six fresh
alternating v0.2.2 and `us-new` pairs per profile with
system Pi 1.10.0, Node 26.14, a foreground worker,
seven other active streams, queued work and simulated
network loss. See `lab/ui-pty.sh`, `ui-network/network.py`,
`table`, `paired`, `checked`, each `stats.json` and
`terminal.bin`. No observed survivors.

Pool 270 requesting keys per side per mode. Request starts
at the component input handler. Frame ends at composition.
Age measures the worker's stamp to receipt of the final
synchronized PTY update containing its marker during
the hold. This excludes scrolling and does not measure
the display panel. All 849 tracked branch ticks arrived.
Last four columns give session medians.

| Motion and load | Request p95 ms | Frame p95 ms | Age p95 ms | Compose sum ms | Output kB | CPU ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Full burst | 3.63 → 3.33 | 8.51 → 7.59 | 5.29 → 5.23 | 105 → 76 | 254 → 238 | 1,331 → 1,192 | 193 → 191 |
| Reduced steady | 3.35 → 3.36 | 6.41 → 6.53 | 4.11 → 4.45 | 80 → 64 | 188 → 173 | 1,136 → 1,103 | 192 → 191 |
| Off, background | 3.33 → 3.46 | 7.47 → 7.41 | 4.25 → 4.16 | 53 → 44 | 158 → 151 | 1,034 → 1,036 | 188 → 188 |

The timed holds keep elapsed near 3.6 s. The burst's
1.35× composition improvement (1.26–1.55, SD 0.091)
includes the work since release. It does not isolate
the latest Fleet changes. The deferred grammar cost
still shows up on first Enter (6.7 → 10.6 ms,
slower in six pairs). First Fleet fell 11.0 → 5.7.
No profile had a request above 5 ms on the branch.
These prerecorded streams are much easier to handle
than a local coordination burst.

I checked all 216 disconnect and reconnect frames for
the expected mode at 120, 60 and 30 columns. The branch
kept the worker, full 12.0% and draft. In `ui-pause`
I also paged into history. All nine candidate reconnects
kept the anchor and scroll position
(`logs/ui-pause-report`). Switching back to following
showed the live worker again.

I inspected the colored captures in `ui-shots`,
`ui-tmux-stable` (six PNGs each) and their source rows.
The 120-column tree shows the selected review and
its scout dependency. After a stop, the selected link
leads to the cancelled scout and the right panel
explains the review failure. The draft “Trace the HTTP”
survived the resize to 60 then 30. The narrow stop
confirmation shows the whole scope. The saved run's
30-column header kept stream-4/1, read-only and 3.0%
across refresh. Its 95 files stayed unchanged
(`saved-v2/trace.json`). I kept the failed export
in `logs/ui-tmux-export`. Plain and color captures
of the first view straddled the change to Running.
`demo-steady` waits for that label before capturing.
The other five exports use the original frames.

A new finding in `ui-shots/sample-4.png` needs work.
The native custom and error cards keep their dark
backgrounds and matching ink. On the One Light canvas,
some Pi syntax colors in the assistant's TypeScript
block are too pale to read.

### Show observed activity while the phase still says Preparing

The session can report a turn or tool before the
running revision. Keep the authoritative phase in
Status and show that action in Activity. Use one
elapsed timestamp per Fleet frame for the row and
inspector. Do not let a stale action displace saving,
stopping or completion. The widget can show the
action too. An excerpt hidden by the action need
not trigger its own widget repaint.

Compare against `ug-new` (`b7bd965`), six alternating
pairs each. Eight workers get 12 arrows at 108 ms,
64 get 32 at 45 ms. Native Pi under coordination
load. In each trial `lab/ui-surface.py` matches
workers in view at the original stamp with an actual
update containing the action in both arms. The counts
expose labels that disappear between frames. Other
rows can appear after scrolling. `in-view` separates
these from delays for visible workers.

- `ui-turn-{8,64}` put the full timer on the preparing
  row. At 64, 40 → 198 of 198 first turns appeared,
  matched p95 119 → 15 ms (7.86×, 5.46–9.55, SD 1.73,
  six wins). Terminal traffic rose 398 → 449 kB in
  six pairs. At eight, 40 → 48 of 48, 39 → 13 ms.
  The Running and Completed labels took longer
  at eight (15 → 20 and 14 → 15 ms). The timers
  could even disagree in one frame. See candidate
  1, frame 44 at 64.
- `uo-trial-{8,64}` kept the preparing timer in the
  inspector and used the action name on the row.
  At 64 in three pairs, 448 → 415 kB and still 99
  of 99 first turns. Keep the full row timer when
  Running. Repeat against `ug-new` with the final
  implementation in `uo-{8,64}` on `uo-final`.

Medians of per-process p95s in ms. Other columns
give session medians. `ui-pairs`, `row-pairs`
and `in-view` include paired ratios, ranges, SD
and wins. Input starts at injection. Visible ends
at synchronized terminal output.

| Team | Action 1 | Action 2 | Action 3 | Request | Visible | Loop p99 | Terminal kB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 29 → 13 | 65 → 67 | 74 → 64 | 4.44 → 3.31 | 5.60 → 4.57 | 7.34 → 8.19 | 103 → 103 |
| 64 | 88 → 14 | 291 → 307 | 526 → 529 | 17.18 → 17.40 | 18.24 → 18.42 | 19.91 → 20.82 | 431 → 432 |

The first action appeared for 40 → 48 of 48 and
69 → 198 of 198. Across matched first turns the
ratios were 2.11× (1.42–2.78, SD 0.48) and 6.14×
(5.16–8.38, SD 1.15), six wins each. At 64 the four
Running delays above 100 ms per side were all off
screen. Matched Running p95 was 26.0 → 26.4,
Completed 15.4 → 13.6. Each of the 198 in-view
second turns on each side still exceeded 100 ms.
The second got slower in five pairs (0.95×,
0.90–1.05, SD 0.054), the third in four. Composition
p95 rose 0.82 → 0.87 in all six. Do not claim
a later turn, input or throughput win.

At 64 the whole process took 12.08 → 12.13 s,
CPU 10.36 → 10.39 s, peak 684 → 680 MiB. At eight,
10.56 → 10.71 s, CPU 5.65 → 5.92 s, peak 608 → 608.
All injected inputs were accounted for. Retain the
change for visible progress. It neither changes when
the worker runs nor makes the durable queue shorter.
`logs/uo-checked-*` passed 183 focused tests, four
on each supported Node line, check, API, reference,
docs and installation. See also `logs/live-turn-*`.

### Pi syntax and tool colors on a named canvas

In the dark Pi theme, switching Piñata to One Light left
syntax nearly invisible. On the other hand, the dark
surfaces under Pi's own cards still need light text.
Keep Pi's layout. On named palettes, follow the separate
foreground, background and reset codes Pi emits. Adjust
just a foreground below 4.5 on its current surface. Test
the actual RGB or xterm value after each tint step.
A reset restores the named canvas for subsequent ink.
Leave inherited and unstyled terminals, terminal-defined
slots 0–15 and unknown sequences alone. A bounded cache
of 256 color pairs contains no screen or worker text.

- `uv-good` corrected colors in the conversation layout
  cache. It changed source rows after a palette switch
  and failed two existing tests. See `logs/p6-contrast`.
  Keep those rows untouched. `uw-good` corrects the
  visible conversation rows and Fleet Markdown previews
  at display time. `uo-final` is the same UI before
  color correction.
- `uw-network` used six fresh pairs for each mode of
  the reconnect exercise in offline Pi 1.10.0. I checked
  the colored captures in `uw-shots`, including the
  One Light frame at 60 columns and the draft below it.
  `lab/ui-contrast.py` follows explicit foreground and
  background runs in the actual rows. In the One Light
  frame 540 of 540 sampled code runs below 4.5 fell
  to zero. Minimum contrast rose from 1.269 to 4.530,
  still with five distinct foregrounds. Heading failures
  fell from 54 of 162 to zero, tool failures from 54
  of 324 to zero. Minima rose from 2.441 to 4.631 and
  4.464 to 4.681 respectively. At 120 columns Pi owns
  both colors. Its tool surface still had 108 of 648
  samples at 4.464. No contrast inference for terminal
  defaults at 30. All 216 reconnect frames passed the
  identity and draft checks.
- Summaries in `uw-network/paired` are medians across
  six runs of each session statistic. PTY arrival follows
  the emitted bytes. It excludes physical display time.

| Mode | Input to request p95 ms | Input to PTY p95 ms | Activity to PTY p95 ms | Total composition ms | CPU / elapsed ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Background, off | 3.23 → 3.72 | 7.18 → 8.01 | 3.90 → 4.12 | 43.6 → 45.9 | 1029 / 3643 → 1047 / 3657 | 189 → 188 |
| Burst, full | 3.01 → 3.64 | 6.31 → 7.39 | 4.60 → 4.17 | 75.1 → 78.4 | 1304 / 3701 → 1205 / 3660 | 192 → 193 |
| Steady, reduced | 3.39 → 3.43 | 6.95 → 6.87 | 3.90 → 4.03 | 69.9 → 76.5 | 1163 / 3662 → 1224 / 3693 | 191 → 190 |

The paired input-to-PTY ratios were 0.95× (0.74–1.25,
SD 0.20), 0.85× (0.77–1.17, SD 0.15) and 1.04×
(0.67–1.45, SD 0.29). The input-to-request gate stays
at 100 ms. This fixes readability at some cost.

The pinned Pi 1.5.0 CLI can emit a loading frame first
on both sides. The stricter first-frame assumption in
`uv-first` failed. `lab/uw-native.sh` records both
frames for the same Enter. In the single `uw-first`
pair, the interval from the loading frame to the
first loaded frame was 26.46 → 28.86 ms.

#### Can correction skip repeated work?

`lab/un-redraw.mjs` repeatedly renders 42 lines of
highlighted TypeScript at 60 columns. `un-trace`
captured one profile per operation. In 144 static
frames, foreground lookup and its replacement callback
each took about 2–3 ms of main-thread samples. In
`un-input` each trial renders 480 frames per case
after 60 warmups. Six rotations, fresh processes.
Times in ms, medians of the per-process statistics.

| Variant | Static | Scroll | Edit | Change palette | Plain | Scroll p95 per frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier UI | 92 | 64 | 150 | 71 | 37 | 0.14 |
| Pattern, `un-view` | 99 | 81 | 165 | 86 | 34 | 0.18 |
| Hand scanner | 103 | 87 | 173 | 90 | 35 | 0.21 |
| Same position | 84 | 86 | 151 | 88 | 37 | 0.20 |
| Any position last frame | 83 | 66 | 148 | 89 | 36 | 0.16 |

Scroll elapsed with the pattern was 0.80× (0.74–0.87,
SD 0.05, no wins) and scroll CPU rose 86 → 106 ms.
Keeping the last frame saved about 0.03 ms per scroll
frame but slowed palette changes and kept previous
conversation text alive. Drop it and the manual parser.
All 42 text checks matched, with a single common color
digest among all six corrected variants. See
`lab/un-variants.py`, `lab/p6-redraw.sh` and the
individual reports for sizes, loop delay and tails.

#### Reconnect from a release checkout

`lab/p6-tested.sh`, `ux-network`, system Pi 1.10.0
on Node 26.14. Six pairs per mode against the release.
`ux-checked` includes the display correction with a named
escape character in the matcher. Its colored frame hashes
matched `uw-good` in all six `ux-repeat` rotations.
`ux-first/opening` shows two more pairs on the installed
Pi 1.5.0 CLI with first loaded frames about 27 ms after
the start of the loading frame on both sides.

| Mode | Input to request p95 ms | Input to PTY p95 ms | Activity to PTY p95 ms | Total composition ms | Terminal kB | CPU / elapsed ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Background, off | 3.32 → 4.48 | 6.79 → 8.85 | 4.75 → 4.44 | 55 → 50 | 161 → 144 | 1120 / 3712 → 1164 / 3742 | 189 → 189 |
| Burst, full | 4.40 → 3.37 | 9.79 → 6.81 | 5.69 → 4.96 | 125 → 73 | 255 → 242 | 1444 / 3753 → 1254 / 3687 | 193 → 192 |
| Steady, reduced | 3.40 → 3.29 | 7.21 → 6.91 | 4.87 → 4.32 | 103 → 78 | 183 → 173 | 1270 / 3688 → 1249 / 3687 | 191 → 191 |

The input-to-PTY ratios were 0.84× (0.69–1.08,
SD 0.15), 1.34× (0.87–1.73, SD 0.35) and 1.03×
(0.79–1.06, SD 0.11). The first Fleet render took
roughly 5–6 ms instead of 11–12. First Enter rose
from 7–8 to 11 ms in every pair. The paired ratios for
the sum of these two times were 1.03×, 1.12× and
1.17× with losses in each set. Background input to request
also regressed in all six. See `paired` for the full
spread, `table` for pooled inputs and `checked` for
216 reconnect frames. No sampled survivors.

I inspected all six captures in `ux-shots`. The first
120-column Fleet showed eight active workers, 24
queued and the selected worker in both panes.
The conversation kept the selection, Markdown and
three distinct native surfaces. At 60 columns the
light background left the headings and code readable.
Across disconnect and reconnect the draft stayed
visible. At 30 columns the header showed worker and
assignment, state, checkout, access and all of
`Ctx 12.0%`. The footer switched between commands
and steering. On One Light, 270 of 324 sampled tool
runs had been below 4.5 on release, the worst at
1.015. None fell below 4.5 on this branch. The
120-column host still chooses its own colors.
`logs/ux-tested-*` passed 185 focused tests, seven
per supported Node version, check, API, reference,
installation and docs.

#### Live input, resize and worker activity together

`ux-eight` repeats the unchanged eight-worker workload
on system Pi 1.10.0 with the changes through `6dc236b`.
Eight fresh pairs against v0.2.2. All 16 runs passed
the scripted viewer checks. An extra navigation scanner
expected a pre-key selection that the standard trace
doesn't record and failed. See `logs/p6-tested`.
`live-stats.py` checked the PTY output and selection,
`requests-eight.py` checked requests on this trace.
Across 32 arrows per arm the pooled p95 from handler
entry to request was 0.48 → 0.41 ms, from sending
the key to receiving the complete frame 10.79 →
9.40 ms. The p95 age of 2,184 commits at the first
covering frame fell 27.94 → 24.71 ms, across 550 →
533 frames. The median of session p95s to see Running
rose 14.72 → 17.75 ms and Completed fell 14.25 →
12.71 ms. Family elapsed / CPU 11.02 / 6.52 →
10.94 / 6.02 s, peak 606 → 610 MiB, 138 → 146.5
descriptors.

`ux-nav-{8,32,64}` repeats the separate fixed-clock
scenarios from `lab/ui-loaded.py` with the extra
selection markers. Six fresh pairs per team.
All 336 keys per build moved to the intended worker,
none merged. Medians of per-session p95s in ms.
The first two columns start when the PTY sends the key.
A frame ends at the last byte of the synchronized update.
This doesn't measure a physical display.

| Team and layout | Through request | Through frame | Frame ratio, range, SD, wins | Resize | Loop p99 | Composition p95 | Output kB |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 8, resize | 4.36 → 4.11 | 5.63 → 5.33 | 1.55×, 0.38–2.57, 0.85, 4 | 2.86 → 2.77 | 8.96 → 6.55 | 0.63 → 0.56 | 104 → 105 |
| 32, resize | 20.37 → 12.65 | 21.36 → 15.83 | 1.39×, 0.95–2.80, 0.70, 5 | 28.86 → 14.82 | 22.32 → 18.02 | 0.80 → 0.87 | 224 → 218 |
| 64, 120 columns | 18.62 → 14.59 | 20.55 → 15.69 | 1.33×, 1.00–1.61, 0.25, 5 | — | 21.48 → 23.71 | 1.23 → 0.82 | 400 → 432 |

| Team | Runtime CPU s | Family elapsed s | Family CPU s | Peak MiB | Peak descriptors |
| --- | ---: | ---: | ---: | ---: | ---: |
| 8 | 1.16 → 1.03 | 10.54 → 10.40 | 5.71 → 5.41 | 613 → 610 | 147 → 154 |
| 32 | 3.08 → 2.66 | 11.45 → 11.24 | 8.34 → 7.75 | 653 → 660 | 152 → 150 |
| 64 | 5.00 → 4.28 | 12.59 → 12.12 | 11.25 → 10.17 | 696 → 678 | 155 → 153 |

`ui-pairs`, `row-pairs`, `in-view`, `angles-check`
and `ux-eight/family` have the spreads, counts,
event timing and resource samples. No observed
survivors. At 64 workers CPU fell in all six pairs
but terminal traffic rose in all six.

For each action, check that the worker's own row
actually showed its turn before the next change.
At 64 workers the first model turn appeared in
51 → 198 of 198 opportunities. For the 51 present
in both, median session p95 from action start to
the PTY was 119.48 → 14.18 ms (8.06×, 6.43–13.04,
SD 2.54, six wins). All 198 second and third turns
appeared in both. Those took 355 → 297 and 578 →
519 ms. Even when keys respond quickly the visible
action can lag by half a second. Across all 384
workers, pooled p95 from start to the third event
alone was 633 → 529 ms. The next frame began
within 15 → 9 ms at p95 for the rows in view.

At eight workers the first matched label improved
35 → 13 ms but the second and third regressed
33 → 51 and 40 → 65 ms in every pair. Pooled
p95 to receive the third event rose 34 → 66 ms.
At 32 workers the third label regressed 680 →
873 ms in every pair. Each of the 192 labels on
each build appeared on the first frame with both
the row and space for the action. 54 appeared at
60 columns and 138 after resizing back to 120.
The narrowest layout shows phase in that space.
Start to event rose 286 → 321 ms at p95, event
to the next draw fell 31 → 28, event to a draw
with room rose 516 → 647, then draw to output rose
1.19 → 1.63. These percentiles don't add. Keep
the resize and upstream delays in the user cost.
All 78 → 66 Running labels over 100 ms at that
size were outside the first viewport. For 110
workers in view on both builds, Running took
26.48 → 19.73 ms.

### When Fleet has to follow a long admission burst

The [ordered assignment experiments](#competing-designs-for-ordered-assignments)
showed a cost to reading a full list when we only
want the first key or the count. Check that in the
router. `im-screen-{rounds,add,follow}` builds a
stream of 8,192 committed admissions and passes
them to `ScreenRouter` with a `PinataScreen`,
reduced motion and a fixed clock. Yield every 64
events. Draw 37 times across 120, 60 and 30
columns, including at page boundaries. Read back
revision, count and selection after each event.
Retain three older views and check them at the end.
The timer includes render requests, composition
and selection checks. It excludes building the
input, terminal I/O and verification of old views.

One profile per arm, Node 26.14. Time in seconds.
Round robin uses 64 workers. Add uses a distinct
worker each time. Follow keeps one worker.

| Reader | Round robin | Add | Follow |
| --- | ---: | ---: | ---: |
| Release | 6.41 | 6.55 | 5.87 |
| 87cf329 | 5.92 | 6.24 | 5.45 |
| Paged keys and entries | 6.20 | 6.44 | 5.61 |
| Same, direct first key and count | 5.80 | 6.05 | 5.29 |

All six variants produced the same selected
assignments and frame hashes in each scenario.
The number of requested renders can vary with
asynchronous previews. In the fourth row,
`selectVisible` alone accounts for 5,001 ms
of a 5,842 ms round-robin profile. It spends
3,150 building the visible rows and another
1,839 finding positions, even if the current
selection still belongs in the list. The count
getter costs 1.2 ms. `lab/inclusive.py` counts
every sample with the function on the stack
once. Nested times overlap.

`im-compare-{follow,add}` draws just eight times
in 32,768 additions. The frames still matched.
Follow took 146, 133 and 126 s on the last three
designs. Add took 187, 170 and 160. With distinct
workers, the last design spent a median 0.17 ms
per event over the first 1,024 events and 12.70
over the last 1,024. Maximum event-loop delay
1,088 ms. These are traces with a synthetic source
and deliberate bursts of 64. Actual typing needs
a separate PTY and input clock.

Before building any tree, can the router show
that the selection still belongs? Compare a
linear scan, an admission-only check, a positive
test for a visible assignment and a version that
also covers search. Use the full layout whenever
a collapsed group, context row, reveal, change
of owner or filter could change the answer. Aim
to remove 90% of the work in a long burst without
making the first draw, navigation or collapse
slower. Exercise the memory terminal and then the
standalone viewer in a PTY with arrivals and
keyboard input scheduled independently.

#### Regression from the control writer

I missed a dependency of the Fleet cache when
changing the control writer in 87cf329. On a
private cursor, two cancellations can update the
same table. The count and the selected rows in
Attention used the table's identity to detect
changes. When four workers had open questions,
stopping them one at a time left three requests
visible even after all four had been cancelled.

`ix-baseline` checks 80 views per build. Test
both stop orders in Attention and Unfinished,
with a search, without one, retaining an older
view or taking a new snapshot each time. The
release and 204073d got all 80 right. On 87cf329,
24 were wrong, including with the first two
row selection prototypes. Refreshing a snapshot
or retaining the previous view masked the error.
An additional cancellation without an intervening
snapshot in the existing regression test failed
on 22.19, 24.19 and 26.14 (`logs/ix-base-*`).

`lab/ix-build.py` compared invalidating all
question data, copying the sender map, invalidating
on every revision and reusing the same sender
map with a new identity when a sender is cancelled.
`ix-verify-*` matched all 80 checks under all
three runtimes. `ix-mixed` also matched on
answers, notes, selection and navigation.
`ix-track-{notes,questions}` uses 32,768
older messages and 64 active assignments. A
question from each live worker, then a stop
and full render per worker. One trial each,
ms for all 64 stops through composition.

| Update | Older notes | Older questions |
| --- | ---: | ---: |
| Before the regression | 38 | 36 |
| Rebuild questions | 450 | 1,801 |
| Copy sender map | 37 | 221 |
| Invalidate on every revision | 36 | 36 |
| Reuse sender map | 39 | 38 |

Keep the last option. Recomputing on every
revision also affects ordinary observations
and answered conversations. A new sender or
an answer already changes the grouping. When
a cancellation involves a sender, change the
grouping's identity without copying its
contents. Keep deriving open and closed from
the specific state, including execution phase.

The timing trees are file overlays. Their original
`REV` metadata can predate an overlay. The driver
keeps the code hashes with each experiment.
`lab/prove-tree.py` compares those checkouts to
Git blobs. `logs/tree-{ru-scoped,ic-tested,wn-good}-*`
matched production code at 204073d, 87cf329 and
adf7266 respectively. Each copy of
`rewrite-ui-projection.test.ts` still lacked the
later clock assertions for Preparing. None of
these drivers imports that test. The red test
in the overlay exercised the same Attention case.
Use the full working-tree test, including its
clock assertions, for acceptance.

`logs/ix-checked-*` passed check, all 258 focused
tests, API, reference, docs, packaging and 10
selected tests per Node version. `ix-final-*`
matched the release on all 80 cases on each
runtime. `ix-more` matched 204073d on the mixed
cases. The two reruns each of `ix-large-notes`
and `ix-large-questions` matched release and
204073d. No child process survived these checks.

#### When the chosen worker stays visible

`lab/iq-build.py` and `iq-trace`, same
8,192 round-robin admissions, draw every 256
including extra draws at boundaries, yield
every 64. A profile per arm. All frame hashes
agreed. Time in ms, includes deliberate
selection and count checks.

| Selection test | Feed | CPU | Render p95 | Longest loop pause |
| --- | ---: | ---: | ---: | ---: |
| Release | 6,504 | 7,200 | 2.47 | 132 |
| 87cf329 | 6,049 | 6,666 | 2.32 | 121 |
| Linear scan for selected position | 3,774 | 4,066 | 2.81 | 89 |
| Skip on new admission in Unfinished | 639 | 841 | 7.29 | 26 |
| Test the selected row against the filter and search | 654 | 859 | 6.31 | 27 |
| Also page the indexes | 305 | 386 | 3.12 | 5 |

This shifts work to the next frame or navigation
key. In `iq-all-frames` with one draw per
admission it saved 3 ms in 531 over 1,024
follow-ups. In `iq-track-keys` with a draw
every 64, p95 handling a down arrow went
0.07 → 0.73 ms. The independent input pipe
also sees the long synchronous stop of the
profiler before the script finishes reading
it. Measure input without profiling.

`lab/iw-layout.py`, `iw-trace` redraws every
16, again round robin. Per-build render totals,
ms. Check the visible row 783, use the length of
an ASCII worker ID 654, scan the first 24 rows
before building a position map 658, avoid the
parent search on a flat team 727, skip redundant
filters and counts 589. Together 329. With
paged indexes 268. `iw-short`, new workers with
a draw per addition, 618 ms overall at 1efd9c1,
610 checking visibility, 427 with the layout
changes, 402 including pages. Of the 4,096
worker cases in `iw-track-*`, a search with
no matches still took 2.36 s. Remembering the
empty state and extending the search results
on every append together brought it to 252 ms.
No benefit on Attention. Old failures can
start needing attention with a new dependency.
Check this explicitly and try extending an
existing search only at the next draw.

#### Does the user actually see the change?

`lab/iz-live.mjs` uses the standalone viewer
with Pi's ProcessTerminal in a PTY. A separate
Python process sends arrows and changes the
terminal width on its own clock. Measure when
the end of the corresponding synchronized output
reaches the PTY master. This includes input wait,
layout and terminal writes. It excludes the
terminal emulator's paint time. Preserve raw
bytes, stripped frames, commands and timing
in `terminal.bin`, `trace.json`, `wire.json`
and `visit.json`. Reduced motion. Check focus
as well as the worker and revision. Verify the
count in every visible header except with a
selective search.

Initial failure in `iu-start` mixed two grants.
Use the fixture worker's grants. `iy-follow-*`
then assumed a down arrow moved to worker two.
The first arrow selects Needed by, the next
the queued follow-up. The corrected check
distinguishes those positions and checks that
the highlighted row appears. I read the 120-,
60- and 30-column frames in
`iz-follow-4096-resize/ix-wide-1` and
`iz-add-8192-resize/ix-newwide-1`. The
dependency stays expanded with progress and
the working selection in the inspector. At 30,
the list shortens the middle of a worker ID.
The inspector shows the full selected worker.

One trial per case and build. `iz-start`,
`iz-follow-1024-{filter,search,all}`,
`iz-add-2048-move` and both resize tests agree
on state, selections and dependencies. No
merged keys or missed resizes. The large
fixtures add 32 follow-ups or 16 new workers
every 20 ms to a team of 4,096 or 8,192. Each
has 20 keys and four resizes. Event p95 runs
from scheduled arrival through a displayed
count covering that revision. Keys measure
send to distinct frame. Request p95 starts
at the input handler. Live CPU includes the
last 225 ms drain. Bytes cover the whole PTY.

| Feed | Build | Event p95 | Key p95 | Request p95 | Render p95 | Live CPU | Bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Follow | Release | 2,140 | 33.11 | 1.78 | 1.57 | 5,597 | 48,704 |
| Follow | 87cf329 | 1,911 | 28.83 | 1.65 | 1.68 | 5,272 | 49,044 |
| Follow | Visibility | 16.07 | 3.52 | 2.38 | 4.96 | 1,103 | 61,752 |
| Follow | Plus pages | 13.80 | 3.80 | 3.28 | 3.52 | 731 | 61,774 |
| Add | Release | 1,997 | 33.21 | 3.34 | 3.26 | 5,030 | 46,616 |
| Add | 87cf329 | 1,819 | 32.12 | 4.07 | 3.77 | 4,824 | 46,654 |
| Add | Visibility | 17.15 | 6.50 | 2.00 | 7.76 | 1,121 | 63,484 |
| Add | Plus pages | 16.05 | 6.75 | 1.83 | 6.88 | 927 | 63,484 |

Arrivals are scripted committed events,
prepared before display. The publisher can
fall behind its deadlines. These are overload
tests. Measure durable acceptance separately. In Add
the number of visible frames rose from 91 to
150 and the number of bytes rose 36%. Try
reducing composition and redundant writes
without delaying input. Use the fixed
Attention logic in subsequent tests.

#### Keep focus while admissions outrun the display

Use a direct test only if the selected assignment
matches both the filter and the search. A collapsed
ancestor, a context row, a reveal outside the filter
or a missing selection can still require the whole
tree. Reuse the same search predicate. Try the first
24 rows before building a complete position map.
Keep the map for Finished. It also tracks edits
outside the filter. Use the nested-worker index
on long lists of roots. Skip looking up attention for
an active row when there are no senders. Worker IDs
and ordinals use single-column ASCII.

`lab/p6-jn.sh` ran the checks on 0a14bec plus
these changes (`jn-ok`). Node 24, `npm run check`,
260 tests, API, reference and package checks.
`jn-live-*` matched the previous implementation
on Node 22.19, 24.19 and 26.14. See `jn-mixed`
and `jn-decisions` for edits, questions and
cancellations. The regression test counts tree
builds across commits, then reconnects with the
selected worker under a collapsed parent.

`lab/p6-jn-first.sh`, Node 26.14. Nine
`jn-feed-*` cases, 512 additions apiece, matched
on frames and selections including v0.2.2.
For the two longer tests below, six rotations.
Time the feed through the last in-memory redraw,
including input handling, resize, width checks
and the scripted yields. Supply 8,192 admissions
across 64 workers in groups of 16 (`jn-burst`).
In `jn-draw` supply 2,048 new workers, draw
after every change and yield every four. The
driver prepares events before the feed and
checks frame hashes after it. Wall and CPU
through process exit charge both steps, explicit
collections and the independent input source.

| Median | Burst v0.2.2 | Burst branch | Draw v0.2.2 | Draw branch |
| --- | ---: | ---: | ---: | ---: |
| Feed ms | 6,813 | 734 | 1,397 | 815 |
| Feed CPU ms | 7,420 | 868 | 1,545 | 942 |
| Per commit p95 ms | 1.35 | 0.084 | 0.371 | 0.122 |
| Compose p95 ms | 1.66 | 0.774 | 0.654 | 0.441 |
| Loop p99 ms | 30.55 | 2.45 | 4.26 | 2.62 |
| Input p95 ms | 20.44 | 2.01 | 3.20 | 1.98 |
| Input p99 ms | 27.95 | 16.34 | 10.07 | 15.62 |
| Worst input ms | 46.55 | 22.63 | 22.13 | 22.31 |
| Input p99 after 50 ms | 27.95 | 2.46 | 3.69 | 2.54 |
| Through exit ms | 8,158 | 2,001 | 2,034 | 1,437 |
| Total CPU ms | 9,408 | 2,773 | 2,516 | 1,897 |
| Peak family MiB | 514 | 291 | 254 | 249 |

The feed improved 9.22× (8.15–9.46, SD
0.51) and 1.71× (1.68–1.77, SD 0.04).
All six pairs improved in both tests. Against
0a14bec, 8.44× (7.60–9.29) and 1.65×
(1.60–1.67). Through exit vs v0.2.2, 4.07×
(3.70–4.11, SD 0.16) and 1.40× (1.39–1.45,
SD 0.03).

In Draw, input p99 got worse in every pair.
Count each line sent every 2 ms during the
feed, through its delivery. Median samples per
process fell from 682 to 399. A roughly 20 ms
first render now occupies more of that smaller
sample. In `operations.json`, median first and
second render times fell from 20.07 / 0.77 to
19.89 / 0.65 ms. The after-50-ms row isolates
the effect. It cannot replace the full result.
A visible terminal has its own cadence and
backpressure. Measure it separately.

#### Was the extra heap a viewer leak?

`jn-held` and `jn-roots`, two rotations. Five
viewer lifetimes on one process, 4,096 committed
events apiece. Stop the screen and router, remove
listeners, drop events and force GC. In `jn-held`,
median heap at close was 16.81 MiB on release,
16.99 on 0a14bec and 19.53 on the candidate. Check the
same build across many more cycles and look
for the actual retained objects.

`lab/p6-jnt.sh` samples eight transitions,
their assignments and receipts and every router,
screen, private view, detached snapshot and
visible list with weak references. None survived
after cleanup. In `jnt-census` the heap after
five cycles was 17.06, 17.24 and 21.25 MiB.
The extra memory included 0.73 MiB of bytecode
and metadata and 2.85 MiB more in the large
object space. `after.json` summarizes the V8
snapshot. Self sizes omit references. The
sampled text category held 96 bytes. Results
were similar with follow-ups in `jnt-follow`.

In `jnt-long` (one process, 32 × 4,096), the
candidate used 32.08 MiB after one cycle,
32.49 after five, 28.79 after 12, 29.28 after
24 and 29.69 after 32. The driver still held
the input events and per-operation samples.
Bytecode fell from 1.27 to 0.54 MiB and large
objects from 3.66 to 0.81 by cycle 12. Closed
heap was 18.39 MiB. At 24 × 2,048
(`jnt-quick`, two pairs) both builds still
retained the code. 20.15 vs 20.13 MiB heap.

Change just V8's code collection. On the first
process per arm in `jnt-no-flush-byt`,
0a14bec / candidate heap after five cycles
was 21.27 / 21.25 MiB. With
`--bytecode-old-age=1` in `jnt-bytecode-old`,
17.10 / 17.12. Two-rotation medians including
the warm compile cache were 19.63 / 19.60
and 16.88 / 16.90 MiB. The faster viewer can
still cost memory at exit. These measurements
implicate the lifetime of compiled code. Keep
the normal V8 settings.

#### Follow-up navigation

`jra-draw-keys` assumed Down always selects
worker 2. With 64 workers, event 65 introduces
a dependent of worker 1. `kbc-old` confirms
that Down then focuses Needed by and leaves
worker 1 selected on all four builds including
release. `kbc-keys-{add,rounds,follow}` check
the exact group, Enter target and return path
after every commit through 513, including the
case of a single worker. `kbc-large` repeats
at 4,096 on five builds. All matched.
Keep the failed assertion with the initial
`jra-*` experiments.

#### When did a real PTY show the change?

`lab/p6-jnv.sh`, `iz-live.mjs`, `iz-host.py`.
Six rotations for each of six workloads, fresh
Node 26.14 processes, Pi TUI, reduced motion,
terminal default palette. Send arrow keys from
outside the viewer on a fixed clock. Each goes
through Pi's terminal handler. Check the selected
assignment, dependency focus and rendered cursor.
At the PTY master record arrival of the synchronized
frame end. This excludes emulator paint time and
monitor refresh.

As in the initial resize tests, schedule batches
20 ms apart. Follow starts with 4,096 workers and
adds 4,096 follow-ups, 32 per batch. Add starts
at 8,192 and adds 2,048 workers, 16 per batch.
Each has 20 keys and four resizes. An event can
be covered by a later count on the first frame
that includes its revision. The first two rows
start the clock before and after producer delay
respectively. Measure durable admission separately.

| Median, ms except where marked | Follow v0.2.2 | Follow 1a3db0d | Add v0.2.2 | Add 1a3db0d |
| --- | ---: | ---: | ---: | ---: |
| Scheduled event to PTY p95 | 2,262 | 14.02 | 2,028 | 14.98 |
| About to emit to PTY p95 | 78.49 | 13.21 | 68.77 | 14.28 |
| Key sent to PTY response p95 | 33.15 | 3.31 | 35.92 | 3.18 |
| Key sent to handler p95 | 31.61 | 1.86 | 32.44 | 1.94 |
| Handler to render request p95 | 1.83 | 1.88 | 3.61 | 2.84 |
| Resize to PTY p95 | 67.25 | 9.90 | 64.22 | 9.91 |
| Frame composition p95 | 1.97 | 2.58 | 3.58 | 3.90 |
| First frame | 748 | 738 | 821 | 815 |
| Active interval loop p99 | 68.52 | 3.98 | 41.60 | 4.40 |
| Active interval CPU | 5,695 | 844 | 5,097 | 765 |
| Frames | 89 | 149.5 | 89 | 150 |
| Bytes | 48,571 | 61,741 | 46,877 | 63,484 |
| Whole family peak MiB | 671 | 324 | 718 | 343 |
| Whole family CPU | 7,159 | 2,137 | 6,631 | 2,240 |
| Through exit | 6,428 | 3,937 | 6,133 | 4,007 |

`jnv-follow-4096-resize` and `jnv-add-8192-resize`,
respectively. At p95, scheduled event delay improved
162.49× (142.23–170.79, SD 10.89) and
134.73× (124.98–145.05, SD 6.68). The former
viewer fell behind its producer. Starting at actual
emission reduces those ratios to 5.90× and
4.71×. Key response improved 11.29×
(8.23–20.17, SD 4.81) and 11.29×
(7.37–12.81, SD 1.90). Through exit, 1.62×
(1.51–1.68, SD 0.07) and 1.51× (1.48–1.57,
SD 0.04). All six pairs improved on those
comparisons. Against 0a14bec, 136.42× and
93.59× on scheduled delay, 10.63× and 9.03× on
keys. Every pair paid for extra terminal traffic.
Most paid more to compose each frame.

The smaller `jnv-*` tests have 1,024 arrivals
in batches of 16 every 24 ms and 12 arrow keys.
Filter uses Queued, search uses a preselected
query of `Inspect` and all uses `worker`.
These measure moving in the result list. Filter
is 60 columns, move 30, the rest 120.
v0.2.2 / 1a3db0d, ms.

| Case | Key p95 | Scheduled event p95 | Emit to PTY p95 | Live CPU |
| --- | ---: | ---: | ---: | ---: |
| follow-1024-filter | 4.70 / 3.81 | 13.52 / 11.64 | 11.31 / 11.71 | 498 / 214 |
| add-2048-move | 8.14 / 4.02 | 12.40 / 11.93 | 10.41 / 12.26 | 668 / 209 |
| follow-1024-search | 8.46 / 3.97 | 12.49 / 11.96 | 10.56 / 11.91 | 854 / 241 |
| follow-1024-all | 10.25 / 4.02 | 14.11 / 12.30 | 11.97 / 12.63 | 949 / 267 |

With no large producer backlog, emit to display
got slower in all four median results. Pi can
wait for its next frame even when the viewer
finishes earlier. Over the six workloads, 528
keys per build. No merged keys or missed resizes.
Worst request on 1a3db0d 5.10 ms. Worst visible
key delay 8.04. The 100 ms p95 target is still
for the request.

I checked the 120, 60 and 30 column frames
in Follow `jn-ok-1` and Add `jn-ok-4`. At
120 the inspector and list agree side by side.
At 60 they stack. At 30 the group focus stays
distinct from worker focus, and the inspector
shows the selected ID. The list truncates
`worker-1/1` to `wor…-1/1` even with several
free columns on a queued row. Test adapting the
identity column to the actual statuses. Preserve
the warning for unconfirmed cleanup, the
assignment number and suffix of longer IDs.

#### First draw and searches that stay empty

On the first 120 column frame, the sampled time
in Pi TUI's `graphemeWidth` alone was 14.42 ms.
See `jnw-cold-default-120-0/jn-ok-1/add-32-feed.cpu`.
Pi checks a full emoji pattern for some characters.
The first attempt to measure this separately
used a timestamp out of scope (`logs/p6-jnw-cause`).
`lab/p6-kdw.sh` fixes the timer and tries twelve
strings before rendering, including skipping the
test. Two rotations, Node 26.14, 1a3db0d. Time
through the first frame includes both probes,
one turn of the loop for a nonempty probe and
delivery of the first admission. Memory terminal.

| Probe | Measure width, ms | Truncate, ms | Render, ms | Through frame, ms |
| --- | ---: | ---: | ---: | ---: |
| Skip | 0.01 | 0.00 | 20.08 | 20.88 |
| ñ | 0.56 | 0.19 | 19.91 | 21.41 |
| 🪅 | 13.80 | 1.61 | 5.43 | 21.71 |
| ✓ | 14.62 | 1.51 | 4.71 | 21.63 |

Reject prewarming. It moves almost all of the
time into the probe. Keep the same icons and
Pi's width rules.

An empty search showed a different problem.
If there's no visible selection after an
admission, the router looks for a new one.
With no hits that can mean searching every prior
row for each arrival. Try remembering just the
empty result (`jnu-simple`), collecting new hits
until the next search (`jnu-matches`), or using
the queue and occupied counts to rule out
an empty filter before selecting or rendering
(`jnu-more`, also collects hits).

`lab/p6-jnu.sh`, one pass to pick experiments.
Feed 4,096 single admissions, render every
16 plus boundary frames at 120, 60 and 30
columns. Include selection, render and checks
in elapsed ms. Same frame and state digests.

| Search or filter | 1a3db0d | Empty and check counts at selection | Remember hits | Hits and both count checks |
| --- | ---: | ---: | ---: | ---: |
| Default | 351 | 343 | 357 | 346 |
| Inspect | 450 | 459 | 360 | 353 |
| Specific task | 425 | 425 | 310 | 297 |
| No hit | 2,328 | 322 | 316 | 311 |
| Attention | 1,088 | 376 | 1,088 | 322 |
| Finished | 748 | 379 | 783 | 333 |
| Queued | 393 | 365 | 356 | 368 |

`jnu-rows` also appended to a retained list
of outstanding rows. It made the default case
slower at 367 ms. Drop that extra state.
`jnu-finished` reused a finished view when
all the new rows were queued. A new dependent
can still change the view of an old row.
Keep invalidating those links. Test how the
other designs handle a changing search,
an explicit reveal and a new owner.
