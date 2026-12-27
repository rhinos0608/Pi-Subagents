import assert from "node:assert/strict";
import { describe,it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readScopedSmartReadOperatorConfig,SCOPE_ENABLE_ENV,SCOPE_ENTRY_ENV } from "../../src/runs/shared/scoped-smartread-operator.ts";
import { planScopedDependencyProfile } from "../../src/runs/shared/scoped-dependency-profile.ts";
describe("trusted scoped SmartRead operator config",()=>{
 it("accepts only an explicit user configuration with absolute entry and freezes it",()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"scoped-operator-"));
  const keys=["PI_CODING_AGENT_DIR",SCOPE_ENABLE_ENV,SCOPE_ENTRY_ENV];const before=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  try{
   process.env.PI_CODING_AGENT_DIR=tmp;delete process.env[SCOPE_ENABLE_ENV];delete process.env[SCOPE_ENTRY_ENV];
   assert.equal(readScopedSmartReadOperatorConfig().enabled,false);
   fs.mkdirSync(path.join(tmp,"pi-subagents"));const file=path.join(tmp,"pi-subagents","scoped-smartread.json"),entry=path.join(tmp,"Pi-SmartRead","src","index.ts");
   fs.writeFileSync(file,JSON.stringify({version:1,enabled:true,entry:"relative"}));
   assert.equal(readScopedSmartReadOperatorConfig().enabled,false);
   fs.writeFileSync(file,JSON.stringify({version:1,enabled:true,entry,guestCapture:true}));
   const c=readScopedSmartReadOperatorConfig();assert.deepEqual(c,{enabled:true,entry,guestCapture:true});assert.ok(Object.isFrozen(c));
   const base={enabled:c.enabled,operatorEntry:c.entry,guestCapture:c.guestCapture,fresh:true,local:true,agent:"discovery-scout",model:"qwen4-m1/qwen4-m1-128k",explicitToolAllowlist:true,effectiveToolAllowlist:["read","grep","find","inspect","inspect_script"],fanoutAuthorized:false,denyExtensions:false,hasStructuredOutput:false};
   const generic=planScopedDependencyProfile({...base,task:"Follow a source pointer"});assert.equal(generic?.requested,"Contracts");assert.equal(generic?.guestCapture,true);assert.equal(generic?.operatorEntry,entry);
   assert.equal(planScopedDependencyProfile({...base,task:"Read known range and report value."})?.guestCapture,undefined);
   assert.equal(planScopedDependencyProfile({...base,task:"Both values appear on same matching line; no separate target."})?.guestCapture,undefined);
   const typed=planScopedDependencyProfile({...base,task:"public route x:y registry imported handler defining policy"});assert.equal(typed?.requested,"Static");assert.equal(typed?.guestCapture,undefined);
   assert.equal(planScopedDependencyProfile({...base,task:"test",model:"qwen4/qwen4-128k"}),undefined);
   process.env[SCOPE_ENABLE_ENV]="0";assert.equal(readScopedSmartReadOperatorConfig().enabled,false);
  }finally{for(const k of keys){if(before[k]===undefined)delete process.env[k];else process.env[k]=before[k]!;}fs.rmSync(tmp,{recursive:true,force:true});}
 });
});
