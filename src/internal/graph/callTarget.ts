import path from 'node:path';
import type { GraphCallEdgeRecord, GraphImportRecord, GraphSymbolRecord } from './persistentGraphStore.js';
import type { SyntaxAnalysis, SyntaxSymbol } from './typescriptGraph.js';

/** Names are not declaration identities. Paths here must originate from a scoped
 * candidate, never from reading or resolving an arbitrary client-supplied path. */
export interface CallDeclaration { file: string; line: number; column?: number }
export interface DeclarationSelector { declarationFile?: string; declarationLine?: number; declarationColumn?: number }
export function matchesDeclaration(row: CallDeclaration, selector?: DeclarationSelector): boolean {
  return (!selector?.declarationFile || selector.declarationFile === row.file) &&
    (selector?.declarationLine === undefined || selector.declarationLine === row.line) &&
    (selector?.declarationColumn === undefined || selector.declarationColumn === row.column);
}
const moduleStem = (file: string) => file.replace(/\.[cm]?[jt]sx?$/i,'');
export function matchesImport(from: string, specifier: string, file: string): boolean {
  return /^\.\.?\//.test(specifier) && moduleStem(path.posix.join(path.posix.dirname(from),specifier)) === moduleStem(file);
}
export function edgeMatchesGraphTarget(edge: GraphCallEdgeRecord, target: GraphSymbolRecord, imports: readonly GraphImportRecord[]): boolean {
  if (edge.target_symbol_id) return edge.target_symbol_id === target.id;
  if (target.exported === false || (edge.target_imported_name ?? edge.target_symbol_name) !== target.name) return false;
  return imports.some(i => i.path === edge.path && i.local_name === edge.target_symbol_name && i.imported_name === target.name &&
    matchesImport(edge.path,i.source,target.path));
}

/** Retain the actual anonymous function's identity. Naming its enclosing function
 * as the *direct* caller would be wrong for asynchronous/escaping callbacks. */
export function ownerLabel(name: string | undefined, identity: string | undefined): string | undefined {
  if (name) return name;
  if (identity === 'module') return '<module>';
  const offset = /^anonymous:(\d+)$/.exec(identity ?? '')?.[1];
  return offset === undefined ? undefined : '<anonymous callback at source offset ' + offset + '>';
}

export function boundToLiveDeclaration(call: SyntaxAnalysis['calls'][number], from: string, file: string, def: SyntaxSymbol): boolean {
  return call.localKey !== undefined ? from === file && call.localKey === def.key :
    !!call.imported && def.exported && call.imported.imported === def.name && matchesImport(from,call.imported.source,file);
}

// Keep only declarations and call sites relevant to this name, not a corpus of
// ASTs or source texts during degraded-mode lookup.
export interface NamedCallFile {
  file: string;
  defs: SyntaxSymbol[];
  calls: Array<SyntaxAnalysis['calls'][number] & {snippet:string}>;
}
export function summarizeLiveCalls(file: string, source: string, analysis: SyntaxAnalysis, symbol: string): NamedCallFile {
  const defs = analysis.symbols.filter(d => d.name === symbol && (d.callable || d.kind === 'method'));
  const keys = new Set(defs.map(d => d.key));
  const relevant = analysis.calls.filter(c => (c.imported?.imported ?? c.name) === symbol ||
    (c.ownerKey !== undefined && keys.has(c.ownerKey)));
  const lines = relevant.length ? source.split(/\r?\n/) : [];
  return { file, defs, calls: relevant.map(c => ({
    ...c, snippet: lines.slice(Math.max(0,c.line - 3), c.line + 2).join('\n').trim()
  })) };
}
export function selectLiveCalls(files: NamedCallFile[], selector: DeclarationSelector | undefined, topK: number) {
  const all = files.flatMap(f => f.defs.map(d => ({f,d})));
  const found = all.filter(({f,d}) => matchesDeclaration({file:f.file,line:d.line,column:d.column}, selector));
  const candidates = found.map(({f,d}) => ({file:f.file,line:d.line,column:d.column}));
  if (found.length !== 1) return {candidates, callers:[], callees:[]};
  const {f,d} = found[0];
  // foo.ts and foo.js are separate definitions; a normalized module stem
  // collision is not evidence that an import addresses the selected one.
  const importable = all.filter(x => x.d.exported && moduleStem(x.f.file) === moduleStem(f.file)).length === 1;
  const callers = files.flatMap(src => src.calls
    .filter(call => (!call.imported || importable) && boundToLiveDeclaration(call,src.file,f.file,d))
    .map(call => ({file:src.file, line:call.line, column:call.column, callerKey:call.ownerIdentity,
      callerSymbol:ownerLabel(call.ownerName,call.ownerIdentity),
      snippet:call.snippet,score:src.file.startsWith('src/') ? 80 : 50})))
    .sort((a,b) => b.score-a.score || a.file.localeCompare(b.file) || a.line-b.line || a.column-b.column).slice(0,topK);
  const callees = f.calls.filter(call => call.ownerKey === d.key).slice(0,topK).map(call => ({
    file:f.file,line:call.line,column:call.column,calleeSymbol:call.imported?.imported ?? call.name,
    snippet:call.snippet,score:60,
  }));
  return {candidates, callers, callees};
}
