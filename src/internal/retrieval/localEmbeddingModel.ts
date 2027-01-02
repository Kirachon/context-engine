import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { assertSelfContainedOnnx } from './onnxLocalSafety.js';
import { envBool, envString } from '../../config/env.js';

export const LOCAL_MODEL_PATH_ENV = 'CE_RETRIEVAL_TRANSFORMER_LOCAL_MODEL_PATH';
export const LOCAL_MODEL_MANIFEST_ENV = 'CE_RETRIEVAL_TRANSFORMER_LOCAL_MANIFEST';
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MODEL_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 64;

export interface LocalModelFile { path: string; sha256: string; bytes: number }
export interface LocalModelManifest {
  version: 1;
  modelId: string;
  revision: string;
  vectorDimension: number;
  dtype: 'fp32' | 'q8';
  files: LocalModelFile[];
}

export interface VerifiedLocalModelDescriptor {
  modelPath: string;
  manifestPath: string;
  modelId: string;
  dimension: number;
  dtype: 'fp32' | 'q8';
  fingerprint: string;
  cacheIdentity: string;
  files: LocalModelFile[];
}

const digest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const invalid = (description: string): Error => new Error('Local embedding model ' + description + '.');
const strictPath = (value: string): string => {
  // Require operator-provided absolute, local filesystem paths, never URLs or
  // UNC network shares. A pre-staged remote repository ID is not a path.
  if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value) || /\u0000/.test(value)) throw invalid('requires an absolute local path');
  const resolved = path.resolve(value);
  if (path.relative(resolved, fs.realpathSync.native(resolved))) throw invalid('must not pass through symbolic links');
  return resolved;
};
const safeRelative = (value: string): boolean => /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(value) &&
  value.split('/').every(part => part !== '.' && part !== '..' && !/[. ]$/.test(part));

export function strictLocalEmbeddingsRequested(localPath?: string, manifestPath?: string): boolean {
  return envBool('CONTEXT_ENGINE_OFFLINE_ONLY', false) ||
    !!(localPath ?? envString(LOCAL_MODEL_PATH_ENV)) || !!(manifestPath ?? envString(LOCAL_MODEL_MANIFEST_ENV));
}

function regularIdentity(file: string, expectedBytes?: number): string {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0n ||
    (expectedBytes !== undefined && stat.size !== BigInt(expectedBytes))) throw invalid('has a missing or invalid regular asset');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
function assetPath(root: string, relative: string): string {
  const candidate = path.join(root, ...relative.split('/'));
  // Validate each path component, including intermediate directories.
  let current = root;
  const parts = relative.split('/');
  for (const segment of parts.slice(0, -1)) {
    current = path.join(current, segment);
    const st = fs.lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink()) throw invalid('contains an invalid asset directory');
  }
  return candidate;
}

/** A cheap configuration proof used on every resolution. Asset content is
 * hashed while making a private immutable snapshot, not on each query. */
