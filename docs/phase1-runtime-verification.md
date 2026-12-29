# Phase 1 runtime consistency & review contracts

## Staged reviewer policy (Mac)
The installed Mac settings override currently asks for `read, grep, find, LSP, bash, inspect, write, intercom, web_search, fetch, browser` despite the reviewer's `acceptanceRole: read-only`. The resolved source allowlist includes **bash and write**. The existing Windows reviewer resolves the bundled inspection-only tools.

Apply only this targeted override (or remove the Mac reviewer `tools` override to inherit the current bundled list). Preserve model, fallback, prompt, thinking and skill settings and unrelated concurrent edits:

```json
{"subagents":{"agentOverrides":{"reviewer":{"tools":["read","grep","find","ls","watchdog_diff","contact_supervisor","review_shell"]}}}}
```

This is a merge patch of the relevant field, not a replacement settings file. The subsequent scoped-shell contract adds `review_shell` for approved local tests and Git inspection; arbitrary Bash, PowerShell, direct write and browser remain unavailable. Unsupported commands go to a separate test worker or supervisor. The reviewer profile is a tool capability contract, not an OS sandbox for malicious extensions.

## Runtime verification
- Native Pi-Bolt launchers on both hosts reported 1.7.0 / Pi 1.11.0. Mac launcher selects the versioned compiled binary; Windows PowerShell wrapper selects the native binary and has a Node fallback.
- The loopback-only deterministic `test/integration/phase1-runtime-probe.py` supplies synthetic tool calls to the actual launcher in an isolated agent directory. The unsafe Mac core allowlist performed both direct and shell sentinel writes; the narrowed core allowlist blocked both. Windows wrapper and binary passed the same denied-write fixture. These tests exercise the real CLI tool execution gate, not live model reasoning or the full production child-extension registration.
- `phase1-registry-probe.mts` compares all managed provider IDs and registered contexts with the exact supplied source, and makes authenticated read-only catalogue GETs against the two fixed tailnet gateways. No model is loaded. It checks homogeneous Qwen stock and Swift batches for 200K/128K/64K.
- `phase1-runtime-contract.test.ts` tests actual Git worktree isolation with two writers, fresh launch storage and no inherited parent transcript, tool allowlist, and missing/blocked/valid/stale acceptance outcomes.

## Optional independent review identity
The existing acceptance API accepts a supplied reviewed status without binding; no production caller was observed supplying reviewResult. The backward-compatible opt-in `captureAcceptanceReviewBinding(cwd, runId)` computes a bounded local digest of tracked and non-ignored untracked changes and the writer identity. A caller must capture the binding at independent review dispatch, not at acceptance result arrival, and send it alongside the result. Bound results fail closed to review-required when identity differs or cannot be captured. Legacy unbound callers retain existing behavior until migrated; this does not claim that all existing reviews are now cryptographically bound. The digest intentionally excludes ignored files and runtime/environment state; it is not an OS sandbox or proof of reviewer independence.

## Scoped reviewer shell
Reviewer launches map legacy Bash/PowerShell requests to `review_shell`; deny direct write, edit, arbitrary shell chains, unbounded external/MCP capabilities and nested fanout. Other agent roles retain their prior contract. The operator ceiling and explicit excludes remain authoritative. The dedicated tool runs Git inspection through fixed argv, no pager/external diff/textconv, disabled Git filters/fsmonitor, and scrubbed Git configuration environment. The existing watchdog diff uses the same read-only command path. Standard test entrypoints are narrow: approved npm scripts are parsed into argv for local recognized test runners, without npm's implicit pre/post hooks; pytest, cargo offline and go test offline use fixed invocations. Unsupported scripts or arguments require supervisor execution. The assigned cwd is fixed; test code itself runs with user-level filesystem access and can create artifacts or mutate source, so this is a command-scope boundary for trusted project tests, not sandboxing. No claim that Windows/native or Mac/compiled runtime policy is active until the new build is deployed for fresh sessions.
