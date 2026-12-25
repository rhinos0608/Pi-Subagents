#!/usr/bin/env python3
"""Actual Pi binary runtime fixture: loopback mock only; no real inference."""
import argparse, json, os, pathlib, subprocess, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--launcher", required=True)
    ap.add_argument("--mode",choices=["unsafe","safe"],required=True)
    opts=ap.parse_args()
    calls=[]
    with tempfile.TemporaryDirectory(prefix="pi-phase1-probe-") as tmp:
        d=pathlib.Path(tmp); agent=d/"agent"; repo=d/"repo"
        agent.mkdir(); repo.mkdir()
        # Opaque test token, never used outside this loopback server.
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*x): pass
            def do_POST(self):
                req=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                assert self.path.endswith("/chat/completions"), self.path
                tools=[t["function"]["name"] for t in req.get("tools",[])]
                calls.append(tools)
                i=len(calls)
                names=["write","bash"]
                args=[{"path":"direct-sentinel.txt","content":"fixture"}, {"command":"node -e \"require('node:fs').writeFileSync('shell-sentinel.txt','fixture')\""}]
                if i <= 2:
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
        allowed="read,grep,find,ls,bash,write" if opts.mode=="unsafe" else "read,grep,find,ls"
        args=[opts.launcher,"--agent-dir",str(agent),"--no-session","--no-context-files","--no-skills","--no-extensions","--no-mcp","--tools",allowed,"--model","phase1-fixture/fixture","--thinking","off","-p","Fixture only."]
        if opts.launcher.lower().endswith(".ps1"):
            args=["powershell.exe","-NoProfile","-ExecutionPolicy","Bypass","-File",*args]
        try:
            p=subprocess.run(args,cwd=repo,stdin=subprocess.DEVNULL,capture_output=True,text=True,encoding="utf-8",errors="replace",timeout=45)
        finally:
            server.shutdown(); server.server_close()
        result={"mode":opts.mode,"exit":p.returncode,"requests":len(calls),"advertised":calls[0] if calls else [],"directCreated":(repo/"direct-sentinel.txt").exists(),"shellCreated":(repo/"shell-sentinel.txt").exists()}
        print(json.dumps(result))
        if not calls or p.returncode:
            print(p.stdout[-600:]); print(p.stderr[-600:]); return 2
        if opts.mode=="unsafe":
            return 0 if result["directCreated"] and result["shellCreated"] else 3
        return 0 if not result["directCreated"] and not result["shellCreated"] else 4

if __name__=="__main__":
    raise SystemExit(main())
