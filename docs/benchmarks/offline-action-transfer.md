# Offline retrieval: independent transfer check

This is a small controlled test of file ranking and whether a returned snippet contains the operation being asked about. It is not a general accuracy score. The fixture was written independently of the new action-ranking implementation and frozen before scoring. The fixture is now public and must not be called a fresh holdout for future changes.

## Method

Start a new offline native MCP process and an empty disposable workspace for every run. Index the fictional files, then require an idle, non-stale index with matching saved and live generation fingerprints. Ask the same twelve questions via `codebase_retrieval(top_k: 5)`. The four small domains use TypeScript, Rust, PHP and Python. Each has two user-language paraphrases and a same-domain control. Neighbors include an inverse operation, a similarly named file or operation, documentation, and test code. A direct canary query checks that the ignored file is absent; the runner also checks each ordinary answer. No network AI provider, local model or real user data is needed.

- Baseline: `b23575889b8b86c19a51ba2744dc650ab8244dd9`.
- Frozen fixture: `evals/fixtures/offline-action-transfer.json`, SHA-256 `e3972f5ebaef7bca1de0a1063903f41b5923675b7526574093c1a9c9fee3671e`.
- Environment: Linux x86_64, Node 24.24.0. No Windows or production-repository transfer is inferred.
- Same fixture, runner, result limit and offline profile for both builds. The ordinary profile enables neither trial. The passage profile enables only the existing question-passage pilot; the actions profile also opts into experimental action ranking. Output records per-query ranks/returned paths as well as aggregate results.
- Evidence means the expected code anchor was in the returned snippet of the expected file, not merely that the right path occurred. MRR@5 is the mean reciprocal rank of the first correct file, with misses counted as zero.

## Scorecard

| Server and mode | Correct first | In top 3 | In top 5 | Evidence first | Evidence in top 5 | MRR@5 |
|---|---:|---:|---:|---:|---:|---:|
| Baseline, ordinary | 1/12 | 7/12 | 11/12 | 1/12 | 11/12 | .375 |
| Candidate, ordinary | 1/12 | 7/12 | 11/12 | 1/12 | 11/12 | .375 |
| Baseline, question passages enabled | 2/12 | 12/12 | 12/12 | 2/12 | 12/12 | .583 |
| Candidate, question passages enabled | 2/12 | 12/12 | 12/12 | 2/12 | 12/12 | .583 |
| Candidate, passages + experimental actions | 2/12 | 12/12 | 12/12 | 2/12 | 12/12 | .569 |

Experimental action ranking did **not** improve first-place or top-three accuracy on this independent corpus. Against the existing passage profile, eleven expected answers stayed at the same rank. The PHP task asking where saved survey answers are **read** fell from second to third. On eight paraphrases, MRR was unchanged (.563); on four controls, .625 fell to .583. Ordinary and passage-only rankings remained unchanged when actions were disabled. A repeat run in the actions profile reproduced the same rankings and the ignored canary never surfaced.

Keep action ranking explicitly **opt-in**. Development-fixture gains do not establish general improvement: ten of twelve first results on these tasks were not the expected file, both before and after. There are only four domains and one synthetic corpus; this exercise makes no latency, language-wide or downstream-answer-quality claim.

## Reproduce

Build baseline and candidate in separate checkouts (`npm ci && npm run build`), then run from the candidate checkout so the fixture and runner stay identical:

```sh
node evals/run-offline-action-transfer.mjs /absolute/baseline/dist/index.js default
node evals/run-offline-action-transfer.mjs /absolute/baseline/dist/index.js passages
node evals/run-offline-action-transfer.mjs /absolute/candidate/dist/index.js default
node evals/run-offline-action-transfer.mjs /absolute/candidate/dist/index.js passages
node evals/run-offline-action-transfer.mjs /absolute/candidate/dist/index.js actions
```

The command prints a JSON scorecard and per-query results; the small temporary workspace is removed on exit.
