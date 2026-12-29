import assert from "node:assert/strict";
import { it } from "node:test";
import { resumeFleetRun } from "../../src/runs/foreground/subagent-executor.ts";

it("passes the selected child index through the Fleet resume public boundary", async () => {
	let params: unknown;
	const executor = {
		executePublic: async (_id: string, input: unknown) => {
			params = input;
			return { content: [{ type: "text" as const, text: "ok" }], details: { mode: "management" as const, results: [] } };
		},
	};
	await resumeFleetRun(executor as never, {} as never, { runId: "parent-run", index: 1, message: "continue second child" });
	assert.deepEqual(params, { action: "resume", id: "parent-run", index: 1, message: "continue second child" });
});
