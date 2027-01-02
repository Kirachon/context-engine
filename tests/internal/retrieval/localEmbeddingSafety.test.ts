import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createConfiguredEmbeddingRuntime, createHashEmbeddingRuntime,
  describeConfiguredEmbeddingRuntimeStatus, getConfiguredEmbeddingRuntime,
  clearConfiguredEmbeddingRuntimeCacheForTests,
} from '../../../src/internal/retrieval/embeddingRuntime.js';
import { inspectVerifiedLocalModel, snapshotVerifiedLocalModel } from '../../../src/internal/retrieval/localEmbeddingModel.js';
import { rerankCandidates } from '../../../src/internal/retrieval/rerank.js';
import { createWorkspaceDenseRetriever } from '../../../src/internal/retrieval/denseIndex.js';
import { createWorkspaceLanceDbVectorRetriever } from '../../../src/internal/retrieval/lancedbVectorIndex.js';

describe('strict local embedding safety', () => {
  let root: string;
  let savedOffline: string | undefined;
  const fakeModelId = 'Xenova/synthetic-fixture';
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-test-local-embedding-'));
    savedOffline = process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    clearConfiguredEmbeddingRuntimeCacheForTests();
  });
  afterEach(() => {
    if (savedOffline === undefined) delete process.env.CONTEXT_ENGINE_OFFLINE_ONLY;
    else process.env.CONTEXT_ENGINE_OFFLINE_ONLY = savedOffline;
    clearConfiguredEmbeddingRuntimeCacheForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const modelOptions = () => ({
    modelPath: path.join(root, 'bundle'), manifestPath: path.join(root, 'bundle', 'manifest.json'),
    modelId: fakeModelId, dimension: 16,
  });
  const runtimeOptions = () => ({
    preferTransformers: true, transformerModelId: fakeModelId, transformerVectorDimension: 16,
    localModelPath: modelOptions().modelPath, localModelManifestPath: modelOptions().manifestPath,
    fallbackRuntime: createHashEmbeddingRuntime(32),
  });
  const createBundle = (external = false) => {
    const script = path.resolve('tests/internal/retrieval/fixtures/synthetic-local-embedding.mjs');
    const run = spawnSync(process.execPath, [script, modelOptions().modelPath, ...(external ? ['--external'] : [])], { encoding: 'utf8', timeout: 10000 });
    expect(run.status).toBe(0);
    return modelOptions();
  };
  const makeWorkspace = () => {
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    const contents = 'export const safe = true;';
    fs.writeFileSync(path.join(workspace, 'first.ts'), contents);
    fs.writeFileSync(path.join(workspace, 'second.ts'), 'export const restricted = 1;');
    fs.writeFileSync(path.join(workspace, '.context-engine-index-state.json'), JSON.stringify({
      generation_fingerprint: 'fixture-generation',
      files: {
        'first.ts': { hash: createHash('sha256').update(contents).digest('hex'), indexed_at: '2026-01-01' },
        'second.ts': { hash: 'fixture', indexed_at: '2026-01-01' },
      },
    }));
    const denseIndexPath = path.join(workspace, 'dense.fixture.json');
    fs.writeFileSync(denseIndexPath, '{"saved":"dense"}');
    const legacy = path.join(workspace, '.augment-lancedb');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'fixture'), 'original');
    const vectorMetadata = path.join(workspace, '.context-engine-lancedb-index.json');
    fs.writeFileSync(vectorMetadata, '{"saved":"vector"}');
    return { workspace, denseIndexPath, legacy, vectorMetadata };
  };

  it('does not import the model loader or publish fallback vectors for an unavailable offline bundle', async () => {
    const loader = jest.fn(async () => { throw new Error('should not import or fetch'); }) as never;
    const options = { ...runtimeOptions(), loadTransformersModule: loader };
    const runtime = getConfiguredEmbeddingRuntime(options);
    const query = await runtime.embedQuery('local query');
    expect(query).toHaveLength(32);
    expect(runtime.id).toBe('hash-32');
    expect(runtime.canUsePersistentDenseIndex?.()).toBe(false);
    expect(loader).not.toHaveBeenCalled();
    expect(describeConfiguredEmbeddingRuntimeStatus(options)).toMatchObject({
      state: 'degraded', hashFallbackActive: true, active: { id: 'hash-32' },
      configured: { id: 'transformers:Xenova/synthetic-fixture:local-unverified' },
    });
    const { workspace, denseIndexPath, legacy, vectorMetadata } = makeWorkspace();
    const a = createWorkspaceDenseRetriever({ workspacePath: workspace, denseIndexPath, embeddingRuntime: runtime });
    const b = createWorkspaceLanceDbVectorRetriever({ workspacePath: workspace, embeddingRuntime: runtime });
    expect(await a.search('query', 5)).toEqual([]);
    expect(await b.search('query', 5)).toEqual([]);
    expect(fs.readFileSync(denseIndexPath, 'utf8')).toBe('{"saved":"dense"}');
    expect(fs.readFileSync(vectorMetadata, 'utf8')).toBe('{"saved":"vector"}');
    expect(fs.readFileSync(path.join(legacy, 'fixture'), 'utf8')).toBe('original');
    expect(fs.existsSync(path.join(workspace, '.context-engine-lancedb'))).toBe(false);
  });

  it('does not load optional transformer rerankers when offline, even if a loader is supplied', async () => {
    const load = jest.fn(async () => { throw new Error('unexpected loader'); }) as never;
    const candidates = [
      { path: 'one.ts', content: 'target', relevanceScore: 0.5, matchType: 'semantic', retrievalSource: 'semantic' },
      { path: 'two.ts', content: 'unrelated', relevanceScore: 0.4, matchType: 'semantic', retrievalSource: 'semantic' },
    ] as any;
    const result = await rerankCandidates(candidates, { originalQuery: 'target', loadTransformersModule: load });
    expect(result).toHaveLength(2);
    expect(load).not.toHaveBeenCalled();
  });

  it('runs real native inference from a verified synthetic model in an isolated local worker', async () => {
    createBundle();
    const runtime = createConfiguredEmbeddingRuntime(runtimeOptions());
    await runtime.prepareForSearch?.();
    expect(runtime.id).toMatch(/^transformers:Xenova\/synthetic-fixture:local-sha256=[a-f0-9]{64}$/);
    expect(runtime.canUsePersistentDenseIndex?.()).toBe(true);
    const vectors = await runtime.embedDocuments(['hello world', 'context engine']);
    expect(vectors).toHaveLength(2);
    for (const vector of vectors) {
      expect(vector).toHaveLength(16);
      expect(vector.every(Number.isFinite)).toBe(true);
      expect(Math.hypot(...vector)).toBeCloseTo(1, 5);
    }
    const oldId = runtime.id;
    const manifest = JSON.parse(fs.readFileSync(modelOptions().manifestPath, 'utf8'));
    manifest.revision = 'b'.repeat(40);
    fs.writeFileSync(modelOptions().manifestPath, JSON.stringify(manifest));
    const next = getConfiguredEmbeddingRuntime(runtimeOptions());
    expect(runtime.canUsePersistentDenseIndex?.()).toBe(false);
    await next.prepareForSearch?.();
    expect(next.canUsePersistentDenseIndex?.()).toBe(true);
    expect(next.id).not.toBe(oldId);
    clearConfiguredEmbeddingRuntimeCacheForTests();
    expect(next.canUsePersistentDenseIndex?.()).toBe(false);
  }, 60_000);

  it('rejects ONNX external-data tensors even when every declared file hash is valid', async () => {
    const config = createBundle(true);
    expect(() => snapshotVerifiedLocalModel(inspectVerifiedLocalModel(config))).toThrow(/external data/i);
    const runtime = createConfiguredEmbeddingRuntime(runtimeOptions());
    await runtime.prepareForSearch?.();
    expect(runtime.id).toBe('hash-32');
    expect(runtime.canUsePersistentDenseIndex?.()).toBe(false);
  });

  it('rejects altered bytes, symlinks and unauthorized asset names without borrowing a model cache', async () => {
    const config = createBundle();
    const initial = inspectVerifiedLocalModel(config);
    const original = fs.readFileSync(path.join(config.modelPath, 'onnx/model.onnx'));
    const updated = Buffer.from(original);
    updated[updated.length - 1] ^= 1;
    fs.writeFileSync(path.join(config.modelPath, 'onnx/model.onnx'), updated);
    expect(inspectVerifiedLocalModel(config).cacheIdentity).not.toBe(initial.cacheIdentity);
    expect(() => snapshotVerifiedLocalModel(inspectVerifiedLocalModel(config))).toThrow(/digest/i);
    const runtime = createConfiguredEmbeddingRuntime(runtimeOptions());
    await runtime.prepareForSearch?.();
    expect(runtime.id).toBe('hash-32');
    fs.writeFileSync(path.join(config.modelPath, 'onnx/model.onnx'), original);
    if (process.platform !== 'win32') {
      fs.renameSync(path.join(config.modelPath, 'tokenizer.json'), path.join(root, 'saved.json'));
      fs.symlinkSync(path.join(root, 'saved.json'), path.join(config.modelPath, 'tokenizer.json'));
      expect(() => inspectVerifiedLocalModel(config)).toThrow(/regular asset/i);
      fs.unlinkSync(path.join(config.modelPath, 'tokenizer.json'));
      fs.renameSync(path.join(root, 'saved.json'), path.join(config.modelPath, 'tokenizer.json'));
    }
    const manifest = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8'));
    manifest.files.push({ path: '.env', bytes: 3, sha256: '0'.repeat(64) });
    fs.writeFileSync(config.manifestPath, JSON.stringify(manifest));
    expect(() => inspectVerifiedLocalModel(config)).toThrow(/invalid manifest asset/i);
  });

  it('does not read restricted source candidates or overwrite a full cache for a scoped query', async () => {
    const { workspace, denseIndexPath, legacy, vectorMetadata } = makeWorkspace();
    const runtime = createHashEmbeddingRuntime(32);
    const spy = jest.spyOn(runtime, 'embedDocuments');
    const scope = { canReadPath: (p: string) => p !== 'second.ts', isScopeCurrent: () => true };
    expect(await createWorkspaceDenseRetriever({ workspacePath: workspace, embeddingRuntime: runtime, denseIndexPath, ...scope }).search('query', 2)).toEqual([]);
    expect(await createWorkspaceLanceDbVectorRetriever({ workspacePath: workspace, embeddingRuntime: runtime, ...scope }).search('query', 2)).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    expect(fs.readFileSync(denseIndexPath, 'utf8')).toBe('{"saved":"dense"}');
    expect(fs.readFileSync(vectorMetadata, 'utf8')).toBe('{"saved":"vector"}');
    expect(fs.readFileSync(path.join(legacy, 'fixture'), 'utf8')).toBe('original');
  });
});
