import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DIRS } from "../../src/shared/types.ts";
import { describe,it } from "node:test";
import { tempDir,mockPi,available,createSubagentExecutor,makeExecutor,installSingleExecutionHooks,readAllCallArgs } from "../support/single-execution-fixture.ts";
import { makeAgent,makeMinimalCtx,createEventBus } from "../support/helpers.ts";
describe("local native child profile dispatch", {skip: !available ? "Pi packages unavailable" : undefined}, ()=>{
	installSingleExecutionHooks();
	for(const asyncWorkflow of [false,true])it("uses native solo and pair aliases on actual executor model launch (async="+asyncWorkflow+")", {skip: !createSubagentExecutor ? "executor unavailable" : undefined}, async()=>{
		for(let i=0;i<6;i++)mockPi.onCall({output:"local fixture "+i,delay:20});
		const models=[
			{provider:"qwen4",id:"qwen4",contextWindow:262144},
			{provider:"qwen4",id:"qwen4-subagent-256k",contextWindow:262144},
			{provider:"qwen4",id:"qwen4-subagents-200k",contextWindow:204800},
			{provider:"muse-local",id:"muse-glimmer",contextWindow:65536},
			{provider:"opencode-go",id:"deepseek-v4.1-flash",contextWindow:262144},
			{provider:"opencode-go",id:"glm-5.3",contextWindow:200000},
		];
		const ctx={...makeMinimalCtx(tempDir),model:models[0],modelRegistry:{getAvailable:()=>models}};
		const notices:string[]=[];
		const executor=makeExecutor([
			makeAgent("worker",{model:"qwen4/qwen4-subagent-256k",fallbackModels:["opencode-go/deepseek-v4.1-flash"]}),
			makeAgent("researcher",{model:"muse-local/muse-glimmer",fallbackModels:["opencode-go/glm-5.3"]}),
		],{},false,undefined,true,new Map(),undefined,undefined,createEventBus(),undefined,undefined,message=>{
			const m=message as {customType?:string;content?:string};
			if(m.customType==="subagent-incremental-child-notify"&&typeof m.content==="string")notices.push(m.content);
		});
		const direct=await executor.execute("direct",{agent:"worker",task:"direct",async:false},new AbortController().signal,undefined,ctx);
		assert.equal(direct.isError,undefined,direct.content[0]?.text);
		const result=await executor.execute("local-profiles", {async:asyncWorkflow,workflowScript:`
			const solo=await runs.run("solo",{agent:"worker",task:"solo"});
			const pair=await runs.all([{key:"p1",agent:"worker",task:"pair1"},{key:"p2",agent:"worker",task:"pair2"}]);
			const muse=await runs.all([{key:"m1",agent:"researcher",task:"serial1"},{key:"m2",agent:"researcher",task:"serial2"}]);
			return [solo,pair,muse];
		`},new AbortController().signal,undefined,ctx);
		assert.equal(result.isError,undefined,result.content[0]?.text);
		if (asyncWorkflow) {
			assert.ok(result.details.asyncDir);
			const statusPath=path.join(result.details.asyncDir!,"status.json");
			let terminal: string|undefined;
			for(let i=0;i<400;i++){
				const state=JSON.parse(fs.readFileSync(statusPath,"utf8")).state;
				if(state!=="queued" && state!=="running"){terminal=state;break;}
				await new Promise(r=>setTimeout(r,25));
			}
			assert.equal(terminal,"complete");
			assert.equal(notices.length,5);
			assert.deepEqual(notices.map(n=>n.match(/\*\*(.+?)\*\*/)?.[1]).sort(),["m1","m2","p1","p2","solo"]);
			fs.rmSync(result.details.asyncDir!,{recursive:true,force:true});
			fs.rmSync(path.join(DIRS.results,result.details.asyncId+".json"),{force:true});
		}
		const args=readAllCallArgs(true);
		assert.equal(args.length,6);
		const actual=args.map(a=>a[a.indexOf("--model")+1]?.replace(/:(off|minimal|low|medium|high|xhigh)$/,""));
		assert.deepEqual(actual,["qwen4/qwen4-subagent-256k","qwen4/qwen4-subagent-256k","qwen4/qwen4-subagents-200k","qwen4/qwen4-subagents-200k","muse-local/muse-glimmer","muse-local/muse-glimmer"]);
		if(!asyncWorkflow)assert.equal(result.details.results.length,5);
	});
	it("project-local role override does not silently receive the workflow root local profile",{skip: !createSubagentExecutor ? "executor unavailable" : undefined},async()=>{
		mockPi.onCall({output:"root local"});mockPi.onCall({output:"project cloud"});
		const childDir=path.join(tempDir,"other-project");fs.mkdirSync(childDir);
		const rootAgent=makeAgent("worker",{model:"qwen4/qwen4-subagent-256k"});
		const cloudAgent=makeAgent("worker",{model:"test/cloud"});
		const models=[
			{provider:"qwen4",id:"qwen4-subagent-256k",contextWindow:262144},
			{provider:"qwen4",id:"qwen4-subagents-200k",contextWindow:204800},
			{provider:"test",id:"cloud",contextWindow:64000},
		];
		const ctx={...makeMinimalCtx(tempDir),model:models[2],modelRegistry:{getAvailable:()=>models}};
		const executor=makeExecutor([rootAgent],{},false,undefined,true,new Map(),undefined,undefined,createEventBus(),cwd=>cwd===childDir?[cloudAgent]:[rootAgent]);
		const result=await executor.execute("profile-project", {async:false,workflowScript:`return await runs.all([{key:"root",agent:"worker",task:"local"},{key:"other",agent:"worker",cwd:"other-project",task:"cloud"}]);`},new AbortController().signal,undefined,ctx);
		assert.equal(result.isError,undefined,result.content[0]?.text);
		const actual=readAllCallArgs(true).map(a=>a[a.indexOf("--model")+1]?.replace(/:(off|minimal|low|medium|high|xhigh)$/,"")).sort();
		assert.deepEqual(actual,["qwen4/qwen4-subagent-256k","test/cloud"]);
	});

});
