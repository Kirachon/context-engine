import type { SearchResult } from '../../mcp/serviceClient.js';
import type { InternalSearchResult } from './types.js';
import {
  buildIdentifierPathSignals,
  computeExactMatchBoost,
  tokenizeSearchInput,
} from './searchHeuristics.js';

function parseLineStart(lines?: string): number {
  if (!lines) return Number.MAX_SAFE_INTEGER;
  const match = lines.match(/(\d+)/);
  if (!match) return Number.MAX_SAFE_INTEGER;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

export interface LexicalScoreOptions {
  query: string;
  queryVariant: string;
  variantIndex: number;
  variantWeight: number;
}

export function scoreLexicalCandidates(
  results: SearchResult[],
  options: LexicalScoreOptions
): InternalSearchResult[] {
  if (results.length === 0) return [];

  // Re-scoring already ranked question windows as bag-of-words documents
  // counts conversational filler again and promotes snippets with repeated text.
  if (results.every(result => result.questionPassage)) {
    return results.map(result => ({
      ...result,
      queryVariant: options.queryVariant,
      variantIndex: options.variantIndex,
      variantWeight: options.variantWeight,
      retrievalSource: 'lexical',
      lexicalScore: result.relevanceScore,
      combinedScore: result.relevanceScore,
      tieBreakPath: result.path,
      tieBreakLine: parseLineStart(result.lines),
    }));
  }
  const tokens = tokenizeSearchInput(options.query);
  if (tokens.length === 0) {
    return results.map((result) => ({
      ...result,
      retrievalSource: 'lexical',
      lexicalScore: 0,
      combinedScore: 0,
      tieBreakPath: result.path,
      tieBreakLine: parseLineStart(result.lines),
      queryVariant: options.queryVariant,
      variantIndex: options.variantIndex,
      variantWeight: options.variantWeight,
    }));
  }

  const docs = results.map((result) => {
    const body = `${result.path}\n${result.content ?? ''}`.toLowerCase();
    const length = body.match(/[a-z0-9_./-]+/g)?.length ?? 1;
    return { result, body, length, tf: 0, bm25: 0 };
  });
  const avgDocLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length;
  const k1 = 1.2;
  const b = 0.75;

  // Reuse one frequency per document for each token. This keeps the original
  // token order and needs no document-by-token matrix or second text scan.
  for (const token of tokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'gi');
    let df = 0;
    for (const doc of docs) {
      doc.tf = doc.body.match(regex)?.length ?? 0;
      if (doc.tf > 0) df += 1;
    }
    if (df === 0) continue;
    const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
    for (const doc of docs) {
      const tf = doc.tf;
      if (tf === 0) continue;
      const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.length / avgDocLength)));
      doc.bm25 += idf * tfNorm;
    }
  }

  const scored = docs.map((doc) => {
    let score = doc.bm25;
    const lowerPath = doc.result.path.toLowerCase();
    const pathHits = tokens.reduce((hits, token) => (lowerPath.includes(token) ? hits + 1 : hits), 0);
    score += pathHits * 0.12;
    score += computeExactMatchBoost({
      query: options.query,
      path: doc.result.path,
      content: doc.result.content ?? '',
      lines: doc.result.lines,
      chunkId: doc.result.chunkId,
    });

    const identifierSignals = buildIdentifierPathSignals(options.query, doc.result.path);
    if (identifierSignals.exactBasenameMatch) {
      score += identifierSignals.isCodePath ? 6.5 : 4.5;
    } else if (identifierSignals.pathTokenCoverage > 0) {
      score += identifierSignals.pathTokenCoverage * (identifierSignals.isCodePath ? 2.2 : 1.6);
    }
    if (identifierSignals.isIdentifierQuery && identifierSignals.isCodePath && identifierSignals.pathTokenCoverage > 0) {
      score += identifierSignals.isScriptPath ? 1.2 : 0.8;
    }
    if (
      identifierSignals.isIdentifierQuery
      && identifierSignals.isTestPath
      && !identifierSignals.queryMentionsTest
    ) {
      score -= identifierSignals.exactBasenameMatch ? 4 : 1.5;
    }
    if (identifierSignals.isIdentifierQuery && !identifierSignals.exactBasenameMatch) {
      if (identifierSignals.isArtifactPath) {
        score -= 6;
      }
      if (identifierSignals.isConfigPath) {
        score -= 4;
      }
      if (identifierSignals.isJsonPath && !identifierSignals.isCodePath) {
        score -= 4;
      }
    }

    return { doc, rawScore: score };
  });

  const maxRaw = scored.reduce((max, item) => Math.max(max, item.rawScore), 0);
  const normalize = (value: number) => (maxRaw > 0 ? Math.max(0, Math.min(1, value / maxRaw)) : 0);

  const ranked = scored.map(({ doc, rawScore }, index) => {
    const normalizedScore = normalize(rawScore);
    return {
      result: {
        ...doc.result,
        retrievalSource: 'lexical',
        lexicalScore: normalizedScore,
        relevanceScore: normalizedScore,
        combinedScore: normalizedScore,
        tieBreakPath: doc.result.path,
        tieBreakLine: parseLineStart(doc.result.lines),
        queryVariant: options.queryVariant,
        variantIndex: options.variantIndex,
        variantWeight: options.variantWeight,
      } satisfies InternalSearchResult,
      normalizedScore,
      index,
    };
  });

  ranked.sort((left, right) => {
    if (right.normalizedScore !== left.normalizedScore) {
      return right.normalizedScore - left.normalizedScore;
    }
    if (left.result.path !== right.result.path) {
      return left.result.path.localeCompare(right.result.path);
    }
    const leftLine = left.result.tieBreakLine ?? Number.MAX_SAFE_INTEGER;
    const rightLine = right.result.tieBreakLine ?? Number.MAX_SAFE_INTEGER;
    if (leftLine !== rightLine) {
      return leftLine - rightLine;
    }
    return left.index - right.index;
  });

  return ranked.map(({ result }) => result);
}
