import { featureEnabled } from '../../config/features.js';
import { envInt, envString } from '../../config/env.js';
import { strictLocalEmbeddingsRequested, inspectVerifiedLocalModel, LOCAL_MODEL_MANIFEST_ENV, type VerifiedLocalModelDescriptor } from './localEmbeddingModel.js';
import { buildLocalEmbeddingPipeline, retainLocalEmbeddingWorker } from './localEmbeddingWorker.js';
import { incCounter } from '../../metrics/metrics.js';
import { createHashEmbeddingProvider, type EmbeddingProvider } from './embeddingProvider.js';
import {
  clearSharedTransformersPipelineCacheForTests,
  DEFAULT_TRANSFORMER_VECTOR_DIMENSION,
  defaultLoadTransformersModule,
  getSharedFeatureExtractionPipeline,
  normalizeEmbeddingRows,
  normalizeTransformerModelId,
  type TransformersLoader,
  type TransformersModule,
} from './transformersShared.js';

export interface EmbeddingRuntime extends EmbeddingProvider {
  modelId: string;
  vectorDimension: number;
  prepareForSearch?: () => Promise<void>;
  /** A failed strict local model must not overwrite persisted vector artifacts
   * with differently sized hash fallback vectors. */
  canUsePersistentDenseIndex?: () => boolean;
  isAvailable?: () => boolean;
}

export interface EmbeddingRuntimeSelection {
  id: string;
  modelId: string;
  vectorDimension: number;
}

export interface EmbeddingRuntimeDowngrade {
  reason: string;
  since: string | null;
}

export interface EmbeddingRuntimeStatus {
  state: 'uninitialized' | 'healthy' | 'degraded';
  configured: EmbeddingRuntimeSelection;
  active: EmbeddingRuntimeSelection;
  fallback: EmbeddingRuntimeSelection;
  loadFailures: number;
  lastFailure?: string;
  lastFailureAt?: string;
  nextRetryAt?: string;
  hashFallbackActive: boolean;
  downgrade: EmbeddingRuntimeDowngrade | null;
}

export interface ConfiguredEmbeddingRuntimeOptions {
  preferTransformers?: boolean;
  transformerModelId?: string;
  transformerVectorDimension?: number;
  localModelPath?: string;
  localModelManifestPath?: string;
  loadTransformersModule?: () => Promise<TransformersModule>;
  fallbackRuntime?: EmbeddingRuntime;
}

const DEFAULT_HASH_VECTOR_DIMENSION = 128;
const DEFAULT_TRANSFORMER_RUNTIME_ID_PREFIX = 'transformers';
const TRANSFORMER_LOAD_RETRY_DELAY_MS = 60_000;
const TRANSFORMER_MODEL_ID_ENV_VAR = 'CE_RETRIEVAL_TRANSFORMER_MODEL_ID';
const TRANSFORMER_VECTOR_DIMENSION_ENV_VAR = 'CE_RETRIEVAL_TRANSFORMER_VECTOR_DIMENSION';
const TRANSFORMER_LOCAL_MODEL_PATH_ENV_VAR = 'CE_RETRIEVAL_TRANSFORMER_LOCAL_MODEL_PATH';
const TRANSFORMER_RUNTIME_PROBE_INPUT = 'context-engine embedding probe';

const configuredRuntimeCache = new Map<string, EmbeddingRuntime>();
let customConfiguredRuntimeCache = new WeakMap<TransformersLoader, Map<string, EmbeddingRuntime>>();
const configuredRuntimeStatus = new Map<string, EmbeddingRuntimeStatus>();
let customConfiguredRuntimeStatus = new WeakMap<TransformersLoader, Map<string, EmbeddingRuntimeStatus>>();
let lastObservedRuntimeStatus:
  | {
      cacheKey: string;
      loadTransformersModule?: TransformersLoader;
    }
  | null = null;

function normalizeVectorDimension(dimensions: number): number {
  return Math.max(16, Math.min(1024, Math.floor(dimensions)));
}

function createEmbeddingRuntimeFromProvider(provider: EmbeddingProvider, modelId: string, vectorDimension: number): EmbeddingRuntime {
  return {
    ...provider,
    modelId,
    vectorDimension,
  };
}

function resolveTransformerEmbeddingSettingsFromEnv(): Required<
  Pick<ConfiguredEmbeddingRuntimeOptions, 'transformerModelId' | 'transformerVectorDimension'>
