import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	buildChildEnv,
	buildCommandCodeArgs,
	buildSandboxedLaunchConfig,
	canonicalizeWorkspace,
	createCmdCodeParser,
	createOwnedScratch,
	DEFAULT_MODEL,
	executeCmdCodeLaunch,
	parseCmdCodeNdjson,
	removeOwnedScratch,
	resolveCmdExecutable,
	resolveSandboxExec,
	SANDBOX_EXEC_PATH,
	SANDBOX_PROFILE,
} from "../../scripts/cmd-code-executor.mjs";

const tempDirs: string[] = [];
function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-cmd-code-"));
	tempDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function line(value: unknown): string {
	return JSON.stringify(value) + "\n";
}
function success(finalText: string, usage: Record<string, unknown> = { input_tokens: 1 }): string {
	return line({ type: "result", subtype: "success", stopReason: "end_turn", finalText, usage });
}
function event(value: Record<string, unknown> = { text: "tool output" }): string {
	return line({ type: "event", event: value });
}
function rejectsWithCode(fn: () => unknown, code: string): void {
	assert.throws(fn, (error: unknown) => {
		assert.equal((error as { code?: string }).code, code);
		return true;
	});
}

function fakeChildScript(dir: string): string {
	const scriptPath = path.join(dir, "fake-cmd.cjs");
	fs.writeFileSync(
		scriptPath,
		`const args = process.argv.slice(2);
const mode = args[0];
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => input += chunk);
process.stdin.on("end", () => {
	const result = (text) => JSON.stringify({ type: "result", subtype: "success", stopReason: "end_turn", finalText: text, usage: { input_tokens: 1 } }) + "\\n";
	const evt = JSON.stringify({ type: "event", event: { text: "intermediate tool output" } }) + "\\n";
	if (mode === "ok") {
		process.stdout.write(evt + result("echo:" + input));
		process.stderr.write("SECRET_STDERR_SHOULD_NOT_FORWARD\\n");
	} else if (mode === "nonzero") {
		process.stdout.write(result("ok"));
		process.stderr.write("SECRET_STDERR_SHOULD_NOT_FORWARD\\n");
		process.exitCode = 3;
	} else if (mode === "malformed") {
		process.stdout.write("{bad json}\\n");
	} else if (mode === "empty") {
	} else if (mode === "extra") {
		process.stdout.write(result("ok") + evt);
	} else if (mode === "hang") {
		process.stdout.write(evt);
		setInterval(() => {}, 1000);
	}
});
`,
		"utf8",
	);
	return scriptPath;
}

function fakeLaunch(dir: string, mode: string) {
	return {
		command: process.execPath,
		args: [fakeChildScript(dir), mode],
		cwd: dir,
		env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
	};
}

