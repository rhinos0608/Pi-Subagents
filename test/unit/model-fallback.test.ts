import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildModelCandidates,
	buildModelResolutionMetadata,
	formatExhaustedCandidatesDiagnostic,
	fuzzyResolveModel,
	formatSubagentModelVerificationError,
	isContextOverflow,
	isRetryableModelFailure,
	isRetryableModelFailureAttempt,
	exhaustedOpenAIAccountModel,
	nextUnexhaustedModelCandidate,
	canRestartAfterOpenAIAccountExhaustion,
	MODEL_MAX_ATTEMPTS_PER_CANDIDATE,
	modelRetryBackoffMs,
	normalizeModelSegment,
	planModelRetry,
	resolveEffectiveSubagentModel,
	resolveModelCandidate,
	resolveModelResolutionSource,
	resolveSubagentModelOverride,
} from "../../src/runs/shared/model-fallback.ts";
import { resolveModelScopesForAgent } from "../../src/runs/shared/model-scope.ts";

describe("model fallback helpers", () => {
	it("resolves model provenance with parent priority", () => {
		assert.equal(resolveModelResolutionSource({ explicit: true, fromParent: true, agentConfigured: false }), "parent-session");
		assert.equal(resolveModelResolutionSource({ explicit: true, fromParent: false, agentConfigured: true }), "explicit-child");
	});
	it("builds model metadata and only records fallback reason when supplied", () => {
		assert.deepEqual(buildModelResolutionMetadata({ requested: "openai/gpt-5-mini", resolved: "openai/gpt-5-mini", source: "agent-config" }), { requested: "openai/gpt-5-mini", resolved: "openai/gpt-5-mini", source: "agent-config" });
		assert.equal(buildModelResolutionMetadata({ requested: "openai/gpt-5-mini", resolved: "anthropic/claude-sonnet-4", source: "agent-config", fallbackReason: "retryable-model-failure" }).fallbackReason, "retryable-model-failure");
	});
	const availableModels = [
		{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
		{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4" },
	];

	it("keeps explicit provider/model ids unchanged", () => {
		assert.equal(resolveModelCandidate("openai/gpt-5-mini", availableModels), "openai/gpt-5-mini");
	});

	it("fails verification when the child reports an unregistered different model", () => {
		const error = formatSubagentModelVerificationError("openai/gpt-5-mini:high", "unknown-provider/wrong-model", availableModels) ?? "";
		assert.match(error, /model_verification_failed: native Pi child/);
		assert.match(error, /Expected 'openai\/gpt-5-mini:high' but observed 'unknown-provider\/wrong-model'/);
		assert.match(error, /independently verified/);
		assert.match(error, /modelResponseAliases in ~\/\.pi\/agent\/extensions\/subagent\/config\.json/);
		assert.match(error, /docs\/configuration\.md#modelresponsealiases/);
		assert.match(error, /resolved provider\/model ID without its thinking suffix/);
		assert.match(error, /outgoing request unchanged/);
		assert.match(error, /Configuration changes affect new independent native runs; resumed native runs retain their launch-time declaration\. External CLI adapters do not use this setting\./);
	});

	it("accepts child-reported bare model ids for the expected registry entry", () => {
		assert.equal(
			formatSubagentModelVerificationError("openai/gpt-5-mini:high", "gpt-5-mini", availableModels),
			undefined,
		);
	});

	it("preserves variant tags when verifying provider-qualified model ids", () => {
		assert.equal(
			formatSubagentModelVerificationError(
				"ollama-cloud/deepseek-v4-flash:0731:high",
				"deepseek-v4-flash:0731",
				[{ provider: "ollama-cloud", id: "deepseek-v4-flash:0731", fullId: "ollama-cloud/deepseek-v4-flash:0731" }],
			),
			undefined,
		);
	});

	it("accepts a bare leaf reported by an Anthropic gateway driver", () => {
		const gatewayModels = [{
			provider: "bifrost-anthropic",
			id: "vertex/claude-fable-5",
			fullId: "bifrost-anthropic/vertex/claude-fable-5",
		}];
		assert.equal(
			formatSubagentModelVerificationError(
				"bifrost-anthropic/vertex/claude-fable-5:high",
				"claude-fable-5",
				gatewayModels,
			),
			undefined,
		);
		assert.match(
			formatSubagentModelVerificationError(
				"bifrost-anthropic/vertex/claude-fable-5:high",
				"wrong-provider/claude-fable-5",
				gatewayModels,
			) ?? "",
			/model_verification_failed/,
		);
		assert.match(
			formatSubagentModelVerificationError(
				"bifrost-anthropic/vertex/claude-fable-5:high",
				"claude-sonnet-4",
				gatewayModels,
			) ?? "",
			/model_verification_failed/,
		);
	});

	it("accepts exact response aliases only for the resolved candidate route", () => {
		const route = "litellm/claude-haiku-4-5";
		const responseId = "anthropic.claude-haiku-4-5-20251001-v1:0";
		const registry = [{ provider: "litellm", id: "claude-haiku-4-5", fullId: route }];
		const aliases = { [route]: [responseId] };
		const candidate = resolveModelCandidate("claude-haiku-4-5:high", registry)!;
		assert.equal(candidate, `${route}:high`);
		assert.equal(formatSubagentModelVerificationError(candidate, responseId, registry, aliases), undefined);
		for (const expected of ["other-provider/claude-haiku-4-5", "litellm/other-route", "claude-haiku-4-5"]) {
			assert.match(formatSubagentModelVerificationError(expected, responseId, registry, aliases) ?? "", /model_verification_failed/);
		}
		for (const observed of [`wrong-provider/${responseId}`, "anthropic.claude-haiku-4-5-20251002-v1:0", "claude-sonnet-4", responseId.toUpperCase(), `${responseId}:high`]) {
			assert.match(formatSubagentModelVerificationError(candidate, observed, registry, aliases) ?? "", /model_verification_failed/);
		}
		for (const map of [undefined, {}, { [route]: [] }]) {
			assert.match(formatSubagentModelVerificationError(candidate, responseId, registry, map) ?? "", /model_verification_failed/);
		}
		assert.equal(formatSubagentModelVerificationError(candidate, "response:high", registry, { [route]: ["response:high"] }), undefined);
		assert.match(formatSubagentModelVerificationError(candidate, "response", registry, { [route]: ["response:high"] }) ?? "", /model_verification_failed/);
	});

	it("resolves unique owner/name ids when the owner is not a registered provider", () => {
		const registry = [
			...availableModels,
			{ provider: "huggingface", id: "thinkingmachines/Inkling", fullId: "huggingface/thinkingmachines/Inkling" },
		];
		assert.equal(resolveModelCandidate("thinkingmachines/Inkling", registry), "huggingface/thinkingmachines/Inkling");
		assert.equal(
			resolveModelCandidate("huggingface/thinkingmachines/Inkling", registry),
			"huggingface/thinkingmachines/Inkling",
		);
		assert.equal(
			resolveModelCandidate("thinkingmachines/Inkling:high", registry),
			"huggingface/thinkingmachines/Inkling:high",
		);
	});

	it("prefers the current provider for an ambiguous owner/name id", () => {
		const registry = [
			{ provider: "huggingface", id: "thinkingmachines/Inkling", fullId: "huggingface/thinkingmachines/Inkling" },
			{ provider: "together", id: "thinkingmachines/Inkling", fullId: "together/thinkingmachines/Inkling" },
		];
		assert.equal(resolveModelCandidate("thinkingmachines/Inkling", registry), "thinkingmachines/Inkling");
		assert.equal(
			resolveModelCandidate("thinkingmachines/Inkling", registry, "huggingface"),
			"huggingface/thinkingmachines/Inkling",
		);
	});

	it("treats a registered provider prefix as provider/id, not owner/name", () => {
		const registry = [
			{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
			{ provider: "huggingface", id: "openai/gpt-5-mini", fullId: "huggingface/openai/gpt-5-mini" },
		];
		assert.equal(resolveModelCandidate("openai/gpt-5-mini", registry), "openai/gpt-5-mini");
	});

	it("resolves a bare id when there is exactly one registry match", () => {
		assert.equal(resolveModelCandidate("gpt-5-mini", availableModels), "openai/gpt-5-mini");
	});

	it("preserves thinking suffix when resolving a bare id", () => {
		assert.equal(resolveModelCandidate("gpt-5-mini:high", availableModels), "openai/gpt-5-mini:high");
	});

	it("leaves ambiguous bare ids untouched", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
		];
		assert.equal(resolveModelCandidate("gpt-5-mini", ambiguous), "gpt-5-mini");
	});

	it("prefers the current provider when an ambiguous bare id exists there", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
		];
		assert.equal(resolveModelCandidate("gpt-5-mini", ambiguous, "github-copilot"), "github-copilot/gpt-5-mini");
	});

	it("falls back to the unique registry match when the current provider does not offer the model", () => {
		assert.equal(resolveModelCandidate("claude-sonnet-4", availableModels, "github-copilot"), "anthropic/claude-sonnet-4");
	});

	it("builds a deduplicated ordered candidate list", () => {
		assert.deepEqual(
			buildModelCandidates("gpt-5-mini", ["openai/gpt-5-mini", "anthropic/claude-sonnet-4", "gpt-5-mini"], availableModels),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("keeps the configured order stable across launches: no persisted state", () => {
		// A previous launch's failure must never filter or reorder the next launch.
		const expected = ["openai/gpt-5-mini", "anthropic/claude-sonnet-4"];
		assert.deepEqual(buildModelCandidates("gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels), expected);
		assert.deepEqual(buildModelCandidates("gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels), expected);
	});

	it("does not filter a candidate after a task or tool failure", () => {
		assert.equal(isRetryableModelFailure("bash failed (exit 1): command not found"), false);
		assert.deepEqual(
			buildModelCandidates("gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("never filters on context overflow even when upstream makes it retryable", () => {
		const error = "upstream: maximum context length exceeded";
		assert.equal(isRetryableModelFailure(error), true);
		assert.equal(isContextOverflow(error), true);
		assert.deepEqual(buildModelCandidates("gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels), ["openai/gpt-5-mini", "anthropic/claude-sonnet-4"]);
	});

	it("treats transient transport failures as retryable startup failures", () => {
		for (const error of [
			"fetch failed",
			"Request timed out.",
			"APIConnectionError: Connection closed.",
			"socket hang up",
		]) {
			assert.equal(isRetryableModelFailure(error), true, error);
			assert.deepEqual(
				buildModelCandidates("openai/gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels),
				["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
				error,
			);
		}
	});

	it("treats canonical no-output failures as retryable startup failures", () => {
		const model = "openai/gpt-5-mini:high";
		for (const error of [
			"Subagent produced no output (possible model cold-start or empty response).",
			'Subagent produced no output after terminal assistant stopReason "stop".',
		]) {
			assert.equal(isRetryableModelFailureAttempt({ error, messages: [{ role: "assistant" }], toolCount: 0 }), true, error);
			assert.deepEqual(buildModelCandidates(model, undefined, availableModels), [model], error);
		}
	});

	it("does not treat arbitrary no-output prose as a retryable startup failure", () => {
		const error = "provider returned no output";
		assert.equal(isRetryableModelFailure(error), false);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [], toolCount: 0 }), false);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [{ role: "assistant", content: "work" }], toolCount: 1 }), false);
		assert.deepEqual(buildModelCandidates("openai/gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels), ["openai/gpt-5-mini", "anthropic/claude-sonnet-4"]);
	});

	it("treats account exhaustion as terminal once tools have run — no carve-outs", () => {
		const error = "quota exhausted: insufficient credits, purchase more credits";
		assert.equal(isRetryableModelFailure(error), true);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [], toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [{ role: "assistant", errorMessage: error }], toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [{ role: "assistant", errorMessage: error }], toolCount: 1 }), false);
	});

	it("keeps the reported Databricks tool-message request error retryable within the launch (issue #1955)", () => {
		const model = "databricks/databricks-kimi-k3";
		const error = 'Databricks error: {"error_code":"BAD_REQUEST","message":"{\"error\":\"Upstream error: INVALID_ARGUMENT: Kimi K3 tool messages need a resolvable tool name: carry `tool`/`name`, or match a preceding assistant tool_call by order.\"}"}';
		assert.equal(isRetryableModelFailure(error), true);
		const messages = [{ role: "assistant", errorMessage: error }];
		assert.equal(isRetryableModelFailureAttempt({ error, messages, toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error, messages, toolCount: 1 }), false);
		assert.deepEqual(buildModelCandidates(model, undefined, undefined), [model]);
	});

	it("keeps request-shape errors retryable within the launch despite retryable upstream prose", () => {
		for (const error of [
			"Bad Request: upstream rejected the request",
			"BAD_REQUEST: upstream rejected the request",
			"INVALID_ARGUMENT: upstream rejected the request",
			"invalid_request_error: upstream rejected the request",
		]) {
			assert.equal(isRetryableModelFailure(error), true, error);
		}
	});

	it("keeps rate limits retryable within the launch", () => {
		assert.equal(isRetryableModelFailure("rate limit exceeded: 400 requests per minute"), true);
	});

	it("keeps raw request limits retryable within the launch", () => {
		for (const error of [
			"REQUEST_LIMIT_EXCEEDED",
			'{"error_code":"REQUEST_LIMIT_EXCEEDED","message":"REQUEST_LIMIT_EXCEEDED: Exceeded workspace input tokens per minute rate limit for <model>."}',
		]) {
			assert.equal(isContextOverflow(error), false);
			assert.equal(isRetryableModelFailure(error), true, error);
		}
	});

	it("applies the current provider preference to fallback candidates too", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
		];
		assert.deepEqual(
			buildModelCandidates("gpt-5-mini", ["gpt-5-mini", "anthropic/claude-sonnet-4"], ambiguous, "github-copilot"),
			["github-copilot/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("skips unavailable fallback models and warns once for each", () => {
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message: unknown) => warnings.push(String(message));
		try {
			assert.deepEqual(
				buildModelCandidates("gpt-5-mini", ["does-not-exist", "also-unavailable"], availableModels),
				["openai/gpt-5-mini"],
			);
		} finally {
			console.warn = originalWarn;
		}
		assert.deepEqual(warnings, [
			"[pi-subagents] Skipping fallback model 'does-not-exist' because it is unavailable in this environment.",
			"[pi-subagents] Skipping fallback model 'also-unavailable' because it is unavailable in this environment.",
		]);
	});

	it("skips an unavailable configured primary and continues to available fallbacks", () => {
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message: unknown) => warnings.push(String(message));
		try {
			assert.deepEqual(
				buildModelCandidates("does-not-exist", ["anthropic/claude-sonnet-4"], availableModels),
				["anthropic/claude-sonnet-4"],
			);
		} finally {
			console.warn = originalWarn;
		}
		assert.deepEqual(warnings, [
			"[pi-subagents] Skipping primary model 'does-not-exist' because it is unavailable in this environment.",
		]);
	});

	it("fails closed when no configured candidate resolves", () => {
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message: unknown) => warnings.push(String(message));
		try {
			assert.throws(
				() => buildModelCandidates("does-not-exist", ["also-unavailable"], availableModels),
				/Unknown subagent model 'does-not-exist'/,
			);
			assert.throws(
				() => buildModelCandidates("does-not-exist", undefined, availableModels),
				/Unknown subagent model 'does-not-exist'/,
			);
		} finally {
			console.warn = originalWarn;
		}
		assert.ok(warnings.some((warning) => warning.includes("Skipping fallback model 'also-unavailable'")));
		assert.equal(warnings.some((warning) => warning.includes("Skipping primary model 'does-not-exist'")), false);
	});

	it("fails closed when fallback-only configuration resolves no candidates", () => {
		const originalWarn = console.warn;
		console.warn = () => {};
		try {
			assert.throws(
				() => buildModelCandidates(undefined, ["does-not-exist"], availableModels),
				/Unknown subagent model 'does-not-exist'/,
			);
		} finally {
			console.warn = originalWarn;
		}
	});

	it("keeps an explicit unknown primary strict even when fallbacks exist", () => {
		assert.throws(
			() => buildModelCandidates("does-not-exist", ["anthropic/claude-sonnet-4"], availableModels, undefined, { origin: "explicit" }),
			/Unknown subagent model 'does-not-exist'/,
		);
	});

	it("keeps eligible fallbacks after a valid explicit primary", () => {
		assert.deepEqual(
			buildModelCandidates("openai/gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels, undefined, { origin: "explicit" }),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("resolves a model from the registry without consulting failure history", () => {
		assert.deepEqual(buildModelCandidates("openai/gpt-5-mini", undefined, availableModels), ["openai/gpt-5-mini"]);
	});

	it("never applies provider-wide failure history to candidates", () => {
		// A past quota/auth failure on a provider must not filter any candidate.
		assert.deepEqual(
			buildModelCandidates("openai/gpt-5-mini", undefined, availableModels),
			["openai/gpt-5-mini"],
		);
	});

	it("always attempts an explicit primary: no exclusion gate", () => {
		assert.deepEqual(
			buildModelCandidates("openai/gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels, undefined, { origin: "explicit" }),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("attempts an explicit primary despite past transport failures", () => {
		assert.deepEqual(
			buildModelCandidates("openai/gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels, undefined, { origin: "explicit" }),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("attempts an explicit primary despite past rate-limit failures", () => {
		assert.deepEqual(
			buildModelCandidates("openai/gpt-5-mini", ["anthropic/claude-sonnet-4"], availableModels, undefined, { origin: "explicit" }),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("rejects an explicit non-strict out-of-scope primary before fallbacks", () => {
		assert.throws(
			() => buildModelCandidates("anthropic/claude-sonnet-4", ["openai/gpt-5-mini"], availableModels, undefined, {
				origin: "explicit",
				scope: { enforce: true, allow: ["openai/*"] },
			}),
			/outside the configured subagent model scope/,
		);
	});

	it("returns an empty list when nothing is configured, with no exclusion evidence", () => {
		assert.deepEqual(buildModelCandidates(undefined, undefined, availableModels), []);
	});

	it("trusts an inherited parent model outside the registry", () => {
		assert.deepEqual(
			buildModelCandidates("gateway/parent-model", undefined, availableModels, undefined, { primaryModelFromParent: true }),
			["gateway/parent-model"],
		);
		assert.throws(
			() => buildModelCandidates("gateway/parent-model", undefined, availableModels),
			/Unknown subagent model 'gateway\/parent-model'/,
		);
	});

	it("detects retryable provider/model failures", () => {
		assert.equal(isRetryableModelFailure("rate limit exceeded for provider"), true);
		assert.equal(isRetryableModelFailure("The usage limit has been reached"), true);
		assert.equal(isRetryableModelFailure("model unavailable"), true);
		assert.equal(isRetryableModelFailure("authentication failed"), true);
		assert.equal(isRetryableModelFailure('OpenAI API error (403): {"type":"FreeTierError","message":"OpenCode free tier is unavailable from this client"}'), true);
		assert.equal(isRetryableModelFailure("Subagent produced no output (possible model cold-start or empty response)."), true);
		assert.equal(isRetryableModelFailure("model load failed"), true);
		assert.equal(isRetryableModelFailure("Stream ended without finish_reason"), true);
		assert.equal(isRetryableModelFailure("Connection error"), true);
		assert.equal(isRetryableModelFailure("APIConnectionError: Connection closed."), true);
		assert.equal(isRetryableModelFailure("Connection reset by peer"), true);
		assert.equal(isRetryableModelFailure("Request timed out."), true);
		assert.equal(isRetryableModelFailure("internal server error"), true);
		assert.equal(isRetryableModelFailure("500"), true);
	});

	it("retries OpenRouter's status-prefixed 401 only before tool activity", () => {
		const error = '401: {"message":"User not found.","code":401}';
		const messages = [{ role: "assistant", errorMessage: error }];
		assert.equal(isRetryableModelFailureAttempt({ error, messages, toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [], toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error, messages, toolCount: 1 }), false);
		assert.equal(isRetryableModelFailureAttempt({ error, messages: [{ role: "assistant" }], toolCount: 0 }), false);
		for (const taskError of ["User not found.", "User 401 not found.", `Lookup failed: ${error}`, `bash failed (exit 1): ${error}`]) {
			assert.equal(isRetryableModelFailure(taskError), false, taskError);
		}
	});

	it("does not treat ordinary task/tool failures as retryable model failures", () => {
		assert.equal(isRetryableModelFailure("bash failed (exit 1): command not found"), false);
		assert.equal(isRetryableModelFailure("read failed (exit 1): no such file or directory"), false);
		assert.equal(isRetryableModelFailure(undefined), false);
	});

	it("recognizes only the exact raw request-limit code without broadening limit families", () => {
		assert.equal(isRetryableModelFailure("REQUEST_LIMIT_EXCEEDED"), true);
		for (const error of ["TOKEN_LIMIT_EXCEEDED", "INPUT_LIMIT_EXCEEDED", "OUTPUT_LIMIT_EXCEEDED", "RESOURCE_EXHAUSTED", "NOT_REQUEST_LIMIT_EXCEEDED", "REQUEST_LIMIT_EXCEEDED_OTHER", "400"]) {
			assert.equal(isRetryableModelFailure(error), false, error);
		}
	});

	it("does not treat network-flavored tool failures as retryable model failures", () => {
		assert.equal(isRetryableModelFailure("bash failed (exit 1): requests.exceptions.ConnectionError: Connection error."), false);
		assert.equal(isRetryableModelFailure("bash failed (exit 1): urllib.error.URLError: request timed out"), false);
		assert.equal(isRetryableModelFailure("fetch_content failed with exit code 1"), false);
		assert.equal(isRetryableModelFailure("mcp.server/write failed (exit 1): request timed out"), false);
		assert.equal(isRetryableModelFailure("mcp:tools.search failed with exit code 1"), false);
		assert.equal(isRetryableModelFailure("Provider error: bash failed (exit 1): request timed out"), true);
		assert.equal(isRetryableModelFailure("bash failed (exit unknown): request timed out"), true);
	});

	it("does not retry raw process stderr after child activity", () => {
		assert.equal(isRetryableModelFailureAttempt({ error: "APIConnectionError: Connection closed.", messages: [{ role: "assistant" }], toolCount: 0 }), false);
		assert.equal(isRetryableModelFailureAttempt({ error: "APIConnectionError: Connection closed.", messages: [{ role: "assistant", errorMessage: "APIConnectionError: Connection closed." }], toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error: "APIConnectionError: Connection closed.", messages: [], toolCount: 0 }), true);
		assert.equal(isRetryableModelFailureAttempt({ error: "APIConnectionError: Connection closed.", messages: [{ role: "assistant", errorMessage: "APIConnectionError: Connection closed." }], toolCount: 1 }), false);
	});
});

describe("resolveSubagentModelOverride (cross-session inherit, issue #266)", () => {
	const availableModels = [
		{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
		{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4" },
	];
	const parentModel = { provider: "deepseek", id: "deepseek-v4-flash" };

	it("inherits the parent session model when no model is requested", () => {
		// The crux of the bug: an undefined model must NOT collapse to `undefined`
		// (which leaves the child to read the shared global settings.json), but
		// must pin the parent session's in-memory provider/id.
		assert.equal(
			resolveSubagentModelOverride(undefined, parentModel, availableModels),
			"deepseek/deepseek-v4-flash",
		);
	});

	it("inherits the parent session model when the model is the \"inherit\" sentinel", () => {
		assert.equal(
			resolveSubagentModelOverride("inherit", parentModel, availableModels),
			"deepseek/deepseek-v4-flash",
		);
	});

	it("inherits the parent session model when the agent config sets model: false (delegate)", () => {
		assert.equal(
			resolveSubagentModelOverride(false, parentModel, availableModels),
			"deepseek/deepseek-v4-flash",
		);
	});

	it("treats an empty or whitespace-only model as inherit", () => {
		assert.equal(resolveSubagentModelOverride("", parentModel, availableModels), "deepseek/deepseek-v4-flash");
		assert.equal(resolveSubagentModelOverride("   ", parentModel, availableModels), "deepseek/deepseek-v4-flash");
	});

	it("trims surrounding whitespace from the \"inherit\" sentinel", () => {
		assert.equal(resolveSubagentModelOverride("  inherit  ", parentModel, availableModels), "deepseek/deepseek-v4-flash");
	});

	it("keeps an explicit provider/id model unchanged", () => {
		assert.equal(
			resolveSubagentModelOverride("anthropic/claude-sonnet-4", parentModel, availableModels),
			"anthropic/claude-sonnet-4",
		);
	});

	it("resolves an explicit bare id against the registry, not the parent", () => {
		assert.equal(
			resolveSubagentModelOverride("gpt-5-mini", parentModel, availableModels),
			"openai/gpt-5-mini",
		);
	});

	it("always resolves an explicit model: no exclusion gate", () => {
		assert.equal(
			resolveEffectiveSubagentModel("openai/gpt-5-mini", undefined, parentModel, availableModels),
			"openai/gpt-5-mini",
		);
	});

	it("resolves an explicit primary after past 429 failures", () => {
		assert.equal(
			resolveEffectiveSubagentModel("openai/gpt-5-mini", undefined, parentModel, availableModels),
			"openai/gpt-5-mini",
		);
	});

	it("resolves an explicit model from the registry without history checks", () => {
		assert.equal(
			resolveSubagentModelOverride("openai/gpt-5-mini:high", parentModel, availableModels, undefined, { source: "explicit" }),
			"openai/gpt-5-mini:high",
		);
	});

	it("never applies provider-wide failure history to explicit resolution", () => {
		assert.equal(
			resolveSubagentModelOverride("openai/gpt-5-mini", parentModel, availableModels, undefined, { source: "explicit" }),
			"openai/gpt-5-mini",
		);
	});

	it("resolves owner/name frontmatter models against the registry", () => {
		const models = [
			...availableModels,
			{ provider: "huggingface", id: "thinkingmachines/Inkling", fullId: "huggingface/thinkingmachines/Inkling" },
		];
		assert.equal(
			resolveSubagentModelOverride("thinkingmachines/Inkling", parentModel, models, "huggingface"),
			"huggingface/thinkingmachines/Inkling",
		);
	});

	it("rejects explicit models that the active registry cannot resolve", () => {
		assert.throws(
			() => resolveSubagentModelOverride("does-not-exist", parentModel, availableModels, undefined, { source: "explicit" }),
			/Unknown subagent model 'does-not-exist'/,
		);
		assert.throws(
			() => resolveSubagentModelOverride("does-not-exist:high", parentModel, availableModels, undefined, { source: "explicit" }),
			/Unknown subagent model 'does-not-exist:high'/,
		);
	});

	it("suggests a unique alternate provider without resolving across providers", () => {
		assert.throws(
			() => resolveSubagentModelOverride("openai/claude-sonnet-4:high", parentModel, availableModels, undefined, { source: "explicit" }),
			/Unknown subagent model 'openai\/claude-sonnet-4:high'.*Did you mean 'anthropic\/claude-sonnet-4:high'\?/,
		);
	});

	it("does not suggest an alternate provider when the bare id is ambiguous or absent", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "claude-sonnet-4", fullId: "github-copilot/claude-sonnet-4" },
		];
		assert.throws(
			() => resolveSubagentModelOverride("openai/claude-sonnet-4", parentModel, ambiguous, undefined, { source: "explicit" }),
			(error: unknown) => !String(error).includes("Did you mean"),
		);
		assert.throws(
			() => resolveSubagentModelOverride("openai/does-not-exist", parentModel, availableModels, undefined, { source: "explicit" }),
			(error: unknown) => !String(error).includes("Did you mean"),
		);
	});

	it("returns undefined when inheriting but no parent model is known", () => {
		// No parent session model available: fall back to the prior behavior of
		// emitting no override rather than inventing an invalid one.
		assert.equal(resolveSubagentModelOverride(undefined, undefined, availableModels), undefined);
		assert.equal(resolveSubagentModelOverride("inherit", undefined, availableModels), undefined);
		assert.equal(resolveSubagentModelOverride(false, undefined, availableModels), undefined);
	});

	it("never emits the literal \"inherit\" string as a model", () => {
		// Regression guard: the old resolveModelCandidate returned "inherit" verbatim
		// (no registry match), which the child rejected and silently fell back to
		// the global default.
		assert.notEqual(resolveSubagentModelOverride("inherit", parentModel, availableModels), "inherit");
		assert.notEqual(resolveSubagentModelOverride("inherit", undefined, availableModels), "inherit");
	});
});

describe("resolveEffectiveSubagentModel", () => {
	const availableModels = [
		{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
	];

	it("falls back to the agent model when inheritance has no parent", () => {
		assert.equal(resolveEffectiveSubagentModel("", "openai/gpt-5-mini", undefined, availableModels), "openai/gpt-5-mini");
		assert.equal(resolveEffectiveSubagentModel("inherit", "openai/gpt-5-mini", undefined, availableModels), "openai/gpt-5-mini");
	});

	it("keeps agent models inherited for scope enforcement", () => {
		const warnings: string[] = [];
		assert.equal(
			resolveEffectiveSubagentModel(undefined, "openai/gpt-5-mini", undefined, availableModels, undefined, {
				scope: { enforce: true, allow: ["anthropic/*"] },
				onWarn: (violation) => warnings.push(violation.message),
			}),
			"openai/gpt-5-mini",
		);
		assert.equal(warnings.length, 1);
	});

	it("uses the preferred provider for an ambiguous agent model", () => {
		const registry = [
			...availableModels,
			{ provider: "gpu-b", id: "gpt-5-mini", fullId: "gpu-b/gpt-5-mini" },
		];

		assert.equal(
			resolveEffectiveSubagentModel(undefined, "gpt-5-mini", undefined, registry, "gpu-b"),
			"gpu-b/gpt-5-mini",
		);
	});

	it("does not throw for an unavailable inherited agent model", () => {
		assert.equal(
			resolveEffectiveSubagentModel(undefined, "does-not-exist", { provider: "openai", id: "gpt-5-mini" }, availableModels),
			"does-not-exist",
		);
	});

	it("still throws for an explicit unknown per-call model", () => {
		assert.throws(
			() => resolveEffectiveSubagentModel("does-not-exist", "openai/gpt-5-mini", { provider: "openai", id: "gpt-5-mini" }, availableModels),
			/Unknown subagent model 'does-not-exist'/,
		);
	});
});

describe("fuzzyResolveModel / normalizeModelSegment", () => {
	const registry = [
		{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4" },
		{ provider: "anthropic", id: "claude-haiku-4-5", fullId: "anthropic/claude-haiku-4-5" },
		{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
		{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
	];

	it("normalizes dots, underscores, case, and repeated dashes", () => {
		assert.equal(normalizeModelSegment("Claude.Sonnet_4"), "claude-sonnet-4");
		assert.equal(normalizeModelSegment("GPT--5.Mini"), "gpt-5-mini");
	});

	it("fuzzy-matches a bare id with separator/case differences", () => {
		assert.equal(fuzzyResolveModel("Claude-Sonnet-4", registry), "anthropic/claude-sonnet-4");
		assert.equal(fuzzyResolveModel("claude.haiku.4.5", registry), "anthropic/claude-haiku-4-5");
	});

	it("fuzzy-matches a bare id with an optional trailing date stamp", () => {
		assert.equal(fuzzyResolveModel("claude-haiku-4-5-20251001", registry), "anthropic/claude-haiku-4-5");
		assert.equal(fuzzyResolveModel("claude-haiku-4-5-2025-10-01", registry), "anthropic/claude-haiku-4-5");
	});

	it("does not strip arbitrary trailing 8-digit numbers as date stamps", () => {
		const numbered = [{ provider: "test", id: "model", fullId: "test/model" }];
		assert.equal(fuzzyResolveModel("model-12345678", numbered), undefined);
	});

	it("fuzzy-matches an undated query against a dated registry id", () => {
		const dated = [
			{ provider: "anthropic", id: "claude-3-5-sonnet-20241022", fullId: "anthropic/claude-3-5-sonnet-20241022" },
			{ provider: "openai", id: "gpt-5-2025-10-01", fullId: "openai/gpt-5-2025-10-01" },
		];
		assert.equal(fuzzyResolveModel("claude-3-5-sonnet", dated), "anthropic/claude-3-5-sonnet-20241022");
		assert.equal(fuzzyResolveModel("gpt-5", dated), "openai/gpt-5-2025-10-01");
	});

	it("fuzzy-matches a qualified provider/id with case/separator differences", () => {
		assert.equal(fuzzyResolveModel("Anthropic/Claude-Sonnet-4", registry), "anthropic/claude-sonnet-4");
		assert.equal(fuzzyResolveModel("Anthropic:Claude-Sonnet-4", registry), "anthropic/claude-sonnet-4");
		assert.equal(fuzzyResolveModel("anthropic.claude.haiku.4.5", registry), "anthropic/claude-haiku-4-5");
		assert.equal(fuzzyResolveModel("anthropic/claude.haiku.4.5", registry), "anthropic/claude-haiku-4-5");
	});

	it("fuzzy-matches owner/name ids when the owner is not a registered provider", () => {
		const hfRegistry = [
			...registry,
			{ provider: "huggingface", id: "thinkingmachines/Inkling", fullId: "huggingface/thinkingmachines/Inkling" },
		];
		assert.equal(fuzzyResolveModel("ThinkingMachines/Inkling", hfRegistry), "huggingface/thinkingmachines/Inkling");
		assert.equal(
			fuzzyResolveModel("huggingface/ThinkingMachines/Inkling", hfRegistry),
			"huggingface/thinkingmachines/Inkling",
		);
	});

	it("does not switch providers for a qualified query", () => {
		// Named provider has no such model; do not fall back to another provider.
		assert.equal(fuzzyResolveModel("openai/claude-sonnet-4", registry), undefined);
		assert.equal(fuzzyResolveModel("github-copilot/claude-haiku-4-5", registry), undefined);
	});

	it("prefers the current provider for an ambiguous bare fuzzy id", () => {
		assert.equal(fuzzyResolveModel("GPT.5.Mini", registry, "github-copilot"), "github-copilot/gpt-5-mini");
	});

	it("returns undefined for an ambiguous bare fuzzy id with no preferred provider", () => {
		assert.equal(fuzzyResolveModel("gpt-5-mini", registry), undefined);
	});

	it("returns undefined when nothing fuzzy-matches", () => {
		assert.equal(fuzzyResolveModel("does-not-exist", registry), undefined);
		assert.equal(fuzzyResolveModel("anthropic/does-not-exist", registry), undefined);
	});
});

describe("resolveModelCandidate fuzzy fallback", () => {
	const registry = [
		{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4" },
		{ provider: "anthropic", id: "claude-haiku-4-5", fullId: "anthropic/claude-haiku-4-5" },
	];

	it("resolves a bare id with case/separator differences via fuzzy fallback", () => {
		assert.equal(resolveModelCandidate("Claude-Sonnet-4", registry), "anthropic/claude-sonnet-4");
		assert.equal(resolveModelCandidate("claude.haiku.4.5", registry), "anthropic/claude-haiku-4-5");
	});

	it("resolves a bare id with a trailing date stamp via fuzzy fallback", () => {
		assert.equal(resolveModelCandidate("claude-haiku-4-5-20251001", registry), "anthropic/claude-haiku-4-5");
	});

	it("resolves a qualified provider/id with case differences via fuzzy fallback", () => {
		assert.equal(resolveModelCandidate("Anthropic/Claude-Sonnet-4", registry), "anthropic/claude-sonnet-4");
		assert.equal(resolveModelCandidate("Anthropic:Claude-Sonnet-4", registry), "anthropic/claude-sonnet-4");
	});

	it("preserves the thinking suffix through fuzzy resolution", () => {
		assert.equal(resolveModelCandidate("claude.haiku.4.5:high", registry), "anthropic/claude-haiku-4-5:high");
		assert.equal(resolveModelCandidate("anthropic:claude.sonnet.4:high", registry), "anthropic/claude-sonnet-4:high");
	});

	it("still prefers exact registry matches over fuzzy", () => {
		assert.equal(resolveModelCandidate("anthropic/claude-sonnet-4", registry), "anthropic/claude-sonnet-4");
	});

	it("leaves an unknown qualified model unchanged instead of switching providers", () => {
		assert.equal(resolveModelCandidate("openai/claude-sonnet-4", registry), "openai/claude-sonnet-4");
	});

	it("leaves an unknown bare id unchanged when no fuzzy match exists", () => {
		assert.equal(resolveModelCandidate("does-not-exist", registry), "does-not-exist");
	});
});

describe("resolveSubagentModelOverride scope enforcement", () => {
	const availableModels = [
		{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
		{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4" },
		{ provider: "deepseek", id: "deepseek-v4", fullId: "deepseek/deepseek-v4" },
	];
	const parentModel = { provider: "deepseek", id: "deepseek-v4" };
	const scope = { enforce: true, allow: ["anthropic/*", "openai/gpt-5-*"] } as const;

	it("is a no-op when scope is not enforced", () => {
		assert.equal(
			resolveSubagentModelOverride("deepseek/deepseek-v4", parentModel, availableModels, undefined, { scope: { enforce: false, allow: ["anthropic/*"] }, source: "explicit" }),
			"deepseek/deepseek-v4",
		);
	});

	it("throws for an explicit out-of-scope model", () => {
		assert.throws(
			() => resolveSubagentModelOverride("deepseek/deepseek-v4", parentModel, availableModels, undefined, { scope, source: "explicit" }),
			/outside the configured subagent model scope/,
		);
	});

	it("identifies the per-agent scope that rejects an explicit model", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, allow: ["openai/*", "deepseek/*"], agents: { worker: { allow: ["openai/gpt-5-mini"] } } },
			"worker",
			parentModel,
		);
		assert.throws(
			() => resolveEffectiveSubagentModel("deepseek/deepseek-v4", undefined, parentModel, availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.worker/,
		);
	});

	it("allows an inherited parent model through an inherit agent scope", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { reviewer: { allow: ["inherit"] } } },
			"reviewer",
			parentModel,
		);
		assert.equal(resolveEffectiveSubagentModel(undefined, undefined, parentModel, availableModels, undefined, { scope: scopes }), "deepseek/deepseek-v4");
	});

	it("fails closed when enforced inherit cannot resolve a parent model", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { reviewer: { allow: ["inherit"] } } },
			"reviewer",
			undefined,
		);
		assert.throws(
			() => resolveEffectiveSubagentModel(undefined, undefined, undefined, availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.reviewer.*requires a current parent session model/,
		);
	});

	it("fails closed before using an agent fallback when enforced inherit has no parent model", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { reviewer: { allow: ["inherit"] } } },
			"reviewer",
			undefined,
		);
		for (const explicitModel of [undefined, "inherit"] as const) {
			assert.throws(
				() => resolveEffectiveSubagentModel(explicitModel, "openai/gpt-5-mini", undefined, availableModels, undefined, { scope: scopes }),
				/modelScope\.agents\.reviewer.*requires a current parent session model/,
			);
		}
	});

	it("fails closed before using fallback candidates when enforced inherit has no parent model", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { worker: { allow: ["inherit"] } } },
			"worker",
			undefined,
		);
		assert.throws(
			() => buildModelCandidates(undefined, ["openai/gpt-5-mini"], availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.worker.*requires a current parent session model/,
		);
	});

	it("fails closed for mixed inherit scopes before omitting the model", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { worker: { allow: ["inherit", "openai/gpt-5-*"] } } },
			"worker",
			undefined,
		);
		assert.throws(
			() => resolveEffectiveSubagentModel(undefined, undefined, undefined, availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.worker.*requires a current parent session model/,
		);
		assert.throws(
			() => buildModelCandidates(undefined, ["openai/gpt-5-mini"], availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.worker.*requires a current parent session model/,
		);
	});

	it("allows an explicit model through a mixed inherit scope without a parent", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { worker: { allow: ["inherit", "openai/gpt-5-*"] } } },
			"worker",
			undefined,
		);
		assert.equal(resolveEffectiveSubagentModel("openai/gpt-5-mini", undefined, undefined, availableModels, undefined, { scope: scopes }), "openai/gpt-5-mini");
	});

	it("fails closed before using an agent model through a mixed inherit scope without a parent", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, agents: { worker: { allow: ["inherit", "openai/gpt-5-*"] } } },
			"worker",
			undefined,
		);
		assert.throws(
			() => resolveEffectiveSubagentModel(undefined, "openai/gpt-5-mini", undefined, availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.worker.*requires a current parent session model/,
		);
	});

	it("throws the strict agent violation before emitting a global warning", () => {
		const warnings: string[] = [];
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, allow: ["openai/*"], agents: { worker: { strict: true, allow: ["anthropic/*"] } } },
			"worker",
			parentModel,
		);
		assert.throws(
			() => resolveEffectiveSubagentModel(undefined, undefined, parentModel, availableModels, undefined, { scope: scopes, onWarn: (violation) => warnings.push(violation.message) }),
			/modelScope\.agents\.worker/,
		);
		assert.deepEqual(warnings, []);
	});

	it("warns (and still returns the model) for an inherited out-of-scope model", () => {
		const warnings: string[] = [];
		const resolved = resolveSubagentModelOverride("deepseek/deepseek-v4", parentModel, availableModels, undefined, {
			scope,
			source: "inherited",
			onWarn: (v) => warnings.push(v.message),
		});
		assert.equal(resolved, "deepseek/deepseek-v4");
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /outside the configured subagent model scope/);
	});

	it("warns for an inherited parent-session model that is out of scope", () => {
		const warnings: string[] = [];
		// No explicit model requested: inherits the parent (deepseek), which is out of scope.
		const resolved = resolveSubagentModelOverride(undefined, parentModel, availableModels, undefined, {
			scope,
			onWarn: (v) => warnings.push(v.message),
		});
		assert.equal(resolved, "deepseek/deepseek-v4");
		assert.equal(warnings.length, 1);
	});

	it("throws for an inherited parent-session model in strict mode", () => {
		assert.throws(
			() => resolveSubagentModelOverride(undefined, parentModel, availableModels, undefined, {
				scope: { ...scope, strict: true },
			}),
			/deepseek\/deepseek-v4.*outside the configured subagent model scope/,
		);
	});

	it("passes through an in-scope explicit model without warning or error", () => {
		const warnings: string[] = [];
		const resolved = resolveSubagentModelOverride("gpt-5-mini", parentModel, availableModels, undefined, {
			scope,
			source: "explicit",
			onWarn: (v) => warnings.push(v.message),
		});
		assert.equal(resolved, "openai/gpt-5-mini");
		assert.equal(warnings.length, 0);
	});

	it("checks the resolved (canonicalized) model against the scope", () => {
		// Fuzzy-resolves Claude-Sonnet-4 -> anthropic/claude-sonnet-4, which is in scope.
		const warnings: string[] = [];
		const resolved = resolveSubagentModelOverride("Claude-Sonnet-4", parentModel, availableModels, undefined, {
			scope,
			source: "explicit",
			onWarn: (v) => warnings.push(v.message),
		});
		assert.equal(resolved, "anthropic/claude-sonnet-4");
		assert.equal(warnings.length, 0);
	});

	it("ignores a thinking suffix when checking scope", () => {
		const warnings: string[] = [];
		const resolved = resolveSubagentModelOverride("gpt-5-mini:high", parentModel, availableModels, undefined, {
			scope,
			source: "explicit",
			onWarn: (v) => warnings.push(v.message),
		});
		assert.equal(resolved, "openai/gpt-5-mini:high");
		assert.equal(warnings.length, 0);
	});

	it("warns for out-of-scope fallback models while keeping them available", () => {
		const warnings: string[] = [];
		const candidates = buildModelCandidates("gpt-5-mini", ["deepseek/deepseek-v4"], availableModels, undefined, {
			scope,
			onWarn: (v) => warnings.push(v.message),
		});
		assert.deepEqual(candidates, ["openai/gpt-5-mini", "deepseek/deepseek-v4"]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /deepseek\/deepseek-v4/);
	});

	it("throws for an out-of-scope primary candidate in strict mode", () => {
		assert.throws(
			() => buildModelCandidates("deepseek/deepseek-v4", undefined, availableModels, undefined, {
				scope: { ...scope, strict: true },
			}),
			/deepseek\/deepseek-v4.*outside the configured subagent model scope/,
		);
	});

	it("throws instead of pruning an out-of-scope fallback in strict mode", () => {
		assert.throws(
			() => buildModelCandidates("gpt-5-mini", ["deepseek/deepseek-v4"], availableModels, undefined, {
				scope: { ...scope, strict: true },
			}),
			/deepseek\/deepseek-v4.*outside the configured subagent model scope/,
		);
	});

	it("applies a strict per-agent scope to fallback candidates", () => {
		const scopes = resolveModelScopesForAgent(
			{ enforce: true, strict: true, agents: { worker: { allow: ["openai/*"] } } },
			"worker",
			parentModel,
		);
		assert.throws(
			() => buildModelCandidates("openai/gpt-5-mini", ["deepseek/deepseek-v4"], availableModels, undefined, { scope: scopes }),
			/modelScope\.agents\.worker/,
		);
	});
});

