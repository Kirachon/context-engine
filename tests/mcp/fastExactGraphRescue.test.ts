import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Tree-sitter's native binding shares state across separate Jest VM contexts
// when suites execute in-band. Running the real eight AST-backed cases in
// their own test process avoids perturbing other grammar tests and tests the
// pilot with an actual fresh native runtime. No source/dependency mocks.
describe('optional exact graph rescue — isolated native runtime', () => {
  it('passes all eight actual offline graph-rescue regression cases', () => {
    const root = process.cwd();
    const temp = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'ce-rescue-result-'));
    const output = path.join(temp, 'results.json');
    try {
      const fixture = path.join(root, 'tests/mcp/fastExactGraphRescue.fixture.ts');
      const run = spawnSync(process.execPath, [
        '--experimental-vm-modules', path.join(root, 'node_modules/jest/bin/jest.js'),
        '--runInBand', '--testMatch', '**/tests/mcp/fastExactGraphRescue.fixture.ts',
        '--runTestsByPath', fixture, '--json', '--outputFile', output,
      ], {
        cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, CONTEXT_ENGINE_OFFLINE_ONLY: '1', npm_config_offline: 'true' },
      });
      if (run.error || run.status !== 0) {
        // Keep output bounded; fixture uses only fictional source and no tokens.
        throw new Error(`Isolated graph tests failed (status=${run.status}): ${run.error?.message ?? ''}\n${(run.stdout + run.stderr).slice(-12000)}`);
      }
      const results = JSON.parse(readFileSync(output, 'utf8'));
      expect(results.numFailedTests).toBe(0);
      expect(results.numPassedTests).toBe(8);
      expect(results.numTotalTests).toBe(8);
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  }, 100000);
});
