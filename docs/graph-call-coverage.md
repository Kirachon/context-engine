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
For ambiguous or missing targets, `impact_analysis` returns no blended impact
surface, `risk_level: "not_assessed"`, and `risk_score: null`. For ambiguous
names, `trace_symbol` asks for narrower scope rather than tracing a composite target.
