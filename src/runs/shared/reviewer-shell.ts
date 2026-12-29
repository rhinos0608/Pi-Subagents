import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { Type, type Static } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { resolveNodeExecutable } from "../../shared/node-executable.ts";
import { planReviewerGithubArgs } from "./reviewer-github.ts";

export const REVIEW_SHELL_TOOL = "review_shell";
const Params = Type.Object({ command: Type.String({ description: "One allowed Git/GitHub inspection or test command; no shell syntax." }) }, { additionalProperties: false });
type Params = Static<typeof Params>;
const MAX_OUTPUT = 128 * 1024;
const exec = promisify(execFile);
const TEST_NAMES = new Set(["test","test:unit","test:integration","test:all","typecheck"]);

/** No shell parser: only explicit, bounded whitespace-delimited argv tokens. */
function tokens(command: string): string[] {
	if (command.length > 4096 || !command.trim() || /[\r\n\t\0]/.test(command) || /[^A-Za-z0-9_ ./:=+@,*-]/.test(command)) throw Error("Scoped review shell rejects quoting, redirection, chains, substitutions and shell syntax.");
	return command.trim().split(/ +/);
}
function relative(value:string, glob=false): boolean {
	return !!value && !value.startsWith("-") && !value.startsWith("/") && !path.isAbsolute(value) &&
		!value.includes(":") && !value.split("/").includes("..") && (glob || !value.includes("*"));
}
function resolveExecutable(name: string): string {
	if (path.isAbsolute(name)) return fs.realpathSync(name);
	const suffix = process.platform === "win32" && !name.toLowerCase().endsWith(".exe") ? ".exe" : "";
	for (const dir of (process.env.PATH || "").split(path.delimiter)) {
		const directory=dir.replace(/^"|"$/g,"");
		if (!directory || !path.isAbsolute(directory)) continue;
		const file=path.join(directory,name+suffix);
		try { if (fs.statSync(file).isFile()) return fs.realpathSync(file); } catch {}
	}
	throw Error("Scoped review shell executable unavailable: "+name);
}
function safeRef(value:string) {
	return /^(?:HEAD(?:~[0-9]+|\^[0-9]*)?|[a-fA-F0-9]{7,64}|[A-Za-z0-9._/-]+)(?:\.\.\.?[A-Za-z0-9._/-]+)?$/.test(value) && !value.startsWith("-") && !value.startsWith("/") && !value.includes("..\/") && !value.split("/").includes("..");
}
function gitArgs(args:string[]): string[] {
	const [verb,...rest]=args;
	if (!verb || !["status","diff","log","show","rev-parse","ls-files"].includes(verb)) throw Error("Only read-only Git status, diff, log, show, rev-parse and ls-files are allowed.");
	const flags:Record<string,Set<string>>={
		status:new Set(["--short","-s","-sb","--branch","--porcelain","--porcelain=v1","--porcelain=v2","-uno","--untracked-files=no","--untracked-files=normal","--untracked-files=all"]),
		diff:new Set(["--stat","--name-only","--name-status","--numstat","--shortstat","--check","--cached","--staged","--no-color","--no-ext-diff","--no-textconv"]),
		log:new Set(["--oneline","--stat","--name-only","--name-status","--no-color","--no-merges","--all","--first-parent","--max-count=20"]),
		show:new Set(["--stat","--name-only","--name-status","--oneline","--no-color"]),
		"rev-parse":new Set(["--show-toplevel","--short","--is-inside-work-tree","--verify"]),
		"ls-files":new Set(["--others","--exclude-standard","--cached","--modified","--deleted","--stage","-z"]),
	};
	let paths=false;
	let countNext=false;
	for(const arg of rest){
		if(countNext){if(!/^[1-9][0-9]?$/.test(arg))throw Error("Git log count must be 1–99.");countNext=false;continue;}
		if(arg==="--"&&!paths){ paths=true;continue; }
		if(paths){if(!relative(arg))throw Error("Git paths must be relative to assigned worktree.");continue;}
		if(arg==="-"||arg.startsWith("-")){
			if(verb==="log"&&(arg==="-n"||arg==="--max-count")){countNext=true;continue;}
			if(verb==="log"&&(/^-([1-9]\d?)$/.test(arg)||/^--max-count=[1-9]\d?$/.test(arg)))continue;
			if(!flags[verb]!.has(arg))throw Error("Git option denied: "+arg);
			continue;
		}
		if(!["diff","log","show","rev-parse"].includes(verb)||!safeRef(arg))throw Error("Git revision denied; use -- before bounded relative paths.");
	}
	if(countNext)throw Error("Missing log count.");
	return ["--no-pager","--no-optional-locks","-c","core.fsmonitor=false","-c","submodule.recurse=false","-c","log.showSignature=false",verb,...(["diff","log","show"].includes(verb)?["--no-ext-diff","--no-textconv"]:[]),...(["status","diff","log","show"].includes(verb)?["--ignore-submodules=all"]:[]),...(["log","show"].includes(verb)?["--no-show-signature"]:[]),...rest];
}
interface CommandPlan { executable:string; args:string[]; kind:"git"|"gh"|"test" }
function npmScript(cwd:string,name:string,seen=new Set<string>()):CommandPlan{
	if(!TEST_NAMES.has(name)||seen.has(name))throw Error("Only approved local test/typecheck script names are supported; recursive script rejected.");
	seen.add(name);
	const packagePath=path.join(cwd,"package.json");
	if(fs.realpathSync(packagePath)!==packagePath)throw Error("Test package manifest must be in the assigned workspace.");
	const pkg=JSON.parse(fs.readFileSync(packagePath,"utf-8"));
	const script=pkg.scripts?.[name];
	if(typeof script!=="string")throw Error("Approved test script does not exist: "+name);
	const a=tokens(script);
	// Do not invoke npm or lifecycle hooks. Resolve the declared test entrypoint
	// to argv directly. Arbitrary commands/scripts and shell syntax are denied.
	if(a[0]==="npm" && ((a[1]==="test"&&a.length===2)||(a[1]==="run"&&a.length===3)))return npmScript(cwd,a[1]==="test"?"test":a[2]!,seen);
	if(a[0]==="node"){
		const flags=new Set(["--experimental-strip-types","--test","--test-concurrency=1","--no-warnings","--experimental-transform-types"]);
		if(!a.includes("--test"))throw Error("Only Node test runner scripts are supported.");
		let imports=false, testFlag=false, positional=false;
		for(const v of a.slice(1)){
			if(imports){if(!relative(v))throw Error("Node test import must be relative.");imports=false;continue;}
			if(v.startsWith("-")&&positional)throw Error("Node test flags must precede test paths.");
			if(v==="--import"){imports=true;continue;}
			if(flags.has(v)){if(v==="--test")testFlag=true;continue;}
			if(!testFlag)throw Error("Node --test must precede test paths.");
			positional=true;
			if(!relative(v,true)||!/(?:\.test\.|\.spec\.|test\/|tests\/)/.test(v))throw Error("Unapproved Node test argument.");
		}
		if(imports)throw Error("Missing --import path.");
		return {executable:resolveExecutable(resolveNodeExecutable()),args:a.slice(1),kind:"test"};
	}
	const cli = a[0]==="vitest" && a[1]==="run" && a.length===2 ? "vitest/vitest.mjs"
		: a[0]==="jest" && a.slice(1).every(v=>v==="--runInBand") ? "jest/bin/jest.js"
		: a[0]==="tsc" && a.length===2 && a[1]==="--noEmit" ? "typescript/bin/tsc" : undefined;
	if(cli){
		const local=path.join(cwd,"node_modules",...cli.split("/"));
		if(!fs.statSync(local).isFile())throw Error("Local test runner missing.");
		return {executable:resolveExecutable(resolveNodeExecutable()),args:[local,...a.slice(1)],kind:"test"};
	}
	throw Error("Declared test script is not an approved argv-only test entrypoint. Ask the supervisor to run it.");
}
/** Local Git clean/smudge/process filters can run arbitrary commands even
 * during status/diff. Suppress all configured filter drivers for this process.
 * Reading config names does not evaluate their shell commands.
 */
