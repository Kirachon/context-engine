import {
  createDefinitionCatalog, parseDefinitionQuery, selectDefinitionSites, selectSourceDefinition,
  sourceDefinitionSnippet, isSafeDefinitionExcerpt, type DefinitionSite,
} from '../../../src/internal/retrieval/definitionEvidence.js';
import type { GraphPayloadFile } from '../../../src/internal/graph/persistentGraphStore.js';

function graph(rows: Array<{path: string; name: string; kind?: string; start?: number; end?: number}>): GraphPayloadFile {
  const sites = rows.map((r, i) => ({ ...r, id: 'symbol'+i, file_id: r.path, start_line: r.start ?? 1,
    end_line: r.end ?? 1, kind: r.kind ?? 'function', language: 'typescript' as const, parser_source: 'synthetic-test' }));
  return {
    version: 1, schema_version: 1, workspace_fingerprint: 'fixture', source_fingerprint: 'fixture',
    files: [...new Set(rows.map(r => r.path))].map(path => ({ id:path, path, hash:'fixture', language:'typescript' })),
    symbols: sites,
    definitions: sites.map(s => ({ id:'definition'+s.id, symbol_id:s.id, path:s.path, language:s.language,
      start_line:s.start_line, end_line:s.end_line, confidence:1 })),
    references: [], imports: [], containments: [], call_edges: [],
  };
}

