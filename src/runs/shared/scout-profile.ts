/** A fresh, unpinned scout can share a large stock Qwen serial engine.
 * Leave explicit requests, workflow assignments and recovery models intact. */
export function scoutProfile(
 agent: { name: string; model?: string | undefined },
 params: { model?: unknown; action?: unknown; modelOrigin?: unknown; workflowScript?: unknown },
 parent: { provider: string; id: string } | undefined,
 available: readonly { fullId: string; contextWindow?: number | undefined }[],
) {
 if (agent.name !== "scout" || agent.model !== "qwen4/qwen4-subagent-256k" ||
     params.model !== undefined || params.action !== undefined || params.modelOrigin !== undefined ||
     params.workflowScript !== undefined || parent?.provider !== "qwen4" || parent.id !== "qwen4-192k") return agent.model;
 const target = "qwen4/" + parent.id;
 return available.some(m => m.fullId === target && (m.contextWindow ?? 0) >= 196608) ? target : agent.model;
}
