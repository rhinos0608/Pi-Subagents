import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { performance } from "node:perf_hooks";
import { StagnationObserver, type StagnationKind } from "../../src/watchdog/stagnation.ts";
import { MainWatchdogRuntime } from "../../src/watchdog/runtime.ts";
import { DEFAULT_WATCHDOG_CONFIG, resolveWatchdogConfig } from "../../src/watchdog/settings.ts";
import { decodeChildWatchdogConfig, resolveChildWatchdogConfig } from "../../src/watchdog/child-status.ts";
import type { WatchdogWarningDetails } from "../../src/watchdog/types.ts";

const ctx = { cwd: "/synthetic-stagnation-fixture" };
function read(path: string, text = "function found() {}") {
	return { type: "tool_result", toolName: "read", input: { path }, content: [{ type: "text", text }], isError: false };
}
function search(command: string, text: string) {
	return { type: "tool_result", toolName: "bash", input: { command }, content: [{ type: "text", text }], isError: false };
}
function testFailure(text: string) {
	return { ...search("npm test", text), isError: true };
}
function dispatch() {
	return { ...read("unused"), toolName: "subagent", input: { agent: "worker", task: "Fixture" },
		details: { mode: "single", results: [{ exitCode: 1, usage: { turns: 0 }, error: "Startup failure" }] } };
}
function rep<T>(value: T, count = 10): T[] { return Array.from({ length: count }, () => value); }
function replay(events: unknown[]): { kinds: StagnationKind[]; observer: StagnationObserver } {
	const observer = new StagnationObserver();
	const kinds: StagnationKind[] = [];
	for (const event of events) {
		const kind = observer.observe(event);
		if (kind) kinds.push(kind);
	}
	return { kinds, observer };
}

const labelled: Array<{ label: string; expected?: StagnationKind; events: unknown[] }> = [
	{ label: "known equivalent reconnaissance loop (varied commands, identical file-qualified evidence)", expected: "read/search",
		events: Array.from({ length: 258 }, (_, i) => search("rg -n target --max-count " + (i + 1), "src/same.ts:23:target")) },
	{ label: "alternating reads with no progress", expected: "read/search",
		events: Array.from({ length: 20 }, (_, i) => read(i % 2 ? "b.ts" : "a.ts")) },
	{ label: "repeated identical failed test", expected: "test failure", events: rep(testFailure("FAIL expected 1; received 2")) },
	{ label: "terminal repeated zero-turn worker failure", expected: "zero-step dispatch", events: rep(dispatch()) },
	{ label: "productive unique read targets, even when content is identical", events: Array.from({ length: 258 }, (_, i) => read("file" + i + ".ts")) },
	{ label: "legitimate different no-match searches", events: Array.from({ length: 30 }, (_, i) => search("rg -n query" + i, "No matches")) },
	{ label: "changing diagnostics", events: Array.from({ length: 30 }, (_, i) => testFailure("FAIL line " + i)) },
	{ label: "writing between tests", events: Array.from({ length: 30 }, (_, i) => i % 2 ? { ...read("file.ts"), toolName: "edit" } : testFailure("FAIL expected 1; received 2")) },
	{ label: "pending polls and active child dispatches", events: rep({ ...dispatch(), input: { action: "status" }, details: { asyncId: "still-active", results: [] } }, 100) },
	{ label: "unrelated successful child work", events: rep({ ...dispatch(), details: { mode: "single", results: [{ exitCode: 0, usage: { turns: 1 } }] } }) },
	{ label: "long builds and unknown tools break observations", events: rep(search("npm run build", "Build in progress")) },
	{ label: "truncated read evidence is not equivalent", events: rep({ ...read("large.ts"), details: { truncation: { truncated: true } } }) },
	{ label: "permission denied is not a loop", events: rep(testFailure("permission denied")) },
	{ label: "same query, new diagnostic content", events: Array.from({ length: 36 }, (_, i) => i % 6 === 0 ? read("a.ts", "changed" + i) : read("a.ts", "baseline" + Math.floor(i / 6))) },
];

