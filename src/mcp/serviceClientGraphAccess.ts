import * as fs from 'fs';
import type { UpgradeReadPolicy } from '../internal/graph/legacyGraphUpgrade.js';
import * as path from 'path';
import { formatRequestLogPrefix } from '../telemetry/requestContext.js';
import {
  createWorkspacePersistentGraphStore,
  GRAPH_ARTIFACT_DIRECTORY_NAME,
  GRAPH_METADATA_FILE_NAME,
  GRAPH_PAYLOAD_FILE_NAME,
  type GraphDegradedReason,
  type GraphPayloadFile,
  type GraphRefreshOptions,
  type GraphStoreSnapshot,
  type WorkspacePersistentGraphStore,
} from '../internal/graph/persistentGraphStore.js';

export interface ServiceClientGraphNavigationSnapshot {
  payload: GraphPayloadFile | null;
  snapshot: GraphStoreSnapshot | null;
  fallbackReason: GraphDegradedReason | 'graph_missing' | null;
  /** Recheck only a volatile projection before publishing an awaited answer. */
  isCurrent?: () => boolean;
}

export interface ServiceClientGraphAccessOptions {
  workspacePath: string;
  debugSearch?: boolean;
  upgradeReadPolicy?: UpgradeReadPolicy;
  captureUpgradeScope?: () => () => boolean;
  logWarning?: (message: string) => void;
}

function formatScopedLog(message: string): string {
  return `${formatRequestLogPrefix()} ${message}`;
}

type FileSignature = {
  exists: boolean;
  mtimeMs: number;
  size: number;
};

type SharedGraphStoreEntry = {
  store: WorkspacePersistentGraphStore;
  signatures: Record<string, FileSignature>;
  cachedAt: number;
};

const SHARED_GRAPH_STORE_CACHE_TTL_MS = 30_000;
const sharedGraphStoreCache = new Map<string, SharedGraphStoreEntry>();