function gitFilterOverrides(cwd:string,executable:string):string[]{
	const r=spawnSync(executable,["--no-pager","config","--name-only","--get-regexp","^filter\\..*\\.(clean|smudge|process|required)$"],{
		cwd,env:reviewerCommandEnv(),windowsHide:true,timeout:5000,maxBuffer:64*1024,encoding:"utf-8",
	});
	if(r.status===1&&!(r.stdout??"").trim())return [];
	if(r.status!==0)throw Error("Unable to validate Git filter configuration.");
	const prefixes=new Set<string>();
	for(const key of (r.stdout??"").trim().split(/\r?\n/)){
		if(!key)continue;
		const m=/^(filter\.[A-Za-z0-9_.-]+)\.(?:clean|smudge|process|required)$/i.exec(key);
		if(!m)throw Error("Unsupported Git filter configuration.");
		prefixes.add(m[1]!);
	}
	return [...prefixes].flatMap(prefix=>["-c",`${prefix}.clean=`,"-c",`${prefix}.smudge=`,"-c",`${prefix}.process=`,"-c",`${prefix}.required=false`]);
}
/** A Git for Windows cmd/git.exe launcher owns another Git process. Prefer
 * its co-installed native binary for bounded watchdog baseline capture only.
 * Never select a PATH or workspace executable beyond the already resolved
 * installation; both validation and use run the same exact executable. */
