# Experimental verified lexical passage nominations

This model-free secondary lane is **off by default**. Opt-in for matched evaluation with
`CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL=true`. It does not install an embedding model or
an optional index engine. It is not active for exact identifiers, scoped requests,
tests/reference queries, literal/unit/decision passes, degraded graphs or unverified
local-native corpus generations.

The fallback nomination pass uses only the code bytes already returned by the existing
authorized fallback read window. The first 96 files in that window are eligible, capped
at 128 KiB each, plus separate window, posting and vocabulary budgets. We match expected
current index digests, line-by-line chunk content and current path authorization. The
temporary index contains keyed lexical/morphological token counts, character-trigram
features and line numbers, not raw strings or source excerpts. No persisted artifact is
created and no new corpus scan is performed. Scores use local-window BM25 and capped,
scope-local feedback from multiple high-confidence lexical seeds. This is candidate
nomination, not semantic understanding or a statement of completeness.

At most six candidate paths (twice as many windows) can travel with an ordinary lexical
result under an internal Symbol. They are omitted from JSON and do not alter the
incumbent ranking. A consumer must re-authorize each file, read its current bytes,
compare its actual digest with the hint and current graph/index proof, and assemble
real source excerpts under the existing evidence budget. Do not expose the hint as
code evidence or accept it when its generation/scope changes. An unavailable or
stopped pass leaves the incumbent route intact. The per-query index is discarded.

The lane is useful for related word forms and local co-occurrence. It cannot reliably
infer entirely disjoint paraphrases and cannot recover files beyond the incumbent
read window. Cold-start and index behavior are unchanged. Independent real-corpus
answer-quality and performance evaluation is required before enabling it by default.
