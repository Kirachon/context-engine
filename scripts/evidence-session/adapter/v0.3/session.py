#!/usr/bin/env python3
"""Offline read-only Dot-driven evidence loop, v0.3. No model, shell, raw source access, or auto-index."""
import argparse,asyncio,fnmatch,hashlib,importlib.util,json,os,pathlib,re,sys,time

from template_locator import hypotheses

class Denied(ValueError): pass
def need(ok,msg):
    if not ok: raise Denied(msg)
def txt(v,limit):
    need(isinstance(v,str) and 0<len(v.strip())<=limit and len(v)<=limit and not any(ord(c)<32 for c in v),"invalid text")
    return v
def integer(v,a,b):
    need(type(v) is int and a<=v<=b,"invalid integer")
    return v
def fields(cmd,req,opt=()):
    need(isinstance(cmd,dict) and (set(cmd)-set(opt))==set(req),"invalid fields")
def safe_path(p):
    return isinstance(p,str) and 0<len(p)<=450 and all(re.fullmatch(r'[\w@+$.,() -]+',c) and c not in {'.','..'} and not c.endswith(('.',' ')) for c in p.split('/'))
def globrx(p):
    txt(p,260)
    need(all(re.fullmatch(r'[\w@+$.,() *?-]+',x) and x not in {'.','..'} and ('**' not in x or x=='**') for x in p.split('/')),"unsupported scope glob")
    need(p==p.strip(),"unsupported scope whitespace")
    z=r'(?:[^/]+/)*' if '/' not in p and p!='**' else ''
    for i,x in enumerate(p.split('/')):
        if x=='**': z+=r'(?:[^/]+/)*' if i<len(p.split('/'))-1 else '.*'
        else:
            z+=''.join('[^/]*' if c=='*' else '[^/]' if c=='?' else re.escape(c) for c in x)
            if i<len(p.split('/'))-1: z+='/'
    return re.compile(z, re.I if os.name=='nt' else 0)
def read_policy():
    try: p=json.loads(os.environ.get('CE_PROTECTED_PATHS','[]'))
    except ValueError: raise Denied("malformed read policy")
    need(isinstance(p,list) and len(p)<=256 and all(isinstance(s,str) and s and safe_path(s.replace('\\','/').removesuffix('/')) for s in p),"malformed read policy")
    return tuple(x.replace('\\','/').removesuffix('/').casefold() for x in p)+('private','.context-engine/context-packs')
def allowed(p,scope,policy):
    if not safe_path(p):return False
    q=p.casefold(); parts=q.split('/')
    if any(q==s or q.startswith(s+'/') for s in policy):return False
    # Conservative overlay in addition to the authoritative engine's policy: no hidden paths.
    if any(x.startswith('.') or x in {'id_rsa','id_dsa','id_ecdsa','id_ed25519','credentials.json','credentials.yml','credentials.yaml'} or x.endswith(('.pem','.key','.p12','.jks','.keystore','.pfx')) or ('secret' in x and x.endswith(('.json','.yaml','.yml'))) for x in parts):return False
    inc,exc=scope
    return (not inc or any(g.fullmatch(p) for g in inc)) and not any(g.fullmatch(p) for g in exc)
def srcrange(result,path,start,end):
    need(not result.get('isError'),"source read refused")
    a=result.get('content',[]);need(len(a)==1 and a[0].get('type')=='text',"invalid get_file envelope")
    s=a[0]['text']; delim='## Content\n\n';head,sep,body=s.partition(delim)
    need(sep and ('| **Path** | `'+path+'` |\n') in head,"unverified path")
    m=re.search(r'^\| \*\*Lines\*\* \| Lines (\d+)-(\d+) of (\d+) \|$',head,re.M);need(m,"unverified range")
    lo,hi,total=map(int,m.groups());need(lo==start and hi==min(end,total) and hi>=lo,"range mismatch")
    lang,sep,raw=body.partition('\n');tail='```\n\n---\n_Viewing partial content. Use `get_file` without line range for complete file._\n'
    need(sep and re.fullmatch(r'```[A-Za-z0-9_-]*',lang) and raw.endswith(tail),"unverified framing")
    raw=raw[:-len(tail)];need(raw.endswith('\n'),"invalid framing")
    lines=raw.split('\n');n=hi-lo+1
    if len(lines)==n+1:lines.pop()
    need(len(lines)==n,"line count mismatch");return lo,hi,lines
