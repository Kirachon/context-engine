import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { FEATURE_FLAGS } from '../../../src/config/features.js';
import { buildGenerationFingerprint } from '../../../src/internal/discovery/discoveryManifest.js';
import { buildIndexStateWorkspaceFingerprint, hashIndexStateContent } from '../../../src/mcp/indexStateStore.js';
import { createWorkspacePersistentGraphStore, GRAPH_METADATA_FILE_NAME } from '../../../src/internal/graph/persistentGraphStore.js';
import { PREVIOUS_GRAPH_ENGINE, PREVIOUS_LANGUAGE_MATRIX } from '../../../src/internal/graph/legacyGraphUpgrade.js';
import { ContextServiceClient } from '../../../src/mcp/serviceClient.js';
import { ServiceClientGraphAccess } from '../../../src/mcp/serviceClientGraphAccess.js';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const envKeys = ['CE_INDEX_STATE_STORE','CE_HASH_NORMALIZE_EOL','CE_PROTECTED_PATHS','CONTEXT_ENGINE_OFFLINE_ONLY'] as const;
describe('compatible legacy graph: isolated volatile projection', () => {
  let root: string;
  let oldEnv: Record<string,string|undefined>;
  let flags: typeof FEATURE_FLAGS;
  const source = 'export function currentInvoice(): number { return 1; }\r\nexport function caller() { return currentInvoice(); }\r\n';
  const relative = 'src/api/invoice.ts';
  const target = () => path.join(root,relative);
  const policy = () => (file: string) => file !== 'outside.ts';
  const store = () => createWorkspacePersistentGraphStore({workspacePath:root});
  const tracked = () => [
    GRAPH_METADATA_FILE_NAME,'.context-engine-graph/graph.json','.context-engine-index-state.json',
    '.memories/facts.md','.context-engine-plans/fiction.json',
  ].map(file => hash(fs.readFileSync(path.join(root,file))));

  beforeEach(async () => {
    flags = {...FEATURE_FLAGS}; FEATURE_FLAGS.index_state_store=true; FEATURE_FLAGS.hash_normalize_eol=true;
    oldEnv = Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1'; process.env.CE_INDEX_STATE_STORE = 'true'; process.env.CE_HASH_NORMALIZE_EOL = 'true'; delete process.env.CE_PROTECTED_PATHS;
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'ce-graph-engine-upgrade-'));
    fs.mkdirSync(path.dirname(target()),{recursive:true}); fs.writeFileSync(target(),source);
    for (const [dir,file] of [['.memories','facts.md'],['.context-engine-plans','fiction.json']]) {
      fs.mkdirSync(path.join(root,dir)); fs.writeFileSync(path.join(root,dir,file),'fictional bookmark');
    }
    // This public canonical-only file is NOT part of the client's indexed projection.
    fs.writeFileSync(path.join(root,'outside.ts'),'export function neverIndexThis() {}');
    const rawKey = relative.replace(/\//g,'\\'); // legacy Windows sidecar path
    const files = {[rawKey]:{hash:hashIndexStateContent(source)}};
    fs.writeFileSync(path.join(root,'.context-engine-index-state.json'),JSON.stringify({schema_version:2,
      workspace_fingerprint:buildIndexStateWorkspaceFingerprint(root),provider_id:'local_native',
      generation_fingerprint:buildGenerationFingerprint([{path:rawKey,hash:files[rawKey].hash}]),files}));
    const {metadata} = await store().refresh({indexedFiles:files});
    // Encode the actual v1 metadata fingerprint format; never read or reuse
    // old rows. A historical release binary is covered by the MCP replay.
    const legacy = {...metadata,graph_engine_version:PREVIOUS_GRAPH_ENGINE,language_matrix:PREVIOUS_LANGUAGE_MATRIX,
      source_fingerprint:hash(JSON.stringify({files:[{path:relative,hash:files[rawKey].hash,language:'typescript'}],
        featureFlagsSnapshot:metadata.feature_flags_snapshot,graphEngineVersion:PREVIOUS_GRAPH_ENGINE,
        languageMatrix:PREVIOUS_LANGUAGE_MATRIX}))};
    fs.writeFileSync(path.join(root,GRAPH_METADATA_FILE_NAME),JSON.stringify(legacy));
    fs.writeFileSync(path.join(root,'.context-engine-graph/graph.json'),'obsolete payload not used');
  });
  afterEach(() => {
    Object.assign(FEATURE_FLAGS, flags);
    for (const k of envKeys) { if (oldEnv[k] === undefined) delete process.env[k]; else process.env[k]=oldEnv[k]; }
    fs.rmSync(root,{recursive:true,force:true});
  });

  it('also rebuilds syntax-v2 artifacts from source without trusting or rewriting their rows',async()=>{
    const file=path.join(root,GRAPH_METADATA_FILE_NAME);
    const v1=JSON.parse(fs.readFileSync(file,'utf8'));
    const engine='syntax-bound-symbol-graph-v2', matrix=store().getSnapshot().language_matrix;
    const fingerprint=hash(JSON.stringify({files:[{path:relative,hash:hashIndexStateContent(source),language:'typescript'}],
      featureFlagsSnapshot:v1.feature_flags_snapshot,graphEngineVersion:engine,languageMatrix:matrix}));
    fs.writeFileSync(file,JSON.stringify({...v1,graph_engine_version:engine,language_matrix:matrix,source_fingerprint:fingerprint}));
    const initial=tracked(), s=store();
    expect((await s.hydrate(undefined,policy)).metadata.graph_status).toBe('ready');
    expect(s.getSnapshot().upgrade_mode).toBe('verified_in_memory');
    expect(s.getGraph()?.call_edges.some(e=>e.target_symbol_name==='currentInvoice')).toBe(true);
    expect(tracked()).toEqual(initial);
  });
  it('rebuilds only proven indexed paths from source without editing disk; indexing makes the upgrade durable', async () => {
    const initial=tracked(), s=store();
    const result=await s.hydrate(undefined, policy);
    expect(result).toMatchObject({rebuilt:true,loaded_from_disk:false,metadata:{graph_status:'ready'}});
    expect(s.getSnapshot().upgrade_mode).toBe('verified_in_memory');
    expect(s.getSnapshot().manifest_generation_fingerprint).toBeNull();
    expect(s.getSnapshot().verified_index_generation).toBe(buildGenerationFingerprint([
      {path:relative, hash:hashIndexStateContent(source)}
    ]));
    expect(s.getGraph()?.files.map(f=>f.path)).toEqual([relative]);
    expect(s.getGraph()?.symbols.find(row=>row.name==='currentInvoice')?.path).toBe(relative);
    expect(tracked()).toEqual(initial);
    await s.refresh();
    expect(s.getSnapshot().upgrade_mode).toBeUndefined();
    const metadataFile = path.join(root, GRAPH_METADATA_FILE_NAME);
    const disk = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
    fs.writeFileSync(metadataFile, JSON.stringify({...disk, upgrade_mode: 'verified_in_memory', verified_index_generation:'invented'}));
    const restarted = store();
    expect((await restarted.hydrate()).loaded_from_disk).toBe(true);
    expect(restarted.getSnapshot().upgrade_mode).toBeUndefined();
    expect(restarted.getSnapshot().verified_index_generation).toBeUndefined();
    expect(tracked().slice(2)).toEqual(initial.slice(2));
  });
  it.each(['edited','added','removed','protected','oversize','oversize-policy','unknown','different-workspace','bad-generation','scope-revoked'])(
    'fails closed with no writes: %s', async mode => {
      if(mode==='edited') fs.writeFileSync(target(),source.replace('1','2'));
      if(mode==='added') fs.writeFileSync(path.join(root,'new-file.ts'),'export function newName(){}');
      if(mode==='removed') fs.unlinkSync(target());
      if(mode==='protected') process.env.CE_PROTECTED_PATHS='["src/api"]';
      if(mode==='oversize-policy') fs.writeFileSync(path.join(root,'.contextignore'), Buffer.alloc(64*1024+1,35));
      if(mode==='oversize') fs.writeFileSync(target(),Buffer.alloc(1024*1024+1,65));
      if(mode==='unknown'||mode==='different-workspace'||mode==='bad-generation'){
        const file=path.join(root,GRAPH_METADATA_FILE_NAME), m=JSON.parse(fs.readFileSync(file,'utf8'));
        if(mode==='unknown') m.graph_engine_version='future';
        if(mode==='different-workspace') m.workspace_fingerprint='other';
        if(mode==='bad-generation') m.manifest_generation_fingerprint='bogus';
        fs.writeFileSync(file,JSON.stringify(m));
      }
      const initial=tracked(), s=store(); let checks=0;
      const result=await s.hydrate(()=>{if(mode==='scope-revoked' && ++checks>12)throw new Error('scope revoked');}, policy);
      expect(result.metadata.graph_status).toBe('rebuild_required');expect(s.getGraph()).toBeNull();expect(tracked()).toEqual(initial);
    });
  it('never opens an excluded canonical-only source, even when its bytes change', async () => {
    const denied = path.join(root,'outside.ts');
    fs.writeFileSync(denied, 'an unrelated change');
    const open = jest.spyOn(fs.promises, 'open');
    try {
      const s = store();
      expect((await s.hydrate(undefined, policy)).metadata.graph_status).toBe('ready');
      expect(s.getSnapshot().manifest_generation_fingerprint).toBeNull();
      expect(open.mock.calls.some(([file]) => file === denied)).toBe(false);
      expect(s.getGraph()?.files.map(f=>f.path)).toEqual([relative]);
    } finally { open.mockRestore(); }
  });
  it('refuses oversized metadata before parsing', async () => {
    fs.writeFileSync(path.join(root, GRAPH_METADATA_FILE_NAME), Buffer.alloc(64*1024+1,65));
    const prior=tracked();
    expect((await store().hydrate()).metadata.degraded_reason).toBe('graph_corrupt');
    expect(tracked()).toEqual(prior);
  });
  it('revokes only the volatile projection on positive index drift and retries after a verified recovery', async () => {
    let captures=0;
    const access=new ServiceClientGraphAccess({workspacePath:root,upgradeReadPolicy:inputs=>{
      captures++;
      return policy();
    }});
    const gen=buildGenerationFingerprint([{path:relative,hash:hashIndexStateContent(source)}]);
    const first=await access.getNavigationSnapshot();
    expect(first.snapshot?.verified_index_generation).toBe(gen);
    access.observeIndexGeneration(gen,gen);
    expect(access.peekCachedSnapshot().snapshot?.verified_index_generation).toBe(gen);
    access.observeIndexGeneration(gen,hash('changed'));
    expect(access.peekCachedSnapshot().snapshot).toBeNull();
    const before=captures;
    for(let i=0;i<2;i++) expect((await access.getNavigationSnapshot()).payload).toBeNull();
    expect(captures).toBe(before); // no work against a known stale source generation
    access.observeIndexGeneration(gen,gen);
    expect((await access.getNavigationSnapshot()).snapshot?.verified_index_generation).toBe(gen);
    access.observeIndexGeneration(gen,null,true); // an explicitly failed full freshness probe
    expect(access.peekCachedSnapshot().snapshot).toBeNull();
    expect((await access.getNavigationSnapshot()).payload).toBeNull();
    access.observeIndexGeneration(gen,gen);
    expect((await access.getNavigationSnapshot()).snapshot?.verified_index_generation).toBe(gen);
    access.observeIndexGeneration(hash('a different healthy index'),hash('a different healthy index'));
    expect((await access.getNavigationSnapshot()).payload).toBeNull();
  });
  it.each(['renamed','malformed-same-size','metadata','ignore'])('revokes at-use evidence before a new status probe: %s',async mode => {
    const access = new ServiceClientGraphAccess({workspacePath:root,upgradeReadPolicy:policy});
    const prior = await access.getNavigationSnapshot();
    expect(prior.payload).not.toBeNull();
    const filename = path.join(root, mode === 'metadata' ? GRAPH_METADATA_FILE_NAME :
      mode === 'ignore' ? '.contextignore' : '.context-engine-index-state.json');
    const bytes = mode === 'ignore' ? null : fs.readFileSync(filename);
    if (mode === 'renamed') fs.renameSync(filename,filename+'.saved');
    else if (mode === 'ignore') fs.writeFileSync(filename,'src/api\n');
    else {
      const before=fs.statSync(filename);
      fs.writeFileSync(filename+'.replacement',Buffer.alloc(bytes!.length,35));
      fs.utimesSync(filename+'.replacement',before.atime,before.mtime);
      fs.renameSync(filename+'.replacement',filename);
      expect(fs.statSync(filename).size).toBe(before.size);
    }
    expect(prior.isCurrent?.()).toBe(false);
    expect((await access.getNavigationSnapshot()).payload).toBeNull();
    expect(access.peekCachedSnapshot().snapshot?.upgrade_mode).toBeUndefined();
    if (mode === 'ignore') fs.unlinkSync(filename);
    else if (mode === 'renamed') fs.renameSync(filename+'.saved',filename);
    else fs.writeFileSync(filename,bytes!);
    expect(prior.isCurrent?.()).toBe(false); // no ABA resurrection
    expect((await access.getNavigationSnapshot()).snapshot?.upgrade_mode).toBe('verified_in_memory');
    access.clearCache();
  });
  it('rechecks the lease after an awaited graph source read and returns live fallback, not graph ready', async () => {
    // This fixture excludes outside.ts under its live lookup policy; source
    // and legacy metadata remain bound to the prior exact indexed projection.
    fs.writeFileSync(path.join(root,'.contextignore'),'outside.ts\n');
    // Recreate canonical generation for this additional ignore exclusion.
    const metadataPath = path.join(root,GRAPH_METADATA_FILE_NAME);
    const m = JSON.parse(fs.readFileSync(metadataPath,'utf8'));
    m.manifest_generation_fingerprint = buildGenerationFingerprint([{path:relative,hash:hash(source)}]);
    fs.writeFileSync(metadataPath,JSON.stringify(m));
    const client = new ContextServiceClient(root);
    const request=()=>client.callRelationships('currentInvoice',{direction:'callers'});
    const first=await request();
    expect(first.metadata.resolutionBackend).toBe('graph');
    const state = path.join(root,'.context-engine-index-state.json');
    const getFile=client.getFile.bind(client);
    let changed=false;
    const spy=jest.spyOn(client,'getFile').mockImplementation(async file=>{
      const text=await getFile(file);
      if (!changed && file===relative) {changed=true;fs.renameSync(state,state+'.saved');}
      return text;
    });
    try {
      const response=await request();
      expect(changed).toBe(true);
      expect(response.metadata.resolutionBackend).toBe('heuristic_fallback');
      expect(response.metadata.graphStatus).not.toBe('ready');
      expect(response.callers).toMatchObject([{file:relative,line:2}]);
    } finally {spy.mockRestore(); if(changed)fs.renameSync(state+'.saved',state);}
    expect((await request()).metadata.resolutionBackend).toBe('graph');
  });
  it('deduplicates first hydration, does not share volatile projections, and forgets them on scope revocation', async () => {
    let full=true, captures=0;
    const a=new ServiceClientGraphAccess({workspacePath:root,upgradeReadPolicy:policy,captureUpgradeScope:()=>{captures++;return ()=>full}});
    const [x,y]=await Promise.all([a.getStore(),a.getStore()]);
    expect(x).toBe(y);expect(captures).toBe(1);expect(x?.getSnapshot().upgrade_mode).toBe('verified_in_memory');
    const b=new ServiceClientGraphAccess({workspacePath:root,upgradeReadPolicy:policy,captureUpgradeScope:()=>()=>false});
    expect((await b.getNavigationSnapshot()).payload).toBeNull();
    full=false; expect((await a.getNavigationSnapshot()).payload).toBeNull();a.clearCache();b.clearCache();
  });
});
