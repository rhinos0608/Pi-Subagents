import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeInferenceObservation, declaredWorkloadClass, detachedWorkloadClass, foregroundWorkloadClass, withLeaseWorkload, type LocalInferenceEvent, type InferenceLeaseMetadata } from "../../src/runs/shared/inference-observation.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LocalDelegation } from "../../src/runs/shared/local-delegation.ts";
import { LocalModelLease, GatewayBusy, GatewayBackgroundDeferred, gatewayLeaseRpc, registerLocalModelLease, type LeaseRpc } from "../../src/runs/shared/local-model-lease.ts";
import { reconcileInferenceRecords, attachRunOutcomes } from "../../src/runs/shared/inference-reconcile.ts";
import { summarizeInferenceEvents, readInferenceSummary } from "../../src/runs/shared/inference-summary.ts";

const main = { provider: "qwen4", id: "qwen4-128k" };
const worker = { provider: "qwen4", id: "qwen4-subagents-128k" };
const signal = () => new AbortController().signal;
test("Sleep flag, detached default and awaited dependency scope are distinct", async () => {
	assert.equal(declaredWorkloadClass({ SLEEP_LLM_INVOKED: "1", PI_LOCAL_WORKLOAD_CLASS: "0" }, 0), 2);
	assert.equal(detachedWorkloadClass({}), 2);
	assert.equal(foregroundWorkloadClass({}), 0);
	assert.equal(declaredWorkloadClass({PI_LOCAL_WORKLOAD_CLASS:"3"},0),3);
	assert.equal(declaredWorkloadClass({PI_LOCAL_WORKLOAD_CLASS:"-1"},0),0);
	const [first,second] = await Promise.all([
		withLeaseWorkload(0, async () => { await Promise.resolve(); return detachedWorkloadClass({}); }),
		withLeaseWorkload(3, async () => { await Promise.resolve(); return foregroundWorkloadClass({}); }),
	]);
	assert.deepEqual([first, second],[0,3]);
	assert.equal(detachedWorkloadClass({}),2);
});
test("opaque same-run correlation, unique attempts and fresh resume epoch", () => {
	const a=makeInferenceObservation({runId:"run-private",childIndex:2,epoch:"A",attempt:1,workloadClass:0}).metadata;
	const b=makeInferenceObservation({runId:"run-private",childIndex:2,epoch:"A",attempt:2,workloadClass:0}).metadata;
	assert.equal(a.correlation_id,b.correlation_id);
	assert.deepEqual([a.attempt,b.attempt],[1,2]);
	assert.match(a.correlation_id,/^[a-f0-9]{64}$/);
	assert.notEqual(a.correlation_id,makeInferenceObservation({runId:"run-private",childIndex:2,epoch:"B",workloadClass:0}).metadata.correlation_id);
	assert.notEqual(a.correlation_id,makeInferenceObservation({runId:"run-private",childIndex:1,epoch:"A",workloadClass:0}).metadata.correlation_id);
});
test("busy retry, renew, checkpoint suspend and release keep same metadata and collector failure cannot hold lease", async () => {
	const events: LocalInferenceEvent[]=[];
	const captures: [string,InferenceLeaseMetadata|undefined][]=[];
	let busy=true, active=false;
	const rpc: LeaseRpc=async(action,session,model,purpose,abort,checkpoint,metadata)=>{
		assert.notEqual(session,metadata?.correlation_id);
		captures.push([action,metadata]);
		if(action==="acquire" && busy){ busy=false; throw new GatewayBusy(); }
		if(action==="acquire") active=true;
		if(action==="release") active=false;
	};
	const observation=makeInferenceObservation({runId:"r",childIndex:0,workloadClass:0,observe:e=>{events.push(e);throw Error("collector");}});
	const lease=new LocalModelLease(rpc,"main",100,1,observation);
	await lease.ensure(main); await lease.ensure(main);
	const resume=await lease.suspend(); assert.equal(active,false); await resume(); await lease.ensure(main);
	await lease.close(); assert.equal(active,false);
	for(const [,meta] of captures) assert.deepEqual(meta,observation.metadata);
	assert.deepEqual(events.map(e=>[e.action,e.outcome,e.checkpointRequested??false]),[["acquire","busy",false],["acquire","ok",false],["release","ok",true],["acquire","ok",false],["release","ok",false]]);
	assert.ok(events.every(e=>e.durationMs>=0 && !("session" in e)));
	assert.deepEqual(summarizeInferenceEvents(events.map(e=>JSON.stringify(e))),{attempts:1,acquired:1,released:1,uncertain:0,busy:1,deferred:0,failed:0,truncated:false,events:5});
});
test("parallel child identities and terminal interrupted release, no false reconciliation", async () => {
	const events: LocalInferenceEvent[]=[];
	const rpc: LeaseRpc=async(action)=>{if(action==="release")throw Error("unconfirmed")};
	const leases=[0,1,2].map(childIndex=>new LocalModelLease(rpc,"subagent",100,1,makeInferenceObservation({runId:"batch",epoch:"A",childIndex,workloadClass:0,observe:e=>events.push(e)})));
	await Promise.all(leases.map(l=>l.ensure(worker)));
	await Promise.allSettled(leases.map(l=>l.close()));
	const summary=summarizeInferenceEvents(events.map(e=>JSON.stringify(e)));
	assert.equal(summary.attempts,3); assert.equal(summary.acquired,3); assert.equal(summary.released,0); assert.equal(summary.uncertain,3);
});
test("actual gateway RPC adds optional metadata without changing legacy payload", async t=>{
	const root=join(homedir(),".pi","qwen4-shared");
	assert.ok(process.env.PI_SUBAGENTS_TEMP_ROOT);
	mkdirSync(root,{recursive:true});
	writeFileSync(join(root,"gateway.json"),JSON.stringify({baseUrl:"http://127.0.0.1:18090"}));
	writeFileSync(join(root,"token"),"isolated-test-token");
	const requests: Record<string,unknown>[]=[];
	t.mock.method(globalThis,"fetch",async (_url:unknown, init?:RequestInit) => {
		requests.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ok:true}));
	});
	const rpc=gatewayLeaseRpc();
	const metadata=makeInferenceObservation({ runId:"r",attempt:2,workloadClass:2}).metadata;
	await rpc("acquire","legacy",main.id,"main",signal());
	await rpc("acquire","worker",main.id,"main",signal(),undefined,metadata);
	await rpc("renew","worker",main.id,"main",signal(),undefined,metadata);
	await rpc("release","worker",main.id,"main",signal(),true,metadata);
	assert.deepEqual(requests[0],{session:"legacy",model:main.id,purpose:"main"});
	assert.deepEqual(requests[1],{session:"worker",model:main.id,purpose:"main",...metadata});
	assert.deepEqual(requests[2],requests[1]);
	assert.deepEqual(requests[3],{...requests[1],checkpoint:true});
});
test("summary deduplicates same sequence, handles bounded truncation and excludes unrelated content", () => {
	const e={type:"local_inference_lease",correlation_id:"abcd",attempt:1,sequence:1,action:"acquire",outcome:"ok"};
	const rows=[JSON.stringify({type:"message_end",secret:"private-content"}),JSON.stringify(e),JSON.stringify(e),JSON.stringify({...e,sequence:2,action:"release",outcome:"failed"})];
	const summary=summarizeInferenceEvents(rows);
	assert.equal(summary.events,2);assert.equal(summary.uncertain,1);assert.equal(summary.failed,1);
	const path=join(process.env.PI_SUBAGENTS_TEMP_ROOT!,"phase24-summary.jsonl");
	writeFileSync(path,rows.join("\n")+"\n");
	assert.equal(readInferenceSummary(path)?.events,2);
	assert.equal(readInferenceSummary(path,80)?.truncated,true);
	assert.ok(!JSON.stringify(summary).includes("private-content"));
});

