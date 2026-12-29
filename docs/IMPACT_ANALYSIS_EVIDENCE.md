# Choosing tests before a symbol change

Use the existing MCP tool `impact_analysis` before changing an identifier. For example:

```json
{"symbol":"calculateRate","top_k":5}
```

If the symbol is ambiguous or absent within the allowed candidate scope, the tool returns an actionable MCP error and does not assign a risk score. This is not a low-risk finding. Inspect candidate declarations with `call_relationships` and narrow the path scope before retrying.

Read the response in this order:

1. Check the returned definition. Identifiers are matched by name; two packages can define the same name. Finding a reference does not prove which declaration it uses.
2. Inspect the listed references and call sites. In `runtime_impact`, `role` is the first observed role for compatibility. `roles`, if present, lists overlapping roles. `source_checked_roles` lists roles for which at least one result-owned graph receipt verifies the site's source. Other roles are navigation leads, not verified dependencies. A callee file is an outgoing **call site**, not necessarily the called function's definition.
3. Inspect `test_candidates`. These are observed test-like code paths, not guessed siblings. `source_checked_graph` means the graph result was checked against the allowed source; `navigation_match` means a navigation/name match without that graph receipt. **Neither proves the file covers the change or that any test passed.** Read the test, check the actual import, then use the project's documented runner. No project filename is interpolated into a shell command.
4. Treat risk as a heuristic for this bounded, direct window, not a clearance to ship. Transitive callers, dynamic dispatch, indirect tests and tests outside the chosen scope/window may be missing. A blank test list is not evidence of missing tests. Aggregate operation diagnostics are best-effort on shared clients; classification of individual sites instead uses result-owned receipts.

If the primary reference list is full and no test is visible, the tool can request a second set of references restricted to test-like paths (up to eight results, never more than `top_k`). It preserves exclusions and does not broaden a caller's include list. It uses the same local navigation service, not another provider. Supplemental results do not change the primary counts or risk score. A concurrent roots/ignore access-generation change causes the request to fail closed; retry in the current scope. Results aren't an atomic snapshot of concurrent source edits.

For latency-sensitive clients, set `"expand_tests": false` to skip the supplemental lookup. `metadata.test_reference_lookup` distinguishes a performed lookup, disabled expansion, a preserved include restriction, and cases where no expansion was needed. Bounds limit **returned results**, not database or filesystem operations to find them. Test folders and common JS/TS, Python, Go, Ruby, PHP, Java and .NET filename conventions are recognized; test data, snapshots and ordinary documentation aren't test files. Other project layouts can still require manual inspection.

## Reproduce the quality check

```sh
node --import tsx evals/run-impact-evidence.mjs
# With an already installed local baseline checkout, kept separate:
node --import tsx evals/run-impact-evidence.mjs /path/to/baseline
```

The scratch workspace contains 116 synthetic TypeScript files: 12 target symbols, eight consumers per target, and eight explicitly known tests with different filenames from the targets. Four targets have no test. It indexes this workspace offline, queries each symbol with `top_k=1`, and checks the candidate paths on disk. Two paired Linux runs against `b235758` found:

| Fixture measure | Baseline | Evidence-first |
| --- | ---: | ---: |
| Known tests found | 0/8 | 8/8 |
| Correctly empty negative controls | 0/4 | 4/4 |
| Listed candidate paths that did not exist | 192/192 | 0/8 |
| Extra test lookups | 0 | 12 |
| Median query wall time (runs 1 / 2) | 3.6 / 9.6 ms | 7.7 / 16.3 ms |
| p95 query wall time (12 calls each) | 7.9 / 56.2 ms | 72.5 / 112.6 ms |

This deliberately stresses the saturated-window case; it is not evidence of universal recall, a speedup, or Windows timings. Local I/O, graph freshness, test naming and workspace size affect cost. The accompanying integration tests also cover overlapping names, stale test deletion, restricted workspace scopes, and inference-only results.
