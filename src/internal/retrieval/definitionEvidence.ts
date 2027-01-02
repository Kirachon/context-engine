import type * as TsTypes from 'typescript';
import { createRequire } from 'node:module';
import type { GraphPayloadFile } from '../graph/persistentGraphStore.js';
import { SecretScrubber } from '../../reactive/guardrails/secretScrubber.js';
import { extractDeclarationMetadata } from './chunking.js';
import { isOperationalDocsQuery } from '../../retrieval/providers/queryHeuristics.js';

/** Definition hints use names and paths only. The caller must re-read and verify source. */
export interface DefinitionSite {
  path: string;
  name: string;
  kind: string;
  start: number;
  end: number;
  hash: string;
}
export type DefinitionQuery = { exact: string; boundary: RegExp } | { concepts: string[]; wantsTests: boolean; wantsTypes: boolean; shortLabel?: true };
type ConceptSite = DefinitionSite & { names: Set<string>; paths: Set<string>; test: boolean };
export interface DefinitionCatalog {
  entries: ConceptSite[];
  exact: Map<string, ConceptSite[]>;
  postings: Map<string, number[]>;
  byPath: Map<string, ConceptSite[]>;
}

const MAX_SYMBOLS = 100_000;
const MAX_CANDIDATES = 20_000;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\./i;
const STOP = new Set(('a an the this that these those it its we i you our your they their what where how which why when ' +
  'does do did are is was were be been being can could should would will may might ' +
  'in on at to of from by for with as into after before during while and also ' +
  'code implementation function method class thing things actual really currently work works ' +
  'find locate show explain tell identify give used uses use using').split(' '));

// Conservative morphological families and broad software verbs. Do not conflate
// opposite actions (read/write, enable/disable, delete/archive, start/stop).
const families = [
  'generate generates generated generating generation generator generators',
  'construct constructs constructed constructing construction build builds built building',
  'config configs configure configures configured configuring configuration configurations',
  'env environment environments',
  'id ids identity identities identifier identifiers',
  'estimate estimates estimated estimating estimation',
  'format formats formatted formatting',
  'produce produces produced producing production',
  'execute executes executed executing execution run runs running',

  'calculate calculates calculated calculating calculation calculations compute computes computed computing computation computations',
  'choose chooses chosen choosing select selects selected selecting selection selections pick picks picked picking',
  'acquire acquires acquired acquiring acquisition acquisitions obtain obtains obtained obtaining',
  'repeat repeats repeated repeating repetition repetitions repetitive',
  'assemble assembles assembled assembling assembly assemblies',
  'derive derives derived deriving derivation derivations infer infers inferred inferring inference',
  'normalize normalizes normalized normalizing normalization',
  'summarize summarizes summarized summarizing summary summaries',
  'discover discovers discovered discovering discovery',
  'validate validates validated validating validation verify verifies verified verifying verification',
  'initialize initializes initialized initializing initialization',
  'expire expires expired expiring expiration expiry',
  'delete deletes deleted deleting deletion remove removes removed removing removal',
  'auth authenticate authenticates authenticated authenticating authentication',
  'name names named naming',
  'sample samples sampled sampling measure measures measured measuring measurement measurements snapshot snapshots',
  'penalize penalizes penalized penalizing penalty penalties',
  'sequence sequences sequential order orders ordered ordering',
  'benchmark benchmarks bench benches',
  'adapt adapts adapted adapting adapter adapters convert converts converted converting conversion conversions',
  'save saves saved saving persist persists persisted persisting persistence store stores stored storing write writes written writing',
  'read reads reading retrieve retrieves retrieved retrieving retrieval fetch fetches fetched fetching load loads loaded loading',
  'enable enables enabled enabling activation activate activates activated activating',
  'disable disables disabled disabling deactivate deactivates deactivated deactivating',
  'create creates created creating creation add adds added adding addition',
  'start starts started starting launch launches launched launching begin begins began beginning',
  'stop stops stopped stopping cancel cancels cancelled canceled cancelling canceling abort aborts aborted aborting',

  'assess assesses assessed assessing assessment evaluate evaluates evaluated evaluating evaluation',
];
const familyByWord = new Map(families.flatMap(family => {
  const words = family.split(' ');
  return words.map(word => [word, words[0]] as const);
}));
const GENERIC = new Set(['calculate', 'choose', 'derive', 'validate', 'generate', 'get', 'set',
  'create', 'build', 'construct', 'make', 'check', 'resolve', 'process', 'handle', 'return', 'run'].map(stem));

