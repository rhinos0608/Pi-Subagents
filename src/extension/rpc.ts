import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAsyncRunLocation } from "../runs/background/async-resume.ts";
import { deliverAsyncRunStop } from "../runs/foreground/async-stop-action.ts";
import { reconcileAsyncRun } from "../runs/background/stale-run-reconciler.ts";
import { resultPayloadPathForSessionRun } from "../runs/background/result-files.ts";
import { readCompletionArchive, readCompletionReplay } from "../runs/background/completion-replay.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { resolveCurrentSessionId } from "../shared/session-identity.ts";
import {
	type AsyncJobStep,
	type Details,
	type SubagentState,
	type TokenUsage,
	DIRS,
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	SUBAGENT_CHILD_STATUS_EVENT,
	SUBAGENT_PROCESS_TERMINAL_EVENT,
	SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
	type SubagentChildStatusEvent,
} from "../shared/types.ts";
import { sanitizeDisplayText, truncateDisplayText } from "../shared/display-text.ts";
import { decodeUtf8Tail } from "../shared/utf8.ts";
import { readStatus } from "../shared/utils.ts";
import { normalizePublicSubagentExecution } from "./public-execution.ts";
import { collectSubagentCost, SUBAGENT_COST_REPORT_VERSION } from "../slash/subagent-cost.ts";
import { ASYNC_STATUS_SNAPSHOT_KIND, ASYNC_STATUS_SNAPSHOT_VERSION, buildAsyncStatusSnapshotForState } from "../runs/background/async-status-snapshot.ts";
import { isStoppableAsyncStatusStep, resolveAsyncStatusChild, stopStoppableAsyncStatusChildren, type ResolvedAsyncStatusChild } from "../runs/shared/child-identity.ts";

export const SUBAGENT_RPC_PROTOCOL_VERSION = 1;
export const SUBAGENT_RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
export const SUBAGENT_RPC_READY_EVENT = "subagents:rpc:v1:ready";
export const SUBAGENT_RPC_REPLY_EVENT_PREFIX = "subagents:rpc:v1:reply:";

export const SUBAGENT_RPC_METHODS = ["ping", "status", "manage", "spawn", "steer", "interrupt", "stop", "resume", "result", "cost"] as const;
export type SubagentRpcMethod = typeof SUBAGENT_RPC_METHODS[number];
export type RpcTerminalState = "complete" | "failed" | "paused" | "stopped" | "rejected";
export type RpcResult =
	| { runId: string; ready: false; state: string }
	| { runId: string; ready: true; state: RpcTerminalState; outcome: "success" | "failure" | "paused" | "stopped"; output: string; outputAvailable: boolean; outputTruncated: boolean };

export interface SubagentRpcRequestEnvelope {
	version: typeof SUBAGENT_RPC_PROTOCOL_VERSION;
	requestId: string;
	method: SubagentRpcMethod;
	params?: unknown;
	source?: {
		extension?: string;
		[key: string]: unknown;
	};
}

export type SubagentRpcReplyEnvelope<T = unknown> = {
	version: typeof SUBAGENT_RPC_PROTOCOL_VERSION;
	requestId: string;
	method?: SubagentRpcMethod;
	success: true;
	data: T;
} | {
	version: typeof SUBAGENT_RPC_PROTOCOL_VERSION;
	requestId: string;
	method?: SubagentRpcMethod;
	success: false;
	error: {
		code: SubagentRpcErrorCode;
		message: string;
	};
};

export const SUBAGENT_RPC_MANAGEMENT_ACTIONS = [
	"schedule.list",
	"schedule.show",
	"schedule.history",
	"schedule.pause",
	"schedule.resume",
	"schedule.run",
	"schedule.delete",
] as const;

type SubagentRpcManagementAction = typeof SUBAGENT_RPC_MANAGEMENT_ACTIONS[number];

type SubagentRpcErrorCode =
	| "invalid_request"
	| "invalid_params"
	| "unsupported_version"
	| "unsupported_method"
	| "no_active_session"
	| "execution_failed"
	| "not_found"
	| "invalid_state";

interface EventBus {
	on(event: string, handler: (data: unknown) => void): (() => void) | void;
	emit(event: string, data: unknown): void;
}

export interface SubagentRpcFleetEntry {
	/** Opaque key for client-side reconciliation; never a run or async identifier. */
	key: string;
	/** Resolved child agent/role name. */
	agent: string;
	role?: string;
	model?: string;
	effort?: string;
	startedAt: number;
	tokens: TokenUsage;
	goal?: string;
}

export interface SubagentRpcFleetStatus {
	version: 1;
	entries: SubagentRpcFleetEntry[];
	/** Total active children before the bounded entries window. */
	totalActive: number;
	topLevelAsyncCapacity: { used: number; limit: number };
	omitted: number;
}

const MAX_FLEET_ENTRIES = 16;
const MAX_FLEET_CANDIDATES = 256;
const MAX_AGENT_LENGTH = 96;
const MAX_GOAL_LENGTH = 512;
const MAX_METADATA_LENGTH = 128;

function displayText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = sanitizeDisplayText(value.slice(0, 4_096));
	return normalized ? truncateDisplayText(normalized, maxLength) : undefined;
}

function publicTokens(value: unknown): TokenUsage {
	const record = isRecord(value) ? value : {};
	const count = (field: "input" | "output" | "total") => {
		const raw = record[field];
		return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
			? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(raw))
			: 0;
	};
	const input = count("input");
	const output = count("output");
	const sum = Math.min(Number.MAX_SAFE_INTEGER, input + output);
	const optionalCount = (field: "window" | "windowPeak") => {
		const raw = record[field];
		return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
			? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(raw))
			: undefined;
	};
	const window = optionalCount("window");
	const windowPeak = optionalCount("windowPeak");
	return {
		input,
		output,
		total: Math.max(sum, count("total")),
		...(window !== undefined ? { window } : {}),
		...(windowPeak !== undefined ? { windowPeak } : {}),
	};
}

