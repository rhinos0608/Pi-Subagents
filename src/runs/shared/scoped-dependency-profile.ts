/**
 * Frozen prompt-only classifier (SCOPED-ROUTING-POLICY.json SHA256
 * c56677f042a67bd08c775875a2ffee43af56d8c0ecb3f0e75119f33437632dd4).
 * A trusted launch-plan descriptor; activation is verified independently by
 * the immutable session-local extension factory and native host roster.
 */
export type DependencyProfile = "Contracts" | "Static" | "Record";
export const SCOPED_DEPENDENCY_PROFILE_ENV = "PI_SUBAGENTS_SMARTREAD_DEPENDENCY_PROFILE_V1";
const reject = /\bexplicit resolver\b|\bbranch return\b|\bunresolved or ambiguous\b|\bif unresolved\b|\bindependent known files\b|\bknown range\b|\blines \d+\s*[–-]\s*\d+ only\b/i;
const marker = /\b[A-Za-z][\w-]*:[A-Za-z0-9][\w-]*\b/;
const staticPhrases = [/\bpublic route\b/i, /\bregistry\b/i, /\bimported handler\b/i, /\bdefining policy\b/i];
const recordPhrases = [/\bindex marker\b/i, /\bstored token\b/i, /\bmatching record\b/i];

export function classifyDependencyProfile(prompt: string): DependencyProfile {
	if (reject.test(prompt)) return "Contracts";
	if (!marker.test(prompt)) return "Contracts";
	if (staticPhrases.every((pattern) => pattern.test(prompt))) return "Static";
	if (recordPhrases.every((pattern) => pattern.test(prompt))) return "Record";
	return "Contracts";
}

/** Exposed-screen prompt-only generic scope. Direct and same-hit cases stay on the proven Contracts profile. */
export function qualifiesGuestCapture(prompt:string):boolean {
 if(/\b(?:known range|independent known files|single source line|same matching line|no separate target|explicit resolver|branch return|unresolved or ambiguous|if unresolved)\b|\blines \d+\s*[–-]\s*\d+ only\b/i.test(prompt))return false;
 return /\b(?:source|file|path|key|token|identifier|reference|revision|manifest|entry|marker|lookup|lookup-id|adapter|worker)\b/i.test(prompt)&&/\b(?:follow|referenced|selected|determine|derive|construct|matching|assigned|then|next|use)\b/i.test(prompt);
}
const issuedPlans=new WeakSet<ScopedDependencyProfilePlan>();
export function isIssuedScopedDependencyProfile(plan:ScopedDependencyProfilePlan):boolean{return issuedPlans.has(plan);}
const baseRoster = Object.freeze(["read", "grep", "find", "inspect", "inspect_script"]);
type DependencyFeatureFlags = Readonly<{
	PI_SMARTREAD_SCRIPT_DEPENDENCY_TRACE_V1: "0" | "1";
	PI_SMARTREAD_SCRIPT_MARKER_TRACE_V1: "0" | "1";
	PI_SMARTREAD_INSPECT_NAMED_DEPENDENCY_V1: "0" | "1";
	PI_SMARTREAD_NAMED_DEPENDENCY_ROUTING_GUIDANCE_V1: "0" | "1";
	PI_SMARTREAD_SCRIPT_RECORD_TRACE_V1: "0" | "1";
	PI_SMARTREAD_SCRIPT_RECORD_IDENTITY_INFERENCE_V1: "0" | "1";
}>;

export interface ScopedDependencyProfilePlan {
	readonly version: 1;
	readonly requested: DependencyProfile;
	/** No claimed Contracts activation: this launch keeps its original behavior. */
	readonly applied: "unchanged";
	readonly reason: "unsupported_shared_process";
	readonly desiredFlags: DependencyFeatureFlags;
	readonly desiredProviderRoster: readonly string[];
	readonly operatorEntry?: string;
	readonly guestCapture?: boolean;
}

export interface ScopedDependencyProfileInput {
	readonly enabled: boolean;
	readonly task: string | undefined;
	readonly fresh: boolean;
	readonly local: boolean;
	readonly agent: string;
	readonly model: string | undefined;
	readonly explicitToolAllowlist: boolean;
	readonly effectiveToolAllowlist: readonly string[];
	readonly fanoutAuthorized: boolean;
	readonly denyExtensions: boolean;
	readonly hasStructuredOutput: boolean;
	readonly operatorEntry?:string;
	readonly guestCapture?:boolean;
}

/** Exact role+read-only roster is a prerequisite, never a permission grant. */
export function planScopedDependencyProfile(input: ScopedDependencyProfileInput): ScopedDependencyProfilePlan | undefined {
	if (!input.enabled || !input.fresh || !input.local || typeof input.task !== "string" ||
		!["scout", "atlas-scout", "discovery-scout"].includes(input.agent) ||
		!/^qwen4-m1\/qwen4-m1-128k(?::(?:off|minimal|low|medium|high|xhigh))?$/.test(input.model ?? "") ||
		!input.explicitToolAllowlist || input.fanoutAuthorized || input.denyExtensions || input.hasStructuredOutput) return undefined;
	const tools = new Set(input.effectiveToolAllowlist);
	if (tools.size !== baseRoster.length || !baseRoster.every((tool) => tools.has(tool))) return undefined;
	const requested = classifyDependencyProfile(input.task);
	const dependency = requested === "Contracts" ? "0" : "1";
	const record = requested === "Record" ? "1" : "0";
	const plan:ScopedDependencyProfilePlan=Object.freeze({
		version: 1,
		requested,
		applied: "unchanged",
		reason: "unsupported_shared_process",
		desiredFlags: Object.freeze({
			PI_SMARTREAD_SCRIPT_DEPENDENCY_TRACE_V1: dependency,
			PI_SMARTREAD_SCRIPT_MARKER_TRACE_V1: dependency,
			PI_SMARTREAD_INSPECT_NAMED_DEPENDENCY_V1: dependency,
			PI_SMARTREAD_NAMED_DEPENDENCY_ROUTING_GUIDANCE_V1: dependency,
			PI_SMARTREAD_SCRIPT_RECORD_TRACE_V1: record,
			PI_SMARTREAD_SCRIPT_RECORD_IDENTITY_INFERENCE_V1: record,
		}),
		desiredProviderRoster: Object.freeze(requested === "Contracts" ? [...baseRoster] : [...baseRoster, "inspect_dependency"]),
		...(input.operatorEntry?{operatorEntry:input.operatorEntry}:{}),
		...(requested==="Contracts"&&input.guestCapture===true&&qualifiesGuestCapture(input.task)?{guestCapture:true}:{}),
	});
	issuedPlans.add(plan);return plan;
}
