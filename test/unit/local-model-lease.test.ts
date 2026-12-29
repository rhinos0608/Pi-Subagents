import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LocalModelLease, LocalProfileScheduler, GatewayBusy, GatewayUnavailableBeforeConnect, gatewayLeaseRpc, isProvenPreconnectFailure, managedModel, localChildProfile, configuredLocalModel, localParallelismGuidance, registerLocalModelLease, validateLocalGatewayUrl, planLocalProfiles, type LeaseRpc } from "../../src/runs/shared/local-model-lease.ts";
import { runWorkflowScript } from "../../src/workflows/scripted-workflow.ts";
import { LocalDelegation } from "../../src/runs/shared/local-delegation.ts";
import { buildModelCandidates, resolveEffectiveSubagentModel } from "../../src/runs/shared/model-fallback.ts";

const parent = { provider: "qwen4", id: "qwen4" };
const qwen = { provider: "qwen4", id: "qwen4-subagents-200k" };
const solo = { provider: "qwen4", id: "qwen4-subagent-256k" };
const profileRegistry = ["qwen4/qwen4-subagent-256k","qwen4/qwen4-subagents-200k","qwen4/qwen4-subagents-128k","qwen4/qwen4-subagents-64k","qwen4/qwen4-swift","qwen4/qwen4-swift-subagents-200k","qwen4/qwen4-swift-subagents-128k","qwen4/qwen4-swift-subagents-64k"];
const muse = { provider: "muse-local", id: "muse-glimmer" };
const cloud = { provider: "opencode-go", id: "deepseek" };
const signal = () => new AbortController().signal;
const delay = (ms=10) => new Promise(r => setTimeout(r, ms));
function ctx(model = parent, id="owner") {
	return { model, sessionManager: { getSessionId: () => id } } as unknown as ExtensionContext;
}
function reply(asyncId?: string, content="started") {
	return { content: [{ type:"text" as const, text:content }], details: {mode:"single" as const, results:[], ...(asyncId ? { asyncId } : {}) } };
}
function completion(id: string) {
	return { ...reply(undefined,"child result"), details:{...reply().details, completions:[{runId:id,success:true}] } };
}
function mockedGateway() {
	const calls: string[]=[];
	const active = new Map<string,string>();
	const pending = new Set<string>();
	let peak = 0;
	const rpc: LeaseRpc = async (action, session, model, purpose, abort) => {
		abort.throwIfAborted();
		calls.push(action+":"+purpose+":"+model+":"+session);
		if (action === "release") { active.delete(session); pending.delete(session); return; }
		if (action === "renew") { if (active.get(session) !== model) throw new Error("missing lease"); return; }
		assert.ok(model);
		if (active.get(session) === model) return;
		const limit = model === qwen.id ? 2 : 1;
		if ([...active.values()].some(m=>m!==model) || active.size>=limit) { pending.add(session); throw new GatewayBusy("busy"); }
		pending.delete(session);
		active.set(session,model);
		peak=Math.max(peak,active.size);
	};
	return { calls, active, pending, rpc, peak:()=>peak };
}

test("managed exact provider and automatic native profile, no different checkpoint substitution", () => {
	const available = [parent,qwen,solo,muse,{provider:"qwen4",id:"qwen4-swift"}].map(m=>({...m,fullId:m.provider+"/"+m.id}));
	assert.equal(localChildProfile("qwen4/qwen4:high",available),"qwen4/qwen4-subagent-256k:high");
	assert.equal(localChildProfile("muse-local/muse-glimmer-256k",available),"muse-local/muse-glimmer");
	assert.equal(localChildProfile("qwen4/qwen4-swift",available),"qwen4/qwen4-swift");
	assert.equal(localChildProfile("muse-local/muse-glimmer-image",available),"muse-local/muse-glimmer-image");
	assert.equal(localChildProfile("qwen4/qwen4",[]),"qwen4/qwen4");
	assert.equal(managedModel({provider:"other",id:qwen.id}),undefined);
	assert.equal(configuredLocalModel({model:"inherit"},parent,available)?.maxParallel,1);
	assert.equal(configuredLocalModel({model:"inherit"},parent,available)?.parallelAvailable,true);
	assert.equal(resolveEffectiveSubagentModel(undefined,"qwen4/qwen4-subagents-200k",parent,available),"qwen4/qwen4-subagents-200k");
	assert.equal(resolveEffectiveSubagentModel("qwen4/qwen4-subagents-200k",undefined,parent,available),"qwen4/qwen4-subagents-200k");
	assert.equal(configuredLocalModel({model:"muse-local/muse-glimmer"})?.maxParallel,1);
	assert.equal(configuredLocalModel({model:"qwen4/qwen4",runner:{type:"external-cli"}},parent,available),undefined);
	assert.match(localParallelismGuidance(["qwen4/qwen4-subagents-200k"],parent)!,/four children.*2 at up to 200K.*3 at up to 128K.*4 at 64K.*SERIAL/);
	assert.match(localParallelismGuidance([],parent)!,/KV checkpoint.*exact same serial model profile.*parallel-profile checkpoint falls back.*prefill/);
	assert.match(localParallelismGuidance([],parent)!,/displaces an idle serial slot.*measured prefill and checkpoint costs.*normal prefill/);
	assert.match(localParallelismGuidance(["qwen4/qwen4-subagents-200k"],cloud)!,/child waiting on a blocking supervisor decision also suspends its lease/);
	assert.equal(resolveEffectiveSubagentModel(undefined,"inherit",parent,available), "qwen4/qwen4-subagent-256k");
	assert.deepEqual(buildModelCandidates("qwen4/qwen4",["qwen4/qwen4-subagents-200k"],available),["qwen4/qwen4-subagent-256k"]);
	assert.deepEqual(buildModelCandidates("qwen4/qwen4-subagent-256k",["other/cloud"],[...available,{provider:"other",id:"cloud",fullId:"other/cloud"}]),["qwen4/qwen4-subagent-256k"]);
});

