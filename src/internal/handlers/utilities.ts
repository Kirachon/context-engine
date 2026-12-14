import { featureEnabled } from '../../config/features.js';
import type { ContextServiceClient, IndexResult, IndexStatus } from '../../mcp/serviceClient.js';

export function internalIndexStatus(serviceClient: ContextServiceClient): IndexStatus {
  return serviceClient.getIndexStatus();
}

// Do the existing local corpus check before consulting cached answers. Reuse
// this snapshot for the response instead of walking the workspace twice.
export function localRetrievalStatus(client: ContextServiceClient): IndexStatus | undefined {
  if (!featureEnabled('index_state_store')) return;
  const provider = client.getActiveRetrievalProviderId?.();
  if (provider === 'local_native' || provider === 'local_native_v2') return internalIndexStatus(client);
}

export async function internalReadFile(
  serviceClient: ContextServiceClient,
  filePath: string
): Promise<string> {
  return serviceClient.getFile(filePath);
}

export async function internalIndexWorkspace(
  serviceClient: ContextServiceClient
): Promise<IndexResult> {
  return serviceClient.indexWorkspace();
}

export async function internalClearIndex(serviceClient: ContextServiceClient): Promise<void> {
  return serviceClient.clearIndex();
}
