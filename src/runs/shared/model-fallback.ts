import { namedOpenAIModel, OpenAIAccountUnavailableError, pinOpenAIAccountModel } from "./openai-account.ts";
import { localChildProfile, managedModelReference } from "./local-model-lease.ts";
import { splitKnownThinkingSuffix as splitThinkingSuffix, type ModelInfo as AvailableModelInfo } from "../../shared/model-info.ts";
import type { ModelResolutionMetadata, ModelResolutionSource, Usage } from "../../shared/types.ts";
import { checkModelScope, type ModelScopeCheckRule, type ModelScopeViolation, type ModelSource } from "./model-scope.ts";
import { redactSecretValues } from "./permissions.ts";

export type { AvailableModelInfo };

export class ModelCandidatesExhaustedError extends Error {}

export function resolveModelResolutionSource(input: { explicit: boolean; fromParent: boolean; agentConfigured: boolean }): ModelResolutionSource {
	if (input.fromParent) return "parent-session";
	if (input.explicit) return "explicit-child";
	if (input.agentConfigured) return "agent-config";
	return "default";
}

export function buildModelResolutionMetadata(input: { requested?: string; resolved?: string; source: ModelResolutionSource; fallbackReason?: "retryable-model-failure" }): ModelResolutionMetadata {
	return { ...(input.requested ? { requested: input.requested } : {}), ...(input.resolved ? { resolved: input.resolved } : {}), source: input.source, ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}) };
}

interface ModelAttemptSummary {
	model: string;
	success: boolean;
	exitCode?: number | null;
	error?: string;
	usage?: Usage;
}

export { splitThinkingSuffix };

/** Aliases apply only to the resolved launch candidate (without its thinking suffix) and the exact raw response ID. */
export function formatSubagentModelVerificationError(
	expectedModel: string,
	observedModel: string,
	availableModels: AvailableModelInfo[] | undefined,
	modelResponseAliases?: Record<string, string[]>,
): string | undefined {
	if (!availableModels || availableModels.length === 0) return undefined;
	const expectedBase = splitThinkingSuffix(expectedModel).baseModel;
	if (modelResponseAliases && Object.hasOwn(modelResponseAliases, expectedBase)
		&& modelResponseAliases[expectedBase]?.includes(observedModel)) return undefined;
	const observedBase = splitThinkingSuffix(observedModel).baseModel;
	if (expectedBase === observedBase) return undefined;
	const expectedEntry = availableModels.find((entry) => entry.fullId === expectedBase);
	if (expectedEntry) {
		if (expectedEntry.id === observedBase) return undefined;
		const expectedIdLeaf = expectedEntry.id.slice(expectedEntry.id.lastIndexOf("/") + 1);
		const expectedFullIdLeaf = expectedEntry.fullId.slice(expectedEntry.fullId.lastIndexOf("/") + 1);
		if (expectedIdLeaf === observedBase || expectedFullIdLeaf === observedBase) return undefined;
	}
	return `model_verification_failed: native Pi child reported a different model than the launch candidate. Expected '${expectedModel}' but observed '${observedModel}'. If you have independently verified this response ID identifies the requested model, declare the exact mapping in modelResponseAliases in ~/.pi/agent/extensions/subagent/config.json (see docs/configuration.md#modelresponsealiases). Use the resolved provider/model ID without its thinking suffix as the key. This leaves the outgoing request unchanged. Configuration changes affect new independent native runs; resumed native runs retain their launch-time declaration. External CLI adapters do not use this setting.`;
}

/** Sentinel model value requesting that a subagent inherit the parent session's model. */
export const INHERIT_MODEL = "inherit";

/** Minimal shape of the parent session's in-memory model (`ctx.model`). */
export interface ParentModel {
	provider: string;
	id: string;
}

export function normalizeParentModel(model: unknown): ParentModel | undefined {
	if (!model || typeof model !== "object") return undefined;
	const candidate = model as { provider?: unknown; id?: unknown };
	if (typeof candidate.provider !== "string" || typeof candidate.id !== "string") return undefined;
	if (!candidate.provider || !candidate.id) return undefined;
	return { provider: candidate.provider, id: candidate.id };
}

/**
 * Normalize a model id or provider segment for fuzzy comparison: case-fold,
 * treat dots/underscores as dashes (so `4.5` matches `4-5`), and collapse
 * repeated separators.
 */
