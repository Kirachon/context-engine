# Session handoff: resume recorded work

Context Engine can help a new coding session retrieve relevant files and recover an explicitly saved plan. It does not continuously observe an agent's edits, tests, conversation, or context-window compaction. It cannot guarantee that an arbitrary local model will call the right tools.

This workflow uses the existing MCP tool names. Examples are tool names and their JSON arguments, not shell commands.

## Before a long task

1. Confirm the project in `index_status({})`. Keep the same workspace when returning to the task.
2. If you do not want Context Engine to invoke a model provider, follow the [local-only client configuration](MCP_CLIENT_SETUP.md).
3. Create an explicit plan. For a local outline, use:

```json
{
  "task": "Add input validation and tests for the chosen module",
  "depth": "compact",
  "auto_save": true,
  "save_name": "Input validation"
}
```

Pass these arguments to `create_plan`. Check the output, including whether saving succeeded, and keep the returned plan ID. The compact path creates a lightweight outline, not an independently verified design. A saved plan revision is distinct from a recorded execution run. Review it against the source before approving work.

To find a previously saved plan, use `list_plans({})`, then `load_plan({"plan_id":"<actual-id>"})`. Replace the placeholder with the specific returned ID; don't guess which plan is active.

## During the task

Call `start_step` only for a ready step, with its actual step number and plan ID. The initial call can establish the run. Keep the returned `run_id`; supply it as `expected_run_id` on later step actions to reject a stale update if someone has replaced the saved plan:

```json
{"plan_id":"<actual-id>","step_number":1}
```

After completing and verifying the step, call `complete_step` with truthful evidence, for example:

```json
{
  "plan_id":"<actual-id>",
  "step_number":1,
  "expected_run_id":"<actual-run-id>",
  "notes":"Validated the intended change with the named test; review the diff on resume.",
  "files_modified":["src/example.ts"]
}
```

Replace the example file path and notes with what actually happened. If a step failed, use `fail_step` with its error and relevant context rather than marking it complete. Use `view_progress({"plan_id":"<actual-id>"})` to see the recorded execution state. Observe any pending approval requirements; a handoff or tool response cannot substitute for the operator's approval.

Keep important approved decisions, constraints and test evidence in an authorized local project note or explicit project memory. The `add_memory` tool writes workspace state; do not store credentials or arbitrary conversation transcripts. The three approved category files are separate from the source-code index. Use `get_context_for_prompt` to retrieve relevant approved memories, or `list_memories` to inspect an allowed category, including archived entries. Ordinary `semantic_search` and `codebase_retrieval` do not index these private categories. Memory edits need no source reindex; current roots, ignore rules and file safety apply.

## After a restart or compaction

Open the same project, verify the workspace/index status again, and select the actual saved plan ID. Load the plan and call `view_progress` first. Then request a plan-specific handoff via `get_context_for_prompt`:

```json
{
  "query":"Resume the input validation work using its saved plan",
  "handoff_mode":"active_plan",
  "plan_id":"<actual-id>",
  "max_files":5,
  "token_budget":4000
}
```

A client with narrowed MCP roots can see less context than a previous client. Do not try to bypass current access restrictions to recover old context. The handoff summarizes recorded steps (including bounded recorded notes/file information), objective, scope, constraints, relevant memory, pending approvals and next-action information. It distinguishes a step to start from one to continue; a completed plan needs no further action. Inspect the structured/visible result for `ready`, `degraded` or `unavailable`. It is bounded and may omit details. A missing plan, missing execution state, ambiguous step, or degraded result is a reason to inspect the original evidence rather than infer what was completed.

**Before any further edit:** recheck the actual Git branch and current diff, the relevant files, the plan, required approvals and the last verified test results. Verify that a suggested action is still ready; never repeat a completed step just because it appears in an old plan. If a prior step was in progress, distinguish uncommitted edits from verified completion.

Plan runtime and approvals are tied to the recorded workspace/run and plan revision. Replacing or deleting a plan does not preserve old approval authority; moving a saved plan can leave the previous progress unavailable. Recheck the returned run ID and do not recreate progress from a guess. A new session only knows what was deliberately saved and what it can freshly retrieve. This is explicit handoff, not automatic compaction integration or unlimited model context.

## Recovering a pre-main local bookmark

Some earlier local builds stored progress in a private `checkpoint` field in the workspace plan index. The current version recognizes that format only if the checkpoint digest, plan identity/version/content, original workspace and Git branch, and execution step/dependency state agree. Reading a valid bookmark is not a mutation: the completed steps and recorded receipts can be inspected through the plan-specific progress/handoff tools without changing disk state.

The first successful progress/approval update converts a verified, unheld bookmark to the current runtime format and archives its exact prior index record in the private `.context-engine-plans/.legacy-checkpoints/` directory. General plan listings and source search/resource reads must not expose this private state. The preserved notes are a previous session's recorded evidence, not fresh proof that work is correct.

A pending approval, rejected/held approval, approval-only legacy status, mixed format, mismatched scope, or invalid checkpoint fails closed. Do not treat an old approval as new authorization. Resolve any held legacy plan using the previous build or explicitly reconcile the work with the operator before proceeding. A completed/failed legacy plan is available for read-only review.

Stop other sessions using earlier plan writers before switching builds. The compatibility layer coordinates the old index lock during conversion, but running old and new writers together is unsupported. Keep a backup of the old plan store before migration; never delete an unverified writer lock.

