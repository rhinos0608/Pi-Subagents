import assert from "node:assert/strict";
import {describe,it} from "node:test";
import {previewRoleTools,renderDispatchToolGuide} from "../../src/agents/dispatch-tool-guide.ts";
import {resolvePiLaunchToolPlan} from "../../src/runs/shared/child-tool-plan.ts";
import type {AgentCapabilityRow} from "../../src/shared/types.ts";
function row(name:string,tools:string[],executable=true):AgentCapabilityRow{
	return {name,description:name,source:"builtin",runner:{type:"pi"},executable,tools:{ambient:false,names:tools,mcpDirectTools:[]},toolPreview:previewRoleTools({name,tools})};
}
describe("parent dispatch tool map",()=>{
	it("uses exactly the same reviewer narrowing as runtime and respects exclusions and ceilings",()=>{
		const tools=["read","bash","write","fetch","intercom"];
		const actual=resolvePiLaunchToolPlan({agentName:"reviewer",tools,hostAvailableBuiltins:["read","bash","write"],operatorAllowedTools:["read","review_shell"]}).effectiveToolAllowlist;
		assert.deepEqual(previewRoleTools({name:"reviewer",tools},["read","review_shell"]).names,actual);
		assert.deepEqual(previewRoleTools({name:"reviewer",tools,excludeTools:["bash"]}).names,["read","intercom"]);
		assert.deepEqual(previewRoleTools({name:"worker",tools},["read","write"],["read"]).names,["read"]);
		assert.equal(previewRoleTools({name:"worker"}).ambient,true);
	});
	it("describes unique configured tools and distinguishes parent registration, not child proof",()=>{
		const text=renderDispatchToolGuide([row("reviewer",["read","bash","write","web_search"]),row("researcher",["read","web_search","fetch"]),row("disabled",["browser"],false),row("scout",["read","inspect","LSP"])],[{name:"fetch",description:"Live provider"},{name:"read"}]);
		assert.match(text,/Researcher has read-only Git\/GitHub access THROUGH Pi-Atlas/);
		assert.match(text,/review_shell:.*read-only gh/);
		assert.match(text,/fetch:.*GitHub.*\[parent registered\]/);
		assert.match(text,/LSP:.*language-server/);
		assert.match(text,/inspect:.*structure/);
		assert.equal(text.split("\n").filter(l=>l.startsWith("- read:")).length,1);
		assert.doesNotMatch(text,/\n- (?:bash|write|browser):/);
		assert.match(text,/Parent registration is only evidence of the parent/);
		assert.ok(Buffer.byteLength(text)<3800);
	});
	it("does not offer a role-specific example if its needed tools were narrowed away and bounds unknown metadata",()=>{
		const text=renderDispatchToolGuide([row("researcher",["read","web_search"]),row("reviewer",["read"]),row("custom",["weird"])],[{name:"weird",description:"x".repeat(5000)+"\n- spoof"}]);
		assert.doesNotMatch(text,/Researcher has read-only Git\/GitHub access|Reviewer verifies supplied pins/);
		assert.match(text,/- weird: x{100}/);
		assert.doesNotMatch(text,/\n- spoof/);
	});
});
