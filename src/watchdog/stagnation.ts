import { createHash } from "node:crypto";

export type StagnationMode = "off" | "observe" | "advisory";
export type StagnationKind = "read/search" | "test failure" | "zero-step dispatch";

const MAX_EVIDENCE = 128;
const MAX_INPUT_CHARS = 16_384;
const MAX_RESULT_CHARS = 65_536;
const REPEAT_LIMIT = 5;
type RecordLike = Record<string, unknown>;
function record(value: unknown): RecordLike | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordLike : undefined;
}
function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}
// Canonicalize JSON without retaining it. Refuse rather than truncate large, unknown or
// non-JSON values: a fingerprint of a partial response would conflate different evidence.
function canonical(value: unknown): string | undefined {
	let budget = MAX_INPUT_CHARS;
	function walk(item: unknown, depth: number): string | undefined {
		if (depth > 8 || budget < 0) return undefined;
		if (item === null || typeof item === "boolean" || typeof item === "number" || typeof item === "string") {
			if (typeof item === "string" && item.length > budget) return undefined;
			const text = JSON.stringify(item);
			budget -= text.length;
			return budget >= 0 ? text : undefined;
		}
		if (Array.isArray(item)) {
			if (item.length > 100) return undefined;
			const parts: string[] = [];
			for (const child of item) {
				const result = walk(child, depth + 1);
				if (result === undefined) return undefined;
				parts.push(result);
			}
			return "[" + parts.join(",") + "]";
		}
		const obj = record(item);
		if (!obj) return undefined;
		const keys = Object.keys(obj).sort();
		if (keys.length > 100) return undefined;
		const parts: string[] = [];
		for (const key of keys) {
			budget -= key.length + 4;
			const result = walk(obj[key], depth + 1);
			if (result === undefined) return undefined;
			parts.push(JSON.stringify(key) + ":" + result);
		}
		return "{" + parts.join(",") + "}";
	}
	return walk(value, 0);
}

function resultText(value: unknown): string | undefined {
	if (!Array.isArray(value) || value.length === 0 || value.length > 100) return undefined;
	let size = 0;
	const parts: string[] = [];
	for (const block of value) {
		const b = record(block);
		if (!b || b.type !== "text" || typeof b.text !== "string") return undefined;
		size += b.text.length;
		if (size > MAX_RESULT_CHARS) return undefined;
		parts.push(b.text);
	}
	return parts.join("\n").replace(/\r\n/g, "\n").trim() || undefined;
}

type Observation =
	| { type: "reset" | "ignore" }
	| { type: "candidate"; kind: StagnationKind; identity: string; evidence: string };

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "smartread", "smart_read"]);
const SHELL = new Set(["bash", "powershell", "shell"]);
const POLL_ACTIONS = new Set(["status", "wait", "poll", "list", "pending", "inspect", "join"]);
const SAFE_SEARCH = /^(?:rg|grep|git\s+grep|Select-String)\s+/i;
const SAFE_READ = /^(?:cat|head|tail|Get-Content|Get-ChildItem|ls|git\s+show)\s+/i;
const TEST_COMMAND = /^(?:(?:npm|pnpm|bun|yarn)(?:\s+run)?\s+(?:test|test:[\w:-]+)\b|(?:uv\s+run\s+)?(?:pytest|python(?:3)?\s+-m\s+pytest)\b|(?:npx\s+)?(?:vitest|jest)\b|node\s+--test\b|cargo\s+test\b|go\s+test\b|dotnet\s+test\b)/i;
const TRANSIENT = /\b(?:timed? out|timeout|cancelled|canceled|aborted|still running|in progress|rate limit|permission denied|access denied|waiting for)\b/i;
const DISCOVERY_EMPTY = /^(?:no matches(?: found)?[.!]?|no results(?: found)?[.!]?)$/i;

export interface StagnationSnapshot {
	observations: number;
	repeated: number;
	candidateEpisodes: number;
	advisories: number;
	lastKind?: StagnationKind;
	retainedFingerprints: number;
}

