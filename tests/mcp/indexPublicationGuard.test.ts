import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { JsonIndexStateStore } from '../../src/mcp/indexStateStore.js';

describe('index publication across processes', () => {
  let root: string;
  let store: JsonIndexStateStore;
  const state = (tag: string) => ({ version: 1, updated_at: tag, files: {} });
  const assertSave = { throwOnError: true };
  const worker = new URL('../../src/mcp/indexStateStore.ts', import.meta.url).href;
  // The child imports the implementation being tested, including on a clean
  // checkout without dist. Only the path of this synthetic fixture is shared.
  const runChild = (revision: string | null, die = false) => {
    const code = `import { JsonIndexStateStore } from ${JSON.stringify(worker)};
      const store = new JsonIndexStateStore(${JSON.stringify(root)});
      try {
        store.save({ version: 1, updated_at: 'child', files: {} }, {
          throwOnError: true, expectedRevision: ${JSON.stringify(revision)},
          beforePublish: () => { ${die ? 'process.exit(29)' : ''} }
        });
      } catch (error) { console.error(error.message); process.exitCode = 3; }`;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 25_000 });
    if (r.error) throw r.error;
    return r;
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-index-publish-'));
    store = new JsonIndexStateStore(root);
    store.save(state('before'), assertSave);
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('excludes another process in the gap after validation and before rename', () => {
    const original = store.revision();
    let rejected = false;
    store.save(state('first'), { ...assertSave, expectedRevision: original, beforePublish: () => {
      const other = runChild(original);
      expect(other.status).toBe(3);
      expect(other.stderr).toMatch(/busy/i);
      rejected = true;
    } });
    expect(rejected).toBe(true);
    expect(store.load().updated_at).toBe('first');
    const stale = runChild(original);
    expect(stale.status).toBe(3);
    expect(stale.stderr).toMatch(/index changed/i);
    const fresh = runChild(store.revision());
    expect(fresh.status).toBe(0);
    expect(store.load().updated_at).toBe('child');
  }, 90_000);

  it('preserves a committed generation across a crashed writer and can publish after restart', () => {
    const original = store.revision();
    expect(runChild(original, true).status).toBe(29);
    expect(fs.readdirSync(root).filter(name => name.startsWith('.context-engine-index-state.json.'))).toHaveLength(1);
    const restarted = new JsonIndexStateStore(root);
    expect(restarted.revision()).toBe(original);
    expect(restarted.load().updated_at).toBe('before');
    restarted.save(state('after-crash'), { ...assertSave, expectedRevision: original });
    expect(restarted.load().updated_at).toBe('after-crash');
    expect(fs.readdirSync(root).filter(name => name.startsWith('.context-engine-index-state.json.'))).toEqual([]);
    expect(fs.readdirSync(path.join(root, '.context-engine-index-claims'))).toEqual([]);
  }, 45_000);

  it('blocks a reentrant unguarded write and releases the claim when validation throws', () => {
    const original = store.revision();
    expect(() => store.save(state('canceled'), { ...assertSave, expectedRevision: original, beforePublish: () => {
      expect(() => store.save(state('nested'), assertSave)).toThrow(/busy/i);
      throw new Error('fixture cancellation');
    } })).toThrow('fixture cancellation');
    expect(store.revision()).toBe(original);
    expect(fs.readdirSync(path.join(root, '.context-engine-index-claims'))).toEqual([]);
    store.save(state('resumed'), { ...assertSave, expectedRevision: original });
    expect(store.load().updated_at).toBe('resumed');
  });

  it('retains ownership on failed release, does not authorize a second writer, then reclaims after exit', () => {
    const rev = store.revision();
    const code = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      import { JsonIndexStateStore } from ${JSON.stringify(worker)};
      const store = new JsonIndexStateStore(${JSON.stringify(root)});
      const unlink = fs.unlinkSync;
      fs.unlinkSync = (file, ...args) => {
        if (String(file).includes('.context-engine-index-claims')) {
          throw Object.assign(new Error('fixture unlink failed'), { code: 'EACCES' });
        }
        return unlink(file, ...args);
      };
      syncBuiltinESMExports();
      try {
        store.save({ version: 1, updated_at: 'committed', files: {} }, { throwOnError: true, expectedRevision: ${JSON.stringify(rev)} });
        process.exitCode = 9;
      } catch (error) { console.log(error.message); }
      finally { fs.unlinkSync = unlink; syncBuiltinESMExports(); }
      try { store.save({ version: 1, updated_at: 'illicit', files: {} }, { throwOnError: true }); process.exitCode = 8; }
      catch (error) { console.log(error.message); }`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 25_000 });
    expect(child.status).toBe(0);
    expect(child.stdout).toMatch(/claim cleanup failed/i);
    expect(child.stdout).toMatch(/publication is busy/i);
    expect(store.load().updated_at).toBe('committed');
    expect(fs.readdirSync(path.join(root, '.context-engine-index-claims'))).toHaveLength(1);
    store.save(state('repaired'), { ...assertSave, expectedRevision: store.revision() });
    expect(store.load().updated_at).toBe('repaired');
    expect(fs.readdirSync(path.join(root, '.context-engine-index-claims'))).toEqual([]);
  }, 45_000);

  it('does not reclaim unverifiable claims, even when old', () => {
    const guard = path.join(root, '.context-engine-index-claims');
    const unknown = path.join(guard, 'foreign-or-unknown');
    fs.writeFileSync(unknown, '');
    fs.utimesSync(unknown, new Date(0), new Date(0));
    expect(() => store.save(state('unexpected'), assertSave)).toThrow(/busy/i);
    expect(store.load().updated_at).toBe('before');
    expect(fs.readdirSync(guard)).toEqual(['foreign-or-unknown']);
  });
});
