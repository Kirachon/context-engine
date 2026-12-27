import { afterEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import { spawnSync } from 'node:child_process';
import * as os from 'os';
import * as path from 'path';
import {
  applyIncrementalDiscovery,
  produceDiscoveryManifest,
  runFullDiscovery,
  type DiscoveryManifest,
} from '../../../src/internal/discovery/discoveryManifest.js';

describe('discoveryManifest', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempDirs.length > 0) {
      const next = tempDirs.pop();
      if (next) fs.rmSync(next, { recursive: true, force: true });
    }
  });

  function createTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-discovery-manifest-'));
    tempDirs.push(dir);
    return dir;
  }

  function writeFile(workspacePath: string, relativePath: string, contents: string): void {
    const fullPath = path.join(workspacePath, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, contents, 'utf-8');
  }

  function stripGeneratedAt(manifest: DiscoveryManifest): Omit<DiscoveryManifest, 'generated_at'> {
    const { generated_at: _generatedAt, ...rest } = manifest;
    return rest;
  }

  it('bounds strict reads, drains each directory and preserves the serial manifest', async () => {
    const workspacePath = createTempWorkspace();
    for (const name of ['a', 'b', 'child/c', 'child/d', 'child/e', 'child/f', 'child/g', 'i', 'j']) {
      writeFile(workspacePath, name + '.ts', name);
    }
    writeFile(workspacePath, 'node_modules/excluded.ts', 'excluded');
    fs.writeFileSync(path.join(workspacePath, 'k.ts'), Buffer.from([0xff, 0x00, 0x80]));
    const expected = await produceDiscoveryManifest({ workspacePath });
    const read = fs.promises.readFile;
    const pending = new Set<string>();
    let peak = 0;
    let crossedDirectory = false;
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const name = String(args[0]);
      if ([...pending].some(other => path.dirname(other) !== path.dirname(name))) crossedDirectory = true;
      pending.add(name);
      peak = Math.max(peak, pending.size);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        return await Reflect.apply(read, fs.promises, args);
      } finally {
        pending.delete(name);
      }
    });
    const actual = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    expect(stripGeneratedAt(actual)).toEqual(stripGeneratedAt(expected));
    expect(spy).toHaveBeenCalledTimes(expected.file_count);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(crossedDirectory).toBe(false);
    expect(pending.size).toBe(0);
    peak = 0;
    await produceDiscoveryManifest({ workspacePath });
    expect(peak).toBe(1);
  });

  it.each([8, 16] as const)('verifies every raw hash with bounded %i-file reads and identical generation', async width => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 18; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'source ' + i);
    fs.writeFileSync(path.join(workspacePath, 'utf8.ts'), Buffer.from([0xff, 0x00, 0x80]));
    writeFile(workspacePath, 'child/a.ts', 'descendant');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const read = fs.promises.readFile;
    let peak = 0;
    let active = 0;
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        return await Reflect.apply(read, fs.promises, args);
      } finally {
        active--;
      }
    });
    const actual = await produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { expectedRawHash: relative => expected.get(relative), hashConcurrency: width } });
    expect(stripGeneratedAt(actual)).toEqual(stripGeneratedAt(baseline));
    expect(spy).toHaveBeenCalledTimes(baseline.file_count);
    expect(peak).toBe(width);
    expect(active).toBe(0);
  });

  it('preserves all raw hashes in cooperative local proof or the async fallback', async () => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 20; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'raw ' + i);
    fs.writeFileSync(path.join(workspacePath, 'odd.ts'), Buffer.from([0xff, 0x00, 0x80, 0x0d, 0x0a]));
    writeFile(workspacePath, 'child/large.ts', 'x'.repeat(1024 * 1024 + 1));
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const read = jest.spyOn(fs.promises, 'readFile');
    const options = { workspacePath, readMode: 'strict' as const,
      strictVerification: { expectedRawHash: (file: string) => expected.get(file), hashConcurrency: 16 as const, cooperativeLocalReads: true } };
    const actual = await produceDiscoveryManifest(options);
    expect(stripGeneratedAt(actual)).toEqual(stripGeneratedAt(baseline));
    const device = fs.statSync(workspacePath).dev;
    const local = process.platform === 'linux' && typeof fs.promises.statfs === 'function' &&
      typeof fs.constants.O_NOFOLLOW === 'number' && typeof fs.constants.O_NONBLOCK === 'number' &&
      Number.isSafeInteger(device) && [0xef53, 0x58465342, 0x794c7630, 0x01021994].includes(fs.statfsSync(workspacePath).type);
    if (local) {
      const asyncFiles = baseline.files.filter(row => {
        const stats = fs.lstatSync(path.join(workspacePath, row.path));
        return stats.dev !== device || !stats.ino || !Number.isSafeInteger(stats.ino) || stats.size > 64 * 1024;
      }).map(row => path.basename(row.path)).sort();
      expect(read.mock.calls.map(call => path.basename(String(call[0]))).sort()).toEqual(asyncFiles);
    }
    const victim = path.join(workspacePath, 'x00.ts');
    const stats = fs.statSync(victim);
    fs.writeFileSync(victim, 'bad 0');
    fs.utimesSync(victim, stats.atime, stats.mtime);
    await expect(produceDiscoveryManifest(options)).rejects.toThrow('does not match');
  });

  it('does not follow a synthetic leaf replaced by a symlink during a local proof', async () => {
    if (process.platform !== 'linux' || typeof fs.statfsSync !== 'function') return;
    const workspacePath = createTempWorkspace();
    if (![0xef53, 0x58465342, 0x794c7630, 0x01021994].includes(fs.statfsSync(workspacePath).type)) return;
    const outside = createTempWorkspace();
    writeFile(workspacePath, 'a.ts', 'same fictional bytes');
    writeFile(outside, 'outside.ts', 'same fictional bytes');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    let replaced = false;
    const read = jest.spyOn(fs.promises, 'readFile');
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { cooperativeLocalReads: true, hashConcurrency: 16, expectedRawHash: file => {
        if (!replaced) {
          replaced = true;
          fs.unlinkSync(path.join(workspacePath, 'a.ts'));
          fs.symlinkSync(path.join(outside, 'outside.ts'), path.join(workspacePath, 'a.ts'));
        }
        return baseline.files.find(entry => entry.path === file)?.hash;
      } } })).rejects.toThrow('could not inspect');
    expect(replaced).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a replacement FIFO without waiting for a writer on local Linux', () => {
    if (process.platform !== 'linux' || typeof fs.promises.statfs !== 'function') return;
    // Native ESM bindings are shared differently across Jest VM realms.
    // Use an actual isolated Node process and a hard timeout around the race.
    const fixture = path.resolve('tests/internal/discovery/cooperativeFifo.fixture.ts');
    const result = spawnSync(process.execPath, ['--import', 'tsx', fixture], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 10000,
    });
    expect(result.error).toBeUndefined();
    if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'FIFO regression failed');
    expect(result.stdout).toMatch(/FIFO_PROOF_OK|FIFO_PROOF_UNSUPPORTED_FS/);
  });

  it('lets an event-loop heartbeat run before subsequent raw proof batches', async () => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 40; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'raw');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    let calls = 0, heartbeat = false, heartbeatObserved = false;
    const actual = await produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { cooperativeLocalReads: true, hashConcurrency: 16,
        expectedRawHash: relative => {
          if (++calls === 1) setImmediate(() => { heartbeat = true; });
          if (calls > 32 && heartbeat) heartbeatObserved = true;
          return expected.get(relative);
        } } });
    expect(actual.generation_fingerprint).toBe(baseline.generation_fingerprint);
    expect(heartbeatObserved).toBe(true);
  });

  it('stops cooperative proof at cancellation and yields before later batches', async () => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 32; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'raw');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const controller = new AbortController();
    let calls = 0;
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { cooperativeLocalReads: true, signal: controller.signal, hashConcurrency: 16,
        expectedRawHash: relative => {
          if (++calls === 17) controller.abort();
          return expected.get(relative);
        } } })).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(17);
  });

  it('stops after a changed raw hash, even when size and timestamp are identical', async () => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 20; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'old');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const victim = path.join(workspacePath, 'x00.ts');
    const stats = fs.statSync(victim);
    fs.writeFileSync(victim, 'new');
    fs.utimesSync(victim, stats.atime, stats.mtime);
    const read = fs.promises.readFile;
    let completed = 0;
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      try { return await Reflect.apply(read, fs.promises, args); } finally { completed++; }
    });
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { expectedRawHash: relative => expected.get(relative), hashConcurrency: 8 } }))
      .rejects.toThrow('does not match');
    expect(spy).toHaveBeenCalledTimes(8);
    expect(completed).toBe(8);
  });

  it('serializes a proof batch containing a large file and detects a same-size raw edit', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'a.ts', 'small');
    writeFile(workspacePath, 'b.ts', 'b'.repeat(1024 * 1024 + 1));
    writeFile(workspacePath, 'c.ts', 'small');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const read = fs.promises.readFile;
    let active = 0, peak = 0;
    jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      active++; peak = Math.max(peak, active);
      try { return await Reflect.apply(read, fs.promises, args); } finally { active--; }
    });
    const options = { workspacePath, readMode: 'strict' as const,
      strictVerification: { expectedRawHash: (relative: string) => expected.get(relative), hashConcurrency: 16 as const } };
    const result = await produceDiscoveryManifest(options);
    expect(result.generation_fingerprint).toBe(baseline.generation_fingerprint);
    expect(peak).toBe(1);
    const large = path.join(workspacePath, 'b.ts');
    const stats = fs.statSync(large);
    const fd = fs.openSync(large, 'r+');
    try { fs.writeSync(fd, Buffer.from('X'), 0, 1, 123456); } finally { fs.closeSync(fd); }
    fs.utimesSync(large, stats.atime, stats.mtime);
    await expect(produceDiscoveryManifest(options)).rejects.toThrow('does not match');
    expect(active).toBe(0);
  });

  it('rejects unexpected paths before reading them and disallows best-effort proof', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'z.ts', 'known');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    writeFile(workspacePath, 'a.ts', 'unexpected');
    const read = jest.spyOn(fs.promises, 'readFile');
    const strictVerification = { expectedRawHash: (relative: string) => expected.get(relative), hashConcurrency: 8 as const };
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict', strictVerification })).rejects.toThrow('unexpected eligible path');
    expect(read).not.toHaveBeenCalled();
    await expect(produceDiscoveryManifest({ workspacePath, strictVerification })).rejects.toThrow('requires strict discovery');
    expect(read).not.toHaveBeenCalled();
  });

  it('drains the proof read batch on cancellation without reading later paths', async () => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 20; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'raw');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const controller = new AbortController();
    const read = fs.promises.readFile;
    let active = 0;
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      active++;
      try {
        controller.abort();
        return await Reflect.apply(read, fs.promises, args);
      } finally { active--; }
    });
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { expectedRawHash: relative => expected.get(relative), signal: controller.signal, hashConcurrency: 8 } }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(spy).toHaveBeenCalledTimes(8);
    expect(active).toBe(0);
  });

  it('cancels after the proof metadata batch before starting any source read', async () => {
    const workspacePath = createTempWorkspace();
    for (let i = 0; i < 20; i++) writeFile(workspacePath, 'x' + String(i).padStart(2, '0') + '.ts', 'raw');
    const baseline = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    const expected = new Map(baseline.files.map(file => [file.path, file.hash]));
    const controller = new AbortController();
    const inspect = fs.promises.lstat;
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      controller.abort();
      return await Reflect.apply(inspect, fs.promises, args);
    });
    const read = jest.spyOn(fs.promises, 'readFile');
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict',
      strictVerification: { expectedRawHash: relative => expected.get(relative), signal: controller.signal, hashConcurrency: 16 } }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(read).not.toHaveBeenCalled();
  });

  it('settles in-flight strict reads before rejecting a failed batch and never starts the next', async () => {
    const workspacePath = createTempWorkspace();
    for (const name of ['a', 'b', 'c', 'd', 'e']) writeFile(workspacePath, name + '.ts', name);
    const read = fs.promises.readFile;
    const finished: string[] = [];
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const name = path.basename(String(args[0]));
      if (name === 'a.ts') throw new Error('read failed');
      await new Promise<void>(resolve => setImmediate(resolve));
      const value = await Reflect.apply(read, fs.promises, args);
      finished.push(name);
      return value;
    });
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict' })).rejects.toThrow('Incomplete discovery');
    expect(spy).toHaveBeenCalledTimes(4);
    expect(finished.sort()).toEqual(['b.ts', 'c.ts', 'd.ts']);
  });

  it('drains failed strict metadata checks without opening any pending file', async () => {
    const workspacePath = createTempWorkspace();
    for (const name of ['a', 'b', 'c', 'd', 'e']) writeFile(workspacePath, name + '.ts', name);
    const read = jest.spyOn(fs.promises, 'readFile');
    const inspect = fs.promises.lstat;
    const finished: string[] = [];
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const name = path.basename(String(args[0]));
      if (name === 'a.ts') throw new Error('metadata unavailable');
      await new Promise<void>(resolve => setImmediate(resolve));
      const result = await Reflect.apply(inspect, fs.promises, args);
      finished.push(name);
      return result;
    });
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict' })).rejects.toThrow('Incomplete discovery');
    expect(finished.sort()).toEqual(['b.ts', 'c.ts', 'd.ts']);
    expect(read).not.toHaveBeenCalled();
  });

  it('fails closed on an unknown directory entry before launching a partial batch', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'a.ts', 'a');
    writeFile(workspacePath, 'b.ts', 'b');
    const isFile = fs.Dirent.prototype.isFile;
    jest.spyOn(fs.Dirent.prototype, 'isFile').mockImplementation(function (this: fs.Dirent) {
      return this.name !== 'b.ts' && isFile.call(this);
    });
    const read = jest.spyOn(fs.promises, 'readFile');
    const inspect = jest.spyOn(fs.promises, 'lstat').mockRejectedValue(new Error('entry type unknown'));
    await expect(produceDiscoveryManifest({ workspacePath, readMode: 'strict' })).rejects.toThrow('entry type unknown');
    expect(inspect).toHaveBeenCalledWith(path.join(workspacePath, 'b.ts'));
    expect(read).not.toHaveBeenCalled();
  });

  it('preserves serial reads without extra size checks in sparse directories', async () => {
    const workspacePath = createTempWorkspace();
    for (const name of ['a', 'b', 'c']) writeFile(workspacePath, name + '/index.ts', name);
    const inspect = jest.spyOn(fs.promises, 'lstat');
    const expected = await produceDiscoveryManifest({ workspacePath });
    const serialChecks = inspect.mock.calls.length; // Dirent type may be unknown.
    inspect.mockClear();
    const actual = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    expect(stripGeneratedAt(actual)).toEqual(stripGeneratedAt(expected));
    expect(inspect).toHaveBeenCalledTimes(serialChecks);
  });

  it('does not overlap oversized source reads in strict scans', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'a.ts', 'a');
    writeFile(workspacePath, 'b.ts', 'b'.repeat(1024 * 1024 + 1));
    writeFile(workspacePath, 'c.ts', 'c');
    const expected = await produceDiscoveryManifest({ workspacePath });
    const read = fs.promises.readFile;
    let pending = 0;
    let peak = 0;
    jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      peak = Math.max(peak, ++pending);
      try {
        return await Reflect.apply(read, fs.promises, args);
      } finally {
        pending--;
      }
    });
    const actual = await produceDiscoveryManifest({ workspacePath, readMode: 'strict' });
    expect(stripGeneratedAt(actual)).toEqual(stripGeneratedAt(expected));
    expect(peak).toBe(1);
  });

  it('includes eligible files and excludes default-excluded directories/patterns', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'src/index.ts', 'export const a = 1;\n');
    writeFile(workspacePath, 'node_modules/pkg/index.js', 'module.exports = {};\n');
    writeFile(workspacePath, 'dist/index.js', 'console.log(1);\n');
    writeFile(workspacePath, 'notes.log', 'debug output\n');

    const manifest = await produceDiscoveryManifest({ workspacePath });

    expect(manifest.files.map((entry) => entry.path)).toEqual(['src/index.ts']);
    expect(manifest.file_count).toBe(1);
    expect(manifest.manifest_version).toBe(1);
  });

  it('discovers source under packages without scanning dependencies or generated files', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, '.gitignore', '/packages/generated/\n');
    writeFile(workspacePath, 'packages/web/src/index.ts', 'export const web = 1;\n');
    writeFile(workspacePath, 'packages/web/node_modules/dep/index.js', 'module.exports = {};\n');
    writeFile(workspacePath, 'packages/web/dist/index.js', 'console.log(1);\n');
    writeFile(workspacePath, 'packages/generated/index.ts', 'export const generated = true;\n');

    const manifest = await produceDiscoveryManifest({ workspacePath });
    expect(manifest.files.map((entry) => entry.path).filter((file) => file.startsWith('packages/')))
      .toEqual(['packages/web/src/index.ts']);
  });

  it('honors negation to re-include a file excluded by an earlier pattern', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, '.gitignore', ['*.log', '!keep.log'].join('\n'));
    writeFile(workspacePath, 'debug.log', 'debug\n');
    writeFile(workspacePath, 'keep.log', 'keep\n');

    // .log is not an eligible extension by default, so use a custom pattern
    // scenario via additionalPatterns/eligible name instead: rely on a
    // recognized extension so eligibility does not mask the ignore-rule result.
    writeFile(workspacePath, 'debug.md', 'debug\n');
    writeFile(workspacePath, 'keep.md', 'keep\n');
    fs.writeFileSync(
      path.join(workspacePath, '.gitignore'),
      ['*.md', '!keep.md'].join('\n'),
      'utf-8'
    );

    const manifest = await produceDiscoveryManifest({ workspacePath });

    const paths = manifest.files.map((entry) => entry.path);
    expect(paths).toContain('keep.md');
    expect(paths).not.toContain('debug.md');
  });

  it('anchors rooted patterns to the workspace root only', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, '.gitignore', '/root-only.md\n');
    writeFile(workspacePath, 'root-only.md', 'root\n');
    writeFile(workspacePath, 'nested/root-only.md', 'nested\n');

    const manifest = await produceDiscoveryManifest({ workspacePath });
    const paths = manifest.files.map((entry) => entry.path);

    expect(paths).not.toContain('root-only.md');
    expect(paths).toContain('nested/root-only.md');
  });

  it('excludes an entire directory subtree for directory-only patterns', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, '.gitignore', 'generated/\n');
    writeFile(workspacePath, 'generated/deep/output.md', 'generated\n');
    writeFile(workspacePath, 'kept/output.md', 'kept\n');

    const manifest = await produceDiscoveryManifest({ workspacePath });
    const paths = manifest.files.map((entry) => entry.path);

    expect(paths).not.toContain('generated/deep/output.md');
    expect(paths).toContain('kept/output.md');
  });

  it('reads a custom ignore file when requested', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, '.customignore', 'secret-*.md\n');
    writeFile(workspacePath, 'secret-notes.md', 'secret\n');
    writeFile(workspacePath, 'public-notes.md', 'public\n');

    const withoutCustom = await produceDiscoveryManifest({ workspacePath });
    const withCustom = await produceDiscoveryManifest({
      workspacePath,
      ignore: { extraIgnoreFileNames: ['.customignore'] },
    });

    expect(withoutCustom.files.map((entry) => entry.path)).toContain('secret-notes.md');
    expect(withCustom.files.map((entry) => entry.path)).not.toContain('secret-notes.md');
    expect(withCustom.files.map((entry) => entry.path)).toContain('public-notes.md');
  });

  it('excludes hidden files/directories by default and keeps the allowlist', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, '.hidden-secrets.md', 'secret\n');
    writeFile(workspacePath, '.hidden-dir/nested.md', 'nested\n');
    writeFile(workspacePath, '.editorconfig', 'root = true\n');
    writeFile(workspacePath, 'visible.md', 'visible\n');

    const manifest = await produceDiscoveryManifest({ workspacePath });
    const paths = manifest.files.map((entry) => entry.path);

    expect(paths).not.toContain('.hidden-secrets.md');
    expect(paths).not.toContain('.hidden-dir/nested.md');
    expect(paths).toContain('.editorconfig');
    expect(paths).toContain('visible.md');
  });

  it('never follows or indexes symlinked files or directories', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'real/target.md', 'real content\n');
    writeFile(workspacePath, 'real-dir/inner.md', 'inner content\n');

    fs.symlinkSync(path.join(workspacePath, 'real', 'target.md'), path.join(workspacePath, 'link.md'));
    fs.symlinkSync(path.join(workspacePath, 'real-dir'), path.join(workspacePath, 'link-dir'), 'dir');

    const manifest = await produceDiscoveryManifest({ workspacePath });
    const paths = manifest.files.map((entry) => entry.path);

    expect(paths).toContain('real/target.md');
    expect(paths).toContain('real-dir/inner.md');
    expect(paths).not.toContain('link.md');
    expect(paths).not.toContain('link-dir/inner.md');
  });

  it('scopes discovery to explicit subroots while keeping workspace-relative paths', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'src/inside.md', 'inside\n');
    writeFile(workspacePath, 'docs/outside.md', 'outside\n');

    const { files } = await runFullDiscovery({
      workspacePath,
      indexingRoots: [path.join(workspacePath, 'src')],
    });

    expect(files.map((entry) => entry.path)).toEqual(['src/inside.md']);
  });

  it('produces deterministic fingerprints for an unchanged workspace', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'src/a.md', 'a\n');
    writeFile(workspacePath, 'src/b.md', 'b\n');

    const first = await produceDiscoveryManifest({ workspacePath });
    const second = await produceDiscoveryManifest({ workspacePath });

    expect(stripGeneratedAt(first)).toEqual(stripGeneratedAt(second));
  });

  it('changes the generation fingerprint (but not schema/source) when file content mutates', async () => {
    const workspacePath = createTempWorkspace();
    writeFile(workspacePath, 'src/a.md', 'original\n');

    const before = await produceDiscoveryManifest({ workspacePath });
    writeFile(workspacePath, 'src/a.md', 'mutated\n');
    const after = await produceDiscoveryManifest({ workspacePath });

    expect(after.schema_fingerprint).toBe(before.schema_fingerprint);
    expect(after.source_fingerprint).toBe(before.source_fingerprint);
    expect(after.generation_fingerprint).not.toBe(before.generation_fingerprint);
    expect(after.files.map((f) => f.path)).toEqual(before.files.map((f) => f.path));
  });

  describe('applyIncrementalDiscovery', () => {
    it('matches a full re-discovery after an add', async () => {
      const workspacePath = createTempWorkspace();
      writeFile(workspacePath, 'src/a.md', 'a\n');
      const baseline = await produceDiscoveryManifest({ workspacePath });

      writeFile(workspacePath, 'src/b.md', 'b\n');
      const viaFull = await produceDiscoveryManifest({ workspacePath });
      const viaIncremental = await applyIncrementalDiscovery(baseline, workspacePath, {
        added: ['src/b.md'],
      });

      expect(stripGeneratedAt(viaIncremental)).toEqual(stripGeneratedAt(viaFull));
    });

    it('matches a full re-discovery after a delete', async () => {
      const workspacePath = createTempWorkspace();
      writeFile(workspacePath, 'src/a.md', 'a\n');
      writeFile(workspacePath, 'src/b.md', 'b\n');
      const baseline = await produceDiscoveryManifest({ workspacePath });

      fs.rmSync(path.join(workspacePath, 'src', 'b.md'));
      const viaFull = await produceDiscoveryManifest({ workspacePath });
      const viaIncremental = await applyIncrementalDiscovery(baseline, workspacePath, {
        removed: ['src/b.md'],
      });

      expect(stripGeneratedAt(viaIncremental)).toEqual(stripGeneratedAt(viaFull));
    });

    it('matches a full re-discovery after a mutate', async () => {
      const workspacePath = createTempWorkspace();
      writeFile(workspacePath, 'src/a.md', 'original\n');
      const baseline = await produceDiscoveryManifest({ workspacePath });

      writeFile(workspacePath, 'src/a.md', 'mutated content\n');
      const viaFull = await produceDiscoveryManifest({ workspacePath });
      const viaIncremental = await applyIncrementalDiscovery(baseline, workspacePath, {
        mutated: ['src/a.md'],
      });

      expect(stripGeneratedAt(viaIncremental)).toEqual(stripGeneratedAt(viaFull));
      expect(viaIncremental.generation_fingerprint).not.toBe(baseline.generation_fingerprint);
    });

    it('drops an added path that is not eligible (e.g. ignored) rather than including it', async () => {
      const workspacePath = createTempWorkspace();
      writeFile(workspacePath, 'src/a.md', 'a\n');
      const baseline = await produceDiscoveryManifest({ workspacePath });

      writeFile(workspacePath, 'dist/build.md', 'build\n');
      const viaIncremental = await applyIncrementalDiscovery(baseline, workspacePath, {
        added: ['dist/build.md'],
      });

      expect(viaIncremental.files.map((f) => f.path)).not.toContain('dist/build.md');
    });
  });
});
