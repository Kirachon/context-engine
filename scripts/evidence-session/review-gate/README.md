# Context Engine phase 6 independent review gate
**Portable offline policy wrapper, not another AI model and not a truth verifier.** Python 3.9+ standard library only. The frozen v0.3 adapter and companion backend are unchanged. A native Dot investigator collects evidence. A different native Dot reviewer makes the semantic judgment. This deterministic script checks the evidence receipt and the independent structured review, then publishes an approval, abstention or invalid decision with reason codes.

## Invocation

Save the **original question** to question.txt (exactly the adapter question; a single trailing text-file newline is accepted). Save the **exact successful final JSONL response bytes** of the frozen adapter to final.json, including its `"ok":true` field; do not trim, reformat, reconstruct, or silently replace its contents.

```sh
python3 -B review_gate.py prepare --question-file question.txt --receipt final.json > reviewer-request.json
```

Give only reviewer-request.json and REVIEWER_PROMPT.md to a separate native Dot reviewer. It returns verdict.json matching reviewer.schema.json and the stricter cross-reference rules in code. The reviewer sees exact receipt source spans, not additional assumption or oracle material. `request_sha256` is SHA-256 over deterministic sorted-key compact UTF-8 JSON of the request before that field is inserted.

```sh
python3 -B review_gate.py evaluate --question-file question.txt --receipt final.json --review verdict.json > gate-result.json
```

Exit codes: 0 approved (or successful prepare), 2 invalid inputs or integrity/protocol mismatch, 3 abstain because evidence/review/coverage is insufficient. A successful process exit alone does not certify the truth of the answer. The gate result binds the exact raw receipt and review bytes by digest and contains no silently rewritten answer. Approval authorizes the **exact investigator claims only**, not extra reviewer comments.

For an investigator resubmission, keep the before receipt and verdict untouched. Obtain a **new** successful v0.3 receipt, independently review the new request, and then compare:

```sh
python3 -B review_gate.py resubmit --question-file question.txt \
  --previous-receipt before.json --previous-review before-review.json \
  --receipt after.json --review after-review.json > resubmission-gate.json
```

This produces separate before/after gate decisions with their hashes. Both reviews must be present; an altered receipt needs a freshly bound review. It rejects an unchanged/bare-format-change receipt and a purported revision of a different index generation. A revision changes actual claim/status or cited path/range/hash. Only the post-review may authorize the post-answer. Preserve the original files and both result records. If the post remains uncertain, abstain. Missing facts cannot be auto-filled.

## Mechanical checks

- Strict JSON parsing rejects duplicate object keys, unexpected fields, invalid types and oversize inputs.
- Exact original question; successful final receipt shape; generation fingerprint format; bounded evidence/call/context/file map and fact counts; read ID references successful read call count.
- Each citation must use an observed receipt path, a 1–12 line range, exact line count and SHA-256 of UTF-8 source text. Reject duplicate same-fact source ranges, read-ID/path inconsistency and conflicting overlapping source lines.
- Review bound to exact raw receipt/question and prepared-request SHA-256. Reject missing/duplicate/unknown fact reviews, arbitrary inserted answer text or new source coordinates, noncontiguous/overlapping/unreviewed assertion spans, and citations not actually present under that fact. Unsupported, contradicted, insufficient, irrelevant or ambiguous reviewer assertions abstain, as do unused receipt citations, missing review, unresolved investigator status, or incomplete/uncertain original-question coverage.
- Review must explicitly say complete and all investigator claims (including an evidence-backed negative statement, written as status supported) must be supported. Investigator status partial, contradicted, blocked and open do not qualify for release. Every fact and every assertion must be supported with cited evidence.
- Gate never writes to source, calls any API, reads the workspace, executes claims, calculates a semantic score, or proposes rewritten content.

## Trust boundaries and limitations

The gate verifies internal consistency of a **trusted, directly captured** v0.3 final receipt. It cannot prove independently that a file came from a real MCP process, re-read the source or verify current index freshness, authenticate the reviewer, authenticate who wrote the receipt, or prove the truth/completeness/atomicity of reviewer judgment. Hashes detect changes relative to already trusted/bound bytes; they are not signatures or proof against someone fabricating both a receipt and its review. The original adapter handles live generation and actual source-read validation. Orchestration must preserve the raw receipts, keep investigator/reviewer genuinely independent, and never expose hidden oracle material to them. Every semantic conclusion is human/model review, not a deterministic proof. These are separate gates, not a claim of universal correctness.

## Tests
`python3 -B smoke.py` runs an actual isolated, fictional workspace through the frozen v0.3 adapter into this CLI, then exercises positive and fail-closed cases. By default reads the recovered adapter and companion engine at paths relative to review-gate (sibling adapter/v0.3 and the repository root) and creates disposable synthetic workspace/home. Optional `--synthetic-evidence-dir NEW_DIRECTORY` writes synthetic examples and raw receipts, refusing to overwrite an existing directory. The synthetic verdicts are authored by the **test harness**, not independent semantic reviewers. Passing these tests validates mechanics only.
