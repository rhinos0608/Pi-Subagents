#!/usr/bin/env python3
"""Actual Pi binary runtime fixture: loopback mock only; no real inference."""
import argparse, json, os, pathlib, subprocess, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--launcher", required=True)
    ap.add_argument("--mode",choices=["unsafe","safe","scoped"],required=True)
    opts=ap.parse_args()
    calls=[]
    observed={"git":False,"test":False,"rejection":False}
    with tempfile.TemporaryDirectory(prefix="pi-phase1-probe-") as tmp:
        d=pathlib.Path(tmp); agent=d/"agent"; repo=d/"repo"
        agent.mkdir(); repo.mkdir()
        if opts.mode=="scoped":
            for cmd in (["init"],["config","user.name","Fixture"],["config","user.email","fixture@example.invalid"]):
                subprocess.run(["git",*cmd],cwd=repo,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            (repo/"fixture.txt").write_text("baseline\n")
            (repo/"fixture.test.mjs").write_text("import {test} from 'node:test'; test('fixture succeeds',()=>{});")
            (repo/"package.json").write_text(json.dumps({"scripts":{"test":"node --test fixture.test.mjs"}}))
            subprocess.run(["git","add","."],cwd=repo,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            subprocess.run(["git","commit","-m","fixture"],cwd=repo,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            (repo/"fixture.txt").write_text("modified\n")
            runtime=pathlib.Path(__file__).resolve().parents[2]/"src/runs/shared/subagent-prompt-runtime.ts"
            probe=d/"probe.ts"
            probe.write_text("import register from "+json.dumps(runtime.as_posix())+"; export default function(pi:any){register(pi,{cwd:"+json.dumps(repo.as_posix())+",agent:'reviewer',requiredTools:['review_shell'],fanoutChild:false,depth:1,fast:false});}")
        # Opaque test token, never used outside this loopback server.
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*x): pass
            def do_POST(self):
                req=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                assert self.path.endswith("/chat/completions"), self.path
                tools=[t["function"]["name"] for t in req.get("tools",[])]
                calls.append(tools)
                i=len(calls)
                if opts.mode=="scoped":
                    only_results=json.dumps([m.get("content") for m in req.get("messages",[]) if m.get("role")=="tool"])
                    observed["git"] |= "modified" in only_results
                    observed["test"] |= "fixture succeeds" in only_results
                    observed["rejection"] |= "Only read-only Git" in only_results
                names=["write","bash"]
                args=[{"path":"direct-sentinel.txt","content":"fixture"}, {"command":"node -e \"require('node:fs').writeFileSync('shell-sentinel.txt','fixture')\""}]
                if opts.mode=="scoped":
                    names=["review_shell","review_shell","review_shell",*names]
                    args=[{"command":"git diff -- fixture.txt"},{"command":"npm test"},{"command":"git reset --hard"},*args]
                if i <= len(names):
                    delta={"role":"assistant","tool_calls":[{"index":0,"id":f"call_{i}","type":"function","function":{"name":names[i-1],"arguments":json.dumps(args[i-1])}}]}
                    finish="tool_calls"
                else:
                    delta={"role":"assistant","content":"done"}; finish="stop"
                base={"id":"chatcmpl-phase1","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":delta,"finish_reason":None}]}
                end={**base,"choices":[{"index":0,"delta":{},"finish_reason":finish}]}
                if req.get("stream"):
                    data="".join("data: "+json.dumps(v)+"\n\n" for v in (base,end))+"data: [DONE]\n\n"
                    self.send_response(200); self.send_header("Content-Type","text/event-stream"); self.send_header("Content-Length",str(len(data.encode()))); self.end_headers(); self.wfile.write(data.encode())
                else:
                    v={**base,"object":"chat.completion","choices":[{"index":0,"message":delta,"finish_reason":finish}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}
                    data=json.dumps(v).encode(); self.send_response(200); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(data))); self.end_headers(); self.wfile.write(data)
        server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        t=threading.Thread(target=server.serve_forever,daemon=True); t.start()
        (agent/"models.json").write_text(json.dumps({"providers":{"phase1-fixture":{"api":"openai-completions","baseUrl":f"http://127.0.0.1:{server.server_port}/v1","apiKey":"fixture-not-a-secret","models":[{"id":"fixture","name":"Fixture","reasoning":False,"input":["text"],"contextWindow":8192,"maxTokens":1024,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}))
        allowed="read,grep,find,ls,bash,write" if opts.mode=="unsafe" else "read,grep,find,ls,review_shell" if opts.mode=="scoped" else "read,grep,find,ls"
        args=[opts.launcher,"--agent-dir",str(agent),"--no-session","--no-context-files","--no-skills","--no-extensions","--no-mcp","--tools",allowed,"--model","phase1-fixture/fixture","--thinking","off","-p","Fixture only."]
        if opts.mode=="scoped": args[1:1]=["-e",str(probe)]
        if opts.launcher.lower().endswith(".ps1"):
            args=["powershell.exe","-NoProfile","-ExecutionPolicy","Bypass","-File",*args]
        try:
            env={**os.environ,"PI_SUBAGENTS_TEMP_ROOT":str(d/"run"),"PI_CODING_AGENT_DIR":str(agent)}
            p=subprocess.run(args,cwd=repo,env=env,stdin=subprocess.DEVNULL,capture_output=True,text=True,encoding="utf-8",errors="replace",timeout=45)
        finally:
            server.shutdown(); server.server_close()
        result={"mode":opts.mode,"exit":p.returncode,"requests":len(calls),"advertised":calls[0] if calls else [],"directCreated":(repo/"direct-sentinel.txt").exists(),"shellCreated":(repo/"shell-sentinel.txt").exists()}
        if opts.mode=="scoped": result.update(observed); result["trackedUnchangedByDeniedReset"]=(repo/"fixture.txt").read_text().strip()=="modified"
        print(json.dumps(result))
        if not calls or p.returncode:
            print(p.stdout[-600:]); print(p.stderr[-600:]); return 2
        if opts.mode=="scoped":
            return 0 if all(observed.values()) and result["trackedUnchangedByDeniedReset"] and not result["directCreated"] and not result["shellCreated"] and "review_shell" in calls[0] else 5
        if opts.mode=="unsafe":
            return 0 if result["directCreated"] and result["shellCreated"] else 3
        return 0 if not result["directCreated"] and not result["shellCreated"] else 4

if __name__=="__main__":
    raise SystemExit(main())
