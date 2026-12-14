import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_METADATA_FILE_NAME } from '../../src/internal/graph/persistentGraphStore.js';
import { ServiceClientGraphAccess } from '../../src/mcp/serviceClientGraphAccess.js';

describe('graph access during first hydration', () => {
  const tmp = fs.realpathSync(os.tmpdir());
  let root: string;
  let access: ServiceClientGraphAccess;
  const source = 'export function initial() { return 1; }\n';
  const files = { 'initial.ts': { hash: 'first' } };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(tmp, 'ce-graph-load-'));
    fs.writeFileSync(path.join(root, 'initial.ts'), source);
    fs.writeFileSync(path.join(root, '.context-engine-index-state.json'), JSON.stringify({ files }));
    access = new ServiceClientGraphAccess({ workspacePath: root });
    await access.refresh({ indexedFiles: files });
    expect(access.peekCachedSnapshot().snapshot?.graph_status).toBe('ready');
    access.clearCache();
  });

  afterEach(() => {
    access?.clearCache();
    if (root && path.dirname(fs.realpathSync(root)) === tmp && path.basename(root).startsWith('ce-graph-load-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('shares the first read instead of reporting a temporarily unavailable graph', async () => {
    const [first, second] = await Promise.all([access.getNavigationSnapshot(), access.getNavigationSnapshot()]);
    expect(first.fallbackReason).toBeNull();
    expect(second).toEqual(first);
    expect(second.payload).not.toBe(first.payload);
  });

  it('does not skip a clear while the first reader is validating persisted files', async () => {
    const metadata = path.join(root, GRAPH_METADATA_FILE_NAME);
    const graph = path.join(root, GRAPH_ARTIFACT_DIRECTORY_NAME);
    expect(fs.existsSync(metadata) && fs.existsSync(graph)).toBe(true);
    await Promise.all([access.getNavigationSnapshot(), access.clearArtifacts()]);
    expect(fs.existsSync(metadata)).toBe(false);
    expect(fs.existsSync(graph)).toBe(false);
    expect(access.peekCachedSnapshot()).toEqual({ loadAttempted: false, snapshot: null });
    expect((await access.getNavigationSnapshot()).payload).toBeNull();
    await access.refresh({ indexedFiles: files });
    expect((await access.getNavigationSnapshot()).payload?.files.map(f => f.path)).toEqual(['initial.ts']);
  });

  it('does not restore a cache invalidated during hydration', async () => {
    const pending = access.getNavigationSnapshot();
    access.clearCache();
    expect((await pending).payload).toBeNull();
    expect(access.peekCachedSnapshot()).toEqual({ loadAttempted: false, snapshot: null });
    expect((await access.getNavigationSnapshot()).payload?.files.map(f => f.path)).toEqual(['initial.ts']);
  });

  it('does not silently skip a refresh during a cold read of a stale generation', async () => {
    fs.writeFileSync(path.join(root, 'new.ts'), 'export function second() { return 2; }\n');
    const indexedFiles = { ...files, 'new.ts': { hash: 'second' } };
    fs.writeFileSync(path.join(root, '.context-engine-index-state.json'), JSON.stringify({ files: indexedFiles }));
    await Promise.all([access.getNavigationSnapshot(), access.refresh({ indexedFiles })]);
    access.clearCache();
    const result = await access.getNavigationSnapshot();
    expect(result.payload?.files.map(f => f.path).sort()).toEqual(['initial.ts', 'new.ts']);
  });
});
