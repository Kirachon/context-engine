# Context Engine MCP Server

A local-first, agent-agnostic Model Context Protocol (MCP) server that helps a coding assistant find the right files, navigate related code, and retain explicitly saved project knowledge. It runs alongside your MCP client rather than replacing that client's model.

Use it with Codex or another MCP-capable client. Context Engine is an independent project, not an official OpenAI or Codex product.

## Beginner quick start

### 1. Build the server once

Use Node.js 18 or later (a supported LTS release is recommended), npm and Git. From a source checkout:

```bash
git clone https://github.com/Kirachon/context-engine.git
cd context-engine
npm ci
npm run build
npm run verify
node dist/index.js --version
```

The server entrypoint is `dist/index.js` **inside the Context Engine installation**. Copy its absolute path; it is not inside the project you want to search.

Linux/macOS, while in the Context Engine checkout:

```bash
printf '%s\n' "$(pwd)/dist/index.js"
```

Windows PowerShell:

```powershell
(Resolve-Path .\dist\index.js).Path
```

### 2. Connect your MCP client

A client launches the server over stdio. Use an absolute entrypoint path and, for your first setup or a client that launches from elsewhere, explicitly choose the project to index.

Codex CLI example (if you already use Codex):

```bash
codex mcp add context-engine -- node "/absolute/path/to/context-engine/dist/index.js" --workspace "/absolute/path/to/your-project"
```

Windows:

```powershell
codex mcp add context-engine -- node "D:\GitProjects\context-engine\dist\index.js" --workspace "D:\GitProjects\your-project"
```

