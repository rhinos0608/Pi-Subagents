/** Offline join for Pi and both gateway's existing JSONL files. No prompt, token,
 * provider credential, raw session ID or tool payload is copied into this report. */
type Row = Record<string, unknown>;
function safeId(v: unknown): v is string { return typeof v === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(v); }
function positive(v: unknown): v is number { return typeof v === "number" && Number.isSafeInteger(v) && v >= 1; }
function nonnegative(v: unknown): v is number { return typeof v === "number" && Number.isFinite(v) && v >= 0; }
function safeText(v: unknown): string | undefined { return safeId(v) ? v : undefined; }
function key(row: Row): string | undefined {
	return safeId(row.correlation_id) && positive(row.attempt) ? row.correlation_id + ":" + row.attempt : undefined;
}
function rows(lines: Iterable<string>, marker: string): Row[] {
	const out: Row[] = [];
	for(const line of lines) {
		if(!line.includes(marker)) continue;
		try { const x=JSON.parse(line); if(x && typeof x === "object" && !Array.isArray(x)) out.push(x as Row); } catch {}
	}
	return out;
}
const counters = ["prompt_tokens","generated_tokens","provider_cached_tokens","uncached_prompt_tokens"] as const;
type Counter = typeof counters[number];
type Metrics = Record<Counter, { value: number; observed: number }>;
function newMetrics(): Metrics {
	return { prompt_tokens:{value:0,observed:0},generated_tokens:{value:0,observed:0},provider_cached_tokens:{value:0,observed:0},uncached_prompt_tokens:{value:0,observed:0} };
}
export function reconcileInferenceRecords(piLines: Iterable<string>, gatewayLines: Iterable<string>) {
	const pi = rows(piLines, '"local_inference_lease"');
	const gate = rows(gatewayLines,'"correlation_id"');
	const byKey = new Map<string,{ pi: Row[]; gateway: Row[] }>();
	for(const [kind, records] of [["pi",pi],["gateway",gate]] as const) {
		for(const r of records) {
			const k=key(r);
			if(!k || (kind === "pi" ? r.type!=="local_inference_lease" : r.schema!==1)) continue;
			let group=byKey.get(k);
			if(!group) byKey.set(k, group={pi:[],gateway:[]});
			group[kind].push(r);
		}
	}
	return [...byKey.entries()].map(([k, group])=>{
		const seenPi=new Set<number>();
		const seenGateway=new Set<string>();
		const seenRequests=new Set<string>();
		const costs=newMetrics();
		let requests=0, completed=0, admitted=0, checkpoints=0, restores=0, grants=0;
		let leaseWaitMs=0, knownLeaseWaits=0, inferenceWaitMs=0, knownInferenceWaits=0, coldLoadMs=0, knownColdLoads=0;
		let inferenceDurationMs=0, knownInferenceDurations=0;
		let observedCheckpointTime=0, knownCheckpointTimes=0, observedCheckpointBytes=0, knownCheckpointSizes=0;
		const backends=new Set<string>(), builds=new Set<string>(), profiles=new Set<string>();
		const pc=group.pi.filter(r=>positive(r.sequence) && !seenPi.has(r.sequence) && (seenPi.add(r.sequence),true));
		for(const r of group.gateway) {
			// Durable IDs distinguish events across gateway restarts. Missing IDs
			// cannot be relied on for totals and are deliberately excluded.
			if(!safeId(r.boot_id)||!(safeId(r.event_id)||positive(r.event_id)))continue;
			const eventId=String(r.backend??"") + ":" + r.boot_id + ":" + r.event_id;
			if(seenGateway.has(eventId))continue;
			seenGateway.add(eventId);
			const backend=safeText(r.backend), build=safeText(r.engine_build), profile=safeText(r.model);
			if(backend)backends.add(backend);if(build)builds.add(build);if(profile)profiles.add(profile);
			if(r.event==="lease_granted") {
				grants++; if(nonnegative(r.wait_ms)){leaseWaitMs+=r.wait_ms;knownLeaseWaits++;}
				if(nonnegative(r.cold_load_ms)){coldLoadMs+=r.cold_load_ms;knownColdLoads++;}
			}
			if(r.event==="inference_admitted") { admitted++; if(nonnegative(r.wait_ms)){inferenceWaitMs+=r.wait_ms;knownInferenceWaits++;} }
			if(r.event==="checkpoint_save" || r.event==="checkpoint_restore") {
				if(r.event==="checkpoint_save")checkpoints++;else restores++;
				if(nonnegative(r.elapsed_ms)){observedCheckpointTime+=r.elapsed_ms;knownCheckpointTimes++;}
				if(nonnegative(r.bytes)){observedCheckpointBytes+=r.bytes;knownCheckpointSizes++;}
			}
			if(r.event==="inference_complete") {
				if(!(safeId(r.lease_epoch)||positive(r.lease_epoch))||!positive(r.request_seq))continue;
				const requestKey=String(backend??"")+":"+r.boot_id+":"+r.lease_epoch+":"+r.request_seq;
				if(seenRequests.has(requestKey))continue;
				seenRequests.add(requestKey);
				requests++; if(r.complete===true)completed++;
				if(nonnegative(r.duration_ms)){inferenceDurationMs+=r.duration_ms;knownInferenceDurations++;}
				for(const c of counters){const v=r[c];if(nonnegative(v)){costs[c].value+=v;costs[c].observed++;}}
			}
		}
		const resultCounters=Object.fromEntries(counters.map(c=>[c,{total: costs[c].observed===requests && requests>0 ? costs[c].value : null, observedTotal: costs[c].observed ? costs[c].value : null, observedRequests: costs[c].observed}])) as Record<Counter,{total:number|null;observedTotal:number|null;observedRequests:number}>;
		const final=pc.sort((a,b)=>(a.sequence as number)-(b.sequence as number)).at(-1);
		return {
			correlation_id:k.slice(0,k.lastIndexOf(":")),attempt:Number(k.slice(k.lastIndexOf(":")+1)),
			runId:pc.map(r=>safeText(r.subagentRunId)).find(Boolean)??null,
			parentRunId:pc.map(r=>safeText(r.parentRunId)).find(Boolean)??null,
			stepIndex:pc.map(r=>r.subagentStepIndex).find(nonnegative)??null,
			piEvents:pc.length,gatewayEvents:seenGateway.size,
			reconciliation:!pc.length?"missing_pi":!seenGateway.size?"missing_gateway":admitted!==requests?"partial_requests":"observed",
			lastPiOutcome:final?{action:safeText(final.action)??null,outcome:safeText(final.outcome)??null,checkpointRequested:final.checkpointRequested===true}:null,
			backends:[...backends],profiles:[...profiles],engineBuilds:[...builds],
			grants,leaseWaitMs:grants>0&&knownLeaseWaits===grants?leaseWaitMs:null,coldLoadMs:grants>0&&knownColdLoads===grants?coldLoadMs:null,
			requests,admitted,completed,inferenceWaitMs:admitted>0&&knownInferenceWaits===admitted?inferenceWaitMs:null,
			inferenceDurationMs:requests>0&&knownInferenceDurations===requests?inferenceDurationMs:null,
			checkpoints,restores,checkpointElapsedMs:checkpoints+restores>0&&knownCheckpointTimes===checkpoints+restores?observedCheckpointTime:null,
			checkpointBytes:checkpoints+restores>0&&knownCheckpointSizes===checkpoints+restores?observedCheckpointBytes:null,
			tokenCounters:resultCounters,
		};
	});
}

