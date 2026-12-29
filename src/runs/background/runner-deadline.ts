import type { ChildProcess } from "node:child_process";

// The runner's own timer cannot fire while a synchronous tool blocks its event loop.
// Only the spawning parent holds this handle. Never signal a PID from disk.
export function armRunnerDeadline(child: ChildProcess, deadlineAt: number | undefined, graceMs = 30_000): void {
	if (deadlineAt === undefined || !Number.isFinite(deadlineAt) || !child.pid) return;
	const expires = deadlineAt + graceMs;
	let timer: NodeJS.Timeout;
	function schedule(): void {
		const remaining = expires - Date.now();
		if (child.exitCode !== null || child.signalCode !== null) return;
		if (remaining > 0) {
			timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647)).unref();
			return;
		}
		console.error(`[pi-subagents] Runner ${child.pid} exceeded its deadline and ${graceMs}ms cleanup grace. Sending SIGKILL.`);
		child.kill("SIGKILL");
	}
	child.once("close", () => clearTimeout(timer));
	schedule();
}
