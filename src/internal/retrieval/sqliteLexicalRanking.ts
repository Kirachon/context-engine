import {
  extractSymbolTokens,
  isIdentifierLikeQuery,
  normalizeSearchText,
  tokenizeSearchInput,
} from './searchHeuristics.js';

export interface RankedSqliteRow {
  path: string;
  chunk_id: string;
  lines: string;
  row_id: number;
  score?: number;
}

export interface RankedSqliteOptions {
  includeArtifacts?: boolean;
  includeDocs?: boolean;
  includeJson?: boolean;
  codeIntent?: boolean;
  opsEvidenceIntent?: boolean;
}

export function buildRankedSqliteMatch(query: string): { all: string; any: string; termCount: number } | null {
  // Keep explicit FTS syntax on the original query path.
  if (/\b(?:AND|OR|NOT|NEAR)\b|["*:()^{}]/.test(query) || /^\s*-/.test(query)) return null;
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
  if (!terms.length || terms.length > 64) return null;
  const quoted = terms.map(token => '"' + token + '"');
  return { all: quoted.join(' AND '), any: quoted.join(' OR '), termCount: terms.length };
}

export function rankSqliteCandidates(
  query: string,
  termCount: number,
  exact: readonly RankedSqliteRow[],
  broad: readonly RankedSqliteRow[],
  limit: number,
  options: RankedSqliteOptions = {}
): Array<{ row: RankedSqliteRow; rank: number; allTermsMatched: boolean }> {
  const normalized = normalizeSearchText(query);
  const tokens = tokenizeSearchInput(query);
  const symbols = extractSymbolTokens(query);
  const identifier = isIdentifierLikeQuery(query);
  const seen = new Set<string>();
  const ranked = [];
  for (const [rows, allTermsMatched] of [[exact, true], [broad, false]] as const) {
    for (const row of rows) {
      const key = row.path + '\0' + row.chunk_id;
      if (seen.has(key)) continue;
      seen.add(key);
      const path = row.path.toLowerCase().replace(/\\/g, '/');
      const haystack = normalizeSearchText([row.path, row.chunk_id, row.lines].join(' '));
      let rank = typeof row.score === 'number' && Number.isFinite(row.score)
        ? 1 / (1 + Math.exp(row.score)) : 0;
      if (haystack.includes(normalized)) rank += 8;
      for (const token of tokens) {
        if (haystack.includes(token)) rank += 1.5;
        if (path.includes(token)) rank += 0.8;
      }
      for (const symbol of symbols) if (haystack.includes(symbol)) rank += 3.5;
      if (identifier) rank += row.chunk_id ? 2.25 : 1.25;
      if (options.codeIntent) {
        if (/^(?:src|tests?|scripts)\//.test(path)) rank += 1.5;
        if (!options.includeDocs && /^(?:docs|benchmark|bench|tmp|coverage|dist|build)\//.test(path)) rank -= 1.5;
        if (!options.includeJson && /\.(?:json|jsonc)$/.test(path)) rank -= 1.5;
      }
      ranked.push({ row, rank, allTermsMatched });
    }
  }
  ranked.sort((a, b) => {
    if (termCount <= 3 && a.allTermsMatched !== b.allTermsMatched) return a.allTermsMatched ? -1 : 1;
    const delta = (b.rank + Number(b.allTermsMatched) * 2) - (a.rank + Number(a.allTermsMatched) * 2);
    if (delta !== 0) return delta;
    if (a.row.path !== b.row.path) return a.row.path < b.row.path ? -1 : 1;
    return a.row.chunk_id < b.row.chunk_id ? -1 : a.row.chunk_id === b.row.chunk_id ? 0 : 1;
  });
  // Preserve a second highly ranked chunk from a file, but defer further
  // repeats until other matching files have a chance. Small topK keeps diversity.
  const chosen: typeof ranked = [];
  const deferred: typeof ranked = [];
  const counts = new Map<string, number>();
  const secondChunkWindow = Math.ceil(limit / 2);
  for (const [index, item] of ranked.entries()) {
    const count = counts.get(item.row.path) ?? 0;
    if (count === 0 || (count === 1 && limit >= 4 && index < secondChunkWindow)) {
      chosen.push(item);
      counts.set(item.row.path, count + 1);
      if (chosen.length === limit) return chosen;
    } else {
      deferred.push(item);
    }
  }
  return chosen.concat(deferred.slice(0, limit - chosen.length));
}

