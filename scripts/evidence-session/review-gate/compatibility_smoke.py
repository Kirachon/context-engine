#!/usr/bin/env python3
"""Mechanical compatibility only, for an explicitly authorized prior nested JSONL.
Does not grade claims, reveal question/source text, or open any oracle.
The byte identity is the embedded receipt as preserved, not original stdout.
"""
import argparse,hashlib,json,pathlib,subprocess,sys,tempfile
GATE=pathlib.Path(__file__).resolve().parent/'review_gate.py'
def embedded(line):
    raw=line.decode('utf-8');d=json.JSONDecoder();i=0
    def ws(i):
        while i<len(raw) and raw[i] in ' \t\r\n':i+=1
        return i
    i=ws(i);assert raw[i]=='{';i+=1;seen=set();answer=None
    while True:
        i=ws(i);key,j=d.raw_decode(raw,i);assert isinstance(key,str) and key not in seen;seen.add(key)
        i=ws(j);assert raw[i]==':'
        i=ws(i+1);obj,j=d.raw_decode(raw,i)
        if key=='receipt':
            assert isinstance(obj,dict);answer=raw[i:j].encode('utf-8')
        i=ws(j)
        if raw[i]=='}':break
        assert raw[i]==',';i+=1
    assert answer is not None
    return answer
def run(path,limit):
    rows=[];sha=lambda b:hashlib.sha256(b).hexdigest()
    with open(path,'rb') as src,tempfile.TemporaryDirectory(prefix='ce-review-prior-compat-') as tmp:
        w=pathlib.Path(tmp)
        for n in range(limit):
            line=src.readline()
            assert line,'missing prior receipt'
            raw=embedded(line);r=json.loads(raw)
            q=w/'question.txt';f=w/'receipt.json';q.write_bytes(r['question'].encode('utf-8'));f.write_bytes(raw)
            proc=subprocess.run([sys.executable,'-B',str(GATE),'prepare','--question-file',str(q),'--receipt',str(f)],text=True,capture_output=True,timeout=20)
            out=json.loads(proc.stdout)
            if proc.returncode!=0:
                rows.append({'record':n+1,'passed':False,'blockers':out.get('blockers',[])})
                continue
            cites=[c for v in out['facts'] for c in v['citations']]
            parity=all(c['sha256']==sha(c['text'].encode('utf-8')) for c in cites)
            bound=out['receipt_sha256']==sha(raw) and out['question_sha256']==sha(q.read_bytes())
            reads=sum(x['op']=='get_file' and x.get('ok') is True for x in r['calls'])
            read_ids=all(1<=int(c['rid'][1:])<=reads for c in cites)
            rows.append({'record':n+1,'passed':bool(parity and bound and read_ids),'embedded_receipt_sha256':sha(raw),'question_sha256':sha(q.read_bytes()),'receipt_sha_parity':bound,'all_citation_sha_parity':parity,'successful_read_ids_in_bounds':read_ids,'citation_count':len(cites),'successful_reads':reads})
    return {'mechanical_compatibility_only':True,'semantic_review_performed':False,'raw_byte_identity':'embedded exact JSON object from preserved record; original adapter transport bytes not asserted','records':rows,'passed':sum(x['passed'] for x in rows)}
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('prior_jsonl');p.add_argument('--limit',type=int,choices=range(1,3),default=2);a=p.parse_args()
    r=run(a.prior_jsonl,a.limit);print(json.dumps(r,indent=2));sys.exit(0 if r['passed']==a.limit else 2)
