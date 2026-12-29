import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ContextServiceClient, IndexStatus } from '../../mcp/serviceClient.js';
import { handlerMemoScope } from './handlerMemoScope.js';

// Coalesce only callers already waiting BEFORE a live corpus proof starts.
// Never reuse a completed scan, even for one tick: a subsequent same-size edit
// must be detected. This proof covers the whole client workspace; query text,
// caller-specific include/exclude paths, results and cancellation aren't shared.
const pending = new WeakMap<ContextServiceClient, { scope: string; proof: Promise<IndexStatus> }>();

// Cold, remote, narrowed or unverified clients retain their synchronous path.
// A batched waiter validates its own access fence *at consumption*, after the
// await and immediately before retrieval. A root change while queued cannot
// grant the request a broader view, even if directory values go A -> B -> A.
export type ReadProof = IndexStatus | undefined | { pending: Promise<() => IndexStatus> };
export function localRetrievalStatus(client: ContextServiceClient): ReadProof {
  const provider = client.getActiveRetrievalProviderId?.();
  if (provider !== 'local_native' && provider !== 'local_native_v2') return;
  if (!client.getHandlerMemoGeneration?.()) return client.getIndexStatus();
  const scope = handlerMemoScope(client);
  const allowed = client.captureLookupAccessScope?.();
  if (!scope || !allowed?.()) return client.getIndexStatus();

  let batch = pending.get(client);
  if (!batch || batch.scope !== scope) {
    const proof = nextTurn().then(() => {
      if (pending.get(client)?.proof === proof) pending.delete(client);
      if (!allowed()) throw new Error('Workspace access changed before retrieval; retry the lookup.');
      return client.getIndexStatus();
    });
    pending.set(client, batch = { scope, proof });
  }
  return { pending: batch.proof.then(status => () => {
    if (!allowed()) throw new Error('Workspace access changed before retrieval; retry the lookup.');
    return status;
  }) };
}
