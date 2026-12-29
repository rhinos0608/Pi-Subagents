import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
export const SANDBOX_PROFILE =
	'(version 1)(allow default)(deny file-write* (require-not (require-any (subpath (param "WORKSPACE")) (subpath (param "SCRATCH")) (literal "/dev/null"))))';

export const MAX_LINE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_FINAL_TEXT_BYTES = 1024 * 1024;
export const MAX_EVENTS = 1_000_000;
export const MAX_STDERR_BYTES = 64 * 1024;

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SCRATCH_PREFIX = "cmd-code-scratch-";
const SAFE_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"TZ",
	"NO_COLOR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
];
const CREDENTIAL_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASS|AUTH|COOKIE|CREDENTIAL|SESSION)/i;
const decoder = new TextDecoder("utf-8", { fatal: true });

export class CmdCodeExecutorError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "CmdCodeExecutorError";
		this.code = code;
	}
}

function assertPath(value, label) {
	if (typeof value !== "string" || !value || value.includes("\0") || !path.isAbsolute(value)) {
		throw new CmdCodeExecutorError("invalid-options", `${label} must be an absolute path.`);
	}
	return value;
}

function positiveLimit(value, fallback, label) {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value <= 0) {
		throw new CmdCodeExecutorError("invalid-options", `${label} must be a positive integer.`);
	}
	return value;
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function buildCommandCodeArgs({ model = DEFAULT_MODEL } = {}) {
	if (typeof model !== "string" || !MODEL_PATTERN.test(model)) {
		throw new CmdCodeExecutorError("invalid-options", "Model identifier is invalid.");
	}
	return [
		"-p",
		"-m",
		model,
		"--output-format",
		"json",
		"--no-session",
		"--skip-onboarding",
		"--no-auto-update",
		"--safe-mode",
		"--yolo",
	];
}

export function buildChildEnv({ scratch, env = process.env } = {}) {
	const childEnv = {};
	for (const key of SAFE_ENV_KEYS) {
		if (CREDENTIAL_KEY_PATTERN.test(key)) continue;
		const value = env?.[key];
		if (typeof value === "string") childEnv[key] = value;
	}
	if (scratch !== undefined) {
		const validated = assertPath(scratch, "Scratch directory");
		childEnv.TMPDIR = validated;
		childEnv.TMP = validated;
		childEnv.TEMP = validated;
	}
	return childEnv;
}

export function buildSandboxedLaunchConfig({
	workspace,
	scratch,
	cmdPath,
	sandboxExecPath = SANDBOX_EXEC_PATH,
	model = DEFAULT_MODEL,
	env = process.env,
} = {}) {
	assertPath(workspace, "Workspace directory");
	assertPath(scratch, "Scratch directory");
	assertPath(cmdPath, "Command Code executable");
	assertPath(sandboxExecPath, "Sandbox executable");
	return {
		command: sandboxExecPath,
		args: [
			"-D",
			`WORKSPACE=${workspace}`,
			"-D",
			`SCRATCH=${scratch}`,
			"-p",
			SANDBOX_PROFILE,
			cmdPath,
			...buildCommandCodeArgs({ model }),
		],
		cwd: workspace,
		env: buildChildEnv({ scratch, env }),
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
	};
}

export function resolveCmdExecutable({ env = process.env, fsImpl = fs } = {}) {
	const pathValue = env?.PATH;
	if (typeof pathValue !== "string" || !pathValue) {
		throw new CmdCodeExecutorError("cmd-not-found", "Command Code executable 'cmd' was not found on PATH.");
	}
	for (const entry of pathValue.split(path.delimiter)) {
		if (!entry) continue;
		const candidate = path.resolve(entry, "cmd");
		try {
			const stat = fsImpl.statSync(candidate);
			if (!stat.isFile()) continue;
			fsImpl.accessSync(candidate, fs.constants.X_OK);
			return fsImpl.realpathSync(candidate);
		} catch {
			continue;
		}
	}
	throw new CmdCodeExecutorError("cmd-not-found", "Command Code executable 'cmd' was not found on PATH.");
}

