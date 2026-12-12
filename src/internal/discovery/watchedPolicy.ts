/**
 * Experimental, process-local policy for a watched local_native workspace.
 * Share the accepted rules, never a caller's roots or an uncommitted walk.
 * The last MCP watcher releases the registration at shutdown.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { envBool } from '../../config/env.js';
import { featureEnabled } from '../../config/features.js';
import type { ContextServiceClient } from '../../mcp/serviceClient.js';
import type { FileChange, WatcherChangeFilter } from '../../watcher/types.js';
import { checkPathEligibility } from './discoveryManifest.js';
import { isEligibleFileName } from './eligibleFileTypes.js';
import {
  compileIgnoreRules, CONTEXT_IGNORE_FILE_NAMES, GITIGNORE_FILE_NAME, normalizeDiscoveryPath,
  stableHash, type CompiledIgnoreRules,
} from './ignoreCompiler.js';

const controls = new Set([GITIGNORE_FILE_NAME, ...CONTEXT_IGNORE_FILE_NAMES]);
const watching = new Map<string, WatchedPolicy>();

class WatchedPolicy {
  private tail = Promise.resolve();
  owners = 0;
  rules: CompiledIgnoreRules;
  revision = randomUUID();

  constructor(readonly workspace: string, private readonly excluded: string[]) {
    this.rules = this.readRules();
  }

  readRules(): CompiledIgnoreRules {
    return compileIgnoreRules({
      workspacePath: this.workspace,
      additionalExcludedDirectoryNames: this.excluded,
    }, 'strict');
  }

  // Background/manual indexing and a watcher refresh must not overwrite
  // each other's completed snapshot in the same process.
  serialize<T>(write: () => Promise<T>): Promise<T> {
    const result = this.tail.then(write);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  isRefresh(changes: readonly { path: string }[]): boolean {
    return changes.some(change => controls.has(normalizeDiscoveryPath(change.path)));
  }

  publish(rules: CompiledIgnoreRules): void {
    this.rules = rules;
    this.revision = randomUUID();
  }
}

export function watchedPolicy(client: ContextServiceClient): WatchedPolicy | undefined {
  if (!watching.size || client.getActiveRetrievalProviderId?.() !== 'local_native') return;
  return watching.get(path.resolve(client.getWorkspacePath()));
}

// RootsManager replaces its allowed-roots array on every update, including
// A -> B -> A. A value-only key could publish work from B under the old A.
const scopes = new WeakMap<ContextServiceClient, {
  revision: string; roots?: readonly string[]; key: string;
}>();

export function resetWatchedScope(client: ContextServiceClient): void {
  scopes.delete(client);
}

export function watchedScope(client: ContextServiceClient): string | undefined {
  const policy = watchedPolicy(client);
  if (!policy) return;
  const manager = client.getRootsManager();
  const roots = manager?.getAllowedRoots();
  const previous = scopes.get(client);
  if (previous && previous.revision === policy.revision && previous.roots === roots) return previous.key;
  // Never persist absolute roots in a cache key. An inactive scope is not
  // equivalent to an enforced empty allowlist.
  const key = stableHash([policy.revision, policy.rules.ruleFingerprint,
    manager?.getAllowedRootsForPolicy() ?? null, randomUUID()]);
  scopes.set(client, { revision: policy.revision, roots, key });
  return key;
}

export function openWatchedPolicy(client: ContextServiceClient) {
  if (!envBool('CE_WATCHER_POLICY_REFRESH', false) || !envBool('CONTEXT_ENGINE_OFFLINE_ONLY', false) ||
      featureEnabled('rollout_kill_switch') || client.getActiveRetrievalProviderId() !== 'local_native' ||
      featureEnabled('retrieval_sqlite_fts5_v1') || featureEnabled('retrieval_chunk_search_v1') ||
      featureEnabled('retrieval_lancedb_v1') || featureEnabled('retrieval_hybrid_v1')) return;

  const workspace = path.resolve(client.getWorkspacePath());
  const policy = watching.get(workspace) ?? new WatchedPolicy(workspace, client.getExcludedDirectories());
  watching.set(workspace, policy);
  policy.owners++;

  let pending: FileChange | undefined;
  const changeFilter: WatcherChangeFilter = {
    async applyBatch(changes) {
      // A control change is a full reconciliation, including co-batched
      // adds/edits/removals. Dispatch just one control before the batch cap;
      // neither an unindexable control nor a self-ignored one may disappear.
      const control = changes.find(change => policy.isRefresh([change])) ?? pending;
      if (control) {
        pending = control;
        return { eligibleChanges: [control] };
      }
      const eligibleChanges: FileChange[] = [];
      for (const change of changes) {
        const file = normalizeDiscoveryPath(change.path);
        if (!isEligibleFileName(path.basename(file)) || client.getRootsManager()?.isRelativePathAllowed(file) === false) continue;
        if (change.type === 'unlink' || (await checkPathEligibility(workspace, file, policy.rules)).eligible) {
          eligibleChanges.push(change);
        }
      }
      return { eligibleChanges };
    },
  };
  return {
    // Chokidar passes absolute paths. Exclude children, not the workspace's
    // own ancestors (a project under /tmp is a common example).
    ignored: (absolute: string) => path.relative(workspace, absolute).split(path.sep)
      .some(segment => policy.rules.isDirectoryNameExcluded(segment)),
    changeFilter,
    async onBatch(changes: FileChange[]) {
      try {
        await client.applyWorkspaceChanges(changes);
        pending = undefined;
      } catch (error) {
        // FileWatcher schedules timer flushes without awaiting them. Keep
        // the control dirty so a later event retries a complete snapshot.
        console.warn('[watcher] Update failed; retaining last accepted policy:', error);
      }
    },
    release() {
      if (--policy.owners === 0) watching.delete(workspace);
    },
  };
}
