import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// node-tree-sitter's native prototypes are shared across Jest VM contexts.
// Loading another native parser suite first makes the later JS wrapper's
// rootNode getter unavailable (and the reverse order breaks other tests).
// Keep the new native review assertions intact in a fresh real process,
// as with the existing fastExactGraphRescue native fixture.
describe('literal zero divisor deterministic preflight — isolated native runtime', () => {
  it('passes all sixteen real native literal-arithmetic regression cases', () => {
    const root = process.cwd();
    const temp = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'ce-literal-review-result-'));
    const output = path.join(temp, 'results.json');
    try {
      const fixture = path.join(root, 'tests/reviewer/checks/literalArithmetic.fixture.ts');
      const run = spawnSync(process.execPath, [
        '--experimental-vm-modules', path.join(root, 'node_modules/jest/bin/jest.js'),
        '--runInBand', '--testMatch', '**/tests/reviewer/checks/literalArithmetic.fixture.ts',
        '--runTestsByPath', fixture, '--json', '--outputFile', output,
      ], {
        cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, CONTEXT_ENGINE_OFFLINE_ONLY: '1', npm_config_offline: 'true' },
      });
      if (run.error || run.status !== 0) {
        throw new Error('Isolated literal-arithmetic tests failed (status=' + run.status + '): ' +
          (run.error?.message ?? '') + '\n' + (run.stdout + run.stderr).slice(-12000));
      }
      const results = JSON.parse(readFileSync(output, 'utf8'));
      expect(results.numFailedTests).toBe(0);
      expect(results.numPendingTests).toBe(0);
      expect(results.numPassedTests).toBe(16);
      expect(results.numTotalTests).toBe(16);
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  }, 100000);
});
