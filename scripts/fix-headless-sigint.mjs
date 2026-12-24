#!/usr/bin/env node
// Pi 1.10/1.11 headless CLI compatibility fix. No harness or model changes.
// Usage: node scripts/fix-headless-sigint.mjs <pi-coding-agent package directory> [--apply]
// Dry run by default, refuse unknown shapes, preserve original bytes in backups.
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
const [rootArg, mode] = process.argv.slice(2);
if (!rootArg || (mode && mode !== "--apply")) throw Error("Expected package root and optional --apply");
const root = fs.realpathSync(rootArg);
const pkg = JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));
if (pkg.name !== "@earendil-works/pi-coding-agent") throw Error("Unexpected package");
const hashes = s => createHash("sha256").update(s).digest("hex");
const modules = ["dist/modes/print-mode.js", "dist/modes/rpc/rpc-mode.js"];
const chunks = fs.readdirSync(path.join(root,"dist/bundle/chunks")).filter(f=>f.endsWith(".js")).map(f=>path.join("dist/bundle/chunks",f));
const bundled = chunks.filter(f=>{const s=fs.readFileSync(path.join(root,f),"utf8");return s.includes("function runPrintMode") && s.includes("function runRpcMode");});
if (bundled.length !== 1) throw Error("Cannot uniquely identify bundled print/RPC runtime");
const changes = [];
for (const file of [...modules,...bundled]) {
 const full = path.join(root,file), prev = fs.readFileSync(full,"utf8");
 let next, count = 0;
 if (modules.includes(file)) {
  const pattern = /const signals = \["SIGTERM", "SIGHUP"\];([\s\S]{0,220}?)const exitCode = signal === "SIGHUP" \? 129 : 143;/g;
  next = prev.replace(pattern, (_,mid)=>{count++;return 'const signals = ["SIGTERM", "SIGHUP", "SIGINT"];'+mid+'const exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;';});
  if (count !== 1) {
   if (count===0 && prev.includes('const signals = ["SIGTERM", "SIGHUP", "SIGINT"];') && prev.includes('const exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;')) continue;
   throw Error("Unexpected nonbundled signal handler shape: "+file);
  }
 } else {
  const pattern = /let signals=\["SIGTERM","SIGHUP"\];for\(let signal of signals\)\{let (exitCode\w*)=signal==="SIGHUP"\?129:143/g;
  next = prev.replace(pattern, (_,name)=>{count++;return 'let signals=["SIGTERM","SIGHUP","SIGINT"];for(let signal of signals){let '+name+'=signal==="SIGINT"?130:signal==="SIGHUP"?129:143';});
  if (count !== 2) {
   if (count===0 && (prev.match(/let signals=\["SIGTERM","SIGHUP","SIGINT"\];for\(let signal of signals\)\{let exitCode\w*=signal==="SIGINT"\?130:signal==="SIGHUP"\?129:143/g)||[]).length===2) continue;
   throw Error("Unexpected bundled signal handlers: "+count);
  }
 }
 const stat=fs.statSync(full);
 const backup=full+".pre-headless-sigint-"+hashes(prev).slice(0,12)+".bak";
 changes.push({file,full,prev,next,backup,mode:stat.mode});
}
console.log(JSON.stringify({version:pkg.version,changed:changes.map(c=>({file:c.file,before:hashes(c.prev),after:hashes(c.next)})),apply:mode==="--apply"},null,2));
if (mode==="--apply") {
 for (const c of changes) {
   if (fs.existsSync(c.backup)) {if (hashes(fs.readFileSync(c.backup))!==hashes(c.prev)) throw Error("Backup collision");}
   else fs.writeFileSync(c.backup,c.prev,{flag:"wx", mode:c.mode});
 }
 for (const c of changes) {
  if (hashes(fs.readFileSync(c.full))!==hashes(c.prev)) throw Error("File changed since preflight");
  const temp=c.full+".headless-sigint-"+process.pid+".tmp";
  fs.writeFileSync(temp,c.next,{flag:"wx",mode:c.mode});
  fs.renameSync(temp,c.full);
  if (hashes(fs.readFileSync(c.full))!==hashes(c.next)) throw Error("Write verification failed");
 }
 console.log("Applied native graceful SIGINT handling without changing TUI handlers.");
}

