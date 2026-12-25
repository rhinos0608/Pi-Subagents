import { openSync, closeSync, fstatSync, readSync } from "node:fs";
type RecordState = { sequence: number; acquired: boolean; released: boolean; pendingCheckpoint: boolean };
export type LocalInferenceSummary = { attempts: number; acquired: number; released: number; uncertain: number; busy: number; deferred: number; failed: number; truncated: boolean; events: number };
export function summarizeInferenceEvents(lines: Iterable<string>, truncated = false): LocalInferenceSummary {
	const states = new Map<string, RecordState>();
	let busy = 0, deferred = 0, failed = 0, events = 0;
	for (const line of lines) {
		// Do not deserialize unrelated run event payloads.
		if (!line.includes('"type":"local_inference_lease"')) continue;
		try {
			const e = JSON.parse(line) as Record<string, unknown>;
			if (e.type !== "local_inference_lease" || typeof e.correlation_id !== "string" ||
				!(/^[a-zA-Z0-9_.:-]{1,128}$/).test(e.correlation_id) || !Number.isSafeInteger(e.attempt) || (e.attempt as number) < 1 ||
				!Number.isSafeInteger(e.sequence) || (e.sequence as number) < 1 ||
				!["acquire","renew","release"].includes(e.action as string) ||
				!["ok","busy","deferred","aborted","preconnect","failed"].includes(e.outcome as string)) continue;
			const key = `${e.correlation_id}:${e.attempt}`;
			const state = states.get(key) ?? { sequence: 0, acquired: false, released: false, pendingCheckpoint: false };
			if ((e.sequence as number) <= state.sequence) continue;
			state.sequence = e.sequence as number;
			if (e.outcome === "busy") busy++;
			else if (e.outcome === "deferred") deferred++;
			else if (e.outcome !== "ok") failed++;
			if (e.action === "acquire") {
				state.released = false;
				if (e.outcome === "ok") { state.acquired = true; state.pendingCheckpoint = false; }
			}
			if (e.action === "release" && e.outcome === "ok") {
				state.pendingCheckpoint = e.checkpointRequested === true;
				state.released = !state.pendingCheckpoint;
			}
			events++;
			states.set(key, state);
		} catch { /* partial or corrupt line: unknown, not proof of failure */ }
	}
	const values = [...states.values()];
	return { attempts: states.size, acquired: values.filter(x=>x.acquired).length,
		released: values.filter(x=>x.released).length, uncertain: values.filter(x=>!x.released).length,
		busy, deferred, failed, truncated, events };
}
/** Bounded status read. Missing/truncated telemetry remains explicitly unknown. */
export function readInferenceSummary(file: string, limit = 2 * 1024 * 1024): LocalInferenceSummary | undefined {
	try {
		const fd = openSync(file, "r");
		try {
			const size = fstatSync(fd).size;
			const start = Math.max(0, size-limit);
			const bytes = Buffer.alloc(Math.min(size,limit));
			const read = readSync(fd,bytes,0,bytes.length,start);
			const lines = bytes.subarray(0,read).toString("utf8").split("\n");
			if (start > 0) lines.shift();
			const incomplete = start > 0 || lines.some(line => line.includes('"type":"subagent.events.truncated"'));
			return summarizeInferenceEvents(lines,incomplete);
		} finally { closeSync(fd); }
	} catch { return undefined; }
}
