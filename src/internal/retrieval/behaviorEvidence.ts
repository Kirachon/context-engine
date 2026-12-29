// A bounded two-stage lexical nomination for *descriptions of behavior*.
// No bodies or literal strings are stored in the catalog. Graph names only
// nominate files; callers must still re-read, authorize and hash real source.
import type { GraphPayloadFile } from '../graph/persistentGraphStore.js';
import { definitionConcepts, opposesRequestedAction, type DefinitionCatalog, type DefinitionSite } from './definitionEvidence.js';

type FileVocabulary = { terms: Set<string>; pathTerms: Set<string>; test: boolean };
export type BehaviorCatalog = Map<string, FileVocabulary>;
export type WeightedConcept = { term: string; weight: number };
const MAX_FILES = 5000, MAX_GRAPH_REFS = 120000, MAX_ITEMS = 800000;
const MAX_CHARS_PER_BODY = 8000, MAX_CHARS_PER_FILE = 128 * 1024;

export function createBehaviorCatalog(graph: GraphPayloadFile, definitions: DefinitionCatalog): BehaviorCatalog | undefined {
  if (definitions.byPath.size > MAX_FILES || graph.references.length > MAX_GRAPH_REFS) return;
  const files: BehaviorCatalog = new Map();
  let count = 0;
  const byId = new Map<string, string>();
  const cache = new Map<string, string[]>();
  const add = (set: Set<string>, label: string) => {
    if (!label || label.length > 180 || set.size >= 1024 || count > MAX_ITEMS) return;
    let parts = cache.get(label);
    if (!parts) {
      parts = definitionConcepts(label);
      if (cache.size < 20000) cache.set(label, parts);
    }
    for (const word of parts) if (!set.has(word)) { set.add(word); count++; }
  };
  for (const [path, entries] of definitions.byPath) {
    if (!entries.length) continue;
    const pathTerms = entries[0].paths, terms = new Set(pathTerms);
    for (const e of entries) add(terms, e.name);
    files.set(path, { terms, pathTerms, test: entries[0].test });
  }
  for (const s of graph.symbols) if (files.has(s.path)) byId.set(s.id, s.path);
  for (const r of graph.references) {
    if (count > MAX_ITEMS) return;
    if (!r.source_symbol_id || byId.get(r.source_symbol_id) !== r.path ||
        (r.symbol_id && !byId.has(r.symbol_id))) continue;
    const file = files.get(r.path);
    if (file) add(file.terms, r.symbol_name);
  }
  return count > MAX_ITEMS ? undefined : files;
}

export function nominateBehaviorFiles(catalog: BehaviorCatalog, concepts: string[], wantTests: boolean,
  allowed: (path: string) => boolean): { paths: string[]; terms: WeightedConcept[] } {
  const eligible = [...catalog].filter(([p, f]) => (!f.test || wantTests) && allowed(p));
  const terms = concepts.map(term => ({ term, weight: Math.log1p(eligible.length /
    (1 + eligible.reduce((n, [, f]) => n + Number(f.terms.has(term)), 0))) }));
  const rows = eligible.map(([p, f]) => {
    let sum = 0, hits = 0;
    for (const {term, weight} of terms) if (f.terms.has(term)) {
      hits++; sum += weight * (f.pathTerms.has(term) ? 1.5 : 1);
    }
    return {p, score: hits >= 1 ? sum / (1 + 0.3 * Math.log1p(f.terms.size / 32)) : 0};
  });
  return {paths: rows.filter(r => r.score > 0).sort((a,b) => b.score-a.score || a.p.localeCompare(b.p))
    .slice(0, 36).map(r=>r.p), terms};
}

export function rankBehaviorBodies(sites: readonly DefinitionSite[], source: string, terms: WeightedConcept[]) {
  const concepts = terms.map(t => t.term);
  const lines = source.split('\n');
  const total = terms.reduce((a,b)=>a+b.weight, 0);
  const found: {site: DefinitionSite; score: number}[] = [];
  let cost = 0;
  for (const site of sites.slice(0, 160)) {
    if (site.kind !== 'function' && site.kind !== 'method') continue;
    if (site.start < 1 || site.end < site.start || site.end > lines.length) continue;
    const text = lines.slice(site.start-1, Math.min(site.end, site.start+95)).join('\n').slice(0, MAX_CHARS_PER_BODY);
    cost += text.length; if (cost > MAX_CHARS_PER_FILE) break;
    const words = new Set(definitionConcepts(text));
    const names = new Set(definitionConcepts(site.name)), paths = new Set(definitionConcepts(site.path));
    if (opposesRequestedAction(concepts, names)) continue;
    let count = 0, covered = 0, score = 0;
    for (const {term, weight} of terms) {
      if (words.has(term)) { count++; covered += weight; score += weight; }
      if (names.has(term)) score += weight * 0.8;
      if (paths.has(term)) score += weight * 0.26;
    }
    // Three independent body terms and meaningful weighted coverage. Never
    // promote a definition merely for its path or a similarly named caller.
    if (count < 3 || covered / total < 0.21) continue;
    score = score / (1 + 0.22 * Math.log1p(words.size / 25)) / total;
    if (score >= 0.20) found.push({site,score});
  }
  return found.sort((a,b)=>b.score-a.score || a.site.start-b.site.start).slice(0,2);
}