def estimate(o):return (len(json.dumps(o,ensure_ascii=False,separators=(',',':')).encode('utf8'))+3)//4
def digest(lines):return hashlib.sha256('\n'.join(lines).encode()).hexdigest()
def getplanner(d):
    spec=importlib.util.spec_from_file_location('_ce_offline_planner',pathlib.Path(d)/'cloud_query_planner.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
class Loop:
    def __init__(self,s,m,a):
        self.s=s;self.m=m;self.a=a;self.policy=read_policy()
        masks=[a.include,a.exclude];need(all(len(x)<=20 for x in masks),"too many filters")
        self.scope=tuple(tuple(map(globrx,x)) for x in masks)
        self.args_scope={k:v for k,v in zip(('include_paths','exclude_paths'),masks) if v}
        self.active=False
    def reset(self):
        self.pending_nav=None;self.generation=None;self.stats=0;self.calls=[];self.t0=time.monotonic();self.paths={};self.seen_ops=set();self.novel=set();self.stalls=0;self.recovered_facts=set();self.templates=0;self.graph=0;self.searches=0;self.cost=0;self.receipts={};self.facts={};self.tainted=False;self.active=False
    def okpath(self,p):return allowed(p,self.scope,self.policy)
    async def fresh(self):
        self.stats+=1
        try:
            d=self.m.structured(await self.s.call('index_status',{}));s=d['status'];g=s.get('indexedGenerationFingerprint')
            need(isinstance(g,str) and g and g==s.get('currentGenerationFingerprint') and s.get('isStale') is False and not s.get('lastError') and s.get('freshnessCheckIncomplete') is not True and not s.get('freshnessCheckUnavailable') and s.get('fileCountKnown') is not False and s.get('fileCount',0)>0 and s.get('state')=='idle' and d['freshness']['code']=='healthy' and s.get('workspace')==str(self.s.workspace),"index missing, stale, or unverifiable")
            need(self.generation in (None,g),"pinned index generation changed");self.generation=g
        except Exception:
            self.tainted=True
            raise Denied("index missing, stale, changed, or unverifiable")
    async def tool(self,name,args):
        need(len(self.calls)<self.a.calls,"evidence call budget exhausted")
        t=time.monotonic(); rec={'op':name};self.calls.append(rec)
        try:
            r=await self.s.call(name,args)
            need(not r.get('isError'),"tool refused request");await self.fresh();rec['ok']=True;return r
        finally:rec['ms']=round((time.monotonic()-t)*1000)
    def nav(self,raw):
        rows=[];seen=set();staged={k:list(v) for k,v in self.paths.items()}
        for path,loc,content in raw:
            if not self.okpath(path) or not isinstance(loc,str) or not re.fullmatch(r'[1-9]\d{0,7}(-[1-9]\d{0,7})?',loc):continue
            key=(path,loc)
            if key in seen:continue
            if path not in staged and len(staged)>=20:continue
            if sum(len(v) for v in staged.values())>=50 and loc not in staged.get(path,[]):continue
            new={k:list(v) for k,v in staged.items()};new.setdefault(path,[])
            if loc not in new[path]:new[path].append(loc)
            if estimate(new)>2000:continue
            staged=new;seen.add(key);rows.append({'path':path,'lines':loc,'preview':str(content or '')[:400]})
            if len(rows)>=8:break
        marks={(r['path'],r['lines'],r['preview']) for r in rows}
        self.pending_nav=(staged,marks)
        return rows
    def output(self,o):
        pending=getattr(self,'pending_nav',None);self.pending_nav=None
        k=estimate(o);need(self.cost+k<=10800,"context limit; finalize with existing evidence")
        if pending is not None:
            self.paths,marks=pending
            self.stalls=0 if marks-self.novel else self.stalls+1;self.novel|=marks
        self.cost+=k;return o
    async def act(self,c):
        need(isinstance(c,dict),"invalid command");op=c.get('op')
        if op=='begin':
            fields(c,['op','question','facts']);need(not self.active,"finish or abort current question");self.reset()
            q=txt(c['question'],500);f=c['facts'];need(isinstance(f,dict) and 2<=len(f)<=5,"supply 2-5 fact IDs")
            for k,v in f.items():need(re.fullmatch('[a-zA-Z][a-zA-Z0-9_-]{0,31}',k),"invalid fact ID");txt(v,240)
            self.question=q;self.facts=dict(f);self.cost=estimate(c);await self.fresh();self.active=True
            raw=await self.tool('codebase_retrieval',{'query':q,'top_k':8,**self.args_scope});self.searches=1
            return self.output({'generation':self.generation,'rows':self.nav((x['path'],x['lines'],x['content']) for x in self.m.normalized('codebase_retrieval',raw))})
        if op=='abort': fields(c,['op']);self.active=False;return {'aborted':True}
        need(self.active and not self.tainted,"no valid question open")
        if op=='final':return await self.finalize(c)
        need(len(self.calls)<self.a.calls,"evidence call budget exhausted")
        need(self.cost+estimate(c)<=10800,"context limit; finalize with existing evidence");self.cost+=estimate(c)
        fact=c.get('fact');need(isinstance(fact,str) and fact in self.facts,"unknown fact")
        need(op in ('search','symbol','definition','refs','graph','read','template'),"unsupported operation")
        sig=json.dumps({k:v for k,v in c.items() if k!='fact'},sort_keys=True)
        need(sig not in self.seen_ops,"duplicate operation; reuse previous result")
        rescue=self.stalls>=2 and op in ('search','template') and fact not in self.recovered_facts
        if op!='read':need(self.stalls<2 or rescue,"no new navigation evidence twice; verify an observed source, focused missing-fact search, or finalize")
        if op=='read':
            fields(c,['op','fact','path','start','end']);p=c['path'];need(self.okpath(p) and p in self.paths,"source path not authorized by this search")
            start=integer(c['start'],1,10**8);end=integer(c['end'],start,start+(39 if not self.receipts else 79))
            await self.fresh();r=await self.tool('get_file',{'path':p,'start_line':start,'end_line':end})
            lo,hi,ls=srcrange(r,p,start,end);rid='r'+str(len(self.receipts)+1)
            need(sum(1+len(x.encode()) for x in ls)<=14000,"source window too large; narrow range")
            result=self.output({'rid':rid,'path':p,'start':lo,'end':hi,'lines':ls})
            self.receipts[rid]=(p,lo,hi,ls);self.seen_ops.add(sig);self.stalls=0;return result
        if op=='search':
            fields(c,['op','fact','query']);q=txt(c['query'],500);need(q!=self.question and self.searches<getattr(self.a,'searches',2),"targeted search limit");self.searches+=1;self.seen_ops.add(sig)
            if rescue:self.recovered_facts.add(fact)
            r=await self.tool('codebase_retrieval',{'query':q,'top_k':8,**self.args_scope});rows=self.nav((x['path'],x['lines'],x['content']) for x in self.m.normalized('codebase_retrieval',r))
            return self.output({'rows':rows,'kind':'navigation only'})
        if op=='template':
            fields(c,['op','fact','rid','line','reference'])
            need(self.templates<2,"template navigation cap")
            rid=c['rid'];need(isinstance(rid,str) and rid in self.receipts,"unverified source receipt")
            p,lo,hi,ls=self.receipts[rid];line=integer(c['line'],lo,hi);ref=txt(c['reference'],180)
            decoded=hypotheses(p,ls[line-lo],ref)
            need(bool(decoded),"no supported literal template reference at that line")
            candidates=tuple(x for x in decoded if self.okpath(x))
            need(bool(candidates),"no authorized template candidate")
            # Exact safe literal include paths are the set intersection with the
            # pinned include+exclude scope. Using the original include globs here
            # as an OR would broaden the search. Keep the original excludes
            # and independently re-authorize all output paths in nav().
            self.templates+=1
            self.seen_ops.add(sig)
            if rescue:self.recovered_facts.add(fact)
            await self.fresh()
            scoped={'include_paths':list(candidates)}
            if 'exclude_paths' in self.args_scope:scoped['exclude_paths']=self.args_scope['exclude_paths']
            if 'locate_indexed_template' in getattr(self.s,'tool_names',set()) and getattr(self.s,'framework_templates',False):
                raw=await self.tool('locate_indexed_template',{'paths':list(candidates),'generation':self.generation,**scoped})
                matches=self.m.structured(raw).get('matches',[])
                rows=self.nav((p,'1','indexed template metadata; use read for content') for p in matches if p in candidates)
            else:
                q=(' '.join(re.findall(r'[A-Za-z0-9_-]+',ref))+' template '+self.facts[fact])[:500]
                raw=await self.tool('codebase_retrieval',{'query':q,'top_k':8,**scoped})
                rows=self.nav((x['path'],x['lines'],x['content']) for x in self.m.normalized('codebase_retrieval',raw) if x['path'] in candidates)
            return self.output({'rows':rows,'kind':'literal template candidates from authorized indexed matches; verify source; no match is inconclusive'})
        need(op in {'symbol','definition','refs','graph'},"unsupported operation")
        fields(c,['op','fact','symbol'],['direction','path','line'] if op=='graph' else [])
        sym=txt(c['symbol'],180);need(re.fullmatch(r'[\w$][\w$.:\\-]*',sym),"invalid symbol")
        tool={'symbol':'symbol_search','definition':'symbol_definition','refs':'symbol_references','graph':'call_relationships'}[op]
        args={'symbol':sym,**self.args_scope};info='possible anchors; source verification required'
        if op!='definition':args['top_k']=8
        if op=='graph':
            need(self.graph<2,"graph hop limit");direction=c.get('direction','both');need(direction in ('both','callers','callees'),"invalid direction");args['direction']=direction
            if 'path' in c:
                p=c['path'];need(self.okpath(p) and p in self.paths,"unknown declaration path");args['declaration_file']=p
            if 'line' in c:
                need('path' in c,"line needs path");args['declaration_line']=integer(c['line'],1,10**8)
            self.graph+=1
        self.seen_ops.add(sig);d=self.m.structured(await self.tool(tool,args))
        if op=='graph':
            raw=[(x.get('file'),str(x.get('line')),x.get('snippet')) for side in ('callers','callees') for x in d.get(side,[])];info='graph hints only; missing edges do not establish absence'
        elif op=='definition':
            raw=[(d.get('file'),str(d.get('line')),d.get('snippet'))] if d.get('found') else [];info='single best candidate; not proof of uniqueness'
        else:raw=[(x.get('path'),str(x.get('lines')),x.get('content')) for x in d.get('results',[])]
        rows=self.nav(raw)
        return self.output({'rows':rows,'kind':info,'navigation':('multiple candidates; resolve against source' if len(rows)>1 else ('candidate' if rows else 'unresolved'))})
    async def finalize(self,c):
        fields(c,['op','facts']);f=c['facts'];need(isinstance(f,dict) and set(f)==set(self.facts),"supply result for each fact");out={}
        for k,row in f.items():
            fields(row,['status','claim','cites']);st=row['status'];need(st in ('supported','partial','contradicted','open','blocked'),"unsupported fact status");claim=txt(row['claim'],1000);cs=row['cites']
            need(isinstance(cs,list) and len(cs)<=4 and (cs or st in ('open','blocked')),"claim requires verified citation")
            need(sum(len(x.get('cites',[])) for x in out.values())+len(cs)<=12,"whole-answer citation limit exceeded")
            cv=[]
            for cite in cs:
                fields(cite,['rid','start','end']);rid=cite['rid'];need(isinstance(rid,str) and rid in self.receipts,"unverified receipt")
                p,lo,hi,ls=self.receipts[rid];s=integer(cite['start'],lo,hi);e=integer(cite['end'],s,min(hi,s+11));lines=ls[s-lo:e-lo+1]
                cv.append({'rid':rid,'path':p,'start':s,'end':e,'text':'\n'.join(lines),'sha256':digest(lines)})
            out[k]={'status':st,'claim':claim,'cites':cv}
        await self.fresh()
        ret={'question':self.question,'facts':out,'generation':self.generation,'status_checks':self.stats,'evidence_calls':len(self.calls),'calls':self.calls,'elapsed_ms':round((time.monotonic()-self.t0)*1000),'estimated_context_tokens':self.cost,'file_map':self.paths,'semantic_verification':'caller-assessed; spans verified'}
        extra=estimate(ret);need(self.cost+extra<=12000,"final reply exceeds context cap; shorten citations or claims");ret['estimated_context_tokens']+=extra;self.active=False;return ret
async def main(a):
    m=getplanner(a.planner_dir or str(pathlib.Path(__file__).resolve().parent/'vendor'))
    with open(os.devnull,'wb') as log:
        async with m.Session(a.root,a.workspace,'default',log,framework_templates=a.framework_templates) as s:
            loop=Loop(s,m,a);loop.reset()
            if a.index:
                d=m.structured(await s.call('index_workspace',{'force':True}));need(d.get('success'),"explicit indexing failed")
            for raw in sys.stdin.buffer:
                try:
                    need(len(raw)<=32768,"command too long");c=json.loads(raw);o=await loop.act(c);print(json.dumps({'ok':True,**o},ensure_ascii=False),flush=True)
                except Exception as e:
                    msg=str(e) if isinstance(e,Denied) else type(e).__name__+' (no source returned)'
                    print(json.dumps({'ok':False,'error':msg}),flush=True)
if __name__=='__main__':
    a=argparse.ArgumentParser();a.add_argument('--root',required=True);a.add_argument('--workspace',required=True);a.add_argument('--planner-dir');a.add_argument('--searches',type=int,choices=(2,3),default=2,help='total broad calls including initial; opt-in ceiling 3');a.add_argument('--calls',type=int,choices=range(1,15),default=10);a.add_argument('--include',action='append',default=[]);a.add_argument('--exclude',action='append',default=[]);a.add_argument('--framework-templates',action='store_true',help='explicit opt-in to separately built offline indexed-template policy');a.add_argument('--index',action='store_true',help='explicitly authorize indexing this workspace before serving');args=a.parse_args()
    try:asyncio.run(main(args))
    except Exception as e:sys.exit('Session startup refused: '+(str(e) if isinstance(e,Denied) else type(e).__name__))
