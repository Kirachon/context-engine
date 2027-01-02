/**
 * Layer 3: MCP Interface Layer - Lifecycle Tools
 *
 * Provides workspace lifecycle operations: reindex and clear index.
 */

import { ContextServiceClient } from '../serviceClient.js';
import {
  getDefaultTaskManager,
  shouldUseIndexingTaskMode,
  startIndexingTask,
} from '../tasks/taskManager.js';
import { evaluateIndexFreshness } from './index.js';

export interface ReindexWorkspaceArgs {
  /** Run reindexing without blocking the tool call (default: false) */
  background?: boolean;
  /** Return a task ID and track reindexing progress without blocking (default: false) */
  task?: boolean;
}

export interface ClearIndexArgs {
  // No parameters needed
}

export async function handleReindexWorkspace(
  args: ReindexWorkspaceArgs,
  serviceClient: ContextServiceClient,
  signal?: AbortSignal
): Promise<string> {
  const { background = false, task = false } = args;

  if (shouldUseIndexingTaskMode({ background, task })) {
    const taskRecord = startIndexingTask(
      serviceClient,
      { reindex: true },
      getDefaultTaskManager()
    );
    return JSON.stringify(
      {
        success: true,
        message: 'Background reindexing started',
        task_id: taskRecord.id,
        task_status: taskRecord.status,
        task_kind: taskRecord.kind,
        progress: taskRecord.progress,
      },
      null,
      2
    );
  }

  const startTime = Date.now();

  const result = await serviceClient.indexWorkspace({ force: true, signal });
  const status = serviceClient.getIndexStatus();
  const freshness = evaluateIndexFreshness(status);

  const elapsed = Date.now() - startTime;

  return JSON.stringify(
    {
      success: result.errors.length === 0,
      message: result.errors.length === 0 ? 'Workspace reindexed successfully'
        : result.publication === 'committed' ? 'Replacement index was published, but finalization reported errors.'
          : 'Workspace reindex failed; no replacement index was published.',
      elapsed_ms: elapsed,
      indexed: result.indexed,
      skipped: result.skipped,
      errors: result.errors,
      index_status: status.status,
      is_stale: status.isStale,
      last_indexed: status.lastIndexed,
      freshness: freshness.code,
      freshness_message: freshness.summary,
      freshness_guidance: freshness.guidance,
      last_error: status.lastError ?? null,
    },
    null,
    2
  );
}

export async function handleClearIndex(
  _args: ClearIndexArgs,
  serviceClient: ContextServiceClient
): Promise<string> {
  let success = true;
  try {
    await serviceClient.clearIndex();
  } catch {
    success = false;
    console.error('[clear_index] Index clear incomplete; check local file access.');
  }
  const status = serviceClient.getIndexStatus();
  const freshness = evaluateIndexFreshness(status);
  return JSON.stringify(
    {
      success,
      message: success ? 'Index cleared. Re-run index_workspace to rebuild.'
        : 'Index clear incomplete. Check file access and retry clear_index.',
      index_status: status.status,
      is_stale: status.isStale,
      last_indexed: status.lastIndexed,
      freshness: freshness.code,
      freshness_message: freshness.summary,
      freshness_guidance: success ? freshness.guidance : ['Check file access, then retry `clear_index`.'],
      last_error: status.lastError ?? null,
    },
    null,
    2
  );
}

export const reindexWorkspaceTool = {
  name: 'reindex_workspace',
  description: 'Rebuild the workspace index without clearing the previous index first.',
  inputSchema: {
    type: 'object',
    properties: {
      background: {
        type: 'boolean',
        description: 'Run reindexing in the background without blocking the tool call',
        default: false,
      },
      task: {
        type: 'boolean',
        description: 'Return a task ID and track reindexing progress without blocking the tool call',
        default: false,
      },
    },
    required: [],
  },
};

export const clearIndexTool = {
  name: 'clear_index',
  description: 'Remove saved index state and clear caches without rebuilding.',
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
};
