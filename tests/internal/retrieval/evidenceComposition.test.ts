import { createDefinitionCatalog } from '../../../src/internal/retrieval/definitionEvidence.js';
import { createEvidenceRelationIndex, nominateRelatedEvidence, composeConnectedEvidence, newEvidenceSyntaxCache, containsGuardEffect, selectDiverseEvidence } from '../../../src/internal/retrieval/evidenceComposition.js';
import type { GraphPayloadFile } from '../../../src/internal/graph/persistentGraphStore.js';
import type { SearchResult } from '../../../src/mcp/serviceClient.js';

const files = {
  'src/admission.ts': ['import { admissible as permit } from "./rules.js";','import { park } from "./waiting.js";',
    'export function registerVisitors(count: number) {','  if (!permit(count)) return park(count);','  return { admitted: count };','}'],
  'src/rules.ts': ['export function admissible(count: number) {','  return count < 19;','}'],
  'src/waiting.ts': ['export function park(group: number) {','  const reservation = { queue: "later", group };','  return reservation;','}'],
  'src/decoy.ts': ['export function park(group: number) {','  return { unrelated: group };','}'],
};
const ids=Object.keys(files).map((path,i)=>({id:'f'+i,path,hash:'same',language:'typescript'}));
const rows=Object.keys(files).map((path,i)=>({id:'s'+i,file_id:'f'+i,path,name:['registerVisitors','admissible','park','park'][i],kind:'function',
  start_line:i===0?3:1,end_line:files[path as keyof typeof files].length,parser_source:'typescript-ast',callable:true,exported:true,language:'typescript'}));