describe('source-verified definition evidence', () => {
  it('uses whole identifier boundaries and does not reinterpret paths, filters, or references', () => {
    const exact = parseDefinitionQuery('computeLedgerEntry')!;
    expect('exact' in exact && exact.boundary.test('computeLedgerEntry(1)')).toBe(true);
    expect('exact' in exact && exact.boundary.test('computeLedgerEntries')).toBe(false);
    expect('exact' in exact && exact.boundary.test('computeLedgerEntryExtra')).toBe(false);
    for (const q of ['Where is src/index.ts?', 'How do I install the client?', 'Where are tokens not verified?',
      'Find callers of computeLedgerEntry', 'Where is 500 grams applied?', 'foo.ts', 'Where is "ledger"?']) {
      expect(parseDefinitionQuery(q)).toBeUndefined();
    }
  });

  it('ranks executable declarations, splits identifier names, and excludes inverse operations', () => {
    const catalog = createDefinitionCatalog(graph([
      { path:'src/receipt.ts', name:'PaymentReceiptStorage', kind:'interface' },
      { path:'src/receipt.ts', name:'persistPaymentReceipt', start:2, end:4 },
      { path:'src/other.ts', name:'readPaymentReceipt' },
      { path:'private/secret.ts', name:'persistPaymentReceipt' },
    ]), path => !path.startsWith('private/'))!;
    const q = parseDefinitionQuery('Where are payment receipts saved?')!;
    const hits = selectDefinitionSites(catalog, q, 5, () => true);
    expect(hits[0]?.name).toBe('persistPaymentReceipt');
    expect(hits.some(h => h.name === 'readPaymentReceipt' || h.path.startsWith('private/'))).toBe(false);
    const exact = parseDefinitionQuery('persistPaymentReceipt')!;
    expect(selectDefinitionSites(catalog, exact, 5, () => true).map(h=>h.path)).toEqual(['src/receipt.ts']);
  });

  it('uses body terms to choose the relevant real declaration in a nominated file', () => {
    const source = [
      'export interface OrchardMoistureSnapshot { rate: number; }',
      'export function countOrchardMoisture() { return 7; }',
      'export function readWaterSensors() {',
      '  return { soilHumidity: probe.humidity, rootMoisture: probe.moisture };',
      '}',
    ].join('\n');
    const catalog = createDefinitionCatalog(graph([
      {path:'src/orchard.ts',name:'OrchardMoistureSnapshot',kind:'interface'},
      {path:'src/orchard.ts',name:'countOrchardMoisture',start:2,end:2},
      {path:'src/orchard.ts',name:'readWaterSensors',start:3,end:5},
    ]),()=>true)!;
    const q = parseDefinitionQuery('Where are soil humidity and root moisture sampled?')!;
    expect(selectSourceDefinition(catalog,q,'src/orchard.ts',source)?.site.name).toBe('readWaterSensors');
  });

  it('accepts compact descriptive labels only with strong name overlap, not operator, docs or test requests', () => {
    const plan = parseDefinitionQuery('Receipt packet assembly')!;
    expect(plan).toMatchObject({ shortLabel: true });
    const catalog = createDefinitionCatalog(graph([
      {path:'src/receipt.ts',name:'assembleReceiptPacket',start:1,end:1},
      {path:'src/receipt.ts',name:'assembleReceiptPackets',start:2,end:2},
      {path:'src/receipt.ts',name:'packReceipt',start:3,end:3},
      {path:'src/receiptPackets.ts',name:'doWork',start:1,end:1},
    ]),()=>true)!;
    const hits = selectDefinitionSites(catalog,plan,5,()=>true);
    expect(hits.map(h=>h.path)).toEqual(['src/receipt.ts']);
    const source = [
      'function assembleReceiptPacket() { return 1; }',
      'function assembleReceiptPackets() { return 2; }',
      'function packReceipt() { return 3; }',
    ].join('\n');
    const first = selectSourceDefinition(catalog,plan,'src/receipt.ts',source)!;
    const alternate = selectSourceDefinition(catalog,plan,'src/receipt.ts',source,undefined,new Set([first.site.name]));
    expect([first.site.name,alternate?.site.name].sort()).toEqual(['assembleReceiptPacket','assembleReceiptPackets']);
    for(const q of ['receipt packet assembly docs','receipt packet assembly tests','not receipt packet assembly',
      'receipt assembly OR parcel','src/receipt.ts','"receipt packet assembly"','receipt call sites',
      'receipt packet assembly include:docs','receipt']) expect(parseDefinitionQuery(q)).toBeUndefined();
  });

  it('preserves EOF source coordinates and rejects a type re-export masquerading as a declaration', () => {
    const site: DefinitionSite = {path:'src/a.ts',name:'makeLedger',kind:'function',start:2,end:4,hash:'x'};
    const text = '// header\r\nexport function makeLedger() {\r\n  return "📦"; }\r\n';
    const hit = sourceDefinitionSnippet(site,text)!;
    expect(hit.lines).toBe('2-3');
    expect(text).toContain(hit.content);
    expect(hit.content.slice(hit.symbolOffset,hit.symbolOffset+site.name.length)).toBe(site.name);
    const reexport={...site,name:'LedgerEntry',kind:'type',start:2,end:3};
    expect(sourceDefinitionSnippet(reexport,'export {\n type LedgerEntry,\n} from "./ledger";')).toBeUndefined();
    expect(sourceDefinitionSnippet({...reexport,start:1,end:1},'export type LedgerEntry = { id: string };')).toBeDefined();
  });

  it('rejects real-looking secrets even outside returned excerpts and quoted generic secrets', () => {
    const definition='export function makeLedger() { return 1; }';
    const falsePositive='export function estimate(charsPerToken = DEFAULT_LIMITS.charsPerToken): number { return 1; }\n';
    expect(isSafeDefinitionExcerpt(falsePositive+definition,definition)).toBe(true);
    const canary = 'ghp_'+'Z'.repeat(36);
    expect(isSafeDefinitionExcerpt('const key = "'+canary+'";\n'+definition,definition)).toBe(false);
    expect(isSafeDefinitionExcerpt('const password = "FictionalSecret42";\n'+definition,definition)).toBe(false);
    expect(isSafeDefinitionExcerpt(definition+'\nconst token = actualSession.getValue();',definition)).toBe(true);
    const typedSource = 'function isTokenLike(token: string): boolean { return !!token; }\n' +
      'function choose(tokens: string[], i: number) { const token = tokens[i]; return token; }\n' + definition;
    expect(isSafeDefinitionExcerpt(typedSource,definition,'src/typed.ts')).toBe(true);
    expect(isSafeDefinitionExcerpt('// token = fakeReference.property;\n'+definition,definition)).toBe(false);
    expect(isSafeDefinitionExcerpt('const token = parseInt(1234567890);\n'+definition,definition)).toBe(false);
    expect(isSafeDefinitionExcerpt('const token = match[1]?.trim();\n'+definition,definition)).toBe(true);
    for (const unsafe of [
      'const token = indexes[12345678];',
      'const token = indexes[0x1];',
      'const token = invoke(innerCall(12345678));',
      'const token = makeClient<"FictionalTypeLiteral">();',
      'const token = makeClient<Container<"FictionalTypeLiteral">>();',
      'const token = /FictionalRegexSecret/;',
      'const token = "FictionalLiteralValue";',
      'function broken( { const token = existing.value;',
    ]) expect(isSafeDefinitionExcerpt(unsafe+'\n'+definition,definition)).toBe(false);
    expect(isSafeDefinitionExcerpt('const token = makeClient<SafeType>();\n'+definition,definition)).toBe(true);
    expect(isSafeDefinitionExcerpt(definition,'export function unrelated(){return 0;}')).toBe(false);

    expect(isSafeDefinitionExcerpt('const token = actualSession.getValue();','const token = actualSession.getValue();')).toBe(false);
  });
});