> & {
  localModelPath?: string;
} {
  const transformerModelId = normalizeTransformerModelId(envString(TRANSFORMER_MODEL_ID_ENV_VAR));
  const transformerVectorDimension = normalizeVectorDimension(
    envInt(
      TRANSFORMER_VECTOR_DIMENSION_ENV_VAR,
      DEFAULT_TRANSFORMER_VECTOR_DIMENSION,
      { min: 16, max: 1024 }
    )
  );
  const localModelPath = envString(TRANSFORMER_LOCAL_MODEL_PATH_ENV_VAR);
  return {
    transformerModelId,
    transformerVectorDimension,
    localModelPath,
  };
}

type ResolvedEmbeddingOptions = Required<Pick<ConfiguredEmbeddingRuntimeOptions,
  'preferTransformers' | 'transformerModelId' | 'transformerVectorDimension'>> & {
    fallbackRuntime: EmbeddingRuntime;
    localModelPath?: string;
    localModelManifestPath?: string;
    loadTransformersModule?: TransformersLoader;
    strictLocal: boolean;
    localModel?: VerifiedLocalModelDescriptor;
    runtimeId: string;
  };

function resolveConfiguredEmbeddingRuntimeOptions(options: ConfiguredEmbeddingRuntimeOptions = {}): ResolvedEmbeddingOptions {
  const settings = resolveTransformerEmbeddingSettingsFromEnv();
  const preferTransformers = options.preferTransformers ?? featureEnabled('retrieval_transformer_embeddings_v1');
  const transformerModelId = normalizeTransformerModelId(options.transformerModelId ?? settings.transformerModelId);
  const transformerVectorDimension = normalizeVectorDimension(options.transformerVectorDimension ?? settings.transformerVectorDimension);
  const localModelPath = options.localModelPath ?? settings.localModelPath;
  const localModelManifestPath = options.localModelManifestPath ?? envString(LOCAL_MODEL_MANIFEST_ENV);
  const strictLocal = preferTransformers && strictLocalEmbeddingsRequested(localModelPath, localModelManifestPath);
  let localModel: VerifiedLocalModelDescriptor | undefined;
  if (strictLocal) {
    try {
      localModel = inspectVerifiedLocalModel({
        modelPath: localModelPath, manifestPath: localModelManifestPath,
        modelId: transformerModelId, dimension: transformerVectorDimension,
      });
    } catch { /* Invalid/missing assets fail to the non-persisting local fallback below. */ }
  }
  const runtimeId = `${DEFAULT_TRANSFORMER_RUNTIME_ID_PREFIX}:${transformerModelId}` +
    (strictLocal ? (localModel ? ':local-sha256=' + localModel.fingerprint : ':local-unverified') : '');
  return {
    preferTransformers, transformerModelId, transformerVectorDimension, localModelPath, localModelManifestPath,
    strictLocal, localModel, runtimeId, loadTransformersModule: options.loadTransformersModule,
    fallbackRuntime: options.fallbackRuntime ?? createHashEmbeddingRuntime(),
  };
}

/** The vector-search observation is invalid if local proof changes, even if a
 * different file still advertises the same logical model ID. */
export function describeEmbeddingRuntimeConfigurationIdentity(): string {
  const options = resolveConfiguredEmbeddingRuntimeOptions();
  return buildConfiguredRuntimeCacheKey(options);
}

function createRuntimeSelection(id: string, modelId: string, vectorDimension: number): EmbeddingRuntimeSelection {
  return { id, modelId, vectorDimension };
}

function cloneRuntimeSelection(selection: EmbeddingRuntimeSelection): EmbeddingRuntimeSelection {
  return createRuntimeSelection(selection.id, selection.modelId, selection.vectorDimension);
}

function validateNormalizedEmbeddingRows(
  rows: number[][],
  expectedDimension: number,
  modelId: string
): number[][] {
  if (rows.length === 0) {
    throw new Error(`Transformer model "${modelId}" returned no embedding rows.`);
  }

  for (const row of rows) {
    if (row.length !== expectedDimension) {
      throw new Error(
        `Transformer model "${modelId}" returned embedding dimension ${row.length}, but runtime is configured for ${expectedDimension}. `
        + `Set ${TRANSFORMER_VECTOR_DIMENSION_ENV_VAR} or transformerVectorDimension to match the selected model.`
      );
    }
    if (row.some((value) => !Number.isFinite(value))) {
      throw new Error(`Transformer model "${modelId}" returned a non-finite embedding value.`);
    }
  }

  return rows;
}

