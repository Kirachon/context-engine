# Question passages: local, experimental, off by default

The optional local keyword route ranks nearby distinct terms rather than the
first mention of a question word. For example, ask `How does the invoice
collector reconcile outstanding balances?` and inspect the returned lines.
This is a lexical heuristic, not a model or a proof of program behavior.

## Try it in an isolated workspace

Use a current, healthy index. Start a fresh server with the following environment:

```text
CONTEXT_ENGINE_OFFLINE_ONLY=1
CE_RETRIEVAL_PROVIDER=local_native
CE_INDEX_STATE_STORE=true
CE_PERF_PROFILE=default
CE_RETRIEVAL_QUESTION_PASSAGES_V1=true
```

Call `codebase_retrieval` with the ordinary request profile and `top_k: 5`.
Unset the last variable and restart to roll back. No new index format, separate
index build, model, network call or dependency is needed. The experiment
separates persisted result-cache keys and keeps normal freshness checks.

- Only unscoped, short English questions on the local keyword fallback qualify.
  The internal search limit must be at most ten. Bare identifiers, quoted or
  dotted names, paths, explicit filters and recognized negations stay on the
  existing route. Stale, busy and unchecked indexes do not opt in.
- Leave SQLite search, chunk search, hybrid retrieval, LanceDB, watcher policy
  refresh, request memo v2 and internal request caching off. Those modes, a
  non-default performance profile or the rollout kill switch disable this route.
  It does not fix cache behavior in those other profiles.
- At most 12 retained terms, 192 occurrences per candidate and 600 UTF-16 units
  per preview. The existing candidate limit still applies; evidence after the
  occurrence cap, across distant passages or outside that window can be missed.
  Matching is approximate and may include unrelated substring hits.

## Why not enable it by default?

On 66 previously used questions across six pinned public projects, an offline
Linux replay returned every required file in the first five results for 48
questions versus 14 on the unmodified build. All required evidence was visible
for just 20 versus zero (standalone BM25: 32 file sets and 14 evidence sets).
On a separate 16-question set kept out of development, all required files
improved from 6 to 16 and all evidence from 3 to 9. One previously correct
evidence result regressed despite finding the right file. The result is not a
general accuracy or speed claim.
Across paired runs, first-request median/p95 was 41/159 ms versus 39/146 ms;
repeat was 15/60 ms versus 16/60 ms. A high-match synthetic case was slower on
repeat. Do not assume a speedup or Windows performance.

The native Windows workflow runs the new suite. To repeat the subset locally,
use Node 22 and explicitly select these suites:

```powershell
npm run test:windows-index -- tests/mcp/questionPassages.test.ts tests/mcp/windowsIndexPaths.test.ts tests/mcp/scopedKeywordRefill.test.ts tests/mcp/localResultFreshness.test.ts
```