function stem(word: string): string {
  const family = familyByWord.get(word);
  if (family) return family;
  if (word.length >= 5 && word.endsWith('ies')) word = word.slice(0, -3) + 'y';
  else if (word.length >= 5 && /(?:ches|shes|sses|xes|zes)$/.test(word)) word = word.slice(0, -2);
  else if (word.length >= 4 && /[^siu]s$/.test(word)) word = word.slice(0, -1);
  if (word.length >= 6 && /(?:ing|ed)$/.test(word)) word = word.replace(/(?:ing|ed)$/, '');
  if (word.length >= 5 && word.endsWith('e')) word = word.slice(0, -1);
  return word;
}

// Treat source notation (e.g. exportV2Manifest) and prose versions alike.
// Scope number folding to an explicit version designator; counts and units are
// not versions and remain on the existing literal/keyword route.
const versionWords: Record<string, string> = {
  one:'1', two:'2', three:'3', four:'4', five:'5', six:'6', seven:'7', eight:'8', nine:'9', ten:'10',
};
function normalizeVersionTerms(text: string): string {
  return text.replace(/\bversion[ -]+(one|two|three|four|five|six|seven|eight|nine|ten|[0-9]{1,2})\b/gi,
    (_, n: string) => 'version' + (versionWords[n.toLowerCase()] ?? n))
    .replace(/\bv([0-9]{1,2})\b/gi, 'version$1');
}