export function normalizeModelSegment(segment: string): string {
	return segment
		.toLowerCase()
		.replace(/[._]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

function isPlausibleDateStamp(year: string, month: string, day: string): boolean {
	const yyyy = Number(year);
	const mm = Number(month);
	const dd = Number(day);
	return yyyy >= 1900 && yyyy <= 2099 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
}

/** Drop a trailing date stamp (`-20251001` or `-2025-10-01`) so dated and undated ids match. */
function stripTrailingDateStamp(segment: string): string {
	const dashed = /^(.*)-(\d{4})-(\d{2})-(\d{2})$/.exec(segment);
	if (dashed && isPlausibleDateStamp(dashed[2]!, dashed[3]!, dashed[4]!)) return dashed[1]!;
	const compact = /^(.*)-(\d{4})(\d{2})(\d{2})$/.exec(segment);
	if (compact && isPlausibleDateStamp(compact[2]!, compact[3]!, compact[4]!)) return compact[1]!;
	return segment;
}

function isRegisteredProvider(provider: string, availableModels: AvailableModelInfo[]): boolean {
	const normalized = normalizeModelSegment(provider);
	return availableModels.some((entry) => normalizeModelSegment(entry.provider) === normalized);
}

/**
 * Split `provider/id` only when the first path segment is a registered provider.
 * Hugging Face-style `owner/name` ids therefore stay intact unless `owner` is
 * itself a provider in the active registry. `:` and `.` keep the same rule.
 */
function splitQualifiedModelQuery(
	baseModel: string,
	availableModels: AvailableModelInfo[],
): { queryProvider?: string; queryIdRaw: string } {
	const slashIdx = baseModel.indexOf("/");
	if (slashIdx !== -1) {
		const providerPart = baseModel.slice(0, slashIdx);
		if (isRegisteredProvider(providerPart, availableModels)) {
			return { queryProvider: normalizeModelSegment(providerPart), queryIdRaw: baseModel.slice(slashIdx + 1) };
		}
		return { queryIdRaw: baseModel };
	}
	const providerSeparators = [":", "."];
	for (const separator of providerSeparators) {
		const separatorIdx = baseModel.indexOf(separator);
		if (separatorIdx <= 0) continue;
		const providerPart = baseModel.slice(0, separatorIdx);
		if (!isRegisteredProvider(providerPart, availableModels)) continue;
		return { queryProvider: normalizeModelSegment(providerPart), queryIdRaw: baseModel.slice(separatorIdx + 1) };
	}
	return { queryIdRaw: baseModel };
}

function resolveExactIdMatches(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	preferredProvider?: string,
): string | undefined {
	const exactMatches = availableModels.filter((entry) => entry.id === baseModel);
	if (preferredProvider) {
		const preferredMatch = exactMatches.find((entry) => entry.provider === preferredProvider);
		if (preferredMatch) return preferredMatch.fullId;
	}
	if (exactMatches.length === 1) return exactMatches[0]!.fullId;
	return undefined;
}

function resolveBaseModelCandidate(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	preferredProvider?: string,
): string | undefined {
	const exact = availableModels.find((entry) => entry.fullId === baseModel);
	if (exact) return exact.fullId;

	const { queryProvider } = splitQualifiedModelQuery(baseModel, availableModels);
	if (queryProvider === undefined) {
		const exactId = resolveExactIdMatches(baseModel, availableModels, preferredProvider);
		if (exactId) return exactId;
	}

	return fuzzyResolveModel(baseModel, availableModels, preferredProvider);
}

/**
 * Fuzzy-resolve a base model id (thinking suffix already stripped) against the
 * registry, tolerating separator, case, and optional date-stamp differences so
 * users do not have to spell provider/model exactly. A slash is a provider
 * prefix only when that prefix is a registered provider; otherwise the whole
 * string is the model id (Hugging Face `owner/name`). A qualified provider
 * query only matches within the named provider — this never silently switches
 * providers for security/cost-sensitive configs. Returns the matched `fullId`,
 * or `undefined` when there is no match or the match is ambiguous across
 * providers (and no `preferredProvider` disambiguates).
 */
export function fuzzyResolveModel(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	preferredProvider?: string,
): string | undefined {
	const { queryProvider, queryIdRaw } = splitQualifiedModelQuery(baseModel, availableModels);
	const queryId = normalizeModelSegment(queryIdRaw);
	const queryIdNoDate = stripTrailingDateStamp(queryId);

	const candidates = availableModels.filter((entry) => {
		const entryId = normalizeModelSegment(entry.id);
		if (entryId !== queryId && stripTrailingDateStamp(entryId) !== queryIdNoDate) return false;
		if (queryProvider !== undefined && normalizeModelSegment(entry.provider) !== queryProvider) return false;
		return true;
	});
	if (candidates.length === 0) return undefined;
	if (preferredProvider) {
		const preferredProviderNorm = normalizeModelSegment(preferredProvider);
		const preferred = candidates.find((entry) => normalizeModelSegment(entry.provider) === preferredProviderNorm);
		if (preferred) return preferred.fullId;
	}
	if (candidates.length === 1) return candidates[0]!.fullId;
	return undefined;
}

/**
 * Resolve a possibly-loose model id to a canonical `provider/id` (plus any
 * thinking suffix). Exact registry matches win; fuzzy normalization
 * (separator/case/date-stamp via {@link fuzzyResolveModel}) is a fallback so
 * spelling differences still resolve. Never switches providers for a qualified
 * query.
 */
export function resolveModelCandidate(
	model: string | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
): string | undefined {
	if (!model) return undefined;
	if (!availableModels || availableModels.length === 0) return model;

	const resolvedWhole = resolveBaseModelCandidate(model, availableModels, preferredProvider);
	if (resolvedWhole) return resolvedWhole;

	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	if (!thinkingSuffix) return model;
	const resolvedBase = resolveBaseModelCandidate(baseModel, availableModels, preferredProvider);
	if (resolvedBase) return `${resolvedBase}${thinkingSuffix}`;
	return model;
}

function resolveSubagentModelCandidate(
	model: string,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
): string | undefined {
	if (!availableModels || availableModels.length === 0) return model;
	const resolvedWhole = resolveBaseModelCandidate(model, availableModels, preferredProvider);
	if (resolvedWhole) return resolvedWhole;
	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	const resolvedBase = thinkingSuffix ? resolveBaseModelCandidate(baseModel, availableModels, preferredProvider) : undefined;
	return resolvedBase ? `${resolvedBase}${thinkingSuffix}` : undefined;
}

function suggestAlternateProviderModel(
	model: string,
	availableModels: AvailableModelInfo[] | undefined,
): string | undefined {
	if (!availableModels || availableModels.length === 0) return undefined;
	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	const { queryProvider, queryIdRaw } = splitQualifiedModelQuery(baseModel, availableModels);
	if (queryProvider === undefined) return undefined;
	const suggestion = resolveBaseModelCandidate(queryIdRaw, availableModels);
	if (!suggestion) return undefined;
	const matched = availableModels.find((entry) => entry.fullId === suggestion);
	if (!matched || normalizeModelSegment(matched.provider) === queryProvider) return undefined;
	return `${suggestion}${thinkingSuffix}`;
}

function resolveRequiredSubagentModelCandidate(
	model: string,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
): string {
	const resolved = resolveSubagentModelCandidate(model, availableModels, preferredProvider);
	if (resolved) return resolved;
	const suggestion = suggestAlternateProviderModel(model, availableModels);
	throw new Error(
		`Unknown subagent model '${model}' in the active Pi model registry.${suggestion ? ` Did you mean '${suggestion}'?` : ""}`,
	);
}

export interface ResolveSubagentModelOverrideOptions {
	/** Explicit operator-owned Pi account profile for OpenAI models only. */
	openaiAccount?: string;
	/** When set with `enforce: true`, out-of-scope models are rejected. */
	scope?: ModelScopeCheckRule | ModelScopeCheckRule[];
	/** Origin of the requested model: explicit caller-supplied (hard error) vs inherited (warn). Defaults to `"inherited"`. */
	source?: ModelSource;
	/** Called for warn-severity violations instead of `console.warn`. */
	onWarn?: (violation: ModelScopeViolation) => void;
}

function defaultScopeWarn(violation: ModelScopeViolation): void {
	console.warn(`[pi-subagents] ${violation.message}`);
}

function configuredScopes(scope: ModelScopeCheckRule | ModelScopeCheckRule[] | undefined): ModelScopeCheckRule[] {
	return scope ? (Array.isArray(scope) ? scope : [scope]) : [];
}

function throwForUnresolvedEnforcedInheritScope(scope: ModelScopeCheckRule | ModelScopeCheckRule[] | undefined, includeMixed = false): void {
	const unresolvedInheritScope = configuredScopes(scope)
		.find((entry) => entry.enforce === true && (includeMixed ? entry.allow?.includes(INHERIT_MODEL) : entry.allow?.length === 1 && entry.allow[0] === INHERIT_MODEL));
	if (!unresolvedInheritScope) return;
	const origin = unresolvedInheritScope.origin ?? "modelScope";
	throw new Error(`Cannot enforce subagent model scope (${origin}): 'inherit' requires a current parent session model.`);
}

function enforceModelScopes(
	model: string,
	scope: ModelScopeCheckRule | ModelScopeCheckRule[] | undefined,
	source: ModelSource,
	onWarn: ((violation: ModelScopeViolation) => void) | undefined,
): void {
	const violations = configuredScopes(scope)
		.map((entry) => checkModelScope(model, entry, source))
		.filter((violation): violation is ModelScopeViolation => violation !== undefined);
	const error = violations.find((violation) => violation.severity === "error");
	if (error) throw new Error(error.message);
	for (const violation of violations) (onWarn ?? defaultScopeWarn)(violation);
}

export const MODEL_MAX_ATTEMPTS_PER_CANDIDATE = 3;
/**
 * Bounded backoff between same-candidate retries: ~500ms after the first
 * retryable startup failure, ~1500ms after the second. Small and boring by
 * design; no historical state is consulted.
 */
export const MODEL_RETRY_BACKOFF_MS = [500, 1500] as const;

/** Backoff before re-attempting the same candidate, or undefined when the candidate is spent. */
export function modelRetryBackoffMs(failuresForCandidate: number): number | undefined {
	if (failuresForCandidate < 1 || failuresForCandidate >= MODEL_MAX_ATTEMPTS_PER_CANDIDATE) return undefined;
	return MODEL_RETRY_BACKOFF_MS[failuresForCandidate - 1];
}

export function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export type ModelRetryDecision =
	| { action: "terminal" }
	| { action: "retry-same"; backoffMs: number }
	| { action: "advance" }
	| { action: "exhausted" };

/**
 * Stateless retry planner for the configured ordered candidate list.
 *
 * - non-retryable failure (the child started executing): terminal, never another model.
 * - retryable startup/availability failure: same candidate again until it has
 *   been attempted MODEL_MAX_ATTEMPTS_PER_CANDIDATE times, then advance.
 * - retryable failure on the last candidate's final attempt: exhausted.
 *
 * No state survives between launches: every fresh launch starts at candidate
 * zero with zero failures.
 */
export function planModelRetry(input: {
	retryable: boolean;
	failuresForCandidate: number;
	candidateIndex: number;
	candidateCount: number;
}): ModelRetryDecision {
	if (!input.retryable) return { action: "terminal" };
	const backoffMs = modelRetryBackoffMs(input.failuresForCandidate);
	if (backoffMs !== undefined) return { action: "retry-same", backoffMs };
	return input.candidateIndex >= input.candidateCount - 1 ? { action: "exhausted" } : { action: "advance" };
}

/**
 * Actionable diagnostic when every configured candidate burned all of its
 * attempts on retryable startup/availability failures.
 */
export function formatExhaustedCandidatesDiagnostic(input: {
	candidates: Array<string | undefined>;
	attemptsPerCandidate: number[];
	lastError?: string;
}): string {
	const parts = input.candidates.map((candidate, index) => {
		const attempts = input.attemptsPerCandidate[index] ?? 0;
		return `'${candidate ?? "default"}' (${attempts} attempt${attempts === 1 ? "" : "s"})`;
	});
	const lastError = input.lastError?.trim()
		? ` Last error: ${redactSecretValues(input.lastError.trim().replace(/[\u0000-\u001f\u007f]+/g, " ")).slice(0, 240)}.`
		: "";
	return `No subagent model could start: all ${input.candidates.length} configured candidate(s) failed after up to ${MODEL_MAX_ATTEMPTS_PER_CANDIDATE} attempts each (${parts.join(", ")}).${lastError} Check provider availability, credentials, and the agent's configured model list, then launch again.`;
}

/**
 * Resolve the `--model` override passed to a spawned subagent.
 *
 * When no model is requested (`undefined`, `false`, empty, or the `"inherit"`
 * sentinel), the child must inherit the parent session's *in-memory* model
 * (`provider/id`) instead of being left to resolve its own model. Without an
 * explicit `provider/id`, the child falls back to the global
 * `~/.pi/agent/settings.json` default, which is shared across every open PI
 * session — so a different session that last changed its model in the TUI would
 * silently contaminate this session's subagents (see issue #266). Passing an
 * explicit `provider/id` keeps each session's children isolated to that
 * session's model.
 *
 * An explicitly requested model string is resolved via {@link resolveModelCandidate}.
 * When `options.scope.enforce` is on, an out-of-scope resolved model throws for
 * an explicit (`source: "explicit"`) request and warns for an inherited one,
 * unless strict scope enforcement makes inherited violations hard errors.
 */
export function resolveSubagentModelOverride(
	requestedModel: string | boolean | undefined,
	parentModel: ParentModel | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: ResolveSubagentModelOverrideOptions,
): string | undefined {
	const trimmed = typeof requestedModel === "string" ? requestedModel.trim() : "";
	const explicit = trimmed && trimmed !== INHERIT_MODEL ? pinOpenAIAccountModel(trimmed, options?.openaiAccount, availableModels, preferredProvider) : undefined;
	if (!parentModel) throwForUnresolvedEnforcedInheritScope(options?.scope, explicit === undefined || options?.source === "inherited");
	let resolved: string | undefined;
	let resolvedFromRegistry = explicit === undefined;
	if (explicit === undefined) {
		resolved = parentModel ? pinOpenAIAccountModel(`${parentModel.provider}/${parentModel.id}`, options?.openaiAccount, availableModels, preferredProvider) : undefined;
	} else {
		const candidate = resolveSubagentModelCandidate(explicit, availableModels, preferredProvider);
		if (options?.source === "explicit") {
			resolved = candidate ?? resolveRequiredSubagentModelCandidate(explicit, availableModels, preferredProvider);
			resolvedFromRegistry = true;
		} else if (candidate) {
			resolved = candidate;
			resolvedFromRegistry = true;
		} else {
			resolved = explicit;
		}
	}
	if (resolved && resolvedFromRegistry) resolved = localChildProfile(resolved, availableModels, options?.source === "explicit");
	if (resolved) resolved = pinOpenAIAccountModel(resolved, options?.openaiAccount, availableModels, preferredProvider);
	if (resolved && options?.scope && resolvedFromRegistry) {
		const source: ModelSource = explicit === undefined ? "inherited" : (options.source ?? "inherited");
		enforceModelScopes(resolved, options.scope, source, options.onWarn);
	}
	return resolved;
}

export function resolveEffectiveSubagentModel(
	explicitModel: string | boolean | undefined,
	agentModel: string | boolean | undefined,
	parentModel: ParentModel | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: ResolveSubagentModelOverrideOptions,
): string | undefined {
	const source = options?.source ?? (explicitModel !== undefined ? "explicit" : "inherited");
	const resolved = resolveSubagentModelOverride(
		explicitModel ?? agentModel,
		parentModel,
		availableModels,
		preferredProvider,
		{ ...options, source },
	);
	if (resolved || explicitModel === undefined) return resolved;
	return resolveSubagentModelOverride(
		agentModel,
		parentModel,
		availableModels,
		preferredProvider,
		{ ...options, source: options?.source ?? "inherited" },
	);
}

export type ModelOrigin = ModelSource | "configured";

export interface BuildModelCandidatesOptions {
	openaiAccount?: string;
	/** Fallback models warn by default and throw when strict scope enforcement is enabled. */
	scope?: ModelScopeCheckRule | ModelScopeCheckRule[];
	onWarn?: (violation: ModelScopeViolation) => void;
	/** The primary model came from the running parent session, not configuration. */
	primaryModelFromParent?: boolean;
	/** How the primary model was selected. Explicit stays strict and does not rotate to fallbacks. */
	origin?: ModelOrigin;
}

export function resolveModelOrigin(input: {
	explicitModel?: string | boolean;
	agentModel?: string | boolean;
	parentModel?: ParentModel;
	fromParent?: boolean;
	storedOrigin?: ModelOrigin;
}): ModelOrigin {
	if (input.storedOrigin) return input.storedOrigin;
	if (input.fromParent) return "inherited";
	if (inheritsParentModel(input.explicitModel, input.agentModel, input.parentModel)) return "inherited";
	const trimmed = typeof input.explicitModel === "string" ? input.explicitModel.trim() : "";
	return trimmed && trimmed !== INHERIT_MODEL ? "explicit" : "configured";
}

export function inheritsParentModel(
	explicitModel: string | boolean | undefined,
	agentModel: string | boolean | undefined,
	parentModel: ParentModel | undefined,
): boolean {
	const requestedModel = explicitModel ?? agentModel;
	const trimmed = typeof requestedModel === "string" ? requestedModel.trim() : "";
	return Boolean(parentModel && (!trimmed || trimmed === INHERIT_MODEL));
}

export function buildModelCandidates(
	primaryModel: string | undefined,
	fallbackModels: string[] | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: BuildModelCandidatesOptions,
): string[] {
	primaryModel = pinOpenAIAccountModel(primaryModel, options?.openaiAccount, availableModels, preferredProvider);
	if (!primaryModel) throwForUnresolvedEnforcedInheritScope(options?.scope, true);
	const origin = options?.origin ?? (options?.primaryModelFromParent ? "inherited" : "configured");
	const scopes = configuredScopes(options?.scope);
	if (origin === "explicit" && primaryModel) {
		const normalized = localChildProfile(resolveRequiredSubagentModelCandidate(primaryModel.trim(), availableModels, preferredProvider), availableModels);
		enforceModelScopes(normalized, scopes, "explicit", options?.onWarn);
		primaryModel = normalized;
	}
	const seen = new Set<string>();
	const candidates: string[] = [];
	const localPrimary = primaryModel ? managedModelReference(localChildProfile(
		resolveSubagentModelCandidate(primaryModel, availableModels, preferredProvider) ?? primaryModel,
		availableModels,
	)) : undefined;
	// A managed local primary is pinned to its weight pack: no cloud or
	// different-model fallback. Cloud primaries retain their configured policy.
	const rawCandidates = [primaryModel, ...(localPrimary ? [] : (fallbackModels ?? []))];
	let namedPrimary: ReturnType<typeof namedOpenAIModel>;
	let skippedPrimary: string | undefined;
	let skippedFallback: string | undefined;
	for (let index = 0; index < rawCandidates.length; index++) {
		const raw = rawCandidates[index];
		if (!raw) continue;
		// Resolve aliases before checking the named-primary allowlist. A bare
		// provider route must not become eligible merely because a pin could rewrite it.
		const reference = namedPrimary ? resolveSubagentModelCandidate(raw.trim(), availableModels, preferredProvider) : raw.trim();
		if (!reference || (namedPrimary && !isNamedPrimaryTarget(namedPrimary, reference))) continue;
		let model = reference;
		let normalized: string | undefined;
		try {
			model = pinOpenAIAccountModel(reference, options?.openaiAccount, availableModels, preferredProvider)!;
			const normalizedRaw = index === 0 && (origin === "inherited" || origin === "explicit" || options?.primaryModelFromParent)
				? model
				: resolveSubagentModelCandidate(model, availableModels, preferredProvider);
			normalized = normalizedRaw ? pinOpenAIAccountModel(localChildProfile(normalizedRaw, availableModels), options?.openaiAccount, availableModels, preferredProvider) : undefined;
		} catch (error) {
			// A valid primary must not be blocked by an unavailable optional pin.
			if (index === 0 || !(error instanceof OpenAIAccountUnavailableError)) throw error;
		}
		if (!normalized) {
			if (index === 0 && namedOpenAIModel(model)) resolveRequiredSubagentModelCandidate(model, availableModels, preferredProvider);
			if (index === 0) skippedPrimary = model;
			else {
				skippedFallback ??= model;
				console.warn(`[pi-subagents] Skipping fallback model '${model}' because it is unavailable in this environment.`);
			}
			continue;
		}
		if (namedPrimary && !isNamedPrimaryTarget(namedPrimary, normalized)) continue;
		if (index > 0 && localPrimary && managedModelReference(normalized)) continue;
		if (seen.has(normalized)) continue;
		if (index > 0 || scopes.some((scope) => scope.enforce === true && scope.strict === true)) {
			enforceModelScopes(normalized, scopes, "inherited", options?.onWarn);
		}
		seen.add(normalized);
		candidates.push(normalized);
		// At most one launch handoff from a named primary. An individual stream
		// can still rotate to other authenticated accounts independently.
		if (index === 0) namedPrimary = namedOpenAIModel(normalized);
		else if (namedPrimary || namedOpenAIModel(normalized)) break;
	}
	// Stateless and deterministic: the ordered list is walked from candidate one
	// on every fresh launch. No persisted health state filters or reorders it.
	if (candidates.length === 0) {
		if (skippedPrimary) resolveRequiredSubagentModelCandidate(skippedPrimary, availableModels, preferredProvider);
		if (skippedFallback) resolveRequiredSubagentModelCandidate(skippedFallback, availableModels, preferredProvider);
		// Nothing configured and nothing skipped: return the empty list and let
		// the launch fail closed downstream with its own diagnostic.
		return candidates;
	}
	if (skippedPrimary) {
		console.warn(`[pi-subagents] Skipping primary model '${skippedPrimary}' because it is unavailable in this environment.`);
	}
	return candidates;
}

const MODEL_UNAVAILABLE_PATTERN = /(?:model.*(?:not found|unavailable|disabled)|unknown model)/i;

const RETRYABLE_MODEL_FAILURE_PATTERNS = [
	/^REQUEST_LIMIT_EXCEEDED$/,
	/^Account fallback exhausted after the provider reached its allowance\.$/,
	/rate\s*limit/i,
	/usage\s*limit/i,
	/too many requests/i,
	/\b429\b/,
	/quota/i,
	/quota[\s_-]*exhausted/i,
	/billing/i,
	/credit/i,
	/insufficient[\s_-]*credits?/i,
	/purchase more credits/i,
	/payment required/i,
	// Some gateways return only status/type metadata for account/provider
	// restrictions. 401/403 are candidate-specific authorization failures:
	// another configured provider/model may still work and should be tried.
	/^\s*401\s*:/,
	/\b402\b/,
	/\b403\b/,
	/auth(?:entication)?/i,
	/unauthori[sz]ed/i,
	/forbidden/i,
	/api key/i,
	/token expired/i,
	/invalid key/i,
	/provider.*unavailable/i,
	MODEL_UNAVAILABLE_PATTERN,
	/overloaded/i,
	/service unavailable/i,
	/temporar(?:ily)? unavailable/i,
	/connection\s+(?:error|reset|closed|aborted)/i,
	/connection refused/i,
	/fetch failed/i,
	/network error/i,
	/socket hang up/i,
	/stream ended without finish_reason/i,
	/upstream/i,
	/timed? out/i,
	/timeout/i,
	/\b500\b/,
	/\b502\b/,
	/\b503\b/,
	/\b504\b/,
	/internal server error/i,
	/cold.?start/i,
	/empty response/i,
	// NOTE: no broad /no output/i here. Only the exact canonical strings in
	// isTransientNoOutputFailure count as a no-output startup signal; anything
	// else mentioning "no output" is application prose, not a provider signal.
	/model.*(?:load|fail|error)/i,
];

/**
 * Failures reported as `<tool> failed (exit N): ...` or `<tool> failed with
 * exit code N` come from a tool call inside the child's task, not from the
 * provider/model, however network-flavored their details read. Retrying a
 * different model cannot fix them and would rerun the whole task. Tool names
 * include namespaced forms like `mcp.server/write`.
 */
const TOOL_FAILURE_PREFIX = /^[\w.:@/-]+ failed (?:(?:\(exit \d+\):)|(?:with exit code \d+))(?:\s|$)/i;

export function isRetryableModelFailure(error: string | undefined): boolean {
	if (!error) return false;
	if (TOOL_FAILURE_PREFIX.test(error.trim())) return false;
	// A busy profile is an admission queue, not a failed model. Cancellation
	// and unconfirmed lease cleanup must never cause another launch.
	if (/Local model (?:profile busy|handoff|lease release not confirmed)|No validated subagent profile|(?:operation|request|launch) (?:was )?(?:aborted|cancelled|canceled)/i.test(error)) return false;
	return RETRYABLE_MODEL_FAILURE_PATTERNS.some((pattern) => pattern.test(error));
}

function messageError(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	const value = (message as { errorMessage?: unknown }).errorMessage;
	return typeof value === "string" ? value : undefined;
}

function isTransientNoOutputFailure(error: string | undefined): boolean {
	return error === "Subagent produced no output (possible model cold-start or empty response)."
		|| /^Subagent produced no output after terminal assistant stopReason "[^"]+"\.$/.test(error ?? "");
}

/**
 * Account-level exhaustion signals (quota, billing, credits). These identify the
 * provider account — not the task or request shape — as the failure source, so
 * they stay retryable when wrapped in request-shape (`invalid_request_error`)
 * or rate (`429`) envelopes. They are still subject to the task-execution
 * boundary below: once the child has run tools, the outcome is terminal.
 */
const ACCOUNT_EXHAUSTED_PATTERN = /quota[\s_-]*exhausted|resource[\s_-]*exhausted|insufficient[\s_-]*credits?|purchase more credits|billing|\bcredit\b|payment required|\b402\b/i;

export function isAccountExhaustedFailure(error: string | undefined): boolean {
	return ACCOUNT_EXHAUSTED_PATTERN.test(error ?? "");
}

/** The accounts extension has already walked every authenticated eligible OpenAI
 * and Codex route for this exact model. Retry only a genuinely different
 * candidate; launching another child for this model repeats the same walk.
 * This is deliberately scoped to the wrapper's exact terminal error, never a
 * bare HTTP 429, transport error, or unrelated provider's similarly worded error. */
export function openAIAccountRouteModelId(reference: string | undefined): string | undefined {
	if (!reference) return undefined;
	const { baseModel } = splitThinkingSuffix(reference);
	return /^openai(?:-codex)?(?:--[a-z][a-z0-9-]{0,19})?\/(.+)$/.exec(baseModel)?.[1];
}

export function exhaustedOpenAIAccountModel(reference: string | undefined, error: string | undefined): string | undefined {
	return error?.trim() === "Account fallback exhausted after the provider reached its allowance."
		? openAIAccountRouteModelId(reference) : undefined;
}

export function isExhaustedOpenAIAccountCandidate(reference: string | undefined, exhaustedModels: ReadonlySet<string>): boolean {
	const id = openAIAccountRouteModelId(reference);
	return id !== undefined && exhaustedModels.has(id);
}

/** Return the next eligible index (length when no candidates remain). */
export function nextUnexhaustedModelCandidate(candidates: readonly (string | undefined)[], index: number, exhaustedModels: ReadonlySet<string>): number {
	while (index < candidates.length && isExhaustedOpenAIAccountCandidate(candidates[index], exhaustedModels)) index++;
	return index;
}

export function canRestartAfterOpenAIAccountExhaustion(input: Parameters<typeof isRetryableModelFailureAttempt>[0]): boolean {
	return canRestartBeforeOutput(input);
}

function isNamedPrimaryTarget(primary: NonNullable<ReturnType<typeof namedOpenAIModel>>, next: string | undefined): boolean {
	const account = namedOpenAIModel(next);
	return account ? account.provider !== primary.provider : managedModelReference(next)?.childSupported === true;
}

export function canStartNamedPrimaryFallback(current: string | undefined, next: string | undefined, input: Parameters<typeof isRetryableModelFailureAttempt>[0]): boolean {
	const primary = namedOpenAIModel(current);
	if (!primary || !isNamedPrimaryTarget(primary, next)) return false;
	if (/\b(?:401|403)\b|login required|no api key|api key auth failed|oauth refresh failed|provider is not configured|unauthori[sz]ed|forbidden|authentication|invalid[_ -](?:(?:api|access|refresh)[_ -])?(?:key|token|credential)|(?:token|key|credential)[_ -]expired/i.test(input.error ?? "")) return false;
	return canRestartBeforeOutput(input);
}

export function canStartLocalFallback(next: string | undefined, input: Parameters<typeof isRetryableModelFailureAttempt>[0]): boolean {
	return managedModelReference(next)?.childSupported === true && canRestartBeforeOutput(input);
}

function canRestartBeforeOutput(input: Parameters<typeof isRetryableModelFailureAttempt>[0]): boolean {
	if (isContextOverflow(input.error) || !isRetryableModelFailureAttempt(input)) return false;
	for (const message of input.messages ?? []) {
		if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") continue;
		const content = "content" in message ? message.content : undefined;
		if (Array.isArray(content) ? content.length > 0 : Boolean(content)) return false;
		const usage = "usage" in message ? message.usage : undefined;
		if (usage && typeof usage === "object") {
			if ("output" in usage && usage.output !== 0) return false;
			if ("outputTokens" in usage && usage.outputTokens !== 0) return false;
		}
	}
	return true;
}

export function isRetryableModelFailureAttempt(input: { error: string | undefined; messages?: readonly unknown[]; toolCount?: number; taskExecutionStarted?: boolean }): boolean {
	if (!isRetryableModelFailure(input.error) && !isTransientNoOutputFailure(input.error)) return false;
	// Once the child has executed task work, its outcome belongs to that run.
	// Never silently repeat real work on another model — no carve-outs, not
	// even when a progress counter missed a tool that still emitted a result.
	if (input.taskExecutionStarted || (input.toolCount ?? 0) > 0) return false;
	if (input.messages?.some((message) => Boolean(message && typeof message === "object" && (message as { role?: unknown }).role === "toolResult"))) return false;
	if (isTransientNoOutputFailure(input.error)) return true;
	if ((input.toolCount ?? 0) === 0 && (input.messages?.length ?? 0) === 0) return true;
	const error = input.error?.trim();
	return Boolean(error && input.messages?.some((message) => messageError(message)?.trim() === error));
}

/**
 * Context-overflow signals. These are deliberately NOT part of
 * {@link RETRYABLE_MODEL_FAILURE_PATTERNS}: an overflow means the input was too
 * large for the model's context window, so retrying the same input on another
 * model (or the same model again) cannot succeed. Callers should treat overflow
 * as a terminal, non-retryable failure and surface a clear "input too large"
 * error instead of burning fallback attempts on a guaranteed failure.
 */
const CONTEXT_OVERFLOW_PATTERNS = [
	/context(?: length| window| limit)? (?:exceed|overflow|too long)/i,
	/maximum context length/i,
	/too many tokens/i,
	/token limit/i,
	/context_length_exceeded/i,
	/length_required/i,
	/maximum.*tokens/i,
	/prompt.*too long/i,
	/input.*too long/i,
	/exceeded.*context/i,
	/context.*overflow/i,
];

export function isContextOverflow(error: string | undefined): boolean {
	if (!error) return false;
	if (TOOL_FAILURE_PREFIX.test(error.trim())) return false;
	return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(error));
}

export function formatModelAttemptNote(attempt: ModelAttemptSummary, nextModel?: string): string {
	const failure = attempt.error?.trim() || `exit ${attempt.exitCode ?? 1}`;
	return nextModel
		? `[fallback] ${attempt.model} failed: ${failure}. Retrying with ${nextModel}.`
		: `[fallback] ${attempt.model} failed: ${failure}.`;
}
