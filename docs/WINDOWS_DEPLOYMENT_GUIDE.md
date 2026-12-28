# Windows deployment guide

This guide installs Context Engine on Windows, connects a local MCP client, and verifies that the correct project was indexed.

## 1. Prerequisites

- Windows 10/11, Node.js 18 or later (prefer a supported LTS release), npm, and Git.
- Enough disk space for dependencies, the build, and local index files. Install on the drive you prefer.
- Internet access is required to obtain the source and dependencies. Local retrieval does not require a Codex account inside Context Engine.

In PowerShell:

```powershell
node --version
npm --version
git --version
```

If an executable is missing after installation, reopen PowerShell. Do not request administrator privileges merely to install project dependencies.

## 2. Get and build Context Engine

Use your chosen installation folder, for example `D:\GitProjects`:

```powershell
cd D:\GitProjects
git clone https://github.com/Kirachon/context-engine.git
cd context-engine
npm ci
npm run build
npm run verify
node .\dist\index.js --version
```

You can also use a source archive containing the matching source and lockfile. Build that version and verify its version before use; don't assume a historical archive matches the latest main branch.

Obtain the absolute entrypoint path:

```powershell
(Resolve-Path .\dist\index.js).Path
```

The project you want to search can be in a completely different folder. Keep the server entrypoint path and project path separate.

## 3. Connect the client

Use the MCP client you already have. For OpenCode, Claude Code, Cursor, Claude Desktop or Antigravity, see the [MCP client setup guide](MCP_CLIENT_SETUP.md).

If using Codex CLI, register it using the actual absolute installed path and your project path:

```powershell
codex mcp add context-engine -- node "D:\GitProjects\context-engine\dist\index.js" --workspace "D:\GitProjects\your-project"
codex mcp list
```

Alternatively, configure the server in the client's TOML file:

```toml
[mcp_servers.context-engine]
command = "node"
args = ["D:/GitProjects/context-engine/dist/index.js", "--workspace", "D:/GitProjects/your-project"]

[mcp_servers.context-engine.env]
CONTEXT_ENGINE_OFFLINE_ONLY = "1"
CE_AUTO_INDEX_ON_STARTUP = "false"
CE_PERF_PROFILE = "default"
```

Forward slashes are valid in Windows paths for Node; if you use backslashes in JSON/TOML strings, escape them. Keep existing client configuration entries.

The explicit workspace is the safest initial setup. If you remove it, the process starts in the directory selected by the client and resolves the nearest Git root (or that directory if there is no Git repo). It cannot automatically change its workspace when you open a different editor tab. Restart a client entry after changing the project path.

### Local tools and optional AI-assisted features

The example server environment disables the internal provider calls and background auto-indexing; it does **not** disable the client model itself or make every possible network operation impossible. Avoid external URL grounding for local-only work; use OS/network policy for hard isolation.

Local index/search, file retrieval and compact local planning do not require `codex login`. If you intentionally choose server-side deep AI planning, AI review or prompt enhancement, the currently supported internal provider is `openai_session` through Codex CLI. Install and authenticate that tool only when you actually want these provider-backed features. They can use the provider account's allowance and send context to its service.

For an intentionally provider-backed setup, use the server's environment (not merely a new `.env` file) and set the provider command to a path available in the running client environment. See the [privacy boundary](providers/privacy-boundary.md). Leave the offline option enabled when you want local-only retrieval. A local model selected in another MCP client is not a replacement for the internal provider.

## 4. Verify the selected workspace and index

Restart/reconnect your MCP client and inspect the tools it lists. Before the first indexing call, run:

```text
index_status({})
```

Confirm that the reported workspace is your intended folder. If the workspace is wrong, stop, fix the explicit path, and restart.

Check the index state and freshness guidance. If it needs a build/rebuild, use:

```text
index_workspace({})
```

Then inspect status again and run a retrieval test:

```json
{"query":"where is authentication handled?","top_k":5}
```

Use that JSON as the arguments to `semantic_search`. Inspect one actual returned file. An index marker or a connected-tool list alone does not establish that the current source files were checked.

## 5. Day-to-day operation and updates

An ordinary local MCP client starts and stops its server automatically; you do not need to start a separate background instance of the same stdio server. To check CLI options manually:

```powershell
node "D:\GitProjects\context-engine\dist\index.js" --help
```

The legacy [Windows server management script](WINDOWS_SERVER_MANAGEMENT.md) is available for intentional standalone operation. Don't run another instance alongside an active client without a reason.

To update a source checkout, first stop the active client and check that you have no unsaved source changes. Then, from the Context Engine installation:

```powershell
git status
git pull --ff-only
npm ci
npm run build
npm run verify
node .\dist\index.js --version
```

Restart the MCP client and confirm the workspace, index status, and a real search again. Never clear an index or delete project memory merely because a connection failed.

For saved-plan and session recovery, see [Session handoff](SESSION_HANDOFF.md).

## 6. Troubleshooting

| Problem | Check |
| --- | --- |
| Node/npm not found | Reopen PowerShell and run `Get-Command node,npm`. |
| Dependencies/build missing | From the source checkout, run `npm ci`, then `npm run build`. |
| MCP server not connected | Check the client's server logs, absolute entrypoint and configured Node executable. Restart the client. |
| Wrong workspace | Update `--workspace` for the intended project, restart and recheck `index_status`. |
| Empty or stale retrieval | Read the status diagnostics, manually index the correct folder if needed, and retry. |
| Offline/provider operation unavailable | Use local retrieval or explicit compact planning. Only enable server-side provider calls if authorized. |
| Port error | For an intentional HTTP server, use a decimal port from 1–65535; stdio does not need a listening HTTP port. |

## 7. Further references

- [Client setup](MCP_CLIENT_SETUP.md)
- [Session handoff](SESSION_HANDOFF.md)
- [Provider privacy boundary](providers/privacy-boundary.md)
- [Windows server management](WINDOWS_SERVER_MANAGEMENT.md)
- [Configuration flag registry](FLAG_REGISTRY.md) (advanced tuning)
- [Documentation map](README.md)
