import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { handleGetContext } from '../../src/mcp/tools/context.js';
import { handleCodebaseRetrieval } from '../../src/mcp/tools/codebaseRetrieval.js';
import { handleSemanticSearch } from '../../src/mcp/tools/search.js';

function makePreviewSource() {
  let source = 'export const previewBoundaryProbe = "';
  source += 'a'.repeat(239 - source.length) + '🪴';
  source += 'b'.repeat(299 - source.length) + '😀';
  return source + 'c'.repeat(150) + '";';
}

describe('offline Unicode keyword snippets and prompt budgets', () => {
  const flags = { ...FEATURE_FLAGS };
  const env = {
    CE_RETRIEVAL_PROVIDER: 'local_native', CONTEXT_ENGINE_OFFLINE_ONLY: '1', CE_PERF_PROFILE: 'fast',
    CE_INTERNAL_REQUEST_CACHE: 'false', CE_WATCHER_POLICY_REFRESH: 'false',
    CE_FAST_EXACT_GRAPH_RESCUE: 'false',
  };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  const fixtures: Record<string, string> = {
    'a.ts': ('export function distractor() { return "' + 'f🪴z'.repeat(240) + '"; }\r\n').repeat(3) + 'export const dispatchCap = 87;\r\n',
    'b.ts': '//' + 'İ'.repeat(500) + ' \r\nexport const voucherWindow = 31;\r\n',
    'c.ts': '// Cafe\u0301 and 🌀\r\nexport const laneCutoff = 12;\r\n',
    'd.ts': 'export const settlementDelay = 47;\n',
    'preview.ts': makePreviewSource(),
  };
  let root: string;
  let client: ContextServiceClient;
  beforeAll(async () => {
    Object.assign(process.env, env);
    Object.assign(FEATURE_FLAGS, {
      index_state_store: true, retrieval_request_memo_v2: false, rollout_kill_switch: false,
      retrieval_sqlite_fts5_v1: false, retrieval_chunk_search_v1: false, retrieval_lancedb_v1: false,
      retrieval_hybrid_v1: false,
    });
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ce-keyword-unicode-'));
    for (const [file, text] of Object.entries(fixtures)) fs.writeFileSync(path.join(root, file), text, 'utf8');
    client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    expect(client.getIndexStatus().isStale).toBe(false);
  });
  afterAll(() => {
    Object.assign(FEATURE_FLAGS, flags);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (root && path.basename(root).startsWith('ce-keyword-unicode-')) fs.rmSync(root, { recursive:true, force:true });
  });

  function checkSource(file: string, text: string, lines: string) {
    const original=fixtures[file];
    expect(original).toBeDefined();
    const [first,last]=lines.split('-').map(Number);
    const sourceRange=original.split('\n').slice(first-1,last).join('\n');
    const bytes=Buffer.from(text, 'utf8');
    expect(bytes.toString('utf8')).toEqual(text);
    expect(Buffer.from(sourceRange, 'utf8').includes(bytes)).toBe(true);
  }

  it('returns the actual matched assignment from long/supplementary and case-folded input', async () => {
    for (const [q,file,value] of [['dispatchCap','a.ts','87'],['voucherWindow','b.ts','31'],['laneCutoff','c.ts','12'],['settlementDelay','d.ts','47']]) {
      const hits=await client.localKeywordSearch(q, 5, { bypassCache:true });
      const hit=hits.find(r => r.path===file);
      expect(hit?.content).toContain(q+' = '+value);
      checkSource(file,hit!.content,hit!.lines!);
    }
    expect(await client.localKeywordSearch('MissingQuasarProbe000', 5, { bypassCache:true })).toEqual([]);
  });

  it('keeps both actual compact codebase and semantic preview strings UTF-8 intact', async () => {
    const query = 'previewBoundaryProbe';
    const compact = await handleCodebaseRetrieval({ query, top_k: 1, response_version: 'v2', compact: true }, client);
    const preview = compact.structuredContent!.results[0].preview!;
    expect(preview).toEqual(fixtures['preview.ts'].slice(0, 239));
    expect(Buffer.from(preview, 'utf8').toString('utf8')).toBe(preview);
    const semantic = await handleSemanticSearch({ query, top_k: 1, bypass_cache: true }, client);
    const snippet = semantic.structuredContent!.file_groups[0].snippets[0];
    expect(snippet.preview).toEqual(fixtures['preview.ts'].slice(0, 299) + '...');
    expect(Buffer.from(snippet.preview, 'utf8').toString('utf8')).toBe(snippet.preview);
    checkSource('preview.ts', snippet.content!, snippet.lines!);
  });

  it('keeps the four assignments exact through context packs at low and large token budgets', async () => {
    const query='dispatchCap voucherWindow laneCutoff settlementDelay';
    for (const budget of [500,1000,4000]) {
      const result=await handleGetContext({
        query,max_files:4,token_budget:budget,include_context_pack:true,bypass_cache:true,include_related:false,
      },client);
      const v=result.structuredContent!;
      expect(v.stats.total_files).toBe(4);
      expect(v.stats.total_tokens).toBeLessThanOrEqual(budget);
      const pack=v.context_pack!;
      expect(pack.token_budget.used).toBeLessThanOrEqual(budget);
      expect(pack.items.reduce((n,i)=>n+i.token_count,0)).toBe(pack.token_budget.used);
      for (const f of v.files) for (const s of f.snippets) checkSource(f.path,s.text,s.lines);
      const snippets=pack.items.filter(i=>i.kind==='snippet');
      for (const s of snippets) checkSource(s.path!,s.content,s.lines!);
      for (const match of ['dispatchCap = 87','voucherWindow = 31','laneCutoff = 12','settlementDelay = 47'])
        expect(snippets.some(s=>s.content.includes(match))).toBe(true);
    }
  });
});
