
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const profile = {
  CE_RETRIEVAL_PROVIDER: 'local_native',
  CONTEXT_ENGINE_OFFLINE_ONLY: '1',
  CE_AUTO_INDEX_ON_STARTUP: 'false',
  CE_INDEX_STATE_STORE: 'true',
  CE_WATCHER_POLICY_REFRESH: 'false',
};
const ownFile = fileURLToPath(import.meta.url);
const defaultDist = fileURLToPath(new URL('../dist/', import.meta.url));
const digest = content => createHash('sha256').update(content).digest('hex');

function parseOptions(argv) {
  let dist = defaultDist;
  let sizes = [1000, 5000, 10000];
  for (const argument of argv) {
    if (argument.startsWith('--dist=')) {
      const supplied = argument.slice('--dist='.length);
      if (!supplied) throw new Error('--dist requires a trusted build directory');
      dist = path.resolve(supplied);
    } else if (argument.startsWith('--sizes=')) {
      const parts = argument.slice('--sizes='.length).split(',');
      if (parts.length > 8 || parts.some(value => !/^[1-9]\d{0,4}$/.test(value))) {
        throw new Error('--sizes requires up to eight comma-separated integers');
      }
      sizes = parts.map(Number);
      if (new Set(sizes).size !== sizes.length || sizes.some(value => value < 10 || value > 10000)) {
        throw new Error('--sizes must contain distinct values from 10 to 10000');
      }
    } else {
      throw new Error('Unknown argument: ' + argument);
    }
  }
  return { dist, sizes };
}

function runParent({ dist, sizes }) {
  // Always use the same offline profile, regardless of local experiment flags.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CE_|CONTEXT_ENGINE_)/i.test(key)));
  Object.assign(env, profile);
  const trials = sizes.map(size => {
    const result = spawnSync(process.execPath, [ownFile, '--worker', '--dist=' + dist, '--sizes=' + size], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 15 * 60 * 1000,
    });
    if (result.error || result.status !== 0) {
      throw new Error('Scale benchmark failed for ' + size + ' files', { cause: result.error });
    }
    return JSON.parse(result.stdout.trim());
  });
  const modules = ['mcp/serviceClient.js', 'internal/graph/persistentGraphStore.js', 'internal/discovery/ignoreCompiler.js'];
  const moduleHashes = Object.fromEntries(modules.map(file => [file, digest(fs.readFileSync(path.join(dist, file)))]));
  console.log(JSON.stringify({ schemaVersion: 1, platform: process.platform, node: process.version, profile, moduleHashes, trials }, null, 2));
}

function sourceText(seed, symbol) {
  return [
    'export function ' + symbol + '(value: number): number {',
    '  const seed = value + ' + seed + ';',
    '  const result = seed % 97;',
    '  return result;',
    '}', '',
  ].join('\n');
}

