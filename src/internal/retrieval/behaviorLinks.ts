import path from 'node:path';
import type {GraphPayloadFile} from '../graph/persistentGraphStore.js';
import type {DefinitionSite,DefinitionQuery} from './definitionEvidence.js';
import {definitionConcepts} from './definitionEvidence.js';
import {behaviorConcepts} from './behaviorEvidence.js';

/** Split compound *questions*, not arbitrary list conjunctions. */
export function questionFacets(query:string):string[][] {
  const parts=query.split(/\s*[,;]?\s+(?:and|but|while)\s+(?=(?:what|how|whether|do|does|did|is|are|can|when|where|which)\b)/i);
  return parts.length<2 || parts.length>3 ? [] : parts.map(p=>behaviorConcepts(definitionConcepts(p))).filter(part=>part.length>=2);
}
type Input={lines:string[];sites:readonly DefinitionSite[]};
export interface LinkedBody {path:string;start:number;end:number;line:number;name:string;score:number}
function moduleKey(p:string){return p.replace(/\.[cm]?[jt]sx?$/i,'');}
/** Source-backed one-hop caller. A same-named reference is insufficient. For
 * JS/TS cross-file graph edges lacking a target id, require a unique import
 * binding, unambiguous relative module, real call site and owning declaration. */
export function linkedCallSites(graph:GraphPayloadFile,target: DefinitionSite, docs:Map<string,Input>, query:string):LinkedBody[]{
  if(graph.call_edges.length>120000||graph.imports.length>120000||graph.symbols.length>100000)return [];
  const key=moduleKey(target.path), candidates=graph.symbols.filter(s=>s.path===target.path&&s.name===target.name&&s.start_line===target.start);
  if(candidates.length!==1||graph.files.filter(f=>moduleKey(f.path)===key).length!==1)return [];
  const id=candidates[0].id, byId=new Map(graph.symbols.filter(s=>docs.has(s.path)).map(s=>[s.id,s]));
  const imports=new Map<string,string>();
  for(const v of graph.imports){
    if(!docs.has(v.path)||!v.source.startsWith('.')||v.imported_name!==target.name||!v.local_name)continue;
    const k=v.path+'\0'+v.local_name, mod=moduleKey(path.posix.normalize(path.posix.join(path.posix.dirname(v.path),v.source)));
    imports.set(k,imports.has(k)?'ambiguous':mod);
  }
  const words=new Set(behaviorConcepts(definitionConcepts(query))), out:LinkedBody[]=[];
  for(const e of graph.call_edges) {
    if(!e.syntax || !docs.has(e.path) || e.path===target.path || !e.source_symbol_id || !e.target_symbol_name)continue;
    if(e.target_symbol_id!==id && (e.target_symbol_id || e.target_imported_name!==target.name || imports.get(e.path+'\0'+e.target_symbol_name)!==key))continue;
    const owner=byId.get(e.source_symbol_id), data=docs.get(e.path)!;
    if(!owner||owner.path!==e.path||owner.start_line>e.line||owner.end_line<e.line || !data.sites.some(s=>s.start===owner.start_line&&s.name===owner.name))continue;
    if(!/^[$A-Z_a-z][$\w]*$/.test(e.target_symbol_name))continue;
    const line=data.lines[e.line-1]??'';
    if(!new RegExp('(?<![.\\w$])'+e.target_symbol_name.replace(/\$/g,'\\$')+'\\s*\\(').test(line))continue;
    const all=owner.end_line-owner.start_line<65 && data.lines.slice(owner.start_line-1,owner.end_line).join('\n').length<3600;
    const start=all?owner.start_line:Math.max(owner.start_line,e.line-4),end=all?owner.end_line:Math.min(owner.end_line,e.line+34);
    const code=data.lines.slice(start-1,end).join('\n');
    const titles=behaviorConcepts(definitionConcepts(owner.name)), evidence=behaviorConcepts(definitionConcepts(code));
    const score=titles.filter(t=>words.has(t)).length + evidence.filter(t=>words.has(t)).length*.3 +
      (/\b(?:const|let)\s+\w+\s*=/.test(line)?0.4:0);
    out.push({path:e.path,start,end,line:e.line,name:e.target_symbol_name,score});
  }
  return out.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)||a.start-b.start);
}

/** Natural-language intent, separate from lookup syntax. Keep compact labels
 * and explicit paths/filters/literals on their established routes. Broad
 * declarative requests work as long as they contain substantive concepts. */