function readFileSignature(filePath: string): FileSignature {
  try {
    const stats = fs.statSync(filePath);
    return { exists: true, mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
}

function getGraphArtifactPaths(workspacePath: string, indexStatePath: string): string[] {
  return [
    path.join(workspacePath, GRAPH_METADATA_FILE_NAME),
    path.join(workspacePath, GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_PAYLOAD_FILE_NAME),
    indexStatePath,
  ];
}

function readGraphArtifactSignatures(paths: string[]): Record<string, FileSignature> {
  return Object.fromEntries(paths.map((filePath) => [filePath, readFileSignature(filePath)]));
}

function signaturesMatch(
  expected: Record<string, FileSignature>,
  actual: Record<string, FileSignature>
): boolean {
  return Object.keys(expected).every((filePath) => {
    const before = expected[filePath];
    const after = actual[filePath];
    return before?.exists === after?.exists
      && before?.mtimeMs === after?.mtimeMs
      && before?.size === after?.size;
  });
}

function clearSharedGraphStoreCache(workspacePath: string): void {
  sharedGraphStoreCache.delete(path.resolve(workspacePath));
}

export class ServiceClientGraphAccess {
  private graphStore: WorkspacePersistentGraphStore | null = null;
  private graphStoreLoad: Promise<WorkspacePersistentGraphStore | null> | null = null;
  private cacheGeneration = 0;
  private volatileScope?: () => boolean;
  private retryVolatile?: { scope: () => boolean; evidence: () => boolean };
  private observedIndex?: string | false;
  private observationEpoch = 0;
  private legacyBlockedByObservation = false;

  /** Only an actual complete index-status scan can establish or revoke this
   * binding. Ordinary cache/clock probes cannot manufacture evidence. */
  observeIndexGeneration(indexed: string | null | undefined, current: string | null | undefined,
    evidenceLost = false): void {
    // Absence of a probe is not rejection. An actual failed probe, however,
    // must not leave a stale client-local proof marked ready.
    if (!evidenceLost && (!indexed || !current)) return;
    const next = !evidenceLost && indexed && current && indexed === current ? current : false;
    if (this.observedIndex === next) return;
    if (this.observedIndex !== undefined || next === false) this.observationEpoch++;
    this.observedIndex = next;
    if (this.legacyBlockedByObservation ||
        (this.volatileScope && this.graphStore?.getSnapshot().verified_index_generation !== next)) this.clearCache();
  }

  constructor(private readonly options: ServiceClientGraphAccessOptions) {}

  clearCache(): void {
    this.legacyBlockedByObservation = false;
    this.volatileScope = undefined;
    this.retryVolatile = undefined;
    clearSharedGraphStoreCache(this.options.workspacePath);
    this.graphStore = null;
    this.graphStoreLoad = null;
    this.cacheGeneration += 1;
  }

  private checkVolatileScope(): void {
    if (this.retryVolatile) {
      // A revoked snapshot must never resurrect. If the exact old files
      // return, discard the old store and prove a fresh projection instead.
      if (!this.retryVolatile.scope() || this.retryVolatile.evidence()) this.clearCache();
      return;
    }
    if (!this.volatileScope) return;
    if (!this.volatileScope()) {
      this.clearCache();
      return;
    }
    if (this.graphStore?.checkVolatileEvidence?.() === false) {
      const evidence = this.graphStore.getVolatileArtifactProof?.();
      if (evidence && !evidence()) this.retryVolatile = {scope:this.volatileScope,evidence};
      else this.clearCache();
    }
  }

  /** R6: sync peek for composite health without forcing hydrate. */
  peekCachedSnapshot(): {
    loadAttempted: boolean;
    snapshot: GraphStoreSnapshot | null;
  } {
    this.checkVolatileScope();
    return {
      loadAttempted: this.graphStoreLoad !== null,
      snapshot: this.graphStore?.getSnapshot() ?? null,
    };
  }

  // Never force hydration or clone a complete graph for the optional fast rescue.
  peekUniqueExactDefinition(symbol: string, getIndexedFiles: () => Record<string, { hash: string }> | null) {
    this.checkVolatileScope();
    return this.graphStore?.getUniqueExactDefinition(symbol, getIndexedFiles) ?? null;
  }

  peekExactRawHashProof(manifestGeneration: string) {
    this.checkVolatileScope();
    const store = this.graphStore;
    const generation = this.cacheGeneration;
    const proof = store?.getExactRawHashProof(manifestGeneration);
    return proof ? (relativePath: string) => store === this.graphStore && generation === this.cacheGeneration
      ? proof(relativePath) : undefined : null;
  }

  getStore(): Promise<WorkspacePersistentGraphStore | null> {
    // A cold read is not an unavailable store. Readers, refresh and clear
    // must all wait for this same validation instead of skipping work.
    this.checkVolatileScope();
    this.graphStoreLoad ??= this.loadStore(this.cacheGeneration);
    return this.graphStoreLoad;
  }

  private async loadStore(generation: number): Promise<WorkspacePersistentGraphStore | null> {
    const workspacePath = path.resolve(this.options.workspacePath);
    const indexStatePath = path.join(workspacePath, '.context-engine-index-state.json');
    const artifactPaths = getGraphArtifactPaths(workspacePath, indexStatePath);
    const currentSignatures = readGraphArtifactSignatures(artifactPaths);
    const shared = sharedGraphStoreCache.get(workspacePath);
    if (
      shared
      && (Date.now() - shared.cachedAt) <= SHARED_GRAPH_STORE_CACHE_TTL_MS
      && signaturesMatch(shared.signatures, currentSignatures)
    ) {
      this.graphStore = shared.store;
      return this.graphStore;
    }
    sharedGraphStoreCache.delete(workspacePath);

    try {
      const store = createWorkspacePersistentGraphStore({
        workspacePath,
        indexStatePath,
      });
      // Cold-start hydration (C2a, canonical-manifest-bound via C2b):
      // validate persisted artifacts against workspace/schema/corpus/
      // artifact fingerprints, including the current canonical discovery
      // manifest generation, before first navigation. Any missing or
      // mismatched canonical state leaves the store explicitly degraded
      // instead of rewriting artifacts. A verified known legacy projection
      // may be reconstructed from authorized bytes in memory only.
      try {
        const currentScope = this.options.captureUpgradeScope?.() ?? (() => true);
        const epoch = this.observationEpoch;
        await store.hydrate(indexGeneration => {
          if (this.observedIndex === false || epoch !== this.observationEpoch ||
              (indexGeneration && this.observedIndex && this.observedIndex !== indexGeneration)) {
            this.legacyBlockedByObservation = true;
            throw new Error('Current index does not match the projected graph.');
          }
          if (generation !== this.cacheGeneration || !currentScope()) throw new Error('Graph upgrade scope changed.');
        }, this.options.upgradeReadPolicy);
        if (store.getSnapshot().upgrade_mode && generation === this.cacheGeneration) this.volatileScope = currentScope;
      } catch (hydrateError) {
        if (this.options.debugSearch) {
          console.error('[graphStore] Cold-start hydration failed; remaining degraded:', hydrateError);
        }
      }
      // An explicit cache reset during hydration invalidates this result.
      if (generation !== this.cacheGeneration) return null;
      this.graphStore = store;
      // Volatile projections belong to this client and its verified roots;
      // do not put them (or a root-specific refusal) in the shared disk cache.
      if (!store.getSnapshot().upgrade_mode && store.getSnapshot().graph_status === 'ready') sharedGraphStoreCache.set(workspacePath, {
        store,
        signatures: readGraphArtifactSignatures(artifactPaths),
        cachedAt: Date.now(),
      });
      return this.graphStore;
    } catch (error) {
      if (this.options.debugSearch) {
        console.error('[graphStore] Graph store unavailable, continuing without graph artifacts:', error);
      }
      return null;
    }
  }

  async refresh(options?: Pick<GraphRefreshOptions, 'indexedFiles'>): Promise<void> {
    const generation = this.cacheGeneration;
    const indexedFiles = options?.indexedFiles;
    if (!this.graphStoreLoad && indexedFiles !== undefined) {
      // An indexed refresh validates the canonical manifest and persisted
      // graph itself. Readers and clears must await that result, not an
      // intermediate hydration of the previous generation.
      this.graphStoreLoad = Promise.resolve().then(() => this.refreshStore(generation, indexedFiles));
      await this.graphStoreLoad;
      return;
    }

    // Reader-first and marker-only paths retain their normal hydration.
    const store = await this.getStore();
    if (store) await this.refreshStore(generation, indexedFiles, store);
  }

  private async refreshStore(
    generation: number, indexedFiles: GraphRefreshOptions['indexedFiles'], existing?: WorkspacePersistentGraphStore
  ): Promise<WorkspacePersistentGraphStore | null> {
    if (generation !== this.cacheGeneration) return null;
    let store = existing ?? null;
    try {
      if (!store) {
        // A writer's explicit scope (including {}) may differ from the disk
        // sidecar. Do not borrow or share another reader's mutable store.
        clearSharedGraphStoreCache(this.options.workspacePath);
        store = createWorkspacePersistentGraphStore({ workspacePath: this.options.workspacePath });
      }
      await store.refresh({
        indexedFiles,
        beforeApply: () => {
          if (generation !== this.cacheGeneration) throw new Error('Graph cache was reset.');
        },
      });
      if (generation !== this.cacheGeneration) return null;
      this.graphStore = store;
      this.volatileScope = undefined;
      this.retryVolatile = undefined;
      return store;
    } catch (error) {
      if (generation !== this.cacheGeneration) return null;
      this.options.logWarning?.(
        formatScopedLog(
          `[ContextServiceClient] Graph artifact refresh failed; non-graph retrieval will continue. ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      );
      this.clearCache();
      // A failed first refresh leaves a new, empty store. Let an already
      // queued clear remove old artifacts, without caching a failed load or
      // returning an older store's payload to readers.
      return existing ? null : store;
    }
  }

  async getNavigationSnapshot(): Promise<ServiceClientGraphNavigationSnapshot> {
    const graphStore = await this.getStore();
    if (!graphStore) {
      return {
        payload: null,
        snapshot: null,
        fallbackReason: 'graph_unavailable',
      };
    }

    const snapshot = graphStore.getSnapshot();
    const payload = graphStore.getGraph();
    if (!payload) {
      const latest = graphStore.getSnapshot();
      return {
        payload: null,
        snapshot: latest,
        fallbackReason: latest.degraded_reason ?? 'graph_missing',
      };
    }

    const generation = this.cacheGeneration;
    const lease = graphStore.getVolatileArtifactProof?.();
    return {
      payload,
      snapshot,
      fallbackReason: null,
      ...(snapshot.upgrade_mode ? {
        isCurrent: () => generation === this.cacheGeneration && this.graphStore === graphStore &&
          !!lease && graphStore.getVolatileArtifactProof?.() === lease &&
          graphStore.checkVolatileEvidence?.() === true
      } : {}),
    };
  }

  async clearArtifacts(): Promise<void> {
    try {
      const graphStore = await this.getStore();
      if (!graphStore) throw new Error('Graph cleanup could not be verified.');
      await graphStore.clear();
    } finally {
      this.clearCache();
    }
  }
}
