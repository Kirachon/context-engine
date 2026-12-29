import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DiscoveryIgnoreOptions } from '../../../src/internal/discovery/discoveryManifest.js';
import {
  clearCanonicalWorkspaceManifestCache,
  resolveCanonicalWorkspaceManifest,
} from '../../../src/internal/retrieval/discoveryAdapter.js';

describe('retrieval discovery cache policy identity', () => {
  let workspacePath: string;
  const resolve = (ignore: DiscoveryIgnoreOptions) =>
    resolveCanonicalWorkspaceManifest({ workspacePath, ignore });
  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'discovery-policy-'));
    fs.writeFileSync(path.join(workspacePath, 'target.ts'), 'export {};');
  });
  afterEach(() => {
    clearCanonicalWorkspaceManifestCache(workspacePath);
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });

  it.each(['additionalPatterns', 'extraIgnoreFileNames'] as const)(
    'keeps concurrent inverse %s policies separate', async (key) => {
      const rules = ['target.ts', '!target.ts'];
      const ordered = key === 'additionalPatterns' ? rules : ['.deny', '.allow'];
      if (key === 'extraIgnoreFileNames') {
        ordered.forEach((file, i) => fs.writeFileSync(path.join(workspacePath, file), rules[i]));
      }
      const [allowed, denied] = await Promise.all([
        resolve({ [key]: ordered }), resolve({ [key]: [...ordered].reverse() }),
      ]);
      expect(allowed.files.map((f) => f.path)).toContain('target.ts');
      expect(denied.files.map((f) => f.path)).not.toContain('target.ts');
    }
  );

  it('distinguishes a literal separator from the boundary between patterns', async () => {
    const [one, two] = await Promise.all([
      resolve({ additionalPatterns: ['other.ts|target.ts'] }),
      resolve({ additionalPatterns: ['other.ts', 'target.ts'] }),
    ]);
    expect(one.files).toHaveLength(1);
    expect(two.files).toHaveLength(0);
  });

  it('keeps directory exclusions and hidden-entry allowlists independent', async () => {
    for (const folder of ['ordinary-subtree', '.visible', 'private']) {
      fs.mkdirSync(path.join(workspacePath, folder));
      fs.writeFileSync(path.join(workspacePath, folder, 'file.ts'), 'export {};');
    }
    const manifests = await Promise.all([
      resolve({}), resolve({ additionalExcludedDirectoryNames: ['ordinary-subtree'] }),
      resolve({ additionalHiddenAllowlist: ['.visible'] }),
      resolve({ additionalPatterns: ['!private/', '!private/**'] }),
    ]);
    const paths = manifests.map((m) => m.files.map((f) => f.path).sort());
    expect(paths).toEqual([
      ['ordinary-subtree/file.ts', 'target.ts'], ['target.ts'],
      ['.visible/file.ts', 'ordinary-subtree/file.ts', 'target.ts'],
      ['ordinary-subtree/file.ts', 'target.ts'],
    ]);
  });
});