function selectionFromRuntime(runtime: Pick<EmbeddingRuntime, 'id' | 'modelId' | 'vectorDimension'>): EmbeddingRuntimeSelection {
  return createRuntimeSelection(runtime.id, runtime.modelId, runtime.vectorDimension);
}

function isHashRuntimeId(id: string): boolean {
  return id.startsWith('hash-');
}

function computeHashFallbackActive(status: Pick<EmbeddingRuntimeStatus, 'active' | 'configured'>): boolean {
  return isHashRuntimeId(status.active.id) && !isHashRuntimeId(status.configured.id);
}

function computeDowngrade(
  status: Pick<EmbeddingRuntimeStatus, 'state' | 'active' | 'configured' | 'loadFailures' | 'lastFailureAt'>
): EmbeddingRuntimeDowngrade | null {
  if (status.active.id !== status.configured.id) {
    return {
      reason: `active runtime "${status.active.id}" differs from configured "${status.configured.id}"`,
      since: status.lastFailureAt ?? null,
    };
  }
  if (status.loadFailures > 0 && status.state !== 'healthy') {
    return {
      reason: `embedding runtime unavailable after ${status.loadFailures} load failure(s)`,
      since: status.lastFailureAt ?? null,
    };
  }
  return null;
}

function cloneRuntimeStatus(status: EmbeddingRuntimeStatus): EmbeddingRuntimeStatus {
  const base = {
    state: status.state,
    configured: cloneRuntimeSelection(status.configured),
    active: cloneRuntimeSelection(status.active),
    fallback: cloneRuntimeSelection(status.fallback),
    loadFailures: status.loadFailures,
    lastFailure: status.lastFailure,
    lastFailureAt: status.lastFailureAt,
    nextRetryAt: status.nextRetryAt,
  };
  return {
    ...base,
    hashFallbackActive: computeHashFallbackActive(base),
    downgrade: computeDowngrade(base),
  };
}

function ensureRuntimeStatus(
  cacheKey: string,
  configured: EmbeddingRuntimeSelection,
  fallback: EmbeddingRuntimeSelection,
  loadTransformersModule?: TransformersLoader
): EmbeddingRuntimeStatus {
  const store = getRuntimeStatusStore(loadTransformersModule);
  const existing = store.get(cacheKey);
  if (existing) {
    return existing;
  }

  const created: EmbeddingRuntimeStatus = {
    state: 'uninitialized',
    configured: cloneRuntimeSelection(configured),
    active: cloneRuntimeSelection(configured),
    fallback: cloneRuntimeSelection(fallback),
    loadFailures: 0,
    hashFallbackActive: false,
    downgrade: null,
  };
  store.set(cacheKey, created);
  return created;
}

function createTransformerFallbackRuntime(fallbackRuntime: EmbeddingRuntime): EmbeddingRuntime {
  return {
    id: fallbackRuntime.id,
    modelId: fallbackRuntime.modelId,
    vectorDimension: fallbackRuntime.vectorDimension,
    embedQuery: fallbackRuntime.embedQuery,
    embedDocuments: fallbackRuntime.embedDocuments,
  };
}

function buildConfiguredRuntimeCacheKey(options: ResolvedEmbeddingOptions): string {
  const fallback = options.fallbackRuntime;
  return JSON.stringify([
    options.preferTransformers ? 'transformers' : 'fallback',
    options.runtimeId, options.transformerVectorDimension,
    options.strictLocal, options.localModelPath ?? '', options.localModelManifestPath ?? '',
    options.localModel?.cacheIdentity ?? '',
    fallback.id, fallback.modelId, fallback.vectorDimension,
  ]);
}

function getRuntimeCache(loadTransformersModule?: TransformersLoader): Map<string, EmbeddingRuntime> {
  if (!loadTransformersModule) {
    return configuredRuntimeCache;
  }

  const existing = customConfiguredRuntimeCache.get(loadTransformersModule);
  if (existing) {
    return existing;
  }

  const created = new Map<string, EmbeddingRuntime>();
  customConfiguredRuntimeCache.set(loadTransformersModule, created);
  return created;
}

