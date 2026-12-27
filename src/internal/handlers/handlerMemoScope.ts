import { randomUUID } from 'node:crypto';
import type { ContextServiceClient } from '../../mcp/serviceClient.js';
import { watchedScope } from '../discovery/watchedPolicy.js';

type MemoScope = {
  token: string;
  generation: string | undefined;
  manager: ReturnType<ContextServiceClient['getRootsManager']> | undefined;
  roots: readonly string[] | undefined;
  enforced: boolean;
  watch: string | undefined;
};

// Per-client identity prevents both cross-workspace and same-workspace,
// different-client memo replay. Keep array identity, not only root values:
// A -> B -> A must not resurrect an in-flight answer from B.
const scopes = new WeakMap<ContextServiceClient, MemoScope>();

export function resetHandlerMemoScope(client: ContextServiceClient): void {
  scopes.delete(client);
}

export function handlerMemoScope(client: ContextServiceClient): string | null {
  const generation = client.getHandlerMemoGeneration?.();
  if (generation === null) {
    resetHandlerMemoScope(client);
    return null;
  }
  const manager = client.getRootsManager?.();
  const roots = manager?.getAllowedRoots();
  const enforced = manager?.isEnforcementActive() ?? false;
  const watch = watchedScope(client);
  const previous = scopes.get(client);
  if (previous && previous.generation === generation && previous.manager === manager &&
      previous.roots === roots && previous.enforced === enforced && previous.watch === watch) {
    return previous.token;
  }
  const token = randomUUID();
  scopes.set(client, { token, generation, manager, roots, enforced, watch });
  return token;
}