describe("isContextOverflow", () => {
	it("detects common context-overflow error shapes", () => {
		assert.equal(isContextOverflow("This model's maximum context length is 8192 tokens"), true);
		assert.equal(isContextOverflow("context length exceeded for the requested prompt"), true);
		assert.equal(isContextOverflow("too many tokens in the request"), true);
		assert.equal(isContextOverflow("context_length_exceeded"), true);
		assert.equal(isContextOverflow("prompt is too long for this model"), true);
		assert.equal(isContextOverflow("input too long: 40000 tokens"), true);
	});

	it("does not flag unrelated retryable failures as overflow", () => {
		assert.equal(isContextOverflow("rate limit exceeded for provider"), false);
		assert.equal(isContextOverflow("503 service unavailable"), false);
		assert.equal(isContextOverflow("connection refused"), false);
	});

	it("does not flag tool failures as overflow", () => {
		assert.equal(isContextOverflow("bash failed (exit 1): context length exceeded in output"), false);
	});

	it("returns false for empty or undefined input", () => {
		assert.equal(isContextOverflow(undefined), false);
		assert.equal(isContextOverflow(""), false);
	});
});

describe("retryable model failure execution boundary", () => {
	it("rejects retry when tool-result evidence exists even if the tool counter missed it", () => {
		assert.equal(isRetryableModelFailureAttempt({
			error: "Subagent produced no output (possible model cold-start or empty response).",
			toolCount: 0,
			messages: [{ role: "toolResult", toolName: "grep", isError: true, content: [{ type: "text", text: "Path not found" }] }],
		}), false);
	});

	it("rejects retry when the caller observed task-execution evidence", () => {
		assert.equal(isRetryableModelFailureAttempt({
			error: "Subagent produced no output (possible model cold-start or empty response).",
			toolCount: 0,
			messages: [],
			taskExecutionStarted: true,
		}), false);
	});
});

