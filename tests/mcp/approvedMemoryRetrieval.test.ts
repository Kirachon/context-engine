import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleAddMemory, handleListMemories, persistMemoryEntry } from '../../src/mcp/tools/memory.js';
import { internalContextBundle } from '../../src/internal/handlers/context.js';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { pathToFileURL } from 'node:url';

const opts = { maxFiles: 1, includeMemories: true, includeRelated: false };
const C = 'FictionalTungstenDecision';
const marker = (records: any) => JSON.stringify(records.memories ?? []);
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-approved-memories-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'hello.ts'), 'export const fixture = 1;');
  return root;
}
function destroy(root: string) { fs.rmSync(root, { recursive: true, force: true }); }

describe('dedicated approved memory retrieval', () => {
  const envNames = ['CONTEXT_ENGINE_OFFLINE_ONLY','CE_RETRIEVAL_PROVIDER'] as const;
  let prior: Record<string, string | undefined>;
  beforeEach(() => {
    prior = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
    process.env.CE_RETRIEVAL_PROVIDER = 'local_native';
  });
  afterEach(() => {
    for (const name of envNames) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
  });

  it('recalls new and same-size edited notes without source reindex, with cold restart and code-only exclusion', async () => {
    const root = fixture();
    try {
      const client = new ContextServiceClient(root);
      await client.indexWorkspace();
      const prior = client.getIndexStatus();
      const indexFiles = jest.spyOn(client, 'indexFiles');
      expect(marker(await internalContextBundle(C, client, opts))).not.toContain(C);
      const result = await persistMemoryEntry({ category:'facts', content:`${C} revisionA` }, client);
      expect(result).toMatchObject({ indexed:false, contextAvailable:true });
      expect(indexFiles).not.toHaveBeenCalled();
      expect(marker(await internalContextBundle(C, client, opts))).toContain('revisionA');
      expect(marker(await internalContextBundle(C, client, opts))).toContain('revisionA');
      const file = path.join(root, '.memories', 'facts.md');
      const stat = fs.statSync(file);
      fs.writeFileSync(file, fs.readFileSync(file,'utf8').replace('revisionA','revisionB'));
      fs.utimesSync(file, stat.atime, stat.mtime);
      const updated = marker(await internalContextBundle(C, client, opts));
      expect(updated).toContain('revisionB'); expect(updated).not.toContain('revisionA');
      expect(marker(await internalContextBundle(C, client, { ...opts, includeMemories:false }))).not.toContain(C);
      expect(JSON.stringify(await client.semanticSearch(C, 5))).not.toContain(C);
      expect(await client.indexFiles(['.memories/facts.md'])).toMatchObject({ indexed:0, skipped:1, errors:[] });
      expect(await client.indexFiles(['.MEMORIES/facts.md'])).toMatchObject({ indexed:0, skipped:1, errors:[] });
      expect(client.getIndexStatus().fileCount).toBe(prior.fileCount);
      expect(client.getIndexStatus().status).toBe(prior.status);
      await client.indexWorkspace();
      expect(client.getIndexStatus().fileCount).toBe(prior.fileCount);
      const cold = new ContextServiceClient(root);
      expect(marker(await internalContextBundle(C, cold, opts))).toContain('revisionB');
      fs.unlinkSync(file);
      expect(marker(await internalContextBundle(C, cold, opts))).not.toContain(C);
    } finally { destroy(root); }
  });

  it('honors current ignore policy, approved categories, roots, archive and secret scan', async () => {
    const root = fixture();
    try {
      const client = new ContextServiceClient(root);
      await handleAddMemory({ category:'decisions', content:`${C} current decision` }, client);
      await handleAddMemory({ category:'decisions', content:`${C} archived decision`, priority:'archive' }, client);
      fs.writeFileSync(path.join(root,'.memories','other.md'), `- ${C} unrelated hidden file`);
      fs.appendFileSync(path.join(root,'.memories','decisions.md'), `\n### [2026-12-27] Archive fixture\n- ${C} mixed archive\n- [META] PRIORITY: ARCHIVE\n- [meta] priority: helpful\n- [meta] updated_at: 2026-12-27T00:00:00Z\n`);
      const result = marker(await internalContextBundle(C, client, opts));
      expect(result).toContain('current decision');
      expect(result).not.toContain('archived decision');
      expect(result).not.toContain('mixed archive');
      expect(result).not.toContain('unrelated hidden file');
      expect(await handleListMemories({ category:'decisions' }, client)).toContain('archived decision');
      // Fictional synthetic token format, never a real credential.
      const fake = 'ghp_' + 'A'.repeat(36);
      await expect(handleAddMemory({category:'facts', content:`${C} token ${fake}`},client)).rejects.toThrow(/sensitive/i);
      fs.writeFileSync(path.join(root,'.memories','facts.md'), `- ${C} ${fake}\n`);
      expect(marker(await internalContextBundle(C, client, opts))).not.toContain(fake);
      expect(await handleListMemories({category:'facts'},client)).not.toContain(fake);
      fs.writeFileSync(path.join(root,'.contextignore'), '.memories/decisions.md\n');
      expect(marker(await internalContextBundle(C, client, opts))).not.toContain('current decision');
      await expect(handleAddMemory({category:'decisions',content:'blocked'},client)).rejects.toThrow(/policy/i);
      fs.unlinkSync(path.join(root,'.contextignore'));
      const manager = new RootsManager(root);
      // Roots are narrowed to the code subdirectory; hidden category is not a root grant.
      manager.configureFromClientCapabilities({roots:{listChanged:true}});
      client.setRootsManager(manager);
      await expect(internalContextBundle(C,client,opts)).rejects.toThrow(/access is unavailable/i);
      await expect(handleAddMemory({category:'decisions',content:'blocked'},client)).rejects.toThrow(/policy/i);
      manager.updateRoots([{uri:pathToFileURL(path.join(root,'src')).href}]);
      expect(marker(await internalContextBundle(C,client,opts))).not.toContain('current decision');
      await expect(handleAddMemory({category:'decisions',content:'blocked'},client)).rejects.toThrow(/policy/i);
    } finally { destroy(root); }
  });

  it('rejects symlink and oversized categories instead of writing through or returning hidden content', async () => {
    const root = fixture(), outside = fixture();
    try {
      const client = new ContextServiceClient(root);
      const target = path.join(outside,'facts.md');
      fs.writeFileSync(target,`- ${C} outside`);
      fs.mkdirSync(path.join(root,'.memories'));
      const link = path.join(root,'.memories','facts.md');
      fs.symlinkSync(target,link,'file');
      expect(marker(await internalContextBundle(C,client,opts))).not.toContain('outside');
      await expect(handleAddMemory({category:'facts',content:'blocked'},client)).rejects.toThrow(/unsafe/i);
      expect(fs.readFileSync(target,'utf8')).toBe(`- ${C} outside`);
      fs.unlinkSync(link); fs.linkSync(target, link);
      expect(marker(await internalContextBundle(C,client,opts))).not.toContain('outside');
      await expect(handleAddMemory({category:'facts',content:'blocked'},client)).rejects.toThrow(/unsafe/i);
      expect(() => client.readApprovedMemoryFile('.memories/facts.md', {strict:true})).toThrow(/unavailable/i);
      fs.unlinkSync(link); fs.writeFileSync(link, Buffer.from([0xff,0xfe]));
      expect(marker(await internalContextBundle(C,client,opts))).not.toContain(C);
      await expect(handleAddMemory({category:'facts',content:'blocked'},client)).rejects.toThrow();
      fs.unlinkSync(link); fs.writeFileSync(link, `${C} ${'z'.repeat(1024*1024)}`);
      expect(marker(await internalContextBundle(C,client,opts))).not.toContain(C);
      await expect(handleAddMemory({category:'facts',content:'blocked'},client)).rejects.toThrow(/oversized/i);
    } finally { destroy(root); destroy(outside); }
  });
});
