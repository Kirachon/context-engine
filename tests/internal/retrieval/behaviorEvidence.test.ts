import { createDefinitionCatalog, definitionConcepts, parseDefinitionQuery } from '../../../src/internal/retrieval/definitionEvidence.js';
import { createBehaviorCatalog, nominateBehaviorFiles, rankBehaviorBodies } from '../../../src/internal/retrieval/behaviorEvidence.js';
import type { GraphPayloadFile } from '../../../src/internal/graph/persistentGraphStore.js';

const files = ['src/work.ts','src/read.ts','private/work.ts','tests/work.test.ts'];
const labels = ['applyRequest','loadLedger','restrictedMarker','fixture'];
function fixture(): GraphPayloadFile {
  const symbols = files.map((path,i) => ({ id:'s'+i, file_id:'f'+i, path, name:labels[i], kind:'function',
    language:'typescript' as const, start_line:1, end_line:2, parser_source:'fixture' }));
  return {
    version:1,schema_version:1,workspace_fingerprint:'fixture',source_fingerprint:'fixture',
    files:files.map((path,i)=>({path,id:'f'+i,hash:'fixture',language:'typescript'})),symbols,
    definitions:symbols.map(s=>({id:'d'+s.id,symbol_id:s.id,path:s.path,language:s.language,start_line:1,end_line:2,confidence:1})),
    references:[],imports:[],containments:[],call_edges:[],
  };
}
describe('bounded declaration body evidence', () => {
  it('uses only eligible file metadata and references belonging to a visible owner', () => {
    const g = fixture();
    for (const [name,owner,target] of [['compareReservations','s0',null],['privateMarker','s0','s2'],['wrongOwner','s1',null]]) {
      g.references.push({id:'r'+name,path:files[0],language:'typescript',line:1,symbol_name:name!,
        symbol_id:target, source_symbol_id:owner,confidence:1});
    }
    const c = createBehaviorCatalog(g, createDefinitionCatalog(g,p=>!p.startsWith('private/'))!)!;
    expect(c.has(files[2])).toBe(false);
    expect(c.get(files[0])!.terms).toContain('reservation');
    expect(c.get(files[0])!.terms).not.toContain('privat');
    expect(c.get(files[0])!.terms).not.toContain('wrong');
    const q = definitionConcepts('work fixture reservation');
    expect(nominateBehaviorFiles(c,q,false,p=>p===files[0]).paths).toEqual([files[0]]);
    expect(nominateBehaviorFiles(c,q,false,()=>true).paths).not.toContain(files[3]);
    expect(nominateBehaviorFiles(c,q,true,()=>true).paths).toContain(files[3]);
    expect(nominateBehaviorFiles(c,q,true,()=>false).paths).toEqual([]);
  });
  it('requires multiple body terms rather than just a header/path, excludes inverted actions', () => {
    const site = {path:'src/reservation/color.ts',name:'applyRequest',kind:'function',hash:'fake',start:1,end:2};
    const weights = definitionConcepts('compare pending reservation balances').map(term=>({term,weight:1}));
    const body = 'function applyRequest() {\n return comparePendingReservationBalances(); }';
    expect(rankBehaviorBodies([site],body,weights)[0]?.site).toBe(site);
    expect(rankBehaviorBodies([site],'function applyRequest() {\n return 0; }',weights)).toEqual([]);
    expect(rankBehaviorBodies([{...site,kind:'interface'}],body,weights)).toEqual([]);
    expect(rankBehaviorBodies([{...site,end:7}],body,weights)).toEqual([]);
    const inverse = {...site,name:'loadReservation'};
    expect(rankBehaviorBodies([inverse],body,[...weights,{term:'save',weight:1}])).toEqual([]);
  });
  it('keeps explicit docs, negation, numeric, scoped, and reference queries off the new route', () => {
    for (const q of ['Which routine is documented in the Linux installation guide?', 'Which algorithm excludes values below 90?',
      'What reads balances without loading the full account?', 'Find callers of verifyLedger', 'src/ledger.ts']) {
      expect(parseDefinitionQuery(q)).toBeUndefined();
    }
  });
});

describe('behavior windows',()=>{
  it('finds distant source bodies in a long function, without inventing declarations',async()=>{
    const {rankBodyWindows,nominateBodyFiles}=await import('../../../src/internal/retrieval/behaviorEvidence.js');
    const source=['function updateBalance(){',...Array(180).fill('  tick();'),'  if (reservation.isPending) {',
      '    return compareReservationBalances();','  }','}'].join('\n');
    const site={path:'src/work.ts',name:'updateBalance',kind:'function',hash:'a',start:1,end:source.split('\n').length};
    const weights=definitionConcepts('compare pending reservation balances').map(term=>({term,weight:2}));
    const found=rankBodyWindows([site],source,weights);
    expect(found[0]?.start).toBeGreaterThan(100);expect(found[0]?.end).toBeGreaterThanOrEqual(183);
    expect(rankBodyWindows([site],source,[{term:'nonexistent',weight:1}])).toEqual([]);
    const graph=fixture(), defs=createDefinitionCatalog(graph,p=>!p.startsWith('private/'))!;
    const catalog=createBehaviorCatalog(graph,defs)!;
    expect(nominateBodyFiles(catalog,['read','ledger'],()=>false).paths).toEqual([]);
  });
});
