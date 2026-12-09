const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { score } = require('./score.cjs');
const [outArg, mainArg, candArg, flaskArg, zodArg, expressArg] = process.argv.slice(2);
const out = path.resolve(outArg), roots = { main: path.resolve(mainArg), candidate: path.resolve(candArg) };
const cases = [
  ['public_express', path.resolve(expressArg), 'cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4'],
  ['public_flask', path.resolve(flaskArg), '2c1b30d0503cfb064f1cb252e6614a06915a362a'],
  ['public_zod', path.resolve(zodArg), '4063e802d539d04182fc3e66a543ae6d1ba5658e'],
];
const fixturePath = path.resolve(__dirname, 'fixture-opt.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
fs.mkdirSync(out, {recursive:true});
const env = {...process.env, CONTEXT_ENGINE_OFFLINE_ONLY:'1', CE_RETRIEVAL_PROVIDER:'local_native',
  CE_INDEX_STATE_STORE:'true', CE_RETRIEVAL_SQLITE_FTS5_V1:'true',
  CE_RETRIEVAL_CROSS_ENCODER_RERANK_V1:'false', CE_FEATURE_KILL_SWITCHES:''};
function measure(cwd, ws, args, name, overrides = {}) {
  const run = spawnSync(process.execPath, ['--import','tsx','scripts/.bench-opt.ts','--workspace',ws,'--json',...args],
    {cwd, env:{...env,...overrides}, encoding:'utf8', maxBuffer:32*1024*1024});
  fs.writeFileSync(path.join(out,name+'.log'),run.stderr ?? '');
  fs.writeFileSync(path.join(out,name+'.json'),run.stdout ?? '');
  if (run.status !== 0) throw new Error(name+': '+(run.error ?? run.stderr?.slice(-4000)));
  return JSON.parse(run.stdout);
}
function prep(src, pin, ws) {
  const git = args=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  if (git(['-C',src,'rev-parse','HEAD'])!==pin) throw new Error('Corpus pin mismatch: '+src);
  git(['clone','--no-checkout','--local',src,ws]);
  git(['-C',ws,'config','core.autocrlf','false']);
  git(['-C',ws,'checkout','--detach',pin]);
}
function dbCheck(ws, id) {
  const db = new DatabaseSync(path.join(ws,'.context-engine-lexical-index.sqlite'),{readOnly:true});
  try {
    const n = db.prepare('SELECT COUNT(*) AS n FROM lexical_fts').get().n;
    if (!n) throw new Error('Empty FTS index');
    const stmt = db.prepare('SELECT 1 AS ok FROM lexical_fts WHERE path=? LIMIT 1');
    const relevant = [...new Set(fixture.holdout.datasets[id].cases.flatMap(c=>c.judgments.map(j=>j.path)))];
    const indexedPaths = new Set(db.prepare('SELECT DISTINCT path FROM lexical_fts').all().map(r=>r.path.replace(/\\/g,'/')));
    const absent = relevant.filter(p=>!stmt.get(p) && !indexedPaths.has(p));
    if (absent.length) throw new Error('Unindexed judged paths: '+absent.join(', '));
    return n;
  } finally { db.close(); }
}
for (const round of [1,2]) for (const [id, src, pin] of cases) {
  if (process.env.CE_BENCH_DATASET && id!==process.env.CE_BENCH_DATASET) continue;
  const conditionOrder = round===1 ? ['cold','warm'] : ['warm','cold'];
  const observations={};
  for (const arm of (round===1 ? ['main','candidate'] : ['candidate','main'])) {
    const key = round+'-'+id+'-'+arm, ws = path.join(out,'ws-'+key);
    prep(src,pin,ws);
    const idx=measure(roots[arm],ws,['--mode','index'],key+'-index');
    const buildFts = spawnSync(process.execPath, ['--import','tsx','--input-type=module','-e',
      'import { createWorkspaceLexicalSearchIndex } from "./src/internal/retrieval/sqliteLexicalIndex.ts"; const workspacePath=process.argv[1]; const index=createWorkspaceLexicalSearchIndex({workspacePath}); await index.refresh(); console.log(JSON.stringify(index.getSnapshot()));',
      ws], {cwd: roots[arm], env, encoding:'utf8'});
    fs.writeFileSync(path.join(out,key+'-fts.log'), (buildFts.stdout??'')+'\n'+(buildFts.stderr??''));
    if (buildFts.status !== 0) throw new Error(key+': FTS preflight failed: '+(buildFts.error??buildFts.stderr));
    const chunks=dbCheck(ws,id);
    const params=['--mode','retrieve','--fixture-pack',fixturePath,'--dataset-id',id,'--retrieve-mode','fast','--topk','10',
      '--iterations',String(fixture.holdout.datasets[id].cases.length * (process.platform === 'win32' ? 2 : 1)),'--record-ranked-paths','--record-ranked-ranges'];
    observations[arm]={index_ms:idx.payload.elapsed_ms, chunks};
    for (const condition of conditionOrder) {
      observations[arm][condition]=measure(roots[arm],ws,[...params,...(condition==='cold'?['--cold','--bypass-cache']:[])],key+'-'+condition,{
        CE_RETRIEVAL_SQLITE_RANKING_V1: arm === 'candidate' ? 'true' : 'false',
        CE_BENCH_ANCHORS: id === 'public_express' ? JSON.stringify(fixture.holdout.datasets[id].cases.map(c=>c.anchors)) : ''
      });
    }
    console.log(JSON.stringify({key,index_ms:idx.payload.elapsed_ms,chunks}));
  }
  const rows={round,dataset:id,index:{},scores:{}};
  for (const arm of Object.keys(observations)) rows.index[arm]={index_ms:observations[arm].index_ms,chunks:observations[arm].chunks};
  for (const cond of conditionOrder) {
    if (observations.main[cond].payload.requested_max_output_chars!==20000 || observations.candidate[cond].payload.requested_max_output_chars!==20000) throw new Error('Unexpected output budget');
    rows.scores[cond]=score(fixture,id,observations.main[cond],observations.candidate[cond]);
    if (id==='public_express') {
      rows.scores[cond].anchors={};
      for (const arm of ['main','candidate']) {
        const all=observations[arm][cond].payload.anchor_samples;
        if (!all.length || all.length !== observations[arm][cond].payload.iterations || all.some(a=>a.length!==2)) throw new Error('Missing anchor observations');
        rows.scores[cond].anchors[arm]=all.map((gate,index)=>({id:fixture.holdout.datasets[id].cases[index%12].id,gate}));
      }
      for (const arm of ['main','candidate']) {
        const rowsForArm=rows.scores[cond].anchors[arm];
        console.log(JSON.stringify({round,id,cond,arm,all:rowsForArm.filter(r=>r.gate.every(Boolean)).map(r=>r.id),partial:rowsForArm.filter(r=>r.gate.some(Boolean)&&!r.gate.every(Boolean)).map(r=>r.id)}));
      }
    }
  }
  fs.writeFileSync(path.join(out,round+'-'+id+'-summary.json'),JSON.stringify(rows,null,2));
  console.log(JSON.stringify({id,round,metrics:Object.fromEntries(conditionOrder.map(k=>[k,{main:rows.scores[k].main,candidate:rows.scores[k].candidate}]))}));
}

