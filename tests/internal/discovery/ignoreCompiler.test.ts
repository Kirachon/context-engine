import { afterEach, describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Minimatch, minimatch } from 'minimatch';
import { compileIgnoreRules, DEFAULT_EXCLUDED_FILE_PATTERNS, IgnoreGlobMatcher } from '../../../src/internal/discovery/ignoreCompiler.js';

describe('compileIgnoreRules', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const next = tempDirs.pop();
      if (next) fs.rmSync(next, { recursive: true, force: true });
    }
  });

  function createTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-ignore-compiler-'));
    tempDirs.push(dir);
    return dir;
  }

  it('keeps built-in glob results identical to minimatch on nested, hidden and near-miss names', () => {
    const globs = new IgnoreGlobMatcher();
    for (const pattern of DEFAULT_EXCLUDED_FILE_PATTERNS.filter(raw => raw.includes('*'))) {
      const suffix = pattern.slice(1);
      for (const name of [suffix, 'a' + suffix, '.hidden' + suffix, 'a' + suffix + '.ts', 'a' + suffix.toUpperCase()]) {
        const file = 'nested/deep/' + name;
        const expected = minimatch(file, pattern, { dot: true, matchBase: true }) ||
          minimatch(file, `**/${pattern}`, { dot: true });
        expect(globs.matches(file, name, pattern, false)).toBe(expected);
      }
    }
  });

  it('preserves Minimatch decisions for simple globs and ambiguous patterns', () => {
    const globs = new IgnoreGlobMatcher();
    const patterns = [
      'src/out-*.ts', 'app/**/build', '**/out-?.ts', 'tmp-*', '*.egg-info',
      'logs/*-tmp-*/result.*', '*.*', 'src/**/**/out-*.ts', 'foo//build',
      'discarded/../build', './build', '**/../build', '*.ts', 'a?b*',
      '!src/*.ts', '!!build', '#build', 'src/{out-a,keep}.ts', '?(src)/build',
      '@(src|app)/**', 'src/[ab]*', 'src/!(keep).ts', 'src/\\*.ts', 'literal\\?name',
      '/src/*.ts', 'D:/src/*.ts', '//?/D:/src/*.ts', '//server/share/*.ts',
    ];
    const roots = [
      '', 'src/', 'app/', 'app/lib/', 'src//', 'foo/', 'logs/a-tmp-b/',
      'hidden/.cache/', 'D:/src/', 'd:/src/', 'D:\\src\\', '//?/D:/src/',
      '//server/share/', '/src/', 'src/../', 'src\\', 'ñ/', 'a/b/c/',
    ];
    const names = [
      'build', 'BUILD', 'out-a.ts', 'out-1.ts', 'out-xy.ts', 'tmp-test', 'ab.egg-info',
      'result.json', 'keep.ts', 'aéb', 'b.ts', '.hidden.ts', '*.ts', 'literal?name',
    ];
    const files = roots.flatMap(root => names.map(name => root + name));
    for (const pattern of patterns) {
      for (const anchored of [true, false]) {
        const direct = new Minimatch(pattern, { dot: true, matchBase: !anchored && !pattern.includes('/') });
        const nested = !anchored && !pattern.startsWith('**')
          ? new Minimatch('**/' + pattern, { dot: true }) : null;
        const expected = files.filter(file => direct.match(file) || nested?.match(file));
        const actual = files.filter(file => globs.matches(file, path.basename(file), pattern, anchored));
        expect({ pattern, anchored, hits: actual }).toEqual({ pattern, anchored, hits: expected });
      }
    }
  });

  it('keeps anchors, directory-only rules, negations and custom glob fallbacks in order across rescans', () => {
    const workspacePath = createTempWorkspace();
    const extra = ['!*.generated.ts', '/*.generated.ts', 'pack*/out-?.{js,ts}', 'tmp-*/', '!keep.generated.ts'];
    const first = compileIgnoreRules({ workspacePath, additionalPatterns: extra });
    const check = () => [
      first.matchesIgnoreRule('x.generated.ts', 'file'),
      first.matchesIgnoreRule('nested\\x.generated.ts', 'file'),
      first.matchesIgnoreRule('keep.generated.ts', 'file'),
      first.matchesIgnoreRule('nested/package/out-a.ts', 'file'),
      first.matchesIgnoreRule('nested/package/out-ab.ts', 'file'),
      first.matchesIgnoreRule('nested/tmp-one', 'directory'),
      first.matchesIgnoreRule('nested/tmp-one', 'file'),
    ];
    expect(check()).toEqual([true, false, false, true, false, true, false]);
    fs.writeFileSync(path.join(workspacePath, '.contextignore'), 'new-*.ts\n');
    const second = compileIgnoreRules({ workspacePath, additionalPatterns: extra });
    expect(second.matchesIgnoreRule('nested/new-entry.ts', 'file')).toBe(true);
    expect(first.matchesIgnoreRule('nested/new-entry.ts', 'file')).toBe(false);
    expect(check()).toEqual([true, false, false, true, false, true, false]);
  });

  it('hard-excludes default directory names and never lets negation override them', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), '!node_modules\n', 'utf-8');

    const rules = compileIgnoreRules({ workspacePath });

    expect(rules.isDirectoryNameExcluded('node_modules')).toBe(true);
    expect(rules.isDirectoryNameExcluded('src')).toBe(false);
  });

  it('applies gitignore-style negation with last-match-wins semantics', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(
      path.join(workspacePath, '.gitignore'),
      ['*.log', '!keep.log'].join('\n'),
      'utf-8'
    );

    const rules = compileIgnoreRules({ workspacePath });

    expect(rules.matchesIgnoreRule('debug.log', 'file')).toBe(true);
    expect(rules.matchesIgnoreRule('keep.log', 'file')).toBe(false);
  });

  it('anchors root-prefixed patterns to the workspace root only', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), '/only-root.txt\n', 'utf-8');

    const rules = compileIgnoreRules({ workspacePath });

    expect(rules.matchesIgnoreRule('only-root.txt', 'file')).toBe(true);
    expect(rules.matchesIgnoreRule('nested/only-root.txt', 'file')).toBe(false);
  });

  it('applies directory-only patterns only to directory entries', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), 'build/\n', 'utf-8');

    const rules = compileIgnoreRules({ workspacePath });

    expect(rules.matchesIgnoreRule('build', 'directory')).toBe(true);
    expect(rules.matchesIgnoreRule('build', 'file')).toBe(false);
  });

  it('reads custom ignore files provided via extraIgnoreFileNames', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(path.join(workspacePath, '.customignore'), 'secret-*.ts\n', 'utf-8');

    const withoutCustom = compileIgnoreRules({ workspacePath });
    const withCustom = compileIgnoreRules({ workspacePath, extraIgnoreFileNames: ['.customignore'] });

    expect(withoutCustom.matchesIgnoreRule('secret-key.ts', 'file')).toBe(false);
    expect(withCustom.matchesIgnoreRule('secret-key.ts', 'file')).toBe(true);
  });

  it('excludes hidden entries by default but allows the hidden allowlist', () => {
    const workspacePath = createTempWorkspace();
    const rules = compileIgnoreRules({ workspacePath });

    expect(rules.isHiddenEntryExcluded('.env')).toBe(true);
    expect(rules.isHiddenEntryExcluded('.mysecret')).toBe(true);
    expect(rules.isHiddenEntryExcluded('.gitignore')).toBe(false);
    expect(rules.isHiddenEntryExcluded('.editorconfig')).toBe(false);
    expect(rules.isHiddenEntryExcluded('readme.md')).toBe(false);
  });

  it('supports programmatic hidden-allowlist and excluded-directory overrides', () => {
    const workspacePath = createTempWorkspace();
    const rules = compileIgnoreRules({
      workspacePath,
      additionalHiddenAllowlist: ['.customdotfile'],
      additionalExcludedDirectoryNames: ['my_custom_excluded_dir'],
    });

    expect(rules.isHiddenEntryExcluded('.customdotfile')).toBe(false);
    expect(rules.isDirectoryNameExcluded('my_custom_excluded_dir')).toBe(true);
  });

  it('produces a deterministic rule fingerprint for identical inputs', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), '*.log\n!keep.log\n', 'utf-8');

    const first = compileIgnoreRules({ workspacePath });
    const second = compileIgnoreRules({ workspacePath });

    expect(first.ruleFingerprint).toBe(second.ruleFingerprint);
    expect(first.ruleFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes the rule fingerprint when ignore-file content changes', () => {
    const workspacePath = createTempWorkspace();
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), '*.log\n', 'utf-8');
    const before = compileIgnoreRules({ workspacePath });

    fs.writeFileSync(path.join(workspacePath, '.gitignore'), '*.log\n*.tmp\n', 'utf-8');
    const after = compileIgnoreRules({ workspacePath });

    expect(before.ruleFingerprint).not.toBe(after.ruleFingerprint);
  });

  it('changes the rule fingerprint when additionalPatterns differ', () => {
    const workspacePath = createTempWorkspace();
    const withoutExtra = compileIgnoreRules({ workspacePath });
    const withExtra = compileIgnoreRules({ workspacePath, additionalPatterns: ['*.custom'] });

    expect(withoutExtra.ruleFingerprint).not.toBe(withExtra.ruleFingerprint);
  });
});