test("lease renews rather than duplicate acquisition and shuts down only its UUID", async () => {
	const gateway=mockedGateway();
	const first=new LocalModelLease(gateway.rpc,"subagent",100,1);
	const second=new LocalModelLease(gateway.rpc,"subagent",100,1);
	await Promise.all([first.ensure(qwen),second.ensure(qwen)]);
	await first.ensure(qwen);
	assert.equal(gateway.active.size,2);
	assert.notEqual(first.session,second.session);
	assert.equal(gateway.calls.filter(c=>c.startsWith("acquire:")).length,2);
	await first.close();
	assert.deepEqual([...gateway.active.keys()],[second.session]);
	await second.close();
	assert.equal(gateway.active.size,0);
});

test("suspend requests a checkpoint with the same UUID; ordinary release cleans it even while suspended", async () => {
	const releases: Array<{session:string; model:string | undefined; purpose:string; checkpoint:boolean | undefined; argCount:number}>=[];
	const rpc: LeaseRpc = async (...args) => {
		const [action, session, model, purpose, abort, checkpoint] = args;
		abort.throwIfAborted();
		if (action === "release") releases.push({session,model,purpose,checkpoint,argCount:args.length});
	};
	for (const [purpose,model] of [["main",parent],["subagent",solo],["subagent",qwen]] as const) {
		const l = new LocalModelLease(rpc,purpose,100,1);
		await l.ensure(model);
		const resume=await l.suspend(), nested=await l.suspend();
		assert.deepEqual(releases.splice(0),[{session:l.session,model:model.id,purpose,checkpoint:true,argCount:6}]);
		await nested(); await resume();
		await l.ensure(model);
		await l.release();
		assert.deepEqual(releases.splice(0),[{session:l.session,model:model.id,purpose,checkpoint:undefined,argCount:5}]);
		await l.ensure(model);
		const finish=await l.suspend();
		await l.close();
		await finish();
		assert.deepEqual(releases.splice(0),[
			{session:l.session,model:model.id,purpose,checkpoint:true,argCount:6},
			{session:l.session,model:undefined,purpose,checkpoint:undefined,argCount:5},
		]);
	}
});

test("gateway requests checkpoint only on release and extends only the checkpoint timeout", async t => {
	// The unit-test bootstrap rewrites HOME; never modify the real gateway credentials.
	assert.equal(homedir(),join(process.env.PI_SUBAGENTS_TEMP_ROOT!,"home"));
	const root=join(homedir(),".pi","qwen4-shared");
	mkdirSync(root,{recursive:true});
	writeFileSync(join(root,"gateway.json"),JSON.stringify({baseUrl:"http://127.0.0.1:18090"}));
	writeFileSync(join(root,"token"),"isolated-test-token");
	const requests: Array<{url:string;body:Record<string,unknown>}>=[], timeouts:number[]=[];
	t.mock.method(globalThis,"fetch",async (url: Parameters<typeof fetch>[0], init?:RequestInit) => {
		requests.push({url:String(url),body:JSON.parse(String(init?.body))});
		return new Response(JSON.stringify({ok:true,checkpoint:false}));
	});
	t.mock.method(AbortSignal,"timeout",(ms:number)=>{timeouts.push(ms);return signal();});
	const rpc=gatewayLeaseRpc();
	await rpc("release","lease-uuid",parent.id,"main",signal(),true);
	await rpc("release","lease-uuid",parent.id,"main",signal());
	await rpc("acquire","lease-uuid",parent.id,"main",signal(),true);
	await rpc("renew","lease-uuid",parent.id,"main",signal());
	const base={session:"lease-uuid",model:parent.id,purpose:"main"};
	assert.deepEqual(requests.map(r=>r.body),[{...base,checkpoint:true},base,base,base]);
	assert.deepEqual(requests.map(r=>r.url.split("/").at(-1)),["release","release","acquire","renew"]);
	assert.deepEqual(timeouts,[130_000,18_000,315_000,8_000]);
});

