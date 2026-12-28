# Provider Privacy & Network Egress Boundary

> Frozen-contract companion to [`./contract.md`](./contract.md) and
> [`./cancellation.md`](./cancellation.md). This document describes what is
> guaranteed to stay on the operator's machine and what is allowed to leave it.
> No runtime behavior is changed by this document; it captures the boundary as
> it exists today so that future adapters and callers can reason about it.

## 1. Overview

Context Engine is **local-by-default**, not an unconditional network sandbox.
Indexing, lexical/dense retrieval and symbol navigation use the local
workspace and index artifacts. Use the default performance profile and avoid
optional provider, external grounding, model downloads and configured
telemetry when you need the local-only workflow.

There are distinct egress boundaries:

- AI-assisted calls may send prompt/context through a spawned Codex CLI.
- Caller-requested external grounding can fetch URLs in the server process.
- Optional transformer embedding/reranking paths can load model assets via
  the Transformers dependency. Missing assets may require network downloads;
  local inference is not the same as offline model installation.
- Configured telemetry exporters and the MCP client's own model network
  transport are separate boundaries.

`CONTEXT_ENGINE_OFFLINE_ONLY=1` blocks the internal provider call path and
automatic background indexing. It is not by itself a guarantee that every
dependency, explicit URL request, or host client has no egress.

Use the keywords MUST, SHOULD, and MAY per RFC 2119.

## 2. Local-by-default surfaces

The following surfaces MUST NOT introduce arbitrary direct network calls; the explicit and dependency-level exceptions are documented in §5:

