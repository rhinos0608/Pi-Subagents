/** Operator-installed destructive gate. Shadow is optional diagnostics, never
 * a capability restriction. Strict mode is separately opt-in and mandatory. */
import { readFileSync, realpathSync, appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute, dirname } from "node:path";
type Config={mode?:"off"|"shadow"|"enforce"|"destructive-only";requireNativeChildren?:boolean;modulePath?:string;shadowLog?:string};
const defaultPath=()=>join(homedir(),".pi","destructive-gate","config.json");
function readConfig(configPath:string):Config{
	try{return JSON.parse(readFileSync(configPath,"utf8"));}
	catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return {};throw new Error("Destructive gate configuration is unreadable");}
}
export function localDestructiveGatePlan(configPath=defaultPath()):{path?:string;required:boolean}{
	const config=readConfig(configPath);
	const required=(config.mode==="enforce"||config.mode==="destructive-only")&&config.requireNativeChildren===true;
	if(!required&&config.mode!=="shadow")return {required:false};
	if(typeof config.modulePath!=="string"||!isAbsolute(config.modulePath)){
		if(required)throw new Error("Required destructive gate module is not configured");
		return {required:false};
	}
	try{return {path:realpathSync(config.modulePath),required};}catch{
		if(required)throw new Error("Required destructive gate module is unavailable");
		return {required:false};
	}
}
/** Opaque executors need a verified per-tool gate; approval of the outer
 * process isn't approval of future mutations. In shadow mode merely record
 * this missing coverage. No route is restricted by default/shadow. */
export function assertNativeGateCoverage(label:string,configPath=defaultPath()){
	const config=readConfig(configPath);
	if(config.mode==="enforce"&&config.requireNativeChildren===true){
		localDestructiveGatePlan(configPath);
		throw new Error("Destructive gate coverage unavailable for "+label+"; use a native Pi child until its tool-level adapter is verified");
	}
	if(config.mode==="shadow"||config.mode==="destructive-only"){
		const target=config.shadowLog&&isAbsolute(config.shadowLog)?config.shadowLog:join(homedir(),".pi","destructive-gate","shadow.jsonl");
		try{mkdirSync(dirname(target),{recursive:true,mode:0o700});appendFileSync(target,JSON.stringify({v:1,surface:"coverage",route:label,covered:false})+"\n",{encoding:"utf8",mode:0o600});}catch{}
	}
}
