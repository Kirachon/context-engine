// Run from the exact, already-built engine checkout. Never point this at a user workspace.
// node ../validation/tests/watcher/windows-watch-smoke.mjs [--setup-only]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const sha = '6f2cdf33d5ae0e4493349042be4af8b98fa7484f';
const tree = '5e9f82b984704291c336b24e887c90c1d92a243e';
const setup = process.argv[2] === '--setup-only';
const mode = setup ? 'SETUP ONLY - NOT WINDOWS EVIDENCE' : 'WINDOWS NATIVE';
assert.ok(process.argv.length === (setup ? 3 : 2), 'No workspace arguments accepted');
if (!setup) assert.equal(process.platform, 'win32', 'Native Windows required without --setup-only');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (!setup) {
  assert.equal(git('rev-parse', 'HEAD'), sha);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
}
git('diff', '--quiet', tree, '--');
git('diff', '--cached', '--quiet', tree, '--');
const require = createRequire(path.resolve('package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { DEFAULT_EXCLUDED_DIRECTORY_NAMES } = await import(
  pathToFileURL(path.resolve('dist/internal/discovery/ignoreCompiler.js')).href);
const parent = fs.realpathSync(process.env.CE_SMOKE_TEMP_PARENT || process.env.RUNNER_TEMP || os.tmpdir());
const excluded = new Set(DEFAULT_EXCLUDED_DIRECTORY_NAMES.map(x => x.toLowerCase()));
assert.ok(!parent.split(path.sep).some(x => excluded.has(x.toLowerCase())) && !/[*?[\]{}!]/.test(parent),
  'Choose an existing CE_SMOKE_TEMP_PARENT outside ignored directories and glob paths');
const relativeParent = path.relative(process.cwd(), parent);
assert.ok(relativeParent.startsWith('..' + path.sep) || path.isAbsolute(relativeParent), 'Use a temp parent outside the source checkout');
const start = performance.now();
const query = 'watchProbeMarker';
const all = ['other/name with spaces.ts', 'src/a.ts', 'src/b.ts', 'src/keep.ts'];
const denied = ['resources/e.ts', 'extensions/e.ts', 'node_modules/e.ts', 'dist/e.ts', '.hidden/e.ts'];
const added = 'src/witness.ts';
const source = 'export const ' + query + ' = 10;\r\n';
const normalized = values => values.map(x => x.replaceAll('\\', '/')).sort();
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const elapsed = t => Math.round(performance.now() - t);
const deadline = 15000;
let checks = 0;
console.log(JSON.stringify({ mode, tree, platform: process.platform, arch: process.arch,
  os: os.release(), node: process.version, startedUtc: new Date().toISOString(), deadlineMs: deadline }));

async function session(profile, enabled) {
  const tag = profile + ':' + (enabled ? 'on' : 'off');
  const temp = fs.mkdtempSync(path.join(parent, 'CE disposable watcher '));
  const dir = path.join(temp, 'source with spaces');
  const home = path.join(temp, 'empty profile');
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
  const remove = name => fs.unlinkSync(path.join(dir, name));
  const indexed = () => JSON.parse(fs.readFileSync(path.join(dir, '.context-engine-index-state.json'), 'utf8')).files;
  const indexedTS = () => normalized(Object.keys(indexed()).filter(x => x.endsWith('.ts')));
  let client, transport;
  let failures = '';
  try {
    fs.mkdirSync(dir);
    fs.mkdirSync(home);
    for (const file of [...all, ...denied]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      put(file, source);
    }
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/index.js'), '--workspace', dir, '--index', '--watch'],
      cwd: dir, stderr: 'pipe',
      env: {
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        TEMP: home, TMP: home, TMPDIR: home,
        CONTEXT_ENGINE_OFFLINE_ONLY: '1', CE_RETRIEVAL_PROVIDER: 'local_native',
        CE_PERF_PROFILE: profile, CE_INTERNAL_REQUEST_CACHE: 'true',
        CE_WATCHER_POLICY_REFRESH: String(enabled), CE_AUTO_INDEX_ON_STARTUP: 'false',
      }
    });
    transport.stderr.on('data', chunk => {
      const text = chunk.toString();
      if (/Unhandled rejection|Uncaught exception|Update failed|Failed to initialize canonical|Incremental indexing failed/i.test(text)) failures = 'runtime reported a watcher or process failure';
    });
    client = new Client({ name: 'disposable-native-watch-validation', version: '1.0.0' });
    await client.connect(transport, { timeout: 30000 });
    const pid = transport.pid;
    assert.ok(pid, 'Missing MCP child process');
    async function read(bypass = false) {
      const result = await client.callTool({
        name: bypass ? 'semantic_search' : 'codebase_retrieval',
        arguments: { query, top_k: 10, profile: 'fast', ...(bypass ? { bypass_cache: true } : {}) },
      }, undefined, { timeout: 10000 });
      const body = result.structuredContent;
      assert.equal(transport.pid, pid, 'MCP process changed');
      assert.ok(!failures && !result.isError && body, failures || 'Missing MCP result');
      assert.notEqual(body.metadata?.fallback_reason, 'provider_failure');
      assert.notEqual(body.metadata?.indexStatus?.status, 'error');
      const rows = bypass ? body.file_groups : body.results;
      assert.ok(Array.isArray(rows), 'Expected structured file rows');
      return normalized(rows.map(row => bypass ? row.path : row.file));
    }
    async function expect(label, expected, { receipt, bypassOnly = false } = {}) {
      const t = performance.now();
      let paths;
      do {
        if (!receipt || receipt()) {
          paths = await read(bypassOnly);
          if (equal(paths, expected) && (profile !== 'fast' || equal(indexedTS(), expected))) {
            // The same warm MCP session and a separate uncached lookup must agree.
            if (!bypassOnly) assert.deepEqual(await read(), expected, label + ' warm repeat');
            assert.deepEqual(await read(true), expected, label + ' bypass');
            console.log(JSON.stringify({ tag, label, files: paths.length, observedMs: elapsed(t) }));
            checks++;
            return;
          }
        }
        await sleep(160);
      } while (elapsed(t) < deadline);
      throw new Error(tag + ' ' + label + ': expected ' + JSON.stringify(expected) +
        '; last paths ' + JSON.stringify(paths ?? 'no state receipt'));
    }
    await expect('initial + warm', all);
    // Prove the watcher saw an ordinary source event before testing the rules.
    // In the legacy control only, rely on disk state and bypass rather than
    // treating the pre-existing request memo as a watcher receipt.
    const control = { bypassOnly: !enabled };
    put(added, source);
    await expect('ordinary add', [...all, added], control);
    remove(added);
    await expect('ordinary unlink', all, control);

    if (enabled) {
      for (const name of ['.gitignore', '.contextignore', '.augment-ignore']) {
        put(name, '*.ts\r\n');
        await expect(name + ' hide', []);
        put(name, '*.ts\r\n!src/keep.ts\r\n' + denied.map(x => '!' + x + '\r\n').join(''));
        await expect(name + ' negation', ['src/keep.ts']);
        remove(name);
        await expect(name + ' unlink', all);
      }
    } else {
      // Off-mode control: the built-in manifest indexes the control file,
      // but does not reconcile previously indexed TS membership on this head.
      for (const [label, rule] of [['off hide', '*.ts\n'], ['off negation', '*.ts\n!src/keep.ts\n']]) {
        const digest = createHash('sha256').update(rule).digest('hex');
        put('.gitignore', rule);
        await expect(label, all, { receipt: () => indexed()['.gitignore']?.hash === digest });
      }
      // Off-mode does not promise a metadata event for a control unlink.
      remove('.gitignore');
      put(added, source);
      await expect('off unlink + ordinary witness add', [...all, added], control);
      remove(added);
      await expect('off witness cleanup', all, control);
    }
    assert.equal(failures, '');
  } finally {
    try {
      await client?.close();
      await transport?.close();
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
  assert.equal(failures, '');
}
for (const profile of ['default', 'fast']) await session(profile, true);
await session('fast', false);
assert.equal(checks, 31);
console.log(JSON.stringify({ mode, result: 'PASS', checks, wallMs: elapsed(start) }));