export function resolveSandboxExec({ platform = process.platform, fsImpl = fs } = {}) {
	if (platform !== "darwin") {
		throw new CmdCodeExecutorError("sandbox-unavailable", "Command Code sandbox requires macOS.");
	}
	try {
		const stat = fsImpl.statSync(SANDBOX_EXEC_PATH);
		if (!stat.isFile()) throw new Error("not a file");
		fsImpl.accessSync(SANDBOX_EXEC_PATH, fs.constants.X_OK);
	} catch {
		throw new CmdCodeExecutorError("sandbox-unavailable", "macOS sandbox-exec is unavailable.");
	}
	return SANDBOX_EXEC_PATH;
}

export function canonicalizeWorkspace(cwd, fsImpl = fs) {
	if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) {
		throw new CmdCodeExecutorError("invalid-options", "Workspace directory is invalid.");
	}
	let resolved;
	try {
		resolved = fsImpl.realpathSync(cwd);
	} catch {
		throw new CmdCodeExecutorError("invalid-options", "Workspace directory does not exist.");
	}
	let stat;
	try {
		stat = fsImpl.statSync(resolved);
	} catch {
		throw new CmdCodeExecutorError("invalid-options", "Workspace directory is unavailable.");
	}
	if (!stat.isDirectory()) {
		throw new CmdCodeExecutorError("invalid-options", "Workspace path is not a directory.");
	}
	return resolved;
}

export function createOwnedScratch({ tempRoot = os.tmpdir(), fsImpl = fs } = {}) {
	let base;
	try {
		base = fsImpl.realpathSync(tempRoot);
	} catch {
		throw new CmdCodeExecutorError("invalid-options", "Temporary directory is unavailable.");
	}
	const scratch = fsImpl.mkdtempSync(path.join(base, SCRATCH_PREFIX));
	try {
		fsImpl.chmodSync(scratch, 0o700);
		const stat = fsImpl.lstatSync(scratch);
		if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
			throw new Error("scratch directory is not private");
		}
		return fsImpl.realpathSync(scratch);
	} catch {
		try {
			fsImpl.rmSync(scratch, { recursive: true, force: true });
		} catch {}
		throw new CmdCodeExecutorError("invalid-options", "Failed to create a private scratch directory.");
	}
}

export function removeOwnedScratch(scratch, { fsImpl = fs } = {}) {
	if (typeof scratch !== "string" || !scratch) return;
	const base = path.basename(scratch);
	if (!base.startsWith(SCRATCH_PREFIX)) return;
	try {
		fsImpl.rmSync(scratch, { recursive: true, force: true });
	} catch {}
}

