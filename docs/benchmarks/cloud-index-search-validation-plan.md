# Cloud-first Context Engine candidate

Pinned baseline: 95c4cfacd5a8dd76beeb316e7719cfd5178b1c42 (#62).

## Final decisions from party review
- **Cross-file evidence:** A separate default-off option for explicit “implementation and its tests” requests. Select a pair only when returned source shows the implementation and a test assertion which verifies it. If evidence is weak, scoped, stale, or the budget cannot hold both, leave the existing results unchanged. Reuse bounded reads; protect qualified names, ordinary questions, and the successful AI path. The former broad pilot stays off.
- **Search overhead:** Only skip ignore-pattern matching where the absence of a required literal makes a match impossible. Keep the existing matcher for every ambiguous case. Differential-test platform/path/glob edge cases and prove the exact index and ranked result contracts are unchanged.
- **Large-project indexing:** Trial bounded parallel verification of existing graph content hashes. Preserve every file/hash, stable ordering, read failure handling, memory bounds, and unchanged reuse decisions. Withhold if full and incremental timings do not justify the change on representative cloud storage.
- **Independent validation:** Blind 12-question executable-evidence holdout over five pinned public projects and three languages, plus ten protected controls. Frozen before coding, SHA-256 e023fd28fc143221b139610d8bff4c6699de748a933a7b126ff09d8647674d16. Do not expose answers to authors. For cross-file work require three extra complete blind answers and two extra seen-case complete answers, no complete/all-file losses, retain F11, zero false pairs or invalid ranges; runtime stays off until separately reviewed for activation.

## Ship gates
1. Use actual MCP results, separating files found from source lines shown. Grade identical budgets. Recheck #62 in ordinary AI-capable mode with successful/missing provider stubs and offline separately. Preserve exact-name, scoped, undo/edit/delete, and no-extra-read guarantees.
2. Compare a clean baseline and candidate in rotated first and repeat timings; include literal/ranked rg with invocation overhead identified. Time fresh and incremental indexing separately; report peak memory plus host limitations. A microbenchmark alone is not an end-to-end speedup claim.
3. Peer-check exact combined diff and acceptance evidence; exclude failed lanes and rerun what remains. Build, run relevant checks, commit and push a test branch/PR. No main merge, deployment, launch change, or Windows PC work in this wave.
4. Report only when the exact pushed candidate meets the cloud gates or a verified blocker prevents that. Include a local smoke checklist and note the current build remains untouched.

## Local smoke test after cloud checks

Use a separate Windows build and a disposable project copy on the project drive. Do not replace the daily launcher or clear its index.

1. Confirm the candidate revision and existing AI setting. Run `codebase_retrieval` for “How does Context Engine decide whether its saved index is out of date?” The first excerpt should show the deciding code and six checks. Run one exact function-name lookup as a control.
2. On the same disposable files, record a first and repeated search with each build. Check that matching source, ranges and ranking are unchanged before interpreting time.
3. Build the disposable index once, then edit one file, update, and check that search sees the edited content. Compare full and incremental timings separately; confirm abort or read failure does not replace the last good index.
4. Leave the daily build unchanged until the isolated Windows results are reviewed.
