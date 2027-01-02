import { describe, it, expect } from '@jest/globals';
import { parseUnifiedDiff } from '../../../src/reviewer/diff/parse.js';
import { runDeterministicPreflight } from '../../../src/reviewer/checks/preflight.js';

describe('reviewer/checks/preflight', () => {
  it('detects hotspots and public API changes in MCP tool paths', () => {
    const diff = `diff --git a/src/mcp/tools/x.ts b/src/mcp/tools/x.ts
index 1234567..abcdefg 100644
--- a/src/mcp/tools/x.ts
+++ b/src/mcp/tools/x.ts
@@ -1,2 +1,2 @@
-export const x = 1;
+export const x = 2;
`;

    const parsed = parseUnifiedDiff(diff);
    const result = runDeterministicPreflight(parsed);

    expect(result.hotspots).toContain('src/mcp');
    expect(result.public_api_changed).toBe(true);
    expect(result.config_changed).toBe(false);
    expect(result.tests_touched).toBe(false);
  });

  it('computes risk score using the documented formula', () => {
    const diff = `diff --git a/src/mcp/tools/x.ts b/src/mcp/tools/x.ts
index 1234567..abcdefg 100644
--- a/src/mcp/tools/x.ts
+++ b/src/mcp/tools/x.ts
@@ -1,2 +1,2 @@
-export const x = 1;
+export const x = 2;
`;

    const parsed = parseUnifiedDiff(diff);
    const result = runDeterministicPreflight(parsed);

    // base=1
    // hotspots=1 => +0.5
    // public_api_changed=true => +1.5
    // tests_not_touched=true => +1
    // total raw = 4.0 => ceil => 4
    expect(result.raw_risk_score).toBe(4);
    expect(result.risk_score).toBe(4);
  });

  // Use real unified diffs with non-export changes to exercise both input paths
  // without accidentally introducing a public API or config risk contribution.
  function diffFor(path: string): string {
    return `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,1 +1,1 @@
-const sample = 1;
+const sample = 2;
`;
  }

  const modernExtensions = ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'];
  const testPaths = [
    ...modernExtensions.flatMap(ext => [`src/widget.test.${ext}`, `src/widget.spec.${ext}`]),
    'src/widget.TeSt.MjS',
    'ROOT.SPEC.TSX',
    '__tests__/fixture.txt',
    '__TESTS__/nested/helper',
    'src/__tests__/helper.ts',
    'src/components/__TeStS__/nested/setup.txt',
    'tests/fixture.txt',
    'TESTS/nested/helper',
  ];
  const ordinaryPaths = [
    'src/widget.ts',
    'src/test-widget.ts',
    'src/spec-widget.ts',
    'src/widget.test-helper.ts',
    'src/widget.spec-helper.ts',
    'src/widget.test.js.map',
    'src/widget.spec.tsx.bak',
    'src/widget.test.jsx2',
    'src/widget.spec.mjsx',
    'src/widget.test.json',
    'src/widget.spec.mts.txt',
    'src/widget.test',
    'src/__tests___/helper.ts',
    'src/a__tests__/helper.ts',
    '__tests__backup/helper.ts',
    'src/__tests__.txt',
    'src/tests/helper.ts',
    'tests-backup/helper.ts',
  ];

  const pathCases = [
    ...testPaths.map(path => ({ path, recognized: true })),
    ...ordinaryPaths.map(path => ({ path, recognized: false })),
  ];

  it.each(pathCases)('classifies $path as test=$recognized in both input modes', ({ path, recognized }) => {
    const parsed = parseUnifiedDiff(diffFor(path));
    const expected = {
      changed_files: [path],
      hotspots: [],
      public_api_changed: false,
      config_changed: false,
      tests_touched: recognized,
      is_binary_change: false,
      risk_score: recognized ? 1 : 2,
      raw_risk_score: recognized ? 1 : 2,
      deterministic_checks_executed: 5,
    };
    expect(runDeterministicPreflight(parsed)).toEqual(expected);
    // A nonempty explicit list takes precedence over the unrelated diff path.
    expect(runDeterministicPreflight(parseUnifiedDiff(diffFor('src/module.ts')), [path])).toEqual(expected);
    expect(runDeterministicPreflight(parsed, [])).toEqual(expected);
  });

  it('does not count tests from the diff when an explicit ordinary path list is supplied', () => {
    const parsed = parseUnifiedDiff(diffFor('src/widget.spec.cts'));
    expect(runDeterministicPreflight(parsed, ['src/module.ts'])).toMatchObject({
      changed_files: ['src/module.ts'],
      tests_touched: false,
      raw_risk_score: 2,
      risk_score: 2,
    });
  });

  it('removes only the no-test risk penalty while leaving other checks and the risk clamp intact', () => {
    const parsed = parseUnifiedDiff(
      'diff --git a/images/cover.bin b/images/cover.bin\n' +
      'Binary files a/images/cover.bin and b/images/cover.bin differ\n',
    );
    const commonPaths = [
      'src/mcp/tools/x.ts',
      'src/internal/ordinary.ts',
      'src/reactive/ordinary.ts',
      'src/auth/login.ts',
      'package.json',
      'images/cover.bin',
      'src/common/a.ts',
      'src/common/b.ts',
      'src/common/c.ts',
      'src/common/d.ts',
    ];
    const ordinary = runDeterministicPreflight(parsed, [...commonPaths, 'src/widget.ts']);
    const test = runDeterministicPreflight(parsed, [...commonPaths, 'src/widget.test.cts']);
    expect(ordinary).toMatchObject({
      hotspots: ['auth', 'src/internal', 'src/mcp', 'src/reactive'],
      public_api_changed: true,
      config_changed: true,
      tests_touched: false,
      is_binary_change: true,
      raw_risk_score: 7,
      risk_score: 5,
      deterministic_checks_executed: 5,
    });
    expect(test).toEqual({
      ...ordinary,
      changed_files: [...commonPaths, 'src/widget.test.cts'],
      tests_touched: true,
      raw_risk_score: ordinary.raw_risk_score - 1,
    });
  });

});

