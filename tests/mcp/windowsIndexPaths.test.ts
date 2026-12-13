import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// On POSIX, emulate only the Windows separator in the indexing client.
// File reads stay native and use real temporary fixtures. Windows CI uses
// the unmocked native module and both forms of the same pathname.
if (process.platform !== 'win32') {
  jest.unstable_mockModule('path', () => ({ ...path, default: path, sep: '\\' }));
}
const { FEATURE_FLAGS } = await import('../../src/config/features.js');
const { ContextServiceClient } = await import('../../src/mcp/serviceClient.js');
const { JsonIndexStateStore, hashIndexStateContent } = await import('../../src/mcp/indexStateStore.js');

describe('Windows index path identity', () => {
  const tmp = fs.realpathSync(os.tmpdir());
  const flags = { ...FEATURE_FLAGS };
  const env = { CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1' };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  const native = 'src\\entry.ts';
  const slash = 'src/entry.ts';
  let root: string;
  let client: InstanceType<typeof ContextServiceClient>;
  let store: InstanceType<typeof JsonIndexStateStore>;

  beforeEach(async () => {
    Object.assign(process.env, env);
    FEATURE_FLAGS.index_state_store = true;
    root = fs.mkdtempSync(path.join(tmp, 'ce-win-keys-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, slash), 'export const count = 1;\n');
    fs.writeFileSync(path.join(root, 'keep.ts'), 'export const keep = 1;\n');
    client = new ContextServiceClient(root);
    store = new JsonIndexStateStore(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(FEATURE_FLAGS, flags);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-win-keys-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('publishes a single slash key when a full scan discovers a native path', async () => {
    if (process.platform !== 'win32') {
      jest.spyOn(client as any, 'discoverWorkspaceFiles').mockResolvedValueOnce(['keep.ts', native]);
    }
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(Object.keys(store.load().files).sort()).toEqual(['keep.ts', slash]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('updates and removes a native entry from a prior build using slash events', async () => {
    const state = store.load();
    state.files[native] = state.files[slash] ?? state.files[native];
    delete state.files[slash];
    store.save(state, { throwOnError: true });
    const changed = 'export const count = 2;\n';
    fs.writeFileSync(path.join(root, slash), changed);
    await client.applyWorkspaceChanges([{ type: 'change', path: slash }]);
    const files = store.load().files;
    expect(Object.keys(files).sort()).toEqual(['keep.ts', slash]);
    expect(files[slash].hash).toBe(hashIndexStateContent(changed));
    expect(client.getIndexStatus().isStale).toBe(false);
    fs.unlinkSync(path.join(root, slash));
    await client.applyWorkspaceChanges([{ type: 'unlink', path: native }]);
    expect(Object.keys(store.load().files)).toEqual(['keep.ts']);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it.each([slash, native])('counts only the newest alias (%s) on restart without rewriting state', async newest => {
    const state = store.load();
    const current = { ...(state.files[slash] ?? state.files[native]), indexed_at: '2000-12-31T20:00:00Z' };
    const older = newest === slash ? native : slash;
    state.files = {
      'keep.ts': state.files['keep.ts'],
      [newest]: current,
      [older]: { hash: 'a'.repeat(64), indexed_at: '2001-01-01T00:00:00+08:00' },
    };
    store.save(state, { throwOnError: true });
    const revision = store.revision();
    const save = jest.spyOn(JsonIndexStateStore.prototype, 'save');
    const restarted = new ContextServiceClient(root);
    expect(restarted.getIndexStatus()).toMatchObject({ fileCount: 2, isStale: false });
    expect(store.revision()).toBe(revision);
    expect(save).not.toHaveBeenCalled();
    await restarted.indexFiles(['keep.ts']);
    const files = store.load().files;
    expect(Object.keys(files).sort()).toEqual(['keep.ts', slash]);
    expect(files[slash]).toEqual(current);
  });

  it('accepts the old native metadata hash only while the file metadata still matches', async () => {
    const file = path.join(root, slash);
    fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
    const { size, mtimeMs } = fs.statSync(file);
    const oldSummary = (client as any).buildLargeFileMetadataSummary(native, size, mtimeMs);
    const state = store.load();
    delete state.files[slash];
    state.files[native] = { hash: hashIndexStateContent(oldSummary), indexed_at: state.updated_at };
    store.save(state, { throwOnError: true });
    const revision = store.revision();
    expect(client.getIndexStatus().isStale).toBe(false);
    expect(store.revision()).toBe(revision);
    await client.indexFiles(['keep.ts']);
    expect(client.getIndexStatus().isStale).toBe(false);
    fs.appendFileSync(file, 'y');
    expect(client.getIndexStatus().staleCauses).toContain('content_changed');
    expect((await client.indexWorkspace({ force: true })).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });

  it('collapses aliases before reading, including for metadata-only files', async () => {
    fs.writeFileSync(path.join(root, slash), 'x'.repeat(1024 * 1024 + 1));
    const result = await client.indexFiles([native, slash]);
    expect(result.indexed).toBe(1);
    expect(result.fileOutcomes?.metadata_only).toBe(1);
    expect(Object.keys(store.load().files).sort()).toEqual(['keep.ts', slash]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });
});
