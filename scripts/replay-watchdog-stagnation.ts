/**
 * Read-only local session replay. Prints only aggregate counts and duration.
 * The labelled unit fixtures remain the correctness gate; unlabelled real sessions
 * cannot establish either precision or recall.
 */
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";
import { StagnationObserver } from "../src/watchdog/stagnation.ts";

const FILE_LIMIT = 8;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_LINE_CHARS = 256 * 1024;
const MAX_LINES = 10_000;
type Row = Record<string, unknown>;
function row(value: unknown): Row | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function newest(root: string): Array<string> {
	const candidates: Array<{ file: string; modified: number }> = [];
	function visit(dir: string, depth: number): void {
		if (depth > 2) return;
		for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, child.name);
			if (child.isDirectory()) visit(file, depth + 1);
			else if (child.isFile() && child.name.endsWith(".jsonl")) {
				try {
					const stat = fs.statSync(file);
					if (stat.size <= MAX_FILE_BYTES) candidates.push({ file, modified: stat.mtimeMs });
				} catch { /* concurrent removal */ }
			}
		}
	}
	visit(root, 0);
	return candidates.sort((a, b) => b.modified - a.modified).slice(0, FILE_LIMIT).map(x => x.file);
}

async function main(): Promise<void> {
	const root = process.argv[2];
	if (!root) {
		console.error("Usage: node --experimental-strip-types scripts/replay-watchdog-stagnation.ts <local-session-directory>");
		process.exitCode = 1;
		return;
	}
	const start = performance.now();
	const files = newest(root);
	const counts = { files: 0, lines: 0, matchedToolResults: 0, observations: 0, candidates: 0, readSearch: 0, testFailure: 0, zeroStepDispatch: 0, invalidOrOversize: 0 };
	for (const file of files) {
		const observer = new StagnationObserver();
		const calls = new Map<string, unknown>();
		let previous: string | undefined;
		let lines = 0;
		counts.files++;
		const input = fs.createReadStream(file, { encoding: "utf8" });
		const reader = createInterface({ input, crlfDelay: Infinity });
		try {
			for await (const line of reader) {
				if (++lines > MAX_LINES) break;
				counts.lines++;
				if (line.length > MAX_LINE_CHARS) { observer.resetEvidence(); calls.clear(); counts.invalidOrOversize++; continue; }
				let entry: Row | undefined;
				try { entry = row(JSON.parse(line)); } catch { observer.resetEvidence(); calls.clear(); counts.invalidOrOversize++; continue; }
				if (!entry) continue;
				if (entry.parentId && previous && entry.parentId !== previous) { observer.reset(); calls.clear(); }
				previous = typeof entry.id === "string" ? entry.id : previous;
				if (entry.type === "compaction") { observer.resetEvidence(); calls.clear(); continue; }
				const message = row(entry.message);
				if (!message) continue;
				if (message.role === "user") { observer.reset(); calls.clear(); continue; }
				if (message.role === "assistant" && Array.isArray(message.content)) {
					for (const item of message.content) {
						const block = row(item);
						if (block?.type === "toolCall" && typeof block.id === "string" && block.id.length <= 512) {
							calls.set(block.id, block.arguments ?? block.input);
							while (calls.size > 128) calls.delete(calls.keys().next().value!);
						}
					}
				}
				if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
				const args = calls.get(message.toolCallId);
				calls.delete(message.toolCallId);
				if (!args) { observer.resetEvidence(); continue; }
				counts.matchedToolResults++;
				const before = observer.snapshot().observations;
				const kind = observer.observe({ ...message, input: args });
				counts.observations += observer.snapshot().observations - before;
				if (!kind) continue;
				counts.candidates++;
				if (kind === "read/search") counts.readSearch++;
				else if (kind === "test failure") counts.testFailure++;
				else counts.zeroStepDispatch++;
			}
		} finally { reader.close(); input.destroy(); calls.clear(); }
	}
	console.log(JSON.stringify({ ...counts, milliseconds: Number((performance.now() - start).toFixed(2)),
		interpretation: "Unlabelled replay; not a precision/recall estimate." }));
}
void main().catch(() => { console.error("Local replay could not complete."); process.exitCode = 1; });
