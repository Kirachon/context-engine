# Direct call and impact evidence

TypeScript and JavaScript graph construction uses an offline syntax parser and isolated lexical binding of verified workspace source. Named direct function declarations and arrow/function-valued variables, direct relative named imports (including multiline and aliases), real call expressions and their enclosing scopes are represented. Multiple calls on one line retain distinct columns; anonymous callbacks and module-level calls have separate owner identities rather than being attributed to a preceding declaration. Calls inside comments, strings, or declarations are not invocation edges. Old graph engine versions require graph rebuild before the syntax improvements apply.

The graph intentionally does not promise static resolution of member dispatch, indirect aliases, package/built-in calls, arbitrary re-export chains, dynamic calls, or runtime behavior. Named imports must resolve to an indexed, authorized export before a graph-backed relationship is returned. For unsupported syntax, ambiguous names or non-TypeScript/JavaScript fallback, coverage is incomplete. Narrowed roots and ignored/protected paths remain enforced; missing or changed files do not authorize old snippets.

The direct caller count denotes invocation **locations**, not distinct owning functions. Metadata includes distinct observed caller owners where available, whether a requested result cap may have truncated evidence, and explicit incomplete coverage. Impact risk scores are based on observed references and call sites; they may understate missing dependencies or overstate uncertain name-based references and are not a complete refactor safety assessment. No non-repository built-in call is invented as a repository dependency. Test candidates are observed related files, not proof of full behavioral coverage.

The existing compiler is shipped as a runtime dependency. Graph refresh parses bounded groups of verified changed source files, with no compiler-project discovery, module filesystem resolution, network access, external model, or library lookup. Unchanged documents retain prior per-file graph rows. A full syntax rebuild costs extra CPU and memory compared with the former line-based heuristic; cold processes that never analyze syntax do not load the compiler. Runtime limits prevent asserting complete syntax coverage for oversize or invalid files.

## Choosing a declaration
A name such as `isTestPath` may belong to multiple functions. For multiple
visible candidates, `call_relationships` returns
`metadata.targetResolution.state: "ambiguous"`, candidate files and 1-based
positions, and **no combined edges**. This is not evidence of no callers. For example:

    {"symbol":"isTestPath","declaration_file":"src/analysis/testDiscovery.ts","direction":"both"}

Unlike `include_paths`, the declaration file chooses **which function** without
excluding tests or other caller files. Add `declaration_line` for same-file
shadowing; add the 1-based UTF-16 `declaration_column` for two definitions on
the same line. The selector never expands workspace roots or overrides path filters.
If no permitted candidate matches an explicit selector, no edges are returned.
In degraded mode the candidate and edge window is bounded, so a missing candidate
is not proof of global absence. Anonymous callback and module-level invocations
carry a distinct owner label rather than the name of an unrelated enclosing function.
For ambiguous or missing targets, `impact_analysis` and `trace_symbol` return
an actionable MCP tool error, without a successful structured analysis. No risk
score is calculated or fabricated. Use `call_relationships` to inspect candidate
locations, or narrow the path scope and retry. Successful impact assessments retain
the v1 numeric risk score and low/medium/high risk level.

### Compatibility and migration (v1.9.1 development line, 2026-12-29)

Compared with main at `728ee86`, the three optional declaration selectors do not
change existing required parameters or successful response schemas. Clients
should check `isError` before parsing impact or trace fields. An unresolved or
ambiguous target previously could appear to succeed; refusing that result is an
intentional safety correction. Trace also refuses to combine evidence across a
change in authorized workspace scope. Index/lexical health now distinguishes
established readiness from initialization or unavailable optional components.
