// Local evidence selection only; never influences the order or identity of
// retrieved files. Output ranges are 1-based and include both endpoints.
export interface RelatedSnippet { lines: string; content: string }
export type Range = [number, number];

const STOP = new Set(('a an and are as at be by can code could do does file find for from function how in into is it its method of on or should show source that the their then there these this to use using what when where which with would').split(' '));

function words(s: string): Set<string> {
  const raw = s.match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? [];
  return new Set(raw.flatMap(w => [w, ...w.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[_\s]+/)]).map(w=>w.toLowerCase()));
}

export function queryEvidenceTerms(query: string): string[] {
  return [...words(query.slice(0, 1000))].filter(w => w.length >= 3 && !STOP.has(w)).slice(0, 20);
}

const overlaps = (a: Range, b: Range) => a[0] <= b[1] && b[0] <= a[1];

export function selectRelatedSnippets(
  source: readonly string[], terms: readonly string[], occupied: readonly Range[], budget: number
): RelatedSnippet[] {
  // Avoid unbounded tokenization of generated/giant lines; keep all output
  // as exact, whole lines from the already-authorized file.
  if (!terms.length || source.length > 6000 || budget < 80) return [];
  const frequency = terms.map(()=>0);
  const masks = source.map(line => {
    if (line.length > 1000 || /^\s*(?:$|\/\/|\/\*|\*|#)/.test(line)) return 0;
    const tokens = words(line);
    let mask = 0;
    for (let t=0; t<terms.length; t++) if (tokens.has(terms[t])) {
      mask |= 1<<t;
      frequency[t]++;
    }
    return mask;
  });
  // Common in-file terms are weaker evidence than a rare API name. Ignore
  // single common matches altogether. No repository-specific vocabulary.
  const weights = frequency.map(n => Math.log((source.length+1)/(n+1)));
  const score = (mask: number, represented: number) => {
    let value = 0, count = 0;
    for (let t=0;t<terms.length;t++) if ((1<<t)&mask) {
      value += weights[t] * (((1<<t)&represented) ? 0.18 : 1);
      count++;
    }
    return {value,count};
  };
  const seeds = masks.map((mask,i)=>({i, value:score(mask,0).value}))
    .filter(v=>v.value>0).sort((a,b)=>b.value-a.value||a.i-b.i).slice(0,128);
  const ranges = [...occupied];
  const out: RelatedSnippet[] = [];
  let represented = 0;
  for (let pass=0; pass<2 && budget>=80; pass++) {
    let best: {bounds: Range; value: number; mask: number; text: string} | undefined;
    for (const {i} of seeds) {
      if (ranges.some(r=>r[0]<=i+1 && i+1<=r[1])) continue;
      // Center one window on executable evidence, not its documentation.
      let lo = i, hi = i;
      const cap = Math.min(budget, 1200);
      let used = Buffer.byteLength(source[i]);
      if (used > cap) continue;
      let left = true, right = true;
      for (let d=1; d<=12; d++) {
        if (right && hi+1 < source.length && !ranges.some(r=>r[0]===hi+2) &&
            used+1+Buffer.byteLength(source[hi+1])<=cap) used += 1+Buffer.byteLength(source[++hi]);
        else right = false;
        if (left && d<=8 && lo>0 && !ranges.some(r=>r[1]===lo) &&
            used+1+Buffer.byteLength(source[lo-1])<=cap) used += 1+Buffer.byteLength(source[--lo]);
        else left = false;
      }
      const bounds: Range = [lo+1, hi+1];
      if (ranges.some(r=>overlaps(r,bounds))) continue;
      let mask=0;
      for(let j=lo;j<=hi;j++) mask |= masks[j];
      const evidence=score(mask,represented), center=score(masks[i],represented);
      const newMask=mask & ~represented;
      if (!newMask || (evidence.count < 2 && !terms.some((w,t)=>Boolean((1<<t)&newMask) && w.length >= 6 && frequency[t]<=3))) continue;
      const value=evidence.value + center.value*0.45;
      if (!best || value>best.value) best={bounds,value,mask,text:source.slice(lo,hi+1).join('\n')};
    }
    if (!best) break;
    out.push({lines:best.bounds.join('-'),content:best.text});
    represented |= best.mask;
    ranges.push(best.bounds);
    budget -= Buffer.byteLength(best.text);
  }
  return out;
}