test("gateway busy retries never exceed capacity, canceled queued acquire cleans up", async () => {
	const gateway=mockedGateway();
	const first=new LocalModelLease(gateway.rpc,"subagent",500,2);
	const second=new LocalModelLease(gateway.rpc,"subagent",500,2);
	const third=new LocalModelLease(gateway.rpc,"subagent",500,2);
	await Promise.all([first.ensure(qwen), second.ensure(qwen)]);
	const pending=third.ensure(qwen);
	await delay();
	assert.equal(gateway.active.size,2);
	await first.close();
	await pending;
	assert.equal(gateway.active.size,2);
	assert.equal(gateway.peak(),2);
	await Promise.all([second.close(),third.close()]);
	const one=new LocalModelLease(gateway.rpc,"subagent",500,2);
	const two=new LocalModelLease(gateway.rpc,"subagent",500,2);
	await one.ensure(muse);
	const abort=new AbortController();
	const waiting=two.ensure(muse,abort.signal);
	await delay();
	assert.equal(gateway.pending.has(two.session),true);
	abort.abort();
	await assert.rejects(waiting);
	assert.equal(gateway.pending.has(two.session),false);
	await two.close();
	assert.deepEqual([...gateway.active.keys()],[one.session]);
	await one.close();
});

test("workflow launch scheduler permits exactly two Qwen and serial Muse, FIFO profile change", async () => {
	const scheduler=new LocalProfileScheduler();
	const a=await scheduler.acquire(managedModel(qwen),signal()), b=await scheduler.acquire(managedModel(qwen),signal());
	let third=false, serial=false;
	const m=scheduler.acquire(managedModel(muse),signal()).then(release=>{serial=true;return release;});
	const q=scheduler.acquire(managedModel(qwen),signal()).then(release=>{third=true;return release;});
	a();
	await delay();
	assert.equal(serial,false); assert.equal(third,false);
	b();
	const releaseM=await m;
	assert.equal(serial,true); assert.equal(third,false);
	releaseM();
	const releaseQ=await q; releaseQ();
	const hold=await scheduler.acquire(managedModel(muse),signal());
	const abort=new AbortController();
	const queued=scheduler.acquire(managedModel(muse),abort.signal);
	abort.abort();
	await assert.rejects(queued); hold();
});

test("main releases then two native children run and settle before main reacquires", async () => {
	const g=mockedGateway(), main=new LocalModelLease(g.rpc,"main",500,2);
	const first=new LocalModelLease(g.rpc,"subagent",500,2), second=new LocalModelLease(g.rpc,"subagent",500,2);
	await main.ensure(parent);
	let launched=false;
	const handoff=new LocalDelegation(async (id)=>{
		assert.equal(id,"child-run"); assert.equal(g.active.has(main.session),false);
		assert.equal(g.active.size,2);
		await Promise.all([first.close(),second.close()]);
		return completion(id);
	},()=>false,()=>main);
	const result=await handoff.dispatch(ctx(),{},signal(),async()=>{
		assert.equal(g.active.size,0); launched=true;
		await Promise.all([first.ensure(qwen),second.ensure(qwen)]);
		return reply("child-run");
	});
	assert.equal(launched,true);
	assert.equal(result.details.completions?.[0]?.runId,"child-run");
	assert.equal(g.active.get(main.session),parent.id);
	assert.match(result.content[1]!.text,/child result/);
	await main.close();
});

test("failed launch restores main; unconfirmed release prevents launching", async()=>{
	const g=mockedGateway(), main=new LocalModelLease(g.rpc,"main",100,1);
	await main.ensure(parent);
	const handoff=new LocalDelegation(async()=>{throw Error("unexpected")},()=>false,()=>main);
	await assert.rejects(handoff.dispatch(ctx(),{},signal(),async()=>{throw Error("launch failed")}),/launch failed/);
	assert.equal(g.active.get(main.session),parent.id);
	await main.close();
	let releaseFails=true, launched=false;
	const rpc: LeaseRpc=async (action,...args)=>{
		if (action==="release"&&releaseFails) throw Error("release not confirmed");
		return g.rpc(action,...args);
	};
	const bad=new LocalModelLease(rpc,"main",100,1);
	await bad.ensure(parent);
	const forbidden=new LocalDelegation(async()=>reply(),()=>false,()=>bad);
	await assert.rejects(forbidden.dispatch(ctx(),{},signal(),async()=>{launched=true;return reply()}),/release not confirmed/);
	assert.equal(launched,false);
	releaseFails=false;
	await bad.close();
});

