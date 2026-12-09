# Public-repository retrieval benchmark pilot

This is a measurement supplement to [Benchmarking Gates](BENCHMARKING_GATES.md), not a change to the delivery plan or thresholds.

## Compare on the same machine

- Use [ripgrep](https://github.com/BurntSushi/ripgrep) as the exact-text baseline, with a documented deterministic file-ranking policy.
- Compare Context Engine fast and deep retrieval at the same file or token budget. Use [Serena](https://github.com/oraios/serena) only as a symbol/reference-navigation comparator and [Zoekt](https://github.com/sourcegraph/zoekt) as an indexed text-search comparator for larger repositories. Don't compare timings published on different hardware.
- Sample 30 tasks frozen before tuning: 10 exact identifier/path lookups, 10 behavior questions and 10 cross-file or test-discovery questions. Pin TypeScript and Python revisions; split tuning and holdout by repository where possible. [SWEbenchCodeRetrieval](https://huggingface.co/datasets/embedding-benchmark/SWEbenchCodeRetrieval) supplies Python issue-to-file examples. Run against pre-fix checkouts with issue text as input; use changed files as incomplete relevance labels and adjudicate disagreements separately.
- Report hit@5, recall@10, reciprocal rank, p50/p95, build/index time, one-file refresh time, peak RSS and disk size by query family. Keep first use, indexed client-cold, and warm results separate. Repeat on Linux and Windows, with pinned Node versions (SQLite FTS availability can vary).
- Measure [draft PR #22](https://github.com/Kirachon/context-engine/pull/22) on top of current main in a separate checkout before reimplementing its ignore-matcher and lexical-index changes. Choose the weakest measured query family first. Try exact-symbol routing for slow literal lookups, bounded graph context for cross-file misses, or local reranking only where correct candidates already appear but rank too low. Keep all existing gates and use no paid APIs.

## Capture ranked results

```powershell
$env:CE_RETRIEVAL_PROVIDER = "local_native"
$env:CONTEXT_ENGINE_OFFLINE_ONLY = "1"
npm run -s bench -- --mode retrieve --workspace C:\repos\public-checkout --query "find the declaration of ExampleSymbol" --retrieve-mode fast --topk 10 --iterations 10 --record-ranked-paths --json
```

Use `--cold` for fresh clients and `--bypass-cache` for uncached retrieval; a cold client is not a cold index. `payload.ranked_path_samples` records the zero-based query index, measured elapsed time, and paths deduplicated at first rank. It excludes warmups and adds no source snippets. The artifact still includes workspace metadata and a query, so use public checkouts for shareable comparisons. A small output budget may yield fewer distinct files than the chunk limit; score the returned list without padding.

## Check whether the needed code ranges survived

Add `--record-ranked-ranges` to a retrieve JSON run. It works independently of `--record-ranked-paths`. For each measured query, `payload.ranked_range_samples[].ranges` keeps every returned result in rank order, including repeated files. Entries contain only the path, reported one-based inclusive line bounds (or null for an unknown/invalid range), and `content_chars` (UTF-16 code units of the returned content). No snippet text is added. The reported range is provider metadata, not a guarantee that every line appeared verbatim.

Before looking at results, label two disjoint required ranges for selected same-file tasks. Use the same retrieval mode, top K, and `payload.requested_max_output_chars` on both arms. That last setting is the requested retrieval limit, **not** a hard cap on the final combined evidence. For a fixed delivered-content budget, take the ordered prefix of whole results whose cumulative `content_chars` fits the predeclared budget; stop at the first result that would exceed it. Unknown bounds consume budget but earn no range credit. For each labeled range, require its complete interval to be covered by the union of valid returned intervals from its file; report individual range coverage and whether **both** ranges were covered. Keep file-only and range-based results separate.
