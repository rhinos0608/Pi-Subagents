import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildInProcessChildLaunch, type BuildInProcessChildLaunchInput } from "../../src/runs/shared/child-launch.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import { SCOPED_DEPENDENCY_PROFILE_ENV } from "../../src/runs/shared/scoped-dependency-profile.ts";
import { classifyDependencyProfile, planScopedDependencyProfile, type ScopedDependencyProfileInput } from "../../src/runs/shared/scoped-dependency-profile.ts";

const staticPrompt = "Find the public route x:Q7 in the registry, imported handler and defining policy.";
const recordPrompt = "Find the index marker foo:bar, stored token and matching record.";
const input: ScopedDependencyProfileInput = {
	enabled: true, task: staticPrompt, fresh: true, local: true, agent: "scout",
	model: "qwen4-m1/qwen4-m1-128k:low", explicitToolAllowlist: true,
	effectiveToolAllowlist: ["read", "grep", "find", "inspect", "inspect_script"],
	fanoutAuthorized: false, denyExtensions: false, hasStructuredOutput: false,
};

describe("frozen scoped discovery classifier", () => {
	it("recognizes literal task families by prompt only", () => {
		assert.equal(classifyDependencyProfile(staticPrompt), "Static");
		assert.equal(classifyDependencyProfile(recordPrompt), "Record");
		assert.equal(classifyDependencyProfile(staticPrompt.toUpperCase()), "Static");
		assert.equal(classifyDependencyProfile(staticPrompt.replace("x:Q7", "x Q7")), "Contracts");
		assert.equal(classifyDependencyProfile("Trace unknown repo imported methods and policy."), "Contracts");
		assert.equal(classifyDependencyProfile(staticPrompt + " " + recordPrompt), "Static");
	});
	it("rejects excluded shapes before matching helpers", () => {
		for (const suffix of ["explicit resolver","branch return","unresolved or ambiguous","if unresolved",
			"independent known files","known range","lines 10–20 only","lines 10 - 20 only"]) {
			assert.equal(classifyDependencyProfile(staticPrompt + " " + suffix), "Contracts", suffix);
			assert.equal(classifyDependencyProfile(recordPrompt + " " + suffix), "Contracts", suffix);
		}
	});
	it("has exact independent desired profiles without environment mutation or claims of activation", () => {
		const before = {...process.env};
		const plans = [input, {...input, task: recordPrompt}, {...input, task: "Read known range."}].map(planScopedDependencyProfile);
		assert.deepEqual(plans.map(p=>p?.requested), ["Static", "Record", "Contracts"]);
		assert.deepEqual(plans.map(p=>p?.applied), ["unchanged","unchanged","unchanged"]);
		assert.deepEqual(plans.map(p=>p?.desiredFlags.PI_SMARTREAD_SCRIPT_RECORD_TRACE_V1), ["0","1","0"]);
		assert.deepEqual(plans.map(p=>p?.desiredProviderRoster.includes("inspect_dependency")), [true,true,false]);
		assert.ok(plans.every(p=>Object.isFrozen(p) && Object.isFrozen(p!.desiredFlags) && Object.isFrozen(p!.desiredProviderRoster)));
		assert.deepEqual({...process.env}, before);
		assert.deepEqual(input.effectiveToolAllowlist, ["read","grep","find","inspect","inspect_script"]);
	});
	it("fails closed for nonmatching roles, model, roster, persistence and fanout", () => {
		const cases: Partial<ScopedDependencyProfileInput>[] = [
			{enabled:false}, {fresh:false}, {local:false}, {agent:"worker"}, {agent:"discovery-scout"}, {model:"qwen4/qwen4"},
			{explicitToolAllowlist:false}, {fanoutAuthorized:true}, {denyExtensions:true}, {hasStructuredOutput:true},
			{effectiveToolAllowlist:[...input.effectiveToolAllowlist,"write"]},
			{effectiveToolAllowlist:input.effectiveToolAllowlist.filter(x=>x!=="inspect_script")},
			{effectiveToolAllowlist:[...input.effectiveToolAllowlist,"contact_supervisor"]},
		];
		for (const extra of cases) assert.equal(planScopedDependencyProfile({...input,...extra}), undefined, JSON.stringify(extra));
	});
});

