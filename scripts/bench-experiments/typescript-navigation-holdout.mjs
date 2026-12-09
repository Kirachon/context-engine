import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { ContextServiceClient } from '../../dist/mcp/serviceClient.js';
import { handleSymbolDefinition, handleSymbolReferencesSearch } from '../../dist/mcp/tools/search.js';
import { resolveCanonicalWorkspacePathSet } from '../../dist/internal/retrieval/discoveryAdapter.js';
import { validateStructuredContent } from '../../dist/mcp/utils/outputSchemaContract.js';

// Hand-judged against Redux v5.0.1 before running either arm.
// Definition alternatives include overloads. References score named required lines, not exhaustive recall.
const rev = '50b010210df25c470386f7e39a9389a4a77b3842';
const cases = [
  ['R01', 'definition', 'legacy_createStore', 'src/index.ts', 42, 'legacy_createStore', [['src/createStore.ts',428,467,478]]],
  ['R02', 'definition', 'createStore', 'src/applyMiddleware.ts', 57, 'createStore', [['src/applyMiddleware.ts',56]]],
  ['R03', 'definition', 'compose', 'src/applyMiddleware.ts', 70, 'compose', [['src/compose.ts',13,15,18,24,31,39,44,46]]],
  ['R04', 'definition', '__DO_NOT_USE__ActionTypes', 'src/index.ts', 49, '__DO_NOT_USE__ActionTypes', [['src/utils/actionTypes.ts',11]]],
  ['R05', 'definition', 'dispatch', 'src/applyMiddleware.ts', 67, '=> dispatch', [['src/applyMiddleware.ts',58]]],
  ['R06', 'definition', 'Dispatch', 'src/index.ts', 14, 'Dispatch', [['src/types/store.ts',27]]],
  ['R07', 'references', 'isPlainObject', 'src/createStore.ts', 272, 'isPlainObject', [['src/createStore.ts',272],['src/combineReducers.ts',33]], ['src/createStore.ts','src/combineReducers.ts']],
  ['R08', 'definition', 'INIT', 'src/createStore.ts', 386, 'ActionTypes.INIT', [['src/utils/actionTypes.ts',12]]],
  ['R09', 'references', 'legacy_createStore', 'src/createStore.ts', 428, 'legacy_createStore', [['src/index.ts',42]], ['src/index.ts']],
];

const fix = p => p.split(path.sep).join('/');
const inside = p => p !== '..' && !p.startsWith('../') && !path.isAbsolute(p);
const tsFile = p => /\.(?:[cm]?[jt]sx?)$/i.test(p);
const accepts = (p,scope) => scope.some(pat => pat.endsWith('/**') ? p.startsWith(pat.slice(0,-2)) : p===pat);
const uniq = rows => [...new Map(rows.map(row=>[row.join(':'),row])).values()];
const matches = (r, e) => r[0]===e[0] && e.slice(1).includes(r[1]);
const complete = (kind,rows,want) => kind==='definition' ? rows.length===1 && matches(rows[0],want[0]) : want.every(e=>rows.some(r=>matches(r,e)));
const rate = (times,q) => [...times].sort((a,b)=>a-b)[Math.ceil(q*times.length)-1];

