/** Compose source evidence from an already-authorized graph generation.
 * Graph edges nominate source, NEVER prove a result on their own. The caller
 * re-authorizes every nominated file, verifies its bytes and supplies only
 * those documents. No source text or query-specific results are persisted.
 */
import path from 'node:path';
import type { GraphPayloadFile, GraphSymbolRecord, GraphCallEdgeRecord } from '../graph/persistentGraphStore.js';
import type { DefinitionCatalog, DefinitionSite } from './definitionEvidence.js';
import { definitionConcepts, isSafeBehaviorWindow } from './definitionEvidence.js';
import { behaviorConcepts, type WeightedConcept } from './behaviorEvidence.js';
import type { SearchResult } from '../../mcp/serviceClient.js';
import type * as T from 'typescript';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let ts: typeof T | undefined;
const executable = (s: DefinitionSite) => ['function','method','const','variable'].includes(s.kind);
const siteKey = (s: DefinitionSite) => s.path + '\0' + s.start + '\0' + s.name;
const stem = (p:string) => p.replace(/\.[cm]?[jt]sx?$/i, '');
const words = (s:string) => new Set(behaviorConcepts(definitionConcepts(s)));
type Owner = { id:string; site:DefinitionSite; names:Set<string>; paths:Set<string> };
type Relation = { from:Owner; to:Owner; call:GraphCallEdgeRecord };
export interface EvidenceRelationIndex {
  owners: Map<string,Owner>;
  byFile: Map<string,Owner[]>;
  neighbors:Map<string,Relation[]>;
}
type Document = { lines:string[]; sites:readonly DefinitionSite[] };
const MAX_OWNERS=100000,MAX_EDGES=120000,MAX_NEIGHBORS=48;
function sameSymbol(s:GraphSymbolRecord,site:DefinitionSite){
  return s.path===site.path && s.name===site.name && s.kind===site.kind && s.start_line===site.start && s.end_line===site.end;
}
/** Only concrete parser-confirmed callable owners and AST-derived edges.
 * Imported aliases resolve only within the unique matching local module and
 * exported declaration. No global name matching, unresolved type guessing,
 * namespace method guess or lexical/heuristic edge is accepted.
 */