test("cross-host correlation joins each attempt, deduplicates gateway requests and never invents uncached tokens",()=>{
	const pi={type:"local_inference_lease",correlation_id:"abcd",attempt:1,sequence:1,action:"acquire",outcome:"ok",subagentRunId:"run-1",subagentStepIndex:0};
	const base={schema:1,backend:"pc-cuda",boot_id:"boot",correlation_id:"abcd",attempt:1,lease_epoch:"epoch",request_seq:1};
	const gateway=[{...base,event_id:1,event:"lease_granted",wait_ms:10,cold_load_ms:8},{...base,event_id:2,event:"inference_admitted",wait_ms:3},{...base,event_id:3,event:"inference_complete",duration_ms:5,generated_tokens:7,prompt_tokens:12,complete:true},{...base,event_id:3,event:"inference_complete",duration_ms:5,generated_tokens:7,prompt_tokens:12,complete:true},{...base,event_id:4,event:"checkpoint_save",elapsed_ms:20,bytes:1234}];
	const reports=reconcileInferenceRecords([JSON.stringify(pi)],gateway.map(x=>JSON.stringify(x)));
	const r=reports[0];assert.equal(reports.length,1);assert.equal(r.requests,1);assert.equal(r.gatewayEvents,4);assert.equal(r.tokenCounters.generated_tokens.total,7);assert.equal(r.tokenCounters.uncached_prompt_tokens.total,null);assert.equal(r.checkpointBytes,1234);assert.equal(r.leaseWaitMs,10);assert.equal(r.reconciliation,"observed");
	assert.equal(reconcileInferenceRecords([JSON.stringify(pi)],[])[0].reconciliation,"missing_gateway");
	const withOutcome=attachRunOutcomes(reports,{runId:"run-1",steps:[{status:"complete",toolCount:3,durationMs:100,exitCode:0,acceptance:{status:"verified",secret:"not copied"},review:{status:"reviewed"},modelAttempts:[{success:true}]}]});
	assert.equal(withOutcome[0].stepOutcome?.verifier,"reviewed");
	assert.equal(withOutcome[0].stepOutcome?.modelAttemptSucceeded,true);
	assert.ok(!JSON.stringify(withOutcome).includes("not copied"));
	assert.equal(attachRunOutcomes(reports,{runId:"unrelated",steps:[{}]})[0].stepOutcome,null);
});

