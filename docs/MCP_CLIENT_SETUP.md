# MCP client setup

Context Engine's compiled server speaks MCP over stdio. This guide covers the connection, not the client's own model setup or credentials. Supported configuration fields vary by client release; check the linked client documentation if your installed version differs.

## 1. Prepare two separate paths

Follow the [source quick start](../README.md). You need:

- **Server**: the absolute path to the installed Context Engine `dist/index.js`.
- **Workspace**: the absolute path to the project you intend to index.

For example, on Windows: `D:\GitProjects\context-engine\dist\index.js` and `D:\GitProjects\your-project`.

### Source read privacy

`.gitignore`, `.contextignore` and compatible legacy ignore rules choose what to discover and index. They are not confidentiality controls: an explicitly named, ignored generated file can still be read. By default the workspace-root `private/` subtree, credential-like names (including `.env*` environment files, private-key/keystore formats and credentials JSON/YAML), Git internals and private plan storage are not source. This is a name-based guard, not a content scanner for arbitrary files.

To protect other paths, set `CE_PROTECTED_PATHS` in the server launch environment, e.g. `["staff-only","reports/draft.csv"]`. Entries are literal files or directory prefixes relative to the selected workspace, not Git patterns. Matching is case-insensitive on all platforms; a malformed setting refuses source reads. Restart after changing it. The policy applies to direct file reads, resource reads, and source discovery. Existing copies in a client, previously generated outputs or external indexes are not retroactively erased. Choose a private location for engine state and do not use a workspace writable by untrusted users. Hard links are not an access boundary.

Approved decision, fact and preference files under `.memories/` are excluded from the source index, but dedicated memory/context tools can recall them and direct file reads are allowed by default. To deny direct reads and ordinary contextual recall of these files, add `".memories"` to the existing `CE_PROTECTED_PATHS` JSON array (for example `["staff-only",".memories"]`) and restart. This also disables ordinary contextual memory recall for that protected subtree; it is not just a raw-file-read setting. Keep existing protected entries when editing the array. A discovery exclusion alone does not protect memory or other confidential paths.

Repository-wide Git context and reviews require selection of the repository itself and authorization for the whole workspace. A normal subdirectory does not grant access to parent branch names, changes or diffs. A linked Git worktree with a matching backlink is supported; arbitrary Git pointers and submodules without a worktree backlink are not. A legacy bookmark tied to a broader parent branch is not silently reauthorized.

The server chooses a workspace at startup: an explicit `--workspace` first, otherwise the process's exact working directory. A nested folder never implicitly authorizes its parent Git repository. It does not infer the editor's current file. For a first connection, use both absolute paths and check the actual workspace before indexing. Reuse an auto-detecting client entry across projects only when the client launches a fresh process in the intended repo.

## 2. Start with local retrieval

For a cross-client or local-model workflow, use these server environment settings:

```text
CONTEXT_ENGINE_OFFLINE_ONLY=1
CE_AUTO_INDEX_ON_STARTUP=false
CE_PERF_PROFILE=default
```

They block provider-backed calls and automatic background indexing. Use `index_workspace` explicitly after confirming the workspace. They do not control what the MCP client sends to its model; avoid optional transformer asset downloads and external URL grounding in a local-only workflow. Review inherited feature and telemetry settings. Use OS/network controls if you need a hard egress boundary.

Plain local indexing/search and file retrieval need no Codex account inside Context Engine. Deep AI planning, prompt enhancement, and AI-backed review/execution may use the separate Codex CLI provider; they are not automatically routed to a local model selected in the client. See [provider privacy](providers/privacy-boundary.md).

## Codex CLI

If Codex is your selected MCP client, register from a terminal (replace both paths):

```bash
codex mcp add context-engine -- node "/absolute/path/to/context-engine/dist/index.js" --workspace "/absolute/path/to/your-project"
```

Or add the following to the client's TOML configuration, commonly `~/.codex/config.toml`:

```toml
[mcp_servers.context-engine]
command = "node"
args = ["/absolute/path/to/context-engine/dist/index.js", "--workspace", "/absolute/path/to/your-project"]

[mcp_servers.context-engine.env]
CONTEXT_ENGINE_OFFLINE_ONLY = "1"
CE_AUTO_INDEX_ON_STARTUP = "false"
CE_PERF_PROFILE = "default"
```

On Windows, escape backslashes in TOML or use forward slashes in the path. Use the CLI's own account and permission options as appropriate. These server env settings prohibit the internal provider path, not the Codex client's own model usage.

Verify with the client's `codex mcp list` and tool list, then follow the workspace check below.

## OpenCode and a local model (such as Qwen)

OpenCode can launch the local Context Engine process while the OpenCode client uses its separately configured model. The model/runtime must support tool invocation in the client; a text-only model without tool calling is not enough for automated MCP use. Context Engine does not install or configure Qwen, nor does it treat a local Qwen endpoint as its internal AI provider.

### OpenCode V2

Add or merge this into your project's `opencode.json` (or `opencode.jsonc`):

```json
{
  "mcp": {
    "servers": {
      "context-engine": {
        "type": "local",
        "command": [
          "node",
          "/absolute/path/to/context-engine/dist/index.js",
          "--workspace",
          "/absolute/path/to/your-project"
        ],
        "environment": {
          "CONTEXT_ENGINE_OFFLINE_ONLY": "1",
          "CE_AUTO_INDEX_ON_STARTUP": "false",
          "CE_PERF_PROFILE": "default"
        }
      }
    }
  }
}
```