describe("Command Code NDJSON parser", () => {
	it("returns only the terminal result text and usage", () => {
		const result = parseCmdCodeNdjson(
			event({ text: "tool output should not leak" }) +
				event({ text: "more tool output" }) +
				success("final answer", { input_tokens: 5, output_tokens: 7 }),
		);
		assert.deepEqual(result, {
			finalText: "final answer",
			usage: { input_tokens: 5, output_tokens: 7 },
			eventCount: 2,
		});
	});

	it("handles chunk boundaries, CRLF, and a final line without newline", () => {
		const payload = Buffer.from(
			event() + JSON.stringify({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "héllo 🚀", usage: {} }) + "\r\n",
			"utf8",
		);
		const parser = createCmdCodeParser();
		for (let i = 0; i < payload.length; i += 1) parser.push(payload.subarray(i, i + 1));
		const result = parser.finish();
		assert.equal(result.finalText, "héllo 🚀");
		assert.equal(result.eventCount, 1);

		const withoutNewline = parseCmdCodeNdjson(event() + JSON.stringify({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "ok", usage: {} }));
		assert.equal(withoutNewline.finalText, "ok");
	});

	it("rejects malformed JSON, invalid UTF-8, and non-object records", () => {
		rejectsWithCode(() => parseCmdCodeNdjson("{bad json}\n"), "malformed-json");
		rejectsWithCode(() => parseCmdCodeNdjson(Buffer.from([0xff, 0x0a])), "malformed-utf8");
		rejectsWithCode(() => parseCmdCodeNdjson("[1,2]\n"), "malformed-line");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "unknown" })), "malformed-line");
	});

	it("rejects duplicate results, missing results, and output after the terminal result", () => {
		rejectsWithCode(() => parseCmdCodeNdjson(success("one") + success("two")), "duplicate-result");
		rejectsWithCode(() => parseCmdCodeNdjson(event() + event()), "missing-result");
		rejectsWithCode(() => parseCmdCodeNdjson(""), "missing-result");
		rejectsWithCode(() => parseCmdCodeNdjson(success("ok") + event()), "extra-after-terminal");
		rejectsWithCode(() => parseCmdCodeNdjson(success("ok") + "  \n{bad}\n"), "malformed-json");
	});

	it("rejects error records, failed subtypes, non-end-turn stops, and invalid events", () => {
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "error", error: { message: "boom" } })), "error-event");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "result", subtype: "error", stopReason: "end_turn", finalText: "x", usage: {} })), "result-not-success");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "result", subtype: "success", stopReason: "max_tokens", finalText: "x", usage: {} })), "result-not-success");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "event", event: "not-an-object" })), "invalid-event");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "event" })), "invalid-event");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "x" })), "invalid-result");
		rejectsWithCode(() => parseCmdCodeNdjson(line({ type: "result", subtype: "success", stopReason: "end_turn", finalText: "x", usage: [] })), "invalid-result");
	});

	it("rejects empty final text and bounds line, total, event, and final text sizes", () => {
		rejectsWithCode(() => parseCmdCodeNdjson(success("")), "empty-final-text");
		rejectsWithCode(() => parseCmdCodeNdjson(success("   \n\t")), "empty-final-text");
		rejectsWithCode(
			() => parseCmdCodeNdjson(success("é".repeat(4)), { maxFinalTextBytes: 7 }),
			"final-text-too-large",
		);
		rejectsWithCode(
			() => parseCmdCodeNdjson(event({ text: "x".repeat(200) }), { maxLineBytes: 100 }),
			"line-too-large",
		);
		rejectsWithCode(
			() => parseCmdCodeNdjson(event() + event() + success("ok"), { maxTotalBytes: 50 }),
			"total-too-large",
		);
		rejectsWithCode(
			() => parseCmdCodeNdjson(event() + event() + success("ok"), { maxEvents: 1 }),
			"too-many-events",
		);
	});

	it("refuses push and finish after finalization", () => {
		const parser = createCmdCodeParser();
		parser.push(success("ok"));
		parser.finish();
		rejectsWithCode(() => parser.push(event()), "invalid-state");
		rejectsWithCode(() => parser.finish(), "invalid-state");
	});
});

