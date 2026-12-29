# Flag Registry

Runtime and rollout control flags used by operators.

## Governance flags

| Flag | Type | Default | Owner | Purpose |
| --- | --- | --- | --- | --- |
| `CE_ROLLOUT_KILL_SWITCH` | boolean | `false` | On-call operator | Immediate runtime-first stop for new rollout behavior. |
| `CE_ROLLOUT_STAGE` | string | `dark_launch` | Release owner | Current active stage: `dark_launch`, `canary`, `controlled_ramp`, `ga_hardening`. |
| `CE_ROLLOUT_CANARY_PERCENT` | integer | `5` | Release owner | Percent of traffic in canary or controlled ramp. |
| `CE_ROLLOUT_ENFORCE_GATES` | boolean | `true` | Release owner | Blocks stage progression when KPI gates fail. |
| `CE_ROLLOUT_BASELINE_ID` | string | empty | Perf owner | Baseline dataset/run identifier used for gate comparisons. |
| `CE_RETRIEVAL_HYBRID_V1` | boolean | `false` | Search owner | Enables hybrid retrieval planning signals (semantic + keyword + symbol-aware). |
| `CE_RETRIEVAL_RANKING_V3` | boolean | `false` | Search owner | Enables stronger ranking signal set (v3) behind staged rollout. |
| `CE_CONTEXT_PACKS_V2` | boolean | `false` | Search owner | Enables richer context-pack output sections (why selected + dependency map). |
| `CE_RETRIEVAL_QUALITY_GUARD_V1` | boolean | `false` | Search owner | Enables quality-guard state reporting and blend/revert fallback controls. |
| `CE_RETRIEVAL_PROVIDER_V2` | boolean | `false` | Search owner | Enables provider-level V2 migration seam hooks while keeping legacy behavior as default. |
| `CE_RETRIEVAL_ARTIFACTS_V2` | boolean | `false` | Search owner | Enables versioned retrieval artifact metadata hooks for V2 migration evidence. |
| `CE_RETRIEVAL_SHADOW_CONTROL_V2` | boolean | `false` | Search owner | Enables V2 shadow/canary control-plane hooks without changing default caller responses. |
| `CE_RETRIEVAL_TREE_SITTER_V1` | boolean | `false` | Search owner | Enables Tree-sitter-backed parser extraction for supported code files with heuristic fallback. |
| `CE_RETRIEVAL_QUESTION_PASSAGES_V1` | boolean | `false` | Search owner | Offline local natural-language passage trial; see [eligibility and limits](question-passages.md). |
| `CE_RETRIEVAL_QUESTION_ACTIONS_V1` | boolean | `false` | Search owner | Additional experimental verb families. Requires the eligible question-passages trial; uses a separate result cache. |
| `CE_RETRIEVAL_QUESTION_EVIDENCE_V1` | boolean | `true` (eligible fallback only) | Search owner | Bounded source-backed basename and quantity hints; see [operator limits](local-question-evidence.md). |
| `CE_EXACT_PATH_HINT_RESCUE` | boolean | `true` (eligible empty exact fallback only) | Search owner | Bounded persisted graph path hints verified against current live source. Set false to disable; not the experimental graph rescue. |
| `CE_RETRIEVAL_CHUNK_SEARCH_V1` | boolean | `false` | Search owner | Enables the chunk-aware exact search foundation for the next retrieval phase. |
| `CE_RETRIEVAL_SQLITE_FTS5_V1` | boolean | `false` | Search owner | Enables the SQLite FTS5 lexical backend for keyword fallback when available. |
| `CE_RETRIEVAL_LANCEDB_V1` | boolean | `false` | Search owner | Enables the LanceDB-backed vector backend for the MVP vector path when dense retrieval is requested. |
| `CE_RETRIEVAL_TRANSFORMER_EMBEDDINGS_V1` | boolean | `false` | Search owner | Enables the local transformer embedding runtime for vector-backed retrieval paths, with deterministic hash fallback if the model cannot load. |

## Queue policy flags

Queue saturation is controlled by the search queue. Roll it out with `observe -> shadow -> enforce`.

| Flag | Type | Default | Owner | Purpose | Rollout use |
| --- | --- | --- | --- | --- | --- |
| `CE_SEARCH_AND_ASK_QUEUE_MAX` | integer | `50` | Search owner | Maximum in-flight + waiting requests for the interactive lane before saturation handling starts. | Start here during dark launch sizing. |
| `CE_SEARCH_AND_ASK_QUEUE_MAX_BACKGROUND` | integer | `50` | Search owner | Maximum queue size for the background lane. Keep this separate from interactive pressure. | Tune alongside the interactive cap when background work is expected. |
| `CE_SEARCH_AND_ASK_QUEUE_REJECT_MODE` | string | `enforce` | Search owner | Saturation mode: `observe`, `shadow`, or `enforce`. | Use `observe` first, `shadow` during sampled rehearsal, `enforce` only after rollout evidence is green. |

Reject mode guidance:
- `observe`: log saturation only. Do not reject requests. Use for initial dark launch and baseline collection.
- `shadow`: keep the user-visible path unchanged while monitoring saturation during sampled traffic or shadow rehearsal.
- `enforce`: reject overflow with `retry_after_ms`. Use only after observe/shadow evidence shows the queue caps are safe.

## Retrieval fallback and shadow flags

These env vars belong to the retrieval fallback domain, not the AI-provider runtime contract.
The legacy semantic parallel-fallback toggle is retired from the active operator registry; only the empty-array compatibility fallback remains active here.

