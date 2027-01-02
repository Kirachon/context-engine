import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { featureEnabled } from '../config/features.js';
import { withIndexPublicationGuard, type IndexPublicationLease } from './indexPublicationGuard.js';
import { getPreferredWorkspacePath, getReadableWorkspacePath } from '../runtime/compatPaths.js';

const INDEX_STATE_FILE_NAME = '.context-engine-index-state.json';
const LEGACY_INDEX_STATE_FILE_NAME = '.augment-index-state.json';
/** Old workspace state/cache and plan artifacts are still private source boundaries.
 * Keep the compatibility names here instead of introducing legacy branding into security policy. */
export const LEGACY_PROTECTED_ARTIFACT_BASENAMES = Object.freeze({
  planStore: '.augment-plans',
  cachePattern: '.augment-*cache*.json',
  indexPattern: '.augment-*index*',
});
const DEFAULT_INDEX_STATE_VERSION = 1;
const DEFAULT_SCHEMA_VERSION = 2;
const LEGACY_SCHEMA_VERSION = 1;
const DEFAULT_PROVIDER_ID = 'local_native';
const EPOCH_ISO = new Date(0).toISOString();

export function buildIndexStateWorkspaceFingerprint(workspacePath: string): string {
  const normalizedWorkspacePath = path.resolve(workspacePath).replace(/\\/g, '/');
  return crypto.createHash('sha256').update(normalizedWorkspacePath).digest('hex').slice(0, 16);
}

