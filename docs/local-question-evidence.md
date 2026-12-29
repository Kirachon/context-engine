# Local question evidence

The default local-native file-scan fallback can now return an authorized source file when the question names its basename but its body doesn't repeat that name. It matches whole filename components (including camel case), not directory substrings. The body and line range are taken from the actual file; a filename alone is not proof of what its code does.

For short English questions, the same bounded scan can match a written time or mass against an equivalent numeric literal in source, for example “three minutes” against `180_000` near a duration identifier. An explicitly named source unit must agree with the numeric conversion, and negative or ambiguous compound quantities do not produce a numeric hint. A question about a floor or zero can also surface `max(0, ...)`. Multiple functions may implement the same bound; inspect the evidence rather than assuming the first match is the only answer.

This is not a general semantic model. It does not expand scoped filters, literal symbol requests, alternative indexed backends, or the separate experimental passage route. It does not change index format, read permissions, scan limits, or provider traffic. Disable it with `CE_RETRIEVAL_QUESTION_EVIDENCE_V1=false` and restart. No rebuild of the index is necessary.

## Exact identifier misses in larger indexes

For an otherwise empty, simple exact camelCase, snake_case or numbered identifier search in the eligible healthy, unrestricted local-native fallback, the server may inspect at most 16 MiB of saved graph metadata and use up to 16 candidate paths. It verifies each path, current policy, saved index membership, source hash and live exact identifier evidence before returning actual source text. The graph is a navigation hint, not proof of complete coverage, freshness or uniqueness. Existing successful searches are unchanged. Scoped or stale workspaces and alternative indexed backends do not use this rescue. The optional older graph-rescue experiment remains separate. Set `CE_EXACT_PATH_HINT_RESCUE=false` and restart if the extra work on misses is unsuitable. Cache identities distinguish the mode.

Under a tight context budget, a quantity or zero-floor anchor verified in an already returned authorized source snippet is prioritized before unrelated surrounding text. The selected excerpts are exact source slices; the estimated source budget does not include response metadata or guarantee that every question can be answered.
