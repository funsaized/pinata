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
- [ ] 3. Reduce repeated durable work. Try grouping independent observations,
      concurrent immutable publication, bounded verification and vectored I/O.
      Stage against private state and publish only after sync. Retain exact
      request recovery, valid partial prefixes, owner checks and fault hooks.
      Compare 1/8/32/64 workers, stress, chain and builder.
- [ ] 4. Scale admission, queue release, inbox and notifications with changed
      entries. Compare queue-1000, fanin-256, batches-8, wide DAGs, follow-ups,
      nested grants and historical scans. Check generated cases against scans
      and baseline effects. Aim for 10× lower ready-to-request tails.
- [x] 5. Measure saved and live status, exact reads, latest, replay, reopen,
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
      reports, `codemode`, notices, context and memory. Keep credentials, grants,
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
loopback providers only. No paid calls, remote changes or releases.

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
- [ ] Measure search, navigation, live and saved viewers, including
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

- [ ] Open a Pi address menu with 8, 1024 and 4096 queued workers.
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
- [ ] Hold the only slot and measure 48 sends and exact retries, both
      active and queued. Measure follow-ups and individual additions
      separately. Try skipping irrelevant effect checks and updating
      individual receipts and inputs through the existing projection
      writer. Require receipt identity, exact numeric and special key
      ordering, detached snapshots and the same delivery evidence.
- [ ] Cancel the queue with and without concurrent retries. Compare
      publication under the command queue, independent publication
      followed by a new turn, and sharing the observation writer.
      Predict at least 2× lower time from receipt to last result with
      groups of 8–16. Protect the active stop, first result and p95
      controls. Keep every artifact sync, notification and revision,
      including zero usage for assignments that never ran.
- [ ] A parent in the only slot asks for the whole child team, the next
      completion and the last child. Compare a chain, independent work,
      a shared predecessor and a final dependency on the running parent.
      Repeated traversal can take quadratic time even with one edge per
      child. Compare one visited set, a single backward walk and the
      reverse index. Seek at least 10× faster waits on a 1024-child chain.
      Check status, exact retry, authority, last-child blocking, close
      and reopen. Separately measure the cost of unrelated workers.
- [ ] Replay the original groups for 8, 64 and 1000 assignments. Isolate
      copying and validation from file and directory waits. Compare
      validation once inside a private ownership boundary, changing
      the store reply, a specialized copier and preparing a full
      record before chaining. Keep the exact bytes, every event and
      the final projection. A CPU saving alone does not justify a new
      trusted path. Require 10% on a relevant production boundary.
- [ ] Widen reservations after observed progress or low queue delay.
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
