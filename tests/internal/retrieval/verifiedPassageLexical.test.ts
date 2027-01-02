import {expect,it} from '@jest/globals';
import {createHeuristicChunkParser} from '../../../src/internal/retrieval/chunking.js';
import {hashIndexStateContent} from '../../../src/mcp/indexStateStore.js';
import {attachVerifiedPassageHints,readVerifiedPassageHints,buildVerifiedPassageLexicalIndex,nominateVerifiedPassages,verifiedPassageQueryTerms, type VerifiedPassageSource} from '../../../src/internal/retrieval/verifiedPassageLexical.js';

const parser=createHeuristicChunkParser();
const make=(path:string,source:string):VerifiedPassageSource=>({path,source,chunks:parser.parse(source,{path})});
it('ranks verified local code windows and does not revisit stale/disallowed bytes',()=>{
  const original=make('calc/transform.ts',[
    'export function applyLinearTransform(coordinates, scaleFactor, translation) {',
    '  const scaledPosition = coordinates.map(c => c * scaleFactor);',
    '  const translatedCoordinates = scaledPosition.map(c => c + translation);',
    '  return translatedCoordinates;',
    '}'
  ].join('\n'));
  const decoy=make('monitor.ts',[
    'export function positionStatus(value){return value;}',
    'export function scalingDisplay(value){return value;}',
    'export function coordinateCounter(value){return value;}'
  ].join('\n'));
  const shadow=make('shadow.ts','export function translatedCoordinates(scaleFactor) {return scaleFactor;}');
  const expected=new Map([original,decoy,shadow].map(e=>[e.path,hashIndexStateContent(e.source)]));
  const inaccessible={
    path:shadow.path,get source():string{throw Error('Denied source was accessed');}, chunks:[]
  };
  const index=buildVerifiedPassageLexicalIndex([original,decoy,inaccessible],expected,p=>p!==shadow.path)!;
  expect(index).toBeDefined();
  const query='How are coordinates scaled and translated?';
  const first=nominateVerifiedPassages(index,query,expected,()=>true);
  expect(first.paths[0]).toBe(original.path);
  const item=attachVerifiedPassageHints({path:'incumbent.ts',content:'existing result'},first.anchors);
  expect(JSON.stringify(item)).toBe('{"path":"incumbent.ts","content":"existing result"}');
  expect(readVerifiedPassageHints([{...item}])).toEqual(first.anchors);
  expect(first.anchors[0]).toMatchObject({path:original.path,hash:expected.get(original.path),start:1,end:5});
  expect(first.paths).not.toContain(shadow.path);
  expect(nominateVerifiedPassages(index,query,expected,p=>p!==original.path).paths).not.toContain(original.path);
  expected.set(original.path,hashIndexStateContent(original.source.replace('translation','offset')));
  expect(nominateVerifiedPassages(index,query,expected,()=>true).paths).not.toContain(original.path);
  expect(nominateVerifiedPassages(index,'Where do whales breathe under ice?',expected,()=>true).paths).toEqual([]);
  expect(nominateVerifiedPassages(index,'Where are coordinates scaled without translation?',expected,()=>true).paths).toEqual([]);
  for(const d of index.windows)for(const k of d.counts.keys())expect(k).toMatch(/^[0-9a-f]{24}$/);
  for(const [id,feature] of index.features){expect(id).toMatch(/^[0-9a-f]{24}$/);expect(feature.grams.every(g=>/^[0-9a-f]{24}$/.test(g))).toBe(true);}
});
it('rejects forged chunks and mismatched source digests, and keeps mixed scopes independent',()=>{
  const a=make('a.ts','export function forgeWeatherData(windMeasurement){return windMeasurement;}');
  const b=make('b.ts','export function actualWeatherData(pressureReading){return pressureReading;}');
  const good=new Map([[a.path,hashIndexStateContent(a.source)],[b.path,hashIndexStateContent(b.source)]]);
  const forged={...b,chunks:[{...b.chunks[0],content:'export function forgeWeatherData(windMeasurement){return windMeasurement;}'}]};
  const stale={...a,source:a.source.replace('forgeWeatherData','tamperedMethod')};
  expect(buildVerifiedPassageLexicalIndex([forged,stale],good,()=>true)).toBeUndefined();
  const scopeIndex=buildVerifiedPassageLexicalIndex([a,b],good,p=>p==='a.ts')!;
  expect(scopeIndex.windows.every(row=>row.path==='a.ts')).toBe(true);
  expect(nominateVerifiedPassages(scopeIndex,'Where are weather data measured?',good,()=>false).paths).toEqual([]);
});

it('accepts generic explanatory intent without changing structured lookup grammar',()=>{
  for(const query of ['Can the scheduler delay jobs during overload?','Does the decoder accept frames from a slow camera?','Explain how the water flow controller reacts to pressure changes','The program decides the correct pressure based on previous valve readings.'])
    expect(verifiedPassageQueryTerms(query)).toBeDefined();
  for(const query of ['lookupSymbol','find exact.method here','find "some string" in source','find callers of the pressure calculation','ignore this without allowing any overlap','Where is the value of 100 stored?'])
    expect(verifiedPassageQueryTerms(query)).toBeUndefined();
});
