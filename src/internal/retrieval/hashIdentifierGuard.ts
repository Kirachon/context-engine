/**
 * Hash vectors bucket lexical tokens; nearest neighbours alone cannot verify
 * an exact identifier. Restrict single code-looking identifiers (or explicitly
 * backticked symbols); ordinary sentence/word search keeps normal retrieval.
 */
export function strictHashIdentifier(query: string): string | null {
  const trimmed = query.trim();
  const quoted = trimmed.charCodeAt(0) === 96 && trimmed.charCodeAt(trimmed.length - 1) === 96;
  const token = quoted ? trimmed.slice(1, -1) : trimmed;
  if (!/^[$A-Za-z_][$A-Za-z0-9_]*$/.test(token)) return null;
  return quoted || /[$_A-Z0-9]/.test(token) || token.length >= 12 ? token : null;
}
export function containsExactHashIdentifier(content: string, identifier: string): boolean {
  // The detector accepts ASCII identifiers; Unicode identifier continuations
  // are still part of a larger identifier rather than evidence of this one.
  const escaped = identifier.replace(/\$/g, '\\$&');
  return new RegExp('(?:^|[^\\p{ID_Continue}$\\u200c\\u200d])' + escaped +
    '(?![\\p{ID_Continue}$\\u200c\\u200d])', 'u').test(content);
}
