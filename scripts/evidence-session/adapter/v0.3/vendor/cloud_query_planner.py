#!/usr/bin/env python3
"""Bounded Dot-authored query plans. No remote models or index modification except explicit index_workspace."""
import argparse, asyncio, json, os, pathlib, re, time
TOOLS=("codebase_retrieval","semantic_search","get_context_for_prompt")
FLAGS={"CE_INDEX_STATE_STORE":"true","CE_RETRIEVAL_HYBRID_V1":"true","CE_CONTEXT_PACKS_V2":"true","CE_RETRIEVAL_RANKING_V3":"true","CE_RETRIEVAL_QUALITY_GUARD_V1":"true","CE_RETRIEVAL_LOCAL_REPAIR_V1":"true","CE_INTERNAL_REQUEST_CACHE":"true","CE_TOOL_RESPONSE_CACHE":"true"}

def validate(item):
    if not isinstance(item,dict) or set(item)-{"query","kind","variants","include_paths","exclude_paths"}:
        raise ValueError("Unexpected query plan fields")
    if item.get("kind") not in {"direct","multi","exact"}:
        raise ValueError("kind must be direct, multi, or exact")
    q=item.get("query")
    if not isinstance(q,str) or not q.strip() or len(q)>500 or any(ord(c)<32 for c in q):
        raise ValueError("Invalid query")
    v=item.get("variants",[])
    if not isinstance(v,list) or len(v)>2 or any(not isinstance(s,str) or not s.strip() or len(s)>500 or any(ord(c)<32 for c in s) for s in v):
        raise ValueError("At most two bounded variants allowed")
    for key in ("include_paths","exclude_paths"):
        if key in item and (not isinstance(item[key],list) or len(item[key])>20 or any(not isinstance(p,str) or not p or len(p)>500 for p in item[key])):
            raise ValueError("Invalid path scope")
    # Precise queries or scoped requests are never expanded by this client.
    if item["kind"]=="exact" or "include_paths" in item or "exclude_paths" in item:
        return [q]
    return list(dict.fromkeys([q]+v))

def parameterize(tool,item,query):
    p={"query":query}
    if tool=="get_context_for_prompt": p.update(max_files=5,token_budget=4000)
    elif tool in TOOLS: p.update(top_k=5)
    else: raise ValueError("unsupported tool")
    for key in ("include_paths","exclude_paths"):
        if key in item:p[key]=item[key]
    return p

def structured(result):
    if result.get("isError"): raise ValueError("MCP tool error")
    v=result.get("structuredContent")
    if isinstance(v,dict):return v
    for x in result.get("content",[]):
        if x.get("type")=="text":
            try:
                v=json.loads(x["text"])
                if isinstance(v,dict):return v
            except (ValueError,KeyError): continue
    raise ValueError("No structured source result")

def normalized(tool,result):
    data=structured(result)
    if tool=="codebase_retrieval": groups=data.get("results",[])
    elif tool=="semantic_search": groups=data.get("file_groups",[])
    elif tool=="get_context_for_prompt": groups=data.get("files",[])
    else:raise ValueError("unsupported tool")
    out=[]
    for group in groups:
        path=group.get("file",group.get("path"))
        if not isinstance(path,str) or not path:continue
        children= group.get("snippets",[group])
        for row in children:
            # Select actual text only. Do not splice, create ranges, or use preview-only rows.
            content=row.get("content",row.get("text"))
            lines=row.get("lines")
            if isinstance(lines,str) and re.fullmatch(r"[1-9][0-9]*(?:-[1-9][0-9]*)?",lines) and isinstance(content,str) and content:
                out.append({"path":path,"lines":lines,"content":content})
    return out

def overlap(a,b):
    if a["path"]!=b["path"]:return False
    if a==b:return True
    def interval(s):
        n=s.split("-");return int(n[0]),int(n[-1])
    x,y=interval(a["lines"]);u,v=interval(b["lines"])
    shared=max(0,min(y,v)-max(x,u)+1)
    return shared>=0.85*min(y-x+1,v-u+1)

def select_union(sources,kind,limit=5):
    if limit!=5:raise ValueError("Only fixed 5-passage budget supported")
    if not sources:return []
    orig=sources[0]
    if len(sources)==1:return orig[:limit]
    out=[]
    # Preserve three primary snippets, and spend two slots on independent variant evidence.
    # This policy is fixed before QA; it doesn't inspect source content to invent evidence.
    for row in orig[:3]:
        if row not in out:out.append(row)
    for variants in sources[1:]:
        candidate=next((r for r in variants if not any(overlap(r,q) for q in out)),None)
        if candidate is not None and len(out)<limit:out.append(candidate)
    for row in orig+ [r for group in sources[1:] for r in group]:
        if len(out)>=limit:break
        if not any(overlap(row,q) for q in out):out.append(row)
    # Refill if the available exact excerpts overlap, without changing source.
    for row in orig+[r for group in sources[1:] for r in group]:
        if len(out)>=limit:break
        if row not in out:out.append(row)
    return out

