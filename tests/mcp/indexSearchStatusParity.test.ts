import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleReindexWorkspace } from '../../src/mcp/tools/lifecycle.js';
import { handleIndexStatus } from '../../src/mcp/tools/status.js';

describe('local index/search/status parity', () => {
  const previous = { ...FEATURE_FLAGS };
  const provider = process.env.CE_RETRIEVAL_PROVIDER;
  const offline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  const tmp = fs.realpathSync(os.tmpdir());
  let workspace: string;
  let client: ContextServiceClient;

  const write = (name: string, body: string) => fs.writeFileSync(path.join(workspace, name), body);
  const source = 'export const lighthouseMarker = 1;\n';

  beforeEach(() => {
    process.env.CE_RETRIEVAL_PROVIDER = 'local_native';
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false,
      retrieval_lancedb_v1: false,
    });
    workspace = fs.mkdtempSync(path.join(tmp, 'ce-parity-'));
    write('ordinary.ts', source);
    client = new ContextServiceClient(workspace);
  });

  afterEach(() => {
    Object.assign(FEATURE_FLAGS, previous);
    if (provider === undefined) delete process.env.CE_RETRIEVAL_PROVIDER;
    else process.env.CE_RETRIEVAL_PROVIDER = provider;
    if (offline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = offline;
    if (workspace && path.dirname(fs.realpathSync(workspace)) === tmp &&
        path.basename(workspace).startsWith('ce-parity-')) {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('agrees across rebuild, sync and index_status with skipped binary and empty text', async () => {
    write('placeholder.ts', '');
    write('opaque.ts', '\0' + source);
    const rebuilt = JSON.parse(await handleReindexWorkspace({}, client));
    const sync = client.getIndexStatus();
    const mcp = (await handleIndexStatus({}, client)).structuredContent!.status;
    expect(rebuilt).toMatchObject({ indexed: 2, skipped: 1, errors: [] });
    expect({ rebuild: rebuilt.is_stale, sync: sync.isStale, mcp: mcp.isStale })
      .toEqual({ rebuild: false, sync: false, mcp: false });
    expect(sync.indexedGenerationFingerprint).toEqual(expect.any(String));
    for (const status of [sync, mcp]) {
      expect(status.fileCount).toBe(2);
      expect(status.staleCauses ?? []).toEqual([]);
      expect(status.indexedGenerationFingerprint).toBe(sync.indexedGenerationFingerprint);
      expect(status.currentGenerationFingerprint).toBe(sync.indexedGenerationFingerprint);
    }
  });

  it('returns the ordinary match but not a skipped binary carrying the same marker', async () => {
    write('opaque.ts', '\0' + source);
    expect(await client.indexWorkspace()).toMatchObject({
      indexed: 1, skipped: 1, skipReasons: { binary_file: 1 }, errors: [],
    });
    const hits = await client.localKeywordSearch('lighthouseMarker', 5, { bypassCache: true });
    expect(hits.map(hit => hit.path)).toEqual(['ordinary.ts']);
  });

  it('compares large text by the indexed metadata and notices a size change', async () => {
    write('large.ts', '// ' + 'x'.repeat(1024 * 1024));
    expect(await client.indexWorkspace()).toMatchObject({
      indexed: 2, fileOutcomes: { metadata_only: 1 }, errors: [],
    });
    const before = [client.getIndexStatus()];
    expect(before.map(status => status.staleCauses ?? [])).toEqual([[]]);
    for (const status of before) {
      expect(status.isStale).toBe(false);
      expect(status.currentGenerationFingerprint).toBe(status.indexedGenerationFingerprint);
    }
    fs.appendFileSync(path.join(workspace, 'large.ts'), '!');
    for (const status of [client.getIndexStatus()]) {
      expect(status.isStale).toBe(true);
      expect(status.staleCauses).toEqual(['generation_changed', 'content_changed']);
    }
  });

  it('reports genuine additions, same-size edits and deletions, clearing each after reindex', async () => {
    expect((await client.indexWorkspace()).errors).toEqual([]);
    const added = path.join(workspace, 'new.ts');
    const check = async (cause: string) => {
      for (const status of [client.getIndexStatus()]) {
        expect(status.isStale).toBe(true);
        expect(status.staleCauses).toEqual(['generation_changed', cause]);
        expect(status.currentGenerationFingerprint).not.toBe(status.indexedGenerationFingerprint);
      }
      expect((await client.indexWorkspace()).errors).toEqual([]);
      expect(client.getIndexStatus().isStale).toBe(false);
    };
    write('new.ts', 'export const value = 1;\n');
    await check('files_added');
    const original = fs.statSync(added);
    write('new.ts', 'export const value = 2;\n');
    fs.utimesSync(added, original.atime, original.mtime);
    await check('content_changed');
    fs.unlinkSync(added);
    await check('files_deleted');
  });
});