test("cloud and control-only calls preserve ordinary execution",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",100,1);
	const handoff=new LocalDelegation(async()=>{throw Error("unexpected")},()=>false,()=>main);
	await main.ensure(parent);
	await handoff.dispatch(ctx(cloud),{},signal(),async()=>reply("cloud"));
	await handoff.dispatch(ctx(),{action:"status"},signal(),async()=>reply());
	assert.equal(g.calls.filter(c=>c.startsWith("release")).length,0);
	await main.close();
});

test("supervisor yield temporarily returns the GPU; next parent request waits",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",100,1);
	await main.ensure(parent);
	let pending=true, waits=0;
	const handoff=new LocalDelegation(async id=>{
		waits++;
		if(pending)return {...reply(),details:{...reply().details,wait:{reason:"supervisor_request" as const,timedOut:false as const,activeRunIds:[id],activeProviderItems:[]}}};
		assert.equal(g.active.size,0);
		return completion(id);
	},()=>pending,()=>main);
	const context=ctx();
	await handoff.dispatch(context,{},signal(),async()=>reply("run"));
	assert.equal(g.active.get(main.session),parent.id);
	await handoff.beforeRequest(context); assert.equal(waits,1);
	pending=false;
	await handoff.beforeRequest(context); assert.equal(waits,2);
	await main.ensure(parent);
	assert.equal(g.active.get(main.session),parent.id);
	await main.close();
});

test("managed headers identify a single lease, cloud requests untouched, parent child alias rejected",async()=>{
	const g=mockedGateway(),first=new LocalModelLease(g.rpc,"main",100,1);
	const handlers=new Map<string,Function>();
	registerLocalModelLease({on:(name:string,fn:Function)=>handlers.set(name,fn)} as unknown as ExtensionAPI,first,{eager:true});
	const context=ctx(), headers:Record<string,string>={};
	await handlers.get("session_start")!({},context);
	await handlers.get("before_provider_headers")!({headers},context);
	assert.equal(headers["X-Pi-Local-Lease"],first.session);
	const cloudHeaders:Record<string,string>={};
	await handlers.get("before_provider_headers")!({headers:cloudHeaders},ctx(cloud));
	assert.deepEqual(cloudHeaders,{});
	await assert.rejects(first.ensure(qwen),/reserved for subagents/);
	await assert.rejects(first.ensure(solo),/reserved for subagents/);
	await handlers.get("session_shutdown")!({},context);
	assert.equal(g.active.size,0);
	const newContext=ctx(parent,"other");
	await handlers.get("session_start")!({},newContext);
	const next:Record<string,string>={};
	await handlers.get("before_provider_headers")!({headers:next},newContext);
	assert.notEqual(next["X-Pi-Local-Lease"],first.session);
	await handlers.get("session_shutdown")!({},newContext);
});

test("one of two children asks supervisor: sibling finishes, parent answers, child resumes",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",500,2),asker=new LocalModelLease(g.rpc,"subagent",500,2),sibling=new LocalModelLease(g.rpc,"subagent",500,2);
	await main.ensure(parent);
	let question=true, childResume: (()=>Promise<void>) | undefined, resumedChild:Promise<void>|undefined;
	const context=ctx();
	const handoff=new LocalDelegation(async id=>{
		if(question) return {...reply(),details:{...reply().details,wait:{reason:"supervisor_request" as const,timedOut:false as const,activeRunIds:[id],activeProviderItems:[]}}};
		assert.equal(g.active.has(main.session),false);
		await resumedChild;
		assert.equal(g.active.get(asker.session),qwen.id);
		await asker.close();
		return completion(id);
	},()=>question,()=>main);
	const dispatch=handoff.dispatch(context,{},signal(),async()=>{
		await Promise.all([asker.ensure(qwen),sibling.ensure(qwen)]);
		childResume=await asker.suspend();
		assert.deepEqual([...g.active.keys()],[sibling.session]);
		return reply("nested-supervisor");
	});
	await delay();
	assert.equal(g.active.has(main.session),false);
	await sibling.close();
	await dispatch;
	assert.equal(g.active.get(main.session),parent.id);
	question=false;
	await childResume!();
	resumedChild=asker.ensure(qwen); // queues until main explicitly releases.
	await delay();
	assert.equal(g.active.get(main.session),parent.id);
	await handoff.beforeRequest(context);
	assert.equal(g.active.size,0);
	await main.ensure(parent);
	assert.equal(g.active.get(main.session),parent.id);
	await main.close();
});