function tokens(value: string): string[] {
  return [...new Set(normalizeVersionTerms(value.replace(/\b([A-Z]{2,})s\b/g, '$1')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
    .toLowerCase().replace(/\b(?:filenames?|filepaths?)\b/g, w => w.replace(/^file/, 'file ')).split(/[^a-z0-9]+/g)
    .filter(word => (word.length >= 3 || word === 'id' || word === 'ai') && !STOP.has(word))
    .map(stem))];
}

export const definitionConcepts = tokens;

export function opposesRequestedAction(concepts: readonly string[], names: ReadonlySet<string>): boolean {
  return [['save', 'read'], ['enable', 'disable'], ['delete', 'create'], ['start', 'stop']].some(([a, b]) =>
    (concepts.includes(a) && !concepts.includes(b) && names.has(b) && !names.has(a)) ||
    (concepts.includes(b) && !concepts.includes(a) && names.has(a) && !names.has(b)));
}

export function parseDefinitionQuery(input: string): DefinitionQuery | undefined {
  const query = input.trim();
  // A source-looking exact identifier is distinct from a natural word, path,
  // quoted literal, qualified name, filter, or structured search expression.
  if (/^[A-Za-z_$][A-Za-z0-9_$]{2,79}$/.test(query) && /[a-z][A-Z]|_[A-Za-z]|\d/.test(query)) {
    const safe = query.replace(/\$/g, '\\$');
    return { exact: query, boundary: new RegExp('(?<![\\p{L}\\p{N}\\p{M}_$])' + safe + '(?![\\p{L}\\p{N}\\p{M}_$])', 'u') };
  }
  // Questions about callers/tests/references or negation are not requests for
  // a declaration; ordinary numeric/quoted/structured lookup stays unchanged.
  const question = /^(?:where|which|how|what|why|when|find|locate|show|identify|explain)\s/i.test(query);
  if (query.length > 300
    || /\b(?:documentation|readme|tutorial|quickstart|installation guide)\b/i.test(query)
    || /[^A-Za-z_ ?,.-]|[a-z]\.[a-z]|(?:^|\s)-/i.test(query.replace(/\b(?:version\s+|v)[0-9]{1,2}\b/gi, 'version'))
    || /\b(?:no|not|never|rather than|except|without|excluding|ignore(?!\s+(?:rules?|patterns?|files?|configuration))|avoid|only|callers?|references?|call sites?|invocations?|re-exports?|imports?)\b/i.test(query)
    || /\b(?:OR|AND|NEAR)\b/.test(query) || (isOperationalDocsQuery(query) &&
      !/^(?:how do (?:i|we) (?:parse|encode|decode|serialize|deserialize|tokenize)|which (?:routine|algorithm))\b/i.test(query))) return;
  const concepts = tokens(query);
  // A compact noun label can describe a declaration without a question word.
  // Keep explicit docs/tests, navigation syntax and vague single words on the
  // existing route. The candidate scorer also requires strong name coverage.
  if (!question && (!/^[A-Za-z][A-Za-z_-]*(?:\s+[A-Za-z][A-Za-z_-]*){1,5}$/.test(query)
      || concepts.length > 5 || /\b(?:docs?|documentation|readme|tutorial|guide|examples?|fixtures?|specs?)\b/i.test(query)
      || /\btests?$/i.test(query) || /^(?:tests?|specs?)\s+for\b/i.test(query))) return;
  if (concepts.length < 2 || concepts.length > 18) return;
  return { concepts, ...(!question ? { shortLabel: true as const } : {}), wantsTests: /\b(?:tests?|specs?)\s+(?:for|cover|exercise|verify|validate)\b/i.test(query),
    wantsTypes: /\b(?:interface|type definition|schema|data shape|fields|properties)\b/i.test(query) };
}

export function createDefinitionCatalog(graph: GraphPayloadFile, allowed: (path: string) => boolean): DefinitionCatalog | undefined {
  if (graph.symbols.length > MAX_SYMBOLS) return;
  const files = new Map(graph.files.map(file => [file.path, file]));
  const defs = new Map(graph.definitions.map(def => [def.symbol_id, def]));
  const entries: ConceptSite[] = [];
  const exact = new Map<string, ConceptSite[]>();
  const postings = new Map<string, number[]>();
  const byPath = new Map<string, ConceptSite[]>();
  const pathWords = new Map<string, Set<string>>();
  const allowedPaths = new Map<string, boolean>();
  for (const s of graph.symbols) {
    const f = files.get(s.path), d = defs.get(s.id);
    if (!f || !d || s.file_id !== f.id || d.path !== s.path || s.kind === 'unknown' ||
        d.start_line !== s.start_line || d.end_line !== s.end_line || s.start_line < 1 ||
        s.end_line < s.start_line) continue;
    if (!allowedPaths.has(s.path)) allowedPaths.set(s.path, allowed(s.path));
    if (!allowedPaths.get(s.path)) continue;
    let paths = pathWords.get(s.path);
    if (!paths) {
      // Only meaningful path components, not file extension or generic src/test.
      paths = new Set(tokens(s.path.replace(/\.[^.\/]+$/, '')).filter(t => !['src', 'test', 'tests'].includes(t)));
      pathWords.set(s.path, paths);
    }
    const row: ConceptSite = { path: s.path, name: s.name, kind: s.kind, start: s.start_line, end: s.end_line,
      hash: f.hash, names: new Set(tokens(s.name)), paths, test: TEST_PATH.test(s.path) };
    const index = entries.push(row) - 1;
    const peers = byPath.get(row.path) ?? [];
    peers.push(row); byPath.set(row.path, peers);
    const same = exact.get(row.name) ?? [];
    same.push(row);
    exact.set(row.name, same);
    for (const term of new Set([...row.names, ...row.paths])) {
      const bucket = postings.get(term) ?? [];
      bucket.push(index);
      postings.set(term, bucket);
    }
  }
  return { entries, exact, postings, byPath };
}

export function selectDefinitionSites(catalog: DefinitionCatalog, query: DefinitionQuery, limit: number,
  allowed: (path: string) => boolean): DefinitionSite[] {
  if ('exact' in query) {
    return [...(catalog.exact.get(query.exact) ?? [])].filter(row => allowed(row.path))
      .sort((a, b) => Number(a.test) - Number(b.test) || a.path.localeCompare(b.path) || a.start - b.start)
      .slice(0, limit);
  }
  const byTerm = query.concepts.map(t => ({ t, rows: catalog.postings.get(t) ?? [],
    // IDF kept bounded for stable scores on small workspaces.
    weight: Math.min(5, 1 + Math.log(1 + catalog.entries.length / (1 + (catalog.postings.get(t)?.length ?? 0)))) }))
    .sort((a, b) => a.rows.length - b.rows.length);
  const candidates = new Set<number>();
  for (const term of byTerm) {
    if (term.rows.length > MAX_CANDIDATES || candidates.size + term.rows.length > MAX_CANDIDATES) continue;
    for (const index of term.rows) candidates.add(index);
  }
  const total = byTerm.reduce((sum, t) => sum + t.weight, 0);
  const ranked: Array<{ row: ConceptSite; score: number }> = [];
  for (const index of candidates) {
    const row = catalog.entries[index];
    if (!allowed(row.path) || (!query.wantsTests && row.test)) continue;
    let count = 0, nameCount = 0, nameSubjects = 0, subjectCount = 0, nameWeight = 0, pathWeight = 0;
    for (const { t, weight } of byTerm) {
      if (row.names.has(t)) {
        nameCount++; count++; nameWeight += weight;
        if (!GENERIC.has(t)) { subjectCount++; nameSubjects++; }
      } else if (row.paths.has(t)) {
        count++; pathWeight += weight;
        if (!GENERIC.has(t)) subjectCount++;
      }
    }
    // At least two distinct concepts, with real name evidence (not merely a
    // directory or a generic verb). Don't promote every similarly named file.
    if (count < 2 || !nameCount || !subjectCount || (nameWeight + pathWeight) / total < 0.24) continue;
    if (query.shortLabel && (nameCount < 2 || nameSubjects < 2)) continue;
    if (nameCount === 1 && count < 3 && (nameWeight + pathWeight) / total < 0.32) continue;
    if (opposesRequestedAction(query.concepts, row.names)) continue;
    const executable = row.kind === 'function' || row.kind === 'method';
    const typeKind = row.kind === 'interface' || row.kind === 'type';
    const kindBonus = query.wantsTypes ? (typeKind ? 0.25 : 0) : (executable ? 0.25 : typeKind ? -0.2 : 0);
    const score = (nameWeight * 2 + pathWeight * 0.65) / total + nameCount * 0.1 + kindBonus;
    ranked.push({ row, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.row.path.localeCompare(b.row.path) || a.row.start - b.row.start);
  const bestScore = ranked[0]?.score ?? 0;
  // Keep alternatives near the best conceptual match, each from a different
  // file, so a file with dozens of similarly named helpers can't monopolize.
  const paths = new Set<string>(), out: DefinitionSite[] = [];
  for (const { row, score } of ranked) {
    if (score < bestScore * 0.52 || paths.has(row.path)) continue;
    paths.add(row.path);
    out.push(row);
    if (out.length === limit) break;
  }
  return out;
}

/**
 * Reconcile a nominated file against real local function bodies. Name evidence
 * stays stronger than body/path terms. A bounded body window is a lexical
 * clue, not a generated explanation. At most 160 declarations per file.
 */
export function selectSourceDefinition(catalog: DefinitionCatalog, query: DefinitionQuery, path: string, source: string,
  nominated?: DefinitionSite, excludeNames?: ReadonlySet<string>): { site: DefinitionSite; score: number } | undefined {
  if ('exact' in query) return nominated ? { site: nominated, score: 1 } : undefined;
  const entries = catalog.byPath.get(path) ?? [];
  const same = entries.find(r => r.name === nominated?.name && r.start === nominated.start);
  const candidates = same ? [same, ...entries.filter(r => r !== same).slice(0, 159)] : entries.slice(0, 160);
  const lines = source.split('\n');
  const terms = query.concepts.map(t => ({
    term: t, weight: Math.min(5, 1 + Math.log(1 + catalog.entries.length / (1 + (catalog.postings.get(t)?.length ?? 0)))),
  }));
  const total = terms.reduce((n, t) => n + t.weight, 0);
  let best: { site: DefinitionSite; score: number } | undefined;
  for (const row of candidates) {
    if (row.test && !query.wantsTests || excludeNames?.has(row.name)) continue;
    if (!definitionSnippetFromLines(row, lines)) continue;
    const body = new Set(tokens(lines.slice(row.start - 1, Math.min(row.end, row.start + 79)).join('\n').slice(0, 6000)));
    let matched = 0, names = 0, nameSubjects = 0, bodies = 0, subject = 0, weight = 0, covered = 0;
    for (const { term, weight: w } of terms) {
      const inName = row.names.has(term), inBody = body.has(term), inPath = row.paths.has(term);
      if (!inName && !inBody && !inPath) continue;
      matched++; if (inName) names++; if (inBody) bodies++;
      if (!GENERIC.has(term)) { subject++; if (inName) nameSubjects++; }
      covered += w;
      weight += w * (inName ? 2 : inBody ? 1.1 : 0.65);
    }
    if (matched < 2 || !subject || !names && bodies < 2 || covered / total < 0.24) continue;
    if (query.shortLabel && (names < 2 || nameSubjects < 2)) continue;
    if (opposesRequestedAction(query.concepts, row.names)) continue;
    const executable = row.kind === 'function' || row.kind === 'method';
    const typeKind = row.kind === 'type' || row.kind === 'interface';
    const kind = query.wantsTypes ? (typeKind ? 0.25 : 0) : executable ? 0.25 : typeKind ? -0.2 : 0;
    const score = weight / total + names * 0.1 + kind;
    if (!best || score > best.score || score === best.score && row.start < best.site.start) best = { site: row, score };
  }
  return best ?? (nominated && !excludeNames?.has(nominated.name) && !query.shortLabel ? { site: nominated, score: 0 } : undefined);
}

export function sourceDefinitionSnippet(site: DefinitionSite, content: string):
  { content: string; lines: string; symbolOffset: number } | undefined {
  return definitionSnippetFromLines(site, content.split('\n'));
}
function definitionSnippetFromLines(site: DefinitionSite, lines: string[]):
  { content: string; lines: string; symbolOffset: number } | undefined {
  // A terminal LF terminates the last source line, not a new numbered line.
  const virtualEof = lines[lines.length - 1] === '';
  const count = lines.length - Number(virtualEof);
  if (site.start < 1 || site.start > count || site.end > lines.length || site.end < site.start) return;
  const end = Math.min(site.end, count);
  const header = lines[site.start - 1];
  // Graph records nominate a declaration, not a textual match. Re-establish its
  // header in verified bytes, excluding imports, stubs and incidental mentions.
  if (extractDeclarationMetadata(header).symbolName !== site.name) return;
  // A heuristic graph can mistake a type Name entry in an export/import
  // list for a type alias. Require an actual assignment before promotion.
  if (site.kind === 'type') {
    const prefix = lines.slice(site.start - 1, Math.min(end, site.start + 4)).join('\n');
    const name = site.name.replace(/\$/g, '\\$');
    if (!new RegExp('^\\s*(?:export\\s+)?type\\s+' + name + '(?:\\s*<[^;{}]{1,300}>)?\\s*=').test(prefix)) return;
  }
  const offset = header.indexOf(site.name);
  if (offset < 0) return;
  // Return a bounded contiguous source excerpt starting on the declaration.
  // Use exact source bytes, retaining CR if present, and never cut a surrogate.
  let excerpt = '';
  for (let i = site.start - 1; i < Math.min(end, site.start + 15); i++) {
    const line = (i === site.start - 1 ? '' : '\n') + lines[i];
    if (excerpt.length + line.length > 1400) {
      if (!excerpt) {
        excerpt = line.slice(0, 1400);
        if (/[\uD800-\uDBFF]$/.test(excerpt)) excerpt = excerpt.slice(0, -1);
      }
      break;
    }
    excerpt += line;
  }
  if (!excerpt || offset + site.name.length > excerpt.length) return;
  return { content: excerpt, lines: `${site.start}-${site.start + excerpt.split('\n').length - 1}`, symbolOffset: offset };
}

const scrubber = new SecretScrubber();
const lazyRequire = createRequire(import.meta.url);

/** Prove only non-literal language syntax using an in-memory AST (no resolution or IO). */
type Detections = ReturnType<SecretScrubber['scrub']>['detectedSecrets'];
function genericSyntaxProof(source: string, path: string, detections: Detections,
  visible: Detections, excerptOffset: number): boolean {
  // For languages without a supported syntax parser, keep the conservative
  // prior proof rather than silently weakening secret scanning.
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) return false;
  let ts: typeof TsTypes;
  try { ts = lazyRequire('typescript') as typeof TsTypes; } catch { return false; }
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  if ((tree as unknown as {parseDiagnostics?: readonly unknown[]}).parseDiagnostics?.length) return false;
  const spans: Array<{ start: number; end: number; valueStart: number; valueEnd: number; visibleDefault: boolean }> = [];
  const safeReference = (node: TsTypes.Expression, depth = 0): boolean => {
    if (depth > 8) return false;
    if (ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword) return true;
    if (ts.isPropertyAccessExpression(node)) return safeReference(node.expression, depth + 1) && ts.isIdentifier(node.name);
    if (ts.isElementAccessExpression(node)) return safeReference(node.expression, depth + 1) &&
      !!node.argumentExpression && (ts.isIdentifier(node.argumentExpression) ||
        // A single decimal digit at the actual AST index position is a
        // structural array index (e.g. match[1]), not a credential literal.
        ts.isNumericLiteral(node.argumentExpression) && /^[0-9]$/.test(node.argumentExpression.getText(tree)));
    if (ts.isCallExpression(node)) return safeReference(node.expression, depth + 1) &&
      node.arguments.every(arg => safeReference(arg, depth + 1)) &&
      (node.typeArguments ?? []).every(arg => safeType(arg, depth + 1));
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      return safeReference(node.left, depth + 1) && safeReference(node.right, depth + 1);
    if (ts.isParenthesizedExpression(node)) return safeReference(node.expression, depth + 1);
    return false;
  };
  const safeType = (node: TsTypes.TypeNode, depth = 0): boolean => {
    if (depth > 8) return false;
    if ([ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.BooleanKeyword,
      ts.SyntaxKind.UnknownKeyword, ts.SyntaxKind.AnyKeyword, ts.SyntaxKind.VoidKeyword,
      ts.SyntaxKind.UndefinedKeyword, ts.SyntaxKind.NeverKeyword, ts.SyntaxKind.ObjectKeyword,
      ts.SyntaxKind.BigIntKeyword, ts.SyntaxKind.SymbolKeyword].includes(node.kind)) return true;
    if (ts.isTypeReferenceNode(node)) return (node.typeArguments ?? []).every(t => safeType(t, depth + 1));
    if (ts.isArrayTypeNode(node)) return safeType(node.elementType, depth + 1);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) return node.types.every(t => safeType(t, depth + 1));
    return false;
  };
  const add = (name: TsTypes.Node | undefined, value: TsTypes.Node | undefined, approved: boolean, visibleDefault = false) => {
    if (!name || !value || !approved || !ts.isIdentifier(name)) return;
    spans.push({ start: name.getStart(tree), end: name.end, valueStart: value.getStart(tree), valueEnd: value.end, visibleDefault });
  };
  // A ratio such as unitsPerToken is a numerical measure, not a bearer token.
  // Require explicit numeric typing or a division by the very same parameter
  // in this function's own body. Never descend into a nested function.
  const isRateParameter = (n: TsTypes.ParameterDeclaration): boolean => {
    if (!ts.isIdentifier(n.name) || !/^[a-z][a-zA-Z]*PerToken$/.test(n.name.text)) return false;
    if (n.type) return n.type.kind === ts.SyntaxKind.NumberKeyword;
    const parent = n.parent;
    if (!ts.isFunctionDeclaration(parent) && !ts.isMethodDeclaration(parent) && !ts.isArrowFunction(parent)
        && !ts.isFunctionExpression(parent)) return false;
    if (!parent.body) return false;
    const todo: TsTypes.Node[] = [parent.body];
    for (let i = 0; i < 256 && todo.length; i++) {
      const next = todo.pop()!;
      if (ts.isFunctionLike(next) || ts.isClassLike(next)) continue;
      if (ts.isBinaryExpression(next) && next.operatorToken.kind === ts.SyntaxKind.SlashToken
          && ts.isIdentifier(next.right) && next.right.text === n.name.text) return true;
      ts.forEachChild(next, child => { todo.push(child); });
    }
    return false;
  };
  // A low-confidence suffix match can end after the *receiver identifier*
  // of a multiline array predicate (e.g. xxxLikeToken = input\n.split(...).some(...)).
  // Prove this narrow nonliteral case outside the excerpt only. Never mark
  // the rest of the expression safe, or exempt the plain credential name.
  const booleanReceiver = (n: TsTypes.VariableDeclaration) => {
    if (!ts.isIdentifier(n.name) || !/^[a-z][a-zA-Z0-9]*LikeToken$/.test(n.name.text)
        || !n.initializer || !ts.isCallExpression(n.initializer)) return;
    let cur: TsTypes.Expression = n.initializer;
    if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression) || !['some','every'].includes(cur.expression.name.text)
        || cur.arguments.length !== 1 || !ts.isArrowFunction(cur.arguments[0])) return;
    // Never trust a method named "some" on a user object. Prove the
    // receiver comes from a string parameter (possibly through local const
    // aliases and built-in trim / replace-with-whitespace only). Work inside
    // the same function's direct block; reject shadows and complex closures.
    if (!ts.isVariableDeclarationList(n.parent) || !(n.parent.flags & ts.NodeFlags.Const)
        || !ts.isVariableStatement(n.parent.parent) || !ts.isBlock(n.parent.parent.parent)) return;
    const block=n.parent.parent.parent, fn=block.parent;
    if (!ts.isFunctionDeclaration(fn) && !ts.isMethodDeclaration(fn) && !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))return;
    const defs=new Map<string,TsTypes.Expression | true>();
    for(const p of fn.parameters) if(ts.isIdentifier(p.name) && p.type?.kind===ts.SyntaxKind.StringKeyword)defs.set(p.name.text,true);
    for(const st of block.statements) {
      if(st===n.parent.parent)break;
      if(!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const))continue;
      for(const d of st.declarationList.declarations)if(ts.isIdentifier(d.name) && d.initializer)defs.set(d.name.text,d.initializer);
    }
    const fromString=(x:TsTypes.Expression,depth=0):boolean=>{
      if(depth>8)return false;
      if(ts.isIdentifier(x)){
        const decl=defs.get(x.text);return decl===true || !!decl && fromString(decl,depth+1);
      }
      if(!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression))return false;
      const name=x.expression.name.text;
      return (name==='trim' && x.arguments.length===0 || name==='replace' && x.arguments.length===2
        && x.arguments[0].kind===ts.SyntaxKind.RegularExpressionLiteral && ts.isStringLiteral(x.arguments[1])
        && /^\s*$/.test(x.arguments[1].text)) && fromString(x.expression.expression,depth+1);
    };
    const safePredicate=(cb:TsTypes.Expression):boolean=>{
      if (!ts.isArrowFunction(cb) || cb.parameters.length!==1 ||!ts.isIdentifier(cb.parameters[0].name)||ts.isBlock(cb.body))return false;
      const param=cb.parameters[0].name.text;
      const plain=(node:TsTypes.Expression,depth:number):boolean=>{
        if(depth>8)return false;
        if(ts.isIdentifier(node))return node.text===param;
        if(ts.isNumericLiteral(node))return /^\d{1,2}$/.test(node.text);
        if(ts.isPropertyAccessExpression(node))return ts.isIdentifier(node.expression)&&node.expression.text===param&&node.name.text==='length';
        if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
          const prop=node.expression;
          if(ts.isIdentifier(prop.expression)&&prop.expression.text===param)
            return ['trim','toLowerCase','toUpperCase'].includes(prop.name.text)&&node.arguments.length===0;
          return prop.expression.kind===ts.SyntaxKind.RegularExpressionLiteral &&
            prop.name.text==='test' && node.arguments.length===1 && ts.isIdentifier(node.arguments[0])&&node.arguments[0].text===param;
        }
        return ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken,ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.GreaterThanEqualsToken,ts.SyntaxKind.GreaterThanToken,ts.SyntaxKind.LessThanToken,
          ts.SyntaxKind.LessThanEqualsToken,ts.SyntaxKind.EqualsEqualsEqualsToken].includes(node.operatorToken.kind) &&
          plain(node.left,depth+1)&&plain(node.right,depth+1);
      };
      return plain(cb.body,0);
    };
    let sawSplit=false;
    for(let depth=0;depth<8 && ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression);depth++) {
      const prop=cur.expression;
      if(sawSplit || cur.arguments.length!==1) return;
      if(prop.name.text==='split') {
        if(cur.arguments[0].kind!==ts.SyntaxKind.RegularExpressionLiteral) return;
        sawSplit=true;
      } else if(!(['some','every','map','filter'].includes(prop.name.text) && (safePredicate(cur.arguments[0])
        || prop.name.text==='filter' && ts.isIdentifier(cur.arguments[0]) && cur.arguments[0].text==='Boolean')))return;
      cur=prop.expression;
    }
    if(sawSplit && ts.isIdentifier(cur) && fromString(cur) && /^\s*\r?\n\s*\./.test(source.slice(cur.end,cur.end+100)))
      add(n.name,cur,true); // visibleDefault remains false.
  };
  const visit = (node: TsTypes.Node) => {
    if (ts.isVariableDeclaration(node)) booleanReceiver(node);
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
      const n = node as TsTypes.VariableDeclaration | TsTypes.ParameterDeclaration | TsTypes.PropertyDeclaration;
      if (n.type) add(n.name, n.type, safeType(n.type));
      if (n.initializer && !ts.isIdentifier(n.initializer) && !ts.isNumericLiteral(n.initializer))
        add(n.name, n.initializer, safeReference(n.initializer),
          // A whole captured parameter default may be returned only for the
          // exact form "param = NAMED_CONSTANT.param". No literals, arbitrary
          // property chains, computed keys, call expressions or initializers.
          ts.isParameter(node) && isRateParameter(node) && ts.isIdentifier(n.name) && ts.isPropertyAccessExpression(n.initializer)
          && !n.initializer.questionDotToken && ts.isIdentifier(n.initializer.expression)
          && /^[A-Z][A-Z0-9_]+$/.test(n.initializer.expression.text)
          && n.initializer.name.text === n.name.text
          && /^[A-Z][A-Z0-9_]+\.[A-Za-z_$][\w$]*$/.test(n.initializer.getText(tree)));
    } else if (ts.isPropertyAssignment(node) && !ts.isIdentifier(node.initializer) && !ts.isNumericLiteral(node.initializer)) {
      add(node.name, node.initializer, safeReference(node.initializer));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        !ts.isIdentifier(node.right) && !ts.isNumericLiteral(node.right)) {
      const name = ts.isPropertyAccessExpression(node.left) ? node.left.name : node.left;
      add(name, node.right, safeReference(node.right));
    }
  };
  // Use an explicit bounded work list rather than recursion on untrusted
  // source nesting. Syntax parse/traversal failures are handled fail-closed.
  const pending: TsTypes.Node[] = [tree];
  let visited = 0;
  while (pending.length) {
    if (++visited > 100_000 || pending.length > 100_000) return false;
    const node = pending.pop()!;
    visit(node);
    ts.forEachChild(node, child => { pending.push(child); });
  }
  function proven(detection: Detections[number], offset: number, returned: boolean): boolean {
    const start = detection.startIndex + offset, end = detection.endIndex + offset;
    const found = source.slice(start, end);
    const delimiter = /^(?:secret|token|password|passwd|pwd)\s*[=:]\s*/i.exec(found);
    if (!delimiter || /["'\x60]/.test(found)) return false;
    const rhs = start + delimiter[0].length;
    return spans.some(span => (!returned || (span.visibleDefault && start > span.start && end >= span.valueEnd))
      && start >= span.start && start < span.end && rhs === span.valueStart
      && (end <= span.valueEnd || /^[;,):}\]]*$/.test(source.slice(span.valueEnd, end))));
  }
  return detections.every(d => proven(d, 0, false)) && visible.every(d => proven(d, excerptOffset, true));
}

