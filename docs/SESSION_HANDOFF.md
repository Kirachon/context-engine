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
