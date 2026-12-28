# Verified unchanged incremental batch trial

This is an opt-in local indexing optimization, not a new index format.
The normal indexer already supports incremental add/change/delete events. It can
still rebuild graph artifacts and rotate the index marker when an editor emits
a redundant change notification for identical content.

With `CE_SKIP_UNCHANGED_INCREMENTAL_BATCH=true`, a previously verified,
unrestricted, offline local text index can retain its exact saved generation
for a batch of already indexed identical text files. It re-reads every
reported source, checks each non-link path component and file identity before
and after the read, verifies the saved digest and checks the saved revision and
current access policy. The trial is bounded to 128 reported files; a larger
batch keeps the ordinary behavior. It skips only the entire unchanged batch. It does not
claim a new full-index timestamp and clears overlapping in-process result
caches. An actual content change, deletion, binary/metadata-only file, unknown
or partial index, EOL-normalized hashing, additional retrieval backend,
watched-policy refresh or restricted roots retains ordinary behavior.
A competing index publication, replaced path component or scope change during
the check is rejected.
This is not cross-process locking or an assertion that unreported changes have
not occurred. The next normal status check still verifies corpus freshness.

Example for a disposable local benchmark, not a suggested default profile:

```bash
npm ci
npm run build
CE_SKIP_UNCHANGED_INCREMENTAL_BATCH=false node scripts/ci/benchmark-unchanged-incremental.mjs
CE_SKIP_UNCHANGED_INCREMENTAL_BATCH=true node scripts/ci/benchmark-unchanged-incremental.mjs
```

The script creates temporary fictional source files, indexes the corpus, times
five redundant ten-file batches, compares the index state byte-for-byte, then
changes an actual source and verifies its new content through retrieval. It is
a direct service measurement, not complete MCP round-trip or physical disk
latency. Do not turn the trial on generally based on one synthetic benchmark.

## December 28, 2026 synthetic verification

Cloud Linux, Node 24.24.0. Median of five batches, ten unchanged files per
batch, separate fresh fictional workspaces per mode. This is single-run
exploratory evidence with concurrent machine activity; do not extrapolate
to real projects or Windows.

| Source files | Prior main | Candidate flag off | Candidate flag on | Off/on |
|---:|---:|---:|---:|---:|
| 100 | 39.71 ms | 17.95 ms | 10.24 ms | 1.75x |
| 1,000 | 94.74 ms | 103.62 ms | 11.85 ms | 8.74x |
| 3,000 | 352.87 ms | 371.34 ms | 12.89 ms | 28.81x |

All three flag-on states stayed byte-for-byte unchanged; all flag-off states
were rewritten. The changed-file follow-up was retrieved correctly in all
nine cases. No claims are made about full rebuild speed, a fresh persisted
graph, or actual Windows performance. Cross-platform CI tests the safety
fallback; representative workloads and Windows performance must be measured
before default enablement.
