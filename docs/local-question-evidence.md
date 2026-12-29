# Local question evidence

The default local-native file-scan fallback can now return an authorized source file when the question names its basename but its body doesn't repeat that name. It matches whole filename components (including camel case), not directory substrings. The body and line range are taken from the actual file; a filename alone is not proof of what its code does.

For short English questions, the same bounded scan can match a written time or mass against an equivalent numeric literal in source, for example “three minutes” against `180_000` near a duration identifier. An explicitly named source unit must agree with the numeric conversion, and negative or ambiguous compound quantities do not produce a numeric hint. A question about a floor or zero can also surface `max(0, ...)`. Multiple functions may implement the same bound; inspect the evidence rather than assuming the first match is the only answer.

This is not a general semantic model. It does not expand scoped filters, literal symbol requests, alternative indexed backends, or the separate experimental passage route. It does not change index format, read permissions, scan limits, or provider traffic. Disable it with `CE_RETRIEVAL_QUESTION_EVIDENCE_V1=false` and restart. No rebuild of the index is necessary.
