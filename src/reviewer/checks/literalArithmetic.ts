import { createRequire } from 'node:module';
import type Parser from 'tree-sitter';
import type { DiffHunk, ParsedDiff, ParsedDiffFile } from '../../mcp/types/codeReview.js';
import type { EnterpriseFinding } from '../types.js';
import { normalizeWorkspaceRelativePath } from '../../workspace/pathValidation.js';

const require = createRequire(import.meta.url);
const NUMBER_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const MAX_SOURCE_CHARS = 256_000;
const MAX_TOTAL_CHARS = 1_024_000;
const MAX_FILES = 32;
const MAX_LOCATIONS = 10;

interface LiteralSite {
  file: string;
  startLine: number;
  endLine: number;
  column: number;
  numeratorIsZero: boolean;
}

export interface LiteralArithmeticResult {
  findings: EnterpriseFinding[];
  executed: boolean;
  warnings: string[];
}

// Require the postimage's advertised new-side line numbers. The shared diff
// parser may produce a spurious empty context line after the final newline.
function newSide(hunk: DiffHunk): string[] | null {
  if (!Number.isSafeInteger(hunk.new_start) || !Number.isSafeInteger(hunk.new_lines) ||
      hunk.new_start < 0 || hunk.new_lines < 0) return null;
  const result: string[] = [];
  for (const line of hunk.lines) {
    if (line.type === 'remove') continue;
    const number = line.new_line_number;
    if (number === undefined) return null;
    if (number >= hunk.new_start + hunk.new_lines &&
        line.type === 'context' && line.content === '') continue;
    if (number !== hunk.new_start + result.length || result.length >= hunk.new_lines) return null;
    result.push(line.content.replace(/\r$/, ''));
  }
  return result.length === hunk.new_lines ? result : null;
}

function sourceCandidate(file: ParsedDiffFile): boolean {
  return file.hunks.some(hunk => {
    const lines = hunk.lines.filter(line => line.type !== 'remove').map(line => line.content).join('\n');
    return lines.includes('/') && lines.includes('0');
  });
}

async function verifiedSource(
  file: ParsedDiffFile,
  readFile?: (file: string) => Promise<string>,
  preferPostimage = false
): Promise<{ text: string; prefix: boolean } | null> {
  const hunks: { start: number; lines: string[] }[] = [];
  for (const hunk of file.hunks) {
    const lines = newSide(hunk);
    if (!lines) return null;
    if (lines.length > 0) hunks.push({ start: hunk.new_start, lines });
  }
  if (!hunks.length) return null;

  // Starting at line 1 establishes lexical state from the supplied diff.
  // A later isolated hunk could be inside an unseen comment or template.
  let expected = 1;
  let contiguous = true;
  let prefixChars = 0;
  const prefix: string[] = [];
  for (const hunk of hunks) {
    if (hunk.start !== expected) {
      contiguous = false;
      break;
    }
    // Bound source assembly before joining/spreading untrusted hunk contents.
    for (const line of hunk.lines) {
      prefixChars += line.length + 1;
      if (prefixChars > MAX_SOURCE_CHARS) return null;
      prefix.push(line);
    }
    expected += hunk.lines.length;
  }
  if (contiguous && !preferPostimage) return { text: prefix.join('\n'), prefix: true };

  // An existing workspace file may supply the missing lexical state only when
  // every shown new-side hunk matches it exactly. The supplied reader enforces
  // the actual workspace/root/secret policy. Never bypass it or apply a patch.
  if (!readFile) return null;
  try {
    const safePath = normalizeWorkspaceRelativePath(file.new_path, 'diff file', { rejectOptionLike: true });
    const content = await readFile(safePath);
    if (typeof content !== 'string' || content.length > MAX_SOURCE_CHARS) return null;
    const normalized = content.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    for (const hunk of hunks) {
      if (hunk.start < 1 || hunk.start + hunk.lines.length - 1 > lines.length ||
          hunk.lines.some((line, i) => line !== lines[hunk.start - 1 + i])) return null;
    }
    return { text: normalized, prefix: false };
  } catch {
    return null;
  }
}

function numericLiteral(node: Parser.SyntaxNode | null, depth = 0): number | null {
  if (!node || depth > 8) return null;
  if (node.type === 'number') {
    // BigInts have different semantics, as do computed/dynamically typed operands.
    const text = node.text.replace(/_/g, '');
    if (/n$/i.test(text)) return null;
    const value = Number(text);
    return Number.isFinite(value) ? value : null;
  }
  if (node.type === 'parenthesized_expression') {
    const children = node.namedChildren.filter(child => child.type !== 'comment');
    return children.length === 1 ? numericLiteral(children[0], depth + 1) : null;
  }
  if (node.type === 'unary_expression') {
    const operator = node.childForFieldName('operator')?.type;
    if (operator !== '+' && operator !== '-') return null;
    const value = numericLiteral(node.childForFieldName('argument'), depth + 1);
    return value === null ? null : operator === '-' ? -value : value;
  }
  return null;
}

