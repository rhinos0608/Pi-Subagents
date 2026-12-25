/** Local lease metadata and diagnostic events. No prompts, paths, lease UUIDs or provider credentials. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

export type WorkloadClass = 0 | 1 | 2 | 3;
export type InferenceLeaseMetadata = { correlation_id: string; attempt: number; workload_class: WorkloadClass };
export type LocalInferenceEvent = {
	type: "local_inference_lease"; correlation_id: string; attempt: number; workload_class: WorkloadClass;
	sequence: number; action: "acquire" | "renew" | "release"; outcome: "ok" | "busy" | "deferred" | "aborted" | "preconnect" | "failed";
	host?: "pc" | "m1"; profile?: string; durationMs: number; checkpointRequested?: true;
};
export interface LocalInferenceObservation {
	metadata: InferenceLeaseMetadata;
	observe?: (event: LocalInferenceEvent) => void;
}
const workload = new AsyncLocalStorage<WorkloadClass>();
export const WORKLOAD_ENV = "PI_LOCAL_WORKLOAD_CLASS";
export function declaredWorkloadClass(env: NodeJS.ProcessEnv, otherwise: WorkloadClass): WorkloadClass {
	// Sleep passes this existing guard into the actual no-session Pi CLI, not
	// merely into the scheduler's racy idle precheck.
	if (env.SLEEP_LLM_INVOKED === "1") return 2;
	switch (env[WORKLOAD_ENV]) {
		case "0": return 0;
		case "1": return 1;
		case "2": return 2;
		case "3": return 3;
		default: return otherwise;
	}
}
export function withLeaseWorkload<T>(priority: WorkloadClass, launch: () => T): T {
	return workload.run(priority, launch);
}
export function inheritedWorkloadClass(): WorkloadClass | undefined { return workload.getStore(); }
export function foregroundWorkloadClass(env: NodeJS.ProcessEnv = process.env): WorkloadClass {
	return inheritedWorkloadClass() ?? declaredWorkloadClass(env, 0);
}
export function detachedWorkloadClass(env: NodeJS.ProcessEnv = process.env): WorkloadClass {
	return inheritedWorkloadClass() ?? declaredWorkloadClass(env, 2);
}
export function newInferenceEpoch(): string { return randomUUID(); }
export function makeInferenceObservation(input: { runId?: string; childIndex?: number; epoch?: string; attempt?: number; workloadClass: WorkloadClass; observe?: LocalInferenceObservation["observe"] }): LocalInferenceObservation {
	// Domain-separated and never equal to the gateway's lease UUID. Stable
	// across retries for a given run/step; the attempt counter disambiguates.
	const seed = input.runId ? [input.runId, input.childIndex ?? 0, input.epoch ?? ""] : [randomUUID()];
	const correlation_id = createHash("sha256").update("pi-local-inference-v1\0").update(JSON.stringify(seed)).digest("hex");
	return {
		metadata: { correlation_id, attempt: Number.isSafeInteger(input.attempt) && input.attempt! > 0 ? input.attempt! : 1, workload_class: input.workloadClass },
		...(input.observe ? { observe: input.observe } : {}),
	};
}
