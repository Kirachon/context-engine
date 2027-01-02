#!/usr/bin/env python3
"""Exercise the actual frozen v0.3 adapter and new CLI against fictional local code."""
import copy, hashlib, json, os, pathlib, subprocess, sys, tempfile

HERE=pathlib.Path(__file__).resolve().parent
GATE=HERE/'review_gate.py'
ADAPTER=HERE.parent/'adapter/v0.3/session.py'
ENGINE=HERE.parents[2]
def run(evidence=None):
    tests=[];sha=lambda b:hashlib.sha256(b).hexdigest()
    def ok(name,c):
        assert c,name;tests.append(name)
    with tempfile.TemporaryDirectory(prefix='ce-review-gate-synthetic-') as tmp:
        root=pathlib.Path(tmp);w=root/'workspace';w.mkdir();h=root/'home';h.mkdir()
        f=w/'latch.ts'
        f.write_text('export function dawnLatch() {\n  return 17;\n}\nexport function openDoor() {\n  return dawnLatch();\n}\n',encoding='utf-8')
        q='What does dawnLatch return and which function calls it?'
        qf=root/'question.txt';qf.write_text(q,encoding='utf-8')
        commands=[{'op':'begin','question':q,'facts':{'f1':'return value','f2':'caller'}},
                  {'op':'read','fact':'f1','path':'latch.ts','start':1,'end':6},
                  {'op':'final','facts':{'f1':{'status':'supported','claim':'dawnLatch returns 17.','cites':[{'rid':'r1','start':1,'end':3}]},'f2':{'status':'supported','claim':'openDoor calls dawnLatch.','cites':[{'rid':'r1','start':4,'end':6}]}}}]
        env={**os.environ,'HOME':str(h),'CE_PROTECTED_PATHS':'[]'}
        proc=subprocess.run([sys.executable,'-B',str(ADAPTER),'--root',str(ENGINE),'--workspace',str(w),'--index'],
          input=''.join(json.dumps(c)+'\n' for c in commands),text=True,capture_output=True,env=env,timeout=120,check=True)
        lines=proc.stdout.splitlines();rows=[json.loads(x) for x in lines]
        ok('actual frozen adapter source-read/final succeeded',len(rows)==3 and all(r['ok'] for r in rows))
        receipt_raw=(lines[-1]+'\n').encode();rfile=root/'final.json';rfile.write_bytes(receipt_raw);receipt=json.loads(receipt_raw)
        answer0=copy.deepcopy(receipt)
        def put(name,o):
            p=root/name;p.write_text(json.dumps(o,ensure_ascii=False,indent=2)+'\n',encoding='utf-8');return p
        def invoke(op,r=rfile,v=None,prev=None,prevv=None,question=qf):
            c=[sys.executable,'-B',str(GATE),op,'--question-file',str(question),'--receipt',str(r)]
            if v:c.extend(['--review',str(v)])
            if prev:c.extend(['--previous-receipt',str(prev)])
            if prevv:c.extend(['--previous-review',str(prevv)])
            z=subprocess.run(c,text=True,capture_output=True,timeout=20)
            return z.returncode,json.loads(z.stdout)
        def prepare(r=rfile,question=qf):
            c,x=invoke('prepare',r,question=question);assert c==0,x;return x
        req=prepare()
        ok('review request binds actual raw adapter bytes',req['receipt_sha256']==sha(receipt_raw) and req['question']==q)
        def review(req,coverage='complete'):
            return {'schema':req['schema'],'receipt_sha256':req['receipt_sha256'],'question_sha256':req['question_sha256'],'request_sha256':req['request_sha256'],'reviewer_id':'synthetic-fixture-only','coverage':coverage,'coverage_reason':'Reviewed both fictional assertions against exact ranges.','missing_facts':[],'facts':[{'fact_id':f['fact_id'],'assertions':[{'start':0,'end':len(f['claim']),'verdict':'supported' if f['citations'] else 'insufficient','citations':[c['id'] for c in f['citations']],'reason':'Exact synthetic range establishes the statement.'}]} for f in req['facts']]}
        v=review(req);vfile=put('review.json',v)
        rc,out=invoke('evaluate',v=vfile)
        approved_out=out
        ok('complete supported exact receipt approved (synthetic reviewer only)',rc==0 and out['approved'] and not out['semantic_certification'] and out['review_sha256']==sha(vfile.read_bytes()))
        rc,out=invoke('evaluate')
        ok('missing independent review abstains',rc==3 and not out['approved'] and out['blockers']==['missing_independent_review'])
        def negative(name,change,expected='invalid',r=rfile,base=v):
            o=copy.deepcopy(base);change(o);p=put('test-review.json',o);rc,z=invoke('evaluate',r,v=p)
            ok(name,not z['approved'] and z['decision']==expected and rc=={'invalid':2,'abstain':3}[expected])
        for tag,val in [('contradicted','contradicted'),('insufficient','insufficient'),('irrelevant','irrelevant'),('ambiguous','ambiguous')]:
            negative('reviewer '+tag+' abstains',lambda x,val=val:x['facts'][0]['assertions'][0].update(verdict=val),'abstain')
        negative('incomplete original question abstains',lambda x:x.update(coverage='incomplete',missing_facts=['A question element remains unknown.']),'abstain')
        negative('uncertain review coverage abstains',lambda x:x.update(coverage='uncertain'),'abstain')
        negative('coverage inconsistency rejected',lambda x:x.update(missing_facts=['missing']))
        negative('wrong raw receipt SHA rejected',lambda x:x.update(receipt_sha256='0'*64))
        negative('wrong original question SHA rejected',lambda x:x.update(question_sha256='0'*64))
        negative('wrong prepared request SHA rejected',lambda x:x.update(request_sha256='0'*64))
        negative('duplicate fact reviewer entry rejected',lambda x:x['facts'].__setitem__(1,copy.deepcopy(x['facts'][0])))
        negative('missing fact review rejected',lambda x:x['facts'].pop())
        negative('unknown fact review rejected',lambda x:x['facts'][1].update(fact_id='unknown'))
        negative('new factual claim field refused',lambda x:x['facts'][0]['assertions'][0].update(claim='Extra invented statement'))
        negative('new arbitrary line range field refused',lambda x:x['facts'][0]['assertions'][0].update(path='outside.ts',line=9))
        negative('unsupported citation id refused',lambda x:x['facts'][0]['assertions'][0].update(citations=['not-in-receipt']))
        negative('cross-fact citation ID refused',lambda x:x['facts'][0]['assertions'][0].update(citations=['f2.c1']))
        negative('supported claim without receipt citation refused',lambda x:x['facts'][0]['assertions'][0].update(citations=[]))
        negative('duplicate reviewer citation refused',lambda x:x['facts'][0]['assertions'][0].update(citations=['f1.c1','f1.c1']))
        negative('claim offset outside range refused',lambda x:x['facts'][0]['assertions'][0].update(end=999))
        negative('unreviewed suffix refused',lambda x:x['facts'][0]['assertions'][0].update(end=5))
        negative('unreviewed prefix refused',lambda x:x['facts'][0]['assertions'][0].update(start=1))
        negative('duplicate/overlapping assertion refused',lambda x:x['facts'][0]['assertions'].append(copy.deepcopy(x['facts'][0]['assertions'][0])))
        negative('unknown verdict rejected',lambda x:x['facts'][0]['assertions'][0].update(verdict='probably'))
        fdup=root/'duplicate.json';fdup.write_text(vfile.read_text().replace('"schema":', '"schema":"duplicate","schema":',1))
        rc,z=invoke('evaluate',v=fdup);ok('duplicate JSON object keys rejected',rc==2 and not z['approved'] and z['blockers']==['duplicate_json_key'])
        def altered(name,change):
            o=copy.deepcopy(receipt);change(o);p=put('tampered-receipt.json',o);rc,z=invoke('prepare',r=p)
            ok(name,rc==2 and not z['approved'])
        altered('tampered citation source hash fails',lambda x:x['facts']['f1']['cites'][0].update(text='fake\nline\nfake'))
        altered('incorrect quoted range line count fails',lambda x:x['facts']['f1']['cites'][0].update(end=12))
        altered('unknown source file map entry fails',lambda x:x['facts']['f1']['cites'][0].update(path='unknown.ts'))
        altered('read id outside actual successful read calls fails',lambda x:x['facts']['f1']['cites'][0].update(rid='r99'))
        altered('duplicate source range fails',lambda x:x['facts']['f1']['cites'].append(copy.deepcopy(x['facts']['f1']['cites'][0])))
        altered('duplicate receipt claim fails',lambda x:x['facts']['f2'].update(claim=x['facts']['f1']['claim']))
        altered('failed/nonfinal adapter receipt rejected',lambda x:x.update(ok=False))
        altered('generation invalid refused',lambda x:x.update(generation='not-pinned'))
        altered('evidence budget invalid refused',lambda x:x.update(evidence_calls=15))
        altered('same path conflicting overlapping bytes fail',lambda x:x['facts']['f2']['cites'][0].update(start=1,end=3))
        otherq=root/'different.txt';otherq.write_text('Wrong question.')
        rc,z=invoke('prepare',question=otherq);ok('receipt question must be exact original',rc==2 and 'original_question_mismatch' in z['blockers'])
        changed=root/'format-only.json';changed.write_bytes(receipt_raw+b' ')
        rc,z=invoke('evaluate',r=changed,v=vfile);ok('byte-level receipt tamper invalidates old review',rc==2 and 'review_binding_mismatch' in z['blockers'])
        # Valid revised receipt representing investigator's earlier wrong statement.
        before=copy.deepcopy(receipt);before['facts']['f1']['claim']='dawnLatch returns 71.'
        bfile=put('before-receipt.json',before);br=prepare(bfile);bv=review(br);bv['facts'][0]['assertions'][0].update(verdict='contradicted',reason='Exact source says 17, not 71.')
        bvr=put('before-review.json',bv)
        rc,z=invoke('resubmit',r=rfile,v=vfile,prev=bfile,prevv=bvr)
        chain_out=z
        ok('resubmission preserves separate abstain and approval with distinct digests',rc==0 and z['approved'] and z['before']['decision']=='abstain' and z['after']['decision']=='approved' and z['before']['receipt_sha256']!=z['after']['receipt_sha256'])
        rc,z=invoke('resubmit',r=rfile,v=vfile,prev=rfile,prevv=vfile)
        ok('unchanged receipt cannot be disguised as resubmission',rc==2 and not z['approved'])
        rc,z=invoke('resubmit',r=rfile,v=vfile,prev=bfile)
        ok('missing pre-review cannot approve a resubmission',rc==3 and not z['approved'])
        newfmt=prepare(changed);newfmtv=put('format-review.json',review(newfmt))
        rc,z=invoke('resubmit',r=changed,v=newfmtv,prev=rfile,prevv=vfile)
        ok('format-only revised bytes with newly bound review are not a substantive revision',rc==2 and not z['approved'])
        drift=copy.deepcopy(receipt);drift['generation']='1'*64;drift['facts']['f1']['claim']='The dawnLatch function returns 17.'
        df=put('drift.json',drift);dr=prepare(df);dv=put('drift-review.json',review(dr))
        rc,z=invoke('resubmit',r=df,v=dv,prev=rfile,prevv=vfile)
        ok('generation drift cannot form a like-for-like resubmission chain',rc==2 and 'resubmission_generation_changed' in z['blockers'])
        # Even a self-consistent hash cannot cover a missing fact in investigator receipt.
        missing=copy.deepcopy(receipt);missing['facts']['f2'].update(status='open',claim='Caller not established.',cites=[])
        mf=put('missing-fact.json',missing);mr=prepare(mf);mv=review(mr,'incomplete');mv['missing_facts']=['Caller'];mvp=put('missing-review.json',mv)
        rc,z=invoke('evaluate',r=mf,v=mvp);ok('unresolved investigator fact abstains',rc==3 and 'f2:investigator_unresolved' in z['blockers'])
        # Add a genuinely different range, then ensure an unused citation cannot be hidden.
        extra=copy.deepcopy(receipt);extra['facts']['f1']['cites'].append(copy.deepcopy(extra['facts']['f2']['cites'][0]))
        ef=put('extra-cite.json',extra);er=prepare(ef);ev=review(er);ev['facts'][0]['assertions'][0]['citations']=['f1.c1'];ep=put('extra-review.json',ev)
        rc,z=invoke('evaluate',r=ef,v=ep);ok('unused evidence forces abstention instead of silent pruning',rc==3 and 'f1:unused_receipt_citation' in z['blockers'])
        # Exactly partition multiple assertions, scrutinizing each.
        comp=copy.deepcopy(receipt);comp['facts']['f1']['claim']='Returns 17. Defined as a function.'
        cf=put('compound.json',comp);cr=prepare(cf);cv=review(cr);a=cv['facts'][0]['assertions'][0];a['end']=11;cv['facts'][0]['assertions'].append({**a,'start':11,'end':len(comp['facts']['f1']['claim'])})
        cp=put('compound-review.json',cv);rc,z=invoke('evaluate',r=cf,v=cp);ok('exact compound claim partition supported',rc==0 and z['approved'])
        # No changes to original receipt or supplied independent review.
        ok('original raw receipt untouched across gate runs',rfile.read_bytes()==receipt_raw and json.loads(rfile.read_bytes())==answer0)
        ok('independent verdict untouched across gate runs',json.loads(vfile.read_bytes())==v)
        report={'synthetic_only':True,'actual_adapter_cli':True,'checks':tests,'passed':len(tests),'fixture_receipt_sha256':sha(receipt_raw)}
        if evidence:
            evidence.mkdir(parents=True,exist_ok=False)
            for name,contents in {'question.txt':q.encode(),'after-receipt.json':receipt_raw,'after-review.json':vfile.read_bytes(),'before-receipt.json':bfile.read_bytes(),'before-review.json':bvr.read_bytes()}.items():
                (evidence/name).write_bytes(contents)
            for name,o in {'after-review-request.json':req,'before-review-request.json':br,'approved-gate.json':approved_out,'resubmission-gate.json':chain_out,'smoke-receipt.json':report}.items():
                (evidence/name).write_text(json.dumps(o,ensure_ascii=False,indent=2)+'\n')
        return report
if __name__=='__main__':
    import argparse
    p=argparse.ArgumentParser();p.add_argument('--synthetic-evidence-dir',type=pathlib.Path)
    print(json.dumps(run(p.parse_args().synthetic_evidence_dir),indent=2))