test("aborted owned wait does not reacquire; model selection changes do not resurrect old main",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",100,1),child=new LocalModelLease(g.rpc,"subagent",100,1);
	const controller=new AbortController(), context=ctx();
	await main.ensure(parent); main.select(parent);
	let terminal=false;
	const handoff=new LocalDelegation(async id=>{
		if(!terminal){ controller.abort(); return {...reply(),isError:true}; }
		await child.close();
		return completion(id);
	},()=>false,()=>main);
	await handoff.dispatch(context,{},controller.signal,async()=>{await child.ensure(qwen);return reply("run")});
	assert.deepEqual([...g.active.keys()],[child.session]); assert.equal(handoff.hasPending(context),true);
	main.select(cloud); // stale dispatch context may still say Qwen.
	await main.reacquire(parent);
	assert.deepEqual([...g.active.keys()],[child.session]);
	terminal=true;
	await handoff.beforeRequest(context);
	assert.equal(handoff.hasPending(context),false);
	await main.reacquire(parent);
	assert.equal(g.active.size,0);
	await main.close();
});

test("header failure is fail-closed even if old main lease stays active",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",100,1);
	const handlers=new Map<string,Function>();
	registerLocalModelLease({on:(name:string,fn:Function)=>handlers.set(name,fn)} as unknown as ExtensionAPI,main,{eager:true,beforeRequest:async()=>{throw Error("handoff failed")}});
	const context=ctx(), headers:Record<string,string>={};
	await handlers.get("session_start")!({},context);
	await assert.rejects(handlers.get("before_provider_headers")!({headers},context),/handoff failed/);
	assert.equal(headers["X-Pi-Local-Lease"],"blocked-"+main.session);
	assert.equal(g.active.get(main.session),parent.id);
	await handlers.get("session_shutdown")!({},context);
});

test("unsupported child aliases fail closed without acquire or cloud fallback",async()=>{
	const g=mockedGateway(),child=new LocalModelLease(g.rpc,"subagent",100,1);
	for(const model of [{provider:"muse-local",id:"muse-glimmer-image"}]) {
		assert.equal(managedModel(model)?.childSupported,false);
		await assert.rejects(child.ensure(model),/No validated subagent profile/);
	}
	assert.equal(g.calls.length,0);
	await child.ensure({provider:"qwen4",id:"qwen4-swift"});
	assert.equal(g.calls.length,1);
	await child.close();
});

test("pending model select records next main without acquiring during handoff",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",100,1);
	const handlers=new Map<string,Function>();
	let busy=false;
	registerLocalModelLease({on:(name:string,fn:Function)=>handlers.set(name,fn)} as unknown as ExtensionAPI,main,{eager:true,canEagerSelect:()=>!busy});
	const context=ctx();
	await handlers.get("session_start")!({},context);
	const resume=await main.suspend(); busy=true;
	await handlers.get("model_select")!({model:muse},context);
	assert.equal(g.active.size,0);
	await resume(); busy=false;
	await main.reacquire(parent);
	assert.equal(g.active.get(main.session),muse.id);
	await handlers.get("model_select")!({model:cloud},context);
	assert.equal(g.active.size,0);
	await handlers.get("session_shutdown")!({},context);
});

test("actual workflow entry point schedules local roles separately from cloud",async()=>{
	let qwenActive=0,museActive=0,cloudActive=0,qwenPeak=0,musePeak=0;
	const result=await runWorkflowScript({
		script:`return await runs.all([
			{key:"q1",agent:"qwen",task:"one"},{key:"q2",agent:"qwen",task:"two"},
			{key:"q3",agent:"qwen",task:"three"},{key:"m1",agent:"muse",task:"four"},
			{key:"m2",agent:"muse",task:"five"},{key:"cloud",agent:"cloud",task:"six"}
		]);`,
		localProfile: child => child.agent==="qwen"?{...managedModel(solo)!,parallelAvailable:true,availableProfiles:profileRegistry}:child.agent==="muse"?managedModel(muse):undefined,
		async launch(key, child, _signal, admission) {
			if(key==="q1"||key==="q2"||key==="q3")assert.equal(admission.localProfile?.id,"qwen4-subagents-128k");
			if(child.agent==="qwen"){assert.equal(museActive,0);qwenPeak=Math.max(qwenPeak,++qwenActive);}
			else if(child.agent==="muse"){assert.equal(qwenActive,0);musePeak=Math.max(musePeak,++museActive);}
			else {cloudActive++;assert.ok(qwenActive>0||museActive>0);}
			await delay(25);
			if(child.agent==="qwen")qwenActive--;else if(child.agent==="muse")museActive--;else cloudActive--;
			return {key,ok:true,output:key,artifactPaths:[]};
		},
		async status(key){return {key,ok:true,output:"ok",artifactPaths:[]};},
	});
	assert.equal(qwenPeak,3); assert.equal(musePeak,1); assert.equal(cloudActive,0);
	assert.equal((result.value as unknown[]).length,6);
});

