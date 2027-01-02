import {behaviorQuestionPlan,questionFacets,linkedCallSites,pairedMethodCalls} from '../../../src/internal/retrieval/behaviorLinks.js';
import type {DefinitionSite} from '../../../src/internal/retrieval/definitionEvidence.js';
import type {GraphPayloadFile} from '../../../src/internal/graph/persistentGraphStore.js';
const f=(p:string,n:string,k:string,start:number,end:number):DefinitionSite=>({path:p,name:n,kind:k,start,end,hash:'verified'});
it('recognizes ordinary prose, punctuation and subjects not in the historical development set',()=>{
  for(const q of ['Can a thermostat accept a reading that is colder than its range?',
    'Does the receipt queue batch entries before sending them',
    'Describe how oversized photos are resized without distortion'.replace('without distortion','for a badge'),
    'Walk me through the way the receipt queue groups entries before transmission',
    'Is the counter reset when the thermostat’s battery is replaced?']) expect(behaviorQuestionPlan(q)).toBeDefined();
  for(const q of ['ingestThermostatReading','src/device.ts','Which callers use ingestReading?',
    'Show the operator installation guide','Search for "device-101"','Return calibrations without fallback values'])expect(behaviorQuestionPlan(q)).toBeUndefined();
  expect(questionFacets('Which colors are active, and does preview reuse the same palette?')).toHaveLength(2);
  expect(questionFacets('Which colors and sizes are printed?')).toHaveLength(0);
});
it('requires a real bound relative named import and verified owner for a caller window',()=>{
  const target=f('src/size.ts','capSize','function',1,2), owner=f('src/thumbnails.ts','makeBadge','function',2,4);
  const docs=new Map([[owner.path,{lines:['import {capSize} from "./size.js";','function makeBadge(px){',' const actual=capSize(px);',' return actual; }'],sites:[owner]}]]);
  const g={files:[{path:target.path},{path:owner.path}],symbols:[
    {id:'t',name:target.name,path:target.path,start_line:1,end_line:2},{id:'o',name:owner.name,path:owner.path,start_line:2,end_line:4}],
    imports:[{path:owner.path,source:'./size.js',local_name:'capSize',imported_name:'capSize'}],
    call_edges:[{syntax:true,path:owner.path,target_symbol_name:'capSize',target_imported_name:'capSize',source_symbol_id:'o',target_symbol_id:null,line:3}]} as unknown as GraphPayloadFile;
  expect(linkedCallSites(g,target,docs,'Where does the badge bound a large size?')[0]).toMatchObject({path:owner.path,line:3,name:'capSize'});
  expect(linkedCallSites({...g,imports:[]},target,docs,'Where does the badge bound a large size?')).toEqual([]);
  expect(linkedCallSites({...g,call_edges:[{...g.call_edges[0],source_symbol_id:null}]},target,docs,'Where?')).toEqual([]);
  expect(linkedCallSites(g,target,new Map(),'Where?')).toEqual([]);
});
it('returns concrete matching receiver methods, never methods from a separate class',()=>{
 const p='src/palette.ts',lines=['class Palette {','  preview() {','    return this.loadColorsSync();','  }','  async saveImage() {','   return await this.loadColors();','  }','  loadColorsSync() { return {}; }','  async loadColors() { return {}; }','}'];
 const owner=f(p,'preview','method',2,4);
 const sites=[f(p,'Palette','class',1,10),owner,f(p,'saveImage','method',5,7),f(p,'loadColorsSync','method',8,8),f(p,'loadColors','method',9,9)];
 expect(pairedMethodCalls({lines,sites},owner,'Do save and preview use the same colors?').map(r=>r.line)).toEqual([3,6]);
 expect(pairedMethodCalls({lines,sites:sites.filter(s=>s.kind!=='class')},owner,'Do save and preview use the same colors?')).toEqual([]);
});
it('finds the return within the actual failure handler, not a following method',async()=>{
 const {failureOutcomes}=await import('../../../src/internal/retrieval/behaviorLinks.js');
 const path='src/cameraCapture.ts',lines=['function captureImage() {',' const failCapture = () => [];',' try { readCameraImage();',' } catch (error) {','   return failCapture();',' }','}','function unrelated() { return false; }'];
 const docs=new Map([[path,{lines,sites:[f(path,'captureImage','function',1,7)]}]]);
 // Near helper is already inside the source range. Do not duplicate it.
 const near=failureOutcomes(docs,'What happens if camera capture fails?');
 expect(near.map(x=>x.line)).toEqual([4]);
 expect(lines.slice(near[0].start-1,near[0].end).join('\n')).toContain('const failCapture =');
 const far=[...lines.slice(0,2),...Array(12).fill(' tick();'),...lines.slice(2)];
 const spaced=new Map([[path,{lines:far,sites:[f(path,'captureImage','function',1,19)]}]]);
 expect(failureOutcomes(spaced,'What happens if camera capture fails?').map(x=>x.line)).toEqual([16,2]);
 expect(failureOutcomes(docs,'How are camera images cropped?')).toEqual([]);
 expect(failureOutcomes(new Map([[path,{lines:lines.map((l,i)=>i===4?'   logError(error);':l),sites:[f(path,'captureImage','function',1,7)]}]]),'What happens if camera capture fails?')).toEqual([]);
});
