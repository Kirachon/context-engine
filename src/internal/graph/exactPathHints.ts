import fs, { type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { resolveRealPathInsideWorkspace } from '../../workspace/pathValidation.js';
import { GRAPH_ARTIFACT_DIRECTORY_NAME, GRAPH_PAYLOAD_FILE_NAME, GRAPH_ARTIFACT_SCHEMA_VERSION } from './persistentGraphStore.js';

const MAX_GRAPH_HINT_BYTES = 16 * 1024 * 1024;
const MAX_HINT_PATHS = 16;

const sameEntry = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;
const sameFile = (left: BigIntStats, right: BigIntStats) => right.isFile() && right.nlink === 1n &&
  sameEntry(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

/** A name and path from this file are merely search hints, never authorization,
 * completeness, uniqueness, or a claim that a graph is current. Do not hydrate
 * the graph, and do not use any graph text or line numbers in an answer. */
export async function readExactSymbolPathHints(workspace: string, name: string, signal?: AbortSignal): Promise<string[]> {
  const dir = path.join(workspace, GRAPH_ARTIFACT_DIRECTORY_NAME);
  const file = path.join(dir, GRAPH_PAYLOAD_FILE_NAME);
  let handle: FileHandle | undefined;
  try {
    signal?.throwIfAborted();
    const beforeDir = await fs.lstat(dir, { bigint: true });
    const before = await fs.lstat(file, { bigint: true });
    if (!beforeDir.isDirectory() || !before.isFile() || before.nlink !== 1n ||
        before.size <= 0n || before.size > BigInt(MAX_GRAPH_HINT_BYTES)) return [];
    const real = resolveRealPathInsideWorkspace(workspace, file);
    const realDir = resolveRealPathInsideWorkspace(workspace, dir);
    if (!sameFile(before, await fs.lstat(real, { bigint: true }))) return [];
    signal?.throwIfAborted();

    // Never follow a replacement symlink or wait for a substituted FIFO where
    // the platform supports these flags. An opened descriptor alone is not
    // authorization: recheck the original entries and canonical paths as well.
    handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = handle;
    const stillSafe = async () => {
      signal?.throwIfAborted();
      const actual = await opened.stat({ bigint: true });
      const currentDir = await fs.lstat(dir, { bigint: true });
      const current = await fs.lstat(file, { bigint: true });
      return currentDir.isDirectory() && sameEntry(beforeDir, currentDir) &&
        sameFile(before, current) && sameFile(before, actual) &&
        resolveRealPathInsideWorkspace(workspace, dir) === realDir &&
        resolveRealPathInsideWorkspace(workspace, file) === real;
    };
    if (!(await stillSafe())) return [];
    const bytes = Buffer.alloc(Number(before.size));
    let read = 0;
    while (read < bytes.length) {
      signal?.throwIfAborted();
      const result = await handle.read(bytes, read, bytes.length - read, read);
      if (!result.bytesRead) return [];
      read += result.bytesRead;
    }
    if (!(await stillSafe())) return [];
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
