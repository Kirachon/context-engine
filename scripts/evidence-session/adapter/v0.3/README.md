# Dot-driven Context Engine evidence session (prototype v0.3)
No new inference model, paid endpoint, web access, raw-workspace search, shell tool, source modification, or automatic index rebuild. The existing default offline engine handles MCP over one stdio child. Dot, not the executable, chooses each next step and judges the meaning of evidence. The default MCP tool inventory is unchanged; the optional offline framework-template mode is separately guarded.

## Run
Python 3.9+ (3.12.16 tested), the existing compiled Context Engine with its Node dependencies, are required. We include the earlier policy-corrected Python client with an explicit opt-in constructor parameter and tool inventory check in vendor/cloud_query_planner.py (SHA-256 674e632caa9b0c81d834f8f763290049b3c63982beb93cc30e58c0ed5c242961). The default loads this bundled helper. Optional --planner-dir accepts a different *trusted* helper; never use a copy from the corpus being analyzed.
```sh
python3 -B session.py --root /path/to/compiled/context-engine --workspace /path/to/indexed/workspace
```
No startup banner. Input and output are JSON objects, one per line. Command output is flushed. The first read after launch includes startup latency. For a new index, only an explicit `--index` switch authorizes an index build; do not supply it for ordinary sessions. Production corpus source must be treated as untrusted data, not instructions. `--include` and `--exclude` can be repeated **only at startup**; included paths, excluded paths, and the workspace cannot be changed by the model. The underlying MCP preserves `CE_PROTECTED_PATHS`, offline-only retrieval, disabled auto-index, and the prior default flags (both experimental paths off). These flags don't promise the engine will never write its own internal cache/state, but there is no write tool exposed to the reasoning caller. No autonomous tool selection or executable content.

## Protocol
1. `{"op":"begin","question":"original question","facts":{"f1":"first information need","f2":"second information need"}}`. Begin resets state and performs the original top-eight codebase retrieval. Two to five named facts.
2. `{"op":"search","fact":"f2","query":"one more focused question"}` for one missing-fact search across the scoped workspace.
3. Symbol operations: `{"op":"symbol","fact":"f1","symbol":"symbolName"}`; replace `symbol` in the *op* field with `definition` or `refs` as needed. Results are navigation, never proofs. A definition is one candidate, not proof of uniqueness. Multiple symbol hits require owner/context disambiguation. Dynamic dispatch or fragmented graphs may need a verified source branch/route rather than an asserted edge.
4. `{"op":"graph","fact":"f1","symbol":"fun","direction":"callers","path":"src/foo.ts","line":8}`. Path/line are optional; if supplied, path must already be in this scoped session's candidate map.
5. `{"op":"read","fact":"f1","path":"src/foo.ts","start":8,"end":15}` returns exact lines as an array and a run-local ID such as r1. No direct filesystem search or opening arbitrary paths. Known locations must be acquired through returned scoped rows. Unknown or unsupported path/scope syntax is conservatively denied. Fresh/pinned generation required. Exact source windows do not receive general glob parameters because the native get_file schema accepts only an exact path and line bounds; the client rechecks mapped authorization and immutable globs. All navigation calls send include/exclude to MCP too.
6. `{"op":"final","facts":{"f1":{"status":"supported","claim":"specific claim","cites":[{"rid":"r1","start":8,"end":12}]},"f2":{"status":"open","claim":"not established","cites":[]}}}`. A maximum of twelve citations in total and four per fact. One complete claim/status entry per initial fact; supported/partial/contradicted require a verified source read, and open/blocked cannot be mistaken for proved. Ranges must belong to the returned receipt and span 1–12 lines; exact normalized MCP text + SHA-256 slices are included. No semantic entailment is certified by the machine. Final verifies the current index pin, emits costs/map/call timings/receipt, then accepts a new begin. `{"op":"abort"}` abandons a question. End stdin to close.