export function createEvidenceRelationIndex(graph:GraphPayloadFile,catalog:DefinitionCatalog):EvidenceRelationIndex|undefined{
  if(graph.symbols.length>MAX_OWNERS || graph.call_edges.length>MAX_EDGES || graph.imports.length>MAX_EDGES)return;
  const owners=new Map<string,Owner>(),byFile=new Map<string,Owner[]>(),neighbors=new Map<string,Relation[]>();
  const modules=new Map<string,string[]>(), imports=new Map<string,typeof graph.imports>();
  for(const file of graph.files){
    // Include module-stem ambiguity for all graph files, but names from
    // rejected files can never enter the catalog or nominate a result.
    const key=stem(file.path);
    const list=modules.get(key)??[]; list.push(file.path); modules.set(key,list);
  }
  for(const row of graph.imports){
    if(!catalog.byPath.has(row.path)||!row.local_name||!row.imported_name||!/^\.\.?\//.test(row.source)) continue;
    const key=row.path+'\0'+row.local_name;
    const list=imports.get(key)??[]; list.push(row); imports.set(key,list);
  }
  const sites=new Map(catalog.entries.filter(executable).map(s=>[siteKey(s),s]));
  const exported=new Map<string,Owner[]>();
  for(const s of graph.symbols){
    const site=sites.get(s.path+'\0'+s.start_line+'\0'+s.name);
    if(!site || !sameSymbol(s,site) || !/\.[cm]?[jt]sx?$/i.test(s.path) ||
       (!s.callable && s.kind !== 'method') || !['typescript-ast','tree-sitter'].some(p=>s.parser_source.startsWith(p)))continue;
    const owner:Owner={id:s.id,site,names:words(s.name),paths:words(s.path)};
    owners.set(s.id,owner);
    const list=byFile.get(s.path)??[]; list.push(owner);byFile.set(s.path,list);
    if(s.exported){const key=stem(s.path)+'\0'+s.name;const list=exported.get(key)??[];list.push(owner);exported.set(key,list);}
  }
  for(const call of graph.call_edges){
    if(call.syntax!==true||!call.id||!call.source_symbol_id||!/^\d+$/.test(call.owner_identity??'')||!call.target_symbol_name)continue;
    const from=owners.get(call.source_symbol_id);
    if(!from || from.site.path!==call.path||call.line<from.site.start||call.line>from.site.end)continue;
    let to:Owner|undefined;
    if(call.target_symbol_id){
      to=owners.get(call.target_symbol_id);
      if(!to)continue;
      if(to.site.path!==from.site.path && call.typed_member!==true)continue;
    }else{
      const bindings=imports.get(call.path+'\0'+call.target_symbol_name);
      if(!bindings||bindings.length!==1||!call.target_imported_name||bindings[0].imported_name!==call.target_imported_name)continue;
      const m=stem(path.posix.join(path.posix.dirname(call.path),bindings[0].source));
      if(modules.get(m)?.length!==1)continue;
      const candidates=exported.get(m+'\0'+call.target_imported_name);
      if(candidates?.length!==1)continue;
      to=candidates[0];
    }
    if(from.id===to.id)continue;
    const a=neighbors.get(from.id)??[],b=neighbors.get(to.id)??[];
    if(a.length>=MAX_NEIGHBORS||b.length>=MAX_NEIGHBORS)continue;
    const edge={from,to,call}; a.push(edge); b.push(edge); neighbors.set(from.id,a);neighbors.set(to.id,b);
  }
  return {owners,byFile,neighbors};
}

function weightedMatch(terms:WeightedConcept[],v:Set<string>){
  const sum=terms.reduce((n,t)=>n+t.weight,0)||1;
  return terms.reduce((n,t)=>n+(v.has(t.term)?t.weight:0),0)/sum;
}
const peer = (node:Owner,e:Relation)=>node.id===e.from.id?e.to:e.from;
function ownerScore(node:Owner,terms:WeightedConcept[]){
  return weightedMatch(terms,node.names)*1.4 + weightedMatch(terms,node.paths)*.35;
}
function bestNeighbors(index:EvidenceRelationIndex,node:Owner,terms:WeightedConcept[],allowed:(p:string)=>boolean){
  return (index.neighbors.get(node.id)??[]).filter(e=>allowed(peer(node,e).site.path))
    .sort((a,b)=>ownerScore(peer(node,b),terms)-ownerScore(peer(node,a),terms) ||
       // Outgoing edges supply the implementation, not just another caller.
       Number(b.from.id===node.id)-Number(a.from.id===node.id) ||
       a.call.line-b.call.line).slice(0,6);
}
export function nominateRelatedEvidence(index:EvidenceRelationIndex,terms:WeightedConcept[],sites:readonly DefinitionSite[],
  base:readonly SearchResult[],candidatePaths:readonly string[],allowed:(p:string)=>boolean):string[]{
  const selected=new Map<string,{owner:Owner;weight:number}>();
  const consider=(owner:Owner,w:number)=>{
    if(!allowed(owner.site.path) || !index.neighbors.get(owner.id)?.length)return;
    const rank=w+ownerScore(owner,terms);
    if(rank>=(selected.get(owner.id)?.weight??0))selected.set(owner.id,{owner,weight:rank});
  };
  for(const site of sites.slice(0,12))for(const owner of index.byFile.get(site.path)??[])
    if(owner.site.start===site.start && owner.site.name===site.name)consider(owner,1);
  for(const result of base.slice(0,10)){
    const [a,b]=(result.lines??'').split('-').map(Number);
    if(!a||!b)continue;
    for(const owner of index.byFile.get(result.path)??[])
      if(owner.site.start<=b && owner.site.end>=a)consider(owner,.65);
  }
  for(const file of candidatePaths.slice(0,10))for(const owner of index.byFile.get(file)??[])
    if(ownerScore(owner,terms)>.12)consider(owner,.45);
  const ranked=[...selected.values()].sort((a,b)=>b.weight-a.weight).slice(0,8);
  const paths:string[]=[];
  for(const {owner} of ranked){
    const direct=bestNeighbors(index,owner,terms,allowed);
    for(const e of direct.slice(0,3)){
      const next=peer(owner,e);paths.push(next.site.path);
      // At most two graph hops, with a reserved nomination budget; only
      // same verified graph generation and visible current paths qualify.
      for(const second of bestNeighbors(index,next,terms,allowed).slice(0,3)){
        const n=peer(next,second); if(n.id!==owner.id)paths.push(n.site.path);
      }
    }
  }
  return [...new Set(paths)].slice(0,8);
}

interface StatementRange {start:number;end:number;anchor:number;structural:number;}
interface SyntaxRanges {calls:Map<number,{length:number;column:number;ownerOffset:number;range:StatementRange}[]>;statements:StatementRange[]}
/** Generation-bound cache retains only source coordinates, call token lengths
 * and structural role numbers. Current source must still be re-read, checked
 * and hashed before these positions are usable. */
export interface EvidenceSyntaxCache {
  rows:Map<string,{ranges:SyntaxRanges;weight:number}>;
  bytes:number;
}
export function newEvidenceSyntaxCache():EvidenceSyntaxCache { return {rows:new Map(),bytes:0}; }
/** Parse verified document bytes, not paths, with an isolated AST. Keep
 * ranges of actual conditional logic and state-producing statements. */
function syntaxRanges(doc:Document,file:string):SyntaxRanges {
  ts??=require('typescript') as typeof T;
  const api=ts,source=api.createSourceFile(file,doc.lines.join('\n'),api.ScriptTarget.Latest,true);
  const out:SyntaxRanges={calls:new Map(),statements:[]};
  const first=(node:T.Node)=>source.getLineAndCharacterOfPosition(node.getStart(source)).line+1;
  const last=(node:T.Node)=>source.getLineAndCharacterOfPosition(Math.max(node.getStart(source),node.getEnd()-1)).line+1;
  const branch=(n:T.Node):boolean=>api.isIfStatement(n)||api.isSwitchStatement(n)||api.isConditionalExpression(n)||api.isCatchClause(n);
  const effect=(n:T.Node):boolean=>api.isReturnStatement(n)||api.isThrowStatement(n)||api.isVariableStatement(n)||api.isExpressionStatement(n);
  const visit=(node:T.Node)=>{
    if(out.statements.length>30000||out.calls.size>20000)return;
    if(branch(node)||effect(node)){
      const start=first(node),end=last(node);
      if(end-start<65)out.statements.push({start,end,anchor:start,structural:branch(node)?1.3:1});
    }
    if(api.isCallExpression(node)){
      const ident=api.isIdentifier(node.expression)?node.expression:api.isPropertyAccessExpression(node.expression)?node.expression.name:undefined;
      if(ident){
        const pos=source.getLineAndCharacterOfPosition(ident.getStart(source));
        const line=pos.line+1;
        let start=line,end=last(node),score=.6;
        let parent=node.parent;
        while(parent && !api.isFunctionLike(parent) && !api.isSourceFile(parent)){
          if((branch(parent)||effect(parent))&&last(parent)-first(parent)<=44){
            start=first(parent);end=last(parent);score=branch(parent)?2:1.1;
            if(branch(parent))break;
          }
          parent=parent.parent;
        }
        let enclosing:T.Node|undefined=node.parent;
        while(enclosing&&!api.isFunctionLike(enclosing))enclosing=enclosing.parent;
        let ownerName=enclosing&&(enclosing as T.NamedDeclaration).name;
        if(enclosing&&(api.isArrowFunction(enclosing)||api.isFunctionExpression(enclosing))&&api.isVariableDeclaration(enclosing.parent))
          ownerName=enclosing.parent.name;
        const ownerOffset=ownerName&&api.isIdentifier(ownerName)?ownerName.getStart(source):-1;
        const arr=out.calls.get(line)??[];
        arr.push({length:ident.text.length,column:pos.character+1,ownerOffset,range:{start,end,anchor:line,structural:score}});
        out.calls.set(line,arr);
      }
    }
    api.forEachChild(node,visit);
  };
  visit(source);return out;
}

/** Preserve old independent guard/control-effect excerpts when a new
 * linked bundle competes for the same finite slots. AST roles only: a
 * comment, string, or mere occurrence of "return" is not a branch. This
 * helper decides ranking; it never emits new source. */
export function containsGuardEffect(content:string):boolean {
  if(content.length>6000)return false;
  ts??=require('typescript') as typeof T;
  const api=ts,source=api.createSourceFile('fragment.ts',content,api.ScriptTarget.Latest,true);
  let work=0,found=false;
  const abrupt=(node:T.Node):boolean=>{
    if(++work>4000||api.isFunctionLike(node))return false;
    if(api.isReturnStatement(node)||api.isThrowStatement(node)||api.isContinueStatement(node)||api.isBreakStatement(node))return true;
    return api.forEachChild(node,child=>abrupt(child)?true:undefined)===true;
  };
  const visit=(node:T.Node)=>{
    if(found||++work>4000)return;
    if(api.isIfStatement(node)&&(abrupt(node.thenStatement)||(node.elseStatement&&abrupt(node.elseStatement))) ||
       api.isCatchClause(node)&&abrupt(node.block) || api.isSwitchStatement(node)&&abrupt(node.caseBlock)){found=true;return;}
    api.forEachChild(node,visit);
  };
  visit(source);return found;
}

interface Slice {owner:Owner;hit:SearchResult;coverage:Set<string>;score:number;structural:number}
function slice(doc:Document,owner:Owner,start:number,end:number,anchor:number,terms:WeightedConcept[],structural:number):Slice|undefined{
  const {site}=owner;
  start=Math.max(start,site.start);end=Math.min(end,site.end,doc.lines.length);
  if(start>end || anchor<start || anchor>end)return;
  const content=doc.lines.slice(start-1,end).join('\n');
  if(Buffer.byteLength(content)>4200||!isSafeBehaviorWindow(content))return;
  const at=doc.lines.slice(start-1,anchor-1).reduce((n,l)=>n+l.length+1,0);
  const line=doc.lines[anchor-1],offset=at+line.length-line.trimStart().length,length=line.trim().length;
  const coverage=words(content);
  const score=weightedMatch(terms,coverage)+ownerScore(owner,terms)*.35+structural*.14;
  const hit:SearchResult={path:site.path,lines:start+'-'+end,content,relevanceScore:.62+Math.min(.25,score*.2),
    bodyPassage:true,matchType:'keyword',retrievedAt:new Date().toISOString()};
  if(length&&offset+length<=content.length)hit.bodyAnchor={start:offset,length};
  return {owner,hit,coverage,score,structural};
}
function fullOrRange(doc:Document,owner:Owner,range:StatementRange,terms:WeightedConcept[]):Slice|undefined{
  if(owner.site.end-owner.site.start<=55 && Buffer.byteLength(doc.lines.slice(owner.site.start-1,owner.site.end).join('\n'))<=3600)
    return slice(doc,owner,owner.site.start,owner.site.end,range.anchor,terms,range.structural);
  return slice(doc,owner,range.start-4,range.end+7,range.anchor,terms,range.structural);
}
function overlap(a:SearchResult,b:SearchResult){
  if(a.path!==b.path)return false;
  const [x,y]=(a.lines??'').split('-').map(Number),[l,r]=(b.lines??'').split('-').map(Number);
  return x<=r&&l<=y&&Math.min(y,r)-Math.max(x,l)+1>=Math.min(y-x+1,r-l+1)*.65;
}

/** Find a compact source-grounded evidence bundle. A covered subject alone
 * isn't sufficient: a real connected call chain and implementation body are
 * selected as one unit before diversity/fallback. No free-standing summary.
 */
export function composeConnectedEvidence(index:EvidenceRelationIndex,docs:Map<string,Document>,
  rawTerms:WeightedConcept[],nominations:readonly {site:DefinitionSite;score:number}[],
  base:readonly SearchResult[],limit:number,cache?:EvidenceSyntaxCache):SearchResult[]{
  if(limit<2||rawTerms.length<2)return [];
  const allowed=(p:string)=>docs.has(p),ast=new Map<string,SyntaxRanges>();
  // Unknown prose words have high IDF precisely because they are absent
  // from implementation identifiers. Do not let those words drown out the
  // actual subject/action matches. Only this call's authorized, re-read
  // document owners can contribute to this feasibility calibration.
  const represented=new Set<string>();
  for(const file of docs.keys())for(const owner of index.byFile.get(file)??[]){
    owner.names.forEach(t=>represented.add(t));owner.paths.forEach(t=>represented.add(t));
  }
  const terms=rawTerms.map(t=>({...t,weight:t.weight*(represented.has(t.term)?1:.24)}));
  let astBytes=0;
  const get=(p:string)=>{
    if(ast.has(p))return ast.get(p);
    const doc=docs.get(p);if(!doc||ast.size>=10)return;
    const key=p+'\0'+(doc.sites[0]?.hash??'');
    const prior=doc.sites[0]?.hash ? cache?.rows.get(key) : undefined;
    if(prior){ast.set(p,prior.ranges);return prior.ranges;}
    const cost=doc.lines.reduce((n,l)=>n+l.length+1,0);
    if(astBytes+cost>1024*1024)return;
    astBytes+=cost;
    try{
      const v=syntaxRanges(doc,p);ast.set(p,v);
      if(cache&&doc.sites[0]?.hash){
        const weight=v.statements.length*64+[...v.calls.values()].reduce((n,r)=>n+r.length*120+64,0);
        if(weight<=4*1024*1024){
          while(cache.rows.size&&(cache.rows.size>=24||cache.bytes+weight>4*1024*1024)){
            const oldest=cache.rows.keys().next().value!;
            cache.bytes-=cache.rows.get(oldest)!.weight;cache.rows.delete(oldest);
          }
          cache.rows.set(key,{ranges:v,weight});cache.bytes+=weight;
        }
      }
      return v;
    }catch{return;}
  };
  const callSlices=new Map<string,Slice|undefined>(),targetSlices=new Map<string,Slice|undefined>();
  const callSlice=(e:Relation)=>{
    if(callSlices.has(e.call.id))return callSlices.get(e.call.id);
    const compute=()=>{
    const syntax=get(e.from.site.path),doc=docs.get(e.from.site.path);
    if(!syntax||!doc)return;
    // Source token text is checked again at the authorized AST coordinate;
    // never accept a cached hash or token length alone as a name match.
    const matches=(syntax.calls.get(e.call.line)??[]).filter(r=>r.ownerOffset===Number(e.call.owner_identity)&&r.length===e.call.target_symbol_name.length&&
      doc.lines[e.call.line-1]?.slice(r.column-1,r.column-1+r.length)===e.call.target_symbol_name&&
      (e.call.column===undefined||r.column===e.call.column));
    if(matches.length!==1)return;
    return fullOrRange(doc,e.from,matches[0].range,terms);
    };
    const result=compute();callSlices.set(e.call.id,result);return result;
  };
  const targetSlice=(e:Relation)=>{
    if(targetSlices.has(e.to.id))return targetSlices.get(e.to.id);
    const compute=()=>{
    const syntax=get(e.to.site.path),doc=docs.get(e.to.site.path);
    if(!syntax||!doc)return;
    const s=e.to.site, candidates=syntax.statements.filter(r=>r.start>=s.start&&r.end<=s.end);
    if(s.end-s.start<=55 && candidates.length) {
      const primary=[...candidates].sort((a,b)=>b.structural-a.structural||a.start-b.start)[0];
      return fullOrRange(doc,e.to,primary,terms);
    }
    // Bound candidate scoring even inside a huge implementation. Ranking
    // only statements with actual visible source, never guessed behavior.
    const ranked=candidates.map(r=>({r,score:weightedMatch(terms,words(doc.lines.slice(r.start-1,Math.min(r.end,r.start+15)).join('\n')))+r.structural*.12}))
      .sort((a,b)=>b.score-a.score).slice(0,12).map(v=>fullOrRange(doc,e.to,v.r,terms)).filter((v):v is Slice=>!!v)
      .sort((a,b)=>b.score-a.score||b.structural-a.structural);
    return ranked[0];
    };
    const result=compute();targetSlices.set(e.to.id,result);return result;
  };
  const seeds=new Map<string,{owner:Owner;weight:number}>();
  const add=(owner:Owner,weight:number)=>{
    if(!allowed(owner.site.path)||!index.neighbors.get(owner.id)?.length)return;
    weight+=ownerScore(owner,terms);
    if(weight>(seeds.get(owner.id)?.weight??0))seeds.set(owner.id,{owner,weight});
  };
  for(const n of nominations.slice(0,28))for(const owner of index.byFile.get(n.site.path)??[])
    if(owner.site.name===n.site.name&&owner.site.start===n.site.start)add(owner,Math.min(1,n.score));
  for(const result of base.slice(0,10)){
    const [a,b]=(result.lines??'').split('-').map(Number);
    if(!a||!b)continue;
    for(const owner of index.byFile.get(result.path)??[])
      if(owner.site.start<=b&&owner.site.end>=a)add(owner,.35);
  }
  for(const file of docs.keys())for(const owner of index.byFile.get(file)??[])
    if(ownerScore(owner,terms)>.16)add(owner,.25);
  const rankedSeeds=[...seeds.values()].sort((a,b)=>b.weight-a.weight).slice(0,7);
  let best:{score:number;slices:Slice[]}|undefined;
  for(const {owner,weight} of rankedSeeds){
    const incident=bestNeighbors(index,owner,terms,allowed);
    for(const seedEdge of incident.slice(0,4)){
      const root=seedEdge.from, initial=callSlice(seedEdge),callee=targetSlice(seedEdge);
      if(!initial||!callee)continue;
      const selected=[initial,callee],seen=new Set([root.id,seedEdge.to.id]);
      // Prefer the second connected action/guard in the actual caller;
      // then a callee's own implementation. No unrelated graph neighbors.
      const companionEdges=[...bestNeighbors(index,root,terms,p=>allowed(p)).filter(e=>e.from.id===root.id),
        ...bestNeighbors(index,seedEdge.to,terms,p=>allowed(p)).filter(e=>e.from.id===seedEdge.to.id)]
        .filter(e=>!seen.has(e.to.id)).slice(0,8);
      const options=companionEdges.map(e=>({call:callSlice(e),target:targetSlice(e)}))
        .filter((v):v is {call:Slice;target:Slice}=>!!v.call&&!!v.target);
      const covered=new Set(selected.flatMap(s=>[...s.coverage]));
      options.sort((a,b)=>(b.target.score+b.call.structural*.1+weightedMatch(terms,new Set([...b.target.coverage].filter(k=>!covered.has(k)))))-(a.target.score+a.call.structural*.1+weightedMatch(terms,new Set([...a.target.coverage].filter(k=>!covered.has(k))))));
      for(const option of options){
        if(selected.length>=Math.min(4,limit))break;
        if(!selected.some(s=>overlap(s.hit,option.call.hit)))selected.push(option.call);
        if(selected.length>=Math.min(4,limit))break;
        if(!selected.some(s=>overlap(s.hit,option.target.hit)))selected.push(option.target);
      }
      // Prefer coverage that includes a proven control point AND a distinct
      // actual implementation. Exact path diversity prevents one class from
      // consuming all the evidence slots unless genuinely connected.
      const union=new Set(selected.flatMap(s=>[...s.coverage])),files=new Set(selected.map(s=>s.owner.site.path));
      const identity=new Set(selected.flatMap(s=>[...s.owner.names,...s.owner.paths]));
      if(files.size<2||terms.filter(t=>union.has(t.term)).length<2 ||
         weightedMatch(terms,union)*.8+weightedMatch(terms,identity)*.2<.25)continue;
      const score=weightedMatch(terms,union)*1.7+weightedMatch(terms,identity)*.3+weight*.25+Math.min(3,files.size)*.13+
        Math.max(...selected.map(s=>s.structural))*.1 + selected.reduce((n,s)=>n+s.score,0)/selected.length*.3;
      if(!best||score>best.score)best={score,slices:selected};
    }
  }
  return best?.slices.map(s=>s.hit)??[];
}

/** Final cross-route interval selection. Merge overlapping complete-line
 * windows only using the already checked source bytes. Otherwise suppress
 * contained windows and postpone redundant same-file regions so independent
 * implementations can refill the freed result slots. Distinct non-overlapping
 * intervals from a source remain available when there is room.
 */
export function selectDiverseEvidence(rows:readonly SearchResult[],docs:ReadonlyMap<string,Document>,limit:number):SearchResult[]{
  if(limit<1)return [];
  const chosen:SearchResult[]=[],deferred:SearchResult[]=[];
  const range=(r:SearchResult)=>{const [a,b]=(r.lines??'').split('-').map(Number);return Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&a>0&&b>=a?[a,b]:undefined;};
  const count=new Map<string,number>();
  const accept=(row:SearchResult,postpone:boolean)=>{
    const r=range(row);
    if(chosen.some(h=>h.path===row.path&&h.lines===row.lines&&h.content===row.content))return;
    if(r){
      for(let i=0;i<chosen.length;i++){
        const prior=chosen[i],p=range(prior);
        if(prior.path!==row.path||!p)continue;
        const [a,b]=r,[x,y]=p;
        if(a>=x&&b<=y&&prior.content.includes(row.content.trimEnd())) return;
        const shared=Math.min(b,y)-Math.max(a,x)+1;
        if(shared<=0||shared<Math.min(b-a+1,y-x+1)*.5)continue;
        const doc=docs.get(row.path),start=Math.min(a,x),end=Math.max(b,y);
        if(doc && end<=doc.lines.length&&end-start<100){
          const earlierText=doc.lines.slice(x-1,y).join('\n'),newerText=doc.lines.slice(a-1,b).join('\n');
          const union=doc.lines.slice(start-1,end).join('\n');
          // Never use a line claim to manufacture omitted text. Both inputs
          // must be actual full-line excerpts of the verified document.
          if(earlierText.trimEnd()===prior.content.trimEnd()&&newerText.trimEnd()===row.content.trimEnd()&&
            Buffer.byteLength(union)<=4200&&isSafeBehaviorWindow(union)){
            const merged:SearchResult={...prior,content:union,lines:start+'-'+end,
              relevanceScore:Math.max(prior.relevanceScore??0,row.relevanceScore??0),bodyPassage:true};
            delete merged.definitionPassage;
            delete merged.bodyAnchor;
            const source=prior.bodyAnchor?prior:row,oldStart=source===prior?x:a,anchor=source.bodyAnchor;
            if(anchor&&Number.isSafeInteger(anchor.start)&&Number.isSafeInteger(anchor.length)&&anchor.start>=0&&anchor.start+anchor.length<=source.content.length){
              const offset=doc.lines.slice(start-1,oldStart-1).reduce((n,l)=>n+l.length+1,0)+anchor.start;
              if(union.slice(offset,offset+anchor.length)===source.content.slice(anchor.start,anchor.start+anchor.length))
                merged.bodyAnchor={start:offset,length:anchor.length};
            }
            chosen[i]=merged;return;
          }
        }
        // No unsafe synthesis or broad clipping when a union doesn't fit.
        // A contained or near-total duplicate is redundant; distinct tails
        // remain candidates but do not crowd out independent files.
        if(shared>=.85*Math.min(b-a+1,y-x+1) && b-a+1<=y-x+1+4)return;
        if(postpone){deferred.push(row);return;}
      }
    }
    if(postpone&&(count.get(row.path)??0)>=2){deferred.push(row);return;}
    chosen.push(row);count.set(row.path,(count.get(row.path)??0)+1);
  };
  // Do not stop at limit until every nominated independent file has had its
  // chance. Refill from the original order if no further distinct file exists.
  for(const row of rows.slice(0,200))accept(row,true);
  if(chosen.length<limit)for(const row of deferred){accept(row,false);if(chosen.length>=limit)break;}
  return chosen.slice(0,limit);
}
