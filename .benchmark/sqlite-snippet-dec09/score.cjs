// Usage: node score-public-retrieval.cjs fixture.json public_flask main.json candidate.json
// Both inputs must be --mode retrieve --record-ranked-paths --json from one matched condition.
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const fail = msg => { throw new Error(msg); };
const pct = (values, p) => [...values].sort((a,b)=>a-b)[Math.ceil(p*values.length)-1];
const pathOf = p => {
  if (typeof p !== 'string') fail('Result path must be a string');
  const q = p.replace(/\\/g,'/').replace(/^\.\//,'');
  if (!q || /^(?:\/|[a-z]:)/i.test(q) || q.split('/').includes('..')) fail('Expected a repository-relative result path: '+p);
  return q;
};
function score(fixture, id, baseline, candidate) {
  const cases = fixture.holdout.datasets[id]?.cases;
  if (!cases?.length) fail('Unknown or empty dataset: '+id);
  const hash = createHash('sha256').update(JSON.stringify(cases.map(c=>c.query.trim().replace(/\s+/g,' ').toLowerCase()))).digest('hex');
  const get = (report, label) => {
    const p = report.payload;
    if (report.meta?.dataset_id !== id || report.meta?.dataset_hash !== hash || p?.mode !== 'retrieve' || p.query_count !== cases.length) fail(label+': dataset or mode mismatch');
    const rows = p.ranked_path_samples;
    if (!rows?.length || rows.length !== p.iterations || rows.length % cases.length) fail(label+': missing rows or incomplete query cycles');
    return rows.map((r,i) => {
      if (r.query_index !== i % cases.length || !Array.isArray(r.paths) || !Number.isFinite(r.elapsed_ms) || r.elapsed_ms < 0) fail(label+': invalid sample '+i);
      const relevant = new Set(cases[r.query_index].judgments.map(j=>pathOf(j.path)));
      const ranked = [...new Set(r.paths.map(pathOf))];
      const first = ranked.findIndex(p=>relevant.has(p));
      const found = ranked.slice(0,10).filter(p=>relevant.has(p));
      return {i:r.query_index, elapsed:r.elapsed_ms, hit5:Number(first>=0&&first<5), recall10:found.length/relevant.size, rr10:first>=0&&first<10?1/(first+1):0, found};
    });
  };
  const a=get(baseline,'main'), b=get(candidate,'candidate');
  for(const k of ['topK','retrieve_mode','cold','bypass_cache','iterations']) if (baseline.payload[k] !== candidate.payload[k]) fail('Unmatched condition: '+k);
  const sum = rows => {
    const mean = k=>rows.reduce((n,r)=>n+r[k],0)/rows.length;
    return {samples:rows.length, hit_at_5:mean('hit5'), recall_at_10:mean('recall10'), mrr_at_10:mean('rr10'), p50_ms:pct(rows.map(r=>r.elapsed),.5), p95_ms:pct(rows.map(r=>r.elapsed),.95)};
  };
  const perCase=cases.map((c,i)=>{
    const ar=a.filter(r=>r.i===i), br=b.filter(r=>r.i===i);
    const files = new Map();
    for(let j=0;j<ar.length;j++){
      for(const p of ar[j].found) if(!br[j].found.includes(p)){
        const count=files.get(p)||{lost:0,gained:0};
        count.lost++;files.set(p,count);
      }
      for(const p of br[j].found) if(!ar[j].found.includes(p)){
        const count=files.get(p)||{lost:0,gained:0};
        count.gained++;files.set(p,count);
      }
    }
    return {id:c.id,family:c.family,main:sum(ar),candidate:sum(br),changes:[...files].map(([path,counts])=>({path,...counts}))};
  });
  const families={};
  for(const f of new Set(cases.map(c=>c.family||'unclassified'))){
    const keep=r=>(cases[r.i].family||'unclassified')===f;
    families[f]={main:sum(a.filter(keep)),candidate:sum(b.filter(keep))};
  }
  return {dataset:id,main:sum(a),candidate:sum(b),families,perCase};
}
if (require.main === module) {
  const [f,id,a,b] = process.argv.slice(2);
  if(!b) fail('Usage: node score-public-retrieval.cjs fixture.json DATASET main.json candidate.json');
  console.log(JSON.stringify(score(read(f),id,read(a),read(b)),null,2));
}
module.exports={score};

