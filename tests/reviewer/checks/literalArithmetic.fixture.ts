import { describe, expect, it, jest } from '@jest/globals';
import { checkLiteralZeroDivision } from '../../../src/reviewer/checks/literalArithmetic.js';
import { parseUnifiedDiff } from '../../../src/reviewer/diff/parse.js';
import { reviewDiff } from '../../../src/reviewer/reviewDiff.js';
import { handleReviewDiff } from '../../../src/mcp/tools/reviewDiff.js';

function newFile(file: string, lines: string[]): string {
  return ['diff --git a/' + file + ' b/' + file, 'new file mode 100644',
    '--- /dev/null', '+++ b/' + file, '@@ -0,0 +1,' + lines.length + ' @@',
    ...lines.map(line => '+' + line), ''].join('\n');
}

function changed(file: string, start: number, before: string, after: string): string {
  return ['diff --git a/' + file + ' b/' + file, '--- a/' + file,
    '+++ b/' + file, '@@ -' + start + ',1 +' + start + ',1 @@', '-' + before, '+' + after, ''].join('\n');
}

async function check(diff: string, readFile?: (file: string) => Promise<string>) {
  const parsed = parseUnifiedDiff(diff);
  return checkLiteralZeroDivision(parsed, parsed.files.map(file => file.new_path), readFile);
}