| Flag | Type | Default | Owner | Purpose |
| --- | --- | --- | --- | --- |
| `CE_SEMANTIC_EMPTY_ARRAY_COMPAT_FALLBACK` | boolean | `false` | Search owner | When the semantic provider returns explicit `[]`, allow a keyword fallback for compatibility with older retrieval behavior. |
| `CE_RETRIEVAL_SHADOW_COMPARE_ENABLED` | boolean | `false` | Search owner | Sample shadow comparisons between provider-backed retrieval and the fallback path. |
| `CE_RETRIEVAL_SHADOW_SAMPLE_RATE` | number | `0` | Search owner | Shadow comparison sampling rate between `0` and `1`. |

## Existing performance and telemetry flags (reference)

| Flag | Purpose |
| --- | --- |
| `CE_METRICS` | Enable in-process metrics collection. |
| `CE_HTTP_METRICS` | Expose HTTP `/metrics` endpoint when HTTP server is enabled. |
| `CE_TOOL_RESPONSE_CACHE` | Enable cross-request tool response caching (when index state is enabled). |
| `CE_SKIP_UNCHANGED_INDEXING` | Skip indexing unchanged files (when index state is enabled). |
| `CE_DISCOVERY_MANIFEST_DISABLED` | Disable canonical discovery manifest production (R3a rollback lever); `produceAndPersistDiscoveryManifest` skips production and leaves any previously persisted manifest untouched. No consumer reads this manifest yet. |
| `CE_WATCHER_DISCOVERY_MANIFEST_DISABLED` | Disable watcher adoption of the canonical discovery manifest (R3b1 rollback lever); the MCP server's file watcher falls back to the legacy `getIgnorePatterns`/`getExcludedDirectories`/`normalizeIgnoredPatterns` ignore wiring with no post-event eligibility gate. |
| `CE_WATCHER_POLICY_REFRESH` | Experimental, default `false`. With `--watch`, `CONTEXT_ENGINE_OFFLINE_ONLY=1` and `local_native` file search, reconcile changes to root `.gitignore` and `.contextignore` (plus the existing legacy ignore file), including negation. Disabled by watcher rollback, rollout kill switch, hybrid, chunk, SQLite or LanceDB. No change to direct file access permissions. |
| `CE_RETRIEVAL_DISCOVERY_MANIFEST_DISABLED` | Disable chunk/dense/vector/lexical store adoption of the canonical discovery manifest (R3b2 rollback lever); `chunkIndex.ts`, `denseIndex.ts`, `lancedbVectorIndex.ts`, and `sqliteLexicalIndex.ts` fall back to their exact pre-R3b2 behavior (trusting `.context-engine-index-state.json` entries and, for the lexical store's empty-state bootstrap, its own ad hoc directory walk) with no canonical-manifest filtering. |
| `CE_RETRIEVAL_DISCOVERY_MANIFEST_CACHE_TTL_MS` | Optional post-completion cache TTL (milliseconds) for the R3b2 canonical-manifest walk shared by the chunk/dense/vector/lexical stores. Defaults to `0` (no staleness window; only concurrent in-flight callers are de-duplicated) so add/delete changes are always reflected on the next refresh. |
| `CE_GRAPH_DISCOVERY_MANIFEST_DISABLED` | Disable graph-store adoption of the canonical discovery manifest (R3b3 rollback lever). Unlike R3b1/R3b2's levers, this does **not** restore a prior recursive-walk fallback (that fallback was removed) -- `persistentGraphStore.ts`'s `refresh()` instead reports an explicit `graph_manifest_unavailable` degraded result and never touches whatever graph artifacts are already persisted on disk. |

### Offline watcher policy trial

Start a new process with `CE_WATCHER_POLICY_REFRESH=true CONTEXT_ENGINE_OFFLINE_ONLY=1 node dist/index.js --workspace <path> --index --watch` on the default or fast profile. A control batch rescans all allowed files for the local index, including unchanged survivors. The existing graph refresh and status freshness checks can read files again. This is a correctness trial, not a latency optimization. On a failed read, walk or index-state write during refresh, the prior policy remains in use; fix the cause and trigger another watcher event to retry. A valid empty result replaces the old membership. Ignore patterns narrow search, not the client's filesystem permissions.

Policy revisions and result caches are scoped to the watcher's lifetime in this process. Other live clients in that process use the same accepted rules with their own roots. After the last watcher shuts down, recreate clients rather than reusing pre-watch clients. To roll back, unset the flag and restart with `--index`. This trial does not coordinate separate processes or change graph/symbol navigation.

## Operator usage

Enable kill switch:

```bash
export CE_ROLLOUT_KILL_SWITCH=true
```

Set stage:

```bash
export CE_ROLLOUT_STAGE=canary
export CE_ROLLOUT_CANARY_PERCENT=10
```

## Change policy

- Additive only: new flags must not break existing defaults.
- Any default change requires update to `docs/CONTRACT_FREEZE.md`.
- `CE_ROLLOUT_KILL_SWITCH` semantics are frozen for this rollout.

### Unchanged incremental batch trial

`CE_SKIP_UNCHANGED_INCREMENTAL_BATCH=false` (default). The opt-in trial
requires the verified offline plain-text index, index-state store and
skip-unchanged flag with EOL normalization disabled. It leaves redundant batch
artifacts untouched and falls back to ordinary indexing outside that narrow
scope; the rollout kill switch disables it. See
[the trial and benchmark](benchmarks/unchanged-incremental-batch.md).