| Surface | Source paths |
|---|---|
| Workspace indexing (chunking, dense, lexical, fusion, rerank; optional model assets separate) | `src/internal/retrieval/**`, `src/retrieval/**` |
| Symbol navigation, code search | `src/internal/retrieval/**`, `src/retrieval/**` |
| MCP server, tool dispatch, prompts | `src/mcp/**` (except [§5](#5-known-egress-points-allow-listed)) |
| HTTP API | `src/http/**` |
| Watchers, workers, telemetry sinks | `src/watcher/**`, `src/worker/**`, `src/telemetry/**` |
| Reviewer + reactive guardrails (analysis) | `src/reviewer/**`, `src/reactive/**` |

These modules MUST resolve all data from the local filesystem, in-process
SQLite/LanceDB stores, or from the AI provider via the contract surface — they
MUST NOT call `fetch`, `http.request`, `https.request`, or pull in
third-party HTTP clients (`axios`, `node-fetch`, `undici`, etc.).

The static-analysis test
[`tests/ai/contract/privacyBoundary.test.ts`](../../tests/ai/contract/privacyBoundary.test.ts)
checks direct source-level calls against the allowlist. It is not a
network trace or a proof about transitive dependencies, spawned processes,
or the MCP client's own transport.

## 3. Provider egress boundary

External traffic that originates from an AI call follows this path:

```
caller -> AIProvider.call() / ProviderContractV1.generate()
       -> CodexSessionProvider (src/ai/providers/codexSessionProvider.ts)
       -> child_process.spawn('codex', ...)            <-- process boundary
              `-> Codex CLI subprocess opens its own TLS session to OpenAI
```

Implications:

- The Context Engine process itself MUST NOT open sockets to OpenAI or any
  hosted model endpoint. All such traffic is owned by the spawned Codex CLI
  binary, which is a separately-installed user tool.
- `CE_AI_PROVIDER` being unset is not an off switch: the factory still
  defaults to `openai_session`. Provider calls fail if the required CLI or
  its session is unavailable.
- The runtime checks `CONTEXT_ENGINE_OFFLINE_ONLY=1` before an AI-backed
  `searchAndAsk` call; the setting does not prevent the server from running
  with its default provider configuration. Background auto-indexing is
  also disabled in this mode; a manual local index remains possible.
- For a hard no-egress guarantee, apply OS/network policy to the entire
  server and relevant child processes, as well as the MCP client if its
  traffic is in scope.

## 4. Privacy class semantics

Every response from the frozen contract carries a
[`ProviderPrivacyClass`](../../src/ai/providers/capabilities.ts) value. The
enum mirrors `src/ai/providers/capabilities.ts` exactly:

| Value | Meaning | Logging guidance |
|---|---|---|
| `Local` (`local`) | Requests stay on the local machine or loopback boundary. | Telemetry MAY log provider identity and health, but MUST NOT log prompt bodies or auth material. |
| `SelfHosted` (`self-hosted`) | Requests stay on operator-managed infrastructure. | Telemetry/logs MUST treat endpoints, tenant routing, and auth details as sensitive. |
| `Hosted` (`hosted`) | Requests MAY leave the operator-controlled environment. | Telemetry/logs MUST assume external egress and MUST NEVER record raw prompts, completions, or credentials. |
| `Unsupported` (`unsupported`) | Privacy or cancellation guarantees cannot be made. | Adapter MUST be excluded from default configuration until it satisfies the frozen contract. |

A response's `privacyClass` is the canonical signal that downstream
telemetry/log sinks SHOULD branch on. Sinks SHOULD default to the strictest
treatment (`Hosted` rules) when the field is missing.

## 5. Known egress points (allow-listed)

The following in-process egress points are intentional and are explicitly
allow-listed by the static-analysis test:

| File | Egress | Trigger | Notes |
|---|---|---|---|
| `src/mcp/tooling/externalGrounding.ts` | `fetch(url, …)` (line ~352) | Caller passes `external_sources: [{ type: 'github_url' \| 'docs_url', url }]` to `enhance_prompt` / `get_context_for_prompt`. | DNS lookup is performed up-front, redirects are followed manually with re-validation, response size and excerpt length are capped. The handler emits `GroundingSourceStatus` so callers can observe what was fetched. |

Additional network-capable dependency paths are not direct `fetch` calls
in this source fence:

| Path | Condition |
|---|---|
| `src/internal/retrieval/transformersShared.ts` | The optional transformer feature-extraction pipeline may fetch missing model assets. |
| `src/internal/retrieval/rerank.ts` | The optional transformer reranker can load model assets through the same dependency. |
| `src/observability/otel.ts` | Optional OpenTelemetry exporters can send observability data according to their configuration. |

This records the distinction between model asset downloads and transmitting
workspace snippets to an AI provider. It is not a relaxation of the
direct-egress source allowlist: new direct calls still require review and
a matching documented/tested boundary.

### Workspace and negotiated MCP roots

A workspace is the server's upper filesystem boundary; an MCP client may
negotiate narrower roots. A legacy client without roots retains the configured
workspace. An active explicitly empty roots list denies access, and a pending
root refresh is not authority to reuse a stale more-permissive scope.

Approved memory categories use a separate bounded local reader rather than the ordinary source index. Relevant context and active-plan handoff use the current policy-checked memory records; archived records are excluded from default retrieval. Missing, unsafe, ignored or out-of-scope categories are withheld. Arbitrary historical plan prose, draft content and free-text provenance are distinct from current file access; this is not a general PII filter or protection against every concurrent hostile filesystem change.

For historical saved context packs, narrowing roots below the whole workspace
redacts stored query, summary, selection rationale and pathless hints whose
root provenance cannot be established. Authorized path-linked items can
still be read; out-of-root or unscoped workspace-file items are not made
available. This is a defensive policy, not a guarantee about every sentence
of previously stored path-associated prose.

## 6. Secret-scrubbing entry points

Secrets MUST be redacted before any payload crosses the local boundary
(spawned subprocess stdin, external fetch body, or future hosted transport).
The canonical scrubber lives in
`src/reactive/guardrails/secretScrubber.ts` and is exposed via:

- `scrubSecrets(content)` — used by `src/reviewer/reviewDiff.ts` to scrub
  diff/context/invariants before they are concatenated into a provider
  prompt.
- `ValidationPipeline` (`src/reactive/validation/pipeline.ts`) — defaults
  `scrubSecrets: true` so finding payloads run through the scrubber on the
  outbound path.
- The MCP `scrub_secrets` tool (`src/mcp/tools/reactiveReview.ts`) — exposes
  the scrubber to callers that want to preflight content themselves.

New code paths that compose provider prompts SHOULD route untrusted text
through `scrubSecrets()` before handing it to the provider.

## 7. What is NOT guaranteed

- **User-supplied prompt bodies.** Callers retain responsibility for the
  contents of `prompt` / `searchQuery` they hand to the provider. The
  scrubber covers structured findings and review payloads, but a free-form
  prompt that the caller assembles is forwarded to the Codex CLI as-is.
- **`external_sources` URL contents.** The grounding helper fetches whatever
  URL it is given subject to its URL, DNS, redirect and payload checks.
  These checks are not a blanket guarantee that arbitrary URL retrieval
  meets an organization's network policy.
- **Codex CLI behavior.** Once data crosses into the spawned `codex`
  subprocess, this codebase no longer controls it. Operators who need a
  hard guarantee MUST sandbox the subprocess (network policy, container,
  separate user) themselves.
- **Model assets and client model transport.** Optional transformer
  initialization may fetch assets. Retrieved snippets returned over MCP can
  be sent by the client to its own chosen model.
- **Telemetry sinks.** The contract advertises `privacyClass`, but it does
  not enforce the destination of any sink the operator wires up.

## 8. Operator controls

| Variable / control | Effect |
|---|---|
| `CE_AI_PROVIDER` | Selects the AI provider. Only `openai_session` (default) is accepted by `src/ai/providers/factory.ts`; any other value throws. Leaving it unset retains the default provider; it does not disable it. |
| `CE_OPENAI_SESSION_CMD` | Overrides the Codex CLI command (default `codex`). Operators can point at a wrapper that adds network policy. |
| `CE_OPENAI_SESSION_ARGS_JSON`, `CE_OPENAI_SESSION_EXEC_ARGS_JSON` | JSON arrays of additional CLI args; allow operators to pin auth profiles or proxy flags. |
| `CE_OPENAI_SESSION_REFRESH_MODE` | Identity refresh mode (`per_call` | `ttl`). |
| `CONTEXT_ENGINE_OFFLINE_ONLY` | Blocks provider-backed calls and automatic background indexing; use manual local indexing. This is not a global network firewall. |
| `CE_PERF_PROFILE=default` | Use the default profile for local retrieval without opting into quality-profile transformer assets; review inherited/explicit feature overrides. |
| `CE_RETRIEVAL_PROVIDER` | Retrieval provider preference (`local_native` is the only supported value). |
| OS/process/network policy | Stronger boundary: constrain the server, dependency downloads, child processes and MCP client according to your requirements. |

## 9. Cross-references

- [`./contract.md`](./contract.md) — frozen v1 provider contract surface.
- [`./cancellation.md`](./cancellation.md) — cancellation invariants for
  spawned-process providers.
- [`../../src/ai/providers/capabilities.ts`](../../src/ai/providers/capabilities.ts)
  — authoritative `ProviderPrivacyClass` enum.
- [`../../tests/ai/contract/privacyBoundary.test.ts`](../../tests/ai/contract/privacyBoundary.test.ts)
  — static-analysis fence for the invariants above.
