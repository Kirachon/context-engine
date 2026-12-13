import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { JsonIndexStateStore } from '../../src/mcp/indexStateStore.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';

describe('local index eligibility boundaries', () => {
  const flags = { ...FEATURE_FLAGS };
  const tmp = fs.realpathSync(os.tmpdir());
  const offline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
  const provider = process.env.CE_RETRIEVAL_PROVIDER;
  const limit = 1024 * 1024;
  let root: string;
  let client: ContextServiceClient;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmp, 'ce-eligibility-'));
    process.env.CE_RETRIEVAL_PROVIDER = 'local_native';
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false,
    });
    client = new ContextServiceClient(root);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    if (provider === undefined) delete process.env.CE_RETRIEVAL_PROVIDER;
    else process.env.CE_RETRIEVAL_PROVIDER = provider;
    if (offline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = offline;
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-eligibility-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('includes exactly 1 MiB of text, hashes only large text metadata and skips large binary', async () => {
    const boundary = path.join(root, 'boundary.ts');
    fs.writeFileSync(boundary, 'const atBoundary = 1;\n'.padEnd(limit));
    fs.writeFileSync(path.join(root, 'large.ts'), 'const beyondBoundary = 1;\n'.padEnd(limit + 1));
    fs.writeFileSync(path.join(root, 'binary.ts'), Buffer.alloc(limit + 1));
    const result = await client.indexWorkspace();
    expect(result.fileOutcomes).toMatchObject({ full_content: 1, metadata_only: 1, binary_skip: 1 });
    const state = new JsonIndexStateStore(root).load();
    expect(Object.keys(state.files).sort()).toEqual(['boundary.ts', 'large.ts']);
    const log = jest.spyOn(console, 'error');
    for (const status of [client.getIndexStatus()]) {
      expect(status.isStale).toBe(false);
      expect(status.currentGenerationFingerprint).toBe(state.generation_fingerprint);
    }
    expect(log.mock.calls.flat().join(' ')).not.toMatch(/Skipping .*binary file|Indexing large file/);
    fs.appendFileSync(boundary, ' ');
    expect(client.getIndexStatus().staleCauses).toEqual(['generation_changed', 'content_changed']);
  });

  it('treats text-to-binary as removal and binary-to-text as addition without reusing the old result', async () => {
    const changing = path.join(root, 'changing.ts');
    fs.writeFileSync(path.join(root, 'keep.ts'), 'const keep = 1;');
    fs.writeFileSync(changing, 'const flipMarker = 2;');
    await client.indexWorkspace();
    expect(await client.localKeywordSearch('flipMarker')).toHaveLength(1);
    fs.writeFileSync(changing, '\0const flipMarker = 2;');
    for (const status of [client.getIndexStatus()]) {
      expect(status.staleCauses).toEqual(['generation_changed', 'files_deleted']);
      expect(status.fileCount).toBe(2);
    }
    expect(await client.localKeywordSearch('flipMarker')).toEqual([]);
    await client.indexWorkspace();
    expect(client.getIndexStatus().isStale).toBe(false);
    fs.writeFileSync(changing, 'const flipMarker = 3;');
    for (const status of [client.getIndexStatus()]) {
      expect(status.staleCauses).toEqual(['generation_changed', 'files_added']);
      expect(status.fileCount).toBe(1);
    }
    expect(await client.localKeywordSearch('flipMarker')).toHaveLength(1);
  });

  it('filters binary artifacts even in the second search pass', async () => {
    fs.writeFileSync(path.join(root, 'keep.ts'), 'const keep = 1;');
    fs.mkdirSync(path.join(root, 'artifacts'));
    const artifact = path.join(root, 'artifacts', 'report.ts');
    fs.writeFileSync(artifact, '\0secondPassMarker');
    await client.indexWorkspace();
    const search = () => client.localKeywordSearch('secondPassMarker', 5, { bypassCache: true });
    expect(await search()).toEqual([]);
    fs.writeFileSync(artifact, 'secondPassMarker');
    expect((await search()).map(hit => hit.path)).toEqual(['artifacts/report.ts']);
  });

  it('preserves anchored, nested and basename ignore rules across scans and clear', async () => {
    const write = (name: string) => {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), 'export const ignoreTest = 1;');
    };
    const indexed = () => Object.keys(new JsonIndexStateStore(root).load().files)
      .map(file => file.replace(/\\/g, '/')).filter(file => file.endsWith('.ts')).sort();
    const ignorePath = path.join(root, '.gitignore');
    fs.writeFileSync(ignorePath, '/*.root.ts\n*.omit.ts\nprivate/x?.ts\n**/temp/*.ts\n');
    for (const file of ['a.root.ts', 'src/a.root.ts', 'src/a.omit.ts', 'src/private/x1.ts',
      'src/temp/t.ts', 'src/item.generated.ts', 'src/keep.ts']) write(file);

    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(indexed()).toEqual(['src/a.root.ts', 'src/keep.ts']);
    write('src/b.omit.ts');
    expect(client.getIndexStatus().isStale).toBe(false);
    write('src/b.root.ts');
    expect(client.getIndexStatus().staleCauses).toContain('files_added');

    await client.clearIndex();
    fs.writeFileSync(ignorePath, '*.root.ts\nprivate/x?.ts\n**/temp/*.ts\n');
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(indexed()).toEqual(['src/a.omit.ts', 'src/b.omit.ts', 'src/keep.ts']);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('does not certify a fresh generation on an incomplete sync read', async () => {
    fs.writeFileSync(path.join(root, 'keep.ts'), 'const keep = 1;');
    await client.indexWorkspace();
    jest.spyOn(client as any, 'discoverWorkspaceFilesSync').mockReturnValue(['keep.ts', 'vanished.ts']);
    expect(client.getIndexStatus()).toMatchObject({ isStale: true, currentGenerationFingerprint: null });
  });
});
