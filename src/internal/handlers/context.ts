import type { ContextBundle, ContextOptions, ContextServiceClient, SearchResult } from '../../mcp/serviceClient.js';
import { normalizePathScopeInput } from '../../mcp/tooling/pathScope.js';
import { getInternalCache } from './performance.js';
import { handlerMemoScope } from './handlerMemoScope.js';

function normalizeContextOptionsForCache(options: ContextOptions): ContextOptions {
  const normalizedScope = normalizePathScopeInput({
    includePaths: options.includePaths,
    excludePaths: options.excludePaths,
  });

  return {
    ...options,
    ...(normalizedScope.includePaths ? { includePaths: normalizedScope.includePaths } : {}),
    ...(normalizedScope.excludePaths ? { excludePaths: normalizedScope.excludePaths } : {}),
    ...(options.externalSources
      ? {
          externalSources: options.externalSources.map((source) => ({
            type: source.type,
            url: source.url,
            host: source.host,
            label: source.label,
            sourceIndex: source.sourceIndex,
          })),
        }
      : {}),
  };
}

export async function internalContextBundle(
  query: string,
  serviceClient: ContextServiceClient,
  options: ContextOptions
): Promise<ContextBundle> {
  const accessCurrent = serviceClient.captureLookupAccessScope?.();
  if (accessCurrent?.() === false) throw new Error('Lookup access is unavailable; retry context retrieval.');
  const resolve = async () => {
    const bundle = await serviceClient.getContextForPrompt(query, options);
    if (accessCurrent?.() === false) {
      throw new Error('Lookup access changed; retry context retrieval.');
    }
    return bundle;
  };
  // These inputs may change independently of the source corpus. Leave their
  // existing service-level lifecycle in control instead of adding a handler memo.
  const memoryCacheSafe = () => options?.includeMemories === false || !serviceClient.hasApprovedMemoryState?.();
  if (options?.bypassCache || options?.includeDraftMemories || options?.externalSources?.length || !memoryCacheSafe()) {
    return resolve();
  }

  const scope = handlerMemoScope(serviceClient);
  if (scope === null) return resolve();

  const cache = getInternalCache();
  const normalizedOptions = normalizeContextOptionsForCache(options ?? {});
  const key = `context:${query}:${JSON.stringify(normalizedOptions)}`;
  const cacheKey = JSON.stringify([scope, key]);
  const cached = cache.get<ContextBundle>(cacheKey);
  if (cached && !cached.memories?.length && memoryCacheSafe()) {
    if (accessCurrent?.() === false) throw new Error('Lookup access changed; retry context retrieval.');
    return cached;
  }

  const bundle = await resolve();
  if (!bundle.memories?.length && memoryCacheSafe() && scope === handlerMemoScope(serviceClient)) cache.set(cacheKey, bundle);
  return bundle;
}

export function internalContextSnippet(
  results: SearchResult[],
  maxFiles: number,
  maxChars: number
): string | null {
  if (!results.length || maxFiles < 1 || maxChars < 1) {
    return null;
  }

  const fileMap = new Map<string, SearchResult>();
  for (const result of results) {
    if (!fileMap.has(result.path)) {
      fileMap.set(result.path, result);
      continue;
    }

    const existing = fileMap.get(result.path)!;
    const existingScore = existing.relevanceScore ?? 0;
    const currentScore = result.relevanceScore ?? 0;
    if (currentScore > existingScore) {
      fileMap.set(result.path, result);
    }
  }

  const entries = Array.from(fileMap.entries())
    .sort(([pathA, resultA], [pathB, resultB]) => {
      const scoreA = resultA.relevanceScore ?? 0;
      const scoreB = resultB.relevanceScore ?? 0;
      if (scoreB !== scoreA) {
        return scoreB - scoreA;
      }
      return pathA.localeCompare(pathB);
    })
    .slice(0, maxFiles);
  const lines: string[] = [];
  let remaining = maxChars;

  for (const [filePath, result] of entries) {
    const header = `File: ${filePath}\n`;
    const normalizedContent = result.content
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const snippet = normalizedContent.length > 300
      ? `${normalizedContent.slice(0, 300)}...`
      : normalizedContent;
    const entry = `${header}${snippet}\n`;

    if (entry.length > remaining) {
      break;
    }
    lines.push(entry);
    remaining -= entry.length;
  }

  if (!lines.length) {
    return null;
  }

  return lines.join('\n');
}