describe("portable stagnation replay", () => {
	it("classifies labelled loop and productive fixtures without duplicate detections", () => {
		for (const fixture of labelled) {
			const { kinds } = replay(fixture.events);
			assert.deepEqual(kinds, fixture.expected ? [fixture.expected] : [], fixture.label);
		}
	});
	it("stores bounded fingerprints, never tool payloads in snapshot", () => {
		const { observer } = replay(Array.from({ length: 10_000 }, (_, i) => read("private-" + i, "sensitive payload " + i)));
		assert.ok(observer.snapshot().retainedFingerprints <= 128);
		assert.doesNotMatch(JSON.stringify(observer.snapshot()), /private|sensitive|payload/);
	});
	it("benchmarks offline replay without model or file I/O", () => {
		const runs = 100;
		const start = performance.now();
		let observed = 0, detected = 0;
		for (let i = 0; i < runs; i++) for (const fixture of labelled) {
			const r = replay(fixture.events);
			observed += fixture.events.length;
			detected += r.kinds.length;
		}
		const elapsed = performance.now() - start;
		assert.equal(detected, 4 * runs);
		console.log(JSON.stringify({ benchmark: "watchdog-stagnation-replay", runs, fixtures: labelled.length,
			events: observed, detections: detected, milliseconds: Number(elapsed.toFixed(2)), eventsPerSecond: Math.round(observed / (elapsed / 1000)) }));
	});
	it("preserves default off, parses observations and forwards explicit mode to children", () => {
		assert.equal(DEFAULT_WATCHDOG_CONFIG.stagnation, "off");
		const resolved = resolveWatchdogConfig(ctx.cwd, { session: { enabled: true, stagnation: "observe", children: { enabled: true } } });
		assert.equal(resolved.ok, true);
		assert.equal(resolved.config.stagnation, "observe");
		const child = resolveChildWatchdogConfig({ config: resolved.config });
		assert.equal(decodeChildWatchdogConfig(JSON.stringify(child))?.stagnation, "observe");
		assert.equal(resolveWatchdogConfig(ctx.cwd, { session: { stagnation: "unsafe" } }).ok, false);
	});
	it("uses the existing user-only emission guard in advisory mode; default and observation are silent", async () => {
		for (const mode of ["off", "observe", "advisory"] as const) {
			const warnings: WatchdogWarningDetails[] = [];
			const steered: WatchdogWarningDetails[] = [];
			let reviews = 0;
			const config = { ...DEFAULT_WATCHDOG_CONFIG, enabled: true, stagnation: mode, main: { enabled: true } };
			const runtime = new MainWatchdogRuntime({ cwd: ctx.cwd, resolveConfig: () => ({ config, ok: true, errors: [], sources: [] }),
				review: () => { reviews++; return {}; },
				displayUserWarning: warning => warnings.push(warning), displayWarning: warning => steered.push(warning),
				reviewChangesOnly: true, repoChangeSignature: () => ({ root: ctx.cwd, key: "base", changedPaths: [] }) });
			runtime.handleBeforeAgentStart({ prompt: "fixture" }, ctx);
			for (const event of labelled[0]!.events) runtime.handleToolResult(ctx, event);
			assert.equal(runtime.getSnapshot().stagnation.candidateEpisodes, mode === "off" ? 0 : 1);
			assert.equal(warnings.length, mode === "advisory" ? 1 : 0);
			runtime.reset("session compact");
			for (const event of labelled[0]!.events) runtime.handleToolResult(ctx, event);
			assert.equal(warnings.length, mode === "advisory" ? 1 : 0, "no duplicate advisory after compaction");
			assert.equal(steered.length, 0);
			assert.equal(reviews, 0);
			runtime.handleBeforeAgentStart({ prompt: "next fixture" }, ctx);
			for (const event of labelled[0]!.events) runtime.handleToolResult(ctx, event);
			assert.equal(warnings.length, mode === "advisory" ? 2 : 0);
			runtime.dispose();
		}
	});
	it("respects guard warning limit and severity threshold", () => {
		for (const constraint of [{ maxWarnings: 0 }, { severityThreshold: "blocker" as const }]) {
			const config = { ...DEFAULT_WATCHDOG_CONFIG, enabled: true, stagnation: "advisory" as const, main: { enabled: true }, ...constraint };
			let warnings = 0;
			const runtime = new MainWatchdogRuntime({ cwd: ctx.cwd, resolveConfig: () => ({ config, ok: true, errors: [], sources: [] }),
				displayUserWarning: () => warnings++ });
			for (const event of labelled[0]!.events) runtime.handleToolResult(ctx, event);
			assert.equal(warnings, 0);
			runtime.dispose();
		}
	});
});
