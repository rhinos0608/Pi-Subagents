// Read-only, local gateway catalogue and managed model parity; credentials never emitted.
// Usage: node --experimental-strip-types phase1-registry-probe.mts <model-source.ts>
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const source = process.argv[2];
if (!source) throw new Error("Pass the exact local-model-lease.ts source used by the current launcher.");
const { managedModel, planLocalProfiles } = await import(pathToFileURL(resolve(source)).href);
const h = homedir();
const config = JSON.parse(readFileSync(join(h,".pi","agent","models.json"),"utf-8").replace(/^\uFEFF/,""));
const rootToken = readFileSync(join(h,".pi","qwen4-shared","token"),"utf-8").trim();
const problems: string[]=[];
const hosts = {
	pc:{url:"http://100.80.194.29:18090",token:rootToken},
	mac:{url:"http://100.84.208.45:18091",token:createHmac("sha256",rootToken).update("qwen4-m1-gateway-v1").digest("hex")},
};
async function get(host: keyof typeof hosts, pathname:string) {
	const r=await fetch(hosts[host].url+pathname,{headers:{Authorization:"Bearer "+hosts[host].token},signal:AbortSignal.timeout(6000)});
	if(!r.ok) throw new Error(host+" catalogue "+r.status);
	return await r.json() as any;
}
let catalogue: Record<string,Set<string>>={};
for(const host of ["pc","mac"] as const){
	try {
		const r=await get(host,"/v1/models");
		catalogue[host]=new Set(r.data.map((x:any)=>x.id));
		console.log(host, "model count",catalogue[host].size);
	} catch(e) {
		problems.push(host+" live catalogue unavailable ("+(e as Error).name+")");
	}
}
for(const provider of ["qwen4","qwen4-m1","muse-local","neutrino-local"]){
	const list=config.providers[provider]?.models??[];
	for(const m of list){
		const resolved=managedModel({provider,id:m.id});
		if(!resolved) problems.push(provider+"/"+m.id+" not managed");
		else if(resolved.contextWindow!==undefined && resolved.contextWindow!==m.contextWindow) problems.push(provider+"/"+m.id+" context mismatch");
		const host=provider==="qwen4-m1"?"mac":"pc";
		if(catalogue[host] && !catalogue[host].has(m.id)) problems.push(provider+"/"+m.id+" absent from gateway");
	}
	console.log(provider,"registered",list.length,"managed",list.filter((m:any)=>managedModel({provider,id:m.id})).length);
}
for(const [variant,expected] of [["qwen4",["qwen4-subagent-256k","qwen4-subagents-200k","qwen4-subagents-128k","qwen4-subagents-64k"]],["qwen4-swift",["qwen4-swift","qwen4-swift-subagents-200k","qwen4-swift-subagents-128k","qwen4-swift-subagents-64k"]]] as const){
	const model=managedModel({provider:"qwen4",id:variant});
	const registry=config.providers.qwen4.models.map((m:any)=>"qwen4/"+m.id);
	for(let n=1;n<=4;n++){
		const slots=[...planLocalProfiles(Array.from({length:n},(_,i)=>({key:String(i),params:{}})),()=>({...model,parallelAvailable:true,availableProfiles:registry}),4).values()] as Array<{id:string}>;
		console.log(variant,n,slots.map(x=>x.id));
		// Single requests may remain on alias; multi-child batches are exact.
		if(n>1 && slots.some(x=>x.id!==expected[n-1])) problems.push(variant+" batch "+n+" resolution mismatch");
	}
}
console.log("Problems",problems);
if(problems.length) process.exitCode=1;
