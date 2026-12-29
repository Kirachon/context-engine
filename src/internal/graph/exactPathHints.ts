import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveRealPathInsideWorkspace } from '../../workspace/pathValidation.js';
import { GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_PAYLOAD_FILE_NAME, GRAPH_ARTIFACT_SCHEMA_VERSION } from './persistentGraphStore.js';

const MAX_GRAPH_HINT_BYTES = 16 * 1024 * 1024;
const MAX_HINT_PATHS = 16;

/** A name and path from this file are merely search hints, never authorization,
 * completeness, uniqueness, or a claim that a graph is current. Do not hydrate
 * the graph, and do not use any graph text or line numbers in an answer. */
export async function readExactSymbolPathHints(workspace: string, name: string, signal?: AbortSignal): Promise<string[]> {
  const dir = path.join(workspace, GRAPH_ARTIFACT_DIRECTORY_NAME);
  const file = path.join(dir, GRAPH_PAYLOAD_FILE_NAME);
  let handle: fs.FileHandle | undefined;
  try {
    signal?.throwIfAborted();
    if (!(await fs.lstat(dir)).isDirectory() || !(await fs.lstat(file)).isFile()) return [];
    const real = resolveRealPathInsideWorkspace(workspace, file);
    handle = await fs.open(real, 'r');
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_GRAPH_HINT_BYTES) return [];
    const bytes = Buffer.alloc(stats.size);
    let read = 0;
    while (read < bytes.length) {
      signal?.throwIfAborted();
      const result = await handle.read(bytes, read, bytes.length - read, read);
      if (!result.bytesRead) return [];
      read += result.bytesRead;
    }
    if ((await handle.stat()).size !== bytes.length) return [];
    // The writer emits JSON.stringify names; a missing literal is a cheap negative.
    if (!bytes.includes(Buffer.from(JSON.stringify(name)))) return [];
    const payload = JSON.parse(bytes.toString('utf8')) as { schema_version?: unknown; symbols?: unknown };
    if (payload?.schema_version !== GRAPH_ARTIFACT_SCHEMA_VERSION || !Array.isArray(payload.symbols)) return [];
    const selected = new Set<string>();
    for (const row of payload.symbols) {
      if (row?.name !== name || typeof row.path !== 'string' || !row.path || row.path.length > 1024 ||
          path.isAbsolute(row.path) || /(^|[\\/])\.\.?(?:[\\/]|$)|\0/.test(row.path)) continue;
      selected.add(row.path);
      if (selected.size >= MAX_HINT_PATHS) break;
    }
    signal?.throwIfAborted();
    return [...selected].sort();
  } catch {
    signal?.throwIfAborted();
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}
