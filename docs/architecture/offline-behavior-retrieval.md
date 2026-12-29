# Offline behavior-description retrieval

For sufficiently detailed plain-English code questions, definition evidence can supplement
symbol-name lookup with terms from function bodies. It is lexical, not an embedding model:
a high score is evidence of shared vocabulary, not a probability or a semantic guarantee.

Only a complete, fresh, authorized source graph is eligible. Scoped paths and test filters
apply before ranking. A vocabulary of declaration and owner-scoped reference names nominates
at most 36 files; it stores no source bodies. Each nominated source file must satisfy live
root, ignore, realpath, protected-path, regular-file, size, content-hash and generation checks.
Reads for the behavior step reserve at most 2 MiB total and 160 KiB per file. No more than
160 declarations per file are examined, and body samples have a second 128 Ki-character
per-file allowance. A returned passage must be a real matching declaration and pass the
same full-source and visible-excerpt privacy checks as other definition passages.

Exact identifier, short label, reference, negation, literal/unit, document-navigation and
type/test-specific intents stay on their existing paths. Function-name evidence retains
its first result even when another implementation body looks similar. Results stay
heuristic: shortlists, byte windows, graph coverage, ambiguity and synonym-heavy questions
can all omit relevant declarations. Restrict a request to a file or use the exact identifier
when a specific implementation must be recovered.