async function runWorker({ dist, sizes: [count] }) {
  assert.equal(process.env.CONTEXT_ENGINE_OFFLINE_ONLY, '1');
  const { ContextServiceClient } = await import(pathToFileURL(path.join(dist, 'mcp/serviceClient.js')).href);
  const { handleCodebaseRetrieval } = await import(pathToFileURL(path.join(dist, 'mcp/tools/codebaseRetrieval.js')).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-index-scale-'));
  const src = path.join(root, 'src');
  const target = 'src/group000/unit00000.ts';
  const added = 'src/group000/added.ts';
  function file(rel) { return path.join(root, rel); }
  function savedBytes() { return fs.readFileSync(file('.context-engine-index-state.json')); }
  function savedFiles() { return JSON.parse(savedBytes()).files; }
  let active;
  const restore = [];
  function wrap(object, key, filter) {
    const original = object[key];
    object[key] = function (...args) {
      if (active) filter(args[0]);
      return Reflect.apply(original, this, args);
    };
    restore.push(() => { object[key] = original; });
  }
  function countRead(name, kind) {
    if (typeof name === 'string' && name.startsWith(src + path.sep) && name.endsWith('.ts')) {
      active[kind]++;
      active.files.add(name);
    }
  }
  const timings = {};
  async function measure(name, action) {
    assert(!active, 'Benchmark phases must not overlap');
    const sample = { syncReads: 0, asyncReads: 0, files: new Set() };
    active = sample;
    const start = performance.now();
    try {
      return await action();
    } finally {
      const { files, ...counts } = sample;
      timings[name] = { ms: performance.now() - start, ...counts, uniqueSourceReads: files.size };
      console.error(count + ' files: ' + name + ' ' + Math.round(timings[name].ms) + ' ms');
      active = undefined;
    }
  }
  try {
    for (let i = 0; i < count; i++) {
      const folder = path.join(src, 'group' + String(Math.floor(i / 100)).padStart(3, '0'));
      if (i % 100 === 0) fs.mkdirSync(folder, { recursive: true });
      const symbol = i === 0 ? 'AmberOriginalReceipt' : i === 1 ? 'StableNeighborProbe' : 'BenchFunction' + i;
      fs.writeFileSync(path.join(folder, 'unit' + String(i).padStart(5, '0') + '.ts'), sourceText(i, symbol));
    }
    fs.mkdirSync(file('node_modules/fake-probe'), { recursive: true });
    fs.writeFileSync(file('node_modules/fake-probe/ignored.ts'), sourceText(0, 'IgnoredDependencyProbe'));

    wrap(fs, 'readFileSync', name => countRead(name, 'syncReads'));
    wrap(fs.promises, 'readFile', name => countRead(name, 'asyncReads'));
    syncBuiltinESMExports();

    const client = new ContextServiceClient(root);
    async function verifyFresh(label, expectedCount) {
      const status = await measure(label, () => client.getIndexStatus());
      assert.equal(status.status, 'idle');
      assert.equal(status.isStale, false);
      assert.equal(status.fileCount, expectedCount);
      assert(status.indexedGenerationFingerprint);
      assert.equal(status.currentGenerationFingerprint, status.indexedGenerationFingerprint);
      assert.equal(Object.keys(savedFiles()).length, expectedCount);
    }
    async function verifyGraph(expectedCount, present, absent) {
      const graph = await client.getGraphNavigationSnapshot();
      assert.equal(graph.snapshot.graph_status, 'ready');
      assert.equal(graph.snapshot.files_indexed, expectedCount);
      assert(Array.isArray(graph.payload?.symbols));
      for (const [symbol, filePath] of present) {
        assert(graph.payload.symbols.some(row => row.name === symbol && row.path === filePath), symbol);
      }
      for (const [symbol, filePath] of absent) {
        assert(!graph.payload.symbols.some(row => row.name === symbol && row.path === filePath), symbol);
      }
    }
    async function find(query) {
      const result = await handleCodebaseRetrieval({ query, top_k: 3 }, client);
      const hits = result.structuredContent?.results;
      assert(Array.isArray(hits), 'Expected structured search results');
      return hits;
    }
    async function verifyHit(symbol, relativePath) {
      assert((await find(symbol)).some(hit => hit.file === relativePath && hit.content?.includes(symbol)), symbol);
    }
    const first = await measure('firstBuild', () => client.indexWorkspace({ force: true }));
    assert.deepEqual(first.errors, []);
    assert.equal(first.indexed, count);
    await verifyFresh('verifyBuild', count);
    assert(!savedFiles()['node_modules/fake-probe/ignored.ts']);
    await verifyHit('AmberOriginalReceipt', target);
    await verifyGraph(count, [['AmberOriginalReceipt', target]], []);

    const revised = sourceText(11001, 'QuartzEditReceipt');
    fs.writeFileSync(file(target), revised);
    await measure('edit', () => client.applyWorkspaceChanges([{ type: 'change', path: target }]));
    await verifyFresh('verifyEdit', count);
    assert.equal(savedFiles()[target].hash, digest(revised));
    await verifyHit('QuartzEditReceipt', target);
    await verifyGraph(count, [['QuartzEditReceipt', target]], [['AmberOriginalReceipt', target]]);

    const extra = sourceText(11002, 'LimestoneAddedReceipt');
    fs.writeFileSync(file(added), extra);
    await measure('add', () => client.applyWorkspaceChanges([{ type: 'add', path: added }]));
    await verifyFresh('verifyAdd', count + 1);
    assert.equal(savedFiles()[added].hash, digest(extra));
    await verifyHit('LimestoneAddedReceipt', added);
    await verifyGraph(count + 1, [['LimestoneAddedReceipt', added]], []);

    fs.unlinkSync(file(added));
    await measure('delete', () => client.applyWorkspaceChanges([{ type: 'unlink', path: added }]));
    await verifyFresh('verifyDelete', count);
    assert(!savedFiles()[added]);
    assert(!(await find('LimestoneAddedReceipt')).some(hit => hit.file === added));
    await verifyGraph(count, [['QuartzEditReceipt', target]], [['LimestoneAddedReceipt', added]]);

    const committed = digest(savedBytes());
    const retry = sourceText(11003, 'PumiceRetryReceipt');
    fs.writeFileSync(file(target), retry);
    const read = client.readFileContentsAsync;
    assert.equal(typeof read, 'function', 'The fault-injection hook changed; update the evaluation');
    client.readFileContentsAsync = function (relative, ...args) {
      if (relative === target) return Promise.resolve({ content: null, outcome: 'read_error', skipReason: 'read_error' });
      return Reflect.apply(read, this, [relative, ...args]);
    };
    try {
      await assert.rejects(measure('failedEdit', () => client.applyWorkspaceChanges([{ type: 'change', path: target }])), /read every changed file/i);
    } finally {
      client.readFileContentsAsync = read;
    }
    assert.equal(digest(savedBytes()), committed);
    const afterFailure = await measure('verifyFailedEdit', () => client.getIndexStatus());
    assert.equal(afterFailure.isStale, true);
    assert(afterFailure.staleCauses?.includes('content_changed'));
    await verifyHit('StableNeighborProbe', 'src/group000/unit00001.ts');
    await measure('retry', () => client.applyWorkspaceChanges([{ type: 'change', path: target }]));
    await verifyFresh('verifyRetry', count);
    assert.equal(savedFiles()[target].hash, digest(retry));
    await verifyHit('PumiceRetryReceipt', target);
    await verifyGraph(count, [['PumiceRetryReceipt', target]], [['QuartzEditReceipt', target]]);

    console.log(JSON.stringify({ count, timings, peakRssKiB: process.resourceUsage().maxRSS, correctness: 'passed' }));
  } finally {
    restore.reverse().forEach(uninstall => uninstall());
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const [first, ...rest] = process.argv.slice(2);
if (first === '--worker') await runWorker(parseOptions(rest));
else runParent(parseOptions(process.argv.slice(2)));