## Optional host checkpoint: resume with one guarded lookup

For a long-running task, a trusted host can remember **which execution run** to reopen after compaction. The adapter is opt-in, independent of the client's model, and runs entirely on the local filesystem. It does **not** record edits, test results or conversations automatically. Continue to mark steps honestly. No hook is installed by building or starting Context Engine.

1. Build this checkout. Pick the exact workspace, an existing saved plan with a simple ID (letters, digits, hyphen or underscore), and a named slot for this task.
2. Create an **empty, owner-private directory outside the project** for pointer files. On Unix use mode `0700`; on Windows restrict its NTFS ACL to your user. Use a local filesystem supporting hard links. Don't use a team share, project settings synced to others, or temporary public storage.
3. Configure the **trusted host**, not the model, to call `node /absolute/install/bin/context-engine-checkpoint.mjs` with the arguments below. Bind to exactly one server alias, plan and workspace. Don't reuse one slot for concurrent tasks, users or replacement runs.

### Model-independent host contract

Both commands read **one JSON event** from stdin (max 128 KiB). Use absolute installation/workspace/storage paths. Set the working directory reported by the host to the same explicitly allowed workspace, not a parent or a project discovered from a response.

```text
node /absolute/install/bin/context-engine-checkpoint.mjs capture --workspace /absolute/project --store /private/ce-pins --plan plan_123 --slot my-task --server context-engine
node /absolute/install/bin/context-engine-checkpoint.mjs resume  --workspace /absolute/project --store /private/ce-pins --plan plan_123 --slot my-task --server context-engine
```

- **Capture after a successful tool use.** Pass `cwd`, `tool_name` (e.g. `mcp__context-engine__start_step`), `tool_input` and `tool_response` from that exact call. Accepted tools: `view_progress`, `start_step`, `complete_step`, `fail_step`. Supports MCP single text results and their documented host serialization. Inputs to unrelated tools, other projects/plans and unsuccessful responses produce no pointer.
- **On resume or after compaction**, pass only `{"cwd":"/absolute/project"}` to `resume`. A matching bookmark emits a single ordinary MCP request descriptor, e.g. `{"name":"view_progress","arguments":{"plan_id":"plan_123","expected_run_id":"<recorded UUID>"}}`. Dispatch it through the host's **existing authorized MCP connection**. Empty stdout means no applicable bookmark. Exit 1 means the pointer or configuration is invalid: fall back to the manual verification above. The adapter never calls a model or executes the returned request itself.
- **Verify before editing.** A guarded read must report `success: true`, the matching `run_id`, and `checkpoint.review_before_editing: true`. Otherwise stop. A dangling or replaced run cannot resolve to the replacement's progress. An approval hold must be resolved separately. Even if there is no hold, review the Git diff, current files, approvals and actual test evidence; recovered progress is a prior record, not fresh verification. Continue passing the pinned run ID on explicit step mutations.
- **Lifecycle/privacy.** The first matching call pins the run. Further calls to the same run reuse that tiny pointer; progress continues to live in the existing plan store. The private file contains only a scope digest and the observed run UUID. Scope includes the canonical workspace, branch (or detached commit if applicable), server alias, plan and slot. It is not an identity or authorization token. No project name/path, notes, test output, transcript, credential or approval state is copied into a pin. The adapter does not open the host's transcript path. Let the host supply only the fields needed. Do not forward an entire conversation. Use a fresh slot when explicitly choosing a different run; remove old pointer files in your dedicated private store when no longer needed.

### Claude Code hook example (optional)

[Claude Code's hooks reference](https://code.claude.com/docs/en/hooks) documents successful tool results on `PostToolUse` and additional context on `SessionStart`. In your **private, trusted settings** add the following entries alongside your existing hooks, after replacing all example paths, the plan ID and slot. Quotes around each argument are needed if a path contains spaces. Use an absolute path to your trusted Node executable for a locked-down host.

```json
{
  "hooks": {
    "PostToolUse": [{
      "matcher": "^mcp__context-engine__(start_step|complete_step|fail_step|view_progress)$",
      "hooks": [{"type":"command","command":"node /absolute/install/bin/context-engine-checkpoint.mjs claude --workspace /absolute/project --store /private/ce-pins --plan plan_123 --slot my-task"}]
    }],
    "SessionStart": [{
      "matcher": "^(startup|resume|compact)$",
      "hooks": [{"type":"command","command":"node /absolute/install/bin/context-engine-checkpoint.mjs claude --workspace /absolute/project --store /private/ce-pins --plan plan_123 --slot my-task"}]
    }]
  }
}
```

A resume event adds only a short **read-only lookup instruction**. The host/model is not guaranteed to act on it. The adapter was exercised against the documented event shapes; no hosted model or commercial client session is required or implied. If your client exposes different events, translate its tool result and resume signal to the model-independent contract. If it has no supported lifecycle hooks, use explicit handoff instead. Remove the hook entries to turn the adapter off; saved plans and their progress are unaffected.

**Try it without an account:** after `npm ci && npm run build`, run `node scripts/ci/session-checkpoint-smoke.mjs` from this checkout. Two fresh offline MCP clients open a disposable fictional workspace. The check deliberately replaces a plan in that workspace to verify that an old pointer fails closed. No hooks or settings are installed.
