import {expect,it} from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {FEATURE_FLAGS} from '../../src/config/features.js';
import {ContextServiceClient} from '../../src/mcp/serviceClient.js';
import {readVerifiedPassageHints} from '../../src/internal/retrieval/verifiedPassageLexical.js';

it('adds an internal verified passage candidate without changing incumbent file reads or exposing private hints',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-verified-passages-'));
  const envs=['CONTEXT_ENGINE_OFFLINE_ONLY','CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL','CE_RETRIEVAL_QUESTION_PASSAGES_V1','CE_RETRIEVAL_PROVIDER'];
  const old=envs.map(k=>process.env[k]), state=FEATURE_FLAGS.index_state_store;
  try{
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY='1';
    process.env.CE_RETRIEVAL_PROVIDER='local_native';
    process.env.CE_RETRIEVAL_QUESTION_PASSAGES_V1='false';
    FEATURE_FLAGS.index_state_store=true;
    const target='export function normalizeMotion(coordinates, scaleFactor, offset) {\n const scaledCoordinates = coordinates.map(x=>x*scaleFactor);\n const translatedCoordinates = scaledCoordinates.map(x=>x+offset);\n return translatedCoordinates;\n}';
    fs.writeFileSync(path.join(root,'motion.ts'),target);
    fs.writeFileSync(path.join(root,'display.ts'),'export function showCoordinates(c){return c;}\nexport function scaleIndicator(v){return v;}');
    fs.writeFileSync(path.join(root,'.contextignore'),'private.ts\n');
    fs.writeFileSync(path.join(root,'private.ts'),target);
    const c=new ContextServiceClient(root);
    expect((await c.indexWorkspace()).errors).toEqual([]);
    expect(c.getIndexStatus().currentGenerationFingerprint).toBe(c.getIndexStatus().indexedGenerationFingerprint);
    // Instrument the existing read route. This is not a mock corpus or
    // graph: the actual local native index, scope and fallback run above.
    const client=c as unknown as {getFallbackSearchFileContent:(...args:any[])=>Promise<string|null>};
    const original=client.getFallbackSearchFileContent.bind(client);
    let reads=0;client.getFallbackSearchFileContent=(...args)=>{reads++;return original(...args);};
    const query='How are coordinates scaled and translated?';
    process.env.CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL='false';
    const base=await c.localKeywordSearch(query,10,{bypassCache:true}), oldReads=reads;
    expect(readVerifiedPassageHints(base)).toEqual([]);
    process.env.CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL='true';reads=0;
    const result=await c.localKeywordSearch(query,10,{bypassCache:true});
    expect(result.map(r=>r.path)).toEqual(base.map(r=>r.path));
    expect(reads).toBe(oldReads);
    const hints=readVerifiedPassageHints(result);
    expect(hints[0].path).toBe('motion.ts');
    expect(hints.every(h=>h.path!=='private.ts')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('"anchorLine"');
    expect(readVerifiedPassageHints(await c.localKeywordSearch(query,10,{includePaths:['display.ts'],bypassCache:true}))).toEqual([]);
    const stat=fs.statSync(path.join(root,'motion.ts'));
    fs.writeFileSync(path.join(root,'motion.ts'),target.replace('scaleFactor','scaleYactor'));
    fs.utimesSync(path.join(root,'motion.ts'),stat.atime,stat.mtime);
    const stale=await c.localKeywordSearch(query,10,{bypassCache:true});
    expect(readVerifiedPassageHints(stale).every(h=>h.path!=='motion.ts')).toBe(true);
  }finally{
    envs.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});
    FEATURE_FLAGS.index_state_store=state;fs.rmSync(root,{recursive:true,force:true});
  }
});
