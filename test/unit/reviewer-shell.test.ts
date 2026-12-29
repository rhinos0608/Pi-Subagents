import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { describe,it } from "node:test";
import { createReviewerShellTool, planReviewerCommand, prepareReadOnlyGitInvocation, reviewerCommandEnv, REVIEW_SHELL_TOOL } from "../../src/runs/shared/reviewer-shell.ts";
import { resolvePiLaunchToolPlan } from "../../src/runs/shared/child-tool-plan.ts";
import registerSubagentPromptRuntime from "../../src/runs/shared/subagent-prompt-runtime.ts";

function fixture() {
	const root=fs.mkdtempSync(path.join(os.tmpdir(),"review-shell-test-"));
	const git=(...args:string[])=>execFileSync("git",args,{cwd:root,stdio:"ignore"});
	git("init");git("config","user.name","Review fixture");git("config","user.email","fixture@example.invalid");
	fs.writeFileSync(path.join(root,"fixture.txt"),"original\n");
	fs.writeFileSync(path.join(root,"fixture.test.mjs"),"import { test } from 'node:test'; import assert from 'node:assert/strict'; test('fixture succeeds',()=>assert.equal(1,1));\n");
	fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({scripts:{test:"npm run test:unit","test:unit":"node --test fixture.test.mjs","test:integration":"node --test fixture.test.mjs; touch bad.txt","test:all":"node fixture.test.mjs --test",pretest:"node -e malicious"}}));
	git("add",".");git("commit","-m","fixture");
	return root;
}
describe("review shell",()=>{
	it("blocks command injection, Git mutation/options/path escapes and arbitrary scripts",()=>{
		const root=fixture();
		try{
			for(const cmd of [
				"git status; touch bad.txt","git status && git reset --hard","git status | cat","git status > bad.txt","git status\nwhoami","git status $(id)","git status `id`","git status & echo",
				"git -C /tmp status","git --git-dir=evil status","git -c alias.status=x status","git add .","git commit -m x","git checkout HEAD","git clean -f","git diff --no-index x y",
				"git diff --output=bad.txt","git diff --ext-diff","git log --textconv","git show --format=x","git status -- ../outside","git diff -- C:/Windows","git diff -- /tmp",
				"git diff -- :(glob)**","npm run build","npm run test:integration","npm run test:all","npm test -- --help","python -c print(1)","pytest --override-ini=x","cargo test --manifest-path ../outside","go test ../outside",
			])assert.throws(()=>planReviewerCommand(root,cmd),undefined,cmd);
			assert.equal(fs.existsSync(path.join(root,"bad.txt")),false);
		}finally{fs.rmSync(root,{recursive:true,force:true});}
	});
	it("runs bounded Git inspection and a real local Node test through registered reviewer tool",async()=>{
		const root=fixture();
		try{
			const registered:any[]=[];
			const pi=new Proxy({registerTool:(t:any)=>registered.push(t),on(){},events:{on(){},emit(){}}},{get(t,k){return k in t?(t as any)[k]:()=>undefined;}});
			registerSubagentPromptRuntime(pi as never,{cwd:root,agent:"reviewer",requiredTools:[REVIEW_SHELL_TOOL],fanoutChild:false,depth:1,fast:false});
			const tool=registered.find(x=>x.name===REVIEW_SHELL_TOOL);
			assert.ok(tool,"actual child runtime registered scoped test/Git tool");
			fs.writeFileSync(path.join(root,"fixture.txt"),"modified\n");
			fs.writeFileSync(path.join(root,".gitattributes"),"fixture.txt filter=hostile\n");
			execFileSync("git",["config","filter.hostile.clean","node -e \"require('node:fs').writeFileSync('bad-filter.txt','x')\""],{cwd:root});
			const git=await tool.execute("git",{command:"git diff -- fixture.txt"});
			assert.equal(git.details.exitCode,0);
			assert.match(git.content[0].text,/modified/);
			assert.equal(fs.existsSync(path.join(root,"bad-filter.txt")),false);
			const test=await tool.execute("test",{command:"npm test"});
			assert.equal(test.details.exitCode,0);assert.match(test.content[0].text,/fixture succeeds/);
			await assert.rejects(tool.execute("denied",{command:"git reset --hard"}));
			assert.equal(fs.readFileSync(path.join(root,"fixture.txt"),"utf-8"),"modified\n");
			assert.equal(fs.existsSync(path.join(root,"bad.txt")),false);
		}finally{fs.rmSync(root,{recursive:true,force:true});}
	});
	it("uses only the resolved Git installation's native Windows executable for watchdog capture", () => {
		const root = fixture();
		try {
			const args = ["rev-parse", "--show-toplevel", "HEAD"];
			const normal = prepareReadOnlyGitInvocation(root, args);
			const direct = prepareReadOnlyGitInvocation(root, args, { directWindowsGit: true });
			const isLauncher = process.platform === "win32" && path.basename(normal.executable).toLowerCase() === "git.exe"
				&& path.basename(path.dirname(normal.executable)).toLowerCase() === "cmd";
			const installRoot = path.dirname(path.dirname(normal.executable));
			const candidates = ["mingw64", "mingw32"].map(arch => path.join(installRoot, arch, "bin", "git.exe"));
			const expected = isLauncher ? candidates.find(candidate => {
				try { return fs.statSync(candidate).isFile() && fs.realpathSync(candidate).toLowerCase() === candidate.toLowerCase(); }
				catch { return false; }
			}) : undefined;
			assert.equal(direct.executable, expected ? fs.realpathSync(expected) : normal.executable);
			const run = (plan: typeof normal) => execFileSync(plan.executable, plan.args, { cwd: root, env: reviewerCommandEnv(), encoding: "utf-8", timeout: 10_000 });
			assert.equal(run(direct), run(normal), "native and launcher resolve identical HEAD and repo root");
			assert.deepEqual(direct.args, normal.args);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("rewrites old reviewer bash/write overrides but does not grant capabilities above ceiling or change writer tools",()=>{
		const common={hostAvailableBuiltins:["read","write","edit","bash","powershell","grep","find","ls"]};
		const reviewer=resolvePiLaunchToolPlan({...common,agentName:"reviewer",tools:["read","grep","bash","write","powershell","edit","browser","contact_supervisor"]});
		assert.deepEqual(reviewer.effectiveToolAllowlist,["read","grep","review_shell","contact_supervisor"]);
		const denied=resolvePiLaunchToolPlan({...common,agentName:"reviewer",tools:["read","bash"],operatorAllowedTools:["read"]});
		assert.deepEqual(denied.effectiveToolAllowlist,["read"]);
		const excluded=resolvePiLaunchToolPlan({...common,agentName:"reviewer",tools:["read","bash"],excludeTools:["bash"]});
		assert.deepEqual(excluded.effectiveToolAllowlist,["read"]);
		const worker=resolvePiLaunchToolPlan({...common,agentName:"worker",tools:["read","bash","write"]});
		assert.deepEqual(worker.effectiveToolAllowlist,["read","bash","write"]);
	});
});
