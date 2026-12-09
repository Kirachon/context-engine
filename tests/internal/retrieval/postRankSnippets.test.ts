import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ContextServiceClient, SearchResult } from '../../../src/mcp/serviceClient.js';
import { FEATURE_FLAGS } from '../../../src/config/features.js';
import { internalRetrieveCode } from '../../../src/internal/handlers/retrieval.js';
import { setInternalCache } from '../../../src/internal/handlers/performance.js';
import { expandRankedSnippets } from '../../../src/internal/retrieval/postRankSnippets.js';

import { handleCodebaseRetrieval } from '../../../src/mcp/tools/codebaseRetrieval.js';
import { validateStructuredContent } from '../../../src/mcp/utils/outputSchemaContract.js';

describe('post-ranking snippet presentation', () => {
  let workspace: string;
  const origFlag = FEATURE_FLAGS.retrieval_snippet_expansion_v1;
  const origKill = FEATURE_FLAGS.rollout_kill_switch;
  const anchor = '  return sendVerifiedValue(context);';
  const query = 'normalizeInvoiceAmount currencyCode';
  const evidence = '  return normalizeInvoiceAmount(input.currencyCode);';
  const body = ['function demo(context) {', anchor, '}', ...Array(40).fill('// neutral'), '// 雪', evidence, '}'].join('\n');
  let r: SearchResult, client: ContextServiceClient;
  const write = (name: string, file: string) => {
    fs.mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    fs.writeFileSync(path.join(workspace, name), file);
  };
  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-ranked-snippet-'));
    write('src/demo.ts', body);
    r = { path: 'src/demo.ts', lines: '2-2', content: anchor.trim(), score: 0.78,
      retrievedAt: new Date(Date.now() + 1000).toISOString(), matchType: 'keyword' };
    client = { getWorkspacePath: () => workspace, getActiveRetrievalProviderId: () => 'local_native',
      getRootsManager: () => null, semanticSearch: jest.fn(async () => [r]) } as unknown as ContextServiceClient;
  });
  afterEach(() => {
    FEATURE_FLAGS.retrieval_snippet_expansion_v1 = origFlag;
    FEATURE_FLAGS.rollout_kill_switch = origKill;
    setInternalCache(undefined);
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  it('expands whole lines, preserves ranked row identities and does not mutate input', async () => {
    const unknown = { ...r, lines: undefined };
    const rows = [unknown, Object.freeze({ ...r })];
    const after = await expandRankedSnippets(query, rows, client, { maxOutputLength: 800 });
    expect(after[0]).toBe(unknown);
    expect(after[1]).toEqual({ ...r, related_snippets: expect.any(Array) });
    const extra = after[1].related_snippets![0];
    expect(extra.content).toContain(evidence);
    const [lo, hi] = extra.lines.split('-').map(Number);
    expect(lo).toBeGreaterThan(2);
    expect(extra.content).toBe(body.split('\n').slice(lo-1,hi).join('\n'));
    expect(rows[1].content).toBe(anchor.trim());
  });
  it('can complete a shortened native chunk without extending past its declared range', async () => {
    const indexed = { ...r, lines: '1-2', chunkId: r.path+'#L1-L2' };
    const [after] = await expandRankedSnippets(query, [indexed], client);
    expect(after).toEqual({ ...indexed, related_snippets: expect.any(Array) });
    const other = { ...r, chunkId: 'opaque-provider-id' };
    expect((await expandRankedSnippets(query, [other], client))[0]).toBe(other);
  });
  it('checks retained evidence, current timestamps, scope, cancellation and client roots', async () => {
    const stale = { ...r, retrievedAt: '2001-01-01T00:00:00.000Z' };
    const fabricated = { ...r, content: 'the source no longer contains this anchor' };
    const wrongRange = { ...r, lines: '9999-9999' };
    const rows = [stale, fabricated, wrongRange];
    expect(await expandRankedSnippets(query, rows, client)).toEqual(rows);
    expect(await expandRankedSnippets(query, [r], client, { excludePaths: ['src/**'] })).toEqual([r]);
    expect(await expandRankedSnippets(query, [r], client, { signal: AbortSignal.abort() })).toEqual([r]);
    client.getRootsManager = () => ({ isRelativePathAllowed: () => false } as never);
    expect(await expandRankedSnippets(query, [r], client)).toEqual([r]);
  });
  it('supports Windows-style relative result paths but preserves returned spelling', async () => {
    const windows = { ...r, path: 'src\\demo.ts' };
    const [hit] = await expandRankedSnippets(query, [windows], client);
    expect(hit.path).toBe(windows.path);
    expect(hit.related_snippets?.[0].content).toContain(evidence);
    for (const bad of ['../src/demo.ts', 'some/../src/demo.ts', 'C:\\src\\demo.ts', '\\\\server\\share\\demo.ts']) {
      const invalid = { ...r, path: bad };
      expect((await expandRankedSnippets(query, [invalid], client))[0]).toBe(invalid);
    }
  });
  it('skips ignored, binary, oversize and generated sources', async () => {
    for(const [p, file] of [['src/ignore.ts', body],['generated/g.ts',body],['src/large.ts',body+'a'.repeat(140000)],['src/bytes.ts',body+'\0']]) write(p, file);
    write('.contextignore','src/ignore.ts\n');
    const rows = ['src/ignore.ts','generated/g.ts','src/large.ts','src/bytes.ts'].map(p=>({...r,path:p}));
    expect(await expandRankedSnippets(query,rows,client)).toEqual(rows);
  });
  it('does not read through a symlinked ancestor', async () => {
    if (process.platform === 'win32') return; // Windows symlink creation can need privileges.
    fs.symlinkSync(path.join(workspace,'src'),path.join(workspace,'alias'),'dir');
    const link = { ...r, path:'alias/demo.ts' };
    expect((await expandRankedSnippets(query,[link],client))[0]).toBe(link);
  });
  it('discards every supplement if the ignore policy changes during the read', async () => {
    let added = false;
    client.getRootsManager = () => ({ isRelativePathAllowed: () => {
      if (!added) { added = true; write('.contextignore','src/demo.ts'); }
      return true;
    } } as never);
    expect((await expandRankedSnippets(query,[r],client))[0]).toBe(r);
    expect(added).toBe(true);
  });
  it('fails closed on unreadable policy or unknown provider', async () => {
    fs.mkdirSync(path.join(workspace,'.gitignore'));
    expect((await expandRankedSnippets(query,[r],client))[0]).toBe(r);
    fs.rmdirSync(path.join(workspace,'.gitignore'));
    client.getActiveRetrievalProviderId = () => { throw new Error('Unavailable'); };
    expect((await expandRankedSnippets(query,[r],client))[0]).toBe(r);
  });
  it('reserves all original evidence before spending spare UTF-8 bytes', async () => {
    write('src/demo.ts', body);
    const rows = [{...r}, {...r}];
    const baseline = rows.reduce((n,row)=>n+Buffer.byteLength(row.content),0);
    for (const cap of [baseline-1, baseline, baseline+25, baseline+150]) {
      const out = await expandRankedSnippets(query, rows, client, {maxOutputLength:cap});
      expect(out.map(row=>row.path)).toEqual(rows.map(row=>row.path));
      expect(out.reduce((n,row)=>n+Buffer.byteLength(row.content)+(row.related_snippets??[]).reduce((a,s)=>a+Buffer.byteLength(s.content),0),0)).toBeLessThanOrEqual(Math.max(cap,baseline));
      out.forEach(row=>expect(row.content).toContain(anchor.trim()));
    }
  });
  it('limits work to the first eight ranked rows', async () => {
    const rows = Array.from({length:10},(_,i)=>{ const name='src/demo'+i+'.ts'; write(name,body); return {...r,path:name}; });
    const out = await expandRankedSnippets(query,rows,client);
    expect(out).toHaveLength(10);
    expect(out[7].related_snippets?.[0].content).toContain(evidence);
    expect(out[8]).toBe(rows[8]);
  });
  it('validates enriched full MCP output and omits supplements from compact and untrusted input', async () => {
    FEATURE_FLAGS.retrieval_snippet_expansion_v1 = true;
    FEATURE_FLAGS.rollout_kill_switch = false;
    Object.assign(client, {getIndexStatus:()=>({workspace,status:'idle',lastIndexed:null,fileCount:1,isStale:false}),getLastSearchDiagnostics:()=>null});
    const result = async (compact:boolean) => {
      const reply = await handleCodebaseRetrieval({query,compact,response_version:'v2'} as never,client);
      expect(validateStructuredContent('codebase_retrieval',reply.structuredContent).valid).toBe(true);
      return (reply.structuredContent as any).results[0];
    };
    expect((await result(false)).related_snippets[0].content).toContain(evidence);
    expect((await result(true)).related_snippets).toBeUndefined();
    FEATURE_FLAGS.rollout_kill_switch = true;
    expect((await internalRetrieveCode(query,client)).results[0].related_snippets).toBeUndefined();
    FEATURE_FLAGS.rollout_kill_switch = false;
    FEATURE_FLAGS.retrieval_snippet_expansion_v1 = false;
    r.related_snippets = [{content:'unverified',lines:'9-9'}];
    expect((await result(false)).related_snippets).toBeUndefined();
  });
  it('uses one raw memo entry for expanded and compact requests; rechecks new ignores on hits', async () => {
    const cache = new Map<string, unknown>();
    setInternalCache({get: (k:string)=>cache.get(k),set:(k:string,v:unknown)=>cache.set(k,v)} as never);
    FEATURE_FLAGS.retrieval_snippet_expansion_v1 = true;
    FEATURE_FLAGS.rollout_kill_switch = false;
    const opts = {topK:1,enableExpansion:false,enableLexical:false,enableFusion:false,enableRerank:false};
    const first = await internalRetrieveCode(query,client,opts);
    const compact = await internalRetrieveCode(query,client,{...opts,expandSnippets:false});
    expect(first.results[0].related_snippets?.[0].content).toContain(evidence);
    expect(compact.results[0].related_snippets).toBeUndefined();
    expect(compact.flow?.metadata.cacheHit).toBe(true);
    write('.gitignore','src/demo.ts');
    const again = await internalRetrieveCode(query,client,opts);
    expect(again.results[0].related_snippets).toBeUndefined();
    expect(again.flow?.metadata.cacheHit).toBe(true);
    expect(cache.size).toBe(1);
  });
});

