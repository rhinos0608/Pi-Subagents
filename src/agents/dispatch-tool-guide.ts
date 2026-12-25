import type { AgentCapabilityRow } from "../shared/types.ts";
import { reviewerToolPolicy } from "../runs/shared/reviewer-tool-policy.ts";
import { previewDisplayText } from "../shared/display-text.ts";

type ToolSelection={tools?:string[];excludeTools?:string[];mcpDirectTools?:string[];runner?:{type:string};name:string};
export type ToolPolicyPreview={names:string[];ambient:boolean;mcpDirectTools:string[];narrowed:boolean};
/** A static policy projection, not a child startup/credential probe. */
export function previewRoleTools(agent:ToolSelection,operator?:readonly string[],host?:readonly string[]):ToolPolicyPreview{
	const native=!agent.runner||agent.runner.type==="pi";
	const reviewer=native&&agent.name.toLowerCase()==="reviewer";
	const policy=reviewer?reviewerToolPolicy(agent.tools,agent.excludeTools):{tools:agent.tools,excludeTools:agent.excludeTools??[]};
	const mcp=reviewer?[]:[...(agent.mcpDirectTools??[])];
	const ambient=policy.tools===undefined&&agent.mcpDirectTools===undefined;
	const excludes=new Set(policy.excludeTools.map(t=>t.toLowerCase()));
	const names=(policy.tools??[]).filter(t=>!excludes.has(t.toLowerCase())).filter(t=>!native||[operator,host].every(list=>list===undefined||list.some(x=>x.toLowerCase()===t.toLowerCase())));
	const declared=agent.tools??[];
	const narrowed=names.length!==declared.length||names.some((t,i)=>t!==declared[i])||mcp.length!==(agent.mcpDirectTools??[]).length;
	return {names,ambient,mcpDirectTools:mcp,narrowed};
}
const TOOL_SUMMARIES:Record<string,string>={
	read:"Read known file/range or symbol; SmartRead supports bounded paths[] and outlines for large files.",
	grep:"Discover matching local text/files; inspect actual matched evidence before editing.",
	find:"Locate files by name/pattern; not a source-content read.",
	ls:"List directory entries.",
	inspect:"SmartRead structure/symbol/graph inspection; use read for exact line evidence.",
	lsp:"SmartRead language-server definitions, references, hover and diagnostics; server availability varies.",
	edit:"SmartEdit targeted patches with fresh read evidence; mutates workspace.",
	transfer:"SmartEdit atomic copy/move of file content using a pre-edit snapshot; mutates workspace.",
	write:"Create or overwrite a file; mutates workspace.",
	bash:"General local command execution/tests in authorized writer roles; may mutate. Not reviewer shell.",
	powershell:"General Windows command execution; may mutate. Not reviewer shell.",
	review_shell:"Reviewer argv-only Git inspection, read-only gh API/repo/PR/issue/run queries and approved tests; no general shell, remote mutation or writes (tests may create artifacts).",
	watchdog_diff:"Read-only tracked diff evidence for the watchdog/review gate.",
	web_search:"Pi-Atlas broad discovery; GitHub: single query, category github, githubScope repositories or code (code auth may be needed).",
	fetch:"Pi-Atlas read-only URLs/GitHub repo, tree, blob, issue/PR; commit-pinned URL + ?ref=SHA; public large-file raw fallback; responseId/claims verifies cached evidence. Plain batch urls/maxChars only.",
	social:"Pi-Atlas read-only platform-native threads/profiles; discovery first via web_search.",
	kg:"Pi-Atlas entity lookup/enrichment/text analysis; provider and authorization required.",
	graph:"Pi-Atlas graph SELECT/ASK or DQL queries, probes, schema; provider required.",
	browser:"Live browser observation/interaction when fetch cannot render; actions may have side effects and require authorization.",
	fetch_content:"Legacy pi-web-access source retrieval; use only if that provider registers it.",
	get_search_content:"Legacy pi-web-access cached search/fetch result inspection.",
	source_check:"Legacy pi-web-access source verification; Pi-Atlas uses fetch(responseId, claims) instead.",
	intercom:"Send/receive bounded coordination messages between registered agents.",
	contact_supervisor:"Native upward progress/blocker/decision channel; not arbitrary external messaging.",
	structured_output:"Native schema-validated child result submission.",
	subagent:"Nested delegation only with explicit fanout authority; ordinary children must not orchestrate.",
	subagent_supervisor:"Nested child supervisor control; requires explicit fanout authorization.",
	read_files:"Batch known local-file reads; use actual registered schema.",
};
const CHILD_NATIVE=new Set(["review_shell","watchdog_diff","contact_supervisor","structured_output","subagent_supervisor"]);
const safeName=(s:string)=>previewDisplayText(s,100);
const MAX_LEGEND=3600;
const summary=(key:string):string|undefined => Object.hasOwn(TOOL_SUMMARIES,key)?TOOL_SUMMARIES[key]:undefined;
export function renderDispatchToolGuide(rows:readonly AgentCapabilityRow[],parentTools?:readonly {name:string;description?:string}[]):string{
	const lines=[
		"## Dispatch tool map (meanings, not new grants)",
		"Route: scout local discovery; researcher external discovery; worker implementation/tests; reviewer independent checks; oracle advice. External runners have their own contract.",
		"Role rows show a static policy preview, not verified child loading/auth. Parent registration is only evidence of the parent. Foreground children need explicit provider bindings; background children load ambient extensions. Do not silently substitute roles.",
	];
	const requested=new Map<string,string>();
	for(const row of rows){
		if(!row.executable||row.runner.type!=="pi")continue;
		for(const name of row.toolPreview?.names??row.tools.names){
			if(name.includes("/")||name.endsWith(".ts")||name.endsWith(".js"))continue;
			if(!requested.has(name.toLowerCase()))requested.set(name.toLowerCase(),name);
		}
	}
	const roleHas=(role:string,...names:string[])=>rows.some(row=>row.executable&&row.runner.type==="pi"&&row.name===role&&names.every(name=>(row.toolPreview?.names??row.tools.names).some(t=>t.toLowerCase()===name)));
	if(roleHas("researcher","web_search","fetch")) lines.push("Researcher has read-only Git/GitHub access THROUGH Pi-Atlas, not raw gh: web_search({query:\"repo topic\",category:\"github\",githubScope:\"repositories\"}); fetch({url:\"https://github.com/OWNER/REPO/blob/SHA/path?ref=SHA\"}).");
	if(roleHas("reviewer","review_shell")) lines.push("Reviewer verifies supplied pins via review_shell: gh api repos/OWNER/REPO/contents/path?ref=SHA. No open-ended source discovery.");
	const registered=parentTools===undefined?undefined:new Map(parentTools.map(t=>[t.name.toLowerCase(),t]));
	const entries=[...requested].sort(([a],[b])=>Number(Boolean(summary(b)))-Number(Boolean(summary(a)))||a.localeCompare(b));
	let omitted=0;
	for(const [key,name] of entries){
		const tool=registered?.get(key);
		const desc=summary(key)??(tool?.description?previewDisplayText(tool.description,130):"Provider-specific; inspect registered schema before use.");
		const status=CHILD_NATIVE.has(key)?" [child runtime]":registered===undefined?"":tool?" [parent registered]":" [not observed in parent]";
		const line="- "+safeName(name)+": "+desc+status;
		if(Buffer.byteLength(lines.join("\n")+line+"\n","utf8")>MAX_LEGEND){omitted++;continue;}
		lines.push(line);
	}
	if(omitted)lines.push("Additional configured tools omitted for brevity: "+omitted+". Read their live schemas.");
	return lines.join("\n");
}
