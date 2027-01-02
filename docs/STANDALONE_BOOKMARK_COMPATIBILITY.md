# An older local bookmark is listed, but progress is unavailable

Listing a saved plan and loading its definition do not prove that its execution and approvals can be resumed. Some local builds placed separate records in `.context-engine/plan-checkpoints`, rather than storing the known, versioned checkpoint inside the plan index. This repository does not include that standalone writer or its verified file format.

**Do not overwrite, resave, delete, or recreate the old plan to fix this.** Retain the complete original workspace snapshot, including the plan index, original payload, checkpoint directory, and update/receipt files. An otherwise successful resave can replace the very revision those records describe.

The service detects a nonempty standalone checkpoint directory but does not inspect its contents or assume its files belong to the selected plan. In that situation an older, unbound record remains available through `list_plans` and `load_plan`. Progress, active-plan handoff, execution, approval changes, changing status, replacing, and deleting that record are not authorized. Use a distinct new plan ID for unrelated work. Current revisioned records and the separately validated embedded legacy schema remain supported. No standalone progress, receipt, or approval has been imported.

To add real compatibility, provide the original reader/writer source **or** a disposable sample produced by that build: the matching plan-index record, plan payload, checkpoint, and one update receipt. Keep the relative filenames, field types, digest algorithm and binding relationships (workspace/branch, plan/version, run/revision). Use made-up values, not a real completion note, private source path, credential or live approval. Prefer generating the sample in an empty test workspace; changing a value in an existing signed/digested file can invalidate its bindings. A screenshot, revision number, filename, or directory name alone is insufficient.

Any future reader must first demonstrate safe, non-mutating display on that format. Resuming a run or honoring an approval requires separate validation; displaying history never by itself authorizes an action.