export function isSafeDefinitionExcerpt(source: string, excerpt: string, path = 'definition.ts'): boolean {
  // Recognized credentials and quoted/literal generic matches remain
  // fail-closed throughout the file. Only an AST-proven type annotation or
  // non-literal property/index/call expression can establish a generic false
  // positive. In an emitted excerpt only an AST-proven numeric rate parameter
  // default referencing the matching member of a named constant is exempt.
  try {
    if (!excerpt || !source.includes(excerpt) || Buffer.byteLength(source, 'utf8') > 2 * 1024 * 1024 ||
        Buffer.byteLength(excerpt, 'utf8') > 8 * 1024) return false;
    const report = scrubber.scrub(source);
    if (report.detectedSecrets.length > 256 ||
        report.detectedSecrets.some(d => d.confidence !== 'low' || d.patternName !== 'generic_secret')) return false;
    const visible = scrubber.scrub(excerpt).detectedSecrets;
    if (visible.length && (visible.length > 256 || visible.some(d => d.confidence !== 'low' || d.patternName !== 'generic_secret'))) return false;
    if (!report.detectedSecrets.length && !visible.length) return true;
    const offset = source.indexOf(excerpt);
    if (visible.length && source.indexOf(excerpt, offset + 1) !== -1) return false;
    return genericSyntaxProof(source, path, report.detectedSecrets, visible, offset);
  } catch {
    return false;
  }
}

/** Whole-source proof for behavioral windows (no exception for a visible
 * low-confidence detection). The caller may cache the boolean only by verified
 * digest, graph, policy and path; it must check the actual window separately. */
export function isSafeBehaviorSource(source:string,path:string):boolean {
  try {
    if (!source || Buffer.byteLength(source)>512*1024) return false;
    const {detectedSecrets:d}=scrubber.scrub(source);
    if(d.length>256 || d.some(x=>x.confidence!=='low'||x.patternName!=='generic_secret'))return false;
    return !d.length || genericSyntaxProof(source,path,d,[],0);
  } catch { return false; }
}
export function isSafeBehaviorWindow(excerpt:string):boolean {
  try { return !!excerpt && Buffer.byteLength(excerpt)<=8192 && !scrubber.scrub(excerpt).detectedSecrets.length; }
  catch { return false; }
}
