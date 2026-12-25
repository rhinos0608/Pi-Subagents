import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync,writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {createHmac} from "node:crypto";
import {gatewayLeaseRpc,managedModel,localChildProfile,planLocalProfiles,LocalModelLease,localConcurrencyLabel} from "../../src/runs/shared/local-model-lease.ts";
const m={provider:"qwen4-m1",id:"qwen4-m1-128k"};
test("Mac profiles are serial exact-context native roles, never PC aliases",()=>{
 for(const [suffix,ctx] of [["32k",32768],["64k",65536],["96k",98304],["128k",131072]] as const){
 const ref={provider:"qwen4-m1",id:"qwen4-m1-"+suffix};
 const v=managedModel(ref)!;
 assert.equal(v.contextWindow,ctx);assert.equal(v.maxParallel,1);assert.equal(v.childSupported,true);assert.equal(v.family,"qwen4-m1");
 assert.match(localConcurrencyLabel(v),/serial only/);
 assert.equal(localChildProfile(ref.provider+"/"+ref.id,[]),ref.provider+"/"+ref.id);
 }
 assert.equal(managedModel({provider:"qwen4",id:m.id}),undefined);
 const plans=planLocalProfiles([{key:"a",params:{}},{key:"b",params:{}}],()=>managedModel(m),4);
 assert.equal(plans.get("a")?.id,m.id);assert.equal(plans.get("b")?.maxParallel,1);
});
test("Mac lease acquire, suspend, child, reacquire, checkpoint cleanup route to Mac only",async t=>{
 assert.equal(homedir(),join(process.env.PI_SUBAGENTS_TEMP_ROOT!,"home"));
 const root=join(homedir(),".pi","qwen4-shared");mkdirSync(root,{recursive:true});
 writeFileSync(join(root,"token"),"unit-test-not-secret");
 writeFileSync(join(root,"gateway.json"),JSON.stringify({baseUrl:"http://127.0.0.1:18090"}));
 writeFileSync(join(root,"m1-gateway.json"),JSON.stringify({baseUrl:"http://100.84.208.45:18091"}));
 const seen:{url:string,body:any,auth:string}[]=[];
 t.mock.method(globalThis,"fetch",async (url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
 seen.push({url:String(url),body:JSON.parse(String(init?.body)),auth:new Headers(init?.headers).get("authorization")!});
 return new Response(JSON.stringify({ok:true,checkpoint:true}));
 });
 const rpc=gatewayLeaseRpc();const parent=new LocalModelLease(rpc,"main");const child=new LocalModelLease(rpc,"subagent");
 await parent.ensure(m);const resume=await parent.suspend();await child.ensure({provider:"qwen4-m1",id:"qwen4-m1-32k"});await child.close();await resume();await parent.ensure(m);const pause=await parent.suspend();await parent.close();await pause();
 assert.deepEqual(seen.map(x=>x.url.split("/").at(-1)),["acquire","release","acquire","release","acquire","release","release"]);
 assert.ok(seen.every(x=>x.url.startsWith("http://100.84.208.45:18091/")));
 assert.ok(seen.every(x=>x.auth==="Bearer "+createHmac("sha256","unit-test-not-secret").update("qwen4-m1-gateway-v1").digest("hex")));
 assert.equal(seen[1].body.checkpoint,true);assert.equal(seen[2].body.purpose,"subagent");assert.equal(seen[6].body.model,undefined);
});
