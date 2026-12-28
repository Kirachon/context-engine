import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, McpError, type ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_CONTEXT_PACK_LIMITS, type ContextPackItem, type ContextPackV3 } from '../../context/types/contextPack.js';
import type { ContextServiceClient } from '../serviceClient.js';
import {
  DEFAULT_MAX_FILE_SIZE_BYTES,
  evaluateContextResourcePolicy,
  formatPolicyReceiptForLog,
  type ContextPolicyEvaluation,
  type ContextPolicyReceipt,
  type ContextSafetyMode,
} from '../../security/contextPolicy.js';
import { scanContentForSecrets } from '../../security/secretScanner.js';
import { auditLogRedaction } from '../../telemetry/auditLog.js';

export const FILE_RESOURCE_URI_PREFIX = 'context-engine://files/';
export const CHUNK_RESOURCE_URI_PREFIX = 'context-engine://chunks/';
export const SYMBOL_RESOURCE_URI_PREFIX = 'context-engine://symbols/';
export const CONTEXT_PACK_RESOURCE_URI_PREFIX = 'context-engine://context-packs/';

const CHUNK_ID_PATTERN = /^(.+)#L(\d+)-L(\d+)$/;

export interface ResourceReadContext {
  workspaceRoot: string;
  mode?: ContextSafetyMode;
  serviceClient?: Pick<ContextServiceClient, 'symbolDefinition'>;
  /** undefined = legacy unrestricted workspace; [] = negotiated deny-all. */
  allowedRoots?: readonly string[];
}

export interface ResourcePolicyErrorData {
  uri: string;
  action: ContextPolicyEvaluation['action'];
  policyId: 'context-resource-policy';
  receipts: ContextPolicyEvaluation['receipts'];
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.json': 'application/json',
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.js': 'text/javascript',
  '.jsx': 'text/jsx',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/scss',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.xml': 'text/xml',
  '.txt': 'text/plain',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.sql': 'text/sql',
  '.sh': 'text/x-shellscript',
};

function buildTextResourceContents(uri: string, text: string, mimeType: string): ReadResourceResult {
  return {
    contents: [
      {
        uri,
        mimeType,
        text,
      },
    ],
  };
}

function inferMimeType(relativePath: string): string {
  const extension = path.extname(relativePath).toLowerCase();
  return MIME_BY_EXTENSION[extension] ?? 'text/plain';
}

function decodeResourceSegment(value: string, uri: string): string {
  if (!value.trim()) {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }

  try {
    return decodeURIComponent(value);
  } catch {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }
}