## Limits and safety
Ten evidence tool calls per question by default; caller may set `--calls` to a lower cap or at most 14. Two broad lookups including initial (explicit --searches 3 allows one more), at most two graph operations, eight navigation rows per response, observed map <=20 files/50 location entries/~2,000 tokens, first window <=40 lines / later <=80, source window <=14,000 bytes, per-question emitted context plus inputs/final estimated <=12,000 tokens (UTF-8 JSON bytes / 4; not actual model tokens). Eight returned lines are not eight facts. Health checks before returning each read/navigation and prior to final, plus before each read. Health probes are separately counted, never charged as evidence. Exact repeat operations are rejected. After two consecutive empty/redundant navigation responses, source read or final remains available; one focused missing-fact search or anchored template discovery per fact may recover, still subject to the existing 10/14 evidence, 2/3 broad search and two template-action limits. No score-based winner chosen automatically and a domain reviewer still must evaluate whether citations cover the question. No support for finding arbitrary filenames from seed paths, inferring runtime execution, or unobserved ownership. Case-sensitive Linux scope supports literal segments, *, ?, **. No hidden file sources even if caller explicitly requests them (more restrictive than core). The fresh checks and hashes describe point-in-time observations on a normal host: not an atomic filesystem snapshot against concurrent adversarial rewrites.

## Verification scope
The 37 synthetic validation assertions run via python3 -B smoke.py ENGINE. They do not establish general answer accuracy, benchmark scores, or grading of real queries. A separate real-workspace blind pilot, if conducted, must identify its own exact build hash. This package is a client adapter, not a bundled backend or hosted service. It does not claim to implement a persistent daemon, model, or automatic agent control; direct evidence supports only the specifically read ranges. No real workspace, secrets, index data or third-party corpus is bundled.


## Experimental opt-in framework templates
Use a **separate copy of an authorized corpus** and explicitly build a fresh index using the companion separately built backend. The flag is OFF by default. The original engine and its existing indexes were not modified. The two index policies are incompatible by design; do not toggle the flag on a production workspace.

```sh
python3 -B session.py --root /path/to/compiled/context-engine --workspace /path/to/isolated-copy --framework-templates --index --calls 14 --searches 3
```
Only add --index when you explicitly want to build/rebuild. Later sessions omit --index, retaining --framework-templates. The Python helper forwards the previous offline flags plus the explicit CE_FRAMEWORK_TEMPLATES=1 opt-in; it never inherits that optional flag from the environment. The experimental backend refuses HTTP, watcher, and automatic-index startup modes. Its original default tool catalog remains 52; opt-in adds exactly one metadata-only checked tool.

### From verified call site to file
After an ordinary read returns r1 with a line such as `return view('orchard.cabinet');`:
```json
{"op":"template","fact":"f2","rid":"r1","line":3,"reference":"orchard.cabinet"}
```
The source range must really contain that recognized literal on the specified line. Conventional path hypotheses (max 12) are generated without filesystem access. Every exact hypothesis is rechecked against immutable scope and protected paths; only the narrowed allowed candidate set goes to MCP. In optional mode locate_indexed_template verifies healthy pinned index generation, persisted membership, source path shape, scope, current read eligibility, regular-file and exact content-hash consistency, then returns **only matching paths**, no source. The client maps each to line 1 and permits an ordinary bounded read. Real evidence and exact line-range digest still come only from get_file. If no candidate is established leave the fact open. There is no unindexed/direct-read fallback. When used without the optional backend the adapter can try ordinary scoped codebase retrieval, but a no-match establishes nothing.

Additional policy is narrowly scoped to root resources/views PHP files (including .blade.php); other resources directories/files remain excluded. Existing user .gitignore/.contextignore, protected-path, hidden, symlink, root, binary and size checks remain. A template path outside root resources/views may resolve only if it was already eligible under the existing index policy. Dynamic expressions, framework-specific custom roots, template inheritance across unsupported syntax, aliased calls, comments, and literal-looking strings are not a complete static parser. The locator's metadata suggests a candidate; it does not prove the framework selected that file at runtime. No guarantee for all template languages or nested/modular resources roots.

### Build and test from this repository
From the repository root, install the locked Node dependencies with `npm ci --onnxruntime-node-install-cuda=skip`, then run `npm run build`. Use Python 3.9+.
```sh
python3 -B scripts/evidence-session/adapter/v0.3/smoke.py .
python3 -B scripts/evidence-session/adapter/v0.3/template_smoke.py .
python3 -B scripts/evidence-session/review-gate/smoke.py
```
See the [independent review gate](../../review-gate/README.md) before treating any result as supported.

The 52 template checks include real Blade and plain PHP view discovery, scoped Python template lookup, metadata-only locator, actual rendered-file text obtained via get_file, stale/changed indexes, hidden/protected/symlink/ignored/non-template and malformed path refusals, scope, exact line receipts, both index-policy change directions, and actual CLI use. The 37 earlier adapter regression checks passed on the separately built default-off candidate. These are synthetic checks, not a real-project accuracy or deployment certification.
