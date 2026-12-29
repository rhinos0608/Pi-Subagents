import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ChildSession, ChildSessionEvent, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { runSingleStepInner } from "../../src/runs/background/subagent-runner.ts";
import type { RunnerSubagentStep } from "../../src/runs/shared/parallel-utils.ts";
import { makeAgent } from "../support/helpers.ts";

const inherited = { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } as unknown as AgentMessage;
const liveMessage = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", model: "mock/test", usage: { input: 1, output: 1 } } as unknown as AgentMessage;
const persistedMessage = { ...liveMessage, timestamp: 2 } as unknown as AgentMessage;

/**
 * Scripted factory driving the REAL dispatch loops. `createErrors` is shifted
 * once per child creation: entries reject creation (a session that never
 * existed — zero tool/message progress), exhaustion runs the success stub.
 */
function scriptedFactory(createErrors: unknown[] = [], promptError?: unknown): ChildSessionFactory & { creates: () => number } {
	let creates = 0;
	const factory: ChildSessionFactory = {
		async create() {
			creates++;
			const failure = createErrors.shift();
			if (failure !== undefined) throw failure;
			const listeners = new Set<(event: ChildSessionEvent) => void>();
			let terminal: readonly AgentMessage[] = [inherited];
			return {
				subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
				async prompt() {
					for (const listener of listeners) listener({ type: "message_end", message: liveMessage } as ChildSessionEvent);
					terminal = [inherited, persistedMessage];
					if (promptError !== undefined) throw promptError;
				},
				async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
				get messages() { return terminal; },
				get sessionFile() { return undefined; },
				get sessionId() { return "retry-test"; },
				get modelId() { return "mock/test"; },
			} satisfies ChildSession;
		},
		async dispose() {},
	};
	return Object.assign(factory, { creates: () => creates });
}

