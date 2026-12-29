import { analyzeTypeScriptGraph } from '../../../src/internal/graph/typescriptGraph.js';

describe('in-memory syntax graph', () => {
  it('binds direct calls and only their actual owners, not declarations, strings, comments, or shadowed names', () => {
    const content = [
      'import {',
      '  importedTarget as alias',
      "} from './other.js';",
      'function internal() { return 1; }',
      'function realRecursion(n:number):number { return n > 0 ? realRecursion(n-1) : 1; }',
      'function owner() {',
      '  const previous = () => 2;',
      '  internal(); internal(); alias();',
      '  const text = "internal()"; // internal()',
      '  return previous();',
      '}',
      'export const arrow = () => internal();',
      'function shadow(internal:()=>number) { return internal(); }',
      'const byAlias = internal; byAlias();',
      'class Other { internal() { return 7; } }',
      'const obj = new Other(); obj.internal();',
      'const noRuntime = import("./never-load.js");',
    ].join('\n');
    const analysis = analyzeTypeScriptGraph('fixture.ts', content);
    expect(analysis.complete).toBe(true);
    expect(analysis.imports).toEqual([{line:2,source:'./other.js',local:'alias',imported:'importedTarget'}]);
    expect(analysis.calls.filter(row=>row.name==='internal').map(x=>[x.line,x.ownerName])).toEqual([[8,'owner'],[8,'owner'],[12,'arrow']]);
    expect(new Set(analysis.calls.filter(x=>x.line===8 && x.name==='internal').map(x=>x.column)).size).toBe(2);
    expect(analysis.calls.find(x=>x.name==='alias')).toMatchObject({line:8,ownerName:'owner',imported:{imported:'importedTarget'}});
    expect(analysis.calls.filter(x=>x.name==='realRecursion')).toEqual([expect.objectContaining({line:5,ownerName:'realRecursion'})]);
    expect(analysis.calls.some(x=>x.name==='byAlias')).toBe(false);
  });

  it('does not evaluate imports or code, supports JS, and declines incomplete or oversized syntax', () => {
    const js=analyzeTypeScriptGraph('file.mjs', 'export function calc() { return 2; }\nexport const run = () => calc();');
    expect(js.calls).toEqual([expect.objectContaining({name:'calc', ownerName:'run', line:2})]);
    expect(analyzeTypeScriptGraph('broken.ts','function broken( {').complete).toBe(false);
    expect(analyzeTypeScriptGraph('large.ts','x'.repeat(2*1024*1024+1)).complete).toBe(false);
  });
});
