import type { GraphStoreSnapshot } from '../graph/persistentGraphStore.js';

type GraphProofState = Pick<GraphStoreSnapshot, 'graph_status' | 'payload_loaded' | 'degraded_reason' |
  'manifest_generation_fingerprint' | 'upgrade_mode'> & { verified_index_generation?: string };

/**
 * Opaque cache/check key, not a declaration that the canonical manifest is
 * complete. A migrated in-memory graph can represent an authorized subset
 * of canonical discovery. Only its independently verified index-domain proof
 * can bind that subset to the retrieval service's currently observed corpus.
 */
export function definitionGraphProof(snapshot: GraphProofState, current: string | null | undefined,
  indexed: string | null | undefined): string | undefined {
  if (!current || current !== indexed || snapshot.graph_status !== 'ready' || !snapshot.payload_loaded ||
      snapshot.degraded_reason) return;
  if (snapshot.upgrade_mode === 'verified_in_memory') {
    if (snapshot.verified_index_generation !== current) return;
    return 'index-projection:' + current;
  }
  if (snapshot.manifest_generation_fingerprint) return 'canonical-manifest:' + snapshot.manifest_generation_fingerprint;
  return;
}
