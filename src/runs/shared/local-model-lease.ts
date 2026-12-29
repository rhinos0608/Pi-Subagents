/** Shared Strata gateway lease policy. No provider credentials in run artifacts. */
import { readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { randomUUID, createHmac } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { InferenceLeaseMetadata, LocalInferenceObservation, LocalInferenceEvent } from "./inference-observation.ts";

export const QWEN_SUBAGENT_MODEL = "qwen4-subagents-200k";
export const QWEN_SOLO_MODEL = "qwen4-subagent-256k";
export const MUSE_SUBAGENT_MODEL = "muse-glimmer";
const QWEN_STOCK = new Set(["qwen4", "qwen4-64k", "qwen4-128k", "qwen4-192k", QWEN_SOLO_MODEL, QWEN_SUBAGENT_MODEL, "qwen4-subagents-128k", "qwen4-subagents-64k"]);
const QWEN_SWIFT = new Set(["qwen4-swift", "qwen4-swift-64k", "qwen4-swift-128k", "qwen4-swift-192k", "qwen4-swift-subagents-200k", "qwen4-swift-subagents-128k", "qwen4-swift-subagents-64k"]);
const ORA_MODEL = "muse-glimmer-ora";
const MUSE = new Set([MUSE_SUBAGENT_MODEL, ORA_MODEL, "muse-glimmer-image", "muse-glimmer-128k", "muse-glimmer-192k", "muse-glimmer-256k"]);
const QWEN_M1_CONTEXT = new Map([["qwen4-m1-32k",32768],["qwen4-m1-64k",65536],["qwen4-m1-96k",98304],["qwen4-m1-128k",131072]]);
export type ManagedModel = { provider: string; id: string; family: "qwen4" | "muse" | "neutrino" | "qwen4-m1"; maxParallel: number; childSupported: boolean; contextWindow?: number; parallelAvailable?: boolean; availableProfiles?: readonly string[] };
type ModelRef = Pick<ManagedModel, "provider" | "id">;
function qwenContext(id: string): number {
    if (id.endsWith("-64k")) return 65536;
    if (id.endsWith("-128k")) return 131072;
    if (id.endsWith("-192k")) return 196608;
    if (id.endsWith("-200k")) return 204800;
    return 262144;
}
function qwenCapacity(id: string): number {
    if (id.endsWith("-subagents-64k")) return 4;
    if (id.endsWith("-subagents-128k")) return 3;
    if (id.endsWith("-subagents-200k")) return 2;
    return 1;
}
export function managedModel(model?: ModelRef): ManagedModel | undefined {
    if (!model) return;
    if (model.provider === "qwen4-m1" && QWEN_M1_CONTEXT.has(model.id)) return { ...model, family: "qwen4-m1", maxParallel: 1, childSupported: true, contextWindow: QWEN_M1_CONTEXT.get(model.id)! };
    if (model.provider === "qwen4" && (QWEN_STOCK.has(model.id) || QWEN_SWIFT.has(model.id))) {
        return { ...model, family: "qwen4", maxParallel: qwenCapacity(model.id), childSupported: true, contextWindow: qwenContext(model.id) };
    }
    if (model.provider === "neutrino-local" && model.id === "neutrino-2") return { ...model, family: "neutrino", maxParallel: 1, childSupported: true, contextWindow:32768 };
    if (model.provider === "muse-local" && MUSE.has(model.id)) return { ...model, family: "muse", maxParallel: 1, childSupported: (model.id === MUSE_SUBAGENT_MODEL || model.id === ORA_MODEL), ...((model.id === MUSE_SUBAGENT_MODEL || model.id === ORA_MODEL) ? { contextWindow:65536 } : {}) };
}
export function sameLocalWeights(a: ManagedModel, b: ManagedModel): boolean {
    return a.provider === b.provider && a.family === b.family && (a.family === "qwen4" ? QWEN_SWIFT.has(a.id) === QWEN_SWIFT.has(b.id) : a.id === b.id);
}
export function managedModelReference(ref?: string | boolean): ManagedModel | undefined {
	if (typeof ref !== "string") return;
	const slash = ref.indexOf("/");
	if (slash < 1) return;
	return managedModel({ provider: ref.slice(0, slash), id: ref.slice(slash + 1).split(":")[0]! });
}
/** Normalize only same-weight, same-or-smaller-context single-child aliases. */
export function localChildProfile(ref: string, available?: ReadonlyArray<{ fullId: string }>, _preservePair = true): string {
    const model = managedModelReference(ref);
    if (!model || !available) return ref;
    const suffix = ref.slice((model.provider + "/" + model.id).length);
    const profile = model.provider === "qwen4" && model.id === "qwen4"
        ? "qwen4/" + QWEN_SOLO_MODEL
        : model.provider === "muse-local" && model.id !== "muse-glimmer-image"
            ? "muse-local/" + (model.id === ORA_MODEL ? ORA_MODEL : MUSE_SUBAGENT_MODEL) : undefined;
    return profile && (model.family === "muse" || (managedModelReference(profile)?.contextWindow ?? Infinity) <= (model.contextWindow ?? 0))
        && available.some(m => m.fullId === profile) ? profile + suffix : ref;
}
export function configuredLocalModel(agent: { model?: string; modelProvider?: string; runner?: { type: string } } | undefined, parent?: ModelRef, available?: ReadonlyArray<{ fullId: string; contextWindow?: number }>): ManagedModel | undefined {
    if (!agent || (agent.runner && agent.runner.type !== "pi")) return;
    const ref = !agent.model || agent.model === "inherit"
        ? (parent ? parent.provider + "/" + parent.id : undefined)
        : agent.model.includes("/") ? agent.model : agent.modelProvider ? agent.modelProvider + "/" + agent.model : undefined;
    const model = ref ? managedModelReference(localChildProfile(ref, available, false)) : undefined;
    return model?.family === "qwen4"
        ? { ...model, contextWindow: Math.min(model.contextWindow!, available?.find(m => m.fullId === ref?.split(":")[0])?.contextWindow ?? Infinity), availableProfiles: available?.map(m => m.fullId), parallelAvailable: available ? available.some(m => m.fullId.startsWith("qwen4/" + (QWEN_SWIFT.has(model.id) ? "qwen4-swift" : "qwen4") + "-subagents-")) : false }
        : model;
}
/** Compact model-facing label: distinguish a configured alias from the batch ceiling. */
export function localConcurrencyLabel(model: ManagedModel): string {
    if (!model.childSupported) return "no validated child profile";
    if (model.family === "qwen4-m1") return "Qwen4-M1: 1×" + ((model.contextWindow ?? 32768)/1024) + "K (Mac GPU, serial only; overflow queues)";
    if (model.family === "neutrino") return "Neutrino-2: 1×32K (serial only; overflow queues)";
    if (model.family === "muse") return "Muse: 1×64K (serial only; overflow queues)";
    const cap = model.contextWindow ?? 262144;
    const capLabel = cap % 1024 === 0 ? (cap / 1024) + "K" : cap + " tokens";
    const variant = QWEN_SWIFT.has(model.id) ? "Qwen4-Swift" : "Qwen4";
    return variant + ": max 4 children (1×≤256K, 2×≤200K, 3×≤128K, 4×64K; cap " + capLabel + "/child; registered profiles only; overflow queues)";
}
export function localParallelismGuidance(refs: readonly (string | boolean | undefined)[], parent?: ModelRef): string | undefined {
	const models = refs.map(managedModelReference).filter((model): model is ManagedModel => Boolean(model));
	const main = managedModel(parent);
	if (!models.length && !main) return;
	return [
        "Each local host has a lease-managed GPU. Qwen4-M1 uses the separate Mac GPU with one serial slot at its selected 32K/64K/96K/128K profile; never silently substitute a PC or different profile. Stock Qwen4 and Qwen4-Swift are distinct weight packs: never substitute or overlap them. A known independent same-variant batch can use separate KV caches up to four children: 2 at up to 200K each, 3 at up to 128K, or 4 at 64K, subject to each configured context cap and registered profiles. A solo child retains its configured cap (up to 256K). Muse is SERIAL only at 65536 tokens. Neutrino-2 is SERIAL only at 32768 tokens; its draft head supports a single conversation and it cannot restore Strata KV checkpoints. Overflow queues automatically rather than failing on capacity: wait for occupied leases to release, and for incompatible profiles to finish and unload. Same-profile slots may be reused as they free. Late work never resizes a running context; do not manually poll, retry, or change models to bypass capacity. No cloud or different-model fallback for a managed local child. Avoid nested fanout from a local child unless necessary.",
		"A suspended local session requests a KV checkpoint; the gateway can restore it for the exact same serial model profile where supported. A missing, invalid, unsupported or parallel-profile checkpoint falls back to reading the conversation through prefill; preservation is best-effort, not guaranteed. When a different session displaces an idle serial slot, the gateway may automatically checkpoint a long context if measured prefill and checkpoint costs favor it; short or changed prefixes use normal prefill and backend prefix matching. Do not manually switch models or retry to manipulate cache hits. A child waiting on a blocking supervisor decision also suspends its lease; progress updates do not.",
		...(main ? ["The main local model suspends its own lease during delegated work and resumes after the children settle; do not poll repeatedly or try to keep the main model running alongside delegated local work. Supervisor questions may briefly hand the GPU back for a decision."] : []),
	].join(" ");
}

type LeaseAction = "acquire" | "renew" | "release";
export type LeaseRpc = (action: LeaseAction, session: string, model: string | undefined, purpose: "main" | "subagent", signal: AbortSignal, checkpoint?: boolean, metadata?: InferenceLeaseMetadata) => Promise<void>;
export class GatewayBusy extends Error {}
/** Explicit priority-on deferral, not a retryable capacity error. */
export class GatewayBackgroundDeferred extends Error {}
/** Only transport errors proving no TCP connection was established qualify.
 * A timeout/reset or an HTTP response may mean the gateway received the POST. */
export class GatewayUnavailableBeforeConnect extends Error {}
const PRECONNECT_CODES = new Set(["ECONNREFUSED","ENETUNREACH","EHOSTUNREACH","ENOTFOUND","EAI_AGAIN","ENETDOWN","EHOSTDOWN"]);
export function isProvenPreconnectFailure(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const candidate = error as Error & { code?: unknown; errors?: unknown[] };
	if (Array.isArray(candidate.errors)) return candidate.errors.length > 0 && candidate.errors.every(isProvenPreconnectFailure);
	if (typeof candidate.code === "string") return PRECONNECT_CODES.has(candidate.code);
	return candidate.cause !== undefined && candidate.cause !== error && isProvenPreconnectFailure(candidate.cause);
}
const DEFAULT_WAIT = 30 * 60 * 1000;
/** Per-workflow FIFO launch admission. The server additionally enforces the
 * same global limit across every process and computer; this prevents creating
 * excessive local child sessions before they have a slot. */
/** Plan only an admitted batch. Unknown late children remain solo. Each batch
 * segment contains one exact weight variant; registered aliases are mandatory. */
export function planLocalProfiles(
    calls: readonly { key: string; params: Record<string, unknown> }[],
    resolve: (params: Record<string, unknown>) => ManagedModel | undefined,
    globalLimit: number,
): Map<string, ManagedModel> {
    const result = new Map<string, ManagedModel>();
    const pending: { key: string; model: ManagedModel }[] = [];
    const variant = (model: ManagedModel) => QWEN_SWIFT.has(model.id) ? "swift" : "stock";
    const flush = () => {
        while (pending.length) {
            const first = pending[0]!.model;
            const prefix = variant(first) === "swift" ? "qwen4-swift" : "qwen4";
            const registered = (id: string, count: number) => pending.slice(0, count).every(item => item.model.availableProfiles?.includes("qwen4/" + id) === true);
            let count = Math.min(4, Math.max(1, globalLimit), pending.length);
            let chosen: ManagedModel | undefined;
            while (count > 1 && !chosen) {
                const cap = Math.min(...pending.slice(0, count).map(item => item.model.contextWindow ?? 262144));
                const ids = [prefix + "-subagents-200k", prefix + "-subagents-128k", prefix + "-subagents-64k"];
                for (const id of ids) {
                    const candidate = managedModel({provider: "qwen4", id});
                    if (candidate && candidate.maxParallel >= count && candidate.contextWindow! <= cap && registered(id, count)) {
                        chosen = candidate;
                        break;
                    }
                }
                if (!chosen) count--;
            }
            if (!chosen) { count = 1; chosen = first; }
            for (const item of pending.splice(0, count)) result.set(item.key, chosen);
        }
    };
    for (const call of calls) {
        const model = resolve(call.params);
        if (!model) continue;
        if (model.family !== "qwen4" || !model.childSupported) {
            flush(); result.set(call.key, model); continue;
        }
        if (pending.length && variant(pending[0]!.model) !== variant(model)) flush();
        pending.push({key: call.key, model});
    }
    flush();
    return result;
}
export class LocalProfileScheduler {
	private current?: ManagedModel;
	private active = 0;
	private tickets: Array<{ model: ManagedModel; resolve: (release: () => void) => void; signal: AbortSignal; abort: () => void }> = [];
	acquire(model: ManagedModel | undefined, signal: AbortSignal): Promise<() => void> {
		if (!model) return Promise.resolve(() => {});
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const ticket = { model, resolve, signal, abort: () => {
				this.tickets = this.tickets.filter(t => t !== ticket);
				reject(signal.reason ?? new Error("Local profile launch canceled"));
				this.drain();
			} };
			this.tickets.push(ticket);
			signal.addEventListener("abort", ticket.abort, { once: true });
			this.drain();
		});
	}
	private drain() {
		while (this.tickets.length) {
			const ticket = this.tickets[0]!;
			if (this.current && ((this.current.provider !== ticket.model.provider || this.current.id !== ticket.model.id) || this.active >= this.current.maxParallel)) return;
			this.tickets.shift();
			ticket.signal.removeEventListener("abort", ticket.abort);
			this.current = ticket.model;
			this.active++;
			let done = false;
			ticket.resolve(() => {
				if (done) return;
				done = true;
				if (--this.active === 0) this.current = undefined;
				this.drain();
			});
		}
	}
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
		function abort() { clearTimeout(timer); reject(signal.reason ?? new Error("Local model lease canceled")); }
		signal.addEventListener("abort", abort, { once: true });
	});
}
/** Only an operator-owned loopback/Tailscale endpoint may receive the local token. */
export function validateLocalGatewayUrl(value: unknown): string {
	if (typeof value !== "string") throw new Error("Local model gateway baseUrl is required");
	const url = new URL(value);
	const parts = url.hostname.split(".").map(Number);
	const tailscale = parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
	if (!["http:","https:"].includes(url.protocol) || !["127.0.0.1","localhost","[::1]"].includes(url.hostname) && !tailscale
		|| url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Local model gateway must be an origin on loopback or Tailscale");
	return url.origin;
}
export function gatewayLeaseRpc(): LeaseRpc {
	// Operator-owned gateway only. Never derive the token destination from a model URL.
	const root = join(homedir(), ".pi", "qwen4-shared");
	const tokenPath = join(root, "token");
	const sessionRoutes = new Map<string, "pc" | "m1">();
    const send = async (route: "pc" | "m1", action: LeaseAction, session: string, model: string | undefined, purpose: "main" | "subagent", signal: AbortSignal, checkpoint?: boolean, metadata?: InferenceLeaseMetadata) => {
        let base: string;
		try {
			base = validateLocalGatewayUrl((JSON.parse(readFileSync(join(root,route === "m1" ? "m1-gateway.json" : "gateway.json"), "utf8")) as { baseUrl?: unknown }).baseUrl);
		} catch (error) {
			if (route === "pc" && platform() === "win32" && (error as NodeJS.ErrnoException).code === "ENOENT") base = "http://127.0.0.1:18090";
			else throw new Error("Configure ~/.pi/qwen4-shared/gateway.json with the trusted local gateway origin", { cause: error });
		}
		const sharedToken = readFileSync(tokenPath, "utf8").trim();
		if (!sharedToken) throw new Error("Local model gateway token is missing");
		const token = route === "m1" ? createHmac("sha256",sharedToken).update("qwen4-m1-gateway-v1").digest("hex") : sharedToken;
		const saveCheckpoint = action === "release" && checkpoint === true;
		// A suspension may serialize a large KV cache before releasing the GPU.
		const timeout = action === "acquire" ? 315_000 : action === "release" ? (saveCheckpoint ? 130_000 : 18_000) : 8_000;
		const response = await fetch(base + "/lease/" + action, {
			method: "POST",
			headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
			body: JSON.stringify({ session, ...(model ? { model } : {}), purpose, ...(saveCheckpoint ? { checkpoint: true } : {}), ...(metadata ? { correlation_id: metadata.correlation_id, attempt: metadata.attempt, workload_class: metadata.workload_class } : {}) }),
			signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
		}).catch(error => {
			if (action === "acquire" && isProvenPreconnectFailure(error)) {
				throw new GatewayUnavailableBeforeConnect("Local model gateway connection error before establishing a connection", { cause: error });
			}
			throw error;
		});
		const body = await response.json() as { ok?: boolean; error?: { message?: string; code?: string } };
		if (response.status === 409 && action === "acquire") {
			if (body.error?.code === "background_deferred" && metadata && metadata.workload_class >= 2) {
				throw new GatewayBackgroundDeferred("Local model background deferred: foreground demand");
			}
			throw new GatewayBusy("Local model profile busy");
		}
		if (!response.ok || body.ok !== true) throw new Error("Local model gateway " + action + " failed (HTTP " + response.status + ")");
    };
    return async (action, session, model, purpose, signal, checkpoint, metadata) => {
        const previous = sessionRoutes.get(session);
        const route = model ? (QWEN_M1_CONTEXT.has(model) ? "m1" : "pc") : (previous ?? "pc");
        // On a profile change across hosts, retire any pending checkpoint/lease on the old host.
        if (action === "acquire" && previous && previous !== route) {
            await send(previous,"release",session,undefined,purpose,signal,undefined,metadata);
            sessionRoutes.delete(session);
        }
        if (action === "acquire") sessionRoutes.set(session,route);
        try {
            await send(route,action,session,model,purpose,signal,checkpoint,metadata);
            if (action === "release") {
                if (checkpoint) sessionRoutes.set(session,route);
                else sessionRoutes.delete(session);
            }
        } catch (error) {
            if (action === "acquire" && !previous && error instanceof GatewayUnavailableBeforeConnect) sessionRoutes.delete(session);
            throw error;
        }
    };
}

export class LocalModelLease {
	readonly session = randomUUID();
	private readonly aborter = new AbortController();
	get closed() { return this.aborter.signal.aborted; }
	fresh() {
		// Fresh main sessions must not share a gateway correlation key.
		return new LocalModelLease(this.rpc, this.purpose, this.waitMs, this.retryMs, this.observation && {
			...this.observation, metadata: { ...this.observation.metadata, correlation_id: randomUUID() },
		});
	}
	private serial = Promise.resolve();
	private held: string | undefined;
	private touched = false;
	// A suspended UUID may still own a persisted checkpoint even without a GPU lease.
	private checkpointPending = false;
	private heartbeat: ReturnType<typeof setInterval> | undefined;
	private suspensionCount = 0;
	private selectionKnown = false;
	private selection?: ModelRef;
	get suspended() { return this.suspensionCount > 0; }
	/** A diagnostic/compaction replay may reuse an already-held lease, never
	 * acquire or renew outside the main before_provider_headers barrier. */
	cacheReplayHeader(model?: ModelRef): string | undefined {
		const target = managedModel(model);
		if (!target || this.closed || this.suspended || !this.heartbeat ||
			this.held !== target.id || this.selection?.provider !== target.provider ||
			this.selection.id !== target.id) return undefined;
		return this.session;
	}

	select(model?: ModelRef) { this.selectionKnown = true; this.selection = model; }
	reacquire(model?: ModelRef, signal?: AbortSignal) { return this.ensure(this.selectionKnown ? this.selection : model, signal); }
	private resumed: (() => void) | undefined;
	private suspension: Promise<void> | undefined;
	private readonly rpc: LeaseRpc;
	readonly purpose: "main" | "subagent";
	private readonly waitMs: number;
	private readonly retryMs: number;
	private readonly observation?: LocalInferenceObservation;
	constructor(rpc: LeaseRpc, purpose: "main" | "subagent", waitMs = DEFAULT_WAIT, retryMs = 500, observation?: LocalInferenceObservation) {
		this.rpc = rpc; this.purpose = purpose; this.waitMs = waitMs; this.retryMs = retryMs; this.observation = observation;
	}
	get workloadClass() { return this.observation?.metadata.workload_class; }
	private observationSequence = 0;
	private backgroundDeferred = false;
	private lastRoute?: "pc" | "m1";
	/** Compatibility: legacy callers keep the original arity and wire schema.
	 * Diagnostics can neither hold nor invalidate a lease if recording fails. */
	private async callRpc(action: LeaseAction, model: string | undefined, signal: AbortSignal, checkpoint?: boolean) {
		const observation = this.observation;
		if (!observation) return checkpoint === true
			? this.rpc(action, this.session, model, this.purpose, signal, true)
			: this.rpc(action, this.session, model, this.purpose, signal);
		const started = performance.now();
		const host = model ? QWEN_M1_CONTEXT.has(model) ? "m1" : "pc" : this.lastRoute;
		if (host) this.lastRoute = host;
		let outcome: LocalInferenceEvent["outcome"] = "ok";
		try {
			await this.rpc(action, this.session, model, this.purpose, signal, checkpoint, observation.metadata);
		} catch (error) {
			outcome = error instanceof GatewayBackgroundDeferred ? "deferred" : error instanceof GatewayBusy ? "busy" : error instanceof GatewayUnavailableBeforeConnect ? "preconnect" : signal.aborted ? "aborted" : "failed";
			throw error;
		} finally {
			// Success renewals are heartbeats, not new work; don't inflate logs.
			if (action !== "renew" || outcome !== "ok") {
				try { observation.observe?.({
					type: "local_inference_lease", ...observation.metadata, sequence: ++this.observationSequence,
					action, outcome, ...(host ? { host } : {}), ...(model ? { profile: model } : {}),
					durationMs: Math.max(0, performance.now() - started), ...(checkpoint ? { checkpointRequested: true } : {}),
				}); } catch { /* best-effort diagnostic only */ }
			}
		}
	}
	private queue<T>(run: () => Promise<T>): Promise<T> {
		const result = this.serial.catch(() => {}).then(run);
		this.serial = result.then(() => {}, () => {});
		return result;
	}
	private stopHeartbeat() { if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = undefined; }
	private async drop(checkpoint = false) {
		this.stopHeartbeat();
		// Nested suspensions must not discard an already saved checkpoint.
		if (!this.touched && (checkpoint || !this.checkpointPending)) return;
		// The session UUID is the authority; even a lost acquire response must be released.
		const signal = new AbortController().signal;
		const save = checkpoint && this.held !== undefined;
		if (save) {
			// The gateway may skip saving (e.g. parallel profiles); confirmed release
			// remains the admission barrier. The same UUID is used on reacquisition.
			await this.callRpc("release", this.held, signal, true);
			this.checkpointPending = true;
		} else {
			// Ordinary release/close also removes any persisted checkpoint.
			await this.callRpc("release", this.held, signal);
			this.checkpointPending = false;
		}
		this.held = undefined;
		this.touched = false;
	}
	/** Best-effort checkpoint and confirmed release before launching another profile. */
	async suspend(): Promise<() => Promise<void>> {
		if (++this.suspensionCount === 1) this.suspension = new Promise<void>(resolve => { this.resumed = resolve; });
		try { await this.queue(() => this.drop(true)); }
		catch (error) { this.resumeOne(); throw error; }
		let released = false;
		return async () => { if (!released) { released = true; this.resumeOne(); } };
	}
	private resumeOne() {
		if (--this.suspensionCount === 0) { this.resumed?.(); this.resumed = undefined; this.suspension = undefined; }
	}
	/** No queue lock held while waiting for a handoff; otherwise release would deadlock. */
	async ensure(model?: ModelRef, signal?: AbortSignal): Promise<void> {
		const target = managedModel(model);
		if (target && this.backgroundDeferred) throw new GatewayBackgroundDeferred("Local model background deferred for this session; retry on a new scheduled pass");
		if (this.purpose === "main" && target && target.provider === "qwen4" && (target.id.includes("-subagents-") || target.id === QWEN_SOLO_MODEL)) throw new Error("This Qwen4 profile is reserved for subagents");
		if (this.purpose === "subagent" && target && !target.childSupported) throw new Error("No validated subagent profile for " + target.provider + "/" + target.id + "; choose a supported local role explicitly");
		const abort = signal ? AbortSignal.any([signal, this.aborter.signal]) : this.aborter.signal;
		while (this.suspension) {
			const suspended = this.suspension;
			abort.throwIfAborted();
			const timeout = new AbortController();
			try {
				await Promise.race([suspended, pause(this.waitMs, AbortSignal.any([abort, timeout.signal])).then(() => { throw new Error("Local model handoff timed out"); })]);
			} finally { timeout.abort(); }
		}
		return this.queue(async () => {
			abort.throwIfAborted();
			if (target && this.backgroundDeferred) throw new GatewayBackgroundDeferred("Local model background deferred for this session; retry on a new scheduled pass");
			if (this.suspensionCount) throw new Error("Local model handoff is active");
			if (!target) { await this.drop(); return; }
			if (this.held && this.held !== target.id) await this.drop();
			if (this.held === target.id) {
				try { await this.callRpc("renew", target.id, abort); return; }
				catch { this.stopHeartbeat(); }
			}
			// Previous held or pending leases still require cleanup. Only a
			// first, proven pre-connect failure can establish that this UUID
			// never reached the gateway.
			let previousTouch = this.touched;
			this.touched = true;
			const until = Date.now() + this.waitMs;
			try {
				for (;;) {
					abort.throwIfAborted();
					try { await this.callRpc("acquire", target.id, abort); break; }
					catch (error) {
						if (error instanceof GatewayUnavailableBeforeConnect && !previousTouch) this.touched = false;
						if (!(error instanceof GatewayBusy) || Date.now() >= until) throw error;
						previousTouch = true; // a busy response can have created a FIFO ticket
						await pause(this.retryMs, abort);
					}
				}
			} catch (error) {
				// A priority-on explicit defer is terminal for this background
				// session, including the eager/start and provider-header hooks.
				// Do not create new tickets during Pi's own retry path.
				if (error instanceof GatewayBackgroundDeferred) this.backgroundDeferred = true;
				// A FIFO ticket, or even an acquired lease with lost response, must
				// be canceled immediately using the same UUID, not left to expiry.
				await this.drop().catch(() => {});
				throw error;
			}
			this.held = target.id;
			this.checkpointPending = false; // a held UUID is cleaned up by the normal release path
			this.stopHeartbeat();
			this.heartbeat = setInterval(() => {
				void this.queue(async () => {
					if (!this.held || this.suspensionCount || this.aborter.signal.aborted) return;
					await this.callRpc("renew", this.held, this.aborter.signal);
				}).catch(() => {});
			}, 10_000);
			this.heartbeat.unref?.();
		});
	}
	async release() { await this.queue(() => this.drop()); }
	async close() { this.aborter.abort(); this.resumed?.(); this.stopHeartbeat(); await this.release(); }
}
const LEASES = Symbol.for("pi-subagents.local-model-leases.v1");
const REQUEST_BARRIERS = Symbol.for("pi-subagents.local-model-request-barriers.v1");
const globals = globalThis as typeof globalThis & { [LEASES]?: WeakMap<object, LocalModelLease>; [REQUEST_BARRIERS]?: WeakMap<object, (ctx: ExtensionContext) => Promise<void>> };
const leases = () => globals[LEASES] ??= new WeakMap<object, LocalModelLease>();
export function registerLocalRequestBarrier(ctx: Pick<ExtensionContext,"sessionManager">, barrier: (ctx: ExtensionContext) => Promise<void>) {
	(globals[REQUEST_BARRIERS] ??= new WeakMap()).set(ctx.sessionManager, barrier);
}
export function localLeaseFor(ctx: Pick<ExtensionContext,"sessionManager">): LocalModelLease | undefined {
	return leases().get(ctx.sessionManager);
}
/** Native child sessions wire this inline regardless of ambient extension policy. */
export function registerLocalModelLease(pi: ExtensionAPI, initialLease: LocalModelLease, options: { beforeRequest?: (ctx: ExtensionContext) => Promise<void>; eager?: boolean; canEagerSelect?: (ctx: ExtensionContext) => boolean } = {}) {
	let lease = initialLease;
	let owner: object | undefined;
	pi.on("session_start", async (_event, ctx) => {
		if (lease.closed || (owner && owner !== ctx.sessionManager)) {
			if (!lease.closed) await lease.close();
			if (owner) leases().delete(owner);
			lease = lease.fresh();
		}
		owner = ctx.sessionManager;
		leases().set(ctx.sessionManager, lease);
		lease.select(ctx.model);
		if (options.eager && managedModel(ctx.model) && (options.canEagerSelect?.(ctx) ?? true)) await lease.ensure(ctx.model);
	});
	pi.on("model_select", async (event, ctx) => {
		if (lease.purpose !== "main") return;
		lease.select(event.model);
		if (!managedModel(event.model)) { await lease.release(); return; }
		// A selection during an in-flight local handoff is recorded but only
		// acquired after the actual delegated job settles.
		if (!lease.suspended && (options.canEagerSelect?.(ctx) ?? true)) await lease.ensure(event.model);
	});
	// Pi 1.5.2 resolves transformHeaders BEFORE provider onPayload. Use the
	// header hook as the admission barrier. Its exceptions are also caught by
	// Pi, so preinstall an invalid header: failed release/acquire cannot result
	// in a request with a still-valid previous lease.
	pi.on("before_provider_headers", async (event, ctx) => {
		if (!managedModel(ctx.model)) return;
		event.headers["X-Pi-Local-Lease"] = "blocked-" + lease.session;
		await options.beforeRequest?.(ctx);
		await globals[REQUEST_BARRIERS]?.get(ctx.sessionManager)?.(ctx);
		await lease.ensure(ctx.model, ctx.signal);
		event.headers["X-Pi-Local-Lease"] = lease.session;
	});
	if (initialLease.purpose === "subagent") {
		pi.on("tool_call", (event, ctx) => {
			if (managedModel(ctx.model) && event.toolName === "intercom" && (event.input as { action?: unknown }).action === "ask") {
				return { block: true, reason: "Local subagent blocking decisions must use contact_supervisor so the GPU can be released before the parent responds; use intercom send for non-blocking messages." };
			}
		});
	}
	const dispose = async () => {
		if (owner && leases().get(owner) === lease) {
			leases().delete(owner);
			globals[REQUEST_BARRIERS]?.delete(owner);
		}
		await lease.close();
	};
	pi.on("session_shutdown", async () => { await dispose(); });
	return dispose;
}
