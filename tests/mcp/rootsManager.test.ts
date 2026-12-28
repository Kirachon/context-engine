import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import {
  readPolicyEnforcedFileResource,
} from '../../src/mcp/resources/policyEnforcedReads.js';
import { evaluateContextResourcePolicy } from '../../src/security/contextPolicy.js';
import {
  RootsManager,
  parseFileRootUri,
  refreshRootsFromClient,
} from '../../src/mcp/roots/rootsManager.js';

function toFileUri(absolutePath: string): string {
  const normalized = path.resolve(absolutePath).replace(/\\/g, '/');
  return process.platform === 'win32'
    ? `file:///${normalized}`
    : `file://${normalized}`;
}

describe('RootsManager', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const tempDir of tempDirs.splice(0)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function createWorkspace(layout: Record<string, string>): string {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roots-manager-'));
    tempDirs.push(workspaceDir);

    for (const [relativePath, contents] of Object.entries(layout)) {
      const fullPath = path.join(workspaceDir, relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, contents, 'utf-8');
    }

    return workspaceDir;
  }

  it('keeps single-workspace compatibility when no roots are negotiated', () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const allowed = true;\n',
      'docs/readme.md': '# readme\n',
    });
    const manager = new RootsManager(workspaceDir);

    expect(manager.isRootsSupported()).toBe(false);
    expect(manager.isEnforcementActive()).toBe(false);
    expect(manager.getIndexingRoots()).toEqual([path.resolve(workspaceDir)]);
    expect(manager.isRelativePathAllowed('src/allowed.ts')).toBe(true);
    expect(manager.isRelativePathAllowed('docs/readme.md')).toBe(true);
  });

  it('waits for the handshake, then permits a no-roots client to start exactly once', () => {
    const manager = new RootsManager(createWorkspace({ 'a.ts': 'export const a = 1;' }));
    const start = jest.fn();
    manager.whenIndexScopeReady(start);
    expect(start).not.toHaveBeenCalled();
    manager.configureFromClientCapabilities({});
    manager.configureFromClientCapabilities({});
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('retries an interrupted local startup once (new roots already received: %p)', async (earlyReply) => {
    const root = createWorkspace({
      'one/a.ts': 'export const first = 1;',
      'two/b.ts': 'export const second = 2;',
    });
    const prevFlag = FEATURE_FLAGS.index_state_store;
    const previousOffline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    const previousProvider = process.env.CE_RETRIEVAL_PROVIDER;
    FEATURE_FLAGS.index_state_store = true;
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = 'false';
    process.env.CE_RETRIEVAL_PROVIDER = 'local_native';
    try {
      const manager = new RootsManager(root);
      const service = new ContextServiceClient(root);
      service.setRootsManager(manager);
      manager.configureFromClientCapabilities({ roots: { listChanged: true } });
      manager.updateRoots([{ uri: toFileUri(root) }]);
      const indexing = jest.spyOn(service, 'indexWorkspace');
      const internal = service as unknown as {
        readFileContentsAsync(file: string, signal?: AbortSignal): Promise<unknown>;
      };
      const read = internal.readFileContentsAsync.bind(service);
      let reading!: () => void, release!: () => void, retrying!: () => void;
      const entered = new Promise<void>(resolve => { reading = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      const retry = new Promise<void>(resolve => { retrying = resolve; });
      jest.spyOn(internal, 'readFileContentsAsync').mockImplementationOnce(async (...args) => {
        reading();
        await resume;
        return read(...args);
      });
      const start = () => service.startAutoIndexOnStartupIfNeeded({
        onRootsInterrupted: () => { retrying(); manager.whenIndexScopeReady(start); },
      });
      start();
      await entered;
      const generation = manager.beginRootsRefresh()!;
      const finishRefresh = () => manager.completeRootsRefresh(generation, [{ uri: toFileUri(path.join(root, 'two')) }]);
      if (earlyReply) finishRefresh();
      release();
      await retry;
      if (!earlyReply) {
        expect(indexing).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(root, '.context-engine-index-state.json'))).toBe(false);
        finishRefresh();
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(indexing).toHaveBeenCalledTimes(2);
      const result = await indexing.mock.results[1].value;
      expect(result).toMatchObject({ errors: [] });
      expect(service.getIndexStatus()).toMatchObject({ status: 'idle', fileCount: 1 });
      expect(Object.keys(JSON.parse(fs.readFileSync(path.join(root, '.context-engine-index-state.json'), 'utf8')).files))
        .toEqual(['two/b.ts']);
    } finally {
      FEATURE_FLAGS.index_state_store = prevFlag;
      if (previousOffline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
      else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = previousOffline;
      if (previousProvider === undefined) delete process.env.CE_RETRIEVAL_PROVIDER;
      else process.env.CE_RETRIEVAL_PROVIDER = previousProvider;
    }
  });

  it('ignores roots updates from unsupported clients', () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const allowed = true;\n',
    });
    const manager = new RootsManager(workspaceDir);
    manager.configureFromClientCapabilities({});

    const updateResult = manager.updateRoots([
      { uri: toFileUri(path.join(workspaceDir, 'src')) },
    ]);

    expect(updateResult.accepted).toBe(false);
    expect(updateResult.reason).toBe('unsupported');
    expect(manager.isEnforcementActive()).toBe(false);
    expect(manager.getAllowedRoots()).toEqual([]);
  });

  it('rejects roots outside the workspace boundary', () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const allowed = true;\n',
    });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roots-outside-'));
    tempDirs.push(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'outside.ts'), 'export const outside = true;\n', 'utf-8');

    const manager = new RootsManager(workspaceDir);
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });

    const updateResult = manager.updateRoots([
      { uri: toFileUri(path.join(workspaceDir, 'src')) },
      { uri: toFileUri(outsideDir) },
    ]);

    expect(updateResult.accepted).toBe(true);
    expect(updateResult.rejectedRoots).toHaveLength(1);
    expect(updateResult.rejectedRoots[0]?.reason).toBe('outside_workspace');
    expect(manager.getAllowedRoots()).toEqual([path.resolve(workspaceDir, 'src')]);
    expect(manager.isRelativePathAllowed('src/allowed.ts')).toBe(true);
    expect(manager.isRelativePathAllowed('../outside/outside.ts')).toBe(false);
  });

  it('checks the native filename under negotiated roots, not just its slash spelling', () => {
    const dir = createWorkspace({ 'src/allowed.ts': 'export const nested = true;\n' });
    const literal = 'src\\allowed.ts';
    if (path.sep === '/') fs.writeFileSync(path.join(dir, literal), 'export const literal = true;\n');
    const manager = new RootsManager(dir);
    manager.configureFromClientCapabilities({ roots: {} });
    manager.updateRoots([{ uri: toFileUri(path.join(dir, 'src')) }]);
    expect(manager.isRelativePathAllowed('src/allowed.ts')).toBe(true);
    expect(manager.isRelativePathAllowed(literal)).toBe(path.sep === '\\');
    expect(manager.filterAllowedRelativePaths([literal, 'src/allowed.ts'])).toEqual(
      path.sep === '\\' ? [literal, 'src/allowed.ts'] : ['src/allowed.ts']
    );
  });

  it('allows overlapping roots without dropping nested paths', () => {
    const workspaceDir = createWorkspace({
      'src/nested/deep.ts': 'export const deep = true;\n',
      'src/other.ts': 'export const other = true;\n',
    });
    const manager = new RootsManager(workspaceDir);
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });

    manager.updateRoots([
      { uri: toFileUri(path.join(workspaceDir, 'src')) },
      { uri: toFileUri(path.join(workspaceDir, 'src', 'nested')) },
    ]);

    expect(manager.getAllowedRoots()).toEqual([
      path.resolve(workspaceDir, 'src'),
      path.resolve(workspaceDir, 'src', 'nested'),
    ]);
    expect(manager.isRelativePathAllowed('src/nested/deep.ts')).toBe(true);
    expect(manager.isRelativePathAllowed('src/other.ts')).toBe(true);
  });

  it('blocks symlink escape outside negotiated roots', () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const allowed = true;\n',
    });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roots-escape-'));
    tempDirs.push(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'secret.ts'), 'export const secret = true;\n', 'utf-8');

    const linkPath = path.join(workspaceDir, 'src', 'escape-link.ts');
    fs.symlinkSync(path.join(outsideDir, 'secret.ts'), linkPath);

    const manager = new RootsManager(workspaceDir);
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    manager.updateRoots([{ uri: toFileUri(path.join(workspaceDir, 'src')) }]);

    expect(manager.isRelativePathAllowed('src/allowed.ts')).toBe(true);
    expect(manager.isRelativePathAllowed('src/escape-link.ts')).toBe(false);
  });

  it('enforces roots during indexing and resource policy reads', async () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const allowed = true;\n',
      'docs/blocked.md': '# blocked\n',
    });
    const manager = new RootsManager(workspaceDir);
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    manager.updateRoots([{ uri: toFileUri(path.join(workspaceDir, 'src')) }]);

    const serviceClient = new ContextServiceClient(workspaceDir);
    serviceClient.setRootsManager(manager);

    const allowedEvaluation = evaluateContextResourcePolicy({
      workspaceRoot: workspaceDir,
      requestedPath: 'src/allowed.ts',
      allowedRoots: manager.getAllowedRootsForPolicy(),
    });
    const blockedEvaluation = evaluateContextResourcePolicy({
      workspaceRoot: workspaceDir,
      requestedPath: 'docs/blocked.md',
      allowedRoots: manager.getAllowedRootsForPolicy(),
    });

    expect(allowedEvaluation.allowed).toBe(true);
    expect(blockedEvaluation.allowed).toBe(false);
    expect(blockedEvaluation.receipts[0]?.reason).toBe('outside_client_root');

    expect(() =>
      readPolicyEnforcedFileResource(
        `context-engine://files/${encodeURIComponent('docs/blocked.md')}`,
        {
          workspaceRoot: workspaceDir,
          allowedRoots: manager.getAllowedRootsForPolicy(),
        }
      )
    ).toThrow(/blocked by context policy/i);

    const discoverWorkspaceFiles = (serviceClient as unknown as {
      discoverWorkspaceFiles: () => Promise<string[]>;
    }).discoverWorkspaceFiles.bind(serviceClient);
    const nativeAllowedPath = path.join('src', 'allowed.ts');
    const nativeBlockedPath = path.join('docs', 'blocked.md');
    await expect(discoverWorkspaceFiles()).resolves.toEqual([path.join('src', 'allowed.ts')]);
    expect(manager.filterAllowedRelativePaths(['src/allowed.ts', 'docs/blocked.md'])).toEqual([
      'src/allowed.ts',
    ]);
    expect(manager.filterAllowedRelativePaths([nativeAllowedPath, nativeBlockedPath])).toEqual([
      nativeAllowedPath,
    ]);
  });

  it('parses file root URIs for the current platform', () => {
    const absolutePath = path.join(os.tmpdir(), 'project', 'src');
    expect(parseFileRootUri(toFileUri(absolutePath))).toBe(path.normalize(absolutePath));
    expect(parseFileRootUri('https://example.com/not-a-root')).toBeNull();
  });

  it('distinguishes unsupported roots from a negotiated empty scope, including resource reads', () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const fictional = true;',
      'docs/blocked.md': 'fictional resource',
    });
    const manager = new RootsManager(workspaceDir);
    const context = {
      workspaceRoot: workspaceDir,
      get allowedRoots() { return manager.getAllowedRootsForPolicy(); },
    };
    const read = (file: string) => readPolicyEnforcedFileResource(
      'context-engine://files/' + encodeURIComponent(file), context
    );
    expect(context.allowedRoots).toBeUndefined();
    expect(manager.isRefreshPending()).toBe(false);
    expect(() => read('docs/blocked.md')).not.toThrow();
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    expect(manager.isEnforcementActive()).toBe(true);
    expect(manager.getIndexingRoots()).toEqual([]);
    expect(manager.isRefreshPending()).toBe(true);
    expect(context.allowedRoots).toEqual([]);
    expect(() => read('src/allowed.ts')).toThrow(/blocked by context policy/i);
    expect(evaluateContextResourcePolicy({
      workspaceRoot: workspaceDir, requestedPath: 'src/not-created.ts', allowedRoots: [],
    }).receipts[0]?.reason).toBe('outside_client_root');
    manager.updateRoots([{ uri: toFileUri(path.join(workspaceDir, 'src')) }]);
    expect(manager.isRefreshPending()).toBe(false);
    expect(() => read('src/allowed.ts')).not.toThrow();
    expect(() => read('docs/blocked.md')).toThrow(/blocked by context policy/i);
    manager.updateRoots([]);
    expect(manager.isRefreshPending()).toBe(false);
    expect(() => read('src/allowed.ts')).toThrow(/blocked by context policy/i);
    manager.updateRoots([{ uri: 'https://example.invalid/root' }]);
    expect(context.allowedRoots).toEqual([]);
    expect(() => read('src/allowed.ts')).toThrow(/blocked by context policy/i);
    manager.configureFromClientCapabilities({});
    expect(() => read('docs/blocked.md')).not.toThrow();
  });

  it('fences old roots during refresh and ignores a delayed older list response', async () => {
    const workspaceDir = createWorkspace({
      'src/allowed.ts': 'export const fictional = true;',
      'docs/blocked.md': 'fictional resource',
    });
    const manager = new RootsManager(workspaceDir);
    manager.configureFromClientCapabilities({ roots: { listChanged: true } });
    manager.updateRoots([{ uri: toFileUri(workspaceDir) }]);
    const previous = manager.getAllowedRoots();
    let resolveFirst!: (value: { roots: { uri: string }[] }) => void;
    const first = refreshRootsFromClient({
      listRoots: () => new Promise(resolve => { resolveFirst = resolve; }),
    }, manager);
    expect(manager.getAllowedRoots()).not.toBe(previous);
    expect(manager.isRefreshPending()).toBe(true);
    expect(manager.isRelativePathAllowed('docs/blocked.md')).toBe(false);
    await expect(refreshRootsFromClient({
      listRoots: async () => ({ roots: [{ uri: toFileUri(path.join(workspaceDir, 'src')) }] }),
    }, manager)).resolves.toMatchObject({ accepted: true });
    resolveFirst({ roots: [{ uri: toFileUri(workspaceDir) }] });
    await expect(first).resolves.toBeNull();
    expect(manager.isRefreshPending()).toBe(false);
    expect(manager.isRelativePathAllowed('src/allowed.ts')).toBe(true);
    expect(manager.isRelativePathAllowed('docs/blocked.md')).toBe(false);
    await expect(refreshRootsFromClient({
      listRoots: async () => { throw new Error('fictional unavailable'); },
    }, manager)).rejects.toThrow('fictional unavailable');
    expect(manager.getAllowedRootsForPolicy()).toEqual([]);
    expect(manager.isRefreshPending()).toBe(true);
    expect(manager.isRelativePathAllowed('src/allowed.ts')).toBe(false);
  });

});
