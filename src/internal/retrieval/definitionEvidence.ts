import type { GraphPayloadFile } from '../graph/persistentGraphStore.js';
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
export type DefinitionQuery = { exact: string; boundary: RegExp } | { concepts: string[]; wantsTests: boolean };
type ConceptSite = DefinitionSite & { names: Set<string>; paths: Set<string>; test: boolean };
export interface DefinitionCatalog {
  entries: ConceptSite[];
  exact: Map<string, ConceptSite[]>;
  postings: Map<string, number[]>;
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
  'sample samples sampled sampling',
  'assess assesses assessed assessing assessment evaluate evaluates evaluated evaluating evaluation',
];
const familyByWord = new Map(families.flatMap(family => {
  const words = family.split(' ');
  return words.map(word => [word, words[0]] as const);
}));
const GENERIC = new Set(['calculate', 'choose', 'derive', 'validate', 'generate', 'get', 'set',
  'create', 'build', 'make', 'check', 'resolve', 'process', 'handle', 'return', 'run'].map(stem));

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

function tokens(value: string): string[] {
  return [...new Set(value.replace(/\b([A-Z]{2,})s\b/g, '$1')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase().replace(/\b(?:filenames?|filepaths?)\b/g, w => w.replace(/^file/, 'file ')).split(/[^a-z0-9]+/g)
    .filter(word => (word.length >= 3 || word === 'id' || word === 'ai') && !STOP.has(word))
    .map(stem))];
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
  if (query.length > 300 || !/^(?:where|which|how|what|why|when|find|locate|show|identify|explain)\s/i.test(query)
    || /[^A-Za-z_ ?,.-]|[a-z]\.[a-z]|(?:^|\s)-/i.test(query)
    || /\b(?:no|not|never|rather than|except|without|excluding|ignore(?!\s+(?:rules?|patterns?|files?|configuration))|avoid|only|callers?|references?|call sites?|invocations?|re-exports?|imports?)\b/i.test(query)
    || /\b(?:OR|AND|NEAR)\b/.test(query) || isOperationalDocsQuery(query)) return;
  const concepts = tokens(query);
  if (concepts.length < 2 || concepts.length > 18) return;
  return { concepts, wantsTests: /\b(?:tests?|specs?)\s+(?:for|cover|exercise|verify|validate)\b/i.test(query) };
}

export function createDefinitionCatalog(graph: GraphPayloadFile, allowed: (path: string) => boolean): DefinitionCatalog | undefined {
  if (graph.symbols.length > MAX_SYMBOLS) return;
  const files = new Map(graph.files.map(file => [file.path, file]));
  const defs = new Map(graph.definitions.map(def => [def.symbol_id, def]));
  const entries: ConceptSite[] = [];
  const exact = new Map<string, ConceptSite[]>();
  const postings = new Map<string, number[]>();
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
    const same = exact.get(row.name) ?? [];
    same.push(row);
    exact.set(row.name, same);
    for (const term of new Set([...row.names, ...row.paths])) {
      const bucket = postings.get(term) ?? [];
      bucket.push(index);
      postings.set(term, bucket);
    }
  }
  return { entries, exact, postings };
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
    let count = 0, nameCount = 0, subjectCount = 0, nameWeight = 0, pathWeight = 0;
    for (const { t, weight } of byTerm) {
      if (row.names.has(t)) {
        nameCount++; count++; nameWeight += weight;
        if (!GENERIC.has(t)) subjectCount++;
      } else if (row.paths.has(t)) {
        count++; pathWeight += weight;
        if (!GENERIC.has(t)) subjectCount++;
      }
    }
    // At least two distinct concepts, with real name evidence (not merely a
    // directory or a generic verb). Don't promote every similarly named file.
    if (count < 2 || !nameCount || !subjectCount || (nameWeight + pathWeight) / total < 0.24) continue;
    if (nameCount === 1 && count < 3 && query.concepts.length > 2) continue;
    const score = (nameWeight * 2 + pathWeight * 0.65) / total + nameCount * 0.1;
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

export function sourceDefinitionSnippet(site: DefinitionSite, content: string):
  { content: string; lines: string; symbolOffset: number } | undefined {
  const lines = content.split('\n');
  if (site.start < 1 || site.end > lines.length || site.end < site.start) return;
  const header = lines[site.start - 1];
  // Graph records nominate a declaration, not a textual match. Re-establish its
  // header in verified bytes, excluding imports, stubs and incidental mentions.
  if (extractDeclarationMetadata(header).symbolName !== site.name) return;
  const offset = header.indexOf(site.name);
  if (offset < 0) return;
  // Return a bounded contiguous source excerpt starting on the declaration.
  // Use exact source bytes, retaining CR if present, and never cut a surrogate.
  let excerpt = '';
  for (let i = site.start - 1; i < Math.min(site.end, site.start + 15); i++) {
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