export function createCmdCodeParser(options = {}) {
	const maxLineBytes = positiveLimit(options.maxLineBytes, MAX_LINE_BYTES, "maxLineBytes");
	const maxTotalBytes = positiveLimit(options.maxTotalBytes, MAX_TOTAL_BYTES, "maxTotalBytes");
	const maxFinalTextBytes = positiveLimit(options.maxFinalTextBytes, MAX_FINAL_TEXT_BYTES, "maxFinalTextBytes");
	const maxEvents = positiveLimit(options.maxEvents, MAX_EVENTS, "maxEvents");
	const onEvent = options.onEvent;

	let totalBytes = 0;
	let pendingParts = [];
	let pendingBytes = 0;
	let eventCount = 0;
	let terminalResult;
	let finished = false;
	let failed;

	function fail(code, message) {
		const error = new CmdCodeExecutorError(code, message);
		failed = error;
		throw error;
	}

	function appendPending(part) {
		if (part.length === 0) return;
		if (pendingBytes + part.length > maxLineBytes) {
			fail("line-too-large", "Command Code emitted a line exceeding the size limit.");
		}
		pendingParts.push(part);
		pendingBytes += part.length;
	}

	function takePending(part) {
		const total = pendingBytes + part.length;
		if (total > maxLineBytes) {
			fail("line-too-large", "Command Code emitted a line exceeding the size limit.");
		}
		if (pendingBytes === 0) return part;
		const line = Buffer.concat([...pendingParts, part], total);
		pendingParts = [];
		pendingBytes = 0;
		return line;
	}

	function processLine(line) {
		if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
		if (line.length === 0) return;
		let text;
		try {
			text = decoder.decode(line);
		} catch {
			fail("malformed-utf8", "Command Code emitted invalid UTF-8.");
		}
		if (text.trim().length === 0) return;
		let value;
		try {
			value = JSON.parse(text);
		} catch {
			fail("malformed-json", "Command Code emitted malformed JSON.");
		}
		if (!isPlainObject(value)) {
			fail("malformed-line", "Command Code emitted a record that is not an object.");
		}
		if (terminalResult) {
			if (value.type === "result") {
				fail("duplicate-result", "Command Code emitted duplicate results.");
			}
			fail("extra-after-terminal", "Command Code emitted output after the final result.");
		}
		if (value.type === "event") {
			if (!isPlainObject(value.event)) {
				fail("invalid-event", "Command Code emitted an invalid event record.");
			}
			eventCount += 1;
			if (eventCount > maxEvents) {
				fail("too-many-events", "Command Code emitted too many events.");
			}
			if (onEvent) onEvent(value.event);
			return;
		}
		if (value.type === "result") {
			if (value.subtype !== "success" || value.stopReason !== "end_turn") {
				fail("result-not-success", "Command Code did not finish with a successful result.");
			}
			if (typeof value.finalText !== "string") {
				fail("invalid-result", "Command Code result is missing final text.");
			}
			if (value.finalText.trim().length === 0) {
				fail("empty-final-text", "Command Code returned empty final text.");
			}
			if (Buffer.byteLength(value.finalText, "utf8") > maxFinalTextBytes) {
				fail("final-text-too-large", "Command Code final text exceeds the size limit.");
			}
			if (!isPlainObject(value.usage)) {
				fail("invalid-result", "Command Code result is missing usage.");
			}
			terminalResult = { finalText: value.finalText, usage: value.usage };
			return;
		}
		if (value.type === "error") {
			fail("error-event", "Command Code reported an error.");
		}
		fail("malformed-line", "Command Code emitted an unknown record type.");
	}

	function push(chunk) {
		if (failed) throw failed;
		if (finished) throw new CmdCodeExecutorError("invalid-state", "Parser is already finalized.");
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
		totalBytes += buf.length;
		if (totalBytes > maxTotalBytes) {
			fail("total-too-large", "Command Code output exceeded the total byte limit.");
		}
		let start = 0;
		while (start < buf.length) {
			const newline = buf.indexOf(0x0a, start);
			if (newline === -1) {
				appendPending(buf.subarray(start));
				return;
			}
			const line = takePending(buf.subarray(start, newline));
			processLine(line);
			start = newline + 1;
		}
	}

	function finish() {
		if (failed) throw failed;
		if (finished) throw new CmdCodeExecutorError("invalid-state", "Parser is already finalized.");
		finished = true;
		if (pendingBytes > 0) {
			const line = Buffer.concat(pendingParts, pendingBytes);
			pendingParts = [];
			pendingBytes = 0;
			processLine(line);
		}
		if (!terminalResult) {
			fail("missing-result", "Command Code did not emit a final result.");
		}
		return { finalText: terminalResult.finalText, usage: terminalResult.usage, eventCount };
	}

	return { push, finish };
}

export function parseCmdCodeNdjson(input, options = {}) {
	const parser = createCmdCodeParser(options);
	parser.push(typeof input === "string" ? Buffer.from(input, "utf8") : input);
	return parser.finish();
}