test("only trusted loopback/Tailscale origin receives local gateway token",()=>{
	assert.equal(validateLocalGatewayUrl("http://127.0.0.1:18090"),"http://127.0.0.1:18090");
	assert.equal(validateLocalGatewayUrl("http://100.64.0.1:18090"),"http://100.64.0.1:18090");
	for(const value of ["https://example.com","http://100.63.0.1","http://100.128.0.1","http://localhost:18090/v1","http://user:pass@localhost","file:///tmp/token","http://localhost/?secret=x"])assert.throws(()=>validateLocalGatewayUrl(value));
});

test("local child blocks unaudited blocking intercom ask, but not progress send",async()=>{
	const handlers=new Map<string,Function>(),g=mockedGateway();
	registerLocalModelLease({on:(name:string,fn:Function)=>handlers.set(name,fn)} as unknown as ExtensionAPI,new LocalModelLease(g.rpc,"subagent",100,1));
	const hook=handlers.get("tool_call")!;
	assert.equal((await hook({toolName:"intercom",input:{action:"ask"}},ctx(qwen))).block,true);
	assert.equal(await hook({toolName:"intercom",input:{action:"send"}},ctx(qwen)),undefined);
	assert.equal(await hook({toolName:"intercom",input:{action:"ask"}},ctx(cloud)),undefined);
});

test("cloud dispatch remains asynchronous but later local selection waits for that child",async()=>{
	const g=mockedGateway(),main=new LocalModelLease(g.rpc,"main",100,1),child=new LocalModelLease(g.rpc,"subagent",100,1);
	let waits=0;
	const handoff=new LocalDelegation(async id=>{ waits++;await child.close();return completion(id); },()=>false,()=>main);
	await handoff.dispatch(ctx(cloud),{},signal(),async()=>{await child.ensure(qwen);return reply("cloud-run")});
	assert.equal(waits,0);assert.equal(handoff.hasPending(ctx()),true);
	await handoff.beforeRequest(ctx()); assert.equal(waits,1);assert.equal(g.active.size,0);
	await main.ensure(parent);await main.close();
});

test("actual workflow holds local and global permits through delayed auto-resume",async()=>{
	let active=0,peak=0;
	const resumed:string[]=[];
	const result=await runWorkflowScript({
		script:`return await runs.all([
			{key:"one",agent:"muse",task:"one"},{key:"two",agent:"muse",task:"two"}
		]);`,
		globalConcurrencyLimit:1,
		localProfile:()=>managedModel(muse),
		async launch(key, child) {
			peak=Math.max(peak,++active);
			try {
				if (!child.resume) return {key,ok:false,output:"",artifactPaths:[],runId:"abort-"+key,error:"This operation was aborted",results:[{error:"This operation was aborted",usage:{input:0,output:0}}]} as Awaited<ReturnType<Parameters<typeof runWorkflowScript>[0]["launch"]>>;
				resumed.push(key);await delay(30);
				return {key,ok:true,output:key,artifactPaths:[],runId:"done-"+key};
			} finally {active--;}
		},
		async status(key){return {key,ok:true,output:"ok",artifactPaths:[]};},
	});
	assert.equal(peak,1);assert.deepEqual(resumed,["one","two"]);assert.equal((result.value as unknown[]).length,2);
});

