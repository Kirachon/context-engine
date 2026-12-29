import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../../src/config/features.js';
import { containsExactHashIdentifier, strictHashIdentifier } from '../../../src/internal/retrieval/hashIdentifierGuard.js';
import { createWorkspaceLanceDbVectorRetriever } from '../../../src/internal/retrieval/lancedbVectorIndex.js';
import { createHashEmbeddingRuntime } from '../../../src/internal/retrieval/embeddingRuntime.js';
import {
  describeVectorEmbeddingRuntime, getVectorSearchStatus, recordVectorSearchOutcome, forgetVectorSearchStatus, captureVectorObservationGuard,
} from '../../../src/internal/retrieval/vectorSearchStatus.js';
import { assessVectorComponent } from '../../../src/mcp/tooling/compositeHealth.js';
import { buildIndexStatusStructuredContent } from '../../../src/mcp/tools/status.js';

describe('observed vector backend and exact hash safety', () => {
  const flags = {
    vector: FEATURE_FLAGS.retrieval_lancedb_v1,
    transformer: FEATURE_FLAGS.retrieval_transformer_embeddings_v1,
  };
  beforeEach(() => {
    FEATURE_FLAGS.retrieval_lancedb_v1 = true;
    FEATURE_FLAGS.retrieval_transformer_embeddings_v1 = false;
  });
  afterEach(() => {
    FEATURE_FLAGS.retrieval_lancedb_v1 = flags.vector;
    FEATURE_FLAGS.retrieval_transformer_embeddings_v1 = flags.transformer;
  });

  it('treats a code-looking symbol as exact, not ordinary language or a substring', () => {
    expect(strictHashIdentifier('someSymbol42')).toBe('someSymbol42');
    expect(strictHashIdentifier('$quoted')).toBe('$quoted');
    expect(strictHashIdentifier(String.fromCharCode(96) + 'run' + String.fromCharCode(96))).toBe('run');
    expect(strictHashIdentifier('Find the implementation')).toBeNull();
    expect(strictHashIdentifier('renewal')).toBeNull();
    expect(containsExactHashIdentifier('export function someSymbol42() {}', 'someSymbol42')).toBe(true);
    expect(containsExactHashIdentifier('const $quoted = 1;', '$quoted')).toBe(true);
    expect(containsExactHashIdentifier('const $otherquoted = 1;', '$quoted')).toBe(false);
    expect(containsExactHashIdentifier('someSymbol420 other_someSymbol42 éSomeSymbol42', 'someSymbol42')).toBe(false);
    expect(containsExactHashIdentifier('ésomeSymbol42 someSymbol42é', 'someSymbol42')).toBe(false);
  });

  it('does not promote disabled, unrequested or stale workspace observations to ready', () => {
    const a = '/fictional/h01-observed-a';
    const b = '/fictional/h01-observed-b';
    expect(getVectorSearchStatus(a, 'gen-1', false)).toEqual({
      state: 'disabled', backend: null, successfulSearches: 0,
    });
    expect(getVectorSearchStatus(a, 'gen-1', true).state).toBe('not_requested');
    expect(describeVectorEmbeddingRuntime(getVectorSearchStatus(a, 'gen-1', true), true)?.state).toBe('uninitialized');
    recordVectorSearchOutcome(a, 'gen-1', createHashEmbeddingRuntime(32), 'ready');
    expect(getVectorSearchStatus(a, 'gen-1', true)).toEqual({
      state: 'ready', backend: 'hash', successfulSearches: 1,
    });
    expect(getVectorSearchStatus(b, 'gen-1', true).state).toBe('not_requested');
    expect(describeVectorEmbeddingRuntime(getVectorSearchStatus(a, 'gen-1', true), true)?.state).toBe('healthy');
    expect(getVectorSearchStatus(a, 'gen-2', true).state).toBe('not_requested');
    expect(getVectorSearchStatus(a, 'gen-1', true).state).toBe('not_requested');
    recordVectorSearchOutcome(a, 'gen-1', createHashEmbeddingRuntime(32), 'ready');
    recordVectorSearchOutcome(a, 'gen-1', createHashEmbeddingRuntime(32), 'failed');
    expect(getVectorSearchStatus(a, 'gen-1', true)).toEqual({
      state: 'failed', backend: 'hash', successfulSearches: 1,
    });
    FEATURE_FLAGS.retrieval_transformer_embeddings_v1 = true;
    expect(getVectorSearchStatus(a, 'gen-1', true).state).toBe('not_requested');
    FEATURE_FLAGS.retrieval_transformer_embeddings_v1 = false;
    expect(getVectorSearchStatus(a, 'gen-1', true).state).toBe('not_requested');
    recordVectorSearchOutcome(a, 'gen-1', createHashEmbeddingRuntime(32), 'ready', 'root-scope-a');
    expect(getVectorSearchStatus(a, 'gen-1', true, 'root-scope-a').state).toBe('ready');
    expect(getVectorSearchStatus(a, 'gen-1', true, 'root-scope-b').state).toBe('not_requested');
    expect(getVectorSearchStatus(a, 'gen-1', true, 'root-scope-a').state).toBe('not_requested');
    recordVectorSearchOutcome(a, 'gen-1', createHashEmbeddingRuntime(32), 'ready');
    const beforeCleanup = captureVectorObservationGuard(a);
    expect(beforeCleanup()).toBe(true);
    forgetVectorSearchStatus(a);
    expect(beforeCleanup()).toBe(false);
    expect(captureVectorObservationGuard(a)()).toBe(true);
    expect(beforeCleanup()).toBe(false);
    const beforeReconfigure = captureVectorObservationGuard(a);
    FEATURE_FLAGS.retrieval_transformer_embeddings_v1 = true;
    expect(beforeReconfigure()).toBe(false);
    FEATURE_FLAGS.retrieval_transformer_embeddings_v1 = false;
    expect(getVectorSearchStatus(a, 'gen-1', true).state).toBe('not_requested');
  });

  it('distinguishes disabled/unrequested, hash, learned (contract only), and degraded fallback health', () => {
    expect(assessVectorComponent({ searchState: 'disabled' })).toEqual({
      state: 'unavailable', critical: false, detail: 'feature_disabled',
    });
    expect(assessVectorComponent({ searchState: 'not_requested' })).toEqual({
      state: 'unknown', critical: true, detail: 'not_requested',
    });
    expect(assessVectorComponent({ searchState: 'ready', runtimeState: 'healthy', backend: 'hash' })).toEqual({
      state: 'ready', critical: true, detail: 'hash_token_vectors',
    });
    expect(assessVectorComponent({ searchState: 'ready', runtimeState: 'healthy', backend: 'transformer' })).toEqual({
      state: 'ready', critical: true, detail: 'transformer_vectors',
    });
    expect(assessVectorComponent({ searchState: 'ready', runtimeState: 'degraded', backend: 'hash', hashFallbackActive: true })).toEqual({
      state: 'degraded', critical: true, detail: 'hash_fallback_active',
    });
    expect(assessVectorComponent({ searchState: 'failed', runtimeState: 'healthy', backend: 'hash' }).state).toBe('degraded');
    expect(assessVectorComponent({ searchState: 'empty', runtimeState: 'healthy', backend: 'hash' }).state).toBe('unavailable');
  });

  it('does not label an uninitialized configured embedding as active', () => {
    const search = getVectorSearchStatus('/fictional/status', null, true);
    const content = buildIndexStatusStructuredContent({
      workspace: '/fictional/status', status: 'idle', lastIndexed: null,
      fileCount: 0, isStale: true, retrievalProvider: 'local_native',
      vectorSearch: search, embeddingRuntime: describeVectorEmbeddingRuntime(search, true),
    });
    expect(content.retrievalProvider).toBe('local_native');
    expect(content.vectorSearch?.state).toBe('not_requested');
    expect(content.embeddingRuntime?.configured?.id).toBe('hash-32');
    expect(content.embeddingRuntime?.active).toBeNull();
  });

  it('uses live authorized whole-symbol evidence after real local hash vector search', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-h01-hash-'));
    try {
      const exactPath = path.join(root, 'rule.ts');
      fs.writeFileSync(exactPath, 'export function confirmOrder() { return "queue dispatch"; }\n');
      fs.writeFileSync(path.join(root, 'decoy.ts'), 'export function confirmOrderExtended() { return "queue dispatch"; }\n');
      fs.writeFileSync(path.join(root, '.context-engine-index-state.json'), JSON.stringify({
        generation_fingerprint: 'fixture-generation', files: {
          'rule.ts': { hash: 'hash-one', indexed_at: new Date(0).toISOString() },
          'decoy.ts': { hash: 'hash-two', indexed_at: new Date(0).toISOString() },
        },
      }));
      const retriever = createWorkspaceLanceDbVectorRetriever({ workspacePath: root, embeddingRuntime: createHashEmbeddingRuntime(32) });
      expect(getVectorSearchStatus(root, 'fixture-generation', true).state).toBe('not_requested');
      expect((await retriever.search('confirmOrder', 5)).map(x => x.path)).toEqual(['rule.ts']);
      expect(await retriever.search('missingIdentifier77', 5)).toEqual([]);
      expect(await retriever.search('queue dispatch', 5, { originalQuery: 'missingIdentifier77' })).toEqual([]);
      expect((await retriever.search('queue dispatch', 5)).length).toBeGreaterThan(0);
      expect(getVectorSearchStatus(root, 'fixture-generation', true)).toEqual({
        state: 'ready', backend: 'hash', successfulSearches: 4,
      });
      // Simulate stale vector content, with unchanged sidecar hash. Do not
      // accept an exact result just because stale indexed bytes mention it.
      fs.writeFileSync(exactPath, 'export function renamedRule() { return "queue dispatch"; }\n');
      expect(await retriever.search('confirmOrder', 5)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
