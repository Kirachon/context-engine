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
- At most 12 retained terms, 192 literal occurrences per candidate and 600 UTF-16 units
  per preview. The existing candidate limit still applies; evidence after the
  occurrence cap, across distant passages or outside that window can be missed.
  Matching is approximate and may include unrelated substring hits.

## When the question uses a different verb than the code

With **both** the passage flag above and `CE_RETRIEVAL_QUESTION_ACTIONS_V1=true`,
a question like “Where do we cancel a shipment?” can surface `abortShipment`. Eight small verb families cover removal,
persistence, cancellation, selection, merging, validation, fetching and retries.
Leave the action flag unset to keep the original passage rankings and cache
namespace. The action flag alone does nothing. A verb alone is insufficient:
a separate subject from the question must also occur nearby in source code. The scorer checks up to 48 action matches per
candidate, with a 150-UTF-16-unit radius and up to 48 subject matches per window.
This does not index new files, call an external service or change the separate
freshness-question route. It matches names and nearby words, not program
semantics: it can still mistake a log, comment, or opposite operation for the
implementation. The returned file and lines are the evidence to inspect.

On 12 authored synthetic regression cases (24 files in PHP, Rust, TypeScript,
Python and Go), the intended file ranked first in 4/12 on base `b235758` and
12/12 with this change; both had 12/12 in the first three. This fixture tests the
specific feature, not general search quality. A separate, frozen 12-question
transfer set showed no top-rank gain: 2/12 first on both builds, with all 12
in the first three. One inverse-operation control slipped from second to third
(mean reciprocal rank: 0.583 to 0.569). The default route and original
passage-only mode remain available without this extra opt-in. To reproduce,
build the reference and candidate separately, then run the scripts from the
candidate:

```sh
node evals/runQuestionActionFixture.mjs /absolute/path/to/built-checkout
node evals/run-offline-action-transfer.mjs /absolute/path/to/built-checkout/dist/index.js passages
node evals/run-offline-action-transfer.mjs /absolute/path/to/built-checkout/dist/index.js default
node evals/run-offline-action-transfer.mjs /absolute/path/to/built-checkout/dist/index.js actions
```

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
