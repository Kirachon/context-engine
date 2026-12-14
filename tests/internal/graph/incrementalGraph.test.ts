import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FEATURE_FLAGS } from '../../../src/config/features.js';
import { createHeuristicChunkParser } from '../../../src/internal/retrieval/chunking.js';
import {
  createWorkspacePersistentGraphStore,
  GRAPH_ARTIFACT_DIRECTORY_NAME,
  GRAPH_METADATA_FILE_NAME,
  GRAPH_PAYLOAD_FILE_NAME,
  type GraphMetadataFile,
} from '../../../src/internal/graph/persistentGraphStore.js';

function withoutTime({ updated_at: _time, ...metadata }: GraphMetadataFile) {
  return metadata;
}

describe('verified per-file graph refresh', () => {
  const fixtureParent = fs.realpathSync(os.tmpdir());
  let root: string;
  let parser = createHeuristicChunkParser();
  const at = (name: string) => path.join(root, name);
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), content);
  };
  const graph = () => createWorkspacePersistentGraphStore({
    workspacePath: root, chunkParserFactory: () => parser,
  });
  const readArtifacts = () => [
    fs.readFileSync(at(GRAPH_METADATA_FILE_NAME)),
    fs.readFileSync(at(path.join(GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_PAYLOAD_FILE_NAME))),
  ];
  const writeScope = (paths: string[]) => {
    // Deliberately stale, non-content sidecar hashes: reuse must use raw source bytes.
    const files = Object.fromEntries(paths.map(name => [name, { hash: 'same' }]));
    write('.context-engine-index-state.json', JSON.stringify({ files }));
    return files;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fixtureParent, 'ce-graph-delta-'));
    parser = createHeuristicChunkParser();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (path.dirname(root) !== fixtureParent || !path.basename(root).startsWith('ce-graph-delta-')) {
      throw new Error('Unexpected test directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('matches a forced rebuild and cold reload after same-size edits, duplicate names, additions and unlinks', async () => {
    const left = 'left/index.ts', right = 'right/index.ts', other = 'another/index.ts';
    const original = 'export function localA() {\n  return 1;\n}\nexport function shared() {\n  return localA();\n}\n';
    write(left, original);
    write(right, original.replaceAll('localA', 'localB'));
    write('main.ts', "import { shared } from './left';\nexport function call() {\n  return shared();\n}\n");
    write('no-symbols.ts', '// initially no declarations\n');
    const paths = [left, right, 'main.ts', 'no-symbols.ts'];
    const store = graph();
    const parse = jest.spyOn(parser, 'parse');
    const compare = async (expected: string[]) => {
      const indexedFiles = writeScope(paths);
      parse.mockClear();
      const incremental = await store.refresh({ indexedFiles });
      expect(parse.mock.calls.map(([, opts]) => opts.path).sort()).toEqual([...expected].sort());
      expect(incremental.metadata.graph_status).toBe('ready');
      const result = store.getGraph()!;
      expect(result.references.length).toBeGreaterThan(0);
      expect(result.call_edges.length).toBeGreaterThan(0);
      expect(result.imports.length).toBeGreaterThan(0);
      const cold = graph();
      expect((await cold.hydrate()).loaded_from_disk).toBe(true);
      expect(cold.getGraph()).toEqual(result);
      parse.mockClear();
      const full = graph();
      const rebuilt = await full.refresh({ indexedFiles, forceRebuild: true });
      expect(parse).toHaveBeenCalledTimes(paths.length);
      expect(full.getGraph()).toEqual(result);
      expect(withoutTime(rebuilt.metadata)).toEqual(withoutTime(incremental.metadata));
    };
    await compare(paths);
    const stat = fs.statSync(at(left));
    write(left, original.replaceAll('localA', 'localC'));
    fs.utimesSync(at(left), stat.atime, stat.mtime);
    await compare([left]);
    expect((await store.refresh()).loaded_from_disk).toBe(true);
    expect((await store.hydrate()).loaded_from_disk).toBe(true);
    write(other, original);
    paths.push(other);
    await compare([other]);
    fs.unlinkSync(at(right));
    paths.splice(paths.indexOf(right), 1);
    await compare([]);
    write('no-symbols.ts', original);
    await compare(['no-symbols.ts']);
    expect(store.getGraph()?.symbols.some(symbol => symbol.name === 'localB')).toBe(false);
  });

  it('rebuilds all supported languages on flag changes and explicit force, but not a single edit', async () => {
    write('a.py', 'def hello():\n    return 7\n');
    write('a.ts', 'export function hello() { return 7; }');
    write('skip.js', 'function ignored() { return 5; }');
    const indexedFiles = writeScope(['a.py', 'a.ts', 'skip.js']);
    const store = graph();
    const parse = jest.spyOn(parser, 'parse');
    const original = FEATURE_FLAGS.hash_normalize_eol;
    try {
      await store.refresh({ indexedFiles });
      expect(store.getSnapshot()).toMatchObject({ files_indexed: 2, unsupported_files: 1 });
      parse.mockClear();
      write('a.py', 'def other():\n    return 7\n');
      await store.refresh({ indexedFiles });
      expect(parse.mock.calls.map(([, opts]) => opts.path)).toEqual(['a.py']);
      const expected = store.getGraph();
      parse.mockClear();
      await store.refresh({ indexedFiles, forceRebuild: true });
      expect(parse).toHaveBeenCalledTimes(2);
      expect(store.getGraph()).toEqual(expected);
      parse.mockClear();
      FEATURE_FLAGS.hash_normalize_eol = !original;
      await store.refresh({ indexedFiles });
      expect(parse).toHaveBeenCalledTimes(2);
      expect(store.getGraph()?.symbols).toEqual(expected?.symbols);
    } finally {
      FEATURE_FLAGS.hash_normalize_eol = original;
    }
  });

  it('does not adopt excluded rows from a replaced on-disk payload or use them as incremental input', async () => {
    write('a.ts', 'export function before() {}');
    write('b.ts', 'export function stable() {}');
    const indexedFiles = writeScope(['a.ts', 'b.ts']);
    const store = graph();
    await store.refresh({ indexedFiles });
    const expected = store.getGraph()!;
    const changed = store.getGraph()!;
    changed.symbols[0].path = 'node_modules/ignored.ts';
    write(path.join(GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_PAYLOAD_FILE_NAME), JSON.stringify(changed));
    expect((await store.refresh({ indexedFiles })).rebuilt).toBe(true);
    expect(store.getGraph()).toEqual(expected);
    write('b.ts', 'export function later() {}');
    await store.refresh({ indexedFiles });
    expect(store.getGraph()?.symbols.map(symbol => symbol.name)).toEqual(['before', 'later']);
  });

  it('never widens an empty, narrowed, or newly ignored scope', async () => {
    write('in/main.ts', 'export function inside() {}');
    write('second/main.ts', 'export function outside() {}');
    const store = graph();
    const indexedFiles = writeScope(['in/main.ts']);
    await store.refresh({ indexedFiles });
    expect(store.getGraph()?.files.map(row => row.path)).toEqual(['in/main.ts']);
    await store.refresh({ indexedFiles: {} });
    expect(store.getGraph()?.files).toEqual([]);
    writeScope([]);
    await store.refresh();
    expect(store.getGraph()?.files).toEqual([]);
    write('.gitignore', '/in/\n');
    await store.refresh({ indexedFiles });
    expect(store.getGraph()?.files).toEqual([]);
    write('.gitignore', '');
    await store.refresh({ indexedFiles });
    expect(store.getGraph()?.files.map(row => row.path)).toEqual(['in/main.ts']);
  });

  it('drops previously parsed files when their directory becomes a symlink', async () => {
    write('in/main.ts', 'export function inside() {}');
    write('second/main.ts', 'export function outside() {}');
    const store = graph();
    const indexedFiles = writeScope(['in/main.ts']);
    await store.refresh({ indexedFiles });
    expect(store.getGraph()?.symbols[0].name).toBe('inside');
    fs.renameSync(at('in'), at('old'));
    fs.symlinkSync(at('second'), at('in'), process.platform === 'win32' ? 'junction' : 'dir');
    await store.refresh({ indexedFiles });
    expect(store.getGraph()?.files).toEqual([]);
    expect(store.getGraph()?.symbols).toEqual([]);
  });

  it.each(['file', 'directory', 'ignore', 'parse', 'changed-during-read'])(
    'preserves both previous artifacts and refuses a partial graph on %s failure', async fault => {
      write('stable/base.ts', 'export function unchanged() {}');
      write('edit.ts', 'export function before() {}');
      const indexedFiles = writeScope(['stable/base.ts', 'edit.ts']);
      const store = graph();
      await store.refresh({ indexedFiles });
      const original = readArtifacts();
      write('edit.ts', 'export function after_() {}');
      if (fault === 'file' || fault === 'changed-during-read') {
        const read = fs.promises.readFile;
        jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
          if (fault === 'file' && args[0] === at('stable/base.ts')) throw new Error('temporary read failure');
          const result = await Reflect.apply(read, fs.promises, args);
          if (fault === 'changed-during-read' && args[0] === at('edit.ts')) {
            write('edit.ts', 'export function later_() {}');
          }
          return result;
        });
      } else if (fault === 'directory') {
        const list = fs.promises.readdir;
        jest.spyOn(fs.promises, 'readdir').mockImplementation((...args) => {
          if (args[0] === at('stable')) return Promise.reject(new Error('temporary listing failure'));
          return Reflect.apply(list, fs.promises, args);
        });
      } else if (fault === 'ignore') {
        fs.mkdirSync(at('.gitignore'));
      } else {
        jest.spyOn(parser, 'parse').mockImplementationOnce(() => { throw new Error('parser failed'); });
      }
      const result = await store.refresh({ indexedFiles });
      const reason = ['parse', 'changed-during-read'].includes(fault) ? 'graph_partial' : 'graph_manifest_unavailable';
      expect(result).toMatchObject({
        warning: reason, loaded_from_disk: false, rebuilt: false,
        metadata: { graph_status: 'degraded', degraded_reason: reason, files_indexed: 0 },
      });
      expect(store.getGraph()).toBeNull();
      expect(readArtifacts()).toEqual(original);
      jest.restoreAllMocks();
      if (fault === 'ignore') fs.rmdirSync(at('.gitignore'));
      expect((await store.refresh({ indexedFiles })).metadata.graph_status).toBe('ready');
      expect(store.getGraph()?.symbols.map(row => row.name)).toContain(fault === 'changed-during-read' ? 'later_' : 'after_');
    }
  );
});