function requireWorkspaceContext(context: ResourceReadContext | undefined, uri: string): ResourceReadContext {
  if (!context?.workspaceRoot?.trim()) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Workspace context is required for resource: ${uri}`
    );
  }
  return context;
}

export function buildResourcePolicyErrorData(
  uri: string,
  evaluation: ContextPolicyEvaluation
): ResourcePolicyErrorData {
  return {
    uri,
    action: evaluation.action,
    policyId: 'context-resource-policy',
    receipts: evaluation.receipts,
  };
}

export function resourcePolicyBlockedError(uri: string, evaluation: ContextPolicyEvaluation): McpError {
  for (const receipt of evaluation.receipts) {
    console.error(formatPolicyReceiptForLog(receipt));
    auditLogRedaction(receipt, { uri });
  }

  const verb = evaluation.action === 'block' ? 'blocked' : 'redacted';
  return new McpError(
    ErrorCode.InvalidRequest,
    `Resource access ${verb} by context policy: ${uri}`,
    buildResourcePolicyErrorData(uri, evaluation)
  );
}

export function isResourcePolicyError(error: unknown): error is McpError {
  return (
    error instanceof McpError
    && error.code === ErrorCode.InvalidRequest
    && typeof error.data === 'object'
    && error.data !== null
    && (error.data as ResourcePolicyErrorData).policyId === 'context-resource-policy'
  );
}

function enforcePolicyForPath(
  uri: string,
  requestedPath: string,
  context: ResourceReadContext
): ContextPolicyEvaluation {
  const evaluation = evaluateContextResourcePolicy({
    workspaceRoot: context.workspaceRoot,
    requestedPath,
    mode: context.mode,
    fieldName: 'path',
    allowedRoots: context.allowedRoots,
  });

  if (!evaluation.allowed) {
    throw resourcePolicyBlockedError(uri, evaluation);
  }

  return evaluation;
}

function readUtf8File(resolvedPath: string): string {
  return fs.readFileSync(resolvedPath, 'utf-8');
}

function readUtf8FileLines(resolvedPath: string, startLine: number, endLine: number): string {
  const content = readUtf8File(resolvedPath);
  const lines = content.split(/\r?\n/);
  if (startLine < 1 || endLine < startLine) {
    throw new McpError(ErrorCode.InvalidParams, 'Invalid chunk line range.');
  }
  if (startLine > lines.length) {
    throw new McpError(ErrorCode.InvalidParams, `Chunk start line ${startLine} exceeds file length (${lines.length}).`);
  }

  return lines.slice(startLine - 1, endLine).join('\n');
}

function resolveExistingFile(
  uri: string,
  evaluation: ContextPolicyEvaluation
): { normalizedPath: string; resolvedPath: string } {
  const normalizedPath = evaluation.normalizedPath;
  const resolvedPath = evaluation.resolvedPath;
  if (!normalizedPath || !resolvedPath) {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }
  return { normalizedPath, resolvedPath };
}

export function parseChunkId(chunkId: string): { path: string; startLine: number; endLine: number } | null {
  const match = CHUNK_ID_PATTERN.exec(chunkId);
  if (!match) {
    return null;
  }

  return {
    path: match[1],
    startLine: Number.parseInt(match[2], 10),
    endLine: Number.parseInt(match[3], 10),
  };
}

export function readPolicyEnforcedFileResource(
  uri: string,
  context?: ResourceReadContext
): ReadResourceResult {
  const resolvedContext = requireWorkspaceContext(context, uri);
  const encodedPath = uri.slice(FILE_RESOURCE_URI_PREFIX.length);
  const requestedPath = decodeResourceSegment(encodedPath, uri);
  const evaluation = enforcePolicyForPath(uri, requestedPath, resolvedContext);
  const { normalizedPath, resolvedPath } = resolveExistingFile(uri, evaluation);
  const text = readUtf8File(resolvedPath);

  return buildTextResourceContents(uri, text, inferMimeType(normalizedPath));
}

export function readPolicyEnforcedChunkResource(
  uri: string,
  context?: ResourceReadContext
): ReadResourceResult {
  const resolvedContext = requireWorkspaceContext(context, uri);
  const encodedChunkId = uri.slice(CHUNK_RESOURCE_URI_PREFIX.length);
  const chunkId = decodeResourceSegment(encodedChunkId, uri);
  const parsedChunk = parseChunkId(chunkId);
  if (!parsedChunk) {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }

  const evaluation = enforcePolicyForPath(uri, parsedChunk.path, resolvedContext);
  const { normalizedPath, resolvedPath } = resolveExistingFile(uri, evaluation);
  const text = readUtf8FileLines(resolvedPath, parsedChunk.startLine, parsedChunk.endLine);

  return buildTextResourceContents(uri, text, inferMimeType(normalizedPath));
}

export async function readPolicyEnforcedSymbolResource(
  uri: string,
  context?: ResourceReadContext
): Promise<ReadResourceResult> {
  const resolvedContext = requireWorkspaceContext(context, uri);
  const encodedSymbolId = uri.slice(SYMBOL_RESOURCE_URI_PREFIX.length);
  const symbolId = decodeResourceSegment(encodedSymbolId, uri);

  if (!resolvedContext.serviceClient) {
    return buildTextResourceContents(
      uri,
      JSON.stringify(
        {
          symbol: symbolId,
          found: false,
          stub: true,
          policyId: 'context-resource-policy',
          receipts: [],
          message: 'Symbol lookup requires an active service client.',
        },
        null,
        2
      ),
      'application/json'
    );
  }

  const definition = await resolvedContext.serviceClient.symbolDefinition(symbolId);
  if (!definition.found || !definition.file) {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }

  const evaluation = enforcePolicyForPath(uri, definition.file, resolvedContext);
  resolveExistingFile(uri, evaluation);
  // A definition may carry a cached snippet, not exactly the current file bytes.
  // Never publish a sensitive snapshot just because its live file is safe now.
  const snippet = definition.snippet;
  if (typeof snippet === 'string' &&
      (snippet.length > DEFAULT_MAX_FILE_SIZE_BYTES || scanContentForSecrets(snippet).contentHasSecrets)) {
    const mode = resolvedContext.mode ?? 'balanced';
    const oversized = snippet.length > DEFAULT_MAX_FILE_SIZE_BYTES;
    const action = oversized || mode === 'strict' ? 'block' : 'redact';
    throw resourcePolicyBlockedError(uri, {
      allowed: false, action,
      receipts: [{
        policyId: 'context-resource-policy', action,
        reason: oversized ? 'large_file' : 'content_secret', path: definition.file,
        message: 'Symbol snapshot is not safe to publish.', mode,
      }],
    });
  }

  return buildTextResourceContents(
    uri,
    JSON.stringify(
      {
        symbol: definition.symbol ?? symbolId,
        found: true,
        file: definition.file,
        line: definition.line,
        kind: definition.kind ?? null,
        snippet: definition.snippet ?? null,
        policyId: 'context-resource-policy',
        receipts: [],
      },
      null,
      2
    ),
    'application/json'
  );
}

/** Bound scans of already-stored payloads; normal assembled packs use the same
 * item/aggregate defaults. Reject malformed or oversized text without echoing it. */
const PACK_READ_LIMIT_MESSAGE = 'Saved context pack exceeds safe read limits or is malformed.';
const ROOT_SCOPE_REDACTION = '[REDACTED: SAVED TEXT HAS NO VERIFIED ROOT PROVENANCE]';

function allowsWholeWorkspace(workspaceRoot: string, allowedRoots?: readonly string[]): boolean {
  if (allowedRoots === undefined) return true;
  try {
    const workspace = fs.realpathSync(workspaceRoot);
    return allowedRoots.some(root => {
      try { return path.relative(fs.realpathSync(root), workspace) === ''; }
      catch { return false; }
    });
  } catch {
    return false;
  }
}
const PACK_KINDS = new Set(['file', 'snippet', 'memory', 'hint', 'external']);
const PACK_TRUNCATION_REASONS = new Set(['token_budget', 'max_items', 'max_item_content_chars', 'max_total_content_chars']);
function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function safeNonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function optionalTextWithin(value: unknown, maxChars: number): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= maxChars);
}
function assertReadableContextPack(pack: ContextPackV3): void {
  const limit = DEFAULT_CONTEXT_PACK_LIMITS;
  const invalid = () => new McpError(ErrorCode.InvalidRequest, PACK_READ_LIMIT_MESSAGE);
  if (!pack || pack.schema_version !== '3.0' || typeof pack.id !== 'string' ||
      !/^ctxp_[a-f0-9]{16}$/.test(pack.id) ||
      !Array.isArray(pack.items) || pack.items.length > limit.maxItems ||
      !pack.metadata || !pack.token_budget || typeof pack.query !== 'string' ||
      !optionalTextWithin(pack.metadata.summary, DEFAULT_MAX_FILE_SIZE_BYTES)) {
    throw invalid();
  }
  const metadata = pack.metadata;
  const budget = pack.token_budget;
  if (!safeCount(metadata.item_count) || !safeCount(metadata.file_count) ||
      typeof metadata.truncated !== 'boolean' ||
      (metadata.truncation_reasons !== undefined &&
        (!Array.isArray(metadata.truncation_reasons) || metadata.truncation_reasons.length > PACK_TRUNCATION_REASONS.size ||
         !metadata.truncation_reasons.every(reason => PACK_TRUNCATION_REASONS.has(reason)))) ||
      (metadata.search_time_ms !== undefined && !safeNonnegativeNumber(metadata.search_time_ms)) ||
      typeof metadata.assembled_at !== 'string' || metadata.assembled_at.length > 64 ||
      Number.isNaN(Date.parse(metadata.assembled_at)) ||
      !safeCount(budget.requested) || !safeCount(budget.used) || typeof budget.truncated !== 'boolean') {
    throw invalid();
  }
  let itemChars = 0;
  let totalChars = pack.query.length + (metadata.summary?.length ?? 0) + metadata.assembled_at.length;
  for (const item of pack.items) {
    if (!item || typeof item.id !== 'string' || item.id.length > 128 ||
        !PACK_KINDS.has(item.kind) || !safeCount(item.rank) || !safeCount(item.token_count) ||
        (item.relevance !== undefined && (!safeNonnegativeNumber(item.relevance) || item.relevance > 1)) ||
        typeof item.content !== 'string' || item.content.length > limit.maxItemContentChars ||
        !optionalTextWithin(item.path, 4096) ||
        !optionalTextWithin(item.lines, 128) ||
        !optionalTextWithin(item.selection_rationale, limit.maxItemContentChars)) {
      throw invalid();
    }
    itemChars += item.content.length;
    totalChars += item.id.length + item.content.length + (item.selection_rationale?.length ?? 0) +
      (item.path?.length ?? 0) + (item.lines?.length ?? 0);
    if (itemChars > limit.maxTotalContentChars || totalChars > DEFAULT_MAX_FILE_SIZE_BYTES) {
      throw invalid();
    }
  }
  if (totalChars > DEFAULT_MAX_FILE_SIZE_BYTES) throw invalid();
}

function storedPackReceipt(
  mode: ContextSafetyMode,
  action: ContextPolicyReceipt['action'],
  reason: ContextPolicyReceipt['reason'],
  message: string
): ContextPolicyReceipt {
  // A caller with narrowed roots must not learn paths or contents of an
  // inaccessible saved pack via its denial receipt.
  return { policyId: 'context-resource-policy', mode, action, reason, path: 'saved-context-pack', message };
}

export function applyContextPackResourcePolicy(
  pack: ContextPackV3,
  context: ResourceReadContext,
  uri: string
): ContextPackV3 {
  const resolvedContext = requireWorkspaceContext(context, uri);
  const mode = resolvedContext.mode ?? 'balanced';
  // Read after asynchronous store loading, not from a startup snapshot.
  const allowedRoots = resolvedContext.allowedRoots;
  if (allowedRoots?.length === 0) {
    throw resourcePolicyBlockedError(uri, {
      allowed: false, action: 'block',
      receipts: [storedPackReceipt(mode, 'block', 'outside_client_root', 'No client roots are currently authorized.')],
    });
  }
  assertReadableContextPack(pack);
  const narrowed = !allowsWholeWorkspace(resolvedContext.workspaceRoot, allowedRoots);
  const receipts: ContextPolicyReceipt[] = [];
  let hasBlock = false;

  function checkedText(text: string): string {
    if (!scanContentForSecrets(text).contentHasSecrets) return text;
    const action = mode === 'strict' ? 'block' : 'redact';
    receipts.push(storedPackReceipt(mode, action, 'content_secret', 'Saved context pack text matches secret-like patterns.'));
    if (action === 'block') hasBlock = true;
    return '[REDACTED BY CONTEXT POLICY]';
  }

  /** Saved aggregate text has no reliable file-level provenance. Keep authorized
   * path-linked items useful under narrowed roots while hiding historical prose
   * from a previous broader scope; strict secret checks still apply. */
  function checkedHistoricalProse(text: string): string {
    const scanned = checkedText(text);
    return narrowed && text.trim() && scanned === text ? ROOT_SCOPE_REDACTION : scanned;
  }

  const items = pack.items.map((item) => {
    const itemResult = applyContextPackItemPolicy(item, resolvedContext.workspaceRoot, mode, allowedRoots);
    receipts.push(...itemResult.receipts);
    if (itemResult.blocked) hasBlock = true;
    if (itemResult.blocked) return itemResult.item;
    const safe = itemResult.item;
    // Reconstruct the supported V3 fields; arbitrary extra persisted JSON must
    // not bypass scanning through a spread of the disk record.
    return {
      id: checkedText(safe.id),
      kind: safe.kind,
      rank: safe.rank,
      ...(safe.path !== undefined ? { path: checkedText(safe.path) } : {}),
      // Scan bytes stored in the pack even when a linked file now passes policy.
      content: narrowed && !safe.path ? checkedHistoricalProse(safe.content) : checkedText(safe.content),
      token_count: safe.token_count,
      ...(safe.relevance !== undefined ? { relevance: safe.relevance } : {}),
      ...(safe.lines !== undefined ? { lines: checkedText(safe.lines) } : {}),
      ...(safe.selection_rationale !== undefined
        ? { selection_rationale: checkedHistoricalProse(safe.selection_rationale) }
        : {}),
    };
  });
  const query = checkedHistoricalProse(pack.query);
  const savedMetadata = pack.metadata;
  const metadata = {
    item_count: savedMetadata.item_count,
    file_count: savedMetadata.file_count,
    truncated: savedMetadata.truncated,
    ...(savedMetadata.truncation_reasons !== undefined
      ? { truncation_reasons: [...savedMetadata.truncation_reasons] } : {}),
    ...(savedMetadata.summary !== undefined ? { summary: checkedHistoricalProse(savedMetadata.summary) } : {}),
    ...(savedMetadata.search_time_ms !== undefined ? { search_time_ms: savedMetadata.search_time_ms } : {}),
    assembled_at: checkedText(savedMetadata.assembled_at),
  };

  if (hasBlock) {
    throw resourcePolicyBlockedError(uri, { allowed: false, action: 'block', receipts });
  }

  return {
    schema_version: '3.0', id: pack.id, query, items, metadata,
    token_budget: {
      requested: pack.token_budget.requested,
      used: pack.token_budget.used,
      truncated: pack.token_budget.truncated,
    },
  };
}

function applyContextPackItemPolicy(
  item: ContextPackItem,
  workspaceRoot: string,
  mode: ContextSafetyMode,
  allowedRoots?: readonly string[]
): { item: ContextPackItem; receipts: ContextPolicyReceipt[]; blocked: boolean } {
  if (!item.path && allowedRoots !== undefined &&
      (item.kind === 'file' || item.kind === 'snippet' || item.kind === 'memory')) {
    return {
      item,
      receipts: [storedPackReceipt(mode, 'block', 'outside_client_root', 'Stored workspace item lacks a path to authorize.')],
      blocked: true,
    };
  }
  if (item.path) {
    const evaluation = evaluateContextResourcePolicy({
      workspaceRoot,
      requestedPath: item.path,
      mode,
      fieldName: 'path',
      allowedRoots,
    });

    if (!evaluation.allowed) {
      const blocked = evaluation.action === 'block';
      return {
        item: blocked
          ? item
          : { ...item, content: '[REDACTED BY CONTEXT POLICY]' },
        receipts: evaluation.receipts.map(receipt => storedPackReceipt(
          mode, receipt.action, receipt.reason, 'Saved context pack item is restricted by resource policy.'
        )),
        blocked,
      };
    }
  }
  return { item, receipts: [], blocked: false };
}

export async function readPolicyEnforcedContextPackResource(
  uri: string,
  context: ResourceReadContext | undefined,
  loadPack: (packId: string) => Promise<ContextPackV3 | null>
): Promise<ReadResourceResult> {
  requireWorkspaceContext(context, uri);
  const encodedPackId = uri.slice(CONTEXT_PACK_RESOURCE_URI_PREFIX.length);
  const packId = decodeResourceSegment(encodedPackId, uri);
  const pack = await loadPack(packId);
  if (!pack || pack.id !== packId) {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }

  const sanitizedPack = applyContextPackResourcePolicy(pack, context!, uri);
  return buildTextResourceContents(uri, JSON.stringify(sanitizedPack, null, 2), 'application/json');
}

export function matchesPolicyEnforcedResourceUri(uri: string): boolean {
  return (
    uri.startsWith(FILE_RESOURCE_URI_PREFIX)
    || uri.startsWith(CHUNK_RESOURCE_URI_PREFIX)
    || uri.startsWith(SYMBOL_RESOURCE_URI_PREFIX)
    || uri.startsWith(CONTEXT_PACK_RESOURCE_URI_PREFIX)
  );
}
