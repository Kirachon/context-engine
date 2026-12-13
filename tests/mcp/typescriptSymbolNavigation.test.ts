import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { buildToolRegistryEntries } from '../../src/mcp/toolRegistry.js';
import { executeToolCall } from '../../src/mcp/executeTool.js';
import { validateStructuredContent } from '../../src/mcp/utils/outputSchemaContract.js';

const flag = 'CE_TYPESCRIPT_SYMBOL_NAVIGATION';
const def = 'symbol_definition', refs = 'symbol_references';
const caller = 'src/caller.ts';
const useLine = '/* 🌱 */ picked();';
const use = { path: caller, line: 2, column: useLine.indexOf('picked') + 1 };
const decl = { path: 'src/one.ts', line: 1, column: 17 };
type Tool = typeof def | typeof refs;
type Structured = {
  found?: boolean; file?: string; line?: number; snippet?: string;
  results?: { path: string; content: string; lines?: string }[];
  diagnostics?: { backend: string };
};

describe('opt-in TypeScript navigation through the registered MCP tools', () => {
  let parent: string, root: string, oldFlag: string | undefined, client: ContextServiceClient;
  let registry: ReturnType<typeof buildToolRegistryEntries>;

  function write(file: string, contents: string) {
    const abs = path.join(root, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  }
  beforeEach(() => {
    oldFlag = process.env[flag];
    process.env[flag] = 'true';
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-ts-nav-'));
    root = path.join(parent, 'repo');
    write('src/tsconfig.json', JSON.stringify({ compilerOptions: { strict: true }, include: ['**/*.ts'] }));
    write('src/one.ts', 'export function work() { return 1; }\n');
    write('src/two.ts', 'export function work() { return 2; }\n');
    write(caller, "import { work as picked } from './one';\n" + useLine + '\n');
    write('src/other.ts', "import { work as picked } from './two';\npicked();\n");
    client = new ContextServiceClient(root);
    registry = buildToolRegistryEntries(client);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (oldFlag === undefined) delete process.env[flag]; else process.env[flag] = oldFlag;
    fs.rmSync(parent, { recursive: true, force: true });
  });
  function request(name: Tool, args: Record<string, unknown>) {
    const entry = registry.find(e => e.tool.name === name)!;
    return executeToolCall({ name, args, toolHandlers: new Map([[name, entry.handler]]),
      toolInputSchemas: new Map([[name, entry.tool.inputSchema!]]),
      useObservability: false, recordMetrics: false, log: () => undefined });
  }
  async function call(name: Tool, args: Record<string, unknown>) {
    const res = await request(name, args);
    expect(res.result).toBe('success');
    const content = res.response.structuredContent;
    expect(validateStructuredContent(name, content).errors).toEqual([]);
    return content as Structured;
  }
  const navigate = (extra: Record<string, unknown> = {}) => call(def, { symbol: 'picked', location: use, ...extra });

  it('resolves an aliased use at a UTF-16 cursor to its actual declaration, not a namesake', async () => {
    expect(await navigate()).toMatchObject({ found: true, file: decl.path, line: 1, diagnostics: { backend: 'typescript' } });
    expect(await navigate({ location: { ...use, path: 'src/other.ts', column: 1 } })).toMatchObject({ found: true, file: 'src/two.ts' });
  });

  it('returns only references to the selected declaration, respecting include/exclude scopes', async () => {
    const args = { symbol: 'work', location: decl };
    const got = await call(refs, args);
    expect(got.diagnostics?.backend).toBe('typescript');
    expect(got.results?.map(r => r.path)).toContain(caller);
    expect(got.results?.every(r => r.path === caller)).toBe(true);
    expect(got.results?.some(r => r.content.includes('picked();'))).toBe(true);
    expect((await call(refs, { ...args, exclude_paths: [caller] })).results).toEqual([]);
    expect(await navigate({ include_paths: ['src/**'], exclude_paths: [decl.path] })).toMatchObject({ found: false });
  });

  it('rejects a stale cursor and keeps declaration sites out of references from a usage', async () => {
    expect(await navigate({ symbol: 'work' })).toMatchObject({ found: false });
    expect(await navigate({ location: { ...use, column: 1 } })).toMatchObject({ found: false });
    const got = await call(refs, { symbol: 'picked', location: use });
    expect(got.results?.length).toBeGreaterThan(0);
    expect(got.results?.every(r => r.path === caller)).toBe(true);
  });

  it('detects a same-size import edit with the original timestamp restored', async () => {
    const file = path.join(root, caller);
    const before = fs.statSync(file);
    expect(await navigate()).toMatchObject({ file: decl.path });
    write(caller, fs.readFileSync(file, 'utf8').replace("'./one'", "'./two'"));
    fs.utimesSync(file, before.atime, before.mtime);
    expect(fs.statSync(file).size).toBe(before.size);
    expect(await navigate()).toMatchObject({ found: true, file: 'src/two.ts' });
  });

  it('reads current edits, deletion and ignore changes without an index refresh', async () => {
    expect(await navigate()).toMatchObject({ file: decl.path });
    write(decl.path, '\nexport function work() { return 99; }\n');
    expect(await navigate()).toMatchObject({ file: decl.path, line: 2 });
    write('.contextignore', 'src/one.ts\n');
    expect(await navigate()).toMatchObject({ found: false });
    write('.contextignore', '');
    expect(await navigate()).toMatchObject({ file: decl.path, line: 2 });
    fs.unlinkSync(path.join(root, decl.path));
    expect(await navigate()).toMatchObject({ found: false });
  });

  it('advertises optional location, still requires symbol, and preserves legacy navigation without opting in', async () => {
    for (const name of [def, refs] as const) {
      const schema = registry.find(e => e.tool.name === name)!.tool.inputSchema!;
      expect(schema.required).toContain('symbol');
      expect(schema.required).not.toContain('location');
      expect(schema.properties).toHaveProperty('location');
    }
    const legacy = await call(def, { symbol: 'work' });
    expect(legacy.found).toBe(true);
    expect(legacy.diagnostics?.backend).not.toBe('typescript');
    delete process.env[flag];
    const disabled = await call(def, { symbol: 'work', location: decl });
    expect(disabled.found).toBe(true);
    expect(disabled.diagnostics?.backend).not.toBe('typescript');
  });

  it('does not navigate excluded origins or outside a narrowed MCP root', async () => {
    write('sibling.ts', 'export function work() { return "not_in_scope"; }');
    write('src/blocked.ts', 'export function work() { return "not_in_scope"; }');
    write('.contextignore', 'src/blocked.ts\n');
    const roots = new RootsManager(root);
    roots.configureFromClientCapabilities({ roots: {} });
    expect(roots.updateRoots([{ uri: pathToFileURL(path.join(root, 'src')).href }]).accepted).toBe(true);
    client.setRootsManager(roots);
    const opened = jest.spyOn(fs, 'openSync');
    const read = jest.spyOn(fs.promises, 'readFile');
    for (const origin of ['src/blocked.ts', 'sibling.ts', '../sibling.ts', path.join(root, 'sibling.ts')]) {
      for (const name of [def, refs] as const) {
        // Schema/path rejection or a precise empty result are both safe responses.
        const res = await request(name, { symbol: 'work', location: { ...decl, path: origin } })
          .catch((error: Error) => ({ result: 'error', response: { structuredContent: undefined, content: error.message } }));
        expect(JSON.stringify(res.response)).not.toContain('not_in_scope');
        if (res.result === 'success') {
          const data = res.response.structuredContent as Structured;
          if (name === def) expect(data.found).toBe(false);
          else expect(data.results).toEqual([]);
        }
      }
    }
    expect(await navigate()).toMatchObject({ found: true, file: decl.path });
    const accessed = [...opened.mock.calls.map(([p]) => String(p)), ...read.mock.calls.map(([p]) => String(p))];
    for (const blocked of ['sibling.ts', 'src/blocked.ts']) {
      expect(accessed).not.toContain(path.join(root, blocked));
    }
  });

  it('does not let a narrowed root re-enable an ignored ancestor', async () => {
    write('.contextignore', 'private/\n');
    write('private/src/tsconfig.json', JSON.stringify({ include: ['*.ts'] }));
    write('private/src/secret.ts', 'const hidden = 1;\nhidden;\n');
    const manager = new RootsManager(root);
    manager.configureFromClientCapabilities({ roots: {} });
    expect(manager.updateRoots([{ uri: pathToFileURL(path.join(root, 'private/src')).href }]).accepted).toBe(true);
    client.setRootsManager(manager);
    expect(await call(def, { symbol: 'hidden', location: { path: 'private/src/secret.ts', line: 2, column: 1 } }))
      .toMatchObject({ found: false });
  });
});
