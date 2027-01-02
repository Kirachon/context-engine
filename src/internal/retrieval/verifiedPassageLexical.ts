import {createHmac,randomBytes} from 'node:crypto';
import {hashIndexStateContent} from '../../mcp/indexStateStore.js';
import type {ChunkRecord} from './chunking.js';
import {definitionConcepts,isSafeBehaviorSource} from './definitionEvidence.js';

export interface VerifiedPassageSource {path:string; source:string; chunks:readonly ChunkRecord[]}
export interface VerifiedPassageHint {path:string; hash:string; start:number; end:number; anchorLine:number; score:number}
type TermFeature={length:number;first:string;grams:readonly string[]};
type Window={path:string;hash:string;start:number;end:number;length:number;counts:Map<string,number>;positions:Map<string,number>;name:Set<string>};
export type VerifiedPassageLexicalIndex={
  /** Private, volatile keyed token ids; no original words, lines or literals. */
  readonly windows:readonly Window[]; readonly features:ReadonlyMap<string,TermFeature>;
  readonly salt:Buffer;
};
const MAX_BYTES=24*1024*1024, MAX_FILES=2048, MAX_WINDOWS=40_000, MAX_POSTINGS=700_000,
  MAX_FEATURES=45_000, MAX_GRAMS=600_000, MAX_QUERY=18;
function normalize(label:string):string[]{return definitionConcepts(label)
  .filter(w=>w.length>=3&&w.length<=40&&/[a-z]/.test(w));}
function digest(salt:Buffer,prefix:string,word:string):string{
  return createHmac('sha256',salt).update(prefix).update(word).digest('hex').slice(0,24);
}
function features(salt:Buffer,word:string):TermFeature{
  const padded='^'+word+'$', grams=new Set<string>();
  for(let i=0;i+3<=padded.length;i++) grams.add(digest(salt,'g:',padded.slice(i,i+3)));
  return {length:word.length,first:digest(salt,'c:',word[0]),grams:[...grams]};
}
/**
 * Build in memory from bytes already authorized by the caller. A chunk is
 * accepted only if its text/coordinates agree with the live digest-qualified
 * source. Use at an existing bounded source/index pass; never trigger a new
 * workspace scan from a query. No source text, literals or raw token strings
 * are returned. Discard with the surrounding graph/index generation & policy.
 */
export function buildVerifiedPassageLexicalIndex(input:Iterable<VerifiedPassageSource>,
  expected:ReadonlyMap<string,string>, allowed:(path:string)=>boolean):VerifiedPassageLexicalIndex|undefined{
  const salt=randomBytes(24), windows:Window[]=[], vocabulary=new Map<string,TermFeature>();
  const lookup=new Map<string,string>();
  let bytes=0, files=0, postings=0, gramBudget=0, entries=0, chunkWork=0;
  const seen=new Set<string>();
  const term=(word:string):string=>{
    let id=lookup.get(word);if(id)return id;
    if(vocabulary.size>=MAX_FEATURES)throw Error('limit');
    id=digest(salt,'w:',word);
    const feature=features(salt,word);
    vocabulary.set(id,feature);lookup.set(word,id);gramBudget+=feature.grams.length;
    if(gramBudget>MAX_GRAMS)throw Error('limit');
    return id;
  };
  try{
    for(const entry of input){
      if(++entries>MAX_FILES*2)return;
      // No content inspection whatsoever for a path outside the requested
      // generation and authorization. Duplicate paths are not merged.
      const hash=expected.get(entry.path);
      if(!hash||seen.has(entry.path)||!allowed(entry.path))continue;
      seen.add(entry.path);
      if(++files>MAX_FILES)return;
      const source=entry.source;
      if(typeof source!=='string'||source.length>512*1024)continue;
      bytes+=Buffer.byteLength(source);
      if(bytes>MAX_BYTES)return;
      if(hashIndexStateContent(source)!==hash||!isSafeBehaviorSource(source,entry.path))continue;
      const lines=source.replace(/\r\n?/g,'\n').split('\n');
      for(const chunk of entry.chunks){
        if(++chunkWork>MAX_WINDOWS)return;
        if(chunk.path!==entry.path||chunk.startLine<1||chunk.endLine<chunk.startLine||
          chunk.endLine>lines.length||chunk.endLine-chunk.startLine>=400)continue;
        const text=lines.slice(chunk.startLine-1,chunk.endLine).join('\n');
        // Parser chunks may trim a trailing newline, not replace source text.
        if(chunk.content.replace(/\r\n?/g,'\n').trimEnd()!==text.trimEnd())continue;
        // Short passages preserve local evidence even in long declarations.
        for(let start=chunk.startLine;start<=chunk.endLine;start+=24){
          if(windows.length>=MAX_WINDOWS)return;
          const end=Math.min(chunk.endLine,start+29);
          const candidateName=chunk.symbolName??'';
          // The chunk record alone does not prove a name. At least require
          // the claimed declaration spelling to actually occur in its text.
          const name=new Set(candidateName && text.includes(candidateName)?normalize(candidateName).map(term):[]);
          const counts=new Map<string,number>(),positions=new Map<string,number>();
          let length=0;
          for(let l=start;l<=end;l++){
            // Do not retain literal token values. Comments remain useful for
            // terminology bridges, but every derived term is keyed/volatile.
            const row=lines[l-1].slice(0,4000).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,' ');
            // Count per line rather than repetitions within generated text.
            for(const word of normalize(row)){
              const token=term(word),before=counts.get(token)??0;
              if(!before){positions.set(token,l);postings++;if(postings>MAX_POSTINGS)return;}
              counts.set(token,Math.min(5,before+1)); length+=Number(before<5);
            }
          }
          postings+=name.size; if(postings>MAX_POSTINGS)return;
          if(counts.size)windows.push({path:entry.path,hash,start,end,length,counts,positions,name});
          if(end===chunk.endLine)break;
        }
      }
    }
    return windows.length?{windows,features:vocabulary,salt}:undefined;
  }catch{return;}
}
function intersection(a:readonly string[],b:readonly string[]):number {
  const set=new Set(b);
  let overlap=0;
  for(const gram of a)overlap+=Number(set.has(gram));
  return overlap/(a.length+b.length-overlap||1);
}
/**
 * Ordinary explanatory prose, not a fixed question prefix. Consistent with
 * behaviorQuestionPlan's safe domain: no explicit constraints that lexical
 * expansion could erase. Numeric/quoted/literal/caller/test routes remain
 * incumbent; a simple lexical score cannot decide semantic polarity.
 */