### OpenCode V1

The equivalent V1 configuration places the name directly under `mcp`:

```json
{
  "mcp": {
    "context-engine": {
      "type": "local",
      "command": [
        "node",
        "/absolute/path/to/context-engine/dist/index.js",
        "--workspace",
        "/absolute/path/to/your-project"
      ],
      "enabled": true,
      "environment": {
        "CONTEXT_ENGINE_OFFLINE_ONLY": "1",
        "CE_AUTO_INDEX_ON_STARTUP": "false",
          "CE_PERF_PROFILE": "default"
      }
    }
  }
}
```

V2 documents compatibility with supported V1 settings. Use the configuration shape for your installed version. Keep existing settings when adding the MCP entry. On Windows, escape backslashes in JSON (e.g. `D:\\GitProjects\\context-engine\\dist\\index.js`).

See the official [OpenCode MCP documentation](https://opencode.ai/docs/mcp-servers/), [Config](https://opencode.ai/docs/config/) and [V1 migration guide](https://opencode.ai/docs/migrate-v1/). Check `opencode mcp list` and use the client's tool view to confirm the new server. These are client-format examples, not a claim that any particular OpenCode release or Qwen model was tested in this checkout.

Use the local tools first. For continued work after a client compaction or restart, follow [Session handoff](SESSION_HANDOFF.md).

## Claude Code

Register an absolute server and workspace:

```bash
claude mcp add context-engine -- node "/absolute/path/to/context-engine/dist/index.js" --workspace "/absolute/path/to/your-project"
```

Configure the offline/manual-index environment in the client's MCP configuration if needed. Check `claude mcp list` and your release's `claude mcp --help` for exact registration/environment options.

## Claude Desktop, Cursor and Antigravity

These clients use configuration files with a local MCP-server entry. Consult the client settings for the correct configuration location and installed-version schema. Common locations include:

| Client | Common config location |
| --- | --- |
| Claude Desktop | macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows: `%APPDATA%\Claude\claude_desktop_config.json` |
| Cursor | User-level `~/.cursor/mcp.json` or project configuration |
| Antigravity | Use its MCP settings editor to locate and configure the file |

Example for a client that accepts the `mcpServers` object:

```json
{
  "mcpServers": {
    "context-engine": {
      "command": "node",
      "args": [
        "/absolute/path/to/context-engine/dist/index.js",
        "--workspace",
        "/absolute/path/to/your-project"
      ],
      "env": {
        "CONTEXT_ENGINE_OFFLINE_ONLY": "1",
        "CE_AUTO_INDEX_ON_STARTUP": "false",
          "CE_PERF_PROFILE": "default"
      }
    }
  }
}
```

Merge only the server entry into the existing config; do not overwrite other servers. Older examples in `examples/mcp-clients` may contain particular sample paths; replace them rather than copying another user's filesystem paths.

## 3. Verify any client

1. Restart or reconnect the client after editing its configuration.
2. Confirm the server initialized and the client can list its tools.
3. Run `index_status({})`. Check the reported workspace before calling a mutating tool. A wrong workspace requires reconfiguration/restart, not a search or reindex.
4. Read index state and freshness diagnostics. If the index is missing, stale or unverified, follow the status guidance (including checked index-state configuration if applicable) and run `index_workspace({})` when appropriate. Wait for indexing to complete.
5. Run e.g. `semantic_search({"query":"where is authentication handled?","top_k":5})`, then verify a returned file is relevant. Seeing a tool listed is not proof of retrieval quality.
6. Use `tool_manifest({})` for the available tool inventory and schemas. Observe the returned freshness, provenance, fallback and error information.

The `context-engine-mcp` command is a convenience launcher for an installed compiled package. An absolute `node /path/to/dist/index.js` command works directly. Neither command has to run from the Context Engine installation directory; the workspace is independent from the location of the compiled server. Use `--help` for supported flags and `--version` for the installed build version. Unknown arguments and invalid ports are rejected before starting; `--workspace=<path>` and `--port=<port>` are also accepted.

### Startup indexing and client roots

Over stdio, both automatic startup indexing and explicit `--index` wait for the MCP handshake. A client without the roots capability uses the configured workspace. When a client negotiates roots, indexing waits for a successful nonempty list of accepted roots. A slow or failed list does not accept the previous scope; a confirmed empty list also does not trigger a startup rebuild. If a roots change interrupts a startup build, the server preserves the previous index and retries after another usable scope is confirmed. Other indexing errors are not automatically retried. If the client never supplies a usable list, correct its workspace selection and reconnect; do not clear the old index.

The current `--watch` watches the whole workspace. On stdio it starts only after negotiation, and only for clients with no roots capability or a fixed scope that includes the whole workspace. For narrower or changeable roots, use `index_workspace` after edits. Explicit offline-only mode still blocks automatic background indexing; manual local indexing and an explicit `--index` remain available. HTTP-only startup does not wait for a stdio handshake.

## Common failures

- **Server not found:** check that Node is available to the client, the absolute entrypoint exists, and the built files came from the intended installation.
- **Wrong repo:** use explicit `--workspace` and restart the client. Re-run `index_status` to verify the new scope.
- **Empty or stale search:** inspect actual freshness and error guidance. Update the index only for the authorized workspace.
- **AI operation disallowed in offline mode:** use local tools/compact planning, rather than logging in or changing provider settings unintentionally.
- **After compaction:** reload your explicitly saved plan and progress; never assume previous edits or tests were captured automatically.
