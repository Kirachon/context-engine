#!/usr/bin/env python3
"""Deterministic, offline gate for a native-Dot independent semantic review.

This checks receipt integrity and reviewer protocol, not semantic truth or provenance.
Only caller-supplied explicit files are read; no corpus access, mutation, or network.
"""
import argparse, hashlib, json, pathlib, re, sys

SCHEMA = 'ce-review-gate-v1'
HEX = re.compile(r'[0-9a-f]{64}')
FID = re.compile(r'[A-Za-z][A-Za-z0-9_-]{0,31}')
VERDICTS = {'supported','contradicted','insufficient','irrelevant','ambiguous'}
STATES = {'supported','partial','contradicted','open','blocked'}
FINAL_KEYS = {'ok','question','facts','generation','status_checks','evidence_calls','calls','elapsed_ms','estimated_context_tokens','file_map','semantic_verification'}
OPERATIONS = {'codebase_retrieval','symbol_search','symbol_definition','symbol_references','call_relationships','locate_indexed_template','get_file'}
MAX_FILE = 300_000

class Invalid(Exception): pass
def require(ok,code):
    if not ok: raise Invalid(code)
def digest(b):
    return hashlib.sha256(b).hexdigest()
def canonical(o):
    return json.dumps(o,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode('utf-8')
def keys(o, expected, code):
    require(isinstance(o,dict) and set(o)==set(expected),code)
def integer(v,lo,hi,code):
    require(type(v) is int and lo<=v<=hi,code)
def word(v,lim,code):
    require(isinstance(v,str) and 0<len(v.strip()) and len(v)<=lim and not any(ord(c)<32 for c in v),code)
def sha(v):
    return isinstance(v,str) and bool(HEX.fullmatch(v))
def safe_path(v):
    return isinstance(v,str) and len(v)<=450 and all(bool(re.fullmatch(r'[\w@+$.,() -]+',c)) and not c.startswith('.') and not c.endswith(('.',' ')) for c in v.split('/'))
def exact_read(path):
    with pathlib.Path(path).open('rb') as f: b=f.read(MAX_FILE+1)
    require(0<len(b)<=MAX_FILE,'input_size_invalid');return b
def json_load(b):
    def pairs(ps):
        o={}
        for k,v in ps:
            require(k not in o,'duplicate_json_key')
            o[k]=v
        return o
    def bad_constant(_): raise Invalid('nonfinite_json')
    try:return json.loads(b.decode('utf-8'),object_pairs_hook=pairs,parse_constant=bad_constant)
    except (ValueError,UnicodeError,RecursionError):raise Invalid('json_invalid')
def question_from(path):
    q=exact_read(path).decode('utf-8')
    if q.endswith('\n'):q=q[:-1]
    if q.endswith('\r'):q=q[:-1]
    word(q,500,'question_invalid')
    return q

def prepare(question, receipt_raw):
    r=json_load(receipt_raw)
    keys(r,FINAL_KEYS,'not_final_receipt')
    require(r['ok'] is True and r['semantic_verification']=='caller-assessed; spans verified','receipt_not_successful')
    require(r['question']==question,'original_question_mismatch')
    require(sha(r['generation']),'invalid_index_generation')
    integer(r['evidence_calls'],1,14,'invalid_evidence_budget')
    integer(r['status_checks'],2,100,'invalid_status_checks')
    integer(r['elapsed_ms'],0,100_000_000,'invalid_elapsed')
    integer(r['estimated_context_tokens'],0,12000,'invalid_context_budget')
    calls=r['calls'];require(isinstance(calls,list) and len(calls)==r['evidence_calls'],'invalid_call_receipts')
    for c in calls:
        require(isinstance(c,dict) and set(c) in ({'op','ms'},{'op','ms','ok'}) and c['op'] in OPERATIONS,'invalid_call_receipts')
        require('ok' not in c or c['ok'] is True,'invalid_call_receipts')
        integer(c['ms'],0,100_000_000,'invalid_call_receipts')
    require(calls[0]['op']=='codebase_retrieval' and calls[0].get('ok') is True,'invalid_initial_call')
    f=r['facts'];require(isinstance(f,dict) and 2<=len(f)<=5,'invalid_facts')
    fmap=r['file_map'];require(isinstance(fmap,dict) and len(fmap)<=20,'invalid_file_map')
    map_locs=0
    for p,locs in fmap.items():
        require(safe_path(p) and isinstance(locs,list) and len(locs)>0,'invalid_file_map')
        require(all(isinstance(x,str) and re.fullmatch(r'[1-9]\d{0,7}(-[1-9]\d{0,7})?',x) for x in locs),'invalid_file_map_locations')
        require(len(locs)==len(set(locs)),'duplicate_map_location')
        map_locs+=len(locs)
    require(map_locs<=50,'invalid_file_map_size')
    ids={};content_at={};claims=set();out=[];nt=0
    successful_reads=sum(c['op']=='get_file' and c.get('ok') is True for c in calls)
    for fid,fact in f.items():
        require(FID.fullmatch(fid) is not None,'invalid_fact_id')
        keys(fact,{'status','claim','cites'},'invalid_fact_fields')
        st=fact['status'];require(st in STATES,'invalid_fact_status')
        claim=fact['claim'];word(claim,1000,'invalid_claim')
        normalized=' '.join(claim.casefold().split())
        require(normalized not in claims,'duplicate_claim');claims.add(normalized)
        cs=fact['cites'];require(isinstance(cs,list) and len(cs)<=4,'invalid_citation_count')
        require(bool(cs) or st in ('open','blocked'),'missing_required_receipt_cite')
        nt+=len(cs);seen=set();cites=[]
        for n,c in enumerate(cs,1):
            keys(c,{'rid','path','start','end','text','sha256'},'invalid_citation_fields')
            rid,p=c['rid'],c['path'];require(isinstance(rid,str) and re.fullmatch(r'r[1-9]\d?',rid),'invalid_read_id')
            require(int(rid[1:])<=successful_reads,'unbacked_read_id')
            require(safe_path(p) and p in fmap,'unmapped_citation_path')
            require(rid not in ids or ids[rid]==p,'read_id_conflicting_paths');ids[rid]=p
            a,b=c['start'],c['end'];integer(a,1,100000000,'invalid_start_line');integer(b,a,a+11,'invalid_end_line')
            t=c['text'];require(isinstance(t,str) and len(t.encode('utf-8'))<=14000 and len(t.split('\n'))==b-a+1,'citation_line_count_mismatch')
            require(sha(c['sha256']) and digest(t.encode('utf-8'))==c['sha256'],'citation_sha_mismatch')
            marker=(p,a,b);require(marker not in seen,'duplicate_source_range');seen.add(marker)
            for k,line in enumerate(t.split('\n'),a):
                key=(p,k);require(key not in content_at or content_at[key]==line,'conflicting_source_line')
                content_at[key]=line
            cites.append({'id':f'{fid}.c{n}',**c})
        out.append({'fact_id':fid,'status':st,'claim':claim,'citations':cites})
    require(nt<=12,'invalid_total_cites')
    data={'schema':SCHEMA,'question':question,'question_sha256':digest(question.encode('utf-8')),'receipt_sha256':digest(receipt_raw),'generation':r['generation'],'facts':out,'receipt_status':'integrity_checked_only'}
    data['request_sha256']=digest(canonical(data))
    return data

def new_result(request, review_raw=None):
    return {'schema':SCHEMA,'decision':'abstain','approved':False,'receipt_sha256':request['receipt_sha256'],'question_sha256':request['question_sha256'],'request_sha256':request['request_sha256'],'review_sha256':digest(review_raw) if review_raw is not None else None,'facts':[],'blockers':[],'coverage':None,'mechanical_integrity_only':True,'semantic_certification':False}

def assess(req,review_raw):
    result=new_result(req,review_raw)
    if review_raw is None:
        result['blockers']=['missing_independent_review'];return result
    review=json_load(review_raw)
    keys(review,{'schema','receipt_sha256','question_sha256','request_sha256','reviewer_id','coverage','coverage_reason','missing_facts','facts'},'invalid_review_fields')
    require(review['schema']==SCHEMA,'review_schema_mismatch')
    for k in ('receipt_sha256','question_sha256','request_sha256'):
        require(sha(review[k]) and review[k]==req[k],'review_binding_mismatch')
    word(review['reviewer_id'],80,'reviewer_id_invalid')
    cov=review['coverage'];require(cov in ('complete','incomplete','uncertain'),'invalid_coverage')
    word(review['coverage_reason'],1000,'invalid_coverage_reason')
    missing=review['missing_facts'];require(isinstance(missing,list) and len(missing)<=12,'invalid_missing_facts')
    for m in missing:word(m,500,'invalid_missing_fact')
    require(len(missing)==len(set(missing)),'duplicate_missing_fact')
    require(cov!='complete' or not missing,'coverage_conflict')
    actual={f['fact_id']:f for f in req['facts']}
    rows=review['facts'];require(isinstance(rows,list) and len(rows)==len(actual),'missing_or_extra_fact_review')
    seen=set();blocks=[]
    if cov!='complete' or missing:blocks.append('question_not_fully_resolved')
    for row in rows:
        keys(row,{'fact_id','assertions'},'invalid_fact_review_fields')
        fid=row['fact_id'];require(isinstance(fid,str) and fid in actual and fid not in seen,'duplicate_or_unknown_fact_review');seen.add(fid)
        f=actual[fid];claim=f['claim'];allowed={c['id'] for c in f['citations']}
        assertions=row['assertions'];require(isinstance(assertions,list) and 1<=len(assertions)<=12,'invalid_assertion_review_count')
        position=0;used=set();out=[]
        if f['status']!='supported':blocks.append(f'{fid}:investigator_unresolved')
        for a in assertions:
            keys(a,{'start','end','verdict','citations','reason'},'invalid_assertion_review_fields')
            integer(a['start'],position,position,'assertion_gap_overlap_or_reorder')
            integer(a['end'],position+1,len(claim),'assertion_span_out_of_bounds')
            require(claim[position:a['end']].strip()!='','empty_assertion')
            position=a['end'];v=a['verdict'];require(v in VERDICTS,'unknown_review_verdict')
            word(a['reason'],1000,'invalid_review_reason')
            cs=a['citations'];require(isinstance(cs,list) and len(cs)<=4 and all(isinstance(x,str) and x in allowed for x in cs),'review_citation_not_in_fact_receipt')
            require(len(cs)==len(set(cs)),'duplicate_review_citation')
            require(v not in ('supported','contradicted') or bool(cs),'review_verdict_without_evidence')
            if v=='supported':used.update(cs)
            else:blocks.append(f'{fid}:{v}')
            out.append({'start':a['start'],'end':a['end'],'verdict':v,'citations':cs,'reason':a['reason']})
        require(position==len(claim),'unreviewed_claim_suffix')
        if allowed-used:blocks.append(f'{fid}:unused_receipt_citation')
        result['facts'].append({'fact_id':fid,'receipt_status':f['status'],'assertions':out})
    require(seen==set(actual),'missing_fact_review')
    result.update({'reviewer_id':review['reviewer_id'],'coverage':cov,'coverage_reason':review['coverage_reason'],'missing_facts':missing,'blockers':list(dict.fromkeys(blocks))})
    if not blocks:
        result.update({'approved':True,'decision':'approved'})
    return result

def invalid_result(code,receipt_raw=None,question=None,review_raw=None):
    return {'schema':SCHEMA,'decision':'invalid','approved':False,'blockers':[code],'receipt_sha256':digest(receipt_raw) if receipt_raw is not None else None,'question_sha256':digest(question.encode('utf-8')) if question else None,'review_sha256':digest(review_raw) if review_raw is not None else None,'mechanical_integrity_only':True,'semantic_certification':False}
def evaluate(question,raw,review_raw):
    try:
        req=prepare(question,raw)
        return assess(req,review_raw)
    except Invalid as e:return invalid_result(str(e),raw,question,review_raw)
    except (TypeError,AttributeError,ValueError,UnicodeError,RecursionError,KeyError,OverflowError):
        return invalid_result('malformed_receipt_or_review',raw,question,review_raw)

def compare(question,prev_raw,prev_review,raw,review_raw):
    before=evaluate(question,prev_raw,prev_review)
    after=evaluate(question,raw,review_raw)
    chain={'schema':SCHEMA,'kind':'resubmission','before':before,'after':after,'approved':False,'decision':'abstain','mechanical_integrity_only':True,'semantic_certification':False}
    if 'invalid' in (before['decision'],after['decision']):
        chain.update({'decision':'invalid','blockers':['invalid_pre_or_post_receipt_or_review']});return chain
    if prev_review is None or review_raw is None:
        chain.update({'blockers':['missing_pre_or_post_independent_review']});return chain
    # Fresh raw SHA AND distinct actual claim/evidence content. A receipt with
    # only different formatting/timings/byte hash cannot count as a revision.
    old=prepare(question,prev_raw);new=prepare(question,raw)
    def substantive(req):
        # Receipt-local rids and presentation order may change across reruns;
        # don't mistake those changes for new evidence.
        return {f['fact_id']:{'status':f['status'],'claim':f['claim'],'cites':sorted((c['path'],c['start'],c['end'],c['sha256']) for c in f['citations'])} for f in req['facts']}
    if old['receipt_sha256']==new['receipt_sha256'] or canonical(substantive(old))==canonical(substantive(new)):
        chain.update({'decision':'invalid','blockers':['resubmission_did_not_change_claim_or_evidence']});return chain
    # A resubmission from a different generation should be separately reviewed
    # as a fresh question; a like-for-like improvement chain cannot span drift.
    if old['generation']!=new['generation']:
        chain.update({'decision':'invalid','blockers':['resubmission_generation_changed']});return chain
    chain.update({'decision':after['decision'],'approved':after['approved'],'blockers':after['blockers']})
    return chain

def main():
    p=argparse.ArgumentParser();subs=p.add_subparsers(dest='op',required=True)
    for mode in ('prepare','evaluate','resubmit'):
        z=subs.add_parser(mode);z.add_argument('--question-file',required=True);z.add_argument('--receipt',required=True)
        if mode!='prepare':z.add_argument('--review')
        if mode=='resubmit':z.add_argument('--previous-receipt',required=True);z.add_argument('--previous-review')
    a=p.parse_args();q=None;raw=None;rv=None
    try:
        q=question_from(a.question_file);raw=exact_read(a.receipt)
        rv=exact_read(a.review) if getattr(a,'review',None) else None
        if a.op=='prepare':out=prepare(q,raw)
        elif a.op=='evaluate':out=evaluate(q,raw,rv)
        else:out=compare(q,exact_read(a.previous_receipt),exact_read(a.previous_review) if a.previous_review else None,raw,rv)
    except Invalid as e:out=invalid_result(str(e),raw,q,rv)
    except (OSError,UnicodeError,ValueError,TypeError,AttributeError,KeyError,RecursionError,OverflowError):out=invalid_result('input_or_schema_invalid',raw,q,rv)
    print(json.dumps(out,ensure_ascii=False,indent=2,allow_nan=False))
    if a.op=='prepare' and 'decision' not in out:return 0
    return {'approved':0,'invalid':2,'abstain':3}.get(out.get('decision'),2)
if __name__=='__main__':sys.exit(main())
