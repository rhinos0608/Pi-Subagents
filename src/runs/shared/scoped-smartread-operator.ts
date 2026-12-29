/** Owner configuration only: never read repository/project settings for profile activation. */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "../../shared/utils.ts";
export const SCOPE_ENABLE_ENV="PI_SUBAGENTS_SMARTREAD_DEPENDENCY_PROFILE_V1";
export const SCOPE_ENTRY_ENV="PI_SUBAGENTS_SMARTREAD_SCOPED_ENTRY_V1";
export interface ScopedSmartReadOperatorConfig {readonly enabled:boolean;readonly entry?:string;readonly guestCapture:boolean}
export function readScopedSmartReadOperatorConfig():ScopedSmartReadOperatorConfig {
 const env=process.env[SCOPE_ENABLE_ENV];
 if(env!==undefined)return Object.freeze({enabled:env==="1",entry:process.env[SCOPE_ENTRY_ENV],guestCapture:false});
 try{
  const filename=path.join(getAgentDir(),"pi-subagents","scoped-smartread.json");
  const st=fs.statSync(filename);if(!st.isFile()||st.size>4096)return Object.freeze({enabled:false,guestCapture:false});
  const q=JSON.parse(fs.readFileSync(filename,"utf8"));
  if(!q||q.version!==1||q.enabled!==true||typeof q.entry!=="string"||!path.isAbsolute(q.entry)||
     (q.guestCapture!==undefined&&typeof q.guestCapture!=="boolean"))return Object.freeze({enabled:false,guestCapture:false});
  return Object.freeze({enabled:true,entry:q.entry,guestCapture:q.guestCapture===true});
 }catch{return Object.freeze({enabled:false,guestCapture:false});}
}
