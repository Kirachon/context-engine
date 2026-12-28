import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema, type Root } from '@modelcontextprotocol/sdk/types.js';

const requireFromRepo = createRequire(path.resolve('package.json'));
const scriptPath = path.resolve('src/index.ts');
const tsxLoader = pathToFileURL(requireFromRepo.resolve('tsx')).href;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error('Unexpected tool error: ' + JSON.stringify(result.content));
  return result.structuredContent ?? JSON.parse((result.content as { text: string }[])[0].text);
}

describe('stdio startup indexing and negotiated roots', () => {
  it.each(['automatic', 'explicit-and-watch'] as const)('preserves the old index across delayed, failed and empty roots, then recovers (%s)', async mode => {
    const temp = mkdtempSync(path.join(tmpdir(), 'ce-stdio-roots-'));
    const workspace = path.join(temp, 'workspace');
    const home = path.join(temp, 'home');
    mkdirSync(home);
    for (const folder of ['one', 'two']) {
      mkdirSync(path.join(workspace, folder), { recursive: true });
      writeFileSync(path.join(workspace, folder, 'one.ts'), 'export const example = 1;\n');
    }
    const stateFile = path.join(workspace, '.context-engine-index-state.json');
    const state = () => readFileSync(stateFile, 'utf8');
    const localServer = (startup: boolean) => new StdioClientTransport({
      command: process.execPath,
      args: ['--import', tsxLoader, scriptPath, '--workspace', workspace,
        ...(startup && mode === 'explicit-and-watch' ? ['--index', '--watch'] : [])],
      cwd: workspace, stderr: 'pipe',
      env: {
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp,
        CE_INDEX_STATE_STORE: 'true', CE_RETRIEVAL_PROVIDER: 'local_native',
        CE_AUTO_INDEX_ON_STARTUP: String(startup && mode === 'automatic'),
        CONTEXT_ENGINE_OFFLINE_ONLY: String(!startup || mode === 'explicit-and-watch'),
        CE_OPENAI_SESSION_CMD: 'nonexistent-test-provider', HF_HUB_OFFLINE: '1',
      },
    });
    const seed = new Client({ name: 'seed', version: '1' });
    const client = new Client({ name: 'scoped', version: '1' }, { capabilities: { roots: { listChanged: true } } });
    let received = deferred<void>();
    let reply = deferred<{ roots: Root[] }>();
    client.setRequestHandler(ListRootsRequestSchema, () => {
      received.resolve();
      return reply.promise;
    });
    async function nextList() {
      received = deferred<void>();
      reply = deferred<{ roots: Root[] }>();
      await client.sendRootsListChanged();
      await received.promise;
    }
    try {
      await seed.connect(localServer(false));
      expect((await call(seed, 'index_workspace')).success).toBe(true);
      await seed.close();
      const previous = state();
      writeFileSync(path.join(workspace, 'one', 'new.ts'), 'export const newer = 2;\n');
      // Automatic indexing is intentionally disabled by the explicit offline-only flag.
      // For this startup case use only the local-native indexer and no provider calls.
      const transport = localServer(true);
      let stderr = '';
      transport.stderr?.on('data', data => { stderr += data.toString(); });
      await client.connect(transport);
      await received.promise;
      expect(stderr).not.toContain('Indexing workspace...');
      expect(stderr).not.toContain('Background indexing scheduled');
      expect(stderr).not.toContain('Discovery manifest seeded');
      const attempt = await call(client, 'index_workspace', { force: true });
      expect(attempt.errors).toEqual([expect.stringContaining('roots refresh is pending or changed')]);
      expect(state()).toBe(previous);
      reply.reject(new Error('fictional roots unavailable'));
      await nextList();
      expect(state()).toBe(previous);
      reply.resolve({ roots: [] });
      await call(client, 'index_status');
      expect(state()).toBe(previous);
      await nextList();
      reply.resolve({ roots: [{ uri: pathToFileURL(path.join(workspace, 'one')).href }] });
      let status;
      for (let i = 0; i < 100; i++) {
        status = (await call(client, 'index_status')).status;
        if (state() !== previous && status.state === 'idle') break;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      expect(status).toMatchObject({ state: 'idle', lastError: null, fileCount: 2 });
      expect(Object.keys(JSON.parse(state()).files).sort()).toEqual(['one/new.ts', 'one/one.ts']);
      if (mode === 'explicit-and-watch') {
        expect(stderr).toContain('Workspace-wide watcher not started');
        expect(stderr).not.toContain('Discovery manifest seeded');
      }
    } finally {
      await client.close();
      await seed.close();
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