export function verifiedPassageQueryTerms(query:string):string[]|undefined {
  const text=query.normalize('NFKC').replace(/[‘’]/g,"'").replace(/[–—]/g,' ').trim();
  if(text.length>360 ||
    /[^\p{L}\p{N}_$ ,.;?'-]|[A-Za-z0-9_]\.[A-Za-z0-9_]|(?:^|\s)-\S|(?<!\p{L})'|'(?!\p{L})/u.test(text) ||
    /\b(?:documentation|readme|tutorial|install(?:ation)?|tests?|specs?|callers?|call sites?|references?|imports?|re-exports?|no|not|never|rather than|except|without|exclude|excluding|negate|only)\b/i.test(text) ||
    /\b(?:AND|OR|NEAR)\b/.test(text)||/\b\d+\b/.test(text))return;
  const tokens=text.split(/\s+/);
  if(tokens.length<4||tokens.length>55)return;
  if(!/\?$/.test(text)&&!/\b(?:is|are|who|how|what|why|when|which|where|whether|does|would|should|could|can|explain|demonstrate|describe|trace|happens)\b/i.test(text)&&tokens.length<8)return;
  const words=normalize(text);
  return words.length>=2&&words.length<=MAX_QUERY?words:undefined;
}
export function nominateVerifiedPassages(index:VerifiedPassageLexicalIndex,query:string,scope:ReadonlyMap<string,string>,
  allowed:(path:string)=>boolean,topFiles=20):{paths:string[];anchors:VerifiedPassageHint[]}{
  const none={paths:[],anchors:[]} as {paths:string[];anchors:VerifiedPassageHint[]};
  if(!Number.isFinite(topFiles)||topFiles<1)return none;
  const words=verifiedPassageQueryTerms(query);
  if(!words)return none;
  const auth=new Map<string,boolean>();
  const pool=index.windows.filter(d=>{
    if(!auth.has(d.path))auth.set(d.path,allowed(d.path));
    return auth.get(d.path)&&scope.get(d.path)===d.hash;
  });
  if(!pool.length||pool.length>MAX_WINDOWS)return none;
  const df=new Map<string,number>();
  let average=0;
  for(const d of pool){
    for(const id of new Set([...d.counts.keys(),...d.name]))df.set(id,(df.get(id)??0)+1);
    average+=d.length+d.name.size;
  }
  average=Math.max(1,average/pool.length);
  const idf=(id:string)=>Math.log(1+(pool.length-(df.get(id)??0)+.5)/((df.get(id)??0)+.5));
  const original=words.map(w=>digest(index.salt,'w:',w));
  type Alternative={id:string;weight:number};
  let fuzzyWork=0;
  const alternatives=words.map((w,i)=>{
    const base:Alternative[]=df.has(original[i])?[{id:original[i],weight:1}]:[];
    if(w.length<5||(df.get(original[i])??0)>2)return base;
    const queryFeature=features(index.salt,w), candidates:Array<{id:string;weight:number}>=[];
    for(const id of df.keys()){
      const f=index.features.get(id);
      if(!f||f.first!==queryFeature.first||Math.abs(f.length-queryFeature.length)>3||id===original[i])continue;
      if(++fuzzyWork>100_000) return base; // no partial fuzzy group
      const sim=intersection(queryFeature.grams,f.grams);
      if(sim>=.42)candidates.push({id,weight:Math.min(.64,.83*sim)});
    }
    candidates.sort((a,b)=>b.weight-a.weight);
    return [...base,...candidates.slice(0,3)];
  });
  const total=alternatives.reduce((sum,arr)=>sum+(arr.length?Math.max(...arr.map(a=>idf(a.id)*a.weight)):0),0);
  if(!total)return none;
  type Hit={doc:Window;score:number;coverage:number;exact:number;line:number};
  const candidates:Hit[]=[];
  for(const d of pool){
    const choices:Array<{q:number;id:string;score:number;exact:boolean}>=[];
    for(let q=0;q<alternatives.length;q++)for(const a of alternatives[q]){
      const tf=d.counts.get(a.id)??0, named=d.name.has(a.id);
      if(!tf&&!named)continue;
      const score=a.weight*idf(a.id)*(tf*2.2/(tf+1.2*(.45+.55*(d.length+d.name.size)/average))+(named?.48:0));
      choices.push({q,id:a.id,score,exact:a.id===original[q]});
    }
    choices.sort((a,b)=>Number(b.exact)-Number(a.exact)||b.score-a.score||a.q-b.q);
    const usedQ=new Set<number>(),usedIds=new Set<string>();let score=0, exact=0;
    const lines=new Map<number,number>();
    for(const choice of choices){
      if(usedQ.has(choice.q)||usedIds.has(choice.id))continue;
      usedQ.add(choice.q);usedIds.add(choice.id);score+=choice.score;exact+=Number(choice.exact);
      const l=d.positions.get(choice.id)??d.start;lines.set(l,(lines.get(l)??0)+choice.score);
    }
    if(usedQ.size<2||!exact)continue;
    const line=[...lines].sort((a,b)=>b[1]-a[1]||a[0]-b[0])[0][0];
    const coverage=usedQ.size/words.length;
    candidates.push({doc:d,score:score/total*(.60+.40*coverage),coverage,exact,line});
  }
  const order=(a:Hit,b:Hit)=>b.score-a.score||b.coverage-a.coverage||a.doc.path.localeCompare(b.doc.path)||a.doc.start-b.doc.start;
  candidates.sort(order);
  // Robust, bounded feedback without expansion when a top match has only
  // accidental or weak overlap. Query remains the dominant score.
  const seeds:Hit[]=[];
  for(const h of candidates)if(h.exact>=2&&h.coverage>=.55&&!seeds.some(s=>s.doc.path===h.doc.path)){
    seeds.push(h);if(seeds.length===3)break;
  }
  if(seeds.length>=2){
    const counts=new Map<string,number>();
    for(const {doc} of seeds)for(const id of doc.counts.keys())
      if(!original.includes(id)&&(df.get(id)??0)<pool.length*.35)counts.set(id,(counts.get(id)??0)+1);
    const expanded=[...counts].filter(([,n])=>n>=2)
      .sort((a,b)=>b[1]-a[1]||idf(b[0])-idf(a[0])).slice(0,4);
    for(const hit of candidates)hit.score+=Math.min(.12,expanded.reduce((sum,[id])=>sum+(hit.doc.counts.has(id)?idf(id):0),0)*.1/Math.max(1,total));
    candidates.sort(order);
  }
  const paths:string[]=[], anchors:VerifiedPassageHint[]=[], seen=new Map<string,number>(),limit=Math.min(50,Math.floor(topFiles));
  for(const h of candidates){
    const d=h.doc,n=seen.get(d.path)??0;
    if(!n){if(paths.length>=limit)continue;paths.push(d.path);}
    if(n>=2||anchors.some(a=>a.path===d.path&&a.start<=d.end&&d.start<=a.end))continue;
    anchors.push({path:d.path,hash:d.hash,start:d.start,end:d.end,anchorLine:h.line,score:h.score});seen.set(d.path,n+1);
  }
  return {paths,anchors};
}

/** Internal carrier only; Symbol keys survive normal object spreads but
 * cannot enter JSON responses, persisted query caches or structured tools. */
const verifiedPassageHints = Symbol('verified-passages');
type Carrier = {[verifiedPassageHints]?:readonly VerifiedPassageHint[]};
export function attachVerifiedPassageHints<T extends object>(result:T, anchors:readonly VerifiedPassageHint[]):T {
  return Object.assign(result,{[verifiedPassageHints]:anchors.slice(0,12)});
}
export function readVerifiedPassageHints(results:readonly object[]):VerifiedPassageHint[]{
  const out:VerifiedPassageHint[]=[];
  for(const r of results){
    const hints=(r as Carrier)[verifiedPassageHints];
    if(!hints)continue;
    for(const h of hints)if(!out.some(a=>a.path===h.path&&a.start===h.start&&a.end===h.end)){
      out.push(h);
      if(out.length>=12)return out;
    }
  }
  return out;
}