function getRuntimeStatusStore(loadTransformersModule?: TransformersLoader): Map<string, EmbeddingRuntimeStatus> {
  if (!loadTransformersModule) {
    return configuredRuntimeStatus;
  }

  const existing = customConfiguredRuntimeStatus.get(loadTransformersModule);
  if (existing) {
    return existing;
  }

  const created = new Map<string, EmbeddingRuntimeStatus>();
  customConfiguredRuntimeStatus.set(loadTransformersModule, created);
  return created;
}

function markRuntimeStatusObserved(cacheKey: string, loadTransformersModule?: TransformersLoader): void {
  lastObservedRuntimeStatus = {
    cacheKey,
    loadTransformersModule,
  };
}

async function buildTransformersEmbeddingRuntime(options: ResolvedEmbeddingOptions): Promise<EmbeddingRuntime> {
  const { transformerModelId: modelId, transformerVectorDimension: vectorDimension } = options;
  // Fail before importing the ML library if offline proof is missing.
  // Custom loading hooks do not override the strict offline boundary.
  if (options.strictLocal && !options.localModel) {
    throw new Error('Verified local embedding bundle required; configure local model directory and pinned manifest.');
  }
  const extractor = options.strictLocal
    ? await buildLocalEmbeddingPipeline(options.localModel!)
    : await getSharedFeatureExtractionPipeline({
        modelId, loadTransformersModule: options.loadTransformersModule ?? defaultLoadTransformersModule,
      });
  const extractNormalizedVectors = async (input: string | string[]): Promise<number[][]> => {
    try {
      return validateNormalizedEmbeddingRows(normalizeEmbeddingRows(await extractor(input, {
        pooling: 'mean', normalize: true,
      })), vectorDimension, modelId);
    } catch (error) {
      if (options.strictLocal) (extractor as import('./localEmbeddingWorker.js').LocalEmbeddingPipeline).dispose();
      throw error;
    }
  };
  await extractNormalizedVectors(TRANSFORMER_RUNTIME_PROBE_INPUT);

  const runtime = createEmbeddingRuntimeFromProvider(
    {
      id: options.runtimeId,
      async embedQuery(query: string): Promise<number[]> {
        const vectors = await extractNormalizedVectors(query);
        return vectors[0] ?? [];
      },
      async embedDocuments(documents: string[]): Promise<number[][]> {
        if (documents.length === 0) {
          return [];
        }
        return extractNormalizedVectors(documents);
      },
    },
    modelId,
    vectorDimension
  );
  if (options.strictLocal) {
    runtime.isAvailable = (extractor as import('./localEmbeddingWorker.js').LocalEmbeddingPipeline).isAvailable;
  }
  return runtime;
}

