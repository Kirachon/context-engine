#!/usr/bin/env node
// Run after npm ci && npm run build in the candidate checkout. No third-party harness packages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';

const PIN='cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4';
const FLAG='retrieval_snippet_expansion_v1';
const BUDGET=20000;
const hash=s=>createHash('sha256').update(s).digest('hex');
const sha=x=>hash(JSON.stringify(x));
const fixPath=x=>{
  if (typeof x!=='string') throw new Error('Bad path type');
  const p=x.replace(/\\/g,'/').replace(/^\.\//,'');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').some(s=>s==='..')) throw new Error('Not a repo-relative path');
  return p;
};
const norm=s=>s.replace(/\s+/g,' ').trim();
const pct=(a,p)=>[...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1];
const git=args=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const need=(condition,err)=>{if(!condition)throw new Error(err);};
function score(pub,c) {
  if (!Array.isArray(pub)||pub.length===0||pub.length>10) throw new Error('Empty or overlength public result list');
  let left=BUDGET, totalBytes=0, totalChars=0;
  const clipped=[];
  const paths=[];
  for(const r of pub) {
    const p=fixPath(r.file); paths.push(p);
    const key=r.content!==undefined?'content':'preview';
    if(typeof r[key]!=='string') throw new Error('Missing content/preview');
    if(key==='preview'&&(r[key].length>240||r.related_snippets!==undefined))throw new Error('Oversize compact preview or unexpected sidecar');
    if(r.related_snippets!==undefined&&(!Array.isArray(r.related_snippets)||r.related_snippets.length>2))throw new Error('Invalid sidecars');
    for(const fragment of [r[key],...(r.related_snippets??[]).map(f=>f.content)]){
      const utf=Buffer.from(fragment,'utf8');totalBytes+=utf.length;totalChars+=fragment.length;
      const admitted=utf.subarray(0,left);left-=admitted.length;clipped.push({p,s:norm(admitted.toString('utf8'))});
    }
  }
  const relevant=new Set(c.judgments.map(j=>fixPath(j.path)));
  const found=new Set(paths.filter(x=>relevant.has(x)));
  return { anchors:c.anchors.map(a=>clipped.some(r=>r.p===fixPath(a.path)&&r.s.includes(norm(a.token)))),
    usedBytes:BUDGET-left,totalBytes,totalChars,
    pathOrder:sha(paths), returned:pub.length, fileRecall:found.size/relevant.size,
    top5:paths.slice(0,5).some(p=>relevant.has(p)), publicIdentity:sha(pub.map(r=>[fixPath(r.file),r.score,r.trace??null])),
    changedContentHash:sha(pub.map(r=>[r.content??r.preview,r.related_snippets??[]]))};
}
function internalIDs(rows) {
  return rows.map(r=>[fixPath(r.path),r.chunkId?.replace(/\\/g,'/')??null,r.score??null,r.relevanceScore??null,
    r.matchType??null,r.retrievalSource??null,r.queryVariant??null,r.variantIndex??null]);
}
function checkCases(fixturePath,ws) {
  const f=JSON.parse(fs.readFileSync(fixturePath,'utf8'));
  const cases=f.holdout?.datasets?.public_express?.cases??f.cases;
  need(Array.isArray(cases)&&cases.length===12,'Need all 12 original public_express cases');
  need(sha(cases)===FROZEN,'Express fixture digest mismatch');
  for(const c of cases) {
    need(c.anchors.length===2,'Missing anchor');
    for(const a of c.anchors){
      const s=fs.readFileSync(path.join(ws,fixPath(a.path)),'utf8');
      need(s.split(a.token).length===2,'Source anchor is absent or not unique');
    }
  }
  return cases;
}
const FROZEN="e5e4b039f13c3deeb4ac0f2d17436248cab6b0bf90c688e1e13801e5919c43d8";
const SAFE_ENV={CONTEXT_ENGINE_OFFLINE_ONLY:'1',CE_RETRIEVAL_PROVIDER:'local_native',CE_INDEX_STATE_STORE:'true',
  CE_RETRIEVAL_SQLITE_FTS5_V1:'true',CE_RETRIEVAL_CROSS_ENCODER_RERANK_V1:'false',CE_INTERNAL_REQUEST_CACHE:'true',
  CE_INTERNAL_REQUEST_CACHE_TTL_MS:'300000',CE_FEATURE_KILL_SWITCHES:'',CE_RETRIEVAL_SNIPPET_EXPANSION_V1:'false',
  CE_PERF_PROFILE:'default',CE_ROLLOUT_KILL_SWITCH:'false'};
async function child(engine,fixture,ws,round,first,isReference=false) {
  need(git(['-C',ws,'rev-parse','HEAD'])===PIN,'Corpus SHA mismatch');
  const cases=checkCases(fixture,ws);
  const mod=f=>import(pathToFileURL(path.join(engine,'dist',f)).href);
  const {FEATURE_FLAGS:flags,featureEnabled}=await mod('config/features.js');
  if(!isReference) need(Object.hasOwn(flags,FLAG),'Candidate build is missing snippet feature flag');
  const setFlag=v=>{flags[FLAG]=v;need(featureEnabled(FLAG)===v,'Feature flag did not switch');};
  const {ContextServiceClient}=await mod('mcp/serviceClient.js');
  const {handleCodebaseRetrieval:tool}=await mod('mcp/tools/codebaseRetrieval.js');
  const {validateStructuredContent}=await mod('mcp/utils/outputSchemaContract.js');
  const {internalRetrieveCode:internal}=await mod('internal/handlers/retrieval.js');
  const {getInternalCache,setInternalCache}=await mod('internal/handlers/performance.js');
  const {createWorkspaceLexicalSearchIndex}=await mod('internal/retrieval/sqliteLexicalIndex.js');
  const {DatabaseSync}=await import('node:sqlite');
  const cl=new ContextServiceClient(ws);
  await cl.indexWorkspace();
  const idx=createWorkspaceLexicalSearchIndex({workspacePath:ws});await idx.refresh();
  const db=new DatabaseSync(idx.getSnapshot().dbPath,{readOnly:true});
  try {
    const paths=new Set(db.prepare('SELECT DISTINCT path FROM lexical_fts').all().map(r=>fixPath(r.path)));
    need(cases.every(c=>c.anchors.every(a=>paths.has(fixPath(a.path)))),'Unindexed anchor files');
  } finally {db.close();}
  const cache=getInternalCache();
  let reads=[],writes=[];
  setInternalCache({get(k){const val=cache.get(k);if(k.startsWith('retrieve:'))reads.push([sha(k),val]);return val;},
    set(k,val,ttl){if(k.startsWith('retrieve:'))writes.push([sha(k),val]);return cache.set(k,val,ttl);}});
  const opts={topK:10,perQueryTopK:10,maxVariants:1,maxOutputLength:BUDGET,enableExpansion:false,
    enableDense:false,denseWeight:0,profile:'fast',rankingMode:'v1',includePaths:undefined,excludePaths:undefined,signal:undefined};
  const rows=[];
  for(const c of cases) {
    let origin, originKey, originContent, originLines;
    async function one(arm,kind,phase) {
      setFlag(!isReference&&arm==='on');
      reads=[];writes=[];
      let timing=performance.now();
      const result=await tool({query:c.query,top_k:10,profile:'fast',response_version:kind==='compact'?'v2':'v1',compact:kind==='compact'},cl);
      timing=performance.now()-timing;
      need(!result.isError&&result.content?.[0]?.type==='text','No MCP text');
      need(validateStructuredContent('codebase_retrieval',result.structuredContent).valid,'MCP registered output schema rejected delivered response');
      const {results:pub}=JSON.parse(result.content[0].text);
      need(sha(pub)===sha(result.structuredContent.results),'MCP serialized and structured rows differ');
      const [key,raw]=writes[0]??reads[0]??[];
      need(raw?.results?.length>0 && reads.length===1,'Did not observe a real raw retrieval cache access');
      const ranked=sha(internalIDs(raw.results));
      const rawContent=sha(raw.results.map(r=>r.content));
      const rawLines=sha(raw.results.map(r=>r.lines??null));
      if(origin===undefined){origin=ranked;originKey=key;originContent=rawContent;originLines=rawLines;}
      need(key===originKey&&ranked===origin,'Underlying memoized winner/rank changed');
      need(originContent===rawContent&&originLines===rawLines,'Ranked memo content or spans mutated across arms');
      const expectedHit=phase!=='first';
      need(Boolean(reads[0][1])===expectedHit,'Unexpected retrieval cache hit/miss');
      need(pub.length===raw.results.length,'Public count vs cached winner mismatch');
      for(let i=0;i<pub.length;i++) {
        const r=pub[i],a=raw.results[i];
        need(fixPath(r.file)===fixPath(a.path)&&r.score===(a.relevanceScore||0),'Public rank/path/score vs raw mismatch');
      }
      const s=score(pub,c);
      // Explicit second verification at the internal API: chunk IDs are not part of the MCP payload.
      reads=[];writes=[];
      const x=await internal(c.query,cl,kind==='compact'&&!isReference?{...opts,expandSnippets:false}:opts);
      need(reads.length===1&&reads[0][0]===originKey&&Boolean(reads[0][1])&&writes.length===0,'Internal and public options do not share ranked winners');
      need(sha(internalIDs(x.results))===origin,'Presented internal row identity or score changed');
      need(x.results.every((r,i)=>(kind==='compact'?r.content.slice(0,240):r.content)===(pub[i].content??pub[i].preview)),'Internal presentation vs MCP payload differs');
      const changed=x.results.filter(r=>r.related_snippets?.length).length;
      // Unique source identity even when rows omit chunkId: preserve path, score AND the full baseline evidence at its originating position.
      for(let i=0;i<x.results.length;i++) {
        const presented=x.results[i], prior=raw.results[i];
        need(presented.lines===prior.lines && presented.content===prior.content,'Primary evidence/range changed');
        need(!prior.related_snippets,'Supplement polluted raw cache');
        const extra = presented.related_snippets??[];
        need(sha(extra)===sha(pub[i].related_snippets??[]),'Internal/public sidecars differ');
        if(arm==='off'||kind==='compact')need(extra.length===0,'Unexpected opted-out sidecar');
        if(extra.length) {
          const actual=fs.readFileSync(path.join(ws,fixPath(presented.path)),'utf8').split(/\r?\n/);
          for (const f of extra) {
            const m=/^([1-9]\d*)-([1-9]\d*)$/.exec(f.lines??'');
            need(m&&Number(m[2])>=Number(m[1])&&Number(m[2])<=actual.length&&
              actual.slice(Number(m[1])-1,Number(m[2])).join('\n')===f.content,'Returned sidecar does not equal matched source range');
          }
        }
      }
      if(kind==='compact')need(changed===0,'Compact mode should bypass expansion');
      need(s.totalBytes<=BUDGET || (changed===0 && s.totalBytes===raw.results.reduce((sum,r)=>sum+Buffer.byteLength(r.content),0)),
        'Output exceeded requested budget');
      const location=(a)=> {
        const lines=fs.readFileSync(path.join(ws,fixPath(a.path)),'utf8').split(/\r?\n/);
        return lines.findIndex(s=>s.includes(a.token))+1;
      };
      const caps=c.anchors.map(a=>{const n=location(a);need(n>0,'Unknown anchor line');return {
        file:raw.results.some(r=>fixPath(r.path)===a.path),
        near:raw.results.slice(0,8).some(r=>{
          const m=/^(\d+)(?:-(\d+))?$/.exec(r.lines??'');
          return fixPath(r.path)===a.path&&m&&n>=Number(m[1])-16&&n<=Number(m[2]??m[1])+16;
        })
      };});
      return {...s,id:c.id,arm,kind,phase,ms:timing,rawIdentity:origin,chunkIds:raw.results.filter(r=>r.chunkId).length,
        rawTimestamps:raw.results.filter(r=>Number.isFinite(Date.parse(r.retrievedAt??''))).length,
        rawNumericRanges:raw.results.filter(r=>/^\d+(?:-\d+)?$/.test(r.lines??'')).length,changed,caps};
    }
    rows.push(await one(first,'full','first'));
    // Alternate which arm receives first warm timing by case and by round.
    const order=(Number(c.id.slice(1))+round)%2?['off','on']:['on','off'];
    for(const kind of ['full','compact']) for(const arm of order) rows.push(await one(arm,kind,'warm'));
  }
  return {round,first,rows};
}
function compare(rounds) {
  const summary={};let canonicalRowsChecked=0,chunkIdsChecked=0;
  for(const kind of ['full','compact']) {
    const pairs=[];
    for(const round of rounds) {
      const seen=new Map();
      for(const row of round.rows.filter(r=>r.phase==='warm'&&r.kind===kind)) {
        const s=seen.get(row.id)??{};s[row.arm]=row;seen.set(row.id,s);
      }
      for(const [id,{off,on}] of seen){
        need(off&&on,'Unpaired query');
        need(off.publicIdentity===on.publicIdentity&&off.pathOrder===on.pathOrder&&off.rawIdentity===on.rawIdentity,'Rank parity failed');
        canonicalRowsChecked+=on.returned;chunkIdsChecked+=on.chunkIds;
        pairs.push({round:round.round,id,off,on});
      }
    }
    const perArm=arm=>{
      const obs=pairs.map(p=>p[arm]);
      return {pairedSamples:obs.length,fullPairs:obs.filter(r=>r.anchors.every(Boolean)).length,
        singleAnchorHits:obs.flatMap(r=>r.anchors).filter(Boolean).length,
        p50_ms:pct(obs.map(r=>r.ms),.5),p95_ms:pct(obs.map(r=>r.ms),.95),topFive:obs.filter(r=>r.top5).length,
        meanFileRecall:obs.reduce((s,r)=>s+r.fileRecall,0)/obs.length,
        maxRawContentChars:Math.max(...obs.map(r=>r.totalChars)),maxRawContentBytes:Math.max(...obs.map(r=>r.totalBytes)),maxScoredBytes:Math.max(...obs.map(r=>r.usedBytes))};
    };
    summary[kind]={off:perArm('off'),on:perArm('on'),
      changedRowsByCase:pairs.filter(p=>p.off.changedContentHash!==p.on.changedContentHash).map(p=>[p.round,p.id]),
      newPairs:pairs.filter(p=>!p.off.anchors.every(Boolean)&&p.on.anchors.every(Boolean)).map(p=>[p.round,p.id]),
      lostAnchors:pairs.flatMap(p=>p.off.anchors.map((v,i)=>v&&!p.on.anchors[i]?[p.round,p.id,i+1]:null).filter(Boolean)),
      rowsChanged:pairs.reduce((n,p)=>n+p.on.changed,0),rowsWithTimestamps:pairs.reduce((n,p)=>n+p.on.rawTimestamps,0),
      rowsWithNumericRanges:pairs.reduce((n,p)=>n+p.on.rawNumericRanges,0),
      bothFilesAvailable:pairs.filter(p=>p.off.caps.every(a=>a.file)).length,bothAnchorsWithinMaxNeighborWindow:pairs.filter(p=>p.off.caps.every(a=>a.near)).length,
      perRound:rounds.map(r=>({round:r.round,offP95:pct(pairs.filter(p=>p.round===r.round).map(p=>p.off.ms),.95),
        onP95:pct(pairs.filter(p=>p.round===r.round).map(p=>p.on.ms),.95)}))};
  }
  const first=rounds.flatMap(r=>r.rows.filter(x=>x.phase==='first'));
  const firstCalls={};
  for(const arm of ['off','on'])if(first.some(x=>x.arm===arm)){
    const s=first.filter(x=>x.arm===arm);firstCalls[arm]={samples:s.length,p50_ms:pct(s.map(r=>r.ms),.5),p95_ms:pct(s.map(r=>r.ms),.95)};
  }
  return {firstCalls,summary,canonicalRowsChecked,chunkIdsChecked};
}
function selfTest(){
  for(const bad of ['C:\\repo\\x','../x','\\\\network\\share','/unix'])assert.throws(()=>fixPath(bad));
  assert.equal(fixPath('.\\lib\\response.js'),'lib/response.js');
  const c={anchors:[{path:'lib/response.js',token:'needle ok'},{path:'lib/response.js',token:'other'}],judgments:[{path:'lib/response.js'}]};
  assert.deepEqual(score([{file:'lib\\response.js',content:'needle\nok '+'x'.repeat(BUDGET)+'other'}],c).anchors,[true,false]);
  assert.deepEqual(score([{file:'test/a',content:'needle ok other'}],c).anchors,[false,false]);
  assert.deepEqual(score([{file:'lib/response.js',preview:'needle ok other'}],c).anchors,[true,true]);
  assert.throws(()=>score([{file:'lib/a',preview:'x'.repeat(241)}],c));assert.throws(()=>score([],c));
  console.log('Self-test passed: native path separators, relative paths, attribution, budget, compact preview.');
}
const argv=process.argv.slice(2), myself=fileURLToPath(import.meta.url);
if (argv[0]==='--self-test') selfTest();
else if(argv[0]==='--child') {
  const [_,engine,fixture,ws,round,first,ref]=argv;
  // Never print raw engine/source logs; parent surfaces safe high-level verification messages only.
  const print=process.stdout.write.bind(process.stdout);console.log=console.info=console.warn=console.error=()=>{};
  try{const r=await child(engine,fixture,ws,Number(round),first,ref==='control');print(JSON.stringify(r));}
  catch(error){const allowed=/^(Bad path type|Not a repo-relative path|Empty or overlength|Missing content|Oversize compact|.+mismatch|Need all 12|Missing anchor|Source anchor is absent|Candidate build is missing|Feature flag did not switch|Unindexed anchor files|No MCP text|MCP serialized and structured rows differ|Did not observe a real raw|Underlying memoized winner\/rank changed|Ranked memo content or spans mutated|Unexpected retrieval cache|Public count vs cached|Public rank\/path|Internal and public options|Presented internal row|Internal presentation|Unchanged row has|Expansion lost original|Compact mode should|Output exceeded requested|Unknown anchor line)/;print(JSON.stringify({error:allowed.test(error.message??'')?error.message.substring(0,150):'Unexpected child failure; raw logs withheld'}));process.exitCode=1;}
} else {
  const [engineArg,fixtureArg,corpusArg,outputArg,nArg,ref]=argv;
  if(!outputArg)throw new Error('Usage: node snippet-eval.mjs ENGINE FIXTURE EXPRESS OUTPUT.json [ROUNDS=2] [control]');
  const engine=path.resolve(engineArg),fixture=path.resolve(fixtureArg),corpus=path.resolve(corpusArg);
  const n=Number(nArg??2);need(Number.isInteger(n)&&n>=1&&n<=8,'ROUNDS must be 1..8');
  checkCases(fixture,corpus);need(git(['-C',corpus,'rev-parse','HEAD'])===PIN,'Source checkout pin mismatch');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ce-ranked-eval-'));
  const rounds=[];
  try {
    for(let i=0;i<n;i++){
      const ws=path.join(temp,'express-'+i);
      git(['clone','--no-checkout','--local',corpus,ws]);git(['-C',ws,'config','core.autocrlf','false']);git(['-C',ws,'checkout','--detach',PIN]);
      const arm=i%2?'on':'off';
      const env={...process.env,...SAFE_ENV}; // explicit, local-only settings; never pass paid-provider flags
      for (const key of Object.keys(env)) if (/^(CE_|CONTEXT_ENGINE_)/.test(key)&&!(key in SAFE_ENV)) delete env[key];
      const r=spawnSync(process.execPath,[myself,'--child',engine,fixture,ws,String(i+1),arm,ref??''],{cwd:engine,env,encoding:'utf8',maxBuffer:32*1024*1024,timeout:8*60_000});
      let data;try{data=JSON.parse(r.stdout||'{}');}catch{throw new Error('Child produced malformed output; raw process logs withheld');}
      if(r.status!==0)throw new Error(data.error||'Child did not finish; raw logs withheld');
      rounds.push(data);
    }
  } finally {fs.rmSync(temp,{recursive:true,force:true,maxRetries:3,retryDelay:150});}
  const summary=compare(rounds);
  const report={schema:2,pin:PIN,fixtureDigest:FROZEN,node:process.version,platform:process.platform,ranker:'unchanged',controlOnly:ref==='control',topK:10,utf8CodeByteBudget:BUDGET,summary,observations:rounds};
  fs.writeFileSync(path.resolve(outputArg),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(summary,null,2));
}