See [client setup](https://github.com/Kirachon/context-engine/blob/main/docs/MCP_CLIENT_SETUP.md) for Codex, OpenCode (including use with a compatible local Qwen model), Claude Code, Claude Desktop, Cursor and Antigravity. You do not need Codex CLI for Context Engine's local retrieval tools when using another MCP client.

### 3. Verify the *correct* project before indexing

1. Open your MCP client in the project and check that the server is connected.
2. Call `index_status({})` and check the returned workspace path. If it is wrong, stop and fix the workspace setting rather than indexing the wrong folder.
3. Check the index state and freshness guidance. If indexing is needed, call `index_workspace({})` in the client and wait for completion. A saved marker alone is not proof that the current files were checked; use the status diagnostics and follow guidance for checked index state.
4. Try `semantic_search({"query":"where is authentication handled?","top_k":5})`, then read or inspect the returned files in your project.

By default, without `--workspace`, the process uses its exact current directory. It never widens a nested workspace to a parent repository. To use the whole repository, select its root explicitly. This works across repos only when the client actually launches it in the intended project. It does not follow your editor tab or automatically switch projects once running. Restart with an explicit workspace when needed.

Missing or stale indexes can trigger background indexing when enabled. Set `CE_AUTO_INDEX_ON_STARTUP=false` in the client's server environment if you prefer to verify the workspace and index manually first.

## Local retrieval versus AI-assisted tools

Your MCP client and Context Engine's internal AI provider are separate:

| Task | Context Engine behavior |
| --- | --- |
| Index, semantic or identifier search, file retrieval | Local-native retrieval. No Codex login required for these operations. |
| Context bundle, saved plans, explicit handoff | Local retrieval and stored state. Do not pass external source URLs when working locally only. |
| `create_plan` with `depth: "compact"` | Lightweight local outline; explicit step tracking, not a model-generated implementation. |
| Deep or auto-selected deep planning, prompt enhancement, AI review and AI execution | May invoke the separately configured OpenAI session provider through Codex CLI. May use that account's allowance and send context to the provider. |

For local-only work, set `CONTEXT_ENGINE_OFFLINE_ONLY=1`, `CE_AUTO_INDEX_ON_STARTUP=false`, and `CE_PERF_PROFILE=default` in the Context Engine server's environment. Manually call `index_workspace` when necessary. The offline option blocks provider-backed calls and background indexing. Avoid external URL grounding, optional transformer asset downloads and configured remote telemetry; an OS/network policy is the stronger egress guarantee. The host MCP client may itself send retrieved snippets to its chosen model, so a local server alone does not make a hosted client private. See the [privacy boundary](https://github.com/Kirachon/context-engine/blob/main/docs/providers/privacy-boundary.md).

A local Qwen model can use Context Engine through a client/runtime with working tool calling. It does not replace Context Engine's internal provider, which currently accepts `openai_session` (or the default) only. Local-model capability and the client's own tool-use behavior vary.

### Agent setup prompt

> Set up Context Engine MCP locally. Use the absolute path to its compiled entrypoint and explicitly scope it to my project. Verify the workspace using index_status before indexing. Use local retrieval, symbol navigation and file tools; use compact local planning if needed. Do not use server-side AI/provider tools or external URLs unless I explicitly authorize them. Report the index state and whether an actual retrieval test succeeded.

## Architecture

This implementation follows a clean 5-layer architecture:

```
┌────────────────────────────┐
│ Coding Agents (Clients)    │  Layer 4: Codex, Claude, Cursor, etc.
│ Codex | Claude | Cursor    │
└────────────▲───────────────┘
             │ MCP (tools)
┌────────────┴───────────────┐
│ MCP Interface Layer        │  Layer 3: server.ts, tools/
│ (standardized tool API)    │
└────────────▲───────────────┘
             │ internal API
┌────────────┴───────────────┐
│ Context Service Layer      │  Layer 2: serviceClient.ts
│ (query orchestration)      │
└────────────▲───────────────┘
             │ domain calls
┌────────────┴───────────────┐
│ Retrieval + Review Engine  │  Layer 1: local-native runtime
│ (indexing, retrieval)      │
└────────────▲───────────────┘
             │ storage/state
┌────────────┴───────────────┐
│ Local State / Artifacts    │  Layer 5: workspace state + evidence
│ (index, cache, receipts)   │
└────────────────────────────┘
```

### Layer Responsibilities

- Layer 1: local-native indexing, retrieval, review support, and provider orchestration
- Layer 2: context assembly, snippet formatting, deduplication, limits, and caching
- Layer 3: MCP tools, validation, and request/response contracts
- Layer 4: coding agents and MCP clients that consume the tools
- Layer 5: persisted index state, caches, rollout receipts, and generated artifacts

## Features

- Index, search, and retrieve code and navigate symbols with local-native retrieval.
- Inspect index status, graph fallback reasons, context selection, and provenance.
- Save project knowledge, implementation plans, and explicitly recorded progress.
- Review recorded decisions for due dates and differently worded guidance; these are review prompts, not automatically resolved conflicts.
- Check code-change impact and discover existing test candidates without inventing filenames or claiming tests have passed.
- Optionally capture a saved run identity through supported host lifecycle hooks and recover it using guarded plan reads.
- Use a compact local plan outline or choose provider-backed planning and review.
- Inspect the runtime tool inventory with `tool_manifest({})`. Use the actual tool list and schemas as the source of truth.

### Keep context across sessions

Context Engine is not an unlimited context window or an automatic transcript backup. Its index helps a new agent find relevant code. Saved plans and approved project memories help recover explicitly recorded decisions and progress.

See [Session handoff](https://github.com/Kirachon/context-engine/blob/main/docs/SESSION_HANDOFF.md) for a manual checkpoint/resume workflow that works through MCP tools rather than a particular agent's compaction mechanism. The same guide includes an optional host adapter. It records a run pointer only and cannot observe arbitrary edits or auto-authorize work. The [decision health guide](https://github.com/Kirachon/context-engine/blob/main/docs/MEMORY_OPERATIONS_RUNBOOK.md) and [impact analysis guide](https://github.com/Kirachon/context-engine/blob/main/docs/IMPACT_ANALYSIS_EVIDENCE.md) describe the new read-only review surfaces.

## Developer validation

From the source checkout:

```bash
npm test
npm run ci:check:mcp-smoke
npm run ci:check:no-legacy-provider
npm run ci:check:legacy-capability-parity
```

## Documentation

These links open the repository documentation even from a packed installation. Use the docs for your installed version if they differ from main.

- [Client setup (including OpenCode)](https://github.com/Kirachon/context-engine/blob/main/docs/MCP_CLIENT_SETUP.md)
- [Windows deployment](https://github.com/Kirachon/context-engine/blob/main/docs/WINDOWS_DEPLOYMENT_GUIDE.md)
- [Session handoff](https://github.com/Kirachon/context-engine/blob/main/docs/SESSION_HANDOFF.md)
- [Provider privacy boundary](https://github.com/Kirachon/context-engine/blob/main/docs/providers/privacy-boundary.md)
- [Architecture](https://github.com/Kirachon/context-engine/blob/main/ARCHITECTURE.md)
- [Memory operations](https://github.com/Kirachon/context-engine/blob/main/docs/MEMORY_OPERATIONS_RUNBOOK.md)
- [Documentation map](https://github.com/Kirachon/context-engine/blob/main/docs/README.md)
- [Historical archive](https://github.com/Kirachon/context-engine/blob/main/docs/archive/INDEX.md)

## Current status

The active retrieval runtime is `local_native`. Internal AI-assisted operations that need a model use the OpenAI session provider; this is separate from the model chosen in an MCP client. Legacy-provider references remain only for historical or compatibility purposes. See the live manifest for available tools and the changelog for release-specific changes.


### Experimental evidence-guided coding workflow

The Python 3.9+ [evidence-session adapter](scripts/evidence-session/adapter/v0.3/README.md) offers bounded, offline MCP navigation and exact source receipts. The optional [independent review gate](scripts/evidence-session/review-gate/README.md) checks receipt integrity and independent semantic review before releasing claims. Framework template indexing is separately opt-in; use only an isolated authorized workspace with a fresh index. Default clients need not change. Neither tool is an autonomous reasoning model or a guarantee of correctness.