export function normalizeIndexStateHashInput(contents: string): string {
  return contents.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function hashIndexStateContent(contents: string): string {
  const input = featureEnabled('hash_normalize_eol') ? normalizeIndexStateHashInput(contents) : contents;
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Digest the exact currently readable artifact, including compatibility paths. */
export function readIndexFileRevision(filePath: string): string | null {
  try { return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface IndexStateFileEntry {
  hash: string;
  indexed_at: string;
}

export interface IndexStateFile {
  version: number;
  schema_version: number;
  provider_id: string;
  updated_at: string;
  workspace_fingerprint?: string;
  feature_flags_snapshot?: string;
  /**
   * R4 — generation fingerprint over the indexed `{path, hash}` set at last
   * successful index. Compared against the live corpus independently of mtimes.
   */
  generation_fingerprint?: string;
  files: Record<string, IndexStateFileEntry>;
}

export interface IndexStateLoadMetadata {
  warnings: string[];
  unsupported_schema_version?: number;
}

export interface IndexStateLoadResult {
  state: IndexStateFile;
  metadata: IndexStateLoadMetadata;
  /** Digest of the exact bytes read for a guarded incremental update. */
  revision?: string | null;
}

type IndexStateSaveInput = Omit<
  IndexStateFile,
  'schema_version' | 'provider_id' | 'workspace_fingerprint' | 'feature_flags_snapshot' | 'generation_fingerprint'
> &
  Partial<
    Pick<
      IndexStateFile,
      'schema_version' | 'provider_id' | 'workspace_fingerprint' | 'feature_flags_snapshot' | 'generation_fingerprint'
    >
  >;

/** Stage next to the destination so publication is one same-volume rename. */
export function publishIndexFile(
  destination: string, payload: string, beforePublish?: () => void, stagingPath?: string
): void {
  const tmp = stagingPath ?? destination + '.' + crypto.randomUUID() + '.tmp';
  let owned = false;
  try {
    const fd = fs.openSync(tmp, 'wx');
    owned = true;
    try {
      fs.writeFileSync(fd, payload, 'utf-8');
      if (beforePublish) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    beforePublish?.();
    fs.renameSync(tmp, destination);
    owned = false;
  } finally {
    if (owned) {
      try { fs.unlinkSync(tmp); } catch { /* best-effort staging cleanup */ }
    }
  }
}

export class JsonIndexStateStore {
  private workspacePath: string;

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath;
  }

  private getPath(): string {
    return getPreferredWorkspacePath(this.workspacePath, {
      preferred: INDEX_STATE_FILE_NAME,
      legacy: LEGACY_INDEX_STATE_FILE_NAME,
    });
  }

  private getReadablePath(): string {
    return getReadableWorkspacePath(this.workspacePath, {
      preferred: INDEX_STATE_FILE_NAME,
      legacy: LEGACY_INDEX_STATE_FILE_NAME,
    });
  }

  private getDefaultState(): IndexStateFile {
    return {
      version: DEFAULT_INDEX_STATE_VERSION,
      schema_version: DEFAULT_SCHEMA_VERSION,
      provider_id: DEFAULT_PROVIDER_ID,
      updated_at: EPOCH_ISO,
      workspace_fingerprint: buildIndexStateWorkspaceFingerprint(this.workspacePath),
      files: {},
    };
  }

  load(): IndexStateFile {
    return this.loadWithMetadata().state;
  }

  loadWithMetadata(options?: { forUpdate?: boolean }): IndexStateLoadResult {
    const p = this.getReadablePath();
    if (!fs.existsSync(p)) {
      return {
        ...(options?.forUpdate ? { revision: null } : {}),
        state: this.getDefaultState(),
        metadata: { warnings: [] },
      };
    }
    try {
      const raw = fs.readFileSync(p, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<IndexStateFile>;
      // Reuse this read: a separate digest read could describe a different snapshot.
      const guard = options?.forUpdate
        ? { revision: crypto.createHash('sha256').update(raw).digest('hex') }
        : {};
      if (!parsed || typeof parsed !== 'object') {
        if (options?.forUpdate) throw new Error('Invalid index state');
        return {
          state: this.getDefaultState(),
          metadata: { warnings: [] },
        };
      }
      const parsedSchemaVersion =
        typeof parsed.schema_version === 'number' ? parsed.schema_version : LEGACY_SCHEMA_VERSION;
      if (parsedSchemaVersion > DEFAULT_SCHEMA_VERSION) {
        return {
          ...guard,
          state: this.getDefaultState(),
          metadata: {
            warnings: [
              `Unsupported index state schema_version=${parsedSchemaVersion}; resetting to empty default state.`,
            ],
            unsupported_schema_version: parsedSchemaVersion,
          },
        };
      }
      if (options?.forUpdate && (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files))) {
        throw new Error('Invalid index state files');
      }
      const files = (parsed.files && typeof parsed.files === 'object') ? (parsed.files as any) : {};
      return {
        ...guard,
        state: {
          version: typeof parsed.version === 'number' ? parsed.version : DEFAULT_INDEX_STATE_VERSION,
          schema_version: parsedSchemaVersion,
          provider_id:
            typeof parsed.provider_id === 'string' && parsed.provider_id.trim().length > 0
              ? parsed.provider_id
              : DEFAULT_PROVIDER_ID,
          updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : EPOCH_ISO,
          workspace_fingerprint:
            typeof parsed.workspace_fingerprint === 'string' && parsed.workspace_fingerprint.trim().length > 0
              ? parsed.workspace_fingerprint
              : buildIndexStateWorkspaceFingerprint(this.workspacePath),
          feature_flags_snapshot:
            typeof parsed.feature_flags_snapshot === 'string' && parsed.feature_flags_snapshot.trim().length > 0
              ? parsed.feature_flags_snapshot
              : undefined,
          generation_fingerprint:
            typeof parsed.generation_fingerprint === 'string' && parsed.generation_fingerprint.trim().length > 0
              ? parsed.generation_fingerprint
              : undefined,
          files,
        },
        metadata: { warnings: [] },
      };
    } catch {
      if (options?.forUpdate) {
        throw new Error('Cannot read the existing index state. Retry or run a full rebuild.');
      }
      return {
        state: this.getDefaultState(),
        metadata: { warnings: [] },
      };
    }
  }

  /** Exact persisted bytes used by optimistic rebuild/incremental publication. */
  revision(): string | null {
    return readIndexFileRevision(this.getReadablePath());
  }

  save(data: IndexStateSaveInput, options?: {
    throwOnError?: boolean;
    expectedRevision?: string | null;
    beforePublish?: () => void;
    publicationLease?: IndexPublicationLease;
  }): void {
    const p = this.getPath();
    const payload: IndexStateFile = {
      version: data.version ?? DEFAULT_INDEX_STATE_VERSION,
      schema_version: data.schema_version ?? DEFAULT_SCHEMA_VERSION,
      provider_id:
        typeof data.provider_id === 'string' && data.provider_id.trim().length > 0
          ? data.provider_id
          : DEFAULT_PROVIDER_ID,
      updated_at: data.updated_at ?? new Date().toISOString(),
      workspace_fingerprint: data.workspace_fingerprint ?? buildIndexStateWorkspaceFingerprint(this.workspacePath),
      feature_flags_snapshot:
        typeof data.feature_flags_snapshot === 'string' && data.feature_flags_snapshot.trim().length > 0
          ? data.feature_flags_snapshot
          : undefined,
      generation_fingerprint:
        typeof data.generation_fingerprint === 'string' && data.generation_fingerprint.trim().length > 0
          ? data.generation_fingerprint
          : undefined,
      files: data.files ?? {},
    };
    try {
      const guarded = options?.expectedRevision !== undefined || options?.beforePublish;
      const encoded = JSON.stringify(payload);
      // All cooperating state writers (including legacy-shaped save calls)
      // share the same guard through the actual rename, not just validation.
      withIndexPublicationGuard(this.workspacePath, (stage) => publishIndexFile(p, encoded, guarded ? () => {
        if (options?.expectedRevision !== undefined && this.revision() !== options.expectedRevision) {
          throw new Error('Index changed during the rebuild. The replacement was not published.');
        }
        options?.beforePublish?.();
      } : undefined, stage), options?.publicationLease);
    } catch (error) {
      if (options?.throwOnError) throw error;
    }
  }
}
