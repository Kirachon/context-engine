import type {
  RetrievalProviderCallbacks,
  RetrievalProviderId,
} from '../retrieval/providers/types.js';
import type { SearchResult } from './serviceClient.js';
import type {
  IndexResult,
  IndexStatus,
  RetrievalArtifactMetadataOptions,
  RetrievalArtifactObservability,
  RetrievalRuntimeMetadata,
} from './serviceClient.js';
import {
  buildRetrievalArtifactMetadata,
  buildRetrievalProviderCallbacks,
  buildRetrievalRuntimeMetadata,
  keywordFallbackOptions,
  runProviderSemanticRuntime,
  type ServiceClientRetrievalSearchOptions,
  type ServiceClientSemanticRuntimeBindings,
} from './serviceClientRetrievalRuntime.js';

export interface ServiceClientRetrievalAccessOptions extends ServiceClientSemanticRuntimeBindings {
  retrievalProviderId: RetrievalProviderId;
  workspacePath: string;
  getIndexFingerprint: () => string;
  indexWorkspaceLocalNativeFallback: () => Promise<IndexResult>;
  indexFilesLocalNativeFallback: (filePaths: string[]) => Promise<IndexResult>;
  clearIndexWithProviderRuntime: (options?: { localNative?: boolean }) => Promise<void>;
  getIndexStatus: () => Promise<IndexStatus>;
}

export class ServiceClientRetrievalAccess {
  constructor(private readonly options: ServiceClientRetrievalAccessOptions) {}

  getRuntimeMetadata(): RetrievalRuntimeMetadata {
    return buildRetrievalRuntimeMetadata(this.options.retrievalProviderId) as RetrievalRuntimeMetadata;
  }

  getArtifactMetadata(
    options?: RetrievalArtifactMetadataOptions
  ): RetrievalArtifactObservability {
    return buildRetrievalArtifactMetadata({
      retrievalProviderId: this.options.retrievalProviderId,
      workspacePath: this.options.workspacePath,
      indexFingerprint: this.options.getIndexFingerprint(),
      fallbackDomain: options?.fallbackDomain,
      fallbackReason: options?.fallbackReason,
    }) as unknown as RetrievalArtifactObservability;
  }

  createProviderCallbacks(): RetrievalProviderCallbacks {
    return buildRetrievalProviderCallbacks({
      getRetrievalProviderId: () => this.options.retrievalProviderId,
      searchWithProviderRuntime: (query, topK, runtimeOptions) =>
        this.searchWithProviderRuntime(query, topK, runtimeOptions),
      indexWorkspaceLocalNativeFallback: () => this.options.indexWorkspaceLocalNativeFallback(),
      indexFilesLocalNativeFallback: (filePaths) => this.options.indexFilesLocalNativeFallback(filePaths),
      clearIndexWithProviderRuntime: (runtimeOptions) => this.options.clearIndexWithProviderRuntime(runtimeOptions),
      getIndexStatus: async () => this.options.getIndexStatus(),
    });
  }

  async searchWithProviderRuntime(
    query: string,
    topK: number,
    options?: ServiceClientRetrievalSearchOptions
  ): Promise<SearchResult[]> {
    const offlineFlag = process.env.CONTEXT_ENGINE_OFFLINE_ONLY?.toLowerCase();
    if (offlineFlag === '1' || offlineFlag === 'true' || offlineFlag === 'yes' || offlineFlag === 'on') {
      // Offline CI must exercise the local-native index directly. The semantic
      // wrapper is allowed to call searchAndAsk for online local-native flows,
      // but that path is intentionally blocked when offline mode is enforced.
      return this.options.keywordFallbackSearch(query, topK, keywordFallbackOptions(options));
    }

    return runProviderSemanticRuntime(query, topK, options, this.options);
  }
}