describe("real native-child launch planning (no SDK session creation)", () => {
	it("leaves all runtime inputs unchanged under staged descriptors on foreground and runner", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "scoped-dependency-launch-"));
		const saved = process.env[SCOPED_DEPENDENCY_PROFILE_ENV];
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = cwd;
		try {
			const common: BuildInProcessChildLaunchInput = {
				host: "parent", cwd, childAgentName: "scout", childIndex: 0,
				sessionEnabled: false, inheritProjectContext: false,
				inheritGlobalContext: false, inheritSkills: false,
				tools: [...input.effectiveToolAllowlist], model: input.model,
				systemPrompt: "Use the bounded available tools.",
				freshDiscoveryTask: staticPrompt,
			};
			const project = (launch: ReturnType<typeof buildInProcessChildLaunch>) => ({
				tools: launch.session.tools, required: launch.config.requiredTools,
				processEnv: launch.session.processEnv, extensionPaths: launch.session.extensionPaths,
				prompt: launch.session.appendSystemPrompt, systemPrompt: launch.session.systemPrompt,
				model: launch.session.model, capability: launch.config.capabilityCeiling,
				ambient: launch.session.ambientExtensions, storage: launch.session.storage,
			});
			delete process.env[SCOPED_DEPENDENCY_PROFILE_ENV];
			const offParent = buildInProcessChildLaunch(common);
			const offRunner = buildInProcessChildLaunch({...common, host:"runner"});
			assert.equal(offParent.session.scopedDependencyProfile, undefined);
			process.env[SCOPED_DEPENDENCY_PROFILE_ENV] = "1";
			const before = {...process.env};
			const parent = buildInProcessChildLaunch(common);
			const runner = buildRunnerChildLaunch({
				agent: "scout", task: recordPrompt, tools: [...input.effectiveToolAllowlist],
				inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
				systemPrompt: common.systemPrompt,
			}, {cwd, id:"test",flatIndex:0}, {
				model: input.model, sessionEnabled:false,
				freshDiscoveryTask: recordPrompt, watchdogStatus:()=>{},
			});
			assert.equal(parent.session.scopedDependencyProfile?.requested, "Static");
			assert.equal(runner.session.scopedDependencyProfile?.requested, "Record");
			assert.equal(parent.session.scopedDependencyProfile?.applied, "unchanged");
			assert.equal(runner.session.scopedDependencyProfile?.applied, "unchanged");
			assert.deepEqual(project(parent),project(offParent));
			assert.deepEqual(project(runner),project(offRunner));
			assert.deepEqual({...process.env},before);
			assert.ok(!parent.session.tools?.includes("inspect_dependency"));
			assert.ok(!runner.config.requiredTools?.includes("inspect_dependency"));
			assert.equal(buildInProcessChildLaunch({...common,freshDiscoveryTask:undefined}).session.scopedDependencyProfile,undefined);
			assert.equal(buildInProcessChildLaunch({...common,tools:[...common.tools!,"write"]}).session.scopedDependencyProfile,undefined);
			assert.equal(buildInProcessChildLaunch({...common,capabilityCeiling:{version:1,denyExtensions:false,allowedTools:["read","grep"],sources:["test"]}}).session.scopedDependencyProfile,undefined);
			assert.equal(buildInProcessChildLaunch({...common,freshDiscoveryTask:"Read known range."}).session.scopedDependencyProfile?.requested,"Contracts");
		} finally {
			if (saved === undefined) delete process.env[SCOPED_DEPENDENCY_PROFILE_ENV]; else process.env[SCOPED_DEPENDENCY_PROFILE_ENV] = saved;
			if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = agentDir;
			fs.rmSync(cwd,{recursive:true,force:true});
		}
	});
});