async function openNavigation(root) {
  const config = path.join(root, 'tsconfig.json');
  const rel = p => fix(path.relative(root,p));
  let allowed, parsed, version=0, served=new Set();
  const mayRead = f => {
    const p=rel(path.resolve(f));
    if (!inside(p) || !tsFile(p)) return true; // external TS standard library; never served as workspace results
    return allowed.has(p);
  };
  const refresh=async()=>{
    allowed=await resolveCanonicalWorkspacePathSet({workspacePath:root,bypassCache:true});
    assert(allowed?.size, 'canonical discovery must not be empty');
    parsed=ts.getParsedCommandLineOfConfigFile(config,{}, {...ts.sys,onUnRecoverableConfigFileDiagnostic:d=>{throw Error(ts.flattenDiagnosticMessageText(d.messageText,'\n'));}});
    assert(parsed, 'missing TS project');
    version++;
  };
  await refresh();
  const host={
    getScriptFileNames:()=>parsed.fileNames.filter(mayRead),
    getScriptVersion:()=>String(version), getProjectVersion:()=>String(version),
    getScriptSnapshot(f) {
      if(!mayRead(f))return;
      const t=ts.sys.readFile(f);
      if(t!==undefined)served.add(rel(f));
      return t===undefined?undefined:ts.ScriptSnapshot.fromString(t);
    },
    getCurrentDirectory:()=>root,getCompilationSettings:()=>parsed.options,
    getDefaultLibFileName:o=>ts.getDefaultLibFilePath(o),
    fileExists:f=>mayRead(f)&&ts.sys.fileExists(f),readFile:f=>mayRead(f)?ts.sys.readFile(f):undefined,
    readDirectory:ts.sys.readDirectory,directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,realpath:ts.sys.realpath,
  };
  const svc=ts.createLanguageService(host);
  return { refresh, warm:()=>svc.getProgram(), close:()=>svc.dispose(), served,
    lookup([id,kind,symbol,file,line,anchor,_want,scope=['src/**']]) {
      if(!allowed.has(file))return [];
      const full=path.join(root,file), program=svc.getProgram(), source=program?.getSourceFile(full);
      if(!source)return [];
      const sourceLine=source.text.split(/\r?\n/)[line-1];
      assert(sourceLine?.includes(anchor) && sourceLine.indexOf(anchor)===sourceLine.lastIndexOf(anchor), id+' anchor moved or ambiguous');
      const offset=sourceLine.indexOf(anchor)+anchor.lastIndexOf(symbol);
      assert(offset>=0 && anchor.includes(symbol), id+' invalid symbol anchor');
      const pos=source.getPositionOfLineAndCharacter(line-1,offset);
      // An unresolved import can otherwise be returned as its own definition.
      let token=source;
      for(;;){
        const child=token.forEachChild(n=>n.getStart(source)<=pos && pos<n.getEnd()?n:undefined);
        if(!child)break;
        token=child;
      }
      const checker=program.getTypeChecker(), resolved=checker.getSymbolAtLocation(token);
      if(resolved && (resolved.flags&ts.SymbolFlags.Alias) && !checker.getAliasedSymbol(resolved).declarations?.length)return [];
      let raw=kind==='definition'?svc.getDefinitionAtPosition(full,pos):svc.findReferences(full,pos)?.flatMap(g=>g.references.filter(r=>!r.isDefinition));
      return uniq((raw??[]).map(hit=>{
        const f=program.getSourceFile(hit.fileName);
        return [rel(hit.fileName),f ? f.getLineAndCharacterOfPosition(hit.textSpan.start).line+1:0];
      }).filter(([p,l])=>l && allowed.has(p) && accepts(p,scope))).slice(0,kind==='definition'?1:50);
    }
  };
}
async function baseline(client,[id,kind,symbol,_file,_line,_anchor,_want,scope=['src/**']]){
  const args={symbol,include_paths:scope,bypass_cache:true};
  const d=kind==='definition';
  const response=d?await handleSymbolDefinition(args,client):await handleSymbolReferencesSearch({...args,top_k:50},client);
  const data=response.structuredContent;
  assert(!response.isError&&validateStructuredContent(d?'symbol_definition':'symbol_references',data).valid,id+' invalid MCP result');
  return d?(data.found?[[data.file.replaceAll('\\','/'),data.line]]:[]):uniq(data.results.map(r=>[r.path.replaceAll('\\','/'),Number(r.chunkId?.match(/-L(\d+)$/)?.[1])]));
}
async function lifecycle(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-ts-nav-'));
 let pilot;
 const w=(file,content)=>fs.writeFileSync(path.join(root,file),content);
 const def=['E01','definition','uniquePilot','use.ts',2,'uniquePilot',[],['*.ts','use.ts','source.ts','replacement.ts']];
 const refs=['E02','references','uniquePilot','source.ts',1,'uniquePilot',[],['use.ts','hidden.ts']];
 try{
   w('tsconfig.json',JSON.stringify({compilerOptions:{strict:true,target:'ES2022'},include:['*.ts']}));
   w('.contextignore','hidden.ts\n');
   w('source.ts','export const uniquePilot=1;\n');
   for(const f of ['use.ts','hidden.ts'])w(f,"import {uniquePilot} from './source';\nuniquePilot;\n");
   pilot=await openNavigation(root);
   assert.deepEqual(pilot.lookup(def),[['source.ts',1]]);
   assert(pilot.lookup(refs).some(r=>r[0]==='use.ts'&&r[1]===2));
   assert(!pilot.lookup(refs).some(r=>r[0]==='hidden.ts'));
   assert(!pilot.served.has('hidden.ts'));
   assert.deepEqual(pilot.lookup([...def.slice(0,3),'hidden.ts',...def.slice(4)]),[]);
   const t=performance.now();
   w('source.ts','// Inserted line\nexport const uniquePilot=2;\n');
   await pilot.refresh();
   assert.deepEqual(pilot.lookup(def),[['source.ts',2]]);
   const afterEditMs=performance.now()-t;
   w('replacement.ts','export const uniquePilot=3;\n');
   w('use.ts',"import {uniquePilot} from './replacement';\nuniquePilot;\n");
   fs.rmSync(path.join(root,'source.ts'));
   await pilot.refresh();
   assert.deepEqual(pilot.lookup(def),[['replacement.ts',1]]);
   w('.contextignore','hidden.ts\nreplacement.ts\n');
   await pilot.refresh();
   assert.deepEqual(pilot.lookup(def),[]);
   return {editedLine:true,deletedAndReplaced:true,ignoreRuleChanged:true,ignoredInputAndOutput:true,afterEditMs};
 }finally{pilot?.close();fs.rmSync(root,{recursive:true,force:true});}
}
const root=path.resolve(process.argv[2]??'');
assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),rev,'unexpected holdout revision');
const c=new ContextServiceClient(root);
const started=performance.now();
await c.indexWorkspace();
const currentIndexMs=performance.now()-started;
const cold=performance.now(), pilot=await openNavigation(root);
pilot.warm();
const prototypeSetupMs=performance.now()-cold;
const report={platform:process.platform,node:process.version,typescript:ts.version,holdout:rev,currentIndexMs,prototypeSetupMs,cases:[]};
const coldQueries=[],warmQueries=[];
for(const item of cases){
 const [id,kind,,,,,want]=item;
 const a=await baseline(c,item), time=performance.now();
 const b=pilot.lookup(item);
 coldQueries.push(performance.now()-time);
 report.cases.push({id,kind,baseline:a,prototype:b,baselineOK:complete(kind,a,want),prototypeOK:complete(kind,b,want)});
}
for(let i=0;i<5;i++)for(const q of cases){const t=performance.now();pilot.lookup(q);warmQueries.push(performance.now()-t);}
report.firstPassP95Ms=rate(coldQueries,.95);report.warmP95Ms=rate(warmQueries,.95);
pilot.close();
report.freshness=await lifecycle();
console.log(JSON.stringify(report,null,2));
fs.writeFileSync('typescript-navigation-report.json',JSON.stringify(report,null,2)+'\n');
if(report.cases.filter(c=>c.prototypeOK).length!==cases.length)process.exit(1);
process.exit(0);