describe("stateless bounded model retry", () => {
	it("retries the same candidate twice with bounded backoff, then advances", () => {
		assert.equal(MODEL_MAX_ATTEMPTS_PER_CANDIDATE, 3);
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 1, candidateIndex: 0, candidateCount: 2 }), { action: "retry-same", backoffMs: 500 });
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 2, candidateIndex: 0, candidateCount: 2 }), { action: "retry-same", backoffMs: 1500 });
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 3, candidateIndex: 0, candidateCount: 2 }), { action: "advance" });
	});

	it("never attempts the same candidate a fourth time", () => {
		for (const failures of [3, 4, 100]) {
			const decision = planModelRetry({ retryable: true, failuresForCandidate: failures, candidateIndex: 0, candidateCount: 2 });
			assert.equal(decision.action, "advance", `failures=${failures}`);
		}
		assert.equal(modelRetryBackoffMs(3), undefined);
		assert.equal(modelRetryBackoffMs(4), undefined);
		assert.equal(modelRetryBackoffMs(0), undefined);
	});

	it("reports exhaustion only after the last candidate's third eligible failure", () => {
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 3, candidateIndex: 1, candidateCount: 2 }), { action: "exhausted" });
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 2, candidateIndex: 1, candidateCount: 2 }), { action: "retry-same", backoffMs: 1500 });
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 1, candidateIndex: 1, candidateCount: 1 }), { action: "retry-same", backoffMs: 500 });
		assert.deepEqual(planModelRetry({ retryable: true, failuresForCandidate: 3, candidateIndex: 0, candidateCount: 1 }), { action: "exhausted" });
	});

	it("treats task-level child failure as terminal for that launch, never another model", () => {
		assert.deepEqual(planModelRetry({ retryable: false, failuresForCandidate: 0, candidateIndex: 0, candidateCount: 3 }), { action: "terminal" });
		assert.deepEqual(planModelRetry({ retryable: false, failuresForCandidate: 2, candidateIndex: 1, candidateCount: 3 }), { action: "terminal" });
	});

	it("is pure: a fresh launch replays the same walk from candidate one", () => {
		const walk = () => [
			planModelRetry({ retryable: true, failuresForCandidate: 1, candidateIndex: 0, candidateCount: 2 }),
			planModelRetry({ retryable: true, failuresForCandidate: 2, candidateIndex: 0, candidateCount: 2 }),
			planModelRetry({ retryable: true, failuresForCandidate: 3, candidateIndex: 0, candidateCount: 2 }),
		];
		assert.deepEqual(walk(), walk());
	});

	it("produces an actionable exhaustion diagnostic, never a silent failure", () => {
		const diagnostic = formatExhaustedCandidatesDiagnostic({
			candidates: ["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
			attemptsPerCandidate: [3, 3],
			lastError: "503 service unavailable",
		});
		assert.match(diagnostic, /all 2 configured candidate\(s\) failed after up to 3 attempts each/);
		assert.match(diagnostic, /'openai\/gpt-5-mini' \(3 attempts\)/);
		assert.match(diagnostic, /'anthropic\/claude-sonnet-4' \(3 attempts\)/);
		assert.match(diagnostic, /Last error: 503 service unavailable/);
		assert.match(diagnostic, /provider availability, credentials, and the agent's configured model list/);
	});
});


