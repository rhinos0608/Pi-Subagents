# Local inference correlation and workload intent

The Pi lease client supplies an opaque, run-step/attempt correlation ID and an
optional workload class to operator-owned gateways. Existing callers that omit
metadata preserve the old payload and behavior. A model attempt keeps its
correlation and attempt number through renew, busy retry, suspension and release.
A restarted/revived dispatch gets a fresh epoch. The lease UUID, credentials,
prompts, raw reasoning, tools' input/output, and provider secrets are not copied
into these diagnostic events.

Workload classes: 0 interactive, 1 delegated, 2 background, 3 experimental.
A managed parent's awaited child inherits its effective class through its
existing local handoff and scoped launch context, including native async runners.
Detached work defaults to 2. Pi Sleep's existing SLEEP_LLM_INVOKED flag declares
class 2 on the actual top-level Pi lease. Operator launchers can set
PI_LOCAL_WORKLOAD_CLASS explicitly (0–3). Gateway policy is independent:
shadow/off keeps legacy admission order; only a separately validated on/canary
enables guarded priority. No active inference is preempted. When priority-on
explicitly returns HTTP 409 with error.code=background_deferred for class 2/3,
the client cancels that SID immediately and refuses reacquisition within the
same session; a new scheduled pass can try again. Other 409 responses remain
normal bounded busy retries.

The async run status summarizes observed RPC admission/release counts and
indicates uncertain or truncated events, rather than treating absent evidence
as zero. A local-only offline report can correlate existing logs:

    node --experimental-strip-types scripts/reconcile-inference-metrics.ts <run/events.jsonl> <gateway-lifecycle.jsonl> [other-gateway-log.jsonl ...]

If a bounded sibling status.json is available, only selected step outcomes,
acceptance/reviewer state and tool count/wall duration are attached to the matching
run and step. Gateway telemetry is opt-in and may be rotated; partial or absent
counters are null rather than invented. Never infer avoided prefill from checkpoint
bytes, add wall clocks across hosts, or equate a cache restore with provider-cache
tokens. Tool failure classifications beyond the available structural status
are unreported; no attempt is made to infer them from raw command output.

The report reads existing local files, writes no extra transcripts and makes no
network requests. Restrict inputs to authorized files; any transfer between
devices should remain local and use only this allowlisted report when practical.

Mock fixture: node --experimental-strip-types scripts/bench-inference-observation.ts
measures metadata/event overhead without network, model, filesystem collection or
GPU. It is not a real inference benchmark.
