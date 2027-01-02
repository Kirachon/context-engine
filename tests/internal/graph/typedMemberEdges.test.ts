import {expect, it} from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createWorkspacePersistentGraphStore} from '../../../src/internal/graph/persistentGraphStore.js';

it('links permitted static declarations, not names alone, and rebinds retained callsites', async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ce-typed-members-'));
  const animal=[
    'export class Cat {',
    '  sound(): string;',
    '  sound(v: number): string;',
    '  sound(v?:number){return "cat";}',
    '  protected hidden(){}',
    '}',
    'export class Dog {sound(){return "dog"}}',
    'export interface Bird {sound():string;}',
  ].join('\n');
  const use=[
    "import type {Cat as Pet,Dog,Bird} from './animal.js';",
    "import type {Cat as Bad} from './animal.cjs';",
    'export function greet(x:Pet){return x?.sound?.();}',
    'export function dog(x:Dog){return x.sound();}',
    'export function choose(x:Pet|Dog){return x.sound();}',
    'export function bird(x:Bird){return x.sound();}',
    'export function loose(x:any){return x.sound();}',
    'export function denied(x:Pet){return x.hidden();}',
    'export function wrongModuleFamily(x:Bad){return x.sound();}',
    'export function shadow(x:Pet){{ const x={sound(){}};x.sound(); }return x.sound();}',
    'class Base {signal(){}}',
    'class Left extends Base {}',
    'class Right extends Base {}',
    'class Other {signal(){}}',
    'interface Callback {signal():void}',
    'export function inherited(x:Left){x.signal();}',
    'export function same(x:Left|Right){x.signal();}',
    'export function mixed(x:Right|Other){x.signal();}',
    'export function iface(x:Callback){x.signal();}',
  ].join('\n');
  const put=(name:string,contents:string)=>fs.writeFileSync(path.join(root,name),contents);
  const sources:Record<string,{hash:string}>={'animal.ts':{hash:'a'},'use.ts':{hash:'b'}};
  const store=createWorkspacePersistentGraphStore({workspacePath:root});
  const update=async()=>{
    put('.context-engine-index-state.json',JSON.stringify({files:sources}));
    await store.refresh({indexedFiles:sources});
    const g=store.getGraph()!;
    const rows=new Map(g.symbols.map(s=>[s.id,s]));
    return g.call_edges.filter(e=>e.typed_member).map(e=>{
      const target=rows.get(e.target_symbol_id!)!,owner=rows.get(e.source_symbol_id!)!;
      return [owner.name,rows.get(target.instance_class_id!)!.name,target.name,e.line,e.column];
    }).sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
  };
  try{
    put('animal.ts',animal);put('use.ts',use);
    const initial=await update();
    expect(initial.map(r=>r.slice(0,3))).toEqual([
      ['dog','Dog','sound'],['greet','Cat','sound'],['inherited','Base','signal'],
      ['same','Base','signal'],['shadow','Cat','sound']
    ]);
    expect(initial.find(r=>r[0]==='greet')?.slice(3)).toEqual([3,use.split('\n')[2].indexOf('sound')+1]);
    expect(store.getGraph()!.symbols.filter(x=>x.path==='animal.ts'&&x.name==='sound')).toHaveLength(2);
    put('animal.ts',animal.replaceAll('sound','voice'));
    expect((await update()).map(r=>r[0])).toEqual(['inherited','same']);
    put('animal.ts',animal);
    expect(await update()).toEqual(initial);
    put('animal.js','export class Cat {sound(){}}');sources['animal.js']={hash:'c'};
    expect((await update()).map(r=>r[0])).toEqual(['inherited','same']);
    // Removing a target from the authorized projection must revoke its links
    // without reparsing the unchanged calling file.
    delete sources['animal.js']; delete sources['animal.ts'];
    fs.unlinkSync(path.join(root,'animal.js'));fs.unlinkSync(path.join(root,'animal.ts'));
    expect((await update()).map(r=>r[0])).toEqual(['inherited','same']);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
