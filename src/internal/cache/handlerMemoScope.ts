import type { ContextServiceClient } from '../../mcp/serviceClient.js';

// Handler memos live in a process-wide cache. Give each client its own
// generation without retaining clients or putting root paths in memo keys.
const scopes = new WeakMap<ContextServiceClient, {
  id: number;
  roots: readonly string[] | undefined;
  enforced: boolean;
}>();
let nextId = 0;

export function handlerMemoScope(client: ContextServiceClient): number {
  const manager = client.getRootsManager?.();
  // RootsManager replaces its readonly array on listChanged. Track that
  // snapshot even between two reads of the same client, and distinguish
  // unrestricted from an enforced empty list (deny all).
  const roots = manager?.getAllowedRoots();
  const enforced = manager?.isEnforcementActive() ?? false;
  const current = scopes.get(client);
  if (current && current.roots === roots && current.enforced === enforced) return current.id;

  const id = ++nextId;
  scopes.set(client, { id, roots, enforced });
  return id;
}

export function invalidateHandlerMemos(client: ContextServiceClient): void {
  scopes.delete(client);
}