class Session:
    def __init__(self,root,workspace,mode,stderr,framework_templates=False):
        self.root=pathlib.Path(root).resolve();self.workspace=pathlib.Path(workspace).resolve()
        self.mode=mode;self.stderr=stderr;self.n=0;self.framework_templates=framework_templates
    async def __aenter__(self):
        if not (self.root/"dist/index.js").is_file() or not self.workspace.is_dir():raise ValueError("Missing compiled release or workspace")
        env={"PATH":os.environ["PATH"],"HOME":os.environ.get("HOME","/tmp"),"LANG":"C.UTF-8",**FLAGS,
             "CONTEXT_ENGINE_OFFLINE_ONLY":"1","CE_AUTO_INDEX_ON_STARTUP":"false","CE_RETRIEVAL_PROVIDER":"local_native","CE_AI_PROVIDER":"openai_session",
             "CE_OPENAI_SESSION_CMD":"offline-no-external-command","TRANSFORMERS_OFFLINE":"1","HF_HUB_OFFLINE":"1","CE_TELEMETRY":"false",
             "CE_RETRIEVAL_CONNECTED_EVIDENCE_V2":str(int(self.mode=="experimental")),"CE_RETRIEVAL_VERIFIED_PASSAGE_LEXICAL":str(int(self.mode=="experimental"))}
        # Node's Windows CSPRNG requires SystemRoot even in an offline process.
        # Inherit only this OS location, never credentials or the caller's full environment.
        if os.name == 'nt':
            system_root = os.environ.get('SystemRoot')
            if not system_root:
                raise RuntimeError('Windows SystemRoot is required for offline Node startup')
            env['SystemRoot'] = system_root
        if self.framework_templates:
            env['CE_FRAMEWORK_TEMPLATES']='1'
        # Preserve the caller's explicit confidentiality boundary. The child
        # already defaults to safe offline flags; do not inherit unrelated
        # environment variables or credentials. The engine validates this
        # value and refuses source reads if malformed.
        if "CE_PROTECTED_PATHS" in os.environ:
            env["CE_PROTECTED_PATHS"]=os.environ["CE_PROTECTED_PATHS"]
        self.p=await asyncio.create_subprocess_exec("node","--import","tsx","dist/index.js","--workspace",str(self.workspace),cwd=str(self.root),env=env,stdin=-1,stdout=-1,stderr=self.stderr,limit=20*1024*1024)
        try:
            x=await self.request("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"local-query-planner","version":"1.0"}})
            if x.get("serverInfo",{}).get("name")!="context-engine":raise RuntimeError("Unexpected server")
            await self.send({"jsonrpc":"2.0","method":"notifications/initialized"})
            listed=await self.request("tools/list",{})
            self.tool_names={t["name"] for t in listed["tools"]}
            if not set(TOOLS).issubset(self.tool_names):raise RuntimeError("MCP tools unavailable")
            if self.framework_templates and "locate_indexed_template" not in self.tool_names:raise RuntimeError("Opt-in indexed template locator unavailable")
            return self
        except BaseException:
            self.p.terminate()
            await self.p.wait()
            raise
    async def __aexit__(self,*args):
        if self.p.stdin:self.p.stdin.close()
        try:await asyncio.wait_for(self.p.wait(),5)
        except asyncio.TimeoutError:self.p.terminate();await self.p.wait()
    async def send(self,row):
        self.p.stdin.write((json.dumps(row)+"\n").encode());await self.p.stdin.drain()
    async def request(self,method,params):
        self.n+=1;i=self.n
        await self.send({"jsonrpc":"2.0","id":i,"method":method,"params":params})
        while True:
            line=await asyncio.wait_for(self.p.stdout.readline(),120)
            if not line:raise RuntimeError("MCP server exited")
            row=json.loads(line)
            if row.get("id")!=i:continue
            if "error" in row:raise RuntimeError("MCP request failed")
            return row["result"]
    async def call(self,name,args):
        return await self.request("tools/call",{"name":name,"arguments":args})

async def run(args):
    plans=json.loads(pathlib.Path(args.plan).read_text())
    if not isinstance(plans,dict) or not plans:raise ValueError("Plan must be keyed by request ID")
    for key,item in plans.items():
        if not isinstance(key,str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,40}",key):raise ValueError("Invalid plan ID")
        validate(item)
    out=pathlib.Path(args.out)
    out.mkdir(parents=True,exist_ok=False)
    with (out/"server.log").open("w") as err, (out/"raw.jsonl").open("w") as raw:
        async with Session(args.root,args.workspace,args.mode,err) as s:
            if args.index:
                result=await s.call("index_workspace",{"force":True})
                if result.get("isError"):raise RuntimeError("Indexing failed")
                (out/"index.json").write_text(json.dumps(result))
            status=await s.call("index_status",{})
            (out/"index_status.json").write_text(json.dumps(status))
            for tool in TOOLS:
                with (out/f"{tool}.jsonl").open("w") as final:
                    for key,item in plans.items():
                        q=validate(item);sources=[];start=time.monotonic()
                        for i,query in enumerate(q):
                            ps=parameterize(tool,item,query)
                            t=time.monotonic()
                            res=await s.call(tool,ps)
                            raw.write(json.dumps({"id":key,"tool":tool,"variant":i,"params":ps,"ms":round(1000*(time.monotonic()-t),1),"result":res},ensure_ascii=False)+"\n")
                            sources.append(normalized(tool,res))
                        result=select_union(sources,item["kind"])
                        final.write(json.dumps({"id":key,"ms":round(1000*(time.monotonic()-start),1),"result":{"results":result}},ensure_ascii=False)+"\n")
                        final.flush()
                print(tool,"completed",len(plans),flush=True)
            (out/"final_status.json").write_text(json.dumps(await s.call("index_status",{})))

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root",required=True);p.add_argument("--workspace",required=True)
    p.add_argument("--plan",required=True);p.add_argument("--out",required=True)
    p.add_argument("--mode",choices=["default","experimental"],default="default")
    p.add_argument("--index",action="store_true",help="Explicitly index authorized workspace")
    args=p.parse_args();asyncio.run(run(args))
if __name__=="__main__":main()