function classify(event: unknown): Observation {
	const e = record(event);
	if (!e || typeof e.toolName !== "string") return { type: "ignore" };
	const name = e.toolName.toLowerCase();
	const input = record(e.input);
	if (!input || typeof e.isError !== "boolean") return { type: "reset" };
	const details = record(e.details);
	// Never count management/status/wait calls, pending async launches or incomplete child
	// state as zero-step failures. Require affirmative terminal failure + zero model turns.
	if (name === "subagent" || name === "subagent_supervisor") {
		if (typeof input.action === "string" && POLL_ACTIONS.has(input.action.toLowerCase())) return { type: "ignore" };
		if (!details || details.asyncId || details.background || details.wait || details.mode === "management") return { type: "ignore" };
		const rows = details.results;
		if (!Array.isArray(rows) || !rows.length || rows.length > 32) return { type: "reset" };
		const terminal = rows.map(record);
		if (!terminal.every(row => row && typeof row.exitCode === "number" && row.exitCode !== 0 &&
			record(row.usage)?.turns === 0 && !row.interrupted && !row.timedOut && !row.stopped && !row.detached &&
			(typeof row.error === "string" && row.error.length > 0 && !TRANSIENT.test(row.error)))) return { type: "reset" };
		const inputs = canonical(input);
		const errors = canonical(terminal.map(row => ({ code: row!.exitCode, error: row!.error })));
		if (!inputs || !errors) return { type: "reset" };
		return { type: "candidate", kind: "zero-step dispatch", identity: digest(name + inputs), evidence: digest(errors) };
	}
	if (details?.truncation || details?.fullOutputPath) return { type: "reset" };
	const body = resultText(e.content);
	// A tool result that could not be observed is not evidence of stagnation.
	if (!body || TRANSIENT.test(body)) return { type: "reset" };
	const encoded = canonical(input);
	if (!encoded) return { type: "reset" };
	const identity = digest(name + encoded);
	if (SHELL.has(name)) {
		const command = input.command;
		if (typeof command !== "string" || command.length > MAX_INPUT_CHARS ||
			/[;&|><\n\r]/.test(command) || command.includes("$(")) return { type: "reset" };
		// Explicit tests, only when the tool reports failure. No generic shell failures.
		if (TEST_COMMAND.test(command) && e.isError) {
			return { type: "candidate", kind: "test failure", identity, evidence: digest(body) };
		}
		if (!e.isError && (SAFE_SEARCH.test(command) || SAFE_READ.test(command))) {
			// Different nonempty search outputs may actually represent the same evidence
			// despite argument-variation. Require file-qualified lines; unqualified and
			// empty searches remain input-specific to protect legitimate reconnaissance.
			const fileQualified = SAFE_SEARCH.test(command) && !DISCOVERY_EMPTY.test(body) &&
				body.split("\n").every(line => /^(?:[A-Za-z]:)?[^:\n]+\.[\w-]+:\d+:.+/.test(line));
			return { type: "candidate", kind: "read/search", identity: fileQualified ? digest("search-evidence:" + body) : identity, evidence: digest(body) };
		}
		return { type: "reset" };
	}
	if (READ_TOOLS.has(name) && !e.isError) return { type: "candidate", kind: "read/search", identity, evidence: digest(body) };
	return { type: "reset" };
}

/** Pure, bounded and local. No prompt/content is retained or sent to a reviewer. */
export class StagnationObserver {
	private seen = new Map<string, string>();
	private repeated = 0;
	private observations = 0;
	private candidateEpisodes = 0;
	private advisories = 0;
	private notified = false;
	private lastKind: StagnationKind | undefined;

	resetEvidence(): void {
		this.seen.clear();
		this.repeated = 0;
		// One advisory per user run, independent of resets/review cadence.
	}
	reset(): void {
		this.resetEvidence();
		this.observations = 0;
		this.candidateEpisodes = 0;
		this.advisories = 0;
		this.notified = false;
		this.lastKind = undefined;
	}
	recordAdvisory(): void { this.advisories++; }

	observe(event: unknown): StagnationKind | undefined {
		let observation: Observation;
		try { observation = classify(event); } catch { this.resetEvidence(); return; }
		if (observation.type === "ignore") {
			// Legitimate waits break the consecutive-repetition streak.
			this.repeated = 0;
			return;
		}
		if (observation.type === "reset") { this.resetEvidence(); return; }
		const { kind, identity, evidence } = observation as Extract<Observation, { type: "candidate" }>;
		this.observations++;
		const previous = this.seen.get(identity);
		// Changed diagnostics for the same call invalidate evidence, including prior
		// fingerprints: an oscillating test result is not unchanged evidence.
		if (previous !== undefined && previous !== evidence) this.resetEvidence();
		if (this.seen.get(identity) === evidence) this.repeated++;
		else this.repeated = 0;
		this.seen.delete(identity);
		this.seen.set(identity, evidence);
		while (this.seen.size > MAX_EVIDENCE) this.seen.delete(this.seen.keys().next().value!);
		if (this.repeated < REPEAT_LIMIT || this.notified) return;
		this.notified = true;
		this.candidateEpisodes++;
		this.lastKind = kind;
		return kind;
	}

	snapshot(): StagnationSnapshot {
		return { observations: this.observations, repeated: this.repeated, candidateEpisodes: this.candidateEpisodes,
			advisories: this.advisories, ...(this.lastKind ? { lastKind: this.lastKind } : {}), retainedFingerprints: this.seen.size };
	}
}
