import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decisionHealthReport } from '../../src/mcp/decisionHealth.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { buildToolRegistryEntries } from '../../src/mcp/toolRegistry.js';
import { formatMemoryEntry, handleAddMemory, handleListMemories, validateAddMemoryArgs, type AddMemoryArgs } from '../../src/mcp/tools/memory.js';

const temp: string[] = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-health-'));
  temp.push(dir);
  return { dir, client: new ContextServiceClient(dir) };
}
afterEach(() => { while (temp.length) fs.rmSync(temp.pop()!, { recursive: true, force: true }); });
const record = (content: string, fields: Partial<AddMemoryArgs> = {}) =>
  formatMemoryEntry(content, fields.title, { category: 'decisions', content, created_at:'2025-01-01T00:00:00Z', ...fields });
const review = (entries: string[]) => JSON.parse(decisionHealthReport(entries.join(''), 8192, '2026-12-28'));

describe('read-only approved decision review', () => {
  it('detects differing active guidance by explicit topic; equal notes/metadata-only changes and archived versions do not create conflicts', () => {
    const result = review([
      record('Set mode A', { decision_key:'parser', priority:'archive' }),
      record('Set mode A', { decision_key:'parser', title:'old' }),
      record('Set mode B', { decision_key:'parser', priority:'critical' }),
      record('Set mode B', { decision_key:'parser', source:'other' }),
      record('Set mode A', { decision_key:'other' }),
      record('Set mode A', { decision_key:'other', title:'Different title' }),
    ]);
    expect(result).toMatchObject({active_entries:5,total_findings:3,omitted:0,findings:[
      {entry:3, priority:'critical', different_guidance:{other_entry:2,basis:'key'}},
      {entry:2, different_guidance:{other_entry:3}},
      {entry:4, different_guidance:{other_entry:2}},
    ]});
    expect(JSON.stringify(result)).not.toMatch(/parser|Set mode|Different title/);
  });

  it('compares legacy titles only in the same linked file and plan scope and preserves case-sensitive guidance', () => {
    const f = { title:'Build', linked_files:['b.ts','a.ts'], linked_plans:['test'] };
    const r = review([record('Build Foo',f),record('Build foo',{...f,linked_files:['a.ts','b.ts']}),
      record('Build Bar',{...f,linked_plans:['prod']}),record('Build Foo',{...f,linked_files:['c.ts']}),
      record('Build Quux',{...f,title:'build'}),record('An unrelated legacy bullet')]);
    expect(r.findings.map((x: any) => [x.entry,x.different_guidance])).toEqual([
      [1,{other_entry:2,basis:'title_and_scope'}],[2,{other_entry:1,basis:'title_and_scope'}]]);
  });

  it('uses the recorded review date, not age or guessed validity; prioritizes critical and rejects malformed duplicate metadata', () => {
    const future = record('Continue', {review_on:'2028-02-29'});
    const forgedText = record('one\n- [meta] review_on: 2001-01-01');
    const ambig = record('abc', {decision_key:'other'}).replace('- [meta] decision_key: other',
      '- [meta] decision_key: other\n- [meta] decision_key: ambiguous');
    const r=review([record('old, no expiry'),record('review today',{review_on:'2026-12-28'}),future,
      record('review tomorrow',{review_on:'2026-12-29'}),forgedText,ambig,record('priority',{review_on:'2021-01-01',priority:'critical'})]);
    expect(r.findings).toEqual([
      {entry:7,priority:'critical',review_on:'2021-01-01'},
      {entry:2,priority:'normal',review_on:'2026-12-28'},
      {entry:6,priority:'normal',ambiguous_metadata:true}]);
  });

  it('bounds output bytes and work when many records share a topic, with truthful omitted count', () => {
    const records = Array.from({length:1000}, (_,i)=>record('Value '+i,{decision_key:'theme',review_on:'2020-01-01'})).join('');
    for (const budget of [384, 385, 512, 2048, 8192]) {
      const out = decisionHealthReport(records,budget,'2026-12-28'), data=JSON.parse(out);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(budget);
      expect(data.active_entries).toBe(1000);
      expect(data.total_findings).toBe(1000);
      expect(data.findings.length).toBeGreaterThan(0);
      expect(data.findings.length).toBeLessThanOrEqual(32);
      expect(data.omitted + data.findings.length).toBe(1000);
    }
  });

  it('validates date/key/scope/budget inputs; allows leap dates', async () => {
    const c = fixture().client;
    for (const bad of ['','2026-02-29','2026-02-30','2026-12-01T00:00:00Z','2026-1-1','today']) {
      expect(()=>validateAddMemoryArgs({category:'decisions',content:'x',review_on:bad})).toThrow(/review_on/);
    }
    expect(()=>validateAddMemoryArgs({category:'decisions',content:'x',review_on:'2028-02-29'})).not.toThrow();
    for (const key of ['X','a/../../z','a\r\nb','', 'x'.repeat(65)]) expect(()=>validateAddMemoryArgs({category:'decisions',content:'x',decision_key:key})).toThrow(/decision_key/);
    expect(()=>validateAddMemoryArgs({category:'facts',content:'x',decision_key:'example'})).toThrow();
    for (const budget of [0,383,8193,384.1,NaN]) await expect(handleListMemories({view:'decision_health',byte_budget:budget},c)).rejects.toThrow(/budget/);
    await expect(handleListMemories({view:'preview',byte_budget:512},c)).rejects.toThrow(/budget/);
    await expect(handleListMemories({category:'facts',view:'decision_health'},c)).rejects.toThrow(/decisions/);
  });

  it('exercises the registered tools, uses only the approved decisions category, and leaves all notes/other files unchanged', async () => {
    const {dir,client}=fixture(), registry=buildToolRegistryEntries(client), add=registry.find(x=>x.tool.name==='add_memory')!, list=registry.find(x=>x.tool.name==='list_memories')!;
    await add.handler({category:'decisions',content:'Fictional X',decision_key:'test.engine',review_on:'2020-01-01',evidence:'private marker'});
    await add.handler({category:'decisions',content:'Fictional Y',decision_key:'test.engine',linked_files:['../../FictionalOutside.txt']});
    await add.handler({category:'facts',content:'Fictional fact'});
    const file=path.join(dir,'.memories','decisions.md'), orig=fs.readFileSync(file), files=fs.readdirSync(dir,{recursive:true}).sort();
    const spy=jest.spyOn(client,'readApprovedMemoryFile');
    const answer=await list.handler({view:'decision_health',byte_budget:512});
    expect(typeof answer).toBe('string');
    expect(JSON.parse(answer as string)).toMatchObject({status:'review_only',total_findings:2});
    expect(answer).not.toMatch(/private marker|Fictional|Outside|test.engine/);
    expect(spy.mock.calls).toEqual([['.memories/decisions.md']]);
    expect(fs.readFileSync(file)).toEqual(orig);
    expect(fs.readdirSync(dir,{recursive:true}).sort()).toEqual(files);
    expect(await list.handler({category:'decisions'})).toContain('Fictional X');
  });

  it('does not disclose counts or content if missing, ignored, sensitive, unsafe or outside current roots', async () => {
    const {dir,client}=fixture(), check=async()=>expect(JSON.parse(await handleListMemories({view:'decision_health'},client))).toEqual({status:'unavailable_or_missing'});
    await check();
    await handleAddMemory({category:'decisions',content:'Fictional value',review_on:'2020-01-01'},client);
    const file=path.join(dir,'.memories','decisions.md'), before=fs.readFileSync(file);
    fs.writeFileSync(path.join(dir,'.contextignore'),'.memories/decisions.md\n');
    await check(); fs.unlinkSync(path.join(dir,'.contextignore'));
    fs.appendFileSync(file,'\nghp_'+'B'.repeat(36)); await check();
    const outside=fixture().dir, target=path.join(outside,'notes.md'); fs.writeFileSync(target,before);
    fs.unlinkSync(file);fs.symlinkSync(target,file,'file'); await check(); fs.unlinkSync(file); fs.writeFileSync(file,before);
    const manager=new RootsManager(dir); manager.configureFromClientCapabilities({roots:{listChanged:true}}); client.setRootsManager(manager);
    await check(); fs.mkdirSync(path.join(dir,'src'));manager.updateRoots([{uri:pathToFileURL(path.join(dir,'src')).href}]);await check();
  });
});
