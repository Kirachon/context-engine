import * as fs from 'fs';

export interface LocalNativeIndexLifecycleFinalizeOptions {
  indexedAtIso: string;
  fileCount: number;
  status: 'idle' | 'error';
  lastError?: string;
  writeStateMarker: (indexedAtIso: string) => void;
  writeFingerprint: () => void;
  updateIndexStatus: (partial: {
    status: 'idle' | 'error';
    lastIndexed?: string;
    fileCount: number;
    lastError?: string;
  }) => void;
  clearCache: () => void;
  refreshGraphStore: (
    options?: { indexedFiles?: Record<string, { hash: string; indexed_at?: string }> }
  ) => Promise<void>;
  graphIndexedFiles?: Record<string, { hash: string; indexed_at?: string }>;
  shouldRefreshGraph?: boolean;
}

export async function finalizeLocalNativeIndexLifecycle(
  options: LocalNativeIndexLifecycleFinalizeOptions
): Promise<void> {
  options.writeStateMarker(options.indexedAtIso);
  options.writeFingerprint();
  options.updateIndexStatus({
    status: options.status,
    lastIndexed: options.status === 'idle' ? options.indexedAtIso : undefined,
    fileCount: options.fileCount,
    lastError: options.lastError,
  });
  options.clearCache();
  if (options.shouldRefreshGraph !== false) {
    await options.refreshGraphStore({ indexedFiles: options.graphIndexedFiles });
  }
}

export interface ClearLocalNativeIndexLifecycleOptions {
  fingerprintPath: string;
  stateStorePaths: string[];
  stateFilePaths: string[];
  clearCache: () => void;
  resetIgnorePatterns: () => void;
  clearGraphArtifacts: () => Promise<void>;
  updateIndexStatus: (partial: {
    status: 'idle';
    lastIndexed: null;
    fileCount: number;
    lastError: undefined;
  }) => void;
  logInfo?: (message: string) => void;
  logError?: (message: string, error: unknown) => void;
}

export async function clearLocalNativeIndexLifecycle(
  options: ClearLocalNativeIndexLifecycleOptions
): Promise<void> {
  let incomplete = false;
  const remove = (targetPath: string, label: string): void => {
    try {
      // Preserve the old set of removable files (including ignoring a
      // dangling link), but don't mistake permission errors for absence.
      if (!fs.statSync(targetPath, { throwIfNoEntry: false })) return;
      fs.unlinkSync(targetPath);
      options.logInfo?.(`Deleted ${label}.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      incomplete = true;
      // Avoid printing paths embedded in native filesystem errors.
      options.logError?.(`Failed to delete ${label}:`, (error as NodeJS.ErrnoException).code ?? 'unknown');
    }
  };

  remove(options.fingerprintPath, 'index fingerprint file');
  for (const target of options.stateStorePaths) remove(target, 'index state store file');
  for (const target of new Set(options.stateFilePaths)) remove(target, 'retrieval state marker file');

  options.clearCache();
  options.resetIgnorePatterns();
  await options.clearGraphArtifacts();
  if (incomplete) throw new Error('Could not remove every saved index file.');
  options.updateIndexStatus({
    status: 'idle',
    lastIndexed: null,
    fileCount: 0,
    lastError: undefined,
  });
}
