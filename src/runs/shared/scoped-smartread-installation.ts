import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildSessionLaunch,ChildHookExtension } from "./child-session.ts";
import { isIssuedScopedDependencyProfile,type DependencyProfile } from "./scoped-dependency-profile.ts";

/** This is operator configuration, never user/task text or arbitrary flags. */
export const SCOPED_SMARTREAD_ENTRY_ENV="PI_SUBAGENTS_SMARTREAD_SCOPED_ENTRY_V1";
const INLINE_NAME="pi-subagents:smartread-scoped";
const INLINE_PATH="<inline:"+INLINE_NAME+">";
const BASE=["read","grep","find","inspect","inspect_script"];
type ScopedFactoryModule={SCOPED_DISCOVERY_PROFILE_ABI?:unknown;createScopedSmartReadExtension?:(profile:DependencyProfile,options?:Readonly<{guestCapture?:boolean}>)=>(api:ExtensionAPI)=>void};
type Installation={profile:DependencyProfile;roster:readonly string[];extensionPaths:string[];hook:ChildHookExtension;inlinePath:string};
function same(a:readonly string[],b:readonly string[]):boolean{return a.length===b.length&&new Set(a).size===a.length&&a.every(x=>b.includes(x));}
function real(p:string):string|undefined{try{return fs.realpathSync(p);}catch{return undefined;}}

/**
 * Use only an operator-pinned, already admitted extension entry; never load an
 * arbitrary module, alter process.env, or widen host capability ceilings.
 * Ordinary ambient/resumed/write/fanout/structured/permission-bearing launches
 * stay unchanged. Required-extension ack semantics are left untouched.
 */
export async function prepareScopedSmartReadInstallation(launch:ChildSessionLaunch):Promise<Installation|undefined>{
 const plan=launch.scopedDependencyProfile;
 if(!plan||!isIssuedScopedDependencyProfile(plan))return;
 if(launch.machine||launch.ambientExtensions||launch.storage.kind==="memory"||launch.runtime.fanoutChild||
    launch.runtime.structuredOutput||launch.runtime.permissions||launch.runtime.capabilityCeiling?.denyExtensions||
    !["scout","atlas-scout","discovery-scout"].includes(launch.runtime.agent??"")||!launch.tools||!same(launch.tools,BASE)||
    !/^qwen4-m1\/qwen4-m1-128k(?::(?:off|minimal|low|medium|high|xhigh))?$/.test(launch.model??""))return;
 if(launch.runtime.capabilityCeiling?.allowedTools&&!plan.desiredProviderRoster.every(name=>launch.runtime.capabilityCeiling!.allowedTools!.includes(name)))return;
 if((launch.excludeTools??[]).some(name=>plan.desiredProviderRoster.includes(name)))return;
 const configured=plan.operatorEntry??process.env[SCOPED_SMARTREAD_ENTRY_ENV];
 if(typeof configured!=="string"||!path.isAbsolute(configured))return;
 const entry=real(configured);
 if(!entry||path.basename(entry)!=="index.ts"||path.basename(path.dirname(entry))!=="src")return;
 const packageFile=path.join(path.dirname(path.dirname(entry)),"package.json");
 try{if(JSON.parse(fs.readFileSync(packageFile,"utf8")).name!=="pi-smartread")return;}catch{return;}
 const match=launch.extensionPaths.filter(p=>real(p)===entry);
 if(match.length!==1||launch.requiredExtensions?.some(x=>real(x.path)===entry))return;
 try{
  const module=(await import(pathToFileURL(entry).href)) as ScopedFactoryModule;
  if(module.SCOPED_DISCOVERY_PROFILE_ABI!==1||typeof module.createScopedSmartReadExtension!=="function")return;
  const factory=module.createScopedSmartReadExtension(plan.requested,Object.freeze({guestCapture:plan.guestCapture===true}));
  if(typeof factory!=="function")return;
  return Object.freeze({profile:plan.requested,roster:Object.freeze([...plan.desiredProviderRoster]),extensionPaths:launch.extensionPaths.filter(p=>p!==match[0]),
   hook:{name:INLINE_NAME,factory},inlinePath:INLINE_PATH});
 }catch{return;}
}
export function verifyScopedSmartReadRegistration(installation:Installation,loaded:{extensions:ReadonlyArray<{path:string;tools:Map<string,unknown>}>;errors:ReadonlyArray<{path:string;error:string}>}):void {
 const own=loaded.extensions.filter(x=>x.path===installation.inlinePath);
 if(loaded.errors.some(x=>x.path===installation.inlinePath)||own.length!==1||!same([...own[0]!.tools.keys()],installation.roster))throw new Error("Scoped SmartRead registration failed to acknowledge exact profile roster");
 // Do not allow another extension to replace a selected discovery tool,
 // nor register the opt-in alias on Contracts. No post-hoc override.
 for(const ext of loaded.extensions)if(ext!==own[0]&&[...ext.tools.keys()].some(k=>installation.roster.includes(k)||k==="inspect_dependency"))throw new Error("Scoped SmartRead tool owner conflict");
}
export function verifyScopedSmartReadActiveRoster(installation:Installation,active:readonly string[],available:readonly {name:string}[]):void{
 if(!same(active,installation.roster)||(!installation.roster.includes("inspect_dependency")&&available.some(t=>t.name==="inspect_dependency")))throw new Error("Scoped SmartRead active roster mismatch before provider");
}