describe("account fallback exhaustion", () => {
	const terminal = "Account fallback exhausted after the provider reached its allowance.";
	it("recognizes only exact wrapper marker on the OpenAI account family", () => {
		assert.equal(exhaustedOpenAIAccountModel("openai-codex--test/gpt-6.2-sol:high", terminal), "gpt-6.2-sol");
		for (const [model, error] of [["other/gpt-6.2-sol", terminal], ["openai/gpt-6.2-sol", "429 usage limit reached"], ["openai/gpt-6.2-sol", "503 Service Unavailable"], ["openai/gpt-6.2-sol", terminal + " Extra"], ["gpt-6.2-sol", terminal]]) {
			assert.equal(exhaustedOpenAIAccountModel(model, error), undefined);
		}
	});
	it("does not conflate a different model, unrelated provider, or a generic model ID with exhausted routes", () => {
		const candidates = ["openai/gpt-6.2-sol", "openai-codex--named/gpt-6.2-sol:high", "other/gpt-6.2-sol", "openai/gpt-6.3-astra"];
		assert.equal(nextUnexhaustedModelCandidate(candidates, 0, new Set(["gpt-6.2-sol"])), 2);
		assert.equal(nextUnexhaustedModelCandidate(candidates, 3, new Set(["gpt-6.2-sol"])), 3);
		assert.equal(nextUnexhaustedModelCandidate(candidates.slice(0, 2), 0, new Set(["gpt-6.2-sol"])), 2);
	});
	it("never authorizes another launch after output or tool/task activity", () => {
		const base = { error: terminal, toolCount: 0, messages: [{ role: "assistant", errorMessage: terminal, content: [], usage: { output: 0 } }] };
		assert.equal(canRestartAfterOpenAIAccountExhaustion(base), true);
		assert.equal(canRestartAfterOpenAIAccountExhaustion({ ...base, toolCount: 1 }), false);
		assert.equal(canRestartAfterOpenAIAccountExhaustion({ ...base, taskExecutionStarted: true }), false);
		assert.equal(canRestartAfterOpenAIAccountExhaustion({ ...base, messages: [{ ...base.messages[0], content: [{ type: "text" } as never] }] }), false);
		assert.equal(canRestartAfterOpenAIAccountExhaustion({ ...base, messages: [{ ...base.messages[0], usage: { output: 1 } }] }), false);
	});
});