describe("Command Code launch config helpers", () => {
	it("owns the fixed argv and model validation", () => {
		assert.deepEqual(buildCommandCodeArgs(), [
			"-p",
			"-m",
			DEFAULT_MODEL,
			"--output-format",
			"json",
			"--no-session",
			"--skip-onboarding",
			"--no-auto-update",
			"--safe-mode",
			"--yolo",
		]);
		assert.deepEqual(buildCommandCodeArgs({ model: "deepseek/deepseek-v4.1-flash" }), buildCommandCodeArgs());
		rejectsWithCode(() => buildCommandCodeArgs({ model: "--evil" }), "invalid-options");
		rejectsWithCode(() => buildCommandCodeArgs({ model: "bad model" }), "invalid-options");
		rejectsWithCode(() => buildCommandCodeArgs({ model: "" }), "invalid-options");
	});

	it("builds the exact sandbox-exec launch with workspace, scratch, and fixed command", () => {
		const launch = buildSandboxedLaunchConfig({
			workspace: "/tmp/ws",
			scratch: "/tmp/scratch",
			cmdPath: "/opt/bin/cmd",
			env: { PATH: "/usr/bin", HOME: "/home/u", ANTHROPIC_API_KEY: "secret", GITHUB_TOKEN: "secret" },
		});
		assert.equal(
			SANDBOX_PROFILE,
			'(version 1)(allow default)(deny file-write* (require-not (require-any (subpath (param "WORKSPACE")) (subpath (param "SCRATCH")) (literal "/dev/null"))))',
		);
		assert.equal(launch.command, SANDBOX_EXEC_PATH);
		assert.deepEqual(launch.args, [
			"-D",
			"WORKSPACE=/tmp/ws",
			"-D",
			"SCRATCH=/tmp/scratch",
			"-p",
			SANDBOX_PROFILE,
			"/opt/bin/cmd",
			...buildCommandCodeArgs(),
		]);
		assert.equal(launch.cwd, "/tmp/ws");
		assert.equal(launch.shell, false);
		assert.deepEqual(launch.stdio, ["pipe", "pipe", "pipe"]);
		assert.equal(launch.env.TMPDIR, "/tmp/scratch");
		assert.equal(launch.env.TMP, "/tmp/scratch");
		assert.equal(launch.env.TEMP, "/tmp/scratch");
		assert.equal(launch.env.PATH, "/usr/bin");
		assert.equal(launch.env.HOME, "/home/u");
		assert.equal(Object.keys(launch.env).some((key) => /KEY|TOKEN|SECRET|AUTH|PASS/i.test(key)), false);
	});

	it("uses an allowlisted child environment and drops credentials and injectable options", () => {
		const env = buildChildEnv({
			scratch: "/tmp/scratch",
			env: {
				PATH: "/usr/bin",
				HOME: "/home/u",
				LANG: "en_US.UTF-8",
				ANTHROPIC_API_KEY: "secret",
				OPENAI_API_KEY: "secret",
				AWS_SECRET_ACCESS_KEY: "secret",
				CMD_CODE_SESSION_TOKEN: "secret",
				NODE_OPTIONS: "--require evil.js",
				DYLD_INSERT_LIBRARIES: "evil.dylib",
			},
		});
		assert.deepEqual(env, {
			PATH: "/usr/bin",
			HOME: "/home/u",
			LANG: "en_US.UTF-8",
			TMPDIR: "/tmp/scratch",
			TMP: "/tmp/scratch",
			TEMP: "/tmp/scratch",
		});
	});

	it("resolves only an executable command named cmd from PATH", { skip: process.platform === "win32" ? "POSIX executable mode bits only; Windows is explicitly unsupported" : false }, () => {
		const dir = tempDir();
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir);
		const cmdPath = path.join(binDir, "cmd");
		fs.writeFileSync(cmdPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		assert.equal(resolveCmdExecutable({ env: { PATH: [path.join(dir, "missing"), binDir].join(path.delimiter) } }), fs.realpathSync(cmdPath));
		rejectsWithCode(() => resolveCmdExecutable({ env: { PATH: dir } }), "cmd-not-found");
		rejectsWithCode(() => resolveCmdExecutable({ env: { PATH: "" } }), "cmd-not-found");

		const nonExecutable = path.join(dir, "noexec");
		fs.mkdirSync(nonExecutable);
		fs.writeFileSync(path.join(nonExecutable, "cmd"), "#!/bin/sh\n", { mode: 0o644 });
		rejectsWithCode(() => resolveCmdExecutable({ env: { PATH: nonExecutable } }), "cmd-not-found");

		const dirNamedCmd = path.join(dir, "dircmd");
		fs.mkdirSync(path.join(dirNamedCmd, "cmd"), { recursive: true });
		rejectsWithCode(() => resolveCmdExecutable({ env: { PATH: dirNamedCmd } }), "cmd-not-found");
	});

	it("fails closed when sandbox-exec is unsupported or unavailable", () => {
		rejectsWithCode(() => resolveSandboxExec({ platform: "linux" }), "sandbox-unavailable");
		rejectsWithCode(() => resolveSandboxExec({ platform: "win32" }), "sandbox-unavailable");
		rejectsWithCode(
			() => resolveSandboxExec({ platform: "darwin", fsImpl: { statSync: () => { throw new Error("missing"); } } as never }),
			"sandbox-unavailable",
		);
		rejectsWithCode(
			() => resolveSandboxExec({ platform: "darwin", fsImpl: { statSync: () => ({ isFile: () => false }) } as never }),
			"sandbox-unavailable",
		);
		rejectsWithCode(
			() => resolveSandboxExec({ platform: "darwin", fsImpl: { statSync: () => ({ isFile: () => true }), accessSync: () => { throw new Error("denied"); } } as never }),
			"sandbox-unavailable",
		);
		assert.equal(
			resolveSandboxExec({ platform: "darwin", fsImpl: { statSync: () => ({ isFile: () => true }), accessSync: () => {} } as never }),
			SANDBOX_EXEC_PATH,
		);
	});

	it("canonicalizes the workspace and creates a private removable scratch directory", { skip: process.platform === "win32" ? "POSIX scratch permissions only; Windows is explicitly unsupported" : false }, () => {
		const dir = tempDir();
		const workspace = path.join(dir, "workspace");
		fs.mkdirSync(workspace);
		const link = path.join(dir, "workspace-link");
		fs.symlinkSync(workspace, link);
		assert.equal(canonicalizeWorkspace(link), fs.realpathSync(workspace));

		const file = path.join(dir, "file.txt");
		fs.writeFileSync(file, "x");
		rejectsWithCode(() => canonicalizeWorkspace(file), "invalid-options");
		rejectsWithCode(() => canonicalizeWorkspace(path.join(dir, "missing")), "invalid-options");

		const scratch = createOwnedScratch({ tempRoot: dir });
		assert.equal(path.dirname(scratch), fs.realpathSync(dir));
		assert.equal(path.basename(scratch).startsWith("cmd-code-scratch-"), true);
		assert.equal(fs.lstatSync(scratch).mode & 0o077, 0);
		removeOwnedScratch(scratch);
		assert.equal(fs.existsSync(scratch), false);

		const unrelated = path.join(dir, "keep");
		fs.mkdirSync(unrelated);
		removeOwnedScratch(unrelated);
		assert.equal(fs.existsSync(unrelated), true);
	});
});

