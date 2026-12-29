
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const realHome=process.argv[2],repo=path.join(realHome,"pi-subagents");
const fixture=fs.mkdtempSync(path.join(os.tmpdir(),"native-account-child-"));
const agentDir=path.join(fixture,"agent"),cwd=path.join(fixture,"workspace");
fs.mkdirSync(path.join(agentDir,"extensions"),{recursive:true});fs.mkdirSync(path.join(agentDir,"account-labels"));fs.mkdirSync(cwd);
for(const n of ["oracle","other"])fs.writeFileSync(path.join(agentDir,"account-labels","openai--"+n),"");
const accounts=fs.readFileSync(path.join(realHome,".pi","agent","extensions","accounts.ts"),"utf8");
const calls=[];let limited=false;
const server=http.createServer(async(req,res)=>{
 await new Promise(resolve=>{req.on("data",()=>{});req.on("end",resolve)});
 const credential=req.headers.authorization==="Bearer sk-fixture-oracle"?"oracle":req.headers.authorization==="Bearer sk-fixture-other"?"other":"unexpected";
 calls.push(credential);
 if(credential==="unexpected"){res.writeHead(401);res.end("{}");return}
 if(limited){res.writeHead(429,{"Content-Type":"application/json"});res.end(JSON.stringify({error:{message:"usage limit reached",type:"usage_limit_reached",code:"usage_limit_reached"}}));return}
 const item={id:"msg_1",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"ACCOUNT_FIXTURE_"+credential,annotations:[]}]};
 const ev=[{type:"response.created",response:{id:"resp_1"}},{type:"response.output_item.added",output_index:0,item:{...item,content:[]}},{type:"response.output_text.delta",output_index:0,delta:"ACCOUNT_FIXTURE_"+credential},{type:"response.output_item.done",output_index:0,item},{type:"response.completed",response:{id:"resp_1",status:"completed",output:[item],usage:{input_tokens:10,output_tokens:1,total_tokens:11}}}];
 res.writeHead(200,{"Content-Type":"text/event-stream"});res.end(ev.map(x=>"data: "+JSON.stringify(x)+"\n\n").join(""));
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const base="http://127.0.0.1:"+server.address().port+"/v1";
const extensionPath=path.join(agentDir,"extensions","accounts.ts");
const simulated=accounts.replace("...m, provider:id","...m, baseUrl:"+JSON.stringify(base)+", provider:id").replace("baseUrl:native.baseUrl","baseUrl:"+JSON.stringify(base));
assert.notEqual(accounts,simulated);fs.writeFileSync(extensionPath,simulated);
const auth=path.join(agentDir,"auth.json");
function authWrite(oracle){fs.writeFileSync(auth,JSON.stringify({"openai--other":{type:"api_key",key:"sk-fixture-other"},...(oracle?{"openai--oracle":{type:"api_key",key:"sk-fixture-oracle"}}:{})}));}
authWrite(true);
fs.writeFileSync(path.join(agentDir,"settings.json"),JSON.stringify({defaultProvider:"openai--other",defaultModel:"gpt-6.2-sol",subagents:{agentOverrides:{oracle:{model:"openai/gpt-6.2-sol","openai-account":"oracle",fallbackModels:["openai--other/gpt-6.2-sol"]}}}}));
process.env.HOME=fixture;process.env.USERPROFILE=fixture;process.env.PI_CODING_AGENT_DIR=agentDir;
for(const k of Object.keys(process.env))if(k.startsWith("OPENAI_")||k.startsWith("CODEX_"))delete process.env[k];
const {discoverAgents}=await import(pathToFileURL(path.join(repo,"src/agents/agents.ts")));
const {runSync}=await import(pathToFileURL(path.join(repo,"src/runs/foreground/execution.ts")));
const {createDefaultChildSessionFactory}=await import(pathToFileURL(path.join(repo,"src/runs/shared/child-session.ts")));
const oracle=discoverAgents(cwd,"both").agents.find(x=>x.name==="oracle");assert.equal(oracle.openaiAccount,"oracle");
const availableModels=["openai--oracle","openai--other"].map(provider=>({provider,id:"gpt-6.2-sol",fullId:provider+"/gpt-6.2-sol",reasoning:true,contextWindow:200000}));
const opts={availableModels,requiredExtensions:[{id:"pi-accounts",path:extensionPath}],timeoutMs:15000};
async function run(name){const childSessionFactory=createDefaultChildSessionFactory();try{return await runSync(cwd,[oracle],"oracle","Reply with one short token",{...opts,runId:name,childSessionFactory})}finally{await childSessionFactory.dispose()}}
try{
 const ok=await run("named-account-fixture");console.log("SUCCESS",ok.exitCode,ok.model,ok.finalOutput?.slice(0,100),ok.error??"");
 assert.equal(ok.exitCode,0);assert.deepEqual(calls,["oracle"]);
 limited=true;calls.length=0;const failure=await run("named-account-limit");console.log("LIMIT",failure.exitCode,failure.model,calls, failure.error?.slice(0,200));
 assert.notEqual(failure.exitCode,0);assert.deepEqual(calls,["oracle"]);
 authWrite(false);calls.length=0;const missing=await run("named-account-child-auth-mismatch");console.log("MISSING",missing.exitCode,missing.model,calls,missing.error?.slice(0,200));assert.notEqual(missing.exitCode,0);assert.deepEqual(calls,[]);
 console.log("NATIVE SDK: exact named bearer, quota terminal, missing child auth zero requests");
}finally{server.close();fs.rmSync(fixture,{recursive:true,force:true});}
