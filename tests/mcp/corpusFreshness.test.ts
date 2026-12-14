import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { JsonIndexStateStore } from '../../src/mcp/indexStateStore.js';
import {
  computeIndexGenerationFingerprint,
  evaluateCorpusFreshness,
} from '../../src/mcp/tooling/corpusFreshness.js';

const { ContextServiceClient } = await import('../../src/mcp/serviceClient.js');
const { FEATURE_FLAGS } = await import('../../src/config/features.js');

describe('corpusFreshness (R4)', () => {
  it('preserves canonical generation digests including collated names', () => {
    const names = ['z.ts', '\u00e9.ts', 'e\u0301.ts', 'nested/a.ts', 'literal\\slash.ts', 'first.txt'];
    const files = Object.fromEntries(names.map((name, i) => [name, { hash: 'value-' + i }]));
    const oldOrder = Object.entries(files).map(([path, { hash }]) => ({ path, hash }))
      .sort((a, b) => a.path.localeCompare(b.path))
      .sort((a, b) => a.path.localeCompare(b.path));
    expect(computeIndexGenerationFingerprint(files))
      .toBe(crypto.createHash('sha256').update(JSON.stringify({ files: oldOrder })).digest('hex'));
  });

  it('reuses only proven equal digests, including stable collation ties', () => {
    const entries = [['__proto__', { hash: 'p' }], ['é.ts', { hash: 'a' }], ['e\u0301.ts', { hash: 'b' }]];
    const indexedFiles = Object.fromEntries(entries);
    for (const currentFiles of [Object.fromEntries(entries), Object.fromEntries([...entries].reverse()),
      { ...indexedFiles, 'é.ts': { hash: 'changed' } }, {}]) {
      const a = evaluateCorpusFreshness({ indexedFiles, currentFiles, indexedGenerationFingerprint: null,
        lastIndexed: '2026-01-01', ageIsStale: false });
      expect(a.indexedGenerationFingerprint).toBe(computeIndexGenerationFingerprint(indexedFiles));
      expect(a.currentGenerationFingerprint).toBe(computeIndexGenerationFingerprint(currentFiles));
    }
    const supplied = evaluateCorpusFreshness({ indexedFiles, currentFiles: indexedFiles,
      indexedGenerationFingerprint: 'caller-supplied', lastIndexed: '2026-01-01', ageIsStale: false });
    expect(supplied.staleCauses).toEqual(['generation_changed']);
  });

  it('classifies generation/content/add/delete causes without using age', () => {
    const indexed = {
      'a.ts': { hash: 'aaa' },
      'b.ts': { hash: 'bbb' },
    };
    const current = {
      'a.ts': { hash: 'aaa-changed' },
      'c.ts': { hash: 'ccc' },
    };

    const assessment = evaluateCorpusFreshness({
      lastIndexed: new Date().toISOString(),
      ageIsStale: false,
      indexedGenerationFingerprint: computeIndexGenerationFingerprint(indexed),
      indexedFiles: indexed,
      currentFiles: current,
    });

    expect(assessment.isStale).toBe(true);
    expect(assessment.staleCauses).toEqual(
      expect.arrayContaining(['generation_changed', 'files_added', 'files_deleted', 'content_changed'])
    );
    expect(assessment.filesAdded).toBe(1);
    expect(assessment.filesDeleted).toBe(1);
    expect(assessment.filesContentChanged).toBe(1);
    expect(assessment.currentGenerationFingerprint).not.toBe(assessment.indexedGenerationFingerprint);
  });

  it('remains healthy when path+hash generation matches and age is fresh', () => {
    const files = {
      'a.ts': { hash: 'aaa' },
      'b.ts': { hash: 'bbb' },
    };
    const fingerprint = computeIndexGenerationFingerprint(files);

    const assessment = evaluateCorpusFreshness({
      lastIndexed: new Date().toISOString(),
      ageIsStale: false,
      indexedGenerationFingerprint: fingerprint,
      indexedFiles: files,
      currentFiles: files,
    });

    expect(assessment.isStale).toBe(false);
    expect(assessment.staleCauses).toEqual([]);
    expect(assessment.indexedGenerationFingerprint).toBe(fingerprint);
    expect(assessment.currentGenerationFingerprint).toBe(fingerprint);
  });

  it('marks stale on timestamp-preserving content mutation via getIndexStatus', async () => {
    const previousProvider = process.env.CE_RETRIEVAL_PROVIDER;
    process.env.CE_RETRIEVAL_PROVIDER = 'local_native';
    FEATURE_FLAGS.index_state_store = true;

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-r4-freshness-'));
    const sourcePath = path.join(tempDir, 'src');
    fs.mkdirSync(sourcePath, { recursive: true });
    const filePath = path.join(sourcePath, 'widget.ts');
    fs.writeFileSync(filePath, 'export const value = 1;\n', 'utf-8');

    try {
      const client = new ContextServiceClient(tempDir);
      const indexResult = await client.indexWorkspace();
      expect(indexResult.errors).toEqual([]);
      expect(indexResult.indexed).toBeGreaterThan(0);

      const before = client.getIndexStatus();
      expect(before.fileCount).toBeGreaterThan(0);
      expect(before.isStale).toBe(false);
      expect(before.indexedGenerationFingerprint).toBeTruthy();
      expect(before.currentGenerationFingerprint).toBe(before.indexedGenerationFingerprint);

      const priorStat = fs.statSync(filePath);
      fs.writeFileSync(filePath, 'export const value = 2;\n', 'utf-8');
      // Preserve mtime so age/mtime-based checks alone would stay healthy.
      fs.utimesSync(filePath, priorStat.atime, priorStat.mtime);

      const after = client.getIndexStatus();
      expect(after.isStale).toBe(true);
      expect(after.staleCauses).toEqual(
        expect.arrayContaining(['generation_changed', 'content_changed'])
      );
      expect(after.currentGenerationFingerprint).not.toBe(after.indexedGenerationFingerprint);
    } finally {
      if (previousProvider === undefined) {
        delete process.env.CE_RETRIEVAL_PROVIDER;
      } else {
        process.env.CE_RETRIEVAL_PROVIDER = previousProvider;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('indexes package sources from the workspace root and detects new package files', async () => {
    const previousIndexStateStore = FEATURE_FLAGS.index_state_store;
    FEATURE_FLAGS.index_state_store = true;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-r4-packages-'));
    const writeFile = (relativePath: string): void => {
      const filePath = path.join(tempDir, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'export const value = 1;\n', 'utf-8');
    };

    try {
      fs.writeFileSync(path.join(tempDir, '.gitignore'), '/packages/generated/\n');
      writeFile('packages/web/src/index.ts');
      writeFile('packages/web/node_modules/dep/index.js');
      writeFile('packages/web/dist/index.js');
      writeFile('packages/generated/index.ts');

      const client = new ContextServiceClient(tempDir);
      const result = await client.indexWorkspace();
      expect(result.errors).toEqual([]);
      const indexedFiles = Object.keys(new JsonIndexStateStore(tempDir).load().files).map(file => file.replace(/\\/g, '/'));
      expect(indexedFiles.filter((file) => file.startsWith('packages/')))
        .toEqual(['packages/web/src/index.ts']);
      expect(client.getIndexStatus().isStale).toBe(false);

      writeFile('packages/web/src/added.ts');
      expect(client.getIndexStatus().staleCauses).toContain('files_added');
    } finally {
      FEATURE_FLAGS.index_state_store = previousIndexStateStore;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('marks stale when an eligible file is added without touching lastIndexed age', async () => {
    const previousProvider = process.env.CE_RETRIEVAL_PROVIDER;
    process.env.CE_RETRIEVAL_PROVIDER = 'local_native';
    FEATURE_FLAGS.index_state_store = true;

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-r4-add-'));
    const sourcePath = path.join(tempDir, 'src');
    fs.mkdirSync(sourcePath, { recursive: true });
    fs.writeFileSync(path.join(sourcePath, 'alpha.ts'), 'export const a = 1;\n', 'utf-8');

    try {
      const client = new ContextServiceClient(tempDir);
      await client.indexWorkspace();
      expect(client.getIndexStatus().isStale).toBe(false);

      fs.writeFileSync(path.join(sourcePath, 'beta.ts'), 'export const b = 2;\n', 'utf-8');

      const after = client.getIndexStatus();
      expect(after.isStale).toBe(true);
      expect(after.staleCauses).toEqual(
        expect.arrayContaining(['generation_changed', 'files_added'])
      );
    } finally {
      if (previousProvider === undefined) {
        delete process.env.CE_RETRIEVAL_PROVIDER;
      } else {
        process.env.CE_RETRIEVAL_PROVIDER = previousProvider;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);
});