describe('implementation lookup on descriptive queries', () => {
  it('matches numbered format versions to the requested adapter, not another version', () => {
    const cat = createDefinitionCatalog(graph([
      {path:'src/a.ts',name:'adaptEnvelopeToV3'},
      {path:'src/b.ts',name:'adaptEnvelopeToV2'},
    ]), () => true)!;
    for(const q of ['Where are envelopes converted to version two?',
                    'Which function adapts envelopes to version 2?', 'Find the v2 envelope adapter']) {
      const plan = parseDefinitionQuery(q)!;
      expect(selectDefinitionSites(cat,plan,4,()=>true)[0]?.name).toBe('adaptEnvelopeToV2');
    }
    expect(parseDefinitionQuery('Where are 50 envelopes converted?')).toBeUndefined();
  });

  it('keeps ordinary client setup directions distinct from parser implementation questions', () => {
    expect(parseDefinitionQuery('How do we parse boolean environment variables?')).toBeDefined();
    expect(parseDefinitionQuery('How do we install the client?')).toBeUndefined();
  });

  it('allows pure nullish reference chains for whole-source proof, never secrets or visible token assignments', () => {
    const head='export function resolveDocumentPath() { return 7; }';
    const safe='const token = fileName(ctx.rows[0]?.path ?? ctx.fallback);';
    expect(isSafeDefinitionExcerpt(head+'\n'+safe,head)).toBe(true);
    expect(isSafeDefinitionExcerpt(head+'\n'+safe,safe)).toBe(false);
    for(const rhs of ['input ?? "fictionalPrivateLiteral"',
      'input ?? lookup("fictionalPrivateLiteral")', 'input ?? (base + suffix)', 'input || ctx.fallback',
      'input ?? mapping[`fictionalPrivateLiteral`]', 'input ?? 123456789']) {
      expect(isSafeDefinitionExcerpt(head+'\nconst token = fileName('+rhs+');',head)).toBe(false);
    }
  });

  it('only emits narrowly verified numerical rate defaults, never generic secrets or unverified source', () => {
    const make = (name: string, rhs: string, body = 'return input / '+name+';') =>
      'export function measure(input: number, '+name+' = '+rhs+'): number { '+body+' }';
    for(const metric of ['bytesPerToken','unitsPerToken']) {
      const safe=make(metric,'BUDGET_DEFAULTS.'+metric);
      expect(isSafeDefinitionExcerpt(safe,safe)).toBe(true);
      for(const bad of [make(metric,'BUDGET_DEFAULTS.'+metric,'return 0;'),
        make(metric,'BUDGET_DEFAULTS.otherValue'),make(metric,'BUDGET_DEFAULTS.'+metric+'()'),
        make(metric,'BUDGET_DEFAULTS["'+metric+'"]'),make(metric,'ctx.'+metric),make(metric,'"fictionalPrivateLiteral"'),
        make(metric,'BUDGET_DEFAULTS.'+metric+' + "fictionalPrivateLiteral"'),
        make(metric,'BUDGET_DEFAULTS.'+metric+' ?? "fictionalPrivateLiteral"')])
        expect(isSafeDefinitionExcerpt(bad,bad)).toBe(false);
      expect(isSafeDefinitionExcerpt(safe+'\nconst password = "fictionalPrivateLiteral";',safe)).toBe(false);
    }
    for (const name of ['token','authToken','password','clientSecret']) {
      const unsafe=make(name,'BUDGET_DEFAULTS.'+name);
      expect(isSafeDefinitionExcerpt(unsafe,unsafe)).toBe(false);
    }
  });
});

describe('behavioral evidence privacy in large source files',()=>{
  const head='export function chooseFile() { return 1; }';
  const src=(receiver='message',callback='x => /[A-Z]/.test(x) || x.length >= 8') =>
    head+'\nfunction classify(message: string, custom: Record<string, unknown>) {\n'+
    ' const extractedWords = '+receiver+';\n const identifierLikeToken = extractedWords\n .split(/\\W/).map(x => x.trim()).filter(Boolean).some('+callback+');\n return identifierLikeToken;\n}';
  it('proves only the unrelated source, never the detected value in the output',()=>{
    const body=src();
    expect(isSafeDefinitionExcerpt(body,head)).toBe(true);
    expect(isSafeDefinitionExcerpt(body,body.slice(body.indexOf('const identifierLikeToken')))).toBe(false);
  });
  it('refuses untyped/custom receivers, literal/call/secret-bearing predicates, visible secrets, and plain token assignments',()=>{
    for(const input of [src('custom'),src('"UnverifiedFictionalPayload"'),src('message','x => userMethod(x)'),
      src('message','x => x === "sensitive"'),src('message','x => { const password="privateArgument42"; return x; }'),
      src().replace('identifierLikeToken =','token ='),src()+'\nconst password = "FictionalPassword42";',
      src()+'\nconst hidden="ghp_'+'X'.repeat(36)+'";'])expect(isSafeDefinitionExcerpt(input,head)).toBe(false);
  });
});
