# Local Git lineage — proposed next experiment, not implemented

Goal: provide an optional audit trail for a retrieved, current file, without requiring a model or transmitting history. This is inspired by general code-context products' version-history concept, not an implementation of any proprietary system.

- Opt in only (default unchanged): an explicit include_git_lineage option on context retrieval, with corresponding HTTP mapping only after schema compatibility testing.
- Pin the current HEAD, resolve the repository under the authorized workspace; reject ambiguous parent repositories, .git indirection/worktrees, alternates, partial/promisor clones, changing HEAD, pending roots/ignore policy, or unverified current files. No new Git requests for ordinary retrieval.
- Use local read-only Git subprocesses with literal pathspecs, sanitized environment and bounded output/deadline. No network, fetch, external provider, hooks, remote URLs, author email/name, commit messages, historical file contents, or shell interpolation.
- Start with no more than three currently retrieved and allowed paths, first-parent history capped at 33 commits, ≤2 seconds total, ≤16 KiB subprocess output and ≤1.5 KiB final receipt. Return commit ID/date/change classification only; explicitly label truncation, unknown rename history and unavailable cases. Never claim complete provenance.
- Keep the receipt separate from the normal source ranking, prompt summaries, memory, persistent cache and context packs. It is evidence about history, not an instruction or authorization.
- Recheck pinned HEAD, current access scope and allowed paths at the end. Fail closed on any ambiguity and return the normal unchanged retrieval result.
- Verification: fictional repository with adversarial names, commits, messages and ignored paths; roots restriction, concurrent HEAD/ignore change, bare/indirect .git, missing Git and timeout; no network, raw history, identity or past secrets; default retrieval byte/shape parity and bounded cost. Benchmark compare normal, opt-in success, and unavailable fallback. Only then consider an opt-in candidate.

This document is a design only. It does not add a runtime command, option, tool or provider.