describe("model retry dispatch loops", () => {
	it("foreground: retries the same candidate twice, then advances and succeeds", async () => {
		const agent = makeAgent("worker", { model: "mock/test", fallbackModels: ["mock/fallback"] });
		const factory = scriptedFactory([new Error("503 Service Unavailable"), new Error("503 Service Unavailable"), new Error("503 Service Unavailable")]);
		const result = await runSync(process.cwd(), [agent], "worker", "retry dispatch", {
			acceptance: false,
			childSessionFactory: factory,
		});
		assert.equal(factory.creates(), 4);
		assert.equal(result.exitCode, 0);
		assert.equal(result.modelAttempts?.length, 4);
		assert.deepEqual(result.attemptedModels, ["mock/test", "mock/test", "mock/test", "mock/fallback"]);
		assert.ok(result.modelAttempts?.slice(0, 3).every((attempt) => attempt.success === false));
		assert.equal(result.modelAttempts?.[3]?.success, true);
	});

	const terminal = "Account fallback exhausted after the provider reached its allowance.";
	for (const foreground of [true, false]) {
		it(`${foreground ? "foreground" : "background"}: terminal account walk skips every same-model OpenAI route and advances once to distinct model`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-exhausted-account-"));
			const candidates = ["openai/gpt-6.2-sol", "openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.3-astra"];
			const factory = scriptedFactory([new Error(terminal)]);
			const result = foreground
				? await runSync(dir, [makeAgent("worker", { model: candidates[0], fallbackModels: candidates.slice(1) })], "worker", "terminal account fixture", { acceptance: false, childSessionFactory: factory })
				: await runSingleStepInner({ agent: "worker", task: "terminal account fixture", cwd: dir, modelCandidates: candidates }, {
					previousOutput: "", placeholder: "", cwd: dir, sessionEnabled: false,
					id: "terminal-account", flatIndex: 0, flatStepCount: 1, outputFile: join(dir, "out.log"), childSessions: factory,
				});
			assert.equal(factory.creates(), 2);
			assert.equal(result.exitCode, 0);
			assert.deepEqual(result.attemptedModels, [candidates[0], candidates[2]]);
			assert.equal(result.modelAttempts?.length, 2);
		});
		it(`${foreground ? "foreground" : "background"}: terminal account walk with only same-model routes starts one child`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-exhausted-account-"));
			const candidates = ["openai-codex/gpt-6.2-sol", "openai/gpt-6.2-sol"];
			const factory = scriptedFactory([new Error(terminal)]);
			const result = foreground
				? await runSync(dir, [makeAgent("worker", { model: candidates[0], fallbackModels: candidates.slice(1) })], "worker", "terminal account fixture", { acceptance: false, childSessionFactory: factory })
				: await runSingleStepInner({ agent: "worker", task: "terminal account fixture", cwd: dir, modelCandidates: candidates }, {
					previousOutput: "", placeholder: "", cwd: dir, sessionEnabled: false,
					id: "terminal-account", flatIndex: 0, flatStepCount: 1, outputFile: join(dir, "out.log"), childSessions: factory,
				});
			assert.equal(factory.creates(), 1);
			assert.equal(result.exitCode, 1);
			assert.equal(result.modelAttempts?.length, 1);
		});
	}

	it("foreground: cancellation during a named fallback's creation prevents prompting", async () => {
		const primary = "openai--first/gpt-6.2-sol";
		const backup = "openai--second/gpt-6.2-sol";
		const controller = new AbortController();
		const launches: (string | undefined)[] = [];
		let prompted = false;
		let disposed = false;
		const factory: ChildSessionFactory = {
			async create(input) {
				launches.push(input.model);
				if (launches.length === 1) throw new Error("429 usage limit reached");
				controller.abort();
				return {
					subscribe: () => () => {}, async prompt() { prompted = true; },
					async steer() {}, async followUp() {}, async abort() {}, async dispose() { disposed = true; },
					messages: [], sessionFile: undefined, sessionId: "cancelled-fallback", modelId: backup,
				};
			},
			async dispose() {},
		};
		const agent = makeAgent("worker", { model: primary, fallbackModels: [backup] });
		await runSync(process.cwd(), [agent], "worker", "cancel during fallback", {
			acceptance: false, childSessionFactory: factory, signal: controller.signal,
		});
		assert.deepEqual(launches, [primary, backup]);
		assert.equal(prompted, false);
		assert.equal(disposed, true);
	});

	it("foreground: a task-level tool failure is terminal and never advances", async () => {
		const agent = makeAgent("worker", { model: "mock/test", fallbackModels: ["mock/fallback"] });
		const factory = scriptedFactory([], new Error("read failed (exit 1): no such file"));
		const result = await runSync(process.cwd(), [agent], "worker", "failing task", {
			acceptance: false,
			childSessionFactory: factory,
		});
		assert.equal(factory.creates(), 1);
		assert.equal(result.exitCode, 1);
		assert.equal(result.modelAttempts?.length, 1);
		assert.deepEqual(result.attemptedModels, ["mock/test"]);
	});

	it("background: exhausts all candidates with three attempts each", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-model-retry-"));
		const factory = scriptedFactory();
		const step: RunnerSubagentStep = {
			agent: "worker",
			task: "exhaust dispatch",
			cwd: dir,
			modelCandidates: ["mock/a", "mock/b"],
		};
		const failing: ChildSessionFactory = {
			async create(): Promise<ChildSession> { throw new Error("503 Service Unavailable"); },
			async dispose() {},
		};
		const result = await runSingleStepInner(step, {
			previousOutput: "",
			placeholder: "",
			cwd: dir,
			sessionEnabled: false,
			id: "retry-exhaust",
			flatIndex: 0,
			flatStepCount: 1,
			outputFile: join(dir, "out.log"),
			childSessions: failing,
		});
		assert.equal(factory.creates(), 0);
		assert.equal(result.exitCode, 1);
		assert.equal(result.modelAttempts?.length, 6);
		assert.deepEqual(result.attemptedModels, ["mock/a", "mock/a", "mock/a", "mock/b", "mock/b", "mock/b"]);
		assert.match(result.output ?? "", /\[exhausted\]/);
	});

	it("background: advances after three failures, then succeeds", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-model-retry-"));
		const factory = scriptedFactory([new Error("503 Service Unavailable"), new Error("503 Service Unavailable"), new Error("503 Service Unavailable")]);
		const step: RunnerSubagentStep = {
			agent: "worker",
			task: "retry dispatch",
			cwd: dir,
			modelCandidates: ["mock/a", "mock/b"],
		};
		const result = await runSingleStepInner(step, {
			previousOutput: "",
			placeholder: "",
			cwd: dir,
			sessionEnabled: false,
			id: "retry-advance",
			flatIndex: 0,
			flatStepCount: 1,
			outputFile: join(dir, "out.log"),
			childSessions: factory,
		});
		assert.equal(factory.creates(), 4);
		assert.equal(result.exitCode, 0);
		assert.equal(result.modelAttempts?.length, 4);
		assert.deepEqual(result.attemptedModels, ["mock/a", "mock/a", "mock/a", "mock/b"]);
		assert.equal(result.modelAttempts?.[3]?.success, true);
	});
});

import { LocalModelLease, GatewayBusy, GatewayUnavailableBeforeConnect, managedModelReference, type LeaseRpc } from "../../src/runs/shared/local-model-lease.ts";
import { buildModelCandidates } from "../../src/runs/shared/model-fallback.ts";

const qwenLocal = "qwen4/qwen4-subagent-256k";
const museLocal = "muse-local/muse-glimmer";
const deepseekCloud = "opencode-go/deepseek-v4.1-flash";
const glmCloud = "opencode-go/glm-5.3";

