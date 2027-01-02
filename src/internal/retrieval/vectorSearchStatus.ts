import path from 'node:path';
import {
  describeEmbeddingRuntimeSelection,
  describeEmbeddingRuntimeConfigurationIdentity,
  describeEmbeddingRuntimeStatus,
  type EmbeddingRuntimeSelection,
  type EmbeddingRuntimeStatus,
} from './embeddingRuntime.js';

/**
 * A process-local receipt of actual vector searches, not a claim inferred from
 * feature flags, model construction, or a persisted LanceDB metadata file.
 * Keep observations workspace-, generation- and configuration-specific.
 */
type SearchOutcome = 'ready' | 'empty' | 'failed';
export interface VectorSearchStatus {
  state: 'disabled' | 'not_requested' | SearchOutcome;
  backend: 'hash' | 'transformer' | 'other' | null;
  successfulSearches: number;
}
interface Observation {
  generation: string | null;
  configuration: string;
  scope: string;
  state: SearchOutcome;
  runtimeId: string;
  successfulSearches: number;
}
const observations = new Map<string, Observation>();
const MAX_OBSERVED_WORKSPACES = 128;
const liveEpochs = new Map<string, object>();

function configurationKey(): string {
  const selection = describeEmbeddingRuntimeSelection(true);
  return JSON.stringify([
    selection.id, selection.modelId, selection.vectorDimension,
    describeEmbeddingRuntimeConfigurationIdentity(),
  ]);
}
function matchingObservation(workspace: string, generation: string | null, scope: string): Observation | undefined {
  const key = path.resolve(workspace);
  const observed = observations.get(key);
  if (observed?.generation === generation && observed.configuration === configurationKey() && observed.scope === scope) {
    return observed;
  }
  // Do not resurrect an observation if the configuration/scope/contents revert.
  observations.delete(key);
  return undefined;
}
export function forgetVectorSearchStatus(workspace: string): void {
  const key = path.resolve(workspace);
  observations.delete(key);
  liveEpochs.delete(key);
}

/** A request cannot publish a late success after clear/replacement or reconfiguration. */
export function captureVectorObservationGuard(workspace: string): () => boolean {
  const key = path.resolve(workspace);
  const epoch = liveEpochs.get(key) ?? {};
  liveEpochs.delete(key);
  liveEpochs.set(key, epoch);
  if (liveEpochs.size > MAX_OBSERVED_WORKSPACES) {
    const oldest = liveEpochs.keys().next().value;
    if (oldest !== undefined) liveEpochs.delete(oldest);
  }
  const configuration = configurationKey();
  return () => liveEpochs.get(key) === epoch && configuration === configurationKey();
}
export function recordVectorSearchOutcome(
  workspace: string,
  generation: string | null,
  runtime: EmbeddingRuntimeSelection,
  state: SearchOutcome,
  scope = 'workspace'
): void {
  const key = path.resolve(workspace);
  const previous = matchingObservation(workspace, generation, scope);
  observations.delete(key);
  observations.set(key, {
    generation,
    configuration: configurationKey(),
    scope,
    state,
    runtimeId: runtime.id,
    successfulSearches: (previous?.successfulSearches ?? 0) + (state === 'ready' ? 1 : 0),
  });
  if (observations.size > MAX_OBSERVED_WORKSPACES) {
    const oldest = observations.keys().next().value;
    if (oldest !== undefined) observations.delete(oldest);
  }
}
export function getVectorSearchStatus(
  workspace: string,
  generation: string | null,
  enabled: boolean,
  scope = 'workspace'
): VectorSearchStatus {
  if (!enabled) {
    forgetVectorSearchStatus(workspace);
    return { state: 'disabled', backend: null, successfulSearches: 0 };
  }
  const observation = matchingObservation(workspace, generation, scope);
  if (!observation) return { state: 'not_requested', backend: null, successfulSearches: 0 };
  // Do not mislabel deterministic hashed lexical features as learned embeddings.
  const backend = observation.runtimeId.startsWith('hash-') ? 'hash'
    : observation.runtimeId.startsWith('transformers:') ? 'transformer' : 'other';
  return { state: observation.state, backend, successfulSearches: observation.successfulSearches };
}

/**
 * Existing transformer descriptor is authoritative for model initialization /
 * fallback; intentional hash-only configuration needs an actual search receipt.
 */
export function describeVectorEmbeddingRuntime(
  search: VectorSearchStatus,
  enabled: boolean
): EmbeddingRuntimeStatus | undefined {
  if (!enabled) return undefined;
  const learned = describeEmbeddingRuntimeStatus(true);
  if (learned) return learned;
  const hash = describeEmbeddingRuntimeSelection(true);
  return {
    state: search.successfulSearches > 0 && search.backend === 'hash' ? 'healthy' : 'uninitialized',
    configured: hash,
    active: hash,
    fallback: hash,
    loadFailures: 0,
    hashFallbackActive: false,
    downgrade: null,
  };
}
