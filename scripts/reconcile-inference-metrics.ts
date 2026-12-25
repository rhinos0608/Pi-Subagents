/** Usage: node --experimental-strip-types scripts/reconcile-inference-metrics.ts pi-events.jsonl gateway-lifecycle.jsonl [gateway-other.jsonl ...] */
import { readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { reconcileInferenceRecords, attachRunOutcomes } from "../src/runs/shared/inference-reconcile.ts";
const [pi, ...gateways] = process.argv.slice(2);
if(!pi||!gateways.length){console.error("Supply existing Pi events JSONL and one or more gateway lifecycle JSONL files.");process.exitCode=2;}
else {
	try {
		const read=(path:string)=>{if(statSync(path).size>64*1024*1024)throw Error("Input exceeds 64 MiB; select a bounded local log.");return readFileSync(path,"utf8").split("\n");};
		const joined=reconcileInferenceRecords(read(pi),gateways.flatMap(read));
		const statusFile=join(dirname(pi),"status.json");
		const status=existsSync(statusFile)&&statSync(statusFile).size<=8*1024*1024?JSON.parse(readFileSync(statusFile,"utf8")):undefined;
		const report=attachRunOutcomes(joined,status);
		console.log(JSON.stringify({schema:1,attempts:report.filter(r=>r.piEvents>0),unmatchedGatewayAttempts:report.filter(r=>r.piEvents===0).length,notes:["Durations use same-host monotonic measurements; no cross-device clock subtraction.","Null means unavailable or partial. Checkpoint bytes are not avoided tokens.","Events may be rotated or truncated. Observed pairs do not guarantee complete run coverage."]},null,2));
	} catch {console.error("Could not read bounded input logs.");process.exitCode=1;}
}