function localFallbackFixture(mode: "failure"|"busy"|"release-failure"|"abort"|"offline", local: string, fallback: string, abort?: AbortController) {
	const calls: string[] = [];
	const active = new Set<string>();
	const rpc: LeaseRpc = async (action, session, _model) => {
		if (action === "acquire") {
			if (mode === "busy") throw new GatewayBusy("Local model profile busy");
			if (mode === "offline") throw new GatewayUnavailableBeforeConnect("Local model gateway connection error before establishing a connection");
			assert.equal(active.size,0,"must not duplicate local workers");
			active.add(session);
		}
		if (action === "release") {
			if (mode === "release-failure" || mode === "offline") throw new Error("mock release transport failure");
			active.delete(session);
		}
	};
	const factory: ChildSessionFactory = {
		async create(launch) {
			const model = launch.model!;
			calls.push(model);
			assert.equal(active.size,0,"previous lease must have been released before next attempt");
			const managed = managedModelReference(model);
			const lease = new LocalModelLease(rpc,"subagent",0,1);
			let failedRelease = false;
			let messages: readonly AgentMessage[] = [];
			const listeners = new Set<(event: ChildSessionEvent) => void>();
			let canceled = false;
			return {
				subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
				async prompt() {
					if (managed) {
						await lease.ensure(managed);
						if (mode === "abort") { abort?.abort(); canceled = true; }
						throw new Error(canceled ? "503 connection aborted by user" : "503 Service Unavailable");
					}
					assert.equal(model, fallback);
					assert.equal(active.size,0,"cloud fallback must not retain the GPU");
					const message = {...liveMessage, model} as AgentMessage;
					messages = [message];
					for(const listener of listeners) listener({type:"message_end",message} as ChildSessionEvent);
				},
				async steer(){}, async followUp(){}, async abort(){ await lease.close().catch(()=>{}); },
				async dispose(){try{await lease.close();}catch{failedRelease=true;}},
				get localLeaseReleaseFailed(){return failedRelease;},
				get messages(){return messages;}, get sessionFile(){return undefined;}, get sessionId(){return "local-fallback-fixture";}, get modelId(){return model;},
			};
		},
		async dispose(){},
	};
	return {factory,calls,active,local,fallback};
}

describe("managed local children never switch model after failure",()=>{
	it("keeps exact configured cloud routes, no implicit fallback or alternate local profile",()=>{
		assert.deepEqual(buildModelCandidates(qwenLocal,[deepseekCloud,"qwen4/qwen4-subagents-200k"],undefined),[qwenLocal]);
		assert.deepEqual(buildModelCandidates(museLocal,[glmCloud],undefined),[museLocal]);
		assert.deepEqual(buildModelCandidates(qwenLocal,undefined,undefined),[qwenLocal]);
		const available = [qwenLocal,deepseekCloud,"qwen4/qwen4-subagents-200k"].map(fullId=>({fullId,provider:fullId.split("/")[0]!,id:fullId.split("/")[1]!}));
		assert.deepEqual(buildModelCandidates("qwen4-subagent-256k",[deepseekCloud,"qwen4/qwen4-subagents-200k"],available),[qwenLocal]);
		assert.deepEqual(buildModelCandidates("qwen4/qwen4-swift",[deepseekCloud],undefined),["qwen4/qwen4-swift"]);
	});
	for(const [local,fallback] of [[qwenLocal,deepseekCloud],[museLocal,glmCloud]]) {
		it("foreground: releases each "+local+" failed attempt without cloud fallback",async()=>{
			const g=localFallbackFixture("failure",local!,fallback!);
			const result=await runSync(process.cwd(),[makeAgent("worker",{model:local,fallbackModels:[fallback!]})],"worker","local fallback",{acceptance:false,childSessionFactory:g.factory});
			assert.deepEqual(g.calls,[local,local,local]);
			assert.equal(g.active.size,0);
			assert.notEqual(result.exitCode,0);
		});
	}
	for(const mode of ["busy","release-failure","abort"] as const) {
		it("foreground: "+mode+" never launches a cloud fallback",async()=>{
			const abort=new AbortController();
			const g=localFallbackFixture(mode,qwenLocal,deepseekCloud,abort);
			const result=await runSync(process.cwd(),[makeAgent("worker",{model:qwenLocal,fallbackModels:[deepseekCloud]})],"worker","local fallback",{acceptance:false,childSessionFactory:g.factory,signal:abort.signal});
			assert.deepEqual(g.calls,[qwenLocal]);
			if(mode!=="release-failure") assert.equal(g.active.size,0);
			if(mode==="release-failure") assert.match(result.error??"",/release not confirmed/);
		});
	}
	for(const mode of ["failure","busy","release-failure","offline"] as const) {
		it("background: "+mode+" never launches a cloud route",async()=>{
			const g=localFallbackFixture(mode,museLocal,glmCloud);
			const dir=mkdtempSync(join(tmpdir(),"pi-local-retry-"));
			const result=await runSingleStepInner({agent:"reviewer",task:"local fallback",cwd:dir,modelCandidates:[museLocal,glmCloud]},{
				previousOutput:"",placeholder:"",cwd:dir,sessionEnabled:false,id:"local-retry",flatIndex:0,flatStepCount:1,outputFile:join(dir,"out.log"),childSessions:g.factory});
			assert.deepEqual(g.calls, mode==="failure"||mode==="offline"?[museLocal,museLocal,museLocal]:[museLocal]);
			if(mode!=="release-failure") assert.equal(g.active.size,0);
			if(mode==="failure"||mode==="offline") assert.notEqual(result.exitCode,0);
		});
	}
});
