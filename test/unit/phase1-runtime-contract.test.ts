import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { captureAcceptanceReviewBinding, evaluateAcceptance, resolveEffectiveAcceptance } from "../../src/runs/shared/acceptance.ts";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { resolvePiLaunchToolPlan } from "../../src/runs/shared/child-tool-plan.ts";
import { createWorktrees, cleanupWorktrees } from "../../src/runs/shared/worktree.ts";

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function gitFixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "phase1-atlas-"));
	const repo = path.join(root,"repo");
	fs.mkdirSync(repo);
	git(repo, "init");
	git(repo, "config", "user.email", "fixture@example.invalid");
	git(repo, "config", "user.name", "Phase1 fixture");
	fs.writeFileSync(path.join(repo,"same.txt"),"baseline\n");
	git(repo,"add","same.txt");
	git(repo,"commit","-m","fixture baseline");
	return { root, repo: fs.realpathSync(repo) };
}

describe("phase1 runtime contracts", () => {
	it("narrowed reviewer allowlist keeps inspection and upward coordination without mutation", () => {
		const core = ["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"];
		const plan = resolvePiLaunchToolPlan({
			tools: ["read", "grep", "find", "ls", "watchdog_diff", "contact_supervisor"],
			agentName: "reviewer",
			hostAvailableBuiltins: core,
		});
		assert.deepEqual(plan.effectiveToolAllowlist, ["read", "grep", "find", "ls", "watchdog_diff", "contact_supervisor"]);
		for (const tool of ["write", "edit", "bash", "powershell"]) assert.ok(!plan.effectiveToolAllowlist.includes(tool));
		assert.equal(plan.fanoutAuthorized,false);
	});

	it("fresh child launch carries lineage but not a parent transcript; project context is explicit", () => {
		const parentOnly = "parent-only-7764eaa0-should-never-be-inherited";
		const parent = { sessionId: "parent-runtime-id", messages: [{ role: "user", content: parentOnly }] };
		const launch = buildInProcessChildLaunch({
			host: "parent", cwd: process.cwd(), childAgentName: "reviewer", childIndex: 0,
			sessionEnabled: false, tools: ["read","grep","find","ls"], parentSessionId: parent.sessionId,
			inheritProjectContext: true, inheritGlobalContext: false, inheritSkills: false,
			systemPrompt: "Review explicitly supplied brief.",
		});
		assert.equal(launch.session.storage.kind,"memory");
		assert.equal(launch.session.noContextFiles,false);
		assert.equal(launch.session.noSkills,true);
		assert.equal(launch.config.parentSessionId,parent.sessionId);
		assert.ok(!JSON.stringify(launch.session).includes(parentOnly));
		assert.equal("messages" in launch.session,false);
		assert.equal("forkSession" in launch.session,false);
		const explicit = buildInProcessChildLaunch({
			host: "parent", cwd: process.cwd(), childAgentName: "reviewer", childIndex: 1,
			sessionEnabled: false, parentSessionId: parent.sessionId,
			inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
			systemPrompt: "Explicit brief " + parentOnly,
		});
		assert.ok(JSON.stringify(explicit.session).includes(parentOnly));
		assert.equal(explicit.session.noContextFiles,true);
	});

	it("two actual Git worktrees can write the same file without touching each other or the parent", async () => {
		const {root,repo}=gitFixture();
		let setup: Awaited<ReturnType<typeof createWorktrees>> | undefined;
		try {
			setup=await createWorktrees(repo,"phase1-isolated",2,{provider:"native"});
			const [a,b]=setup.worktrees;
			assert.ok(a && b);
			assert.notEqual(a.agentCwd,b.agentCwd);
			fs.writeFileSync(path.join(a.agentCwd,"same.txt"),"writer A\n");
			assert.equal(fs.readFileSync(path.join(b.agentCwd,"same.txt"),"utf-8").trim(),"baseline");
			fs.writeFileSync(path.join(b.agentCwd,"same.txt"),"writer B\n");
			assert.equal(fs.readFileSync(path.join(a.agentCwd,"same.txt"),"utf-8").trim(),"writer A");
			assert.equal(fs.readFileSync(path.join(repo,"same.txt"),"utf-8").trim(),"baseline");
		} finally {
			if(setup) cleanupWorktrees(setup);
			fs.rmSync(root,{recursive:true,force:true});
		}
	});

	it("keeps missing or blocking review pending/rejected, and invalidates opt-in review after tracked/untracked changes or run mismatch", async () => {
		const {root,repo}=gitFixture();
		try {
			const acceptance=resolveEffectiveAcceptance({ agentName:"worker", task:"Change fixture",explicit:{level:"checked",review:{agent:"reviewer",required:true}},agentContract:{version:1}});
			const runId="fixture-writer";
			const base={ acceptance,output:"done",cwd:repo,reportOptional:true,runId };
			assert.equal((await evaluateAcceptance(base)).status,"review-required");
			const binding=captureAcceptanceReviewBinding(repo,runId);
			assert.ok(binding);
			assert.equal((await evaluateAcceptance({...base,reviewResult:{status:"reviewed",findings:[],binding}})).status,"reviewed");
			assert.equal((await evaluateAcceptance({...base,reviewResult:{status:"blockers",findings:[{severity:"blocker",issue:"fixture defect",rationale:"not implemented"}],binding}})).status,"rejected");
			assert.equal((await evaluateAcceptance({...base,runId:"different-writer",reviewResult:{status:"reviewed",findings:[],binding}})).status,"review-required");
			fs.writeFileSync(path.join(repo,"same.txt"),"new diff\n");
			assert.equal((await evaluateAcceptance({...base,reviewResult:{status:"reviewed",findings:[],binding}})).status,"review-required");
			const next=captureAcceptanceReviewBinding(repo,runId);
			assert.ok(next);
			fs.writeFileSync(path.join(repo,"new.txt"),"new evidence");
			assert.equal((await evaluateAcceptance({...base,reviewResult:{status:"reviewed",findings:[],binding:next}})).status,"review-required");
			// Legacy unbound callers retain their existing contract until migrated.
			assert.equal((await evaluateAcceptance({...base,reviewResult:{status:"reviewed",findings:[]}})).status,"reviewed");
		} finally { fs.rmSync(root,{recursive:true,force:true}); }
	});
});
