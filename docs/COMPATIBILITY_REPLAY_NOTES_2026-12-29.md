# Compatibility replay notes — 2026-12-29 (v1.9.1 development line)

Reference: main `728ee86d64beffe9358d53b9e900b941f6bac788`. The initial PR candidate `348681a` advertised `not_assessed`/`null` for unresolved impact targets; replay with the prior output schema rejected both fields. The corrected design restores the prior success schema rather than assigning a fictional risk score or changing the schema version. Missing/ambiguous impact and trace targets use the existing tool-error channel; callers should check `isError` before reading the result. See [Direct call and impact evidence](graph-call-coverage.md).

Replay checks for the corrected candidate:

- Actual MCP `tools/list` against the reference: all 52 tool names and existing required parameters retained; only the three optional declaration selectors added to `call_relationships`; successful output schemas must match the reference.
- Verify a resolved impact response against the reference schema; errors for missing and ambiguous targets contain no successful structured assessment or risk score. Exercise explicit candidate selection and narrowed scope.
- Verify a trace cannot publish earlier source evidence after the authorized roots change. Test on real fictional workspace data and the shared tool-error executor.
- Run the existing compatibility gate and relevant regression suites, including `outputSchemaContract`, `ambiguousCallTargets`, `liveImpactAnalysis` and `localIgnoreReload`.

Review automation still raises its public API change advisory for tool-path/export edits, including compatible additions. Its settings, severity and export mapping are untouched. Review the intentional behavior changes and evidence; the advisory is not a substitute for the replay or an assertion that every client handles error responses identically.
