# Performance

See the [current benchmark guide](../../README.md#performance) for commands,
storage requirements and the 10% attribution rule. The
[v0.2.3 guide](https://github.com/funsaized/pinata/blob/v0.2.3/README.md#performance)
records the rules at release.

These studies use different baselines. Compare each result with the revision
and workload named in that study.

- [First study](performance-plan.md#result-at-a-glance) compares workspace,
  history and launch costs against `4f0109f`.
- [Follow-up study](performance-plan-v2.md#what-to-review-first) compares
  steering, recovery, storage and terminal changes against v0.2.2.
  In the [combined verification](performance-plan-v2.md#combined-verification),
  median setup time exceeded the 40 ms Linux limit at both 32 and 64 workers.

The studies refer to local measurements under `bench/results/`. Git ignores
that directory.
