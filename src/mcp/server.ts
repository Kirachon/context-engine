/**
 * Layer 3: MCP Interface Layer - Server
 *
 * Main MCP server that exposes tools to coding agents
 *
 * Architecture:
 * - Stateless adapter between MCP protocol and service layer
 * - No business logic
 * - No retrieval logic
 * - Pure protocol translation
 *
 * Features:
 * - Graceful shutdown handling (SIGTERM, SIGINT)
 * - Request logging for debugging
 * - Proper error formatting for agents
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { normalizeIgnoredPatterns } from '../watcher/ignoreRules.js';
import { openWatchedPolicy } from '../internal/discovery/watchedPolicy.js';
import { createWatcherDiscoveryAdapter, isWatcherDiscoveryManifestDisabled } from '../watcher/discoveryAdapter.js';

import { initializeContextPackStore } from '../context/contextPackStore.js';
import { FileWatcher } from '../watcher/index.js';
import type { WatcherChangeFilter } from '../watcher/types.js';
import {
  ClientCapabilitiesManager,
  attachClientCapabilitiesHandlers,
} from './capabilities/clientCapabilities.js';
import { attachMcpHandlers } from './attachMcpHandlers.js';
import { RootsManager, attachRootsHandlers } from './roots/rootsManager.js';
import { ContextServiceClient } from './serviceClient.js';
import { createServerCapabilities } from './serverCapabilities.js';
import { runWithStdioRequestContext } from './stdioRequestContext.js';
import { MCP_SERVER_VERSION } from './tools/manifest.js';
import { initializePlanManagementServices } from './tools/planManagement.js';
import { buildToolRegistryEntries } from './toolRegistry.js';

export type { ToolRegistryEntry, ToolHandler } from './toolRegistry.js';
export { buildToolRegistryEntries } from './toolRegistry.js';
export { SERVER_CAPABILITY_PARITY, createServerCapabilities } from './serverCapabilities.js';
export type { ServerCapabilityOptions } from './serverCapabilities.js';
export { PROMPT_DEFINITIONS, buildPromptByName } from './prompts/promptRegistry.js';
export { runWithStdioRequestContext } from './stdioRequestContext.js';

export class ContextEngineMCPServer {
  private server: Server;
  private serviceClient: ContextServiceClient;
  private isShuttingDown = false;
  private workspacePath: string;
  private fileWatcher?: FileWatcher;
  private releaseWatchedPolicy?: () => void;
  private enableWatcher: boolean;
  private runtimeToolCount = 0;
  private rootsManager: RootsManager;
  private clientCapabilitiesManager: ClientCapabilitiesManager;

  constructor(
    workspacePath: string,
    serverName: string = 'context-engine',
    options?: { enableWatcher?: boolean; watchDebounceMs?: number; deferWatcherUntilStdioScope?: boolean }
  ) {
    this.workspacePath = workspacePath;
    this.serviceClient = new ContextServiceClient(workspacePath);
    this.rootsManager = new RootsManager(workspacePath);
    this.clientCapabilitiesManager = new ClientCapabilitiesManager();
    this.serviceClient.setRootsManager(this.rootsManager);
    this.serviceClient.setClientCapabilitiesManager(this.clientCapabilitiesManager);

    // Initialize Phase 2 plan management services
    initializePlanManagementServices(workspacePath);
    initializeContextPackStore(workspacePath);
    this.enableWatcher = options?.enableWatcher ?? false;

    this.server = new Server(
      {
        name: serverName,
        version: MCP_SERVER_VERSION,
      },
      {
        capabilities: createServerCapabilities({ resources: true, prompts: true }),
      }
    );

    this.setupHandlers();
    attachRootsHandlers(this.server, this.rootsManager);
    attachClientCapabilitiesHandlers(this.server, this.clientCapabilitiesManager);

    if (this.enableWatcher) {
      const startWatcher = () => {
        // This watcher seeds and subscribes to the whole workspace. Do not start
        // it for a narrower scope or one that can be revoked while it is running.
        if (this.rootsManager.isRootsSupported() &&
            (this.rootsManager.isListChangedSupported() || !this.rootsManager.isAbsolutePathAllowed(workspacePath))) {
          this.enableWatcher = false;
          console.error('[watcher] Workspace-wide watcher not started for scoped/changeable client roots; use index_workspace to refresh.');
          return;
        }
        void this.initWatcher(workspacePath, options);
      };
      if (options?.deferWatcherUntilStdioScope) this.whenStdioIndexScopeReady(startWatcher);
      else startWatcher();
    }
  }

  private async onWatcherBatch(changes: Array<{ type: 'add' | 'change' | 'unlink'; path: string }>): Promise<void> {
    const workspaceChangeApi = (
      this.serviceClient as ContextServiceClient & {
        applyWorkspaceChanges?: (
          batch: Array<{ type: 'add' | 'change' | 'unlink'; path: string }>
        ) => Promise<void>;
      }
    ).applyWorkspaceChanges;
    try {
      // Both paths are called from the watcher's fire-and-forget timer.
      if (typeof workspaceChangeApi === 'function') {
        await workspaceChangeApi.call(this.serviceClient, changes);
        return;
      }
      const paths = changes.filter((c) => c.type !== 'unlink').map((c) => c.path);
      if (paths.length === 0) {
        return;
      }
      await this.serviceClient.indexFiles(paths);
    } catch (error) {
      console.error('[watcher] Incremental indexing failed:', error);
    }
  }

  /**
   * R3b1: builds the watcher off the R3a canonical discovery manifest
   * (hard-exclude-only chokidar ignore list + a post-event eligibility
   * gate backed by `checkPathEligibility`/`applyIncrementalDiscovery`), so
   * the watcher can never add an ineligible path or drop an eligible
   * negation result. Falls back to the legacy `getIgnorePatterns`/
   * `getExcludedDirectories`/`normalizeIgnoredPatterns` path (no
   * post-event eligibility gate) when `CE_WATCHER_DISCOVERY_MANIFEST_DISABLED`
   * is set, as an operational rollback lever.
   */
  private async initWatcher(
    workspacePath: string,
    options?: { enableWatcher?: boolean; watchDebounceMs?: number }
  ): Promise<void> {
    const onBatch = (changes: Array<{ type: 'add' | 'change' | 'unlink'; path: string }>) =>
      this.onWatcherBatch(changes);

    if (isWatcherDiscoveryManifestDisabled()) {
      const ignorePatterns = this.serviceClient.getIgnorePatterns();
      const excludedDirs = this.serviceClient.getExcludedDirectories();
      const watcherIgnored = normalizeIgnoredPatterns(workspacePath, ignorePatterns, excludedDirs);

      console.error(`[watcher] Loaded ${watcherIgnored.length} ignore patterns (legacy path)`);

      this.fileWatcher = new FileWatcher(
        workspacePath,
        { onBatch },
        {
          debounceMs: options?.watchDebounceMs ?? 500,
          ignored: watcherIgnored,
        }
      );
      this.fileWatcher.start();
      return;
    }

    try {
      const policy = openWatchedPolicy(this.serviceClient);
      if (policy) {
        this.releaseWatchedPolicy = policy.release;
        this.fileWatcher = new FileWatcher(workspacePath, { onBatch: policy.onBatch }, {
          debounceMs: options?.watchDebounceMs ?? 500,
          ignored: policy.ignored,
          followSymlinks: false,
          changeFilter: policy.changeFilter,
        });
        this.fileWatcher.start();
        return;
      }
      const discoveryAdapter = await createWatcherDiscoveryAdapter(workspacePath);
      const changeFilter: WatcherChangeFilter = {
        applyBatch: async (changes) => {
          const result = await discoveryAdapter.applyBatch(changes);
          return { eligibleChanges: [...result.eligibleChanges] };
        },
      };

      console.error(
        `[watcher] Discovery manifest seeded with ${discoveryAdapter.getManifest().file_count} eligible files ` +
          `(${discoveryAdapter.chokidarIgnored.length} hard-excluded directory patterns)`
      );

      if (this.isShuttingDown) {
        // Server was torn down while the initial manifest scan was in
        // flight; skip starting a watcher no one will stop.
        return;
      }

      this.fileWatcher = new FileWatcher(
        workspacePath,
        { onBatch },
        {
          debounceMs: options?.watchDebounceMs ?? 500,
          ignored: discoveryAdapter.chokidarIgnored,
          changeFilter,
        }
      );
      this.fileWatcher.start();
    } catch (error) {
      this.releaseWatchedPolicy?.();
      this.releaseWatchedPolicy = undefined;
      console.error('[watcher] Failed to initialize canonical discovery adapter, watcher disabled:', error);
    }
  }

  private setupHandlers(): void {
    const rootsManager = this.rootsManager;
    const attached = attachMcpHandlers(this.server, this.serviceClient, {
      wrapOperation: (operation, fn) => runWithStdioRequestContext(operation, fn),
      wrapToolCall: (fn) => runWithStdioRequestContext('tools/call', fn),
      readResource: {
        workspaceRoot: this.workspacePath,
        serviceClient: this.serviceClient,
        // The handlers are attached before root negotiation, and a client may
        // narrow its roots later. Resolve them at resource policy evaluation.
        get allowedRoots() { return rootsManager.getAllowedRootsForPolicy(); },
      },
    });
    this.runtimeToolCount = attached.toolCount;
  }

  whenStdioIndexScopeReady(start: () => void): void {
    this.rootsManager.whenIndexScopeReady(() => { if (!this.isShuttingDown) start(); });
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);

    console.error('='.repeat(60));
    console.error(`Context Engine MCP Server v${MCP_SERVER_VERSION}`);
    console.error('='.repeat(60));
    console.error(`Workspace: ${this.workspacePath}`);
    console.error('Transport: stdio');
    console.error(`Watcher: ${this.enableWatcher ? 'enabled' : 'disabled'}`);
    console.error('');
    console.error(`Available tools (${this.runtimeToolCount} total):`);
    console.error('  Core Context:');
    console.error('    - index_workspace, codebase_retrieval, semantic_search');
    console.error('    - get_file, get_context_for_prompt, enhance_prompt');
    console.error('  Index Management:');
    console.error('    - index_status, reindex_workspace, clear_index, tool_manifest');
    console.error('  Memory (v1.4.1):');
    console.error('    - add_memory, list_memories');
    console.error('  Planning (v1.4.0):');
    console.error('    - create_plan, refine_plan, visualize_plan');
    console.error('    - save_plan, load_plan, list_plans, delete_plan');
    console.error('    - request_approval, respond_approval');
    console.error('    - start_step, complete_step, fail_step, view_progress');
    console.error('    - view_history, compare_plan_versions, rollback_plan');
    console.error('  Code Review (v1.5.0):');
    console.error('    - review_changes, review_git_diff, review_diff, review_auto, check_invariants, run_static_analysis');
    console.error('  Reactive Review (v1.6.0):');
    console.error('    - reactive_review_pr, get_review_status');
    console.error('    - pause_review, resume_review, get_review_telemetry');
    console.error('    - scrub_secrets, validate_content');
    console.error('');
    console.error('Server ready. Waiting for requests...');
    console.error('='.repeat(60));
  }

  async indexWorkspace(): Promise<void> {
    await this.serviceClient.indexWorkspace();
  }

  /**
   * Get the workspace path
   */
  getWorkspacePath(): string {
    return this.workspacePath;
  }

  /**
   * Get the service client instance.
   * Used by HTTP server to share the same service client.
   */
  getServiceClient(): ContextServiceClient {
    return this.serviceClient;
  }

  async shutdown(reason: string = 'shutdown'): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;

    console.error(`Shutting down MCP server (${reason})...`);

    try {
      // A watched refresh validates its scope at commit. Do not retire that
      // scope while the final batch is still building the replacement.
      try {
        await this.fileWatcher?.stop();
      } finally {
        this.serviceClient.clearCache();
      }
      await this.server.close();
      console.error('Server shutdown complete');
    } finally {
      this.releaseWatchedPolicy?.();
      this.releaseWatchedPolicy = undefined;
      this.isShuttingDown = false;
    }
  }
}
