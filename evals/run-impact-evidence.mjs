// Offline, deterministic DIRECT-evidence fixture. No embeddings, external model or user files.
// From a checkout with npm ci completed:
//   node --import tsx evals/run-impact-evidence.mjs [other-local-checkout]
// Pass a local baseline checkout to measure it against the exact same fixture.
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
process.env.CONTEXT_ENGINE_OFFLINE_ONLY = '1';
process.env.CE_AUTO_INDEX_ON_STARTUP = 'false';
const checkout = path.resolve(process.argv[2] ?? '.');
const source = relative => import(pathToFileURL(path.join(checkout, 'src', relative)).href);
const { FEATURE_FLAGS } = await source('config/features.ts');
FEATURE_FLAGS.index_state_store = true;
const { ContextServiceClient } = await source('mcp/serviceClient.ts');
const { handleImpactAnalysis } = await source('mcp/tools/impactAnalysis.ts');
const root = await mkdtemp(path.join(tmpdir(), 'ce-impact-evidence-'));
try {
  async function write(file, text) {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, text);
  }
  const cases = [];
  for (let i = 0; i < 12; i++) {
    const symbol = 'fixtureInvoiceRule' + i;
    const sourcePath = 'src/rules/rule' + i;
    await write(sourcePath + '.ts', 'export function ' + symbol + '() { return ' + i + '; }\n');
    for (let j = 0; j < 8; j++) {
      await write('src/team' + j + '/flow' + i + '.ts',
        'import { ' + symbol + ' } from "../rules/rule' + i + '";\nexport function flow' + i + '() {\n  return ' + symbol + '();\n}\n');
    }
    const test = i % 3 === 0 ? null : 'tests/scenario-' + i + '.test.ts';
    if (test) await write(test, 'import { ' + symbol + ' } from "../rules/rule' + i + '";\nexport function scenario' + i + '() {\n  return ' + symbol + '();\n}\n');
    cases.push({ symbol, test });
  }
  const client = new ContextServiceClient(root);
  const index = await client.indexWorkspace();
  if (index.errors.length) throw Error('Synthetic index failed: ' + index.errors.length);
  const elapsed = [], counts = {
    cases: cases.length, positives: cases.filter(c => c.test).length, positivesFound: 0,
    negatives: cases.filter(c => !c.test).length, correctlyEmpty: 0, candidatePaths: 0,
    nonExistentPaths: 0, supplementalLookups: 0,
  };
  for (const {symbol,test} of cases) {
    const start = performance.now();
    const r = (await handleImpactAnalysis({symbol, top_k:1},client)).structuredContent;
    elapsed.push(performance.now()-start);
    const candidates = r.test_candidates.map(c => c.path);
    if (test && candidates.includes(test)) counts.positivesFound++;
    if (!test && !candidates.length) counts.correctlyEmpty++;
    if (r.metadata.test_reference_lookup === 'performed') counts.supplementalLookups++;
    for (const candidate of candidates) {
      counts.candidatePaths++;
      try { await access(path.join(root,candidate)); } catch { counts.nonExistentPaths++; }
    }
  }
  elapsed.sort((a,b)=>a-b);
  console.log(JSON.stringify({fixture:'impact-direct-v1', ...counts, medianMs:+((elapsed[5]+elapsed[6])/2).toFixed(1),
    p95Ms:+elapsed[Math.ceil(elapsed.length*.95)-1].toFixed(1)}));
} finally {
  await rm(root, {recursive:true,force:true});
}