test("actual top-level lease registration sends Sleep background metadata before provider headers",async()=>{
	const rpcCalls: Array<{action:string,metadata?:InferenceLeaseMetadata}>=[];
	const obs=makeInferenceObservation({workloadClass:declaredWorkloadClass({SLEEP_LLM_INVOKED:"1"},0)});
	const lease=new LocalModelLease(async(action,_sid,_model,_purpose,_signal,_checkpoint,metadata)=>{rpcCalls.push({action,metadata});},"main",100,1,obs);
	const handlers=new Map<string,(event:any,ctx:any)=>unknown>();
	const pi={on:(name:string,callback:(event:any,ctx:any)=>unknown)=>{handlers.set(name,callback);}} as unknown as ExtensionAPI;
	registerLocalModelLease(pi,lease,{eager:true});
	const ctx={model:main,sessionManager:{getSessionId:()=>"s"},signal:signal()} as unknown as ExtensionContext;
	await handlers.get("session_start")?.({},ctx);
	const headers:Record<string,string>={};
	await handlers.get("before_provider_headers")?.({headers},ctx);
	assert.equal(headers["X-Pi-Local-Lease"],lease.session);
	await handlers.get("session_shutdown")?.({},ctx);
	assert.deepEqual(rpcCalls.map(x=>x.action),["acquire","renew","release"]);
	assert.ok(rpcCalls.every(x=>x.metadata?.workload_class===2));
});
test("managed parent actual dispatch passes awaited workload to spawned-run environment computation",async()=>{
	const lease=new LocalModelLease(async()=>{},"main",100,1,makeInferenceObservation({workloadClass:0}));
	const ctx={model:main,sessionManager:{getSessionId:()=>"parent"}} as unknown as ExtensionContext;
	const completion={content:[],details:{completions:[{runId:"child",success:true}]}} as never;
	const dispatch=new LocalDelegation(async()=>completion,()=>false,()=>lease);
	await lease.ensure(main);
	let inherited:number|undefined;
	await dispatch.dispatch(ctx,{},signal(),async()=>{
		inherited=detachedWorkloadClass({});
		return {content:[],details:{asyncId:"child"}} as never;
	});
	assert.equal(inherited,0);
	assert.equal(detachedWorkloadClass({}),2);
	await lease.close();
});