/**
 * Limited deterministic diagnostic for literal Number division by zero.
 * Do not invent syntax from an isolated diff fragment, evaluate code, infer
 * dynamic values, or treat comments/strings/regex literals as arithmetic.
 */
export async function checkLiteralZeroDivision(
  parsed: ParsedDiff,
  scopedFiles: readonly string[],
  readFile?: (file: string) => Promise<string>
): Promise<LiteralArithmeticResult> {
  const paths = new Set(scopedFiles.map(file => file.replace(/\\/g, '/')));
  const potential = parsed.files.filter(file =>
    !file.is_deleted && !file.is_binary && NUMBER_FILE.test(file.new_path) &&
    paths.has(file.new_path.replace(/\\/g, '/')) && sourceCandidate(file));
  if (!potential.length) return { findings: [], executed: false, warnings: [] };

  let parser: Parser;
  let ts: unknown;
  let tsx: unknown;
  try {
    const ParserClass = require('tree-sitter') as typeof Parser;
    const grammars = require('tree-sitter-typescript') as { typescript: unknown; tsx: unknown };
    parser = new ParserClass();
    parser.setTimeoutMicros(100_000);
    ts = grammars.typescript;
    tsx = grammars.tsx;
    if (!ts || !tsx) throw new Error('Grammar unavailable');
  } catch {
    return { findings: [], executed: false, warnings: ['Literal division preflight skipped: local syntax parser unavailable.'] };
  }

  let executed = false;
  let skipped = Math.max(0, potential.length - MAX_FILES);
  let chars = 0;
  let count = 0;
  const sites: LiteralSite[] = [];
  const seen = new Set<string>();
  for (const file of potential.slice(0, MAX_FILES)) {
    const source = await verifiedSource(file, readFile);
    if (source === null || chars + source.text.length > MAX_TOTAL_CHARS) {
      skipped++;
      continue;
    }
    chars += source.text.length;
    try {
      parser.setLanguage(/\.[jt]sx$/i.test(file.new_path) ? tsx : ts);
      let root = parser.parse(source.text).rootNode;
      // An otherwise matching prefix may end inside a statement. Try the
      // verified postimage when the caller has made it available.
      if (root.hasError && source.prefix && readFile) {
        const complete = await verifiedSource(file, readFile, true);
        if (complete && complete.text !== source.text && chars + complete.text.length <= MAX_TOTAL_CHARS) {
          chars += complete.text.length;
          root = parser.parse(complete.text).rootNode;
        }
      }
      // A partial/unparseable program cannot establish lexical context.
      if (root.hasError) {
        skipped++;
        continue;
      }
      executed = true;
      for (const expression of root.descendantsOfType('binary_expression')) {
        if (expression.childForFieldName('operator')?.type !== '/') continue;
        const left = numericLiteral(expression.childForFieldName('left'));
        const right = numericLiteral(expression.childForFieldName('right'));
        if (left === null || right === null || right !== 0) continue;
        const startLine = expression.startPosition.row + 1;
        const endLine = Math.max(startLine, expression.endPosition.row + (expression.endPosition.column > 0 ? 1 : 0));
        let changed = false;
        for (let line = startLine; line <= endLine; line++) {
          if (file.changed_lines.has(line)) { changed = true; break; }
        }
        if (!changed) continue;
        const column = expression.startPosition.column + 1;
        const key = JSON.stringify([file.new_path, startLine, endLine, column]);
        if (seen.has(key)) continue;
        seen.add(key);
        count++;
        if (sites.length < MAX_LOCATIONS) {
          sites.push({ file: file.new_path, startLine, endLine, column, numeratorIsZero: left === 0 });
        }
      }
    } catch {
      // Parser limits or native parser failures are advisory, not a review crash.
      try { parser.reset(); } catch { /* keep the review available */ }
      skipped++;
    }
  }

  const warnings = skipped ? [
    'Literal division preflight was incomplete: ' + skipped + ' candidate file(s) lacked verified syntax context or exceeded parsing limits.',
  ] : [];
  if (!sites.length) return { findings: [], executed, warnings };
  const first = sites[0];
  const evidence = sites.map(site =>
    site.file + ':L' + site.startLine + (site.endLine === site.startLine ? '' : '-' + site.endLine) +
    ' col ' + site.column + ': literal Number division with zero divisor produces ' +
    (site.numeratorIsZero ? 'NaN' : 'a signed Infinity') + ' if evaluated.');
  if (count > sites.length) evidence.push(String(count - sites.length) + ' additional literal divisions omitted from the location list.');
  return {
    executed,
    warnings,
    findings: [{
      id: 'PRE006',
      severity: 'MEDIUM',
      category: 'correctness',
      confidence: 0.99,
      title: 'Literal division by zero in changed JavaScript/TypeScript source',
      location: { file: first.file, startLine: first.startLine, endLine: first.endLine },
      evidence,
      impact: 'The literal expression produces a non-finite Number (Infinity or NaN) if evaluated; this may be intentional but can invalidate calculations.',
      recommendation: 'Confirm the desired behavior and use an explicit non-finite value or a valid denominator. Add a focused behavior test.',
    }],
  };
}
