# Command Code external executor

The Mac Pi user agent `cmd-code` dispatches to the locally installed Command Code CLI, with its own tools and DeepSeek V4.1 Flash (`deepseek/deepseek-v4.1-flash`). It does not route through Pi's model provider or OpenCode Go. It is a generic async external CLI agent, not a native Pi worker.

Use:
```javascript
subagent({agent:"cmd-code", task:"Implement the specified change and run focused tests."})
```
For workflows: `await runs.run("implementation", {agent:"cmd-code", task:"..."})`. Use the returned run identifier/status as usual. The child gets the assembled task via stdin and returns final text only; it does not expose native Pi tool events, structured-output guarantees, or live steering. Review its changes before merging.

Installed files: `~/.pi/agent/agents/cmd-code.md`, `~/.pi/agent/settings.json` (advertised override), `~/pi-subagents/scripts/cmd-code-executor.mjs`. Restart Pi to refresh its agent catalogue.

The wrapper uses headless JSON mode, --yolo, no saved CMD session, private temporary storage and a macOS sandbox permitting writes in the canonical working directory and its own scratch directory. It fails closed if sandbox-exec is unavailable. This interim boundary is not a comprehensive security policy: reads and network are not restricted, and destructive commands inside the permitted working directory are not classified. Only dispatch authorized tasks in a narrowly scoped working directory. The future destructive-call notification approval system is separate.

Verification (2026-12-23): 18 wrapper tests passed, typecheck passed, actual discovery resolved the profile and actual Pi async bootstrap created and verified a disposable canary file, returned the exact final marker and exited zero (~19.2 s).

For future changes, use the documented reviewed-sync utility at `~/tools/reviewed-sync/README.md`: baseline snapshot, isolated worker changes, independent review/test, explicit reviewed files, exact hash-checked sync and rollback.
