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

// Rank the executable part of a declaration, not necessarily its first lines.
// Concepts here are general software vocabulary, independent of any particular
// question, filename, repository or implementation. Never emit synonyms as code.
const TERM_GROUPS = [
  'cancel abort interrupt interruption', 'error fail failure exception unsuccessful',
  'success succeed successful complete completion', 'old previous prior existing',
  'unavailable disabled missing offline', 'fallback degrade degraded alternative',
  'eligible eligibility include inclusion', 'stale staleness freshness outdated',
  'replace overwrite replacement', 'persist save publish publication commit',
  'rule policy predicate', 'check validate verify guard', 'index indexing indexed reindex rebuild',
  'job task background', 'remove delete deletion', 'exit terminate termination',
  'retry repeat retries', 'select choose decide decision', 'cache memo memoize memoization',
  'limit maximum bound cap', 'size length count', 'wait pending queue enqueue',
  'write writer writing', 'parse parsing parser', 'encode encoding serialize serialization',
  'decode decoding deserialize deserialization', 'read load fetch', 'file files',
];
const canon = new Map<string,string>();
for (const group of TERM_GROUPS) {
  const words = definitionConcepts(group);
  for (const word of words) if (!canon.has(word)) canon.set(word,words[0]);
}
const canonical = (w:string) => canon.get(w) ?? w;
const noise = new Set(definitionConcepts('happens happening engine whether instead same another through halfway way somewhere anywhere thing things exactly involved decides determine report').map(canonical));
export function behaviorConcepts(words: readonly string[]): string[] {
  return [...new Set(words.map(canonical).filter(w=>!noise.has(w)))];
}

/** Ephemeral source-derived positions. No source lines, snippets, literals or
 * vocabulary strings are retained. Hash collisions can only nominate a window:
 * the candidate set is bounded, and every returned range is always real code. */
