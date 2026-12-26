import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe,it } from "node:test";
import { DIRS } from "../../src/shared/types.ts";
import { tempDir,mockPi,available,createSubagentExecutor,makeExecutor,installSingleExecutionHooks,readAllCallArgs } from "../support/single-execution-fixture.ts";
import { makeAgent,makeMinimalCtx,createEventBus } from "../support/helpers.ts";

describe("named OpenAI profile child dispatch", {skip:!available?"Pi packages unavailable":undefined},()=>{
	installSingleExecutionHooks();
	const id="gpt-6.2-sol";
	const models=[{provider:"openai",id},{provider:"openai--oracle",id},{provider:"openai--other",id},{provider:"test",id:"backup"}];
	for(const asyncRun of [false,true])it("dispatches the exact named profile once (async="+asyncRun+")",{skip:!createSubagentExecutor?"executor unavailable":undefined},async()=>{
		mockPi.onCall({output:"account fixture"});
		const ctx={...makeMinimalCtx(tempDir),model:models[0],modelRegistry:{getAvailable:()=>models}};
		const executor=makeExecutor([makeAgent("oracle",{model:"openai/"+id,openaiAccount:"oracle",fallbackModels:["openai--other/"+id,"test/backup"]})],{},false,undefined,true,new Map(),undefined,undefined,createEventBus());
		const result=await executor.execute("account-role",{agent:"oracle",task:"fixture",async:asyncRun},new AbortController().signal,undefined,ctx);
		assert.equal(result.isError,undefined,result.content[0]?.text);
		if(asyncRun){
			assert.ok(result.details.asyncDir);
			const statusPath=path.join(result.details.asyncDir!,"status.json"); let terminal: string|undefined;
			for(let i=0;i<400;i++){const state=JSON.parse(fs.readFileSync(statusPath,"utf8")).state;if(state!=="queued" && state!=="running"){terminal=state;break;} await new Promise(r=>setTimeout(r,25));}
			assert.equal(terminal,"complete");
			fs.rmSync(result.details.asyncDir!,{recursive:true,force:true});
			fs.rmSync(path.join(DIRS.results,result.details.asyncId+".json"),{force:true});
		}
		const args=readAllCallArgs(true);assert.equal(args.length,1);
		assert.match(args[0]![args[0]!.indexOf("--model")+1]??"",/^openai--oracle\/gpt-6\.2-sol(?::\w+)?$/);
	});
	it("does not dispatch a child when the named profile is unavailable",{skip:!createSubagentExecutor?"executor unavailable":undefined},async()=>{
		const ctx={...makeMinimalCtx(tempDir),model:models[0],modelRegistry:{getAvailable:()=>models.filter(m=>m.provider!=="openai--oracle")}};
		const executor=makeExecutor([makeAgent("oracle",{model:"openai/"+id,openaiAccount:"oracle",fallbackModels:["openai--other/"+id,"test/backup"]})],{},false,undefined,true,new Map(),undefined,undefined,createEventBus());
		try {
			const result=await executor.execute("account-missing",{agent:"oracle",task:"fixture",async:false},new AbortController().signal,undefined,ctx);
			assert.equal(result.isError,true);
			assert.match(result.content[0]?.text??"",/not logged in/);
		} catch(e){assert.match(String(e), /not logged in/);}
		assert.equal(readAllCallArgs(true).length,0);
	});

	const targets = [
		{ model: { provider: "qwen4", id: "qwen4-subagent-256k", contextWindow: 262144 }, error: "429 usage limit reached", launches: true },
		{ model: models[2]!, error: "Account fallback exhausted after the provider reached its allowance.", launches: false },
		{ model: { provider: "openai--other", id: "gpt-6.3-astra" }, error: "Account fallback exhausted after the provider reached its allowance.", launches: true },
		{ model: models[2]!, error: "429 usage limit reached", launches: true },
		{ model: models[2]!, error: "403 forbidden: rate limit access denied", launches: false },
	];
	for (const { model: target, error, launches } of targets) for (const asyncRun of [false, true]) it(`${launches ? "hands off" : "rejects handoff"} to ${target.provider} (async=${asyncRun})`, async () => {
		const primary = { provider: "openai--oracle", id };
		const model = `${primary.provider}/${primary.id}`;
		const fallback = `${target.provider}/${target.id}`;
		mockPi.onCall({ exitCode: 1, jsonl: [{ type: "message_end", message: {
			role: "assistant", content: [], model, stopReason: "error", errorMessage: error,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
		} }] });
		if (launches) mockPi.onCall({ output: "fallback fixture" });
		const ctx = { ...makeMinimalCtx(tempDir), model: primary, modelRegistry: { getAvailable: () => [primary, target] } };
		const executor = makeExecutor([makeAgent("scout", { model, fallbackModels: [fallback] })], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus());
		const result = await executor.execute("account-handoff", { agent: "scout", task: "fixture", async: asyncRun }, new AbortController().signal, undefined, ctx);
		if (asyncRun) {
			assert.ok(result.details.asyncDir);
			const statusPath = path.join(result.details.asyncDir, "status.json");
			const state = () => JSON.parse(fs.readFileSync(statusPath, "utf8")).state;
			for (let i = 0; i < 400 && ["queued", "running"].includes(state()); i++) await new Promise(r => setTimeout(r, 25));
			// The isolated test root owns cleanup; terminal status may precede
			// the runner's final artifact writes.
			assert.equal(state(), launches ? "complete" : "failed");
		}
		assert.deepEqual(readAllCallArgs(true).map(args => args[args.indexOf("--model") + 1]?.split(":")[0]), launches ? [model, fallback] : [model]);
		if (!asyncRun) assert.equal(result.isError, launches ? undefined : true, result.content[0]?.text);
	});
	for (const asyncRun of [false, true]) it("generic account exhaustion does not relaunch exhausted same-model routes (async=" + asyncRun + ")", async () => {
		const base = { provider: "openai", id };
		const alternate = { provider: "openai-codex", id };
		const distinct = { provider: "openai-codex", id: "gpt-6.3-astra" };
		const terminal = "Account fallback exhausted after the provider reached its allowance.";
		const model = `${base.provider}/${base.id}`;
		const fallback = `${distinct.provider}/${distinct.id}`;
		mockPi.onCall({ exitCode: 1, jsonl: [{ type: "message_end", message: {
			role: "assistant", content: [], model, stopReason: "error", errorMessage: terminal,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
		} }] });
		mockPi.onCall({ output: "distinct-model fixture" });
		const ctx = { ...makeMinimalCtx(tempDir), model: base, modelRegistry: { getAvailable: () => [base, alternate, distinct] } };
		const executor = makeExecutor([makeAgent("scout", { model, fallbackModels: [`${alternate.provider}/${alternate.id}`, fallback] })], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus());
		const result = await executor.execute("generic-account-exhaustion", { agent: "scout", task: "fixture", async: asyncRun }, new AbortController().signal, undefined, ctx);
		if (asyncRun) {
			assert.ok(result.details.asyncDir);
			const statusPath = path.join(result.details.asyncDir, "status.json");
			const state = () => JSON.parse(fs.readFileSync(statusPath, "utf8")).state;
			for (let i = 0; i < 400 && ["queued", "running"].includes(state()); i++) await new Promise(r => setTimeout(r, 25));
			assert.equal(state(), "complete");
		} else assert.equal(result.isError, undefined, result.content[0]?.text);
		assert.deepEqual(readAllCallArgs(true).map(args => args[args.indexOf("--model") + 1]?.split(":")[0]), [model, fallback]);
	});
	for(const asyncRun of [false,true])it("usage-limit failure is terminal (async="+asyncRun+")",{skip:!createSubagentExecutor?"executor unavailable":undefined},async()=>{
		mockPi.onCall({exitCode:1,jsonl:[{type:"message_end",message:{role:"assistant",content:[],model:"openai--oracle/"+id,stopReason:"error",errorMessage:"429 usage limit reached",usage:{input:0,output:0,cacheRead:0,cacheWrite:0,cost:{total:0}}}}]});
		const ctx={...makeMinimalCtx(tempDir),model:models[0],modelRegistry:{getAvailable:()=>models}};
		const executor=makeExecutor([makeAgent("oracle",{model:"openai/"+id,openaiAccount:"oracle",fallbackModels:["openai--other/"+id,"test/backup"]})],{},false,undefined,true,new Map(),undefined,undefined,createEventBus());
		const result=await executor.execute("account-limited",{agent:"oracle",task:"fixture",async:asyncRun},new AbortController().signal,undefined,ctx);
		if(asyncRun){
			assert.ok(result.details.asyncDir);
			const statusPath=path.join(result.details.asyncDir!,"status.json"); let terminal: string|undefined;
			for(let i=0;i<400;i++){const state=JSON.parse(fs.readFileSync(statusPath,"utf8")).state;if(state!=="queued" && state!=="running"){terminal=state;break;} await new Promise(r=>setTimeout(r,25));}
			assert.ok(terminal, "background settled");
			fs.rmSync(result.details.asyncDir!,{recursive:true,force:true});
			fs.rmSync(path.join(DIRS.results,result.details.asyncId+".json"),{force:true});
		}
		const args=readAllCallArgs(true);assert.equal(args.length,1,"no automatic retry, resume, or account fallback after usage limit");
		assert.match(args[0]![args[0]!.indexOf("--model")+1]??"",/^openai--oracle\/gpt-6\.2-sol(?::\w+)?$/);
	});
});