export function behaviorQuestionPlan(query:string):Extract<DefinitionQuery,{concepts:string[]}>|undefined {
  const text=query.normalize('NFKC').replace(/[‘’]/g,"'").replace(/[–—]/g,' ').trim();
  if(text.length>360 || /[^\p{L}\p{N}_$ ,.;?'-]|[A-Za-z0-9_]\.[A-Za-z0-9_]|(?:^|\s)-\S|(?<!\p{L})'|'(?!\p{L})/u.test(text)
    || /\b(?:documentation|readme|tutorial|install(?:ation)?|callers?|call sites?|references?|imports?|re-exports?|no|not|never|rather than|except|without|exclude|excluding|negate|instead of calling)\b/i.test(text)
    || /\b(?:AND|OR|NEAR)\b/.test(text))return;
  const terms=text.split(/\s+/);
  if(terms.length<4||terms.length>55)return;
  const question=/\?$/.test(text)||/\b(?:who|how|what|why|when|which|where|whether|does|would|should|could|can|explain|demonstrate|describe|trace|happens)\b/i.test(text)
    || terms.length>=8;
  if(!question) return;
  const concepts=definitionConcepts(text);
  if(concepts.length<2||concepts.length>24)return;
  return {concepts,wantsTests:/\b(?:tests?|specs?)\b/i.test(text),wantsTypes:/\b(?:schema|interface|type definition|data shape)\b/i.test(text)};
}

/** A question explicitly comparing paths can require the actual callers of
 * sync/async variants, not just a class declaration. Require unique methods
 * and a literal this.method(...) inside the same single class in verified
 * JS/TS source. Ignore imports, comments, arbitrary receiver names and locals. */
export function pairedMethodCalls(input:Input,owner:DefinitionSite,query:string):LinkedBody[] {
  if(!/\b(?:same|both|shared?|consistent|differ(?:ent|ence)?|compar(?:e|ed|ison)|equivalent)\b/i.test(query) ||
    !/\.[cm]?[jt]sx?$/.test(owner.path)|| owner.kind!=='method'|| input.lines.length>20000)return [];
  const containers=input.sites.filter(s=>s.kind==='class'&&s.start<owner.start&&s.end>=owner.end);
  if(containers.length!==1)return [];
  const cls=containers[0], methods=input.sites.filter(s=>s.kind==='method'&&s.start>cls.start&&s.end<=cls.end);
  const names=new Set(methods.map(s=>s.name)),q=new Set(behaviorConcepts(definitionConcepts(query)));
  const lines=input.lines, pairs:{stem:string;a:string;b:string;line:number}[]=[];
  for(let line=owner.start;line<=Math.min(owner.end,owner.start+300);line++){
    if(/^\s*(?:\/\/|\/\*|\*)/.test(lines[line-1]))continue;
    for(const m of lines[line-1].matchAll(/\bthis\.([A-Za-z_$][\w$]*)\s*\(/g)){
      const a=m[1],stem=a.replace(/(?:A?Sync|Async|Sync)$/,'');
      const b=a!==stem&&names.has(stem)?stem:names.has(stem+'Sync')&&a!==stem+'Sync'?stem+'Sync':null;
      if(b && b!==a && methods.filter(s=>s.name===a||s.name===b).length===2)pairs.push({a,b,stem,line});
    }
  }
  let best:{score:number;pair:LinkedBody[]}|undefined;
  for(const p of pairs.slice(0,8)){
    const hits:LinkedBody[]=[];
    for(let n=cls.start;n<=cls.end;n++){
      const line=lines[n-1];if(!line||/^\s*(?:\/\/|\/\*|\*)/.test(line)||!line.includes('this.'+p.b+'('))continue;
      const other=methods.filter(m=>m.start<=n&&m.end>=n).sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
      if(!other||other.start===owner.start)continue;
      const names=behaviorConcepts(definitionConcepts(other.name)), code=behaviorConcepts(definitionConcepts(lines.slice(Math.max(0,n-8),n+8).join('\n')));
      const score=names.filter(t=>q.has(t)).length*2 +code.filter(t=>q.has(t)).length*.25;
      hits.push({path:owner.path,start:Math.max(other.start,n-9),end:Math.min(other.end,n+12),line:n,name:p.b,score});
    }
    hits.sort((a,b)=>b.score-a.score||a.line-b.line);
    if(hits[0] && (!best||hits[0].score>best.score))best={score:hits[0].score,pair:[
      {path:owner.path,start:Math.max(owner.start,p.line-9),end:Math.min(owner.end,p.line+12),line:p.line,name:p.a,score:hits[0].score},hits[0]]};
  }
  return best?.pair??[];
}

/** For an explicit failure/availability condition, a status display isn't the
 * consequence. Rank actual catch + return ranges from authorized routines,
 * plus a locally declared failure helper when the handler really calls it. */
export function failureOutcomes(docs:Map<string,Input>,query:string):LinkedBody[] {
  if(!/\b(?:if|when|on|unless)\b/i.test(query)||!/\b(?:unavailable|offline|fails?|failed|failure|error|exception)\b/i.test(query))return [];
  const requested=new Set(behaviorConcepts(definitionConcepts(query)));
  const hits:Array<{r:LinkedBody;s:DefinitionSite;lines:string[]}>=[];let work=55000;
  for(const [path,d] of docs){
    const names=new Set(behaviorConcepts(definitionConcepts(path)));
    const lineTerms:Map<number,string[]>=new Map();
    const ex=d.lines.flatMap((l,i)=>/\b(?:catch|except)\b/.test(l) && !/^\s*(?:\/\/|\*)/.test(l)?[i+1]:[]);
    for(const line of ex){
      if(--work<0)break;
      const site=d.sites.filter(s=>['method','function','const'].includes(s.kind)&&s.start<=line&&s.end>=line)
        .sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
      if(!site)continue;
      const start=Math.max(site.start,line-4),limit=Math.min(site.end,line+38);
      let end=line, depth=0,opened=false;
      for(let i=line;i<=limit;i++){
        let l=d.lines[i-1].replace(/\/\/.*$/,'').replace(/(["'`])(?:\\.|(?!\1).)*\1/g,'');
        if(i===line)l=l.slice(l.search(/\b(?:catch|except)\b/));
        for(const ch of l){if(ch==='{'){opened=true;depth++;}else if(ch==='}')depth--;}
        end=i;if(opened&&depth<=0)break;
      }
      if(!opened||end<=line)continue;
      let term=0,mentions=0,returns=0,failureReturn=0;
      const words=new Set<string>();
      for(let i=line;i<=end;i++){
        const l=d.lines[i-1];let keys=lineTerms.get(i);if(!keys){keys=behaviorConcepts(definitionConcepts(l));lineTerms.set(i,keys);}
        for(const k of keys)if(requested.has(k)){mentions++;words.add(k);}
        if(/\breturn\b/.test(l))returns++;
        if(/\breturn\s+[\w$.]*(?:fail|error|fallback)[\w$.]*\s*\(/i.test(l))failureReturn+=4;
        else if(/\breturn\s+(?:\[\]|null\b|false\b|undefined\b)/.test(l))failureReturn++;
      }
      if(!returns || !failureReturn||words.size<1)continue;
      const owner=behaviorConcepts(definitionConcepts(site.name));
      for(const k of requested)term+=Number(words.has(k))+.8*Number(names.has(k))+1.15*Number(owner.includes(k));
      if(term<2.5)continue;
      const score=term+.1*Math.min(3,mentions)+.48*Math.min(5,failureReturn);
      hits.push({r:{path,start,end,line,name:d.lines[line-1].includes('catch')?'catch':'except',score},s:site,lines:d.lines});
    }
  }
  hits.sort((a,b)=>b.r.score-a.r.score||a.r.path.localeCompare(b.r.path)||a.r.start-b.r.start);
  const best=hits[0];if(!best)return [];
  const out=[best.r],code=best.lines.slice(best.r.start-1,best.r.end).join('\n');
  for(const m of code.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*\(\s*\)/g)){
    if(!/(?:fail|fallback|error)/i.test(m[1]))continue;
    // An arrow/local helper's definition must really be inside the same owner
    // and be the only such declaration in the saved file.
    const e=new RegExp('^\\s*const\\s+'+m[1].replace(/\$/g,'\\$')+'\\s*=\\s*(?:async\\s*)?\\(');
    const loc=best.lines.flatMap((l,i)=>e.test(l)?[i+1]:[]);
    const enclosing=docs.get(best.r.path)!.sites.some(s=>s.start<=loc[0]&&s.end>=best.r.end) && loc[0]>=best.s.start && loc[0]<best.r.start;
    if(loc.length===1 && enclosing){out.push({path:best.r.path,start:Math.max(best.s.start,loc[0]-4),end:Math.min(best.s.end,loc[0]+9),line:loc[0],name:m[1],score:best.r.score});break;}
  }
  return out;
}
