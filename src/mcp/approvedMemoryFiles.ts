/** A deliberately separate lane for the three explicitly approved memory files.
 * It never discovers arbitrary hidden files or puts memories into a code index.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveRealPathInsideWorkspace } from '../workspace/pathValidation.js';
import { scanContentForSecrets } from '../security/secretScanner.js';

export const APPROVED_MEMORY_DIR = '.memories';
export const APPROVED_MEMORY_PATHS = ['preferences', 'decisions', 'facts'].map(
  category => `${APPROVED_MEMORY_DIR}/${category}.md`
);
const MAX_APPROVED_MEMORY_BYTES = 1024 * 1024;

export function isApprovedMemoryStatePath(relativePath: string): boolean {
  const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/')).toLowerCase();
  return normalized === APPROVED_MEMORY_DIR || normalized.startsWith(`${APPROVED_MEMORY_DIR}/`);
}

/** Conservative inexpensive cache guard, including broken/symlink directories. */
export function hasApprovedMemoryState(workspace: string): boolean {
  try { return !!fs.lstatSync(path.join(workspace, APPROVED_MEMORY_DIR), { throwIfNoEntry: false }); }
  catch { return true; }
}

function checkDirectory(workspace: string, create: boolean): string | undefined {
  const directory = path.join(workspace, APPROVED_MEMORY_DIR);
  let stats = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stats && create) {
    try { fs.mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    stats = fs.lstatSync(directory);
  }
  if (!stats) return undefined;
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('Memory category unavailable: unsafe directory.');
  resolveRealPathInsideWorkspace(workspace, directory);
  return directory;
}

function checkFile(workspace: string, filePath: string): fs.Stats | undefined {
  const stats = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stats) return undefined;
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 || stats.size > MAX_APPROVED_MEMORY_BYTES) {
    throw new Error('Memory category unavailable: unsafe or oversized file.');
  }
  resolveRealPathInsideWorkspace(workspace, filePath);
  return stats;
}

function checkedPath(workspace: string, relativePath: string, create: boolean): string | undefined {
  if (!APPROVED_MEMORY_PATHS.includes(relativePath)) throw new Error('Invalid approved memory category.');
  const directory = checkDirectory(workspace, create);
  return directory ? path.join(directory, path.posix.basename(relativePath)) : undefined;
}

function checkOpenFile(workspace: string, filePath: string, fd: number): fs.Stats {
  // Recheck both path components and the opened file before transferring data.
  // O_NOFOLLOW additionally rejects replacement of the final component on POSIX.
  checkDirectory(workspace, false);
  const actual = fs.fstatSync(fd);
  const current = checkFile(workspace, filePath);
  if (!current || actual.dev !== current.dev || actual.ino !== current.ino ||
      !actual.isFile() || actual.nlink !== 1 || actual.size > MAX_APPROVED_MEMORY_BYTES) {
    throw new Error('Memory category unavailable: file changed during access.');
  }
  return actual;
}

export interface ApprovedMemoryFile { content: string; size: number; lastModified: string }

/** Caller must first enforce the live workspace/roots/ignore policy. */
export function readApprovedMemoryFile(workspace: string, relativePath: string): ApprovedMemoryFile | undefined {
  const filePath = checkedPath(workspace, relativePath, false);
  if (!filePath || !checkFile(workspace, filePath)) return undefined;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stats = checkOpenFile(workspace, filePath, fd);
    // Allocate a fixed upper bound; reject growth or invalid/binary text instead
    // of feeding partial records into retrieval.
    const bytes = Buffer.alloc(stats.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const n = fs.readSync(fd, bytes, total, bytes.length - total, total);
      if (n === 0) break;
      total += n;
    }
    const after = checkOpenFile(workspace, filePath, fd);
    if (total !== stats.size || after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs) {
      throw new Error('Memory category unavailable: file changed during read.');
    }
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total));
    if (content.includes('\0') || scanContentForSecrets(content).contentHasSecrets) {
      throw new Error('Memory category unavailable: potentially sensitive or invalid text.');
    }
    return { content, size: total, lastModified: stats.mtime.toISOString() };
  } finally { fs.closeSync(fd); }
}

/** Caller must first enforce the live workspace/roots/ignore policy. */
export function appendApprovedMemoryFile(workspace: string, relativePath: string, header: string, entry: string): void {
  if (scanContentForSecrets(entry).contentHasSecrets || entry.includes('\0')) {
    throw new Error('Memory not saved: potentially sensitive or invalid content.');
  }
  // Check size before creating anything. Existing category files are preserved.
  const entryBytes = Buffer.byteLength(entry);
  if (entryBytes + Buffer.byteLength(header) > MAX_APPROVED_MEMORY_BYTES) throw new Error('Memory category size limit exceeded.');
  const filePath = checkedPath(workspace, relativePath, true)!;
  if (checkFile(workspace, filePath)) readApprovedMemoryFile(workspace, relativePath);
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
    (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o600);
  try {
    const stats = checkOpenFile(workspace, filePath, fd);
    const text = (stats.size === 0 ? header : '') + entry;
    if (stats.size + Buffer.byteLength(text) > MAX_APPROVED_MEMORY_BYTES) throw new Error('Memory category size limit exceeded.');
    fs.writeFileSync(fd, text, 'utf-8');
  } finally { fs.closeSync(fd); }
}

/** Writer format uses a heading (optional) and metadata ending in updated_at.
 * Legacy plain bullets and titled records are supported without splitting an
 * archived multi-line record into individually non-archived entries.
 */
export function splitApprovedMemoryEntries(content: string): string[] {
  const records: string[] = [];
  let current: string[] = [];
  let sawCompletedMetadata = false;
  let separated = false;
  let started = false;
  const flush = () => {
    const record = current.join('\n').trim();
    if (record && !scanContentForSecrets(record).contentHasSecrets) records.push(record);
    current = [];
    sawCompletedMetadata = false;
    separated = false;
  };
  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.trim();
    const heading = /^###\s+\[[^\]]+\]\s+.+$/u.test(line);
    const metadata = /^-\s+\[meta\]\s+[a-z_]+\s*:/iu.test(line);
    if (!started && !heading && !/^[-*]\s+/u.test(line)) continue;
    started = true;
    if (heading || (line && !metadata && sawCompletedMetadata && separated)) flush();
    if (!line && sawCompletedMetadata) separated = true;
    else if (line) separated = false;
    current.push(raw);
    if (/^-\s+\[meta\]\s+updated_at\s*:/iu.test(line)) sawCompletedMetadata = true;
  }
  flush();
  return records;
}