describe('literal zero divisor deterministic preflight', () => {
  it.each(['src/fruit.ts', 'src/fruit.js', 'src/fruit.tsx', 'src/fruit.jsx', 'src/fruit.mjs', 'src/fruit.cts'])(
    'pairs zero versus valid denominator using real syntax parsing in %s', async file => {
      const bad = await check(newFile(file, ['export function fruitCount() {', '  return 1 / 0;', '}']));
      const good = await check(newFile(file, ['export function fruitCount() {', '  return 1 / 1;', '}']));
      expect(bad.executed).toBe(true);
      expect(bad.warnings).toEqual([]);
      expect(bad.findings).toHaveLength(1);
      expect(bad.findings[0]).toMatchObject({
        id: 'PRE006', category: 'correctness', severity: 'MEDIUM',
        location: { file, startLine: 2, endLine: 2 },
      });
      expect(bad.findings[0].evidence[0]).toContain('signed Infinity');
      expect(good.findings).toEqual([]);
    });

  it('ignores comment text, strings, raw template text, regex and unknown arithmetic', async () => {
    const input = newFile('src/noise.ts', [
      '// 1 / 0',
      '/* 1 / 0',
      '  1 / 0 */',
      'const one = "1 / 0";',
      "const two = '1 / 0';",
      'const three = ' + String.fromCharCode(96) + '1 / 0' + String.fromCharCode(96) + ';',
      'const four = /1 \\/ 0/;',
      'const five = amount / 0;',
      'const six = 1 / divisor;',
      'const seven = 1n / 0n;',
      'const eight = 1 / (2 - 2);',
      'const nine = 0 % 0;',
    ]);
    const result = await check(input);
    expect(result.executed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.findings).toEqual([]);
  });

  it('does not interpret a removed operation or unchanged context as a newly changed one', async () => {
    const diff = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@', ' const untouched = 1 / 0;', '-const change = 2 / 0;',
      '+const change = 2 / 1;', ' const tail = 7;', ''].join('\n');
    expect((await check(diff)).findings).toEqual([]);
  });

  it('supports literal unary/parenthesized operands and records multiple real sites, including NaN', async () => {
    const result = await check(newFile('src/a.ts', [
      'const a = (+1) / (-0);',
      'const b = 0 / (0.0);',
      'const c = 1 /',
      '  0x0;',
    ]));
    expect(result.findings).toHaveLength(1);
    const evidence = result.findings[0].evidence;
    expect(evidence).toHaveLength(3);
    expect(evidence[0]).toMatch(/:L1 .*Infinity/);
    expect(evidence[1]).toMatch(/:L2 .*NaN/);
    expect(evidence[2]).toMatch(/:L3-4 .*Infinity/);
  });

  it('does not misread an isolated hunk inside an unseen comment or template', async () => {
    const diff = changed('src/a.ts', 3, '1 / 1', '1 / 0');
    const withoutSource = await check(diff);
    expect(withoutSource.findings).toEqual([]);
    expect(withoutSource.executed).toBe(false);
    expect(withoutSource.warnings.join(' ')).toMatch(/lacked verified syntax context/);
    for (const source of ['/*\ncomment\n1 / 0\n*/\n', 'const template = ' + String.fromCharCode(96) + '\ntext\n1 / 0\n' + String.fromCharCode(96) + ';\n']) {
      const withSource = await check(diff, async () => source);
      expect(withSource.executed).toBe(true);
      expect(withSource.findings).toEqual([]);
      expect(withSource.warnings).toEqual([]);
    }
  });

  it('uses a verified workspace postimage to recover lexical context with exact source locations', async () => {
    const diff = changed('src/actual.ts', 3, 'return 1 / 1;', 'return 1 / 0;');
    const readFile = jest.fn(async (_file: string) => 'export function f() {\n// valid function body\nreturn 1 / 0;\n}\n');
    const result = await check(diff, readFile);
    expect(readFile).toHaveBeenCalledWith('src/actual.ts');
    expect(result.findings[0]?.location).toEqual({ file: 'src/actual.ts', startLine: 3, endLine: 3 });
    expect((await check(diff, async () => 'export function f() {\n// old file\nreturn 1 / 1;\n}\n')).findings).toEqual([]);
    const blocked = await check(diff, async () => { throw new Error('Protected path'); });
    expect(blocked.findings).toEqual([]);
    expect(blocked.warnings.join(' ')).toMatch(/incomplete/);
  });

  it('recovers the exact postimage when the visible prefix cuts through a function', async () => {
    const diff = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@', ' function f() {', '-return 1 / 1;', '+return 1 / 0;', ''].join('\n');
    const result = await check(diff, async () => 'function f() {\nreturn 1 / 0;\n}\n');
    expect(result.findings[0]?.location.startLine).toBe(2);
  });

  it('leaves other languages and narrowed-out files alone', async () => {
    expect((await check(newFile('src/a.py', ['x = 1 / 0']))).findings).toEqual([]);
    const diff = changed('src/elsewhere.ts', 10, 'const n = 1 / 1;', 'const n = 1 / 0;');
    const reader = jest.fn(async () => 'irrelevant');
    const result = await checkLiteralZeroDivision(parseUnifiedDiff(diff), ['src/allowed.ts'], reader);
    expect(result.findings).toEqual([]);
    expect(reader).not.toHaveBeenCalled();
  });

  it('fails closed on malformed syntax and does not read unusual paths', async () => {
    const result = await check(newFile('src/a.ts', ['const x = 1 / 0; {']));
    expect(result.findings).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/incomplete/);
    const reader = jest.fn(async () => 'unauthorized');
    expect((await check(changed('../outside.ts', 5, 'const n = 1 / 1;', 'const n = 1 / 0;'), reader)).findings).toEqual([]);
    expect(reader).not.toHaveBeenCalled();
  });

  it('withholds workspace-derived review output after a source access generation changes', async () => {
    let access = true;
    const getFile = jest.fn(async (_file: string) => {
      access = false;
      return 'function f() {\n// fixture\nreturn 1 / 0;\n}\n';
    });
    const client = {
      getWorkspacePath: () => process.cwd(),
      captureLookupAccessScope: () => () => access,
      getFile,
    } as any;
    await expect(handleReviewDiff({ diff: changed('src/a.ts', 3, 'return 1 / 1;', 'return 1 / 0;') }, client))
      .rejects.toThrow(/scope changed/i);
    expect(getFile).toHaveBeenCalledTimes(1);
    const supplied = await handleReviewDiff({ diff: newFile('src/a.ts', ['const result = 1 / 0;']) }, client);
    expect(JSON.parse(supplied).findings.map((f: any) => f.id)).toContain('PRE006');
    expect(getFile).toHaveBeenCalledTimes(1);
  });

  it('reports truthful coverage through reviewDiff and preserves existing filtering and gate rules', async () => {
    const diff = newFile('src/calc.ts', ['export function fruitCount() { return 1 / 0; }']);
    const base = await reviewDiff({ diff, options: { enable_llm: false, enable_static_analysis: false } });
    expect(base.findings.map(f => f.id)).toEqual(expect.arrayContaining(['PRE001', 'PRE002', 'PRE006']));
    expect(base.risk_score).toBe(4);
    expect(base.summary).toMatch(/Structural preflight.*behavior not verified/);
    expect(base.stats.deterministic_checks_executed).toBe(6);
    expect(base.stats.llm_passes_executed).toBe(0);
    expect(base.should_fail).toBe(false);
    const gated = await reviewDiff({ diff, options: { categories: ['correctness'], fail_on_severity: 'MEDIUM' } });
    expect(gated.findings.map(f => f.id)).toEqual(['PRE006']);
    expect(gated.should_fail).toBe(true);
    const allowed = await reviewDiff({ diff, options: { categories: ['correctness'], fail_on_severity: 'MEDIUM', allowlist_finding_ids: ['PRE006'] } });
    expect(allowed.findings).toEqual([]);
    expect(allowed.should_fail).toBe(false);
  });
});