test("local batch planning: exact variant and 1-4 context profiles",()=>{
	const resolve=(params:Record<string,unknown>)=>params.agent==="qwen"?{...managedModel(solo)!,parallelAvailable:true,availableProfiles:profileRegistry}:params.agent==="muse"?managedModel(muse):undefined;
	const plan=(names:string[],cap=20)=>Object.fromEntries([...planLocalProfiles(names.map((agent,index)=>({key:String(index),params:{agent}})),resolve,cap)].map(([key,profile])=>[key,profile.id]));
	assert.deepEqual(plan(["qwen"]),{"0":solo.id});
	assert.deepEqual(plan(["qwen","qwen"]),{"0":qwen.id,"1":qwen.id});
	assert.deepEqual(plan(["qwen","cloud","qwen","qwen"]),{"0":"qwen4-subagents-128k","2":"qwen4-subagents-128k","3":"qwen4-subagents-128k"});
	assert.deepEqual(plan(["qwen","muse","qwen"]),{"0":solo.id,"1":muse.id,"2":solo.id});
	assert.deepEqual(plan(["qwen","qwen"],1),{"0":solo.id,"1":solo.id});
	assert.deepEqual(plan(["qwen","qwen","qwen","qwen"]),Object.fromEntries([0,1,2,3].map(i=>[String(i),"qwen4-subagents-64k"])));
	assert.deepEqual(plan(["qwen","qwen","qwen","qwen","qwen"]),{"0":"qwen4-subagents-64k","1":"qwen4-subagents-64k","2":"qwen4-subagents-64k","3":"qwen4-subagents-64k","4":solo.id});
	const swift=managedModel({provider:"qwen4",id:"qwen4-swift"})!;
	const mix=(agents:string[])=>Object.fromEntries([...planLocalProfiles(agents.map((agent,index)=>({key:String(index),params:{agent}})),p=>p.agent==="swift"?{...swift,parallelAvailable:true,availableProfiles:profileRegistry}:resolve(p),4)].map(([key,profile])=>[key,profile.id]));
	assert.deepEqual(mix(["swift","swift","qwen","qwen"]),{"0":"qwen4-swift-subagents-200k","1":"qwen4-swift-subagents-200k","2":qwen.id,"3":qwen.id});
	const registry=["qwen4/qwen4-subagent-256k","qwen4/qwen4-subagents-200k"];
	const constrained=(n:number,cap:string,availableProfiles=registry)=>[...planLocalProfiles(Array.from({length:n},(_,i)=>({key:String(i),params:{}})),()=>({...managedModel({provider:"qwen4",id:cap})!,availableProfiles}),4).values()].map(m=>m.id);
	assert.deepEqual(constrained(3,solo.id),[qwen.id,qwen.id,solo.id]);
	assert.deepEqual(constrained(2,"qwen4-64k"),["qwen4-64k","qwen4-64k"]);
	assert.deepEqual(constrained(2,solo.id,["qwen4/qwen4-subagent-256k"]),[solo.id,solo.id]);
    assert.deepEqual([...planLocalProfiles([{key:"1",params:{}},{key:"2",params:{}}],()=>({...managedModel(solo)!,parallelAvailable:true}),4).values()].map(m=>m.id),[solo.id,solo.id]);
    const mixedCaps = ["qwen4-subagent-256k","qwen4-64k","qwen4-128k"];
    assert.deepEqual([...planLocalProfiles(mixedCaps.map((id,i)=>({key:String(i),params:{id}})),p=>({...managedModel({provider:"qwen4",id:String(p.id)})!,availableProfiles:profileRegistry}),4).values()].map(m=>m.id),Array(3).fill("qwen4-subagents-64k"));

});

test("late solo arrivals queue; an active 256K child never changes profile",async()=>{
	const g=mockedGateway(),first=new LocalModelLease(g.rpc,"subagent",500,2),late=new LocalModelLease(g.rpc,"subagent",500,2);
	await first.ensure(solo);
	const waiting=late.ensure(qwen);await delay();
	assert.deepEqual([...g.active.entries()],[[first.session,solo.id]]);
	assert.equal(g.pending.has(late.session),true);
	await first.close();await waiting;
	assert.deepEqual([...g.active.entries()],[[late.session,qwen.id]]);
	await late.close();
});

test("actual workflow serial runs.run remains solo 256K, pair admission carries 200K metadata",async()=>{
	const profiles:string[]=[];
	const result=await runWorkflowScript({
		script:`const one=await runs.run("solo",{agent:"qwen",task:"one"});
		const pair=await runs.all([{key:"p1",agent:"qwen",task:"two"},{key:"p2",agent:"qwen",task:"three"}]);
		return [one,pair];`,
		localProfile: child=>child.agent==="qwen"?{...managedModel(solo)!,parallelAvailable:true,availableProfiles:profileRegistry}:undefined,
		async launch(key,_child,_signal,admission){profiles.push(key+":"+admission.localProfile?.id);await delay(15);return {key,ok:true,output:key,artifactPaths:[]};},
		async status(key){return {key,ok:true,output:"ok",artifactPaths:[]};},
	});
	assert.deepEqual(profiles,["solo:"+solo.id,"p1:"+qwen.id,"p2:"+qwen.id]);
	assert.equal((result.value as unknown[]).length,2);
});