function createLazyTransformerRuntime(
  fallbackRuntime: EmbeddingRuntime,
  options: ResolvedEmbeddingOptions & { cacheKey: string }
): EmbeddingRuntime {
  const configuredSelection = createRuntimeSelection(
    options.runtimeId, options.transformerModelId, options.transformerVectorDimension
  );
  const fallbackSelection = selectionFromRuntime(fallbackRuntime);
  const runtimeStatus = ensureRuntimeStatus(
    options.cacheKey,
    configuredSelection,
    fallbackSelection,
    options.loadTransformersModule
  );
  let resolvedRuntime: EmbeddingRuntime | null = null;
  let resolutionPromise: Promise<EmbeddingRuntime> | null = null;
  let nextRetryAtMs = runtimeStatus.nextRetryAt ? Math.max(0, Date.parse(runtimeStatus.nextRetryAt)) : 0;

  const getVisibleSelection = (): EmbeddingRuntimeSelection => {
    if (resolvedRuntime) {
      return selectionFromRuntime(resolvedRuntime);
    }
    if (runtimeStatus.state === 'degraded') {
      return fallbackSelection;
    }
    return configuredSelection;
  };

  const resolveRuntime = async (): Promise<EmbeddingRuntime> => {
    if (resolvedRuntime?.isAvailable?.() === false) resolvedRuntime = null;
    if (resolvedRuntime) {
      markRuntimeStatusObserved(options.cacheKey, options.loadTransformersModule);
      return resolvedRuntime;
    }

    if (runtimeStatus.state === 'degraded' && nextRetryAtMs > Date.now()) {
      markRuntimeStatusObserved(options.cacheKey, options.loadTransformersModule);
      return fallbackRuntime;
    }

    if (!resolutionPromise) {
      resolutionPromise = (async () => {
        try {
          const runtime = await buildTransformersEmbeddingRuntime(options);
          resolvedRuntime = runtime;
          nextRetryAtMs = 0;
          runtimeStatus.state = 'healthy';
          runtimeStatus.active = selectionFromRuntime(runtime);
          delete runtimeStatus.lastFailure;
          delete runtimeStatus.lastFailureAt;
          delete runtimeStatus.nextRetryAt;
          markRuntimeStatusObserved(options.cacheKey, options.loadTransformersModule);
          return runtime;
        } catch (error) {
          const message = options.strictLocal
            ? (options.localModel ? 'Verified local embedding model could not be loaded.' : 'Verified local embedding bundle required.')
            : error instanceof Error ? error.message : String(error);
          const failureAt = new Date().toISOString();
          nextRetryAtMs = Date.now() + TRANSFORMER_LOAD_RETRY_DELAY_MS;
          runtimeStatus.state = 'degraded';
          runtimeStatus.active = cloneRuntimeSelection(fallbackSelection);
          runtimeStatus.loadFailures += 1;
          runtimeStatus.lastFailure = message;
          runtimeStatus.lastFailureAt = failureAt;
          runtimeStatus.nextRetryAt = new Date(nextRetryAtMs).toISOString();
          incCounter(
            'context_engine_embedding_transformer_load_failures_total',
            {
              fallback_runtime: fallbackSelection.id,
              model_id: options.transformerModelId,
            },
            1,
            'Total transformer embedding runtime load failures.'
          );
          console.warn(
            `[embeddingRuntime] Falling back to "${fallbackSelection.id}" after transformer load failure for "${options.transformerModelId}": ${message}. Retrying after ${runtimeStatus.nextRetryAt}.`
          );
          markRuntimeStatusObserved(options.cacheKey, options.loadTransformersModule);
          return fallbackRuntime;
        } finally {
          resolutionPromise = null;
        }
      })();
    }

    return resolutionPromise;
  };

  return {
    get id(): string {
      return getVisibleSelection().id;
    },
    get modelId(): string {
      return getVisibleSelection().modelId;
    },
    get vectorDimension(): number {
      return getVisibleSelection().vectorDimension;
    },
    async prepareForSearch(): Promise<void> {
      await resolveRuntime();
    },
    canUsePersistentDenseIndex(): boolean {
      return !options.strictLocal || (resolvedRuntime !== null && resolvedRuntime.isAvailable?.() !== false);
    },
    async embedQuery(query: string): Promise<number[]> {
      const runtime = await resolveRuntime();
      return runtime.embedQuery(query);
    },
    async embedDocuments(documents: string[]): Promise<number[][]> {
      const runtime = await resolveRuntime();
      return runtime.embedDocuments(documents);
    },
  };
}

export function createHashEmbeddingRuntime(dimensions: number = DEFAULT_HASH_VECTOR_DIMENSION): EmbeddingRuntime {
  const vectorDimension = normalizeVectorDimension(dimensions);
  const provider = createHashEmbeddingProvider(vectorDimension);
  return createEmbeddingRuntimeFromProvider(provider, provider.id, vectorDimension);
}

export function clearConfiguredEmbeddingRuntimeCacheForTests(): void {
  retainLocalEmbeddingWorker();
  configuredRuntimeCache.clear();
  customConfiguredRuntimeCache = new WeakMap<TransformersLoader, Map<string, EmbeddingRuntime>>();
  configuredRuntimeStatus.clear();
  customConfiguredRuntimeStatus = new WeakMap<TransformersLoader, Map<string, EmbeddingRuntimeStatus>>();
  lastObservedRuntimeStatus = null;
  clearSharedTransformersPipelineCacheForTests();
}

export function describeEmbeddingRuntimeSelection(useVectorBackend: boolean): EmbeddingRuntimeSelection {
  if (!useVectorBackend) {
    return createRuntimeSelection(
      `hash-${DEFAULT_HASH_VECTOR_DIMENSION}`,
      `hash-${DEFAULT_HASH_VECTOR_DIMENSION}`,
      DEFAULT_HASH_VECTOR_DIMENSION
    );
  }

  if (featureEnabled('retrieval_transformer_embeddings_v1')) {
    const settings = resolveConfiguredEmbeddingRuntimeOptions();
    return createRuntimeSelection(settings.runtimeId, settings.transformerModelId, settings.transformerVectorDimension);
  }

  return createRuntimeSelection('hash-32', 'hash-32', 32);
}