export interface BodyPositionIndex {
  lines:number; weight:number; postings:Map<number,Uint16Array>; flags:Uint8Array;
}
function conceptId(term:string):number {
  let h=2166136261;
  for(let i=0;i<term.length;i++)h=Math.imul(h^term.charCodeAt(i),16777619);
  return h>>>0;
}
export function prepareBodyPositions(source:string):BodyPositionIndex|undefined {
  if(!source || source.length>512*1024)return;
  const lines=source.split('\n');
  if(lines.length>20000)return;
  const temp=new Map<number,number[]>(),flags=new Uint8Array(lines.length);
  let count=0;
  for(let i=0;i<lines.length;i++){
    const line=lines[i].slice(0,1000);
    if(!/^\s*(?:\/\/|\/\*|\*|$)/.test(line)&&/[=();{}]/.test(line))flags[i]|=1;
    if(/\b(?:if|unless|catch|throw|except|return|raise|match)\b/.test(line))flags[i]|=2;
    for(const term of new Set(definitionConcepts(line).map(canonical))){
      const id=conceptId(term); let rows=temp.get(id);
      if(!rows){rows=[];temp.set(id,rows);}
      if(rows[rows.length-1]!==i){rows.push(i);count++;}
      if(count>100000||temp.size>20000)return;
    }
  }
  return {lines:lines.length,weight:flags.byteLength+count*2+temp.size*128,
    flags,postings:new Map([...temp].map(([id,rows])=>[id,Uint16Array.from(rows)]))};
}
export interface BodyWindow {site: DefinitionSite; start: number; end: number; anchorLine:number; score:number; terms:string[]}
export function rankBodyWindows(sites: readonly DefinitionSite[], source: string, weights: WeightedConcept[], prepared?:BodyPositionIndex): BodyWindow[] {
  if (source.length > 512*1024 || sites.length>8000) return [];
  const keyWeights=new Map<string,number>();
  for(const {term,weight} of weights) {
    const t=canonical(term); if(!noise.has(t)) keyWeights.set(t, Math.max(keyWeights.get(t)??0,Math.max(.65, Math.min(3.25,weight))));
  }
  if(keyWeights.size<2) return [];
  const idx=prepared??prepareBodyPositions(source);
  if(!idx)return [];
  const marks=new Map<number,string[]>();
  for(const t of keyWeights.keys())for(const line of idx.postings.get(conceptId(t))??[]){
    let at=marks.get(line);if(!at){at=[];marks.set(line,at);}at.push(t);
  }
  const paths=new Set(definitionConcepts(sites[0]?.path??'').map(canonical));
  const found:BodyWindow[]=[];
  let lineWork=Math.min(80000,idx.lines*4+4096);
  const asksForView = [...keyWeights.keys()].some(t=>['format','warn','print','render','display','health','status','report'].includes(t));
  for(const site of sites) {
    if(!['function','method','const','variable'].includes(site.kind) || site.start<1 || site.end>idx.lines || site.end<=site.start) continue;
    const span=site.end-site.start+1;
    if(span>lineWork)continue;
    lineWork-=span;
    const names=new Set(definitionConcepts(site.name).map(canonical));
    const uiRole=!asksForView && /^(?:print|format|display|render|describe|summarize)|(?:Warning|Report|Diagnostic|Health)(?:s|Text|Summary|ForStatus)?$/.test(site.name);
    const secondary=/(?:^|\/)(?:evals?|benchmarks?|scripts\/ci|examples?)\//.test(site.path);
    const siteMarks=new Set<string>();
    for(let i=site.start-1;i<site.end;i++) for(const m of marks.get(i)??[]) siteMarks.add(m);
    const total=[...keyWeights.values()].reduce((a,b)=>a+b,0);
    const rows:BodyWindow[]=[];
    for(let j=site.start-1;j<site.end;j+=6){
      const finish=Math.min(site.end,j+20), counts=new Map<string,number>();
      let executable=false, decision=0, anchorLine=j+1, best=-1;
      for(let i=j;i<finish;i++) {
        if(idx.flags[i]&1)executable=true;
        if(idx.flags[i]&2)decision++;
        const at=marks.get(i)??[];
        for(const m of at)counts.set(m,(counts.get(m)??0)+1);
        const value=at.reduce((a,m)=>a+(keyWeights.get(m)??0),0)+(at.length&&(idx.flags[i]&2)?.5:0);
        if(value>best){best=value;anchorLine=i+1;}
      }
      if(!executable || counts.size<Math.min(2,keyWeights.size))continue;
      let score=0;
      for(const [t,w] of keyWeights)score+=w*(
        (counts.has(t)?1+.14*Math.log2(Math.min(5,counts.get(t)!)):0)
        +(siteMarks.has(t)?.18:0)+(names.has(t)?.38:0)+(paths.has(t)?.19:0));
      score=score/total * (uiRole?.72:1) * (secondary?.70:1) * (.90+.16*Math.min(3,decision)/3) * (counts.size/keyWeights.size*.38+.62);
      if(score<.44)continue;
      rows.push({site,start:j+1,end:finish,anchorLine,score,terms:[...counts.keys()]});
    }
    rows.sort((a,b)=>b.score-a.score || a.start-b.start);
    const selected:BodyWindow[]=[];
    for(const r of rows){
      if(!selected.some(f=>f.start<=r.end && r.start<=f.end)) {found.push(r); selected.push(r);}
      if(selected.length>=3)break;
    }
  }
  return found.sort((a,b)=>b.score-a.score || a.start-b.start).slice(0,12);
}

export function nominateBodyFiles(catalog: BehaviorCatalog, concepts: string[], allowed:(p:string)=>boolean) {
  const words=behaviorConcepts(concepts);
  const eligible=[...catalog].filter(([p,v])=>!v.test&&allowed(p));
  const rows=eligible.map(([path,f])=>({path, terms:new Set([...f.terms].map(canonical)), pathTerms:new Set([...f.pathTerms].map(canonical))}));
  const terms=words.map(term=>({term,weight:Math.log1p(rows.length/(1+rows.filter(r=>r.terms.has(term)).length))}));
  const scores=rows.map(f=>({path:f.path,score:terms.reduce((a,t)=>a+(f.terms.has(t.term)?t.weight*(f.pathTerms.has(t.term)?1.38:1):0),0)/(1+.18*Math.log1p(f.terms.size/32))}));
  return {terms,paths:scores.filter(s=>s.score>0).sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)).slice(0,40).map(s=>s.path)};
}