/** Only attach current durable step outcome to matching run/step, not an
 * attempt from an earlier resume epoch mistaken for the latest attempt. */
export function attachRunOutcomes(report: ReturnType<typeof reconcileInferenceRecords>, status: unknown) {
	const s=status && typeof status==="object" && !Array.isArray(status) ? status as Row : {};
	const steps=Array.isArray(s.steps)?s.steps:[];
	return report.map(r=>{
		const matches=r.runId===s.runId && r.stepIndex!==null && Number.isSafeInteger(r.stepIndex);
		const step=matches ? steps[r.stepIndex as number] as Row|undefined : undefined;
		const review=step?.review as Row|undefined, acceptance=step?.acceptance as Row|undefined;
		const code=step?.exitCode;
		const terminal=step?.status;
		const matchingAttempts=report.filter(a=>a.runId===r.runId&&a.stepIndex===r.stepIndex&&a.attempt===r.attempt);
		const modelAttempt=matchingAttempts.length===1&&Array.isArray(step?.modelAttempts)?step.modelAttempts[r.attempt-1] as Row|undefined:undefined;
		return {...r,stepOutcome:step?{
			status:safeText(terminal)??null,
			exitCode:typeof code==="number"&&Number.isSafeInteger(code)?code:null,
			toolCount:nonnegative(step.toolCount)?step.toolCount:null,
			wallDurationMs:nonnegative(step.durationMs)?step.durationMs:null,
			timedOut:typeof step.timedOut==="boolean"?step.timedOut:null,
			acceptance:safeText(acceptance?.status)??null,
			verifier:safeText(review?.status)??null,
			modelAttemptSucceeded:typeof modelAttempt?.success==="boolean"?modelAttempt.success:null,
		}:null};
	});
}