function activeState(value: unknown): boolean {
	return value === "running" || value === "queued" || value === "pending";
}

interface FleetKeyState {
	sessionId: string | null;
	next: number;
	keys: Map<string, string>;
}

interface FleetCandidate {
	internalKey: string;
	agent: unknown;
	role?: unknown;
	model?: unknown;
	effort?: unknown;
	startedAt: unknown;
	tokens?: unknown;
	goal?: unknown;
}

type StatusRpcParams = Pick<SubagentParamsLike, "id" | "runId" | "dir" | "index" | "view" | "lines">;

function buildFleetStatus(
	state: SubagentState | undefined,
	keyState: FleetKeyState,
	sessionId: string | null | undefined,
): SubagentRpcFleetStatus {
	const authoritativeSessionId = sessionId ?? null;
	if (keyState.sessionId !== authoritativeSessionId) {
		keyState.sessionId = authoritativeSessionId;
		keyState.next = 0;
		keyState.keys.clear();
	}
	if (!state || !authoritativeSessionId || state.currentSessionId !== authoritativeSessionId) {
		keyState.keys.clear();
		return { version: 1, entries: [], totalActive: 0, topLevelAsyncCapacity: { used: 0, limit: 0 }, omitted: 0 };
	}

	let totalActive = 0;
	const candidates: FleetCandidate[] = [];
	const addCandidate = (candidate: FleetCandidate) => {
		totalActive += 1;
		if (candidates.length < MAX_FLEET_CANDIDATES) candidates.push(candidate);
	};
	for (const control of state.foregroundControls.values()) {
		if (control.sessionId !== authoritativeSessionId) continue;
		if (control.activeChildren?.size) {
			for (const child of control.activeChildren.values()) addCandidate({
				internalKey: `foreground:${control.runId}:${child.index}`,
				agent: child.agent,
				model: child.model,
				effort: child.thinking,
				startedAt: child.startedAt,
				tokens: { input: child.inputTokens ?? 0, output: child.outputTokens ?? 0, total: child.tokens ?? 0, ...(child.window !== undefined ? { window: child.window } : {}), ...(child.windowPeak !== undefined ? { windowPeak: child.windowPeak } : {}) },
			});
		} else {
			addCandidate({
				internalKey: `foreground:${control.runId}:${control.currentIndex ?? 0}`,
				agent: control.currentAgent ?? control.mode,
				model: control.model,
				effort: control.thinking,
				startedAt: control.startedAt,
				tokens: { input: control.inputTokens ?? 0, output: control.outputTokens ?? 0, total: control.tokens ?? 0, ...(control.window !== undefined ? { window: control.window } : {}), ...(control.windowPeak !== undefined ? { windowPeak: control.windowPeak } : {}) },
			});
		}
	}
	for (const job of state.asyncJobs.values()) {
		if (job.sessionId !== authoritativeSessionId || !activeState(job.status)) continue;
		const startedAt = job.startedAt ?? job.updatedAt;
		if (job.mode === "workflow") {
			addCandidate({
				internalKey: `async:${job.asyncId}`,
				agent: "workflow",
				startedAt,
				tokens: job.totalTokens,
			});
			continue;
		}
		const steps: AsyncJobStep[] | undefined = job.steps?.length
			? job.steps
			: job.agents?.map((agent, index) => ({
				agent,
				index,
				status: job.status === "queued" ? "pending" : "running",
			}));
		if (!steps?.length) {
			addCandidate({
				internalKey: `async:${job.asyncId}`,
				agent: job.mode ?? "subagent",
				startedAt,
				tokens: job.totalTokens,
			});
			continue;
		}
		for (const [offset, step] of steps.entries()) {
			if (!activeState(step.status)) continue;
			const index = step.index ?? offset;
			if (step.status === "pending" && job.mode === "chain" && !job.activeParallelGroup && index !== (job.currentStep ?? 0)) continue;
			addCandidate({
				internalKey: `async:${job.asyncId}:${index}`,
				agent: step.agent,
				role: step.label,
				model: step.model,
				effort: step.thinking,
				startedAt: step.startedAt ?? startedAt,
				tokens: step.tokens ?? (steps.length === 1 ? job.totalTokens : undefined),
			});
		}
	}

	candidates.sort((left, right) => {
		const leftStarted = typeof left.startedAt === "number" ? left.startedAt : Number.MAX_SAFE_INTEGER;
		const rightStarted = typeof right.startedAt === "number" ? right.startedAt : Number.MAX_SAFE_INTEGER;
		return leftStarted - rightStarted || left.internalKey.localeCompare(right.internalKey);
	});
	const activeKeys = new Set(candidates.map((candidate) => candidate.internalKey));
	const entries: SubagentRpcFleetEntry[] = [];
	for (const candidate of candidates) {
		if (entries.length >= MAX_FLEET_ENTRIES) break;
		const agent = displayText(candidate.agent, MAX_AGENT_LENGTH);
		const startedAt = candidate.startedAt;
		if (!agent || typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt < 0) continue;
		let key = keyState.keys.get(candidate.internalKey);
		if (!key) {
			key = `fleet-${++keyState.next}`;
			keyState.keys.set(candidate.internalKey, key);
		}
		const role = displayText(candidate.role, MAX_AGENT_LENGTH);
		const model = displayText(candidate.model, MAX_METADATA_LENGTH);
		const effort = displayText(candidate.effort, MAX_METADATA_LENGTH);
		const goal = displayText(candidate.goal, MAX_GOAL_LENGTH);
		entries.push({
			key,
			agent,
			...(role ? { role } : {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			startedAt,
			tokens: publicTokens(candidate.tokens),
			...(goal ? { goal } : {}),
		});
	}
	for (const internalKey of keyState.keys.keys()) {
		if (!activeKeys.has(internalKey)) keyState.keys.delete(internalKey);
	}
	const omitted = Math.max(0, totalActive - entries.length);
	return { version: 1, entries, totalActive, topLevelAsyncCapacity: state.activeAsyncCapacity ?? { used: 0, limit: 0 }, omitted };
}

interface RegisterSubagentRpcBridgeOptions {
	events: EventBus;
	getContext: () => ExtensionContext | null;
	execute: (
		id: string,
		params: SubagentParamsLike,
		signal: AbortSignal,
		onUpdate: ((result: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	) => Promise<AgentToolResult<Details>>;
	asyncDirRoot?: string;
	resultsDir?: string;
	kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
	now?: () => number;
	/** Native live state, projected into the optional public fleet-status capability. */
	state?: SubagentState;
	maxResultCacheEntries?: number;
	resultCacheTtlMs?: number;
	resultOutputCapChars?: number;
}

class SubagentRpcError extends Error {
	readonly code: SubagentRpcErrorCode;

	constructor(code: SubagentRpcErrorCode, message: string) {
		super(message);
		this.name = "SubagentRpcError";
		this.code = code;
	}
}

export function subagentRpcReplyEvent(requestId: string): string {
	return `${SUBAGENT_RPC_REPLY_EVENT_PREFIX}${requestId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertRequestId(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0 || /[\r\n]/.test(value)) {
		throw new SubagentRpcError("invalid_request", "RPC requestId must be a non-empty string without newlines.");
	}
	return value;
}

function assertRecordParams(params: unknown, method: SubagentRpcMethod): Record<string, unknown> {
	if (params === undefined) return {};
	if (!isRecord(params)) throw new SubagentRpcError("invalid_params", `RPC ${method} params must be an object.`);
	return params;
}

function textFromToolResult(result: AgentToolResult<Details>): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

type ToolResultWithError = AgentToolResult<Details> & { isError?: boolean };

function dataFromToolResult(result: ToolResultWithError): { text: string; details?: Details; isError?: boolean } {
	return {
		text: textFromToolResult(result),
		...(result.details ? { details: result.details } : {}),
		...(result.isError ? { isError: true } : {}),
	};
}

function failIfToolError(result: ToolResultWithError): void {
	if (!result.isError) return;
	throw new SubagentRpcError("execution_failed", textFromToolResult(result) || "Subagent RPC execution failed.");
}

function normalizeTargetParamsFromRecord(input: Record<string, unknown>): Pick<SubagentParamsLike, "id" | "runId" | "dir" | "index"> {
	const output: Pick<SubagentParamsLike, "id" | "runId" | "dir" | "index"> = {};
	for (const key of ["id", "runId", "dir"] as const) {
		const value = input[key];
		if (value === undefined) continue;
		if (typeof value !== "string" || !value.trim()) throw new SubagentRpcError("invalid_params", `RPC ${key} must be a non-empty string.`);
		output[key] = value;
	}
	if (input.index !== undefined) {
		if (typeof input.index !== "number" || !Number.isSafeInteger(input.index) || input.index < 0) throw new SubagentRpcError("invalid_params", "RPC index must be a non-negative integer.");
		output.index = input.index;
	}
	return output;
}

function normalizeTargetParams(params: unknown, method: SubagentRpcMethod): Pick<SubagentParamsLike, "id" | "runId" | "dir" | "index"> {
	return normalizeTargetParamsFromRecord(assertRecordParams(params, method));
}

function normalizeStatusParams(params: unknown): StatusRpcParams {
	const input = assertRecordParams(params, "status");
	const output: StatusRpcParams = normalizeTargetParamsFromRecord(input);
	if (input.view !== undefined) {
		if (input.view !== "fleet" && input.view !== "transcript") throw new SubagentRpcError("invalid_params", "RPC status view must be fleet or transcript.");
		output.view = input.view;
	}
	if (input.lines !== undefined) {
		if (typeof input.lines !== "number" || !Number.isSafeInteger(input.lines) || input.lines < 1 || input.lines > 500) throw new SubagentRpcError("invalid_params", "RPC status lines must be an integer between 1 and 500.");
		output.lines = input.lines;
	}
	return output;
}

function hasStatusTarget(params: StatusRpcParams): boolean {
	return params.id !== undefined
		|| params.runId !== undefined
		|| params.dir !== undefined
		|| params.index !== undefined
		|| params.view !== undefined
		|| params.lines !== undefined;
}

function canUseInMemoryStatus(state: SubagentState | undefined, sessionId: string | undefined): state is SubagentState {
	return Boolean(
		state
			&& sessionId
			&& state.currentSessionId === sessionId
			&& state.statusProjectionSessionId === sessionId
			&& state.foregroundControls instanceof Map
			&& state.asyncJobs instanceof Map,
	);
}

function inMemoryStatusSummary(fleet: SubagentRpcFleetStatus): string {
	const noun = fleet.totalActive === 1 ? "child" : "children";
	return `In-memory subagent status: ${fleet.totalActive} active ${noun}.`;
}

function sessionData(ctx: ExtensionContext | null): { cwd?: string; sessionId?: string; sessionFile?: string | null } {
	if (!ctx) return {};
	return {
		cwd: ctx.cwd,
		sessionId: ctx.sessionManager.getSessionId() ?? undefined,
		sessionFile: ctx.sessionManager.getSessionFile() ?? null,
	};
}

function pingData(ctx: ExtensionContext | null) {
	return {
		version: SUBAGENT_RPC_PROTOCOL_VERSION,
		methods: [...SUBAGENT_RPC_METHODS],
		capabilities: {
			status: true,
			result: true,
			statusProjection: { version: 1, untargeted: "in-memory-when-ready", targeted: "executor" },
			managementActions: [...SUBAGENT_RPC_MANAGEMENT_ACTIONS],
			fleetStatus: { version: 1 },
			asyncStatusSnapshot: { kind: ASYNC_STATUS_SNAPSHOT_KIND, version: ASYNC_STATUS_SNAPSHOT_VERSION },
			asyncSpawn: true,
			steer: true,
			nonRecoveringSteer: true,
			interrupt: true,
			stop: true,
			resume: true,
			launchResolvedExtensions: { version: 1, source: "launch-resolved" },
			runtimeAcknowledgedExtensions: { version: 1, source: "child-runtime", event: "subagent:acknowledge-extension" },
			processTerminalProof: { version: 1, lifecycleArtifactVersion: SUBAGENT_LIFECYCLE_ARTIFACT_VERSION },
			cost: { version: SUBAGENT_COST_REPORT_VERSION },
		},
		events: {
			ready: SUBAGENT_RPC_READY_EVENT,
			request: SUBAGENT_RPC_REQUEST_EVENT,
			replyPrefix: SUBAGENT_RPC_REPLY_EVENT_PREFIX,
			asyncComplete: SUBAGENT_ASYNC_COMPLETE_EVENT,
			childStatus: SUBAGENT_CHILD_STATUS_EVENT,
			processTerminal: SUBAGENT_PROCESS_TERMINAL_EVENT,
		},
		session: sessionData(ctx),
	};
}

async function executeChecked(
	options: RegisterSubagentRpcBridgeOptions,
	ctx: ExtensionContext,
	requestId: string,
	method: SubagentRpcMethod,
	params: SubagentParamsLike,
): Promise<{ text: string; details?: Details; isError?: boolean }> {
	// Internal/system params (runId/dir/index/view/lines/mode/steeringRecovery/
	// async/worktree/output/quiet) are validated per-method above and enforced by
	// the executor boundary; they must NOT be checked against the model-facing
	// 9-field public schema here.
	const controller = new AbortController();
	const result = await options.execute(`rpc-${method}-${requestId}`, params, controller.signal, undefined, ctx);
	failIfToolError(result);
	return dataFromToolResult(result);
}

function manageParams(params: unknown): SubagentParamsLike {
	const input = assertRecordParams(params, "manage");
	if (typeof input.action !== "string" || !(SUBAGENT_RPC_MANAGEMENT_ACTIONS as readonly string[]).includes(input.action)) {
		throw new SubagentRpcError(
			"invalid_params",
			`RPC manage action must be one of: ${SUBAGENT_RPC_MANAGEMENT_ACTIONS.join(", ")}.`,
		);
	}
	if (input.id !== undefined && (typeof input.id !== "string" || !input.id.trim())) {
		throw new SubagentRpcError("invalid_params", "RPC manage id must be a non-empty string.");
	}
	const action = input.action as SubagentRpcManagementAction;
	const requiresId = action !== "schedule.list";
	if (requiresId && typeof input.id !== "string") {
		throw new SubagentRpcError("invalid_params", `RPC manage ${action} requires id.`);
	}
	if (action === "schedule.run" && input.quiet !== undefined && typeof input.quiet !== "boolean") {
		throw new SubagentRpcError("invalid_params", "RPC manage quiet must be a boolean.");
	}
	const output: SubagentParamsLike = {
		action,
		...(typeof input.id === "string" ? { id: input.id.trim() } : {}),
		...(action === "schedule.run" && input.quiet === true ? { quiet: true } : {}),
	};
	return output;
}

function spawnParams(params: unknown): SubagentParamsLike {
	const input = assertRecordParams(params, "spawn");
	const normalized = normalizePublicSubagentExecution(input);
	if (!normalized.ok) throw new SubagentRpcError("invalid_params", normalized.error);
	if (normalized.params.action !== undefined) {
		throw new SubagentRpcError("invalid_params", "RPC spawn does not accept management/control actions. Use status or interrupt RPC methods instead.");
	}
	if (input.async === false) {
		throw new SubagentRpcError("invalid_params", "RPC spawn only supports detached async launches; omit async or set async: true.");
	}
	return { ...(normalized.params as SubagentParamsLike), async: true };
}

function steerParams(params: unknown): SubagentParamsLike {
	const input = assertRecordParams(params, "steer");
	if (typeof input.message !== "string" || !input.message.trim())
		throw new SubagentRpcError("invalid_params", "RPC steer requires a non-empty message.");
	const target = normalizeTargetParams(input, "steer");
	if (!target.id && !target.runId && !target.dir) throw new SubagentRpcError("invalid_params", "RPC steer requires id, runId, or dir.");
	if (input.mode !== undefined && input.mode !== "steer" && input.mode !== "follow_up" && input.mode !== "auto") throw new SubagentRpcError("invalid_params", "RPC steer mode must be steer, follow_up, or auto.");
	return {
		action: "steer",
		...target,
		message: input.message.trim(),
		...(typeof input.mode === "string" ? { mode: input.mode as "steer" | "follow_up" | "auto" } : {}),
		steeringRecovery: false,
	};
}

function resumeParams(params: unknown): SubagentParamsLike {
	const input = assertRecordParams(params, "resume");
	if (typeof input.message !== "string" || !input.message.trim())
		throw new SubagentRpcError("invalid_params", "RPC resume requires a non-empty message.");
	const target = normalizeTargetParams(input, "resume");
	if (!target.id && !target.runId && !target.dir) throw new SubagentRpcError("invalid_params", "RPC resume requires id, runId, or dir.");
	if (input.output !== undefined && (typeof input.output !== "string" || !input.output.trim()))
		throw new SubagentRpcError("invalid_params", "RPC resume output must be a non-empty path.");
	if (input.outputMode !== undefined && input.outputMode !== "file-only")
		throw new SubagentRpcError("invalid_params", "RPC resume supports only file-only output mode.");
	return {
		action: "resume",
		...target,
		message: input.message.trim(),
		...(typeof input.output === "string" ? { output: input.output.trim(), outputMode: "file-only" } : {}),
	};
}

function stopAsyncRun(
	params: unknown,
	options: RegisterSubagentRpcBridgeOptions,
	ctx: ExtensionContext,
): { runId: string; asyncDir: string; previousState: string; state: "stopping"; message: string; childId?: string } {
	const input = assertRecordParams(params, "stop");
	const rawChildId = input.childId;
	if (rawChildId !== undefined && (typeof rawChildId !== "string" || !rawChildId.trim() || /[\r\n]/.test(rawChildId) || rawChildId.length > 256)) {
		throw new SubagentRpcError("invalid_params", "RPC stop childId must be a non-empty string without newlines and at most 256 characters.");
	}
	const childId = typeof rawChildId === "string" ? rawChildId : undefined;
	const target = normalizeTargetParams(input, "stop");
	const asyncDirRoot = options.asyncDirRoot ?? DIRS.async;
	const resultsDir = options.resultsDir ?? DIRS.results;
	let location;
	try {
		location = resolveAsyncRunLocation(target, asyncDirRoot, resultsDir);
	} catch (error) {
		throw new SubagentRpcError("invalid_params", error instanceof Error ? error.message : String(error));
	}
	if (!location.asyncDir) {
		throw new SubagentRpcError("not_found", "Async run not found or already completed; stop requires a live async run directory.");
	}

	const currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
	const initialStatus = readStatus(location.asyncDir);
	const initialRunId = initialStatus?.runId ?? location.resolvedId ?? path.basename(location.asyncDir);
	if (!initialStatus) throw new SubagentRpcError("not_found", `Status file not found for async run '${initialRunId}'.`);
	if (!currentSessionId || initialStatus.sessionId !== currentSessionId) {
		throw new SubagentRpcError("not_found", `Async run '${initialRunId}' was not found in the active session.`);
	}

	let child: ResolvedAsyncStatusChild | undefined;
	const emitChildStopping = (runId: string, asyncDir: string, stoppedChild: ResolvedAsyncStatusChild, ts = options.now?.() ?? Date.now()): void => {
		options.events.emit(SUBAGENT_CHILD_STATUS_EVENT, {
			type: "subagent.child-status",
			version: 1,
			runId,
			childId: stoppedChild.id,
			status: "stopping",
			ts,
			reason: "rpc",
			source: "rpc",
			asyncDir,
			stepIndex: stoppedChild.index,
			agent: stoppedChild.step.agent,
			...(stoppedChild.step.runId ? { childRunId: stoppedChild.step.runId } : {}),
			...(stoppedChild.step.workflowKey ? { workflowKey: stoppedChild.step.workflowKey } : {}),
			...(stoppedChild.step.phase ? { phase: stoppedChild.step.phase } : {}),
			...(stoppedChild.step.label ? { label: stoppedChild.step.label } : {}),
		} satisfies SubagentChildStatusEvent);
	};
	if (childId !== undefined) {
		const resolution = resolveAsyncStatusChild(initialStatus, childId);
		if (!resolution.ok) throw new SubagentRpcError(resolution.code === "not_found" ? "not_found" : "invalid_params", resolution.message);
		child = resolution.child;
		if (!isStoppableAsyncStatusStep(child.step)) {
			throw new SubagentRpcError("invalid_state", `Child '${childId}' in async run '${initialRunId}' is ${child.step.status}; stop only supports pending or running children.`);
		}
	}
	if (initialStatus.mode === "workflow" && initialStatus.state === "running") {
		const stopChild = options.state?.workflowChildStops?.get(initialRunId);
		if (child) {
			if (stopChild) {
				if (!stopChild(child.id, `Workflow child '${child.id}' stopped by RPC.`)) throw new SubagentRpcError("invalid_state", `Child '${childId}' in workflow ${initialRunId} is not available to stop.`);
				emitChildStopping(initialRunId, location.asyncDir, child);
				return {
					runId: initialRunId,
					asyncDir: location.asyncDir,
					previousState: initialStatus.state,
					state: "stopping",
					childId: child.id,
					message: `Stop requested for child ${child.id} in async run ${initialRunId}.`,
				};
			}
		}
		const workflowController = options.state?.workflowControllers?.get(initialRunId);
		if (workflowController && !child) {
			stopStoppableAsyncStatusChildren(initialStatus, stopChild, "Workflow stopped by RPC.");
			workflowController.abort(new Error("Workflow stopped by RPC."));
			return {
				runId: initialRunId,
				asyncDir: location.asyncDir,
				previousState: initialStatus.state,
				state: "stopping",
				message: `Stop requested for async run ${initialRunId}.`,
			};
		}
		// Workflow controls live in-process; a persisted run directory cannot restore them.
		throw new SubagentRpcError("invalid_state", child
			? `Child '${child.id}' in workflow ${initialRunId} has no live stop callback available.`
			: `Workflow ${initialRunId} has no live run controller available to stop.`);
	}

	let status;
	try {
		status = reconcileAsyncRun(location.asyncDir, { resultsDir, kill: options.kill, now: options.now }).status;
	} catch (error) {
		throw new SubagentRpcError("execution_failed", error instanceof Error ? error.message : String(error));
	}
	const runId = status?.runId ?? initialRunId;
	if (!status) throw new SubagentRpcError("not_found", `Status file not found for async run '${runId}'.`);
	if (status.sessionId !== currentSessionId) {
		throw new SubagentRpcError("not_found", `Async run '${runId}' was not found in the active session.`);
	}
	const pausedWholeRun = status.state === "paused" && childId === undefined;
	if (status.state !== "running" && status.state !== "queued" && !pausedWholeRun) {
		throw new SubagentRpcError("invalid_state", `Async run ${runId} is ${status.state}; stop only supports running or queued async runs, or a paused whole run.`);
	}
	if (childId !== undefined) {
		const resolution = resolveAsyncStatusChild(status, childId);
		if (!resolution.ok) throw new SubagentRpcError(resolution.code === "not_found" ? "not_found" : "invalid_params", resolution.message);
		child = resolution.child;
		if (!isStoppableAsyncStatusStep(child.step)) {
			throw new SubagentRpcError("invalid_state", `Child '${childId}' in async run '${runId}' is ${child.step.status}; stop only supports pending or running children.`);
		}
	}

	try {
		const failure = deliverAsyncRunStop({
			asyncDir: location.asyncDir,
			status,
			resultsDir,
			pid: status.pid,
			kill: options.kill,
			now: options.now,
			source: "rpc-stop",
			...(child ? { targetIndex: child.index, childId: child.id } : {}),
		});
		if (failure) throw new Error(`Stop request persisted for paused async run ${runId}, but terminal proof is not ready (${failure}). Retry stop after runner shutdown is observed.`);
	} catch (error) {
		throw new SubagentRpcError("execution_failed", error instanceof Error ? error.message : String(error));
	}
	if (child) emitChildStopping(runId, location.asyncDir, child);

	// This is an acceptance receipt, not terminal proof, even when a proven paused run was sealed.
	return {
		runId,
		asyncDir: location.asyncDir,
		previousState: status.state,
		state: "stopping",
		...(child ? { childId: child.id } : {}),
		message: child ? `Stop requested for child ${child.id} in async run ${runId}.` : `Stop requested for async run ${runId}.`,
	};
}

const RESULT_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DEFAULT_RESULT_CACHE_ENTRIES = 50;
const DEFAULT_RESULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_RESULT_OUTPUT_CAP = 50_000;
type ResultCacheEntry = { result: RpcResult; expiresAt: number };
function normalizeResultCacheEntries(value: number | undefined): number {
	if (value === undefined) return DEFAULT_RESULT_CACHE_ENTRIES;
	if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) throw new Error("maxResultCacheEntries must be a finite, non-negative integer.");
	return value;
}
function resultReady(runId: string, state: RpcTerminalState, output: string, cap: number, sourceTruncated = false): RpcResult {
	const chars = Array.from(output);
	const safeCap = Math.max(1, cap);
	const capTruncated = chars.length > safeCap;
	return { runId, ready: true, state, outcome: state === "complete" ? "success" : state === "paused" ? "paused" : state === "stopped" ? "stopped" : "failure", output: capTruncated ? chars.slice(-safeCap).join("") : output, outputAvailable: output.length > 0, outputTruncated: sourceTruncated || capTruncated };
}
function readBoundedFile(file: string, maxBytes: number): string {
	if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
	try { const fd = fs.openSync(file, "r"); try { const size = fs.fstatSync(fd).size; const length = Math.max(0, Math.min(size, Math.floor(maxBytes))); const buf = Buffer.alloc(length); const bytesRead = fs.readSync(fd, buf, 0, length, 0); return buf.subarray(0, bytesRead).toString("utf8"); } finally { fs.closeSync(fd); } } catch { return ""; }
}
function readBoundedFileTail(file: string, maxBytes: number): { text: string; truncated: boolean } {
	if (!Number.isFinite(maxBytes) || maxBytes <= 0) return { text: "", truncated: false };
	try { const fd = fs.openSync(file, "r"); try { const size = fs.fstatSync(fd).size; const length = Math.max(0, Math.min(size, Math.floor(maxBytes))); const buf = Buffer.alloc(length); const bytesRead = fs.readSync(fd, buf, 0, length, size - length); return { text: decodeUtf8Tail(buf.subarray(0, bytesRead)), truncated: size > maxBytes }; } finally { fs.closeSync(fd); } } catch { return { text: "", truncated: false }; }
}
/** Archive paths are runner-written, but the archive file itself is only integrity-pinned
 *  at the record level; entry paths must still be absolute so a tampered archive cannot
 *  turn the RPC result reader into a relative-path probe of the host cwd. */
function isSafeArchivePath(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !value.includes("\0") && path.isAbsolute(value);
}
function resultJson(file: string): Record<string, unknown> | undefined { try { const raw = readBoundedFile(file, 1_000_000); const value = raw ? JSON.parse(raw) : undefined; return isRecord(value) ? value : undefined; } catch { return undefined; } }
function terminalState(value: unknown): RpcTerminalState | undefined { return typeof value === "string" && ["complete", "failed", "paused", "stopped", "rejected"].includes(value) ? value as RpcTerminalState : undefined; }
function handleResult(params: unknown, options: RegisterSubagentRpcBridgeOptions, ctx: ExtensionContext, cache: Map<string, ResultCacheEntry>, maxResultCacheEntries: number): RpcResult {
	const input = assertRecordParams(params, "result");
	const runId = input.runId;
	if (Object.keys(input).length !== 1 || typeof runId !== "string" || !RESULT_RUN_ID.test(runId)) throw new SubagentRpcError("invalid_params", "RPC result requires valid runId.");
	let sessionId: string; try { sessionId = resolveCurrentSessionId(ctx.sessionManager); } catch { throw new SubagentRpcError("no_active_session", "No active session for RPC result."); }
	const now = options.now?.() ?? Date.now(); const cap = options.resultOutputCapChars ?? DEFAULT_RESULT_OUTPUT_CAP; const key = `${sessionId}:${runId}:${cap}`; const hit = cache.get(key); if (hit && hit.expiresAt > now) { cache.delete(key); cache.set(key, hit); return hit.result; } cache.delete(key);
	let result: RpcResult | undefined;
	const indexed = resultPayloadPathForSessionRun(options.resultsDir ?? DIRS.results, sessionId, runId); const payload = indexed ? resultJson(indexed) : undefined;
	if (payload && payload.sessionId === sessionId && (payload.runId === runId || payload.id === runId)) {
		let output = typeof payload.output === "string" ? payload.output : "";
		if (!output && Array.isArray(payload.results)) output = payload.results.map((entry) => !isRecord(entry) ? "" : typeof entry.output === "string" && entry.output ? entry.output : typeof entry.error === "string" ? `Error: ${entry.error}` : "").join("");
		if (!output && typeof payload.error === "string") output = `Error: ${payload.error}`;
		const sourceTruncated = payload.truncated === true || (Array.isArray(payload.results) && payload.results.some((entry) => isRecord(entry) && entry.truncated === true));
		result = resultReady(runId, terminalState(payload.state) ?? "complete", output, cap, sourceTruncated);
	}
	const resultsDir = options.resultsDir ?? DIRS.results; const replay = !result ? readCompletionReplay(resultsDir, runId, { sessionId, now }) : undefined;
	if (replay) { let output = ""; let sourceTruncated = false; for (const entry of readCompletionArchive(replay.archivePath)?.entries ?? []) { if (entry.text !== undefined) output += entry.text; else if (isSafeArchivePath(entry.path)) { const tail = readBoundedFileTail(entry.path, 2 * 1024 * 1024); output += tail.text; sourceTruncated ||= tail.truncated; } } result = resultReady(runId, terminalState(replay.completion.state) ?? "complete", output, cap, sourceTruncated); }
	if (!result) { const status = readStatus(path.join(options.asyncDirRoot ?? DIRS.async, runId)); if (status?.sessionId === sessionId) { const state = terminalState(status.state); result = state ? resultReady(runId, state, "", cap) : { runId, ready: false, state: status.state }; } }
	if (!result) throw new SubagentRpcError("not_found", `Async result '${runId}' not found in active session.`);
	if (result.ready) { cache.set(key, { result, expiresAt: now + (options.resultCacheTtlMs ?? DEFAULT_RESULT_CACHE_TTL_MS) }); while (cache.size > maxResultCacheEntries) cache.delete(cache.keys().next().value!); }
	return result;
}

async function handleRequest(
	request: SubagentRpcRequestEnvelope,
	options: RegisterSubagentRpcBridgeOptions,
	fleetKeys: FleetKeyState,
	resultCache: Map<string, ResultCacheEntry>,
	maxResultCacheEntries: number,
): Promise<unknown> {
	const ctx = options.getContext();
	if (request.method === "ping") return pingData(ctx);
	if (!ctx) throw new SubagentRpcError("no_active_session", "No active extension context for subagent RPC.");

	if (request.method === "manage") {
		return executeChecked(options, ctx, request.requestId, request.method, manageParams(request.params));
	}
	if (request.method === "spawn") {
		return executeChecked(options, ctx, request.requestId, request.method, spawnParams(request.params));
	}
	if (request.method === "result") return handleResult(request.params, options, ctx, resultCache, maxResultCacheEntries);
	if (request.method === "status") {
		const statusParams = normalizeStatusParams(request.params);
		let sessionId: string | undefined;
		if (!hasStatusTarget(statusParams)) {
			try {
				sessionId = resolveCurrentSessionId(ctx.sessionManager);
			} catch {
				// Let the executor produce the canonical error when session identity is unavailable.
			}
			if (canUseInMemoryStatus(options.state, sessionId)) {
				const fleet = buildFleetStatus(options.state, fleetKeys, sessionId);
				const asyncSnapshot = buildAsyncStatusSnapshotForState(options.state, sessionId);
				return {
					text: inMemoryStatusSummary(fleet),
					details: { mode: "management", results: [] },
					fleet,
					asyncSnapshot,
				};
			}
		}
		const status = await executeChecked(
			options,
			ctx,
			request.requestId,
			request.method,
			{ action: "status", ...statusParams },
		);
		sessionId ??= resolveCurrentSessionId(ctx.sessionManager);
		return {
			...status,
			fleet: buildFleetStatus(
				options.state,
				fleetKeys,
				sessionId,
			),
			asyncSnapshot: buildAsyncStatusSnapshotForState(options.state, sessionId),
		};
	}
	if (request.method === "steer") {
		return executeChecked(options, ctx, request.requestId, request.method, steerParams(request.params));
	}
	if (request.method === "interrupt") {
		return executeChecked(options, ctx, request.requestId, request.method, { action: "interrupt", ...normalizeTargetParams(request.params, "interrupt") });
	}
	if (request.method === "stop") {
		return stopAsyncRun(request.params, options, ctx);
	}
	if (request.method === "resume") {
		return executeChecked(options, ctx, request.requestId, request.method, resumeParams(request.params));
	}
	if (request.method === "cost") {
		// The same parent-plus-child accounting `/subagent-cost` renders, as data.
		// Read-only: it walks the current session branch and existing artifacts,
		// so callers should request it on their own turn boundaries, not on a timer.
		if (request.params !== undefined && !isRecord(request.params)) throw new SubagentRpcError("invalid_params", "RPC cost params must be an object when provided.");
		return collectSubagentCost(ctx, options.state ?? { baseCwd: ctx.cwd });
	}
	throw new SubagentRpcError("unsupported_method", `Unsupported subagent RPC method: ${String(request.method)}`);
}

function parseRequest(raw: unknown): SubagentRpcRequestEnvelope {
	if (!isRecord(raw)) throw new SubagentRpcError("invalid_request", "Subagent RPC request must be an object.");
	const requestId = assertRequestId(raw.requestId);
	if (raw.version !== SUBAGENT_RPC_PROTOCOL_VERSION) {
		throw new SubagentRpcError("unsupported_version", `Unsupported subagent RPC version: ${String(raw.version)}.`);
	}
	if (typeof raw.method !== "string" || !(SUBAGENT_RPC_METHODS as readonly string[]).includes(raw.method)) {
		throw new SubagentRpcError("unsupported_method", `Unsupported subagent RPC method: ${String(raw.method)}.`);
	}
	return {
		version: SUBAGENT_RPC_PROTOCOL_VERSION,
		requestId,
		method: raw.method as SubagentRpcMethod,
		...(raw.params !== undefined ? { params: raw.params } : {}),
		...(isRecord(raw.source) ? { source: raw.source as SubagentRpcRequestEnvelope["source"] } : {}),
	};
}

function safeReplyRequestId(raw: unknown): string {
	if (!isRecord(raw)) return "unknown";
	const requestId = raw.requestId;
	return typeof requestId === "string" && requestId.trim().length > 0 && !/[\r\n]/.test(requestId)
		? requestId
		: "unknown";
}

function errorReply(raw: unknown, error: unknown): SubagentRpcReplyEnvelope {
	const requestId = safeReplyRequestId(raw);
	const method = isRecord(raw) && typeof raw.method === "string" && (SUBAGENT_RPC_METHODS as readonly string[]).includes(raw.method)
		? raw.method as SubagentRpcMethod
		: undefined;
	const rpcError = error instanceof SubagentRpcError
		? error
		: new SubagentRpcError("execution_failed", error instanceof Error ? error.message : String(error));
	return {
		version: SUBAGENT_RPC_PROTOCOL_VERSION,
		requestId,
		...(method ? { method } : {}),
		success: false,
		error: {
			code: rpcError.code,
			message: rpcError.message,
		},
	};
}

export function registerSubagentRpcBridge(options: RegisterSubagentRpcBridgeOptions): {
	emitReady: (ctx?: ExtensionContext | null) => void;
	dispose: () => void;
} {
	const fleetKeys: FleetKeyState = { sessionId: null, next: 0, keys: new Map() };
	const resultCache = new Map<string, ResultCacheEntry>();
	const maxResultCacheEntries = normalizeResultCacheEntries(options.maxResultCacheEntries);
	const unsubscribeComplete = options.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, (raw) => {
		if (!isRecord(raw) || typeof raw.runId !== "string" || !RESULT_RUN_ID.test(raw.runId) || typeof raw.sessionId !== "string") return;
		const state = terminalState(raw.state); if (!state) return;
		const result = resultReady(raw.runId, state, typeof raw.summary === "string" ? raw.summary : "", options.resultOutputCapChars ?? DEFAULT_RESULT_OUTPUT_CAP, raw.truncated === true);
		resultCache.set(`${raw.sessionId}:${raw.runId}:${options.resultOutputCapChars ?? DEFAULT_RESULT_OUTPUT_CAP}`, { result, expiresAt: (options.now?.() ?? Date.now()) + (options.resultCacheTtlMs ?? DEFAULT_RESULT_CACHE_TTL_MS) });
		while (resultCache.size > maxResultCacheEntries) resultCache.delete(resultCache.keys().next().value!);
	});
	const unsubscribe = options.events.on(SUBAGENT_RPC_REQUEST_EVENT, async (raw) => {
		let request: SubagentRpcRequestEnvelope | undefined;
		try {
			request = parseRequest(raw);
			const data = await handleRequest(request, options, fleetKeys, resultCache, maxResultCacheEntries);
			options.events.emit(subagentRpcReplyEvent(request.requestId), {
				version: SUBAGENT_RPC_PROTOCOL_VERSION,
				requestId: request.requestId,
				method: request.method,
				success: true,
				data,
			} satisfies SubagentRpcReplyEnvelope);
		} catch (error) {
			const reply = errorReply(request ?? raw, error);
			options.events.emit(subagentRpcReplyEvent(reply.requestId), reply);
		}
	});

	return {
		emitReady: (ctx) => {
			options.events.emit(SUBAGENT_RPC_READY_EVENT, pingData(ctx ?? options.getContext()));
		},
		dispose: () => {
			if (typeof unsubscribe === "function") unsubscribe();
			if (typeof unsubscribeComplete === "function") unsubscribeComplete();
			resultCache.clear();
		},
	};
}
