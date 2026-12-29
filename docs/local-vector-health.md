# Local vector runtime health and exact hash retrieval

MCP index_status retains the existing index and freshness fields. Its additive retrievalProvider identifies the active code-retrieval provider. The vectorSearch record describes this process's observed vector search backend for the selected workspace, authorized source scope, and saved index generation, not a startup configuration guess:

- disabled: the vector feature is disabled, so it is noncritical for composite health.
- not_requested: no completed probe for this workspace/generation/configuration. A configured embedding may be shown with active=null.
- ready: actual vector search completed (even when no relevant candidates were returned). The backend and successfulSearches count are vector operations, including query variants, not MCP requests or model invocations.
- empty / failed: no materializable vector documents or vector search failed. Do not treat a healthy embedding model as a ready vector search backend.

Embedding runtime and vector search are separate: configured hash-32 is a deterministic token-hash runtime, not learned semantic embeddings. Missing learned models can degrade to hash; the existing fallback diagnostics remain intact. No successful real learned embedding is inferred from hash success. Receipts are in process, bounded, invalidated by clear, current corpus/scope/configuration changes, and not hydrated from an old vector index.

On the active LanceDB hash path (including downgrade), a single code-looking identifier or explicitly backticked symbol may return dense candidates only when the exact whole identifier is present in the stored source and is still present in an authorized current source read. The original query is checked even if it was rewritten into variants. Ordinary natural-language queries retain normal retrieval; the guard does not create evidence or promise conceptual semantic recall.

## Why keyword search can work with lexical or vector unavailable

In `index_status`, `components.lexical.backend: "sqlite_fts5"` refers specifically
to the optional SQLite full-text index, not all keyword retrieval. With
`enabled: false` it is noncritical. For a local-native provider,
`fallbackPolicy: "native_keyword_scan"` means keyword search can scan source
without SQLite; this is a routing capability, not a receipt that an individual
query ran, succeeded, or found a matching declaration.

With SQLite enabled, constructing or reusing the lazy helper alone proves
nothing: it remains unknown until a database operation completes. A completed
refresh, update, or query, even a genuine no-hit query, proves the helper worked;
a database operation failure reports degraded instead. An unavailable helper
reports unavailable. Clearing the helper resets the operational evidence.
These diagnostics do not test ranking quality or claim the corpus is current.
Overall status still depends on every critical component, including graph health.

A ready graph with `detail: "verified_in_memory"` was rebuilt from verified
source for this session. It is usable now, but the saved graph was not rewritten.