function directWindowsGit(executable: string): string {
	if (process.platform !== "win32" || path.basename(executable).toLowerCase() !== "git.exe"
		|| path.basename(path.dirname(executable)).toLowerCase() !== "cmd") return executable;
	const installRoot = path.dirname(path.dirname(executable));
	for (const arch of ["mingw64", "mingw32"]) {
		const candidate = path.join(installRoot, arch, "bin", "git.exe");
		try {
			const resolved = fs.realpathSync(candidate);
			if (path.relative(installRoot, resolved).toLowerCase() !== path.join(arch, "bin", "git.exe")) continue;
			if (fs.statSync(resolved).isFile()) return resolved;
		} catch {}
	}
	return executable;
}
export function prepareReadOnlyGitInvocation(cwd:string,args:string[],options: { directWindowsGit?: boolean } = {}):CommandPlan{
	const validated=gitArgs(args);
	const resolved=resolveExecutable("git");
	const executable=options.directWindowsGit ? directWindowsGit(resolved) : resolved;
	const overrides=gitFilterOverrides(cwd,executable);
	return {executable,args:[...overrides,...validated],kind:"git"};
}
export function planReviewerCommand(cwd:string,command:string):CommandPlan{
	if (/^\s*gh(?: |$)/.test(command)) return {executable:resolveExecutable("gh"),args:planReviewerGithubArgs(command),kind:"gh"};
	const a=tokens(command), [head,...args]=a;
	if(head==="git")return prepareReadOnlyGitInvocation(cwd,args);
	if(head==="npm"&&((args.length===1&&args[0]==="test")||(args.length===2&&args[0]==="run")))return npmScript(cwd,args[0]==="test"?"test":args[1]!);
	if((head==="pytest"&&args.length===0)||(head==="python"&&args.join(" ")==="-m pytest")||(head==="python3"&&args.join(" ")==="-m pytest")){
		let python:string;try{python=resolveExecutable("python3");}catch{python=resolveExecutable("python");}
		return {executable:python,args:["-m","pytest"],kind:"test"};
	}
	if(head==="cargo"&&args.join(" ")==="test")return {executable:resolveExecutable("cargo"),args:["test","--offline"],kind:"test"};
	if(head==="go"&&args.join(" ")==="test ./...")return {executable:resolveExecutable("go"),args,kind:"test"};
	throw Error("Scoped review shell allows only Git/GitHub inspection, approved npm test scripts, pytest, cargo test and go test ./....");
}
export function reviewerCommandEnv():NodeJS.ProcessEnv {
	const env:NodeJS.ProcessEnv={};
	for(const [k,v] of Object.entries(process.env))if(!/^(?:GIT_|GH_|GITHUB_)|(?:TOKEN|PASSWORD|SECRET|API[_-]?KEY|CREDENTIAL|AUTHORIZATION|COOKIE)|^(?:NODE_OPTIONS|NODE_TEST_CONTEXT|PYTHONPATH|PYTHONSTARTUP|RUSTC_WRAPPER|RUSTFLAGS|GOFLAGS|BASH_ENV|ENV|PROMPT_COMMAND)$/i.test(k))env[k]=v;
	Object.assign(env,{GIT_OPTIONAL_LOCKS:"0",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_TERMINAL_PROMPT:"0",GIT_PAGER:"cat",PAGER:"cat",npm_config_offline:"true",GOPROXY:"off",GOSUMDB:"off",GH_HOST:"github.com",GH_PROMPT_DISABLED:"1",GH_PAGER:"cat",GH_NO_UPDATE_NOTIFIER:"1",GH_NO_EXTENSION_UPDATE_NOTIFIER:"1"});
	return env;
}
export function createReviewerShellTool(cwd:string):AgentTool<typeof Params,{exitCode:number|null}>{
	const assigned=fs.realpathSync(cwd);
	return {
		name:REVIEW_SHELL_TOOL,label:"Scoped Bash (review tests, Git and GitHub)",
		description:"Execute one argv-only read-only Git/GitHub inspection or approved local test command in the assigned workspace: git status/diff/log/show/rev-parse/ls-files; gh api repos/owner/repo/... (explicit GET only, approved Accept and --jq, quote query expressions), gh repo view owner/repo, gh pr view/list/diff/checks, gh issue view/list and gh run view/list (explicit --repo owner/repo, numeric IDs); npm test/run test:unit/test:integration/test:all/typecheck if declared script resolves to an approved runner; pytest, cargo test (offline), go test ./.... No shell chains, redirection, arbitrary scripts, writes or cwd override. Tests execute trusted repository code and may create artifacts; this is not an OS sandbox.",
		parameters:Params,executionMode:"sequential",
		async execute(_id:string,input:Params,signal){
			if(fs.realpathSync(cwd)!==assigned)throw Error("Assigned reviewer workspace changed.");
			const p=planReviewerCommand(assigned,input.command);
			try{
				const {stdout,stderr}=await exec(p.executable,p.args,{cwd:assigned,env:reviewerCommandEnv(),windowsHide:true,timeout:p.kind==="test"?120000:p.kind==="gh"?30000:15000,maxBuffer:MAX_OUTPUT,signal,encoding:"utf-8"});
				return {content:[{type:"text",text:(stdout+stderr).slice(0,MAX_OUTPUT)||"Command completed."}],details:{exitCode:0}};
			}catch(e){
				const x=e as {code?:unknown;stdout?:string;stderr?:string;killed?:boolean};
				const exitCode=typeof x.code==="number"?x.code:null;
				return {content:[{type:"text",text:`Command failed or was cancelled (exit ${exitCode??"unknown"}).\n${(x.stdout??"")+(x.stderr??"")}`.slice(0,MAX_OUTPUT)}],details:{exitCode}};
			}
		},
	};
}