test("priority-on explicit background defer stops retries, releases the same SID and remains fail-closed on Pi header retry",async t=>{
	const root=join(homedir(),".pi","qwen4-shared");
	assert.ok(process.env.PI_SUBAGENTS_TEMP_ROOT);
	mkdirSync(root,{recursive:true});
	writeFileSync(join(root,"gateway.json"),JSON.stringify({baseUrl:"http://127.0.0.1:18090"}));
	writeFileSync(join(root,"token"),"isolated-test-token");
	const requests: Array<{action:string,body:Record<string,unknown>}>=[];
	t.mock.method(globalThis,"fetch",async (url:unknown, init?:RequestInit)=>{
		const action=String(url).split("/").at(-1)!;
		requests.push({action,body:JSON.parse(String(init?.body))});
		return action==="acquire"?new Response(JSON.stringify({error:{code:"background_deferred",message:"Local model background deferred: foreground demand; release to cancel"}}),{status:409}):new Response(JSON.stringify({ok:true}));
	});
	for(const workloadClass of [2,3] as const){
		const events:LocalInferenceEvent[]=[];
		const lease=new LocalModelLease(gatewayLeaseRpc(),"main",1000,1,makeInferenceObservation({workloadClass,observe:e=>events.push(e)}));
		const handlers=new Map<string,(event:any,ctx:any)=>unknown>();
		const pi={on:(name:string,callback:(event:any,ctx:any)=>unknown)=>handlers.set(name,callback)} as unknown as ExtensionAPI;
		registerLocalModelLease(pi,lease,{eager:true});
		const ctx={model:main,sessionManager:{getSessionId:()=>"s"},signal:signal()} as unknown as ExtensionContext;
		await assert.rejects(async()=>handlers.get("session_start")?.({},ctx),GatewayBackgroundDeferred);
		const headers:Record<string,string>={};
		await assert.rejects(async()=>handlers.get("before_provider_headers")?.({headers},ctx),GatewayBackgroundDeferred);
		assert.equal(headers["X-Pi-Local-Lease"],"blocked-"+lease.session);
		const pairs=requests.filter(r=>r.body.session===lease.session);
		assert.deepEqual(pairs.map(r=>r.action),["acquire","release"]);
		assert.equal(pairs[0].body.workload_class,workloadClass);
		assert.equal(pairs[1].body.correlation_id,pairs[0].body.correlation_id);
		assert.equal(summarizeInferenceEvents(events.map(e=>JSON.stringify(e))).deferred,1);
		await handlers.get("session_shutdown")?.({},ctx);
	}
});
test("ordinary 409 stays retryable even with background metadata; explicit defer cannot strand foreground or legacy callers",async t=>{
	const root=join(homedir(),".pi","qwen4-shared");
	mkdirSync(root,{recursive:true});
	writeFileSync(join(root,"gateway.json"),JSON.stringify({baseUrl:"http://127.0.0.1:18090"}));writeFileSync(join(root,"token"),"isolated-test-token");
	let code:string|undefined;
	t.mock.method(globalThis,"fetch",async()=>new Response(JSON.stringify({error:{code}}),{status:409}));
	const rpc=gatewayLeaseRpc();
	await assert.rejects(rpc("acquire","background",main.id,"main",signal(),undefined,makeInferenceObservation({workloadClass:2}).metadata),GatewayBusy);
	code="background_deferred";
	await assert.rejects(rpc("acquire","foreground",main.id,"main",signal(),undefined,makeInferenceObservation({workloadClass:0}).metadata),GatewayBusy);
	await assert.rejects(rpc("acquire","legacy",main.id,"main",signal()),GatewayBusy);
});
