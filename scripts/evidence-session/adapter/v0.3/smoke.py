"""Actual MCP integration plus local unit checks; all corpus data is synthetic."""
import asyncio,os,pathlib,tempfile,json,sys,argparse,types
from session import Loop,Denied,getplanner,globrx,srcrange,allowed
async def run(root):
    m=getplanner(pathlib.Path(__file__).resolve().parent/'vendor');passed=[]
    def ok(tag,condition=True):
        if not condition:raise AssertionError(tag)
        passed.append(tag)
    async def deny(tag,fn):
        try:await fn
        except Denied:ok(tag);return
        raise AssertionError(tag)
    begin={'op':'begin','question':'Which fictional beacon returns ALMOND and who calls it?','facts':{'f1':'beacon behavior','f2':'caller'}}
    with tempfile.TemporaryDirectory(prefix='ce-session-synthetic-') as tmp:
        b=pathlib.Path(tmp);w=b/'example';w.mkdir();home=b/'home';home.mkdir();os.environ['HOME']=str(home);os.environ['CE_PROTECTED_PATHS']='["staff-only"]'
        for x in ('src','staff-only','ignored','outside'): (w/x).mkdir()
        (w/'src/beacon.ts').write_bytes('export function fictionalBeacon() {\n  return "ALMOND";\n}\nexport function askBeacon() {\n  return fictionalBeacon();\n}\n'.encode('utf-8'))
        (w/'src/twin.ts').write_text('export function fictionalBeacon() { return "TWIN"; }\n')
        (w/'outside/other.ts').write_text('export function fictionalBeacon() { return "OUTSIDE"; }\n')
        (w/'ignored/blocked.ts').write_text('export const HIDDEN = "IGNORED_SECRET";\n')
        (w/'.contextignore').write_text('ignored/\n')
        (w/'.env').write_text('FICTIONAL_DOTENV=NEVER_SHOW\n');(w/'staff-only/hide.ts').write_text('export const HIDDEN = "CUSTOM_SECRET";\n')
        a=types.SimpleNamespace(include=['src/**'],exclude=[],calls=14)
        with open(os.devnull,'wb') as log:
          async with m.Session(root,w,'default',log) as s:
            L=Loop(s,m,a);L.reset()
            await deny('no index blocks begin',L.act(begin))
            idx=m.structured(await s.call('index_workspace',{'force':True}));ok('explicit synthetic indexing',idx['success'])
            r=await L.act(begin);ok('actual initial search',bool(r['rows']));ok('no out-of-scope rows',all(x['path'].startswith('src/') for x in r['rows']))
            for p in ('.env','staff-only/hide.ts','ignored/blocked.ts','outside/other.ts','../escape','src/not-returned.ts'):
                await deny('denied '+p,L.act({'op':'read','fact':'f1','path':p,'start':1,'end':2}))
            await deny('immutable scope',L.act({'op':'search','fact':'f1','query':'secret','include_paths':['*']}))
            await deny('no arbitrary tools',L.act({'op':'index_workspace','fact':'f1'}))
            await deny('oversized first read',L.act({'op':'read','fact':'f1','path':'src/beacon.ts','start':1,'end':41}))
            rows=await L.act({'op':'symbol','fact':'f1','symbol':'fictionalBeacon'});ok('ambiguous navigation is not uniqueness',len(rows['rows'])>=2 and 'multiple' in rows['navigation'])
            res=await L.act({'op':'definition','fact':'f2','symbol':'NonexistentFakeFunction778'});ok('missing definition unresolved',not res['rows'])
            # Symbol-search excerpts may be genuinely novel on one platform.
            # Force two consecutive empty results rather than assuming the previous search stalled.
            if L.stalls < 2:
                other=await L.act({'op':'definition','fact':'f2','symbol':'AnotherNonexistentFakeFunction779'})
                assert not other['rows']
            assert L.stalls>=2
            await deny('two no-progress navigation results require source verification',L.act({'op':'graph','fact':'f2','symbol':'fictionalBeacon'}))
            t=await L.act({'op':'read','fact':'f1','path':'src/beacon.ts','start':1,'end':12});ok('source lines preserve empty trailing line',t['lines']==(w/'src/beacon.ts').read_text().split('\n'))
            g=await L.act({'op':'graph','fact':'f2','symbol':'fictionalBeacon','path':'src/beacon.ts','line':1,'direction':'callers'});ok('anchored graph',isinstance(g['rows'],list))
            await deny('duplicate cross-fact read not rerun',L.act({'op':'read','fact':'f2','path':'src/beacon.ts','start':1,'end':12}))
            def final(start=2,end=2):return {'op':'final','facts':{'f1':{'status':'supported','claim':'ALMOND','cites':[{'rid':t['rid'],'start':start,'end':end}]},'f2':{'status':'open','claim':'caller unverified','cites':[]}}}
            await deny('bounds on citations',L.act(final(2,50)))
            fr=await L.act(final());ok('source receipt anchored',fr['facts']['f1']['cites'][0]['text']=='  return "ALMOND";')
            await L.act(begin);await L.act({'op':'read','fact':'f1','path':'src/beacon.ts','start':1,'end':3})
            (w/'src/beacon.ts').write_text('export function fictionalBeacon() { return "NEW"; }\n')
            await deny('changed workspace blocks final',L.act(final()));await deny('tainted source blocks read',L.act({'op':'read','fact':'f1','path':'src/beacon.ts','start':1,'end':2}))
          # Fresh process, same stale workspace; cannot access custom or builtin protected content.
          async with m.Session(root,w,'default',log) as s:
            L=Loop(s,m,types.SimpleNamespace(include=[],exclude=[],calls=3));L.reset()
            await deny('stale on restart blocks begin',L.act(begin))
            for p in ('.env','staff-only/hide.ts'):
                await deny('stale denies '+p,L.act({'op':'read','fact':'f1','path':p,'start':1,'end':1}))
            await s.call('index_workspace',{'force':True});await L.act(begin)
            for p in ('.env','staff-only/hide.ts','ignored/blocked.ts'):await deny('unscoped direct denial '+p,L.act({'op':'read','fact':'f1','path':p,'start':1,'end':1}))
            await L.act({'op':'refs','fact':'f2','symbol':'fictionalBeacon'});await L.act({'op':'search','fact':'f2','query':'askBeacon ALMOND'});await deny('evidence call cap',L.act({'op':'definition','fact':'f1','symbol':'fictionalBeacon'}))
            ok('scope components',globrx('src/**/*.ts').fullmatch('src/file.ts') and not globrx('src/*.ts').fullmatch('src/deep/file.ts'))

        # Independent follow-up for stricter v0.2 bounds and policy change during an active evidence session.
        with open(os.devnull,'wb') as log:
          async with m.Session(root,w,'default',log) as s:
            await s.call('index_workspace',{'force':True})
            L=Loop(s,m,types.SimpleNamespace(include=[],exclude=['twin.ts'],calls=14,searches=3));L.reset()
            req={'op':'begin','question':'Where is fictionalBeacon?','facts':{f'f{x}':f'fact {x}' for x in range(1,6)}}
            r=await L.act(req);ok('basename exclusions apply within nested folders',all(not x['path'].endswith('/twin.ts') for x in r['rows']) and not L.okpath('src/twin.ts'))
            p='src/beacon.ts';record=await L.act({'op':'read','fact':'f1','path':p,'start':1,'end':2})
            q={f'f{x}':{'status':'supported','claim':f'claim {x}','cites':[{'rid':record['rid'],'start':1,'end':1} for _ in range(3)]} for x in range(1,6)}
            await deny('global citation ceiling',L.act({'op':'final','facts':q}))
            await L.act({'op':'search','fact':'f1','query':'fake beacon value'})
            # Source verification resets stall counter after no new hints.
            await L.act({'op':'read','fact':'f1','path':p,'start':1,'end':1})
            await L.act({'op':'search','fact':'f2','query':'caller fake beacon'});ok('explicit third broad query allowed',L.searches==3)
            await deny('fourth broad search refused',L.act({'op':'search','fact':'f2','query':'extra query'}))
            (w/'.contextignore').write_text('ignored/\nsrc/beacon.ts\n')
            await deny('new ignore rule invalidates previously observed source',L.act({'op':'read','fact':'f1','path':p,'start':2,'end':2}))
            (w/'.contextignore').write_text('ignored/\n');await s.call('index_workspace',{'force':True})
            class MidChange:
              workspace=s.workspace
              async def call(self,name,args):
                rr=await s.call(name,args)
                if name=='codebase_retrieval':(w/'src/beacon.ts').write_text('export function fictionalBeacon(){ return 974211; }\n')
                return rr
            M=Loop(MidChange(),m,types.SimpleNamespace(include=[],exclude=[],calls=10));M.reset()
            await deny('generation changes during navigation block returned previews',M.act(req))
    return passed
if __name__=='__main__':
    print(json.dumps(asyncio.run(run(sys.argv[1])),indent=2))
