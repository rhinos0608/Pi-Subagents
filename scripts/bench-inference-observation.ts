/** Mocked RPC microbenchmark only; no model or gateway connection. */
import { LocalModelLease } from "../src/runs/shared/local-model-lease.ts";
import { makeInferenceObservation } from "../src/runs/shared/inference-observation.ts";
const model={provider:"qwen4",id:"qwen4-128k"};
const rpc=async()=>{};
async function trial(annotated:boolean,iterations:number){
	let events=0;
	const metadata=annotated?makeInferenceObservation({workloadClass:0,observe:()=>{events++;}}):undefined;
	const lease=new LocalModelLease(rpc,"main",100,1,metadata);
	const start=performance.now();
	for(let i=0;i<iterations;i++){await lease.ensure(model);await lease.release();}
	await lease.close();
	return {elapsedMs:performance.now()-start,events};
}
const rounds=7, iterations=2000, results={legacy:[] as number[],annotated:[] as number[]};
(async()=>{await trial(false,300);await trial(true,300);
for(let i=0;i<rounds;i++){for(const annotated of i%2?[true,false]:[false,true]){
	const r=await trial(annotated,iterations);results[annotated?"annotated":"legacy"].push(r.elapsedMs);
}}
const median=(v:number[])=>v.slice().sort((a,b)=>a-b)[Math.floor(v.length/2)]!;
const legacyMs=median(results.legacy), annotatedMs=median(results.annotated);
console.log(JSON.stringify({iterations,rounds,legacyMs,annotatedMs,extraMicrosecondsPerCycle:(annotatedMs-legacyMs)*1000/iterations,notes:"Mock RPC acquire/release and in-memory observer only, excludes filesystem/network/GPU."}));
})();
