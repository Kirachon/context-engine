"""Independent synthetic framework-template navigation, including live MCP CLI."""
import asyncio,json,os,pathlib,subprocess,sys,tempfile,types
from session import Loop,Denied,getplanner,hypotheses
START=pathlib.Path(__file__).resolve().parent
async def test(root):
 m=getplanner(START/'vendor');checks=[]
 def ok(label,cond=True):
    assert cond,label;checks.append(label)
 async def deny(label,fn,expect=''):
    try:await fn
    except Denied as e:
      ok(label,not expect or expect in str(e));return
    raise AssertionError(label)
 def fixture(w):
    files={
      'app/Controller/Market.php':"<?php\nfunction orchardCabinetController() {\n  return view('orchard.cabinet');\n}\nfunction orchardMaskedController() {\n  return view('orchard.masked');\n}\nfunction orchardConfidentialController() {\n  return view('orchard.confidential');\n}\nfunction invalidLink() {\n  return view('../secret');\n}\nfunction quoteOnly() {\n  return 'orchard.unrelated';\n}\nfunction orchardForgottenController() {\n  return view('orchard.forgotten');\n}\n",
      'resources/views/orchard/cabinet.blade.php':"<small>ZIRCONIUM</small>\n",
      'resources/views/orchard/masked.blade.php':"<small>IGNORED_FIXTURE_X75</small>\n",
      'resources/views/orchard/confidential.blade.php':"<small>PROTECTED_FIXTURE_X29</small>\n",
      'resources/views/orchard/unrelated.blade.php':"<small>UNRELATED_FIXTURE_X129</small>\n",
      'resources/views/orchard/forgotten.php':"<?php echo 'REDBERRY'; ?>\n",
      'resources/lang/never.php':"<?php echo 'NONVIEW_FIXTURE'; ?>\n",
      'resources/views/readme.txt':"NONPHP_FIXTURE\n",
      'resources/views/.hidden.php':"<?php echo 'HIDDEN_FIXTURE'; ?>\n",
      'resources/views/.env':"ENV_SECRET=DOTENV_NESTED\n",
      'resources/views/orchard/admin.php':"<?php echo 'ADMIN_FIXTURE'; ?>\n",
      'sports/routes.py':"from flask import render_template\ndef shuttleTallyEndpoint():\n    return render_template('scores/summary.html')\n",
      'sports/templates/scores/summary.html':"<label>MAGENTA</label>\n",
      'other/templates/scores/summary.html':"<label>WRONG_CONTEXT</label>\n",
      '.contextignore': "resources/views/orchard/masked.blade.php\n",
      '.env': "SECRET=DOTENV_FIXTURE_X96\n",
      'src/side.ts': "export function southernCopper() { return 'SOUTH'; }\n",
    }
    for p,t in files.items():
       f=w/p;f.parent.mkdir(parents=True,exist_ok=True);f.write_bytes(t.encode('utf-8'))
    (w/'resources/views/orchard/alias.blade.php').symlink_to('confidential.blade.php')
 q={'op':'begin','question':'Which template does orchardCabinetController return and what is its literal output?', 'facts':{'f1':'controller binding','f2':'contents shown by cabinet template'}}
 read={'op':'read','fact':'f1','path':'app/Controller/Market.php','start':1,'end':20}
 def templ(rid,line,name): return {'op':'template','fact':'f2','rid':rid,'line':line,'reference':name}
 with tempfile.TemporaryDirectory(prefix='ce-v03-template-fixture-') as td:
    b=pathlib.Path(td);w=b/'workspace';w.mkdir();fixture(w);home=b/'home';home.mkdir()
    os.environ.update({'HOME':str(home),'CE_PROTECTED_PATHS':'["resources/views/orchard/confidential.blade.php"]'})
    with open(os.devnull,'wb') as log:
      async with m.Session(root,w,'default',log,framework_templates=True) as s:
        ok('opt-in tool catalog only one addition','locate_indexed_template' in s.tool_names and len(s.tool_names)==53)
        ok('explicit synthetic index',m.structured(await s.call('index_workspace',{'force':True}))['success'])
        a=types.SimpleNamespace(include=[],exclude=[],calls=14,searches=3)
        L=Loop(s,m,a);L.reset();r=await L.act(q);ok('controller found via actual initial MCP retrieval',any(x['path']==read['path'] for x in r['rows']))
        t=await L.act(read);rid=t['rid']
        await deny('unverified template reference',L.act(templ('r99',3,'orchard.cabinet')))
        await deny('caller cannot supply arbitrary unrelated path',L.act(templ(rid,15,'orchard.unrelated')))
        await deny('caller cannot supply traversal reference',L.act(templ(rid,12,'../secret')))
        await deny('caller cannot choose template from another line',L.act(templ(rid,3,'orchard.masked')))
        await deny('protected mapped filename cannot be directly read',L.act({'op':'read','fact':'f2','path':'resources/views/orchard/confidential.blade.php','start':1,'end':1}))
        rr=await L.act(templ(rid,6,'orchard.masked'));ok('ignored mapped path stays absent',not rr['rows'] and 'IGNORED_FIXTURE' not in json.dumps(rr))
        await deny('ignored template cannot be read',L.act({'op':'read','fact':'f2','path':'resources/views/orchard/masked.blade.php','start':1,'end':1}))
        rr=await L.act(templ(rid,3,'orchard.cabinet'));ok('authorized mapped Blade file found via MCP',any(x['path']=='resources/views/orchard/cabinet.blade.php' for x in rr['rows']))
        ok('template candidate has no arbitrary or excluded hits',all(x['path']=='resources/views/orchard/cabinet.blade.php' for x in rr['rows']))
        await deny('template cap',L.act(templ(rid,18,'orchard.forgotten')))
        proof=await L.act({'op':'read','fact':'f2','path':rr['rows'][0]['path'],'start':1,'end':1})
        fin=await L.act({'op':'final','facts':{'f1':{'status':'supported','claim':'Calls orchard.cabinet','cites':[{'rid':rid,'start':3,'end':3}]},'f2':{'status':'supported','claim':'Renders ZIRCONIUM','cites':[{'rid':proof['rid'],'start':1,'end':1}]}}})
        ok('real cited template text preserved',fin['facts']['f2']['cites'][0]['text']=='<small>ZIRCONIUM</small>')
        ok('template MCP calls count toward evidence cap, not unbounded discovery',fin['evidence_calls']==5)
        L=Loop(s,m,a);L.reset();await L.act(q);r=await L.act(read)
        blocked=await L.act(templ(r['rid'],9,'orchard.confidential'));ok('protected exact variant never returned',not blocked['rows'])
        rr=await L.act(templ(r['rid'],18,'orchard.forgotten'))
        ok('plain PHP fallback under same root',any(x['path']=='resources/views/orchard/forgotten.php' for x in rr['rows']))
        for forbidden in ('resources/lang/never.php','resources/views/readme.txt','resources/views/orchard/masked.blade.php','resources/views/orchard/confidential.blade.php','resources/views/.hidden.php','resources/views/.env','resources/views/orchard/alias.blade.php'):
          result=await s.call('locate_indexed_template',{'paths':[forbidden],'generation':L.generation,'include_paths':[forbidden]})
          try:matches=m.structured(result).get('matches',[])
          except ValueError:matches=[]
          ok('non-template/ignored/protected not located '+forbidden,forbidden not in matches)
        L=Loop(s,m,types.SimpleNamespace(include=['app/**'],exclude=[],calls=10));L.reset();await L.act(q);t=await L.act(read)
        await deny('out-of-scope template refused',L.act(templ(t['rid'],3,'orchard.cabinet')))
        L=Loop(s,m,types.SimpleNamespace(include=['app/**','resources/views/**'],exclude=['**/cabinet.blade.php'],calls=10));L.reset();await L.act(q);t=await L.act(read)
        blocked=await L.act(templ(t['rid'],3,'orchard.cabinet'));ok('exclude wins exact narrowed scope',not blocked['rows'])
        L=Loop(s,m,types.SimpleNamespace(include=['sports/**'],exclude=[],calls=10));L.reset()
        await L.act({'op':'begin','question':'Where does shuttleTallyEndpoint render?', 'facts':{'f1':'binding','f2':'color label'}})
        r=await L.act({'op':'read','fact':'f1','path':'sports/routes.py','start':1,'end':3})
        t=await L.act(templ(r['rid'],3,'scores/summary.html'))
        ok('Python nested template roots, scoped discovery',any(x['path']=='sports/templates/scores/summary.html' for x in t['rows']) and all(x['path'].startswith('sports/') for x in t['rows']))
        L=Loop(s,m,types.SimpleNamespace(include=[],exclude=[],calls=6,searches=2));L.reset();await L.act(q)
        # Consecutive empty symbol lookups trip the existing stall guard.
        for sym in ('FictitiousMissingA765','FictitiousMissingB876'):await L.act({'op':'definition','fact':'f1','symbol':sym})
        ok('no progress reached',L.stalls>=2)
        await deny('graph cannot evade stalled navigation',L.act({'op':'graph','fact':'f1','symbol':'orchardCabinetController'}))
        extra=await L.act({'op':'search','fact':'f2','query':'southernCopper side SOUTH'});ok('focused search allowed for missing fact after stall',L.searches==2 and len(extra['rows'])>0)
        await deny('broad cap still limits recovery search',L.act({'op':'search','fact':'f1','query':'second broad search'}))
        # A direct optional MCP call must also fail closed, without content.
        valid='resources/views/orchard/cabinet.blade.php';g=L.generation
        ans=m.structured(await s.call('locate_indexed_template',{'paths':[valid],'generation':g,'include_paths':[valid]}))
        ok('MCP locator metadata only',ans=={'matches':[valid]})
        for path in ('../resources/views/orchard/cabinet.blade.php','resources/views/*','resources/views/.hidden.php','resources/views/.env','src/side.ts','resources/views/absent.php'):
          raw=await s.call('locate_indexed_template',{'paths':[path],'generation':g,'include_paths':[path]})
          ok('malformed/nonexistent locator candidate denied '+path,raw.get('isError') or not m.structured(raw).get('matches'))
        r=await s.call('locate_indexed_template',{'paths':[valid],'generation':g,'exclude_paths':[valid]})
        ok('MCP locator native exclude respected',m.structured(r)=={'matches':[]})
        r=await s.call('locate_indexed_template',{'paths':[valid],'generation':g+'stale'})
        ok('MCP locator rejects unpinned generation',r.get('isError'))
        (w/valid).write_text('<small>CHANGED</small>\n')
        r=await s.call('locate_indexed_template',{'paths':[valid],'generation':g})
        ok('MCP locator rejects actual changed source',r.get('isError'))
        (w/valid).write_bytes(b'<small>ZIRCONIUM</small>\n')
        await s.call('index_workspace',{'force':True})
        g=m.structured(await s.call('index_status',{}))['status']['indexedGenerationFingerprint']
        (w/'.contextignore').write_text('resources/views/orchard/masked.blade.php\n'+valid+'\n')
        r=await s.call('locate_indexed_template',{'paths':[valid],'generation':g})
        ok('MCP locator rejects newly ignored indexed source',r.get('isError'))
        (w/'.contextignore').write_text('resources/views/orchard/masked.blade.php\n')
        await s.call('index_workspace',{'force':True})
        # A failed disclosure must not populate the authorized map.
        L=Loop(s,m,a);L.reset();L.cost=10800
        rows=L.nav([('safe.ts','1','bounded hint')])
        try:L.output({'rows':rows})
        except Denied:ok('budget-rejected navigation not authorized','safe.ts' not in L.paths)
        else:raise AssertionError('expected output budget rejection')
      async with m.Session(root,w,'default',log) as s:
        ok('default tool catalog exactly 52; opt-in tool absent','locate_indexed_template' not in s.tool_names and len(s.tool_names)==52)
        D=Loop(s,m,types.SimpleNamespace(include=[],exclude=[],calls=10));D.reset()
        await deny('default policy rejects opt-in index generation',D.act(q))
        r=await s.call('index_workspace',{'force':True});assert m.structured(r)['success']
        D.reset();await D.act(q)
        r=await s.call('codebase_retrieval',{'query':'ZIRCONIUM','top_k':8,'include_paths':['resources/views/**']})
        ok('default mode preserves hard resources exclusion',not m.normalized('codebase_retrieval',r))
      async with m.Session(root,w,'default',log,framework_templates=True) as s:
        D=Loop(s,m,types.SimpleNamespace(include=[],exclude=[],calls=10));D.reset()
        await deny('opt-in policy rejects pre-existing default index',D.act(q))
        await s.call('index_workspace',{'force':True})
    # Test actual portable CLI, with two sequential questions sharing one process.
    commands=[q,read,templ('r1',3,'orchard.cabinet'),{'op':'read','fact':'f2','path':'resources/views/orchard/cabinet.blade.php','start':1,'end':1},{'op':'final','facts':{'f1':{'status':'supported','claim':'view call','cites':[{'rid':'r1','start':3,'end':3}]},'f2':{'status':'supported','claim':'ZIRCONIUM','cites':[{'rid':'r2','start':1,'end':1}]}}},q,{'op':'abort'}]
    r=subprocess.run([sys.executable,'-B',str(START/'session.py'),'--workspace',str(w),'--root',root,'--framework-templates'],input=''.join(json.dumps(x)+'\n' for x in commands),text=True,capture_output=True,timeout=180,check=True)
    rows=[json.loads(z) for z in r.stdout.splitlines()]
    ok('actual packaged JSONL stdio entry point template read and final',len(rows)==len(commands) and all(x['ok'] for x in rows) and rows[4]['facts']['f2']['cites'][0]['text']=='<small>ZIRCONIUM</small>' and rows[-1]['aborted'])
 ok('unrecognized dynamic literal refused',not hypotheses('app/Foo.php',"view($name);",'name'))
 ok('parent traversal refused',not hypotheses('app/Foo.php',"view('foo/../bar');",'foo/../bar'))
 ok('Twig exact filename scheme',hypotheses('src/Controller/Foo.php',"$this->render('store/home.html.twig');",'store/home.html.twig')[0]=='templates/store/home.html.twig')
 ok('Node view exact candidates bounded',len(hypotheses('src/a/b/controller.js',"res.render('store/aisle');",'store/aisle'))<=12)
 return checks
if __name__=='__main__':print(json.dumps(asyncio.run(test(sys.argv[1])),indent=2))
