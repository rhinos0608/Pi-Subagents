# Headless Pi cancellation and GPU lease release

Observed 2026-12-24 AEDT: a cancelled headless Qwen review exited immediately on SIGINT while the gateway still held one idle lease and its model. TTL eventually released it. Native Pi 1.11.0 (Mac) and 1.10.0 (Windows) print/JSON and RPC modes install SIGTERM/SIGHUP graceful handlers, but omitted SIGINT. The normal session_shutdown hook was skipped. This is not a zombie Pi process or a lease ownership-transfer bug.

Fix: `scripts/fix-headless-sigint.mjs` patches only the exact native print/RPC signal registration and exit-code mapping in the installed unbundled modules and corresponding bundled CLI, adding SIGINT with status 130. It preserves the actual native runtime disposal, extensions, skills, tools, destructive-only gate, credentials, and TUI signal behavior. Dry-run by default; exact shape preflight, source SHA-256 backups, atomic per-file replacement, idempotent. No generic extension signal handler is installed. Caller cancellation should use normal Ctrl-C/SIGINT or native graceful termination; forced process death/network partition still relies on gateway bounded expiry. No force-unload of another owner's lease.

Mac:
```sh
cd ~/pi-subagents
node scripts/fix-headless-sigint.mjs /opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent
node scripts/fix-headless-sigint.mjs /opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent --apply
```
Windows PowerShell (managed Pi install):
```powershell
cd C:\Users\Admin\pi-subagents
$ir=Join-Path $HOME '.pi/agent/install'
$v=(Get-Content (Join-Path $ir 'current-version') -Raw).Trim()
$p=Join-Path $ir "releases/$v/node_modules/@earendil-works/pi-coding-agent"
$node=Join-Path $env:LOCALAPPDATA 'pi-node/current/node.exe'
& $node scripts/fix-headless-sigint.mjs $p
& $node scripts/fix-headless-sigint.mjs $p --apply
```
After a Pi upgrade, verify the new native handlers first; use the dry-run only if they still omit SIGINT and apply only when the expected shape matches. Native upstream fix supersedes this local patch. Existing running Pi sessions need restart to load patched bundle.

Verification: exact script SHA-256 046528e1c3578b688df46e6cf9c57349b95639bc2dd7e7d96a7ed24429e458ea on both machines; native print runtime mock on Mac real OS SIGINT waited for async dispose, exit130; Windows native print handler emitted SIGINT fixture waited for dispose, exit130. Actual Mac standard Pi JSON session active Qwen64K, worker8872, own PID62879: before 1 lease/1 active, send SIGINT, exit130, gateway 0 leases/0 active/no worker in 2.81s. Windows OS console-signal delivery and real GPU cancel not exercised; same patched mode logic verified. No unrelated processes were stopped.
