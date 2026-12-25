/** Shared by launch and parent preflight; never re-grant tools filtered here. */
export function reviewerToolPolicy(tools:readonly string[]|undefined, excludeTools:readonly string[]|undefined): {tools:string[];excludeTools:string[]} {
	const requested=tools??["read","grep","find","ls","watchdog_diff","contact_supervisor","review_shell"];
	const allow=new Set(["read","grep","find","ls","watchdog_diff","contact_supervisor","review_shell","intercom"]);
	const shell=new Set(["bash","powershell","review_shell"]);
	return {
		tools:[...new Set(requested.map(t=>shell.has(t.toLowerCase())?"review_shell":t.toLowerCase()).filter(t=>allow.has(t)))],
		excludeTools:[...(excludeTools??[]),...((excludeTools??[]).some(t=>shell.has(t.toLowerCase()))?["review_shell"]:[])],
	};
}
