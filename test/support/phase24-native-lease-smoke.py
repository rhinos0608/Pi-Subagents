#!/usr/bin/env python3
"""Native Pi SDK and source CLI canary with isolated HOME and synthetic loopback gateway/model. No GPU/provider requests. Usage: python test/support/phase24-native-lease-smoke.py [repo]."""
import os,sys,pathlib,json,tempfile,subprocess,threading,shutil,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
repo=pathlib.Path(sys.argv[1]).resolve() if len(sys.argv)>1 else pathlib.Path(__file__).resolve().parents[2]; cli=repo/'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
assert cli.exists()
with tempfile.TemporaryDirectory(prefix='pi-lease-native-mock-') as tmp:
 d=pathlib.Path(tmp); agent=d/'agent'; cwd=d/'cwd'; gh=d/'.pi/qwen4-shared'; temp=d/'temp'; agent.mkdir();cwd.mkdir();gh.mkdir(parents=True);temp.mkdir()
 rows=[]; active={}; reject_background=False
 class Handler(BaseHTTPRequestHandler):
  def log_message(self,*a): pass
  def answer(self,status,obj):
   body=json.dumps(obj).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
  def do_POST(self):
   req=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
   if self.path.startswith('/lease/'):
    action=self.path.split('/')[-1]
    rows.append({'kind':'lease','action':action,'body':{k:req.get(k) for k in ('session','model','purpose','correlation_id','attempt','workload_class')}})
    assert self.headers.get('Authorization')=='Bearer synthetic-lease-key'
    sid=req['session']
    if action=='acquire':
     if reject_background and req.get('workload_class') in (2,3):self.answer(409,{'error':{'code':'background_deferred','message':'Local model background deferred: foreground demand; release to cancel'}});return
     active[sid]=req.get('model')
    elif action=='release':active.pop(sid,None)
    elif action=='renew' and sid not in active:self.answer(409,{'ok':False});return
    self.answer(200,{'ok':True});return
   if self.path!='/v1/chat/completions':self.answer(404,{'error':'unknown'});return
   sid=self.headers.get('X-Pi-Local-Lease');rows.append({'kind':'inference','validLease':sid in active,'sid':sid})
   if sid not in active:self.answer(401,{'error':{'message':'lease required'}});return
   base={'id':'synthetic','object':'chat.completion.chunk','created':1,'model':req['model'],'choices':[{'index':0,'delta':{'role':'assistant','content':'OK'},'finish_reason':None}]}
   end={**base,'choices':[{'index':0,'delta':{},'finish_reason':'stop'}]}
   data=''.join('data: '+json.dumps(x)+'\n\n' for x in (base,end))+'data: [DONE]\n\n'
   self.send_response(200); self.send_header('Content-Type','text/event-stream');self.send_header('Content-Length',str(len(data.encode())));self.end_headers();self.wfile.write(data.encode())
 server=ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
 base=f'http://127.0.0.1:{server.server_port}'
 (gh/'gateway.json').write_text(json.dumps({'baseUrl':base}),encoding='utf-8');(gh/'token').write_text('synthetic-lease-key',encoding='utf-8')
 # For Windows old gateway fallback must never use real 18090: the explicit fixture exists.
 models=[{'id':x,'name':'Fixture','reasoning':False,'input':['text'],'contextWindow':131072,'maxTokens':1024,'cost':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0}} for x in ['qwen4-128k','qwen4-subagents-128k']]
 (agent/'models.json').write_text(json.dumps({'providers':{'qwen4':{'api':'openai-completions','baseUrl':base+'/v1','apiKey':'synthetic-model-key','models':models}}}),encoding='utf-8')
 (agent/'settings.json').write_text(json.dumps({'defaultProvider':'qwen4','defaultModel':'qwen4-128k','packages':[],'extensions':[]}),encoding='utf-8')
 env={k:v for k,v in os.environ.items() if not (k.endswith('_API_KEY') or k.startswith('OPENAI_') or k.startswith('ANTHROPIC_') or k.startswith('PI_SUBAGENT_') or k.startswith('PI_LOCAL_') or k.startswith('SLEEP_'))}
 env.update({'HOME':str(d),'USERPROFILE':str(d),'PI_CODING_AGENT_DIR':str(agent),'PI_SUBAGENTS_TEMP_ROOT':str(temp),'SLEEP_LLM_INVOKED':'1','PI_SKIP_UPDATE_CHECK':'1'})
 node=shutil.which('node');assert node
 # Explicit native npm SDK CLI, candidate source only, no other model provider.
 args=[node,str(cli),'--no-session','--no-context-files','--no-skills','--no-extensions','--no-mcp','--no-tools','--extension',str(repo/'index.ts'),'--model','qwen4/qwen4-128k','--thinking','off','-p','Fixture only.']
 try:
  p=subprocess.run(args,cwd=cwd,env=env,stdin=subprocess.DEVNULL,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=35)
  lease=[r for r in rows if r['kind']=='lease']; inf=[r for r in rows if r['kind']=='inference']
  print(json.dumps({'host':'native-sdk','exit':p.returncode,'leaseActions':[r['action'] for r in lease],'class':[r['body']['workload_class'] for r in lease],'inferences':len(inf),'valid':all(r['validLease'] for r in inf),'activeAfter':len(active),'seenOK':'OK' in p.stdout}))
  if not lease or not inf or p.returncode:
   print('stderr diagnostic:',p.stderr[-500:]);print('stdout diagnostic:',p.stdout[-200:]);raise SystemExit(2)
  assert all(r['body']['workload_class']==2 for r in lease)
  assert all(r['validLease'] for r in inf) and len(active)==0
  assert lease[0]['body']['correlation_id'] and all(r['body']['correlation_id']==lease[0]['body']['correlation_id'] for r in lease)
  # Native in-process child SDK with actual foreground run entrypoint.
  rows.clear()
  env2=dict(env); env2.pop('SLEEP_LLM_INVOKED',None)
  child=d/'child.mjs'
  child.write_text('''
import {pathToFileURL} from "node:url";
import path from "node:path";
const [repo,cwd,artifacts]=process.argv.slice(2);
const imp=p=>import(pathToFileURL(path.join(repo,p)));
const {runSync}=await imp("src/runs/foreground/execution.ts");
const {createDefaultChildSessionFactory}=await imp("src/runs/shared/child-session.ts");
const {withLeaseWorkload}=await imp("src/runs/shared/inference-observation.ts");
const factory=createDefaultChildSessionFactory();
const config={name:"fixture",description:"Fixture only",systemPrompt:"",systemPromptMode:"replace",inheritGlobalContext:false,inheritProjectContext:false,inheritSkills:false,model:"qwen4/qwen4-subagents-128k",tools:[],thinking:"off"};
const availableModels=["qwen4-128k","qwen4-subagents-128k"].map(id=>({provider:"qwen4",id,fullId:"qwen4/"+id,reasoning:false,contextWindow:131072}));
try {
 const result=await withLeaseWorkload(0,()=>runSync(cwd,[config],"fixture","Reply OK",{availableModels,runId:"native-fixture-child",index:0,childSessionFactory:factory,artifactsDir:artifacts,artifactConfig:{enabled:true,includeInput:false,includeTranscript:false,includeJsonl:true},timeoutMs:15000}));
 console.log(JSON.stringify({exit:result.exitCode,model:result.model,ok:String(result.finalOutput).includes("OK"),error:result.error?String(result.error).slice(0,200):null}));
 if(result.exitCode!==0)process.exitCode=3;
}finally{await factory.dispose();}
''',encoding='utf-8')
  artifacts=d/'artifacts';artifacts.mkdir()
  cp=subprocess.run([node,'--experimental-strip-types',str(child),str(repo),str(cwd),str(artifacts)],cwd=cwd,env=env2,stdin=subprocess.DEVNULL,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=35)
  ls=[r for r in rows if r['kind']=='lease']; ii=[r for r in rows if r['kind']=='inference']
  metadata=[]
  for f in artifacts.rglob('*.jsonl'):
   for line in f.read_text(encoding='utf-8').splitlines():
    try:r=json.loads(line)
    except:continue
    if r.get('type')=='local_inference_lease':metadata.append(r)
  print(json.dumps({'nativeChildExit':cp.returncode,'leaseActions':[r['action'] for r in ls],'class':[r['body']['workload_class'] for r in ls],'purpose':[r['body']['purpose'] for r in ls],'inferences':len(ii),'valid':all(r['validLease'] for r in ii),'activeAfter':len(active),'piEvents':len(metadata),'matches':all(e.get('correlation_id')==ls[0]['body']['correlation_id'] for e in metadata) if ls else False}))
  if cp.returncode or not metadata or not ls or not ii:print('child stderr:',cp.stderr[-600:]);print('child stdout:',cp.stdout[-500:]);raise SystemExit(3)
  assert all(r['body']['purpose']=='subagent' and r['body']['workload_class']==0 for r in ls) and all(r['validLease'] for r in ii) and not active
  assert all(e.get('correlation_id')==ls[0]['body']['correlation_id'] and e.get('attempt')==ls[0]['body']['attempt'] for e in metadata)
  assert {e['action'] for e in metadata}=={'acquire','release'}, 'final lease release must reach the actual Pi artifact'
  # Second separate native process: explicit background defer, provider blocked,
  # and release once, no production gateway. Do not count blocked mock inference as real inference.
  rows.clear();reject_background=True
  p2=subprocess.run(args,cwd=cwd,env=env,stdin=subprocess.DEVNULL,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=35)
  ls=[r for r in rows if r['kind']=='lease']; ii=[r for r in rows if r['kind']=='inference']
  print(json.dumps({'deferExit':p2.returncode,'leaseActions':[r['action'] for r in ls],'inferenceRequests':len(ii),'admitted':sum(r['validLease'] for r in ii),'activeAfter':len(active),'errorMentionsDefer':'defer' in (p2.stderr+p2.stdout).lower()}))
  assert len([r for r in ls if r['action']=='acquire'])==1 and len([r for r in ls if r['action']=='release'])==1 and not active and not any(r['validLease'] for r in ii)
 finally:server.shutdown();server.server_close()
