/** Lease-aware handoff around the existing asynchronous delegation machinery.
 * Ordinary cloud parent sessions retain their established async semantics. */
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { localLeaseFor, managedModel, type LocalModelLease } from "./local-model-lease.ts";
import { withLeaseWorkload, foregroundWorkloadClass } from "./inference-observation.ts";
import { DIRS, type Details, type SubagentState } from "../../shared/types.ts";
import { listAsyncRuns } from "../background/async-status.ts";

type Result = AgentToolResult<Details>;
type Context = Pick<ExtensionContext, "model" | "sessionManager"> & Partial<Pick<ExtensionContext, "signal">>;
type Wait = (id: string, signal?: AbortSignal) => Promise<Result>;
/** Owner-scoped terminal state, not inferred from a text summary. */
export function localRunTerminal(state: SubagentState, id: string): boolean {
	const run = state.asyncJobs.get(id);
	if (run && run.status !== "running" && run.status !== "queued") return true;
	if (!state.currentSessionId) return false;
	const row = listAsyncRuns(DIRS.async, { runId: id, exactRunId: true, sessionId: state.currentSessionId, resultsDir: DIRS.results, includeNested: false }).find(r => r.id === id);
	return Boolean(row && row.state !== "running" && row.state !== "queued");
}
export function isDelegationLaunch(params: { action?: unknown }): boolean {
	return params.action === undefined || params.action === "resume";
}

export class LocalDelegation {
	private pending = new Map<string, Set<string>>();
	private readonly wait: Wait;
	private readonly hasSupervisor: () => boolean;
	private readonly lookup: (ctx: Context) => LocalModelLease | undefined;
	private readonly terminal: (id: string) => boolean;
	constructor(wait: Wait, hasSupervisor: () => boolean, lookup = localLeaseFor as (ctx: Context) => LocalModelLease | undefined, terminal: (id: string) => boolean = () => false) {
		this.wait = wait; this.hasSupervisor = hasSupervisor; this.lookup = lookup; this.terminal = terminal;
	}
	private owned(ctx: Context): Set<string> {
		const id = ctx.sessionManager.getSessionId();
		let runs = this.pending.get(id);
		if (!runs) this.pending.set(id, runs = new Set());
		return runs;
	}
	private async waitOwned(runs: Set<string>, id: string, signal?: AbortSignal): Promise<Result> {
		const settled = await this.wait(id, signal);
		// A supervisor yield, timeout, interrupted wait or unresolved status is
		// not a terminal child. Keep the ID so the next parent provider call waits.
		const completed = settled.details.completions?.some(c => c.runId === id) === true;
		if (completed || this.terminal(id)) runs.delete(id);
		return settled;
	}
	async dispatch(ctx: Context, params: { action?: unknown }, signal: AbortSignal | undefined, launch: () => Promise<Result>): Promise<Result> {
		if (!isDelegationLaunch(params)) return launch();
		if (!managedModel(ctx.model)) {
			// Cloud parents stay asynchronous, but a later local model selection
			// must not race an already-running child from this same session.
			const result = await launch();
			if (result.details.asyncId && !result.isError) this.owned(ctx).add(result.details.asyncId);
			return result;
		}
		const lease = this.lookup(ctx);
		if (!lease) throw new Error("Local model lease controller not registered; refusing to dispatch without releasing the main model");
		const runs = this.owned(ctx);
		const resume = await lease.suspend();
		try {
			const result = await withLeaseWorkload(lease.workloadClass ?? foregroundWorkloadClass(), launch);
			const id = result.details.asyncId;
			if (!id || result.isError) return result;
			runs.add(id);
			const wait = await this.waitOwned(runs, id, signal);
			return {
				...result,
				content: [...result.content, ...wait.content],
				isError: result.isError || wait.isError,
				details: { ...result.details, ...(wait.details.completions ? { completions: wait.details.completions } : {}), ...(wait.details.wait ? { wait: wait.details.wait } : {}) },
			};
		} finally {
			await resume();
			// On aborted/non-terminal waits let beforeRequest reconcile ownership
			// rather than competing for a GPU still occupied by delegated work.
			if (!signal?.aborted && (!runs.size || this.hasSupervisor())) await lease.reacquire(ctx.model, signal);
		}
	}
	restore(ctx: Context, activeIds: readonly string[]) { for (const id of activeIds) this.owned(ctx).add(id); }
	hasPending(ctx: Context) {
		const runs = this.owned(ctx);
		for (const id of runs) if (this.terminal(id)) runs.delete(id);
		return runs.size > 0;
	}
	async beforeRequest(ctx: Context): Promise<void> {
		if (!managedModel(ctx.model)) return;
		const runs = this.owned(ctx);
		if (!this.hasPending(ctx) || this.hasSupervisor()) return;
		const lease = this.lookup(ctx);
		if (!lease) throw new Error("Local model lease controller not registered");
		const resume = await lease.suspend();
		try {
			for (const id of [...runs]) {
				if (this.hasSupervisor()) return;
				const result = await this.waitOwned(runs, id, ctx.signal);
				if (runs.has(id) && !this.hasSupervisor()) throw new Error("Local delegation has not settled: " + result.content.map(c => c.type === "text" ? c.text : "").join(" ").slice(0,200));
			}
		} finally { await resume(); }
	}
}
