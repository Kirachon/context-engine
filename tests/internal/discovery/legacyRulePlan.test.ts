import { expect, it } from '@jest/globals';
import { posix } from 'node:path';
import { DEFAULT_EXCLUDED_FILE_PATTERNS, IgnoreGlobMatcher } from '../../../src/internal/discovery/ignoreCompiler.js';

it('preserves deny-only legacy rules, including unusual anchors, negations, line breaks and glob combinations', () => {
  const controls = ['drop','!keep','/nested','/nested/','folder/','a/*.ts','/a/*.{js,ts}','*~','*.g.dart','*','*/*.tmp','a/b','[ab]?.tsx','./a/../b?.ts','*.CUSTOM','/',''];
  const inputs = ['drop','keep','n/nested','nested','a/folder','a/a.ts','a/b/b.tmp','.env','x/.ts','f','a/b.tsx','weird\nname.js','d/x.g.dart','x.g.dart.more','g~','X.JS','p/x/a/../b_.ts','w/..a','a/b','x/a/b'];
  const ref = new IgnoreGlobMatcher(), candidate = new IgnoreGlobMatcher();
  // Independent copy of the old loop, against arbitrary input ordering and default patterns.
  function old(name:string,rules:readonly string[]):boolean {
    const base=posix.basename(name);
    for(let pattern of rules){
      if(pattern.startsWith('!'))continue;
      const anchored=pattern.startsWith('/'); if(anchored)pattern=pattern.slice(1);
      if(pattern.endsWith('/'))pattern=pattern.slice(0,-1);
      if(!pattern.includes('/')&&!pattern.includes('*')&&!pattern.includes('?')){
        if(base===pattern||name===pattern)return true;
      }else if(ref.matches(name,base,pattern,anchored))return true;
    }
    return false;
  }
  for(const rules of [[...controls],[...DEFAULT_EXCLUDED_FILE_PATTERNS],...controls.map(c=>[c]),['.secret','/k','!k','///']]){
    for(const name of [...inputs, ...DEFAULT_EXCLUDED_FILE_PATTERNS.map(p=>'sub/sample'+p.slice(1))]){
      expect(candidate.matchesLegacy(name,posix.basename(name),rules)).toBe(old(name,rules));
    }
  }
  expect(candidate.matchesLegacy('x/proj.ts','proj.ts',['*.ts'])).toBe(true);
  expect(candidate.matchesLegacy('x/proj.ts','proj.ts',['*.js'])).toBe(false);
});
