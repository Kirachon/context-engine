# Local vector runtime health and exact hash retrieval

MCP index_status retains the existing index and freshness fields. Its additive retrievalProvider identifies the active code-retrieval provider. The vectorSearch record describes this process's observed vector search backend for the selected workspace, authorized source scope, and saved index generation, not a startup configuration guess:

- disabled: the vector feature is disabled, so it is noncritical for composite health.
- not_requested: no completed probe for this workspace/generation/configuration. A configured embedding may be shown with active=null.
- ready: actual vector search completed (even when no relevant candidates were returned). The backend and successfulSearches count are vector operations, including query variants, not MCP requests or model invocations.
- empty / failed: no materializable vector documents or vector search failed. Do not treat a healthy embedding model as a ready vector search backend.

Embedding runtime and vector search are separate: configured hash-32 is a deterministic token-hash runtime, not learned semantic embeddings. Missing learned models can degrade to hash; the existing fallback diagnostics remain intact. No successful real learned embedding is inferred from hash success. Receipts are in process, bounded, invalidated by clear, current corpus/scope/configuration changes, and not hydrated from an old vector index.

On the active LanceDB hash path (including downgrade), a single code-looking identifier or explicitly backticked symbol may return dense candidates only when the exact whole identifier is present in the stored source and is still present in an authorized current source read. The original query is checked even if it was rewritten into variants. Ordinary natural-language queries retain normal retrieval; the guard does not create evidence or promise conceptual semantic recall.
