# Do the visible snippets contain the answer?

After `npm ci` and `npm run build`, from the repository root:

```sh
node --import tsx evals/runAnswerScorecard.ts > answer-scorecard.json
```

An optional positional argument selects a different trusted, built server entry
point. To compare builds, use the **same scorecard checkout** with each server
and confirm the output `fixtureHash`, Node version, platform and flags match.
The entrypoint hash identifies the launcher only; record your build commit separately.
Run the scorer tests with `npm test -- --runInBand tests/evals/answerScorecard.test.ts`.

This is a small, informational regression check, not a CI threshold, a general
accuracy estimate or a measure of an AI model's answer. It exercises local
stdio MCP on nine synthetic files in seven languages. Each surface gets its
own temporary directory, index and fresh server. It does not index your repo,
use your MCP launcher, require a paid service or save source text in the report.
The default is offline local-native with the index state store on. Optionally
set `CE_RETRIEVAL_TREE_SITTER_V1=true` for both builds; inspect the actual
per-row search mode rather than assuming vector search ran.

- **Surfaces:** default `codebase_retrieval` JSON content, compact v2 previews
  (240 characters), and `semantic_search` **displayed** previews (300 characters
  before an optional ellipsis). Hidden full semantic content earns no credit.
- **Labels:** `fixtures/answerEvidence.ts` pins 17 questions and exact required
  source ranges. The 12 explicit definition/declaration variants are reported
  separately: they reuse six labels and are not independent questions. Review
  labels and LF-normalized SHA-256 checksums together before changing fixtures.
- **Evidence:** each visible snippet must agree with its cited file and lines.
  Only complete, matching lines count. CRLF and outer whitespace trimming are
  allowed. A matching cut-off first/last line earns no credit; a contradictory
  line invalidates the snippet. A full result must match its claimed line count. Duplicated hits cannot fill missing lines.
  Complementary snippets can jointly cover an answer. `coverage` is the mean
  fraction of unique required (file, line) pairs shown per question. `complete`
  counts questions with every required line shown, not proof of a correct
  explanation. Check `invalidSnippets` separately, even when all targets occur.
- **File metrics:** among the first five returned snippets, the existing path
  evaluator measures first-file precision, labelled-file recall and reciprocal
  rank after path deduplication. A correct file alone never earns line credit.
- **Timing:** `build` reports the indexing process's startup and reindex durations;
  `startupMs` is the subsequent server's connection time. `cold` is its single
  first search, `new` the other 28 first-seen prompts and `warm` three repeated
  sweeps. These are client-observed MCP round trips, not cold OS caches.
  Percentiles use nearest rank. With tiny samples, especially n=1, read raw
  timings as observations, not performance guarantees.

Compare per-question missed lines, actual modes, invalid text, visible hashes,
rank/score/trace hashes and displayed code bytes before adopting an experiment. Repeat
timing runs on the target machine; do not claim a speedup from this small set.

## Compare against plain keyword search

Build both trusted Context Engine revisions yourself, then run from the same
comparison checkout for both:

```sh
node --import tsx evals/runSearchComparison.ts /path/to/previous/dist/index.js /path/to/latest/dist/index.js --rounds=3 > search-comparison.json
```

This companion uses the same 17 **independent** synthetic questions and groups
them into exact-name/text, how-it-works, and cross-file questions. There are three
arms: previous Context Engine, latest Context Engine, and a direct keyword scan.
The keyword arm reads the fixture files from disk each time and ranks visible
windows by literal phrase match and distinct query word coverage, with no index
or answer-label hints. This is not a benchmark of a particular editor or of
ripgrep. Both engines use actual offline stdio MCP `codebase_retrieval`.
All arms get the same first five snippets and a 600-character cap per snippet;
only fully verified source lines count. File coverage and actual visible evidence
are separate measures.

The report hashes each build’s launcher, search service and retrieval module.
The arms and the first question rotate across rounds. The report separates
index setup, first request after opening a new server, other new requests,
and repeated requests. Quality summaries use the first round to avoid counting
repeated cases as independent questions. Read the per-question rows for stability
checks and rerun with independent public-repository labels before adopting a
ranking change. The index-based engines include MCP overhead; the keyword arm
measures direct invocation with no index. This fixture does not clear OS caches,
simulate your laptop, or prove any method is universally faster.