test("only proven preconnect failure can avoid release of a never-admitted lease",async()=>{
	for (const code of ["ECONNREFUSED","EHOSTUNREACH","ENETUNREACH","ENOTFOUND","EAI_AGAIN"]) {
		assert.equal(isProvenPreconnectFailure(new TypeError("fetch failed",{cause:Object.assign(new Error(),{code})})),true);
	}
	for (const code of ["ECONNRESET","ETIMEDOUT","UND_ERR_CONNECT_TIMEOUT"]) {
		assert.equal(isProvenPreconnectFailure(new TypeError("fetch failed",{cause:Object.assign(new Error(),{code})})),false);
	}
	assert.equal(isProvenPreconnectFailure(new AggregateError([Object.assign(new Error(),{code:"ECONNREFUSED"}),Object.assign(new Error(),{code:"ECONNRESET"})])),false);
	const calls:string[]=[];
	const lease=new LocalModelLease(async action=>{calls.push(action);if(action==="acquire")throw new GatewayUnavailableBeforeConnect("Local model gateway connection error before establishing a connection"); throw new Error("host offline");},"subagent");
	await assert.rejects(lease.ensure(solo),/connection error/);
	await lease.close();
	assert.deepEqual(calls,["acquire"]);
	let first=true;
	const afterBusy=new LocalModelLease(async action=>{calls.push(action);if(action==="release")return;if(first){first=false;throw new GatewayBusy("Local model profile busy");}throw new GatewayUnavailableBeforeConnect("Local model gateway connection error before establishing a connection");},"subagent",200,1);
	await assert.rejects(afterBusy.ensure(solo),/connection error/);
	await afterBusy.close();
	assert.deepEqual(calls.slice(1),["acquire","acquire","release"]);
});

test("overflow dispatch completes in bounded waves, both Qwen variants and serial Muse", async () => {
    const swift = managedModel({provider:"qwen4", id:"qwen4-swift"})!;
    const stock = managedModel(solo)!;
    let active = 0, peak = 0;
    let profile: string | undefined;
    const starts: string[] = [];
    const finishes: string[] = [];
    const result = await runWorkflowScript({
        script: `return await runs.all([
            {key:"s1",agent:"swift",task:"1"},{key:"s2",agent:"swift",task:"2"},{key:"s3",agent:"swift",task:"3"},{key:"s4",agent:"swift",task:"4"},{key:"s5",agent:"swift",task:"5"},
            {key:"q1",agent:"stock",task:"1"},{key:"q2",agent:"stock",task:"2"},{key:"q3",agent:"stock",task:"3"},{key:"q4",agent:"stock",task:"4"},{key:"q5",agent:"stock",task:"5"},
            {key:"m1",agent:"muse",task:"1"},{key:"m2",agent:"muse",task:"2"}]);`,
        localProfile: p => p.agent === "muse" ? managedModel(muse) : {...(p.agent === "swift" ? swift : stock),availableProfiles:profileRegistry},
        async launch(key, _child, _signal, admission) {
            const current = admission.localProfile!;
            if (active) assert.equal(profile,current.id); else profile = current.id;
            if (key === "s5") assert.equal(finishes.filter(k=>k.startsWith("s")).length,4);
            if (key === "q5") assert.equal(finishes.filter(k=>k.startsWith("q")).length,4);
            if (key === "m2") assert.ok(finishes.includes("m1"));
            starts.push(key);
            peak=Math.max(peak,++active);
            assert.ok(active<=current.maxParallel);
            await delay(25);
            active--; finishes.push(key);
            return {key,ok:true,output:key,artifactPaths:[]};
        },
        async status(key) {return {key,ok:true,output:key,artifactPaths:[]};},
    });
    assert.equal(peak,4);
    assert.equal(starts.length,12);
    assert.equal(finishes.length,12);
    assert.equal((result.value as {ok:boolean}[]).every(x=>x.ok),true);
});

test("cache replay can read only the existing, selected, unsuspended lease without acquiring or renewing", async () => {
  const g=mockedGateway(), lease=new LocalModelLease(g.rpc,"main",100,1);
  lease.select(parent);
  assert.equal(lease.cacheReplayHeader(parent),undefined);
  await lease.ensure(parent);
  const count=g.calls.length;
  assert.equal(lease.cacheReplayHeader(parent),lease.session);
  assert.equal(lease.cacheReplayHeader(muse),undefined);
  assert.equal(g.calls.length,count);
  lease.select(muse);
  assert.equal(lease.cacheReplayHeader(parent),undefined);
  lease.select(parent);
  const resume=await lease.suspend();
  assert.equal(lease.cacheReplayHeader(parent),undefined);
  await resume();
  assert.equal(lease.cacheReplayHeader(parent),undefined);
  await lease.ensure(parent);
  assert.equal(lease.cacheReplayHeader(parent),lease.session);
  await lease.close();
  assert.equal(lease.cacheReplayHeader(parent),undefined);
});
