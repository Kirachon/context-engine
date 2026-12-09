import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContextServiceClient, type SearchResult } from '../../src/mcp/serviceClient.js';

describe('scope-first keyword fallback refill', () => {
  let root: string;
  let client: ContextServiceClient;

  const hit = (file: string): SearchResult => ({
    path: file, content: 'needle content', lines: '1-1', chunkId: file + '#indexed', matchType: 'keyword',
  });
  const scope = { includePaths: ['packages/web/'], excludePaths: ['**/private/**'], bypassCache: true };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-scope-refill-'));
    for (const file of ['packages/web/a.ts', 'packages/web/b.ts', 'packages/web/private/x.ts', 'outside/c.ts']) {
      const abs = path.join(root, file);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'export const needle = true;\n');
    }
    client = new ContextServiceClient(root);
    jest.spyOn(client as any, 'isLexicalSqliteSearchEnabled').mockReturnValue(true);
    jest.spyOn(client as any, 'isChunkAwareExactSearchEnabled').mockReturnValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function lexical(paths: string[]) {
    const search = jest.fn(async (_query: string, limit: number) => paths.slice(0, limit).map(hit));
    jest.spyOn(client as any, 'getLexicalSqliteSearchEngine').mockReturnValue({ search });
    return search;
  }

  it('preserves the indexed hit and finds a second scoped file beyond the global candidate window', async () => {
    const search = lexical(['packages/web/private/x.ts', 'packages/web/a.ts',
      ...Array.from({ length: 60 }, (_, i) => 'outside/' + i + '.ts'), 'packages/web/b.ts']);
    const read = jest.spyOn(client as any, 'getFallbackSearchFileContent');
    const rows = await client.localKeywordSearch('needle', 2, scope);
    expect(rows.map((r) => r.path)).toEqual(['packages/web/a.ts', 'packages/web/b.ts']);
    expect(rows[0].chunkId).toBe('packages/web/a.ts#indexed');
    expect(read.mock.calls.map(([file]) => file.split(path.sep).join('/'))).toEqual(['packages/web/b.ts']);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('refills blended lexical and chunk hits without invoking either index twice', async () => {
    const search = lexical(['packages/web/private/x.ts', 'packages/web/a.ts']);
    jest.spyOn(client as any, 'isChunkAwareExactSearchEnabled').mockReturnValue(true);
    const chunk = jest.fn(async () => [hit('outside/c.ts'), hit('packages/web/a.ts')]);
    jest.spyOn(client as any, 'getChunkSearchEngine').mockReturnValue({ search: chunk });
    const rows = await client.localKeywordSearch('Needle', 2, scope);
    expect(rows.map((r) => r.path)).toEqual(['packages/web/a.ts', 'packages/web/b.ts']);
    expect(search).toHaveBeenCalledTimes(1);
    expect(chunk).toHaveBeenCalledTimes(1);
  });

  it('preserves valid indexed hits if scoped file discovery fails', async () => {
    lexical(['outside/c.ts', 'packages/web/a.ts']);
    jest.spyOn(client as any, 'getCachedFallbackFiles').mockRejectedValue(new Error('unavailable'));
    const rows = await client.localKeywordSearch('needle', 2, scope);
    expect(rows).toEqual([hit('packages/web/a.ts')]);
  });

  it('leaves unscoped and already-complete indexed results on the fast path', async () => {
    const search = lexical(['packages/web/a.ts', 'packages/web/b.ts']);
    const discover = jest.spyOn(client as any, 'getCachedFallbackFiles');
    const unscoped = await client.localKeywordSearch('needle', 3, { bypassCache: true });
    expect(unscoped).toEqual(['packages/web/a.ts', 'packages/web/b.ts'].map(hit));
    expect(await client.localKeywordSearch('needle', 2, scope)).toEqual(unscoped);
    expect(search).toHaveBeenCalledTimes(2);
    expect(discover).not.toHaveBeenCalled();
  });
});