export function inspectVerifiedLocalModel(options: {
  modelPath?: string; manifestPath?: string; modelId: string; dimension: number
}): VerifiedLocalModelDescriptor {
  const modelPath = strictPath(options.modelPath ?? '');
  const manifestPath = strictPath(options.manifestPath ?? '');
  if (!fs.statSync(modelPath).isDirectory()) throw invalid('path is not a directory');
  const manifestIdentity = regularIdentity(manifestPath);
  if (fs.statSync(manifestPath).size > MAX_MANIFEST_BYTES) throw invalid('manifest exceeds the size limit');
  const raw = fs.readFileSync(manifestPath);
  if (raw.length > MAX_MANIFEST_BYTES || regularIdentity(manifestPath) !== manifestIdentity) throw invalid('manifest changed during read');
  const parsed: Partial<LocalModelManifest> = JSON.parse(raw.toString('utf8'));
  if (parsed.version !== 1 || parsed.modelId !== options.modelId ||
    !/^[a-f0-9]{40}$/i.test(parsed.revision ?? '') ||
    parsed.vectorDimension !== options.dimension ||
    (parsed.dtype !== 'fp32' && parsed.dtype !== 'q8') ||
    !Array.isArray(parsed.files) || parsed.files.length === 0 || parsed.files.length > MAX_FILES) {
    throw invalid('manifest does not match selected model, pinned revision, dimension or supported format');
  }
  const modelFile = parsed.dtype === 'q8' ? 'onnx/model_quantized.onnx' : 'onnx/model.onnx';
  const allowedFiles = new Set(['config.json', 'tokenizer.json', 'tokenizer_config.json',
    'special_tokens_map.json', 'added_tokens.json', 'vocab.txt', 'vocab.json', 'merges.txt',
    'tokenizer.model', 'spiece.model', 'sentencepiece.bpe.model', modelFile]);
  const files: LocalModelFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const file of parsed.files) {
    if (!file || typeof file.path !== 'string' || !safeRelative(file.path) || !allowedFiles.has(file.path) ||
      seen.has(file.path.toLowerCase()) || !/^[a-f0-9]{64}$/i.test(file.sha256) ||
      !Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw invalid('contains an invalid manifest asset');
    seen.add(file.path.toLowerCase());
    total += file.bytes;
    if (total > MAX_MODEL_BYTES) throw invalid('bundle exceeds the 512 MiB limit');
    files.push({ path: file.path, sha256: file.sha256.toLowerCase(), bytes: file.bytes });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const required = ['config.json', 'tokenizer.json', 'tokenizer_config.json',
    modelFile];
  for (const name of required) {
    if (!files.some(file => file.path === name)) throw invalid('manifest is missing a required asset');
  }
  // The private snapshot contains exactly the declared assets; unlisted
  // files, global caches and process-relative model folders are never loaded.
  const identities = files.map(file => regularIdentity(assetPath(modelPath, file.path), file.bytes));
  const fingerprint = digest(JSON.stringify([parsed.modelId, parsed.revision!.toLowerCase(), parsed.vectorDimension, parsed.dtype, files]));
  return {
    modelPath, manifestPath, modelId: options.modelId, dimension: options.dimension, dtype: parsed.dtype,
    fingerprint, cacheIdentity: digest(JSON.stringify([modelPath, manifestPath, manifestIdentity, fingerprint, identities])), files,
  };
}

/** Copy only verified bytes into an exclusively owned private local folder.
 * Model code cannot observe later model-folder edits or unrelated workspace
 * files. Reject changed/linked/truncated files and never copy external data.
 */
export function snapshotVerifiedLocalModel(model: VerifiedLocalModelDescriptor): { directory: string; dispose(): void } {
  const current = inspectVerifiedLocalModel({
    modelPath: model.modelPath, manifestPath: model.manifestPath, modelId: model.modelId, dimension: model.dimension,
  });
  if (current.cacheIdentity !== model.cacheIdentity) throw invalid('changed before snapshot');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-local-embedding-'));
  const dispose = () => fs.rmSync(directory, { recursive: true, force: true });
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    for (const file of model.files) {
      const input = assetPath(model.modelPath, file.path);
      const before = regularIdentity(input, file.bytes);
      const fd = fs.openSync(input, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let output: number | undefined;
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') !== before) {
          throw invalid('changed during asset open');
        }
        const destination = path.join(directory, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        output = fs.openSync(destination, 'wx', 0o600);
        const hash = createHash('sha256');
        let length = 0;
        for (;;) {
          const count = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (count === 0) break;
          length += count;
          if (length > file.bytes) throw invalid('asset grew during verification');
          hash.update(buffer.subarray(0, count));
          let offset = 0;
          while (offset < count) offset += fs.writeSync(output, buffer, offset, count - offset);
        }
        if (length !== file.bytes || hash.digest('hex') !== file.sha256 || regularIdentity(input, file.bytes) !== before) {
          throw invalid('asset digest or size does not match the verified manifest');
        }
      } finally {
        if (output !== undefined) fs.closeSync(output);
        fs.closeSync(fd);
      }
    }
    // Ensure the exact initial manifest and file set still exist.
    const final = inspectVerifiedLocalModel({
      modelPath: model.modelPath, manifestPath: model.manifestPath, modelId: model.modelId, dimension: model.dimension,
    });
    if (final.cacheIdentity !== model.cacheIdentity) throw invalid('changed during snapshot');
    assertSelfContainedOnnx(path.join(directory, 'onnx', model.dtype === 'q8' ? 'model_quantized.onnx' : 'model.onnx'));
    return { directory, dispose };
  } catch (error) { dispose(); throw error; }
}