export function executeCmdCodeLaunch({
	launch,
	prompt,
	signal,
	parserOptions,
	spawnImpl = spawn,
	onChild,
} = {}) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new CmdCodeExecutorError("aborted", "Command Code execution was cancelled."));
			return;
		}
		if (typeof prompt !== "string") {
			reject(new CmdCodeExecutorError("invalid-options", "Prompt must be a string."));
			return;
		}
		if (!launch || typeof launch.command !== "string" || !launch.command || !Array.isArray(launch.args)) {
			reject(new CmdCodeExecutorError("invalid-options", "Launch configuration is invalid."));
			return;
		}
		let parser;
		try {
			parser = createCmdCodeParser(parserOptions);
		} catch (error) {
			reject(error);
			return;
		}

		let child;
		try {
			child = spawnImpl(launch.command, launch.args, {
				cwd: launch.cwd,
				env: launch.env,
				stdio: ["pipe", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
			});
		} catch {
			reject(new CmdCodeExecutorError("spawn-failed", "Failed to start Command Code."));
			return;
		}

		let settled = false;
		let spawnError;
		let parserError;
		let aborted = false;

		const onAbort = () => {
			aborted = true;
			try {
				child.kill("SIGTERM");
			} catch {}
		};

		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			onChild?.(child);
		} catch {
			spawnError = new CmdCodeExecutorError("spawn-failed", "Failed to attach to Command Code process.");
			try {
				child.kill("SIGTERM");
			} catch {}
		}

		child.on("error", () => {
			if (!spawnError) spawnError = new CmdCodeExecutorError("spawn-failed", "Failed to start Command Code.");
		});

		child.stdout.on("data", (chunk) => {
			if (parserError || aborted) return;
			try {
				parser.push(chunk);
			} catch (error) {
				parserError = error;
				try {
					child.kill("SIGTERM");
				} catch {}
			}
		});
		child.stdout.on("error", () => {});
		child.stderr.on("data", () => {});
		child.stderr.on("error", () => {});
		child.stdin.on("error", () => {});
		try {
			child.stdin.end(prompt, "utf8");
		} catch {}

		child.on("close", (code, exitSignal) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);

			if (spawnError) {
				reject(spawnError);
				return;
			}
			if (aborted) {
				reject(new CmdCodeExecutorError("aborted", "Command Code execution was cancelled."));
				return;
			}
			if (parserError) {
				reject(parserError);
				return;
			}
			if (exitSignal || code !== 0) {
				reject(new CmdCodeExecutorError("exit-nonzero", `Command Code exited with code ${code ?? "null"}.`));
				return;
			}
			try {
				const result = parser.finish();
				resolve({
					finalText: result.finalText,
					usage: result.usage,
					eventCount: result.eventCount,
					exitCode: code,
				});
			} catch (error) {
				reject(error);
			}
		});
	});
}

export async function runCmdCodeExecutor({
	prompt,
	cwd,
	model = DEFAULT_MODEL,
	signal,
	parserOptions,
	env = process.env,
	platform = process.platform,
	tempRoot,
	onChild,
	spawnImpl = spawn,
} = {}) {
	if (typeof prompt !== "string") {
		throw new CmdCodeExecutorError("invalid-options", "Prompt must be a string.");
	}
	const workspace = canonicalizeWorkspace(cwd);
	const sandboxExecPath = resolveSandboxExec({ platform });
	const cmdPath = resolveCmdExecutable({ env });
	const scratch = createOwnedScratch({ tempRoot });
	try {
		const launch = buildSandboxedLaunchConfig({
			workspace,
			scratch,
			cmdPath,
			sandboxExecPath,
			model,
			env,
		});
		return await executeCmdCodeLaunch({
			launch,
			prompt,
			signal,
			parserOptions,
			spawnImpl,
			onChild,
		});
	} finally {
		removeOwnedScratch(scratch);
	}
}

function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainModule()) {
	let prompt = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) prompt += chunk;
	try {
		const result = await runCmdCodeExecutor({
			prompt,
			cwd: process.cwd(),
			model: process.env.CMD_CODE_MODEL ?? DEFAULT_MODEL,
		});
		process.stdout.write(result.finalText);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : "Command Code execution failed."}\n`);
		process.exitCode = 1;
	}
}
