import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAgents, buildBuiltinOverrideConfig } from "../../src/agents/agents.ts";
import { resolveSubagentLaunchContract } from "../../src/api/preflight.ts";
import { buildModelCandidates, canStartLocalFallback, canStartNamedPrimaryFallback, resolveEffectiveSubagentModel } from "../../src/runs/shared/model-fallback.ts";
import { pinOpenAIAccountModel } from "../../src/runs/shared/openai-account.ts";

const id = "gpt-6.2-sol";
const model = (provider: string, modelId = id) => ({ provider, id: modelId, fullId: `${provider}/${modelId}` });
const available = [model("openai"), model("openai--oracle"), model("openai--other"), model("openai-codex"), model("openai-codex--oracle"), model("test", "local"), model("test", "backup")];
const opts = { openaiAccount: "oracle" };

describe("operator-owned OpenAI account pin", () => {
	it("pins native OpenAI and Codex independently and retains thinking", () => {
		assert.equal(pinOpenAIAccountModel("openai/"+id+":high", "oracle", available), "openai--oracle/"+id+":high");
		assert.equal(pinOpenAIAccountModel("openai-codex/"+id, "oracle", available), "openai-codex--oracle/"+id);
		assert.equal(pinOpenAIAccountModel(id, "oracle", available, "openai"), "openai--oracle/"+id);
		assert.equal(resolveEffectiveSubagentModel(undefined, "inherit", { provider: "openai--other", id }, available, undefined, opts), "openai--oracle/"+id);
		assert.equal(resolveEffectiveSubagentModel("openai/"+id, undefined, undefined, available, undefined, opts), "openai--oracle/"+id);
	});
	it("fails closed for missing profile, model, and ambiguous bare model", () => {
		assert.throws(() => pinOpenAIAccountModel("openai/"+id, "missing", available), /not logged in/);
		assert.throws(() => pinOpenAIAccountModel("openai-codex/"+id, "oracle", available.filter(x => x.provider !== "openai-codex--oracle")), /openai-codex--oracle/);
		assert.throws(() => pinOpenAIAccountModel(id, "oracle", available), /Ambiguous/);
		assert.throws(() => buildModelCandidates("openai/"+id, ["test/backup"], available, undefined, { openaiAccount: "missing" }), /not logged in/);
		assert.throws(() => pinOpenAIAccountModel("openai/"+id, "oracle", undefined), /not logged in/);
	});
	it("allows only a supported local child after a named primary, never another cloud route", () => {
		const local = model("qwen4", "qwen4-subagent-256k");
		const swift = model("qwen4", "qwen4-swift");
		const stock = model("qwen4", "qwen4-64k");
		const registry = [...available, local, swift, stock];
		const primary = "openai-codex--oracle/" + id;
		assert.deepEqual(buildModelCandidates(primary, [local.fullId, "test/backup"], registry), [primary, local.fullId]);
		assert.deepEqual(buildModelCandidates("openai/" + id, [local.fullId], registry, undefined, opts), ["openai--oracle/" + id, local.fullId]);
		assert.deepEqual(buildModelCandidates(primary, [swift.fullId], registry), [primary, swift.fullId]);
		assert.deepEqual(buildModelCandidates(primary, [stock.fullId], registry), [primary, stock.fullId]);
		assert.throws(() => buildModelCandidates("openai--missing/" + id, [local.fullId], registry));
		assert.deepEqual(buildModelCandidates(local.fullId, [primary, local.fullId], registry), [local.fullId]);
		assert.deepEqual(buildModelCandidates(swift.fullId, [primary, stock.fullId], registry), [swift.fullId]);
	});
	it("does not restart a partial assistant response on a local fallback", () => {
		const error = "429 usage limit reached";
		const message = { role: "assistant", stopReason: "error", errorMessage: error };
		assert.equal(canStartLocalFallback("qwen4/qwen4-subagent-256k", { error, messages: [{ ...message, content: [], usage: { output: 1 } }] }), false);
		for (const content of [[{ type: "text", text: "Partial answer" }], "Partial answer", [{ type: "toolCall" }]]) {
			assert.equal(canStartLocalFallback("qwen4/qwen4-subagent-256k", { error, messages: [{ ...message, content }] }), false);
		}
	});
	it("rejects local handoff after task work, cancellation or context overflow", () => {
		const local = "qwen4/qwen4-subagent-256k:low";
		const error = "HTTP 429";
		assert.equal(canStartLocalFallback(local, { error }), true);
		assert.equal(canStartLocalFallback(local, { error, toolCount: 1 }), false);
		assert.equal(canStartLocalFallback(local, { error, messages: [{ role: "toolResult" }] }), false);
		assert.equal(canStartLocalFallback(local, { error, taskExecutionStarted: true }), false);
		assert.equal(canStartLocalFallback(local, { error: "429 request aborted" }), false);
		assert.equal(canStartLocalFallback(local, { error: "429 context length exceeded" }), false);
		assert.equal(canStartLocalFallback("test/backup", { error }), false);
	});
	it("account pin collapses same-family fallbacks and preserves non-OpenAI candidate behavior", () => {
		assert.deepEqual(buildModelCandidates("openai/"+id, ["openai--other/"+id, "test/backup"], available, undefined, opts), ["openai--oracle/"+id]);
		assert.deepEqual(buildModelCandidates("test/local", ["test/backup", "openai/"+id, "openai--other/"+id], available, undefined, opts), ["test/local", "test/backup", "openai--oracle/"+id]);
		assert.deepEqual(buildModelCandidates("test/local", ["test/backup"], available, undefined, { openaiAccount: "not-added" }), ["test/local", "test/backup"]);
		assert.deepEqual(buildModelCandidates("openai/"+id, ["test/backup"], available), ["openai/"+id, "test/backup"]);
	});
	it("rotates a named primary to another named account, never to an arbitrary cloud route", () => {
		assert.deepEqual(buildModelCandidates("openai--oracle/"+id, ["openai--other/"+id], available), ["openai--oracle/"+id, "openai--other/"+id]);
		assert.deepEqual(buildModelCandidates("openai--oracle/"+id, ["openai--other/"+id, "test/backup"], available), ["openai--oracle/"+id, "openai--other/"+id]);
		assert.deepEqual(buildModelCandidates("openai/"+id, ["openai-codex--oracle/"+id], available, undefined, opts), ["openai--oracle/"+id, "openai-codex--oracle/"+id]);
		assert.deepEqual(buildModelCandidates("openai-codex--oracle/"+id, ["openai/"+id, "test/backup"], available), ["openai-codex--oracle/"+id]);
	});
	it("normalizes named fallbacks and skips the same account regardless of thinking", () => {
		const primary = "openai--oracle/" + id;
		const backup = "openai--other/" + id;
		const local = model("qwen4", "qwen4-subagent-256k");
		const registry = [...available, local];
		assert.deepEqual(buildModelCandidates(primary, [primary + ":high", "openai--other:" + id, local.fullId], registry), [primary, backup]);
		assert.deepEqual(buildModelCandidates(primary, [local.fullId, backup], registry), [primary, local.fullId]);
	});
	it("skips unavailable pinned fallbacks without rejecting the primary", () => {
		const primary = model("openai--oracle");
		const backup = model("openai-codex--other");
		const local = model("qwen4", "qwen4-subagent-256k");
		assert.deepEqual(buildModelCandidates(primary.fullId, [backup.fullId, local.fullId], [primary, backup, local], undefined, opts), [primary.fullId, local.fullId]);
		const cloud = model("mock", "test");
		const fallback = model("mock", "backup");
		assert.deepEqual(buildModelCandidates(cloud.fullId, [backup.fullId, fallback.fullId], [cloud, backup, fallback], undefined, opts), [cloud.fullId, fallback.fullId]);
	});
	it("does not hand off on Pi credential setup failures", () => {
		const primary = model("openai--oracle").fullId;
		for (const next of [model("openai--other").fullId, model("qwen4", "qwen4-subagent-256k").fullId]) {
			for (const error of ['No API key found for "openai--oracle". Use /login or configure an API key.', 'OAuth refresh failed for openai--oracle: service unavailable', 'API key auth failed for provider openai--oracle']) {
				assert.equal(canStartNamedPrimaryFallback(primary, next, { error }), false, error);
			}
		}
	});
	it("loads settings and preflight, supports project false, and preserves serialized config", async () => {
		const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"account-role-"));
		const old=process.env.PI_CODING_AGENT_DIR;
		const agentDir=path.join(tmp,"agent");
		const cwd=path.join(tmp,"cwd");
		fs.mkdirSync(agentDir,{recursive:true});fs.mkdirSync(cwd);
		process.env.PI_CODING_AGENT_DIR=agentDir;
		try {
			fs.writeFileSync(path.join(agentDir,"settings.json"), JSON.stringify({ subagents: { agentOverrides: { oracle: { model:"openai/"+id, "openai-account":"oracle", fallbackModels:["test/backup"] } } } }));
			const role=discoverAgents(cwd,"both").agents.find(a=>a.name==="oracle")!;
			assert.equal(role.openaiAccount,"oracle");
			assert.equal(buildBuiltinOverrideConfig(role.override!.base, role)?.["openai-account"],"oracle");
			const preflight=await resolveSubagentLaunchContract({ agent:"oracle", cwd, availableModels:available });
			assert.equal(preflight.ok,true);
			if(preflight.ok) assert.equal(preflight.contract.model, "openai--oracle/"+id+":high");
			fs.mkdirSync(path.join(cwd,".pi"));
			fs.writeFileSync(path.join(cwd,".pi","settings.json"), JSON.stringify({ subagents:{agentOverrides:{oracle:{"openai-account":false}}} }));
			assert.equal(discoverAgents(cwd,"both").agents.find(a=>a.name==="oracle")?.openaiAccount,undefined);
			fs.writeFileSync(path.join(cwd,".pi","settings.json"), JSON.stringify({ subagents:{agentOverrides:{oracle:{"openai-account":7}}} }));
			assert.throws(()=>discoverAgents(cwd,"both"), /invalid 'openai-account'/);
		} finally {
			if(old===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=old;
			fs.rmSync(tmp,{force:true,recursive:true});
		}
	});
});