describe("Command Code child execution with a fake child", () => {
	it("pipes the prompt via stdin and returns only final text", async () => {
		const dir = tempDir();
		const prompt = `review $(touch ${path.join(dir, "pwned")}); echo nope`;
		const result = await executeCmdCodeLaunch({ launch: fakeLaunch(dir, "ok"), prompt });
		assert.equal(result.finalText, `echo:${prompt}`);
		assert.deepEqual(result.usage, { input_tokens: 1 });
		assert.equal(result.eventCount, 1);
		assert.equal(result.exitCode, 0);
		assert.equal(fs.existsSync(path.join(dir, "pwned")), false);
		assert.equal(JSON.stringify(result).includes("SECRET_STDERR"), false);
	});

	it("rejects malformed output, missing results, and extra output after the result", async () => {
		const dir = tempDir();
		await assert.rejects(executeCmdCodeLaunch({ launch: fakeLaunch(dir, "malformed"), prompt: "x" }), (error: { code?: string }) => error.code === "malformed-json");
		await assert.rejects(executeCmdCodeLaunch({ launch: fakeLaunch(dir, "empty"), prompt: "x" }), (error: { code?: string }) => error.code === "missing-result");
		await assert.rejects(executeCmdCodeLaunch({ launch: fakeLaunch(dir, "extra"), prompt: "x" }), (error: { code?: string }) => error.code === "extra-after-terminal");
	});

	it("rejects nonzero exits without forwarding stderr", async () => {
		const dir = tempDir();
		await assert.rejects(executeCmdCodeLaunch({ launch: fakeLaunch(dir, "nonzero"), prompt: "x" }), (error: { code?: string; message?: string }) => {
			assert.equal(error.code, "exit-nonzero");
			assert.equal(error.message?.includes("SECRET_STDERR"), false);
			return true;
		});
	});

	it("rejects spawn failures", async () => {
		const dir = tempDir();
		await assert.rejects(
			executeCmdCodeLaunch({
				launch: { command: path.join(dir, "does-not-exist"), args: [], cwd: dir, env: {} },
				prompt: "x",
			}),
			(error: { code?: string }) => error.code === "spawn-failed",
		);
	});

	it("cancels the child process when aborted", async () => {
		const dir = tempDir();
		const controller = new AbortController();
		let killed = false;
		const promise = executeCmdCodeLaunch({
			launch: fakeLaunch(dir, "hang"),
			prompt: "x",
			signal: controller.signal,
			onChild: (child: { pid?: number; kill: (signal: string) => boolean; once: (event: string, cb: () => void) => void }) => {
				assert.equal(typeof child.pid, "number");
				const originalKill = child.kill.bind(child);
				child.kill = (signal: string) => {
					killed = true;
					return originalKill(signal);
				};
				setTimeout(() => controller.abort(), 20);
			},
		});
		await assert.rejects(promise, (error: { code?: string }) => error.code === "aborted");
		assert.equal(killed, true);
	});
});