const payload={files:ids,symbols:rows,definitions:rows.map(s=>({symbol_id:s.id,path:s.path,start_line:s.start_line,end_line:s.end_line})),
  references:[],imports:[
    {path:'src/admission.ts',source:'./rules.js',imported_name:'admissible',local_name:'permit'},
    {path:'src/admission.ts',source:'./waiting.js',imported_name:'park',local_name:'park'}],
  call_edges:[
    {id:'e1',path:'src/admission.ts',syntax:true,source_symbol_id:'s0',target_symbol_id:null,target_imported_name:'admissible',target_symbol_name:'permit',line:4,column:8,owner_identity:String(files['src/admission.ts'].join('\n').indexOf('registerVisitors'))},
    {id:'e2',path:'src/admission.ts',syntax:true,source_symbol_id:'s0',target_symbol_id:null,target_imported_name:'park',target_symbol_name:'park',line:4,column:30,owner_identity:String(files['src/admission.ts'].join('\n').indexOf('registerVisitors'))}]
} as unknown as GraphPayloadFile;
const vocab=[{term:'register',weight:1},{term:'visitor',weight:1},{term:'count',weight:1}];
function setup(g=payload,allowed=(p:string)=>true){
  const catalog=createDefinitionCatalog(g,allowed)!;
  const index=createEvidenceRelationIndex(g,catalog)!;
  const docs=new Map(Object.entries(files).filter(([p])=>allowed(p)).map(([p,lines])=>[p,{lines,sites:catalog.byPath.get(p)??[]}]));
  const seed=catalog.byPath.get('src/admission.ts')![0];
  const baseline:SearchResult[]=[{path:seed.path,lines:'3-6',content:files[seed.path as keyof typeof files].slice(2).join('\n'),matchType:'keyword'}];
  return {catalog,index,docs,seed,baseline};
}
describe('source-grounded connected evidence composition',()=>{
  it('nominates an explicitly bound guard and action even without matching the query words in those files',()=>{
    const {index,seed,baseline}=setup();
    const nominations=nominateRelatedEvidence(index,vocab,[seed],baseline,[],()=>true);
    expect(nominations).toContain('src/rules.ts');
    expect(nominations).toContain('src/waiting.ts');
    expect(nominations).not.toContain('src/decoy.ts');
  });
  it('returns genuine branch, guard and side-effect bodies with accurate source spans',()=>{
    const {index,docs,seed,baseline}=setup();
    const cache=newEvidenceSyntaxCache();
    const hits=composeConnectedEvidence(index,docs,vocab,[{site:seed,score:1}],baseline,5,cache);
    expect(cache.rows.size).toBeGreaterThan(0);
    const warm=composeConnectedEvidence(index,docs,vocab,[{site:seed,score:1}],baseline,5,cache);
    expect(warm.map(h=>h.content)).toEqual(hits.map(h=>h.content));
    expect(hits.map(h=>h.path)).toEqual(expect.arrayContaining(['src/admission.ts','src/rules.ts','src/waiting.ts']));
    expect(hits.map(h=>h.content).join('\n')).toContain('count < 19');
    expect(hits.map(h=>h.content).join('\n')).toContain('queue: "later"');
    for(const h of hits){const [a,b]=h.lines!.split('-').map(Number);expect(h.content).toBe(docs.get(h.path)!.lines.slice(a-1,b).join('\n'));expect(h.content.slice(h.bodyAnchor!.start,h.bodyAnchor!.start+h.bodyAnchor!.length)).not.toMatch(/\n/);}
    expect(hits.some(h=>h.path==='src/decoy.ts')).toBe(false);
  });
  it('fails closed for excluded files, ambiguous modules, heuristic edges and unconfirmed AST calls',()=>{
    const {index,docs,seed,baseline}=setup(payload,p=>p!=='src/rules.ts');
    expect(nominateRelatedEvidence(index,vocab,[seed],baseline,[],()=>true)).not.toContain('src/rules.ts');
    const ambiguous=setup({...payload,files:[...payload.files,{...payload.files[1],id:'dupe',path:'src/rules.js'}]});
    expect(nominateRelatedEvidence(ambiguous.index,vocab,[ambiguous.seed],ambiguous.baseline,[],()=>true)).not.toContain('src/rules.ts');
    const heuristic=setup({...payload,call_edges:payload.call_edges.map(e=>({...e,syntax:false}))});
    expect(composeConnectedEvidence(heuristic.index,heuristic.docs,vocab,[{site:heuristic.seed,score:1}],heuristic.baseline,5)).toEqual([]);
    docs.set('src/admission.ts',{...docs.get('src/admission.ts')!,lines:['// stale','// stale','export function registerVisitors(count: number) {','  // if (!permit(count)) return park(count);','  return { admitted:count };','}']});
    expect(composeConnectedEvidence(index,docs,vocab,[{site:seed,score:1}],baseline,5)).toEqual([]);
  });
});

it('preserves actual guard/effect roles but not prose or unrelated unconditional returns',()=>{
  expect(containsGuardEffect('if (record.version !== expected) { throw new Error("changed"); }')).toBe(true);
  expect(containsGuardEffect('try { update(); } catch (e) { return false; }')).toBe(true);
  expect(containsGuardEffect('const label = "if (x) throw new Error(q)"; return label;')).toBe(false);
  expect(containsGuardEffect('// if (x) throw error\nconst x = 1; return x;')).toBe(false);
});
it('merges genuine overlapping spans and refills slots from independent sources',()=>{
  const main=Array.from({length:54},(_,i)=>'const v'+i+' = '+i+';');
  const docs=new Map([['flow.ts',{lines:main,sites:[]}],['guard.ts',{lines:['if (current !== saved) throw Failure;'],sites:[]}]]);
  const row=(path:string,a:number,b:number):SearchResult=>({path,lines:a+'-'+b,content:docs.get(path)!.lines.slice(a-1,b).join('\n'),matchType:'keyword'});
  const results=selectDiverseEvidence([row('flow.ts',1,18),row('flow.ts',8,24),row('flow.ts',30,36),row('flow.ts',42,54),row('guard.ts',1,1)],docs,3);
  expect(results.map(h=>[h.path,h.lines])).toEqual([['flow.ts','1-24'],['flow.ts','30-36'],['guard.ts','1-1']]);
  expect(results[0].content).toBe(main.slice(0,24).join('\n'));
  expect(results[2].content).toContain('current !== saved');
});
