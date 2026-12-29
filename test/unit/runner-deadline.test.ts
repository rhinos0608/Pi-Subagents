import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";
import { armRunnerDeadline } from "../../src/runs/background/runner-deadline.ts";

it("enforces the deadline outside a blocked event loop", { timeout: 5000 }, async () => {
	const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready"); while (true) {}']);
	try {
		const closed = once(child, "close");
		await once(child.stdout, "data");
		const deadline = Date.now() + 50;
		armRunnerDeadline(child, deadline, 50);
		assert.deepEqual(await closed, [null, "SIGKILL"]);
		assert.ok(Date.now() >= deadline + 50);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
});

it("lets responsive runners exit during cleanup grace", async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
	armRunnerDeadline(child, Date.now(), 5000);
	assert.deepEqual(await once(child, "close"), [0, null]);
});