export function describeEmbeddingRuntimeStatus(
  useVectorBackend: boolean,
  options: Pick<ConfiguredEmbeddingRuntimeOptions, 'preferTransformers'> = {}
): EmbeddingRuntimeStatus | undefined {
  return describeConfiguredEmbeddingRuntimeStatus({
    preferTransformers: options.preferTransformers,
    fallbackRuntime: useVectorBackend ? createHashEmbeddingRuntime(32) : createHashEmbeddingRuntime(),
  });
}

export function describeConfiguredEmbeddingRuntimeStatus(
  options: ConfiguredEmbeddingRuntimeOptions = {}
): EmbeddingRuntimeStatus | undefined {
  const resolvedOptions = resolveConfiguredEmbeddingRuntimeOptions(options);
  const {
    preferTransformers,
    fallbackRuntime,
    transformerModelId,
    transformerVectorDimension,
    localModelPath,
    loadTransformersModule,
  } = resolvedOptions;
  if (!preferTransformers) {
    return undefined;
  }
  const cacheKey = buildConfiguredRuntimeCacheKey(resolvedOptions);

  const existing = getRuntimeStatusStore(loadTransformersModule).get(cacheKey);
  if (existing) {
    return cloneRuntimeStatus(existing);
  }

  const configuredSelection = createRuntimeSelection(
    resolvedOptions.runtimeId,
    transformerModelId,
    transformerVectorDimension
  );
  return {
    state: 'uninitialized',
    configured: cloneRuntimeSelection(configuredSelection),
    active: cloneRuntimeSelection(configuredSelection),
    fallback: selectionFromRuntime(fallbackRuntime),
    loadFailures: 0,
    hashFallbackActive: false,
    downgrade: null,
  };
}

export function describeLastEmbeddingRuntimeStatus(): EmbeddingRuntimeStatus | undefined {
  if (!lastObservedRuntimeStatus) {
    return undefined;
  }

  const status = getRuntimeStatusStore(lastObservedRuntimeStatus.loadTransformersModule).get(
    lastObservedRuntimeStatus.cacheKey
  );
  if (!status || status.state === 'uninitialized') {
    return undefined;
  }
  return cloneRuntimeStatus(status);
}

export function createConfiguredEmbeddingRuntime(
  options: ConfiguredEmbeddingRuntimeOptions = {}
): EmbeddingRuntime {
  const resolvedOptions = resolveConfiguredEmbeddingRuntimeOptions(options);
  retainLocalEmbeddingWorker(resolvedOptions.localModel?.cacheIdentity);
  const {
    preferTransformers,
    fallbackRuntime,
    transformerModelId,
    transformerVectorDimension,
    localModelPath,
    loadTransformersModule,
  } = resolvedOptions;

  if (!preferTransformers) {
    return createTransformerFallbackRuntime(fallbackRuntime);
  }

  const cacheKey = buildConfiguredRuntimeCacheKey(resolvedOptions);
  return createLazyTransformerRuntime(fallbackRuntime, { ...resolvedOptions, cacheKey });
}

export function getConfiguredEmbeddingRuntime(
  options: ConfiguredEmbeddingRuntimeOptions = {}
): EmbeddingRuntime {
  const resolvedOptions = resolveConfiguredEmbeddingRuntimeOptions(options);
  retainLocalEmbeddingWorker(resolvedOptions.localModel?.cacheIdentity);
  const {
    preferTransformers,
    transformerModelId,
    transformerVectorDimension,
    localModelPath,
    loadTransformersModule,
    fallbackRuntime,
  } = resolvedOptions;
  const cache = getRuntimeCache(loadTransformersModule);
  const cacheKey = buildConfiguredRuntimeCacheKey(resolvedOptions);

  const cachedRuntime = cache.get(cacheKey);
  if (cachedRuntime) {
    return cachedRuntime;
  }

  const runtime = preferTransformers
    ? createLazyTransformerRuntime(fallbackRuntime, { ...resolvedOptions, cacheKey })
    : createTransformerFallbackRuntime(fallbackRuntime);
  cache.set(cacheKey, runtime);
  return runtime;
}
