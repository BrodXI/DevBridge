import {spawn} from "node:child_process";
import {isAbsolute,basename} from "node:path";
import {realpathSync,statSync} from "node:fs";
import {createCodexRpc} from "./codex-rpc.mjs";
import {runCodexTurn} from "./codex-adapter.mjs";
const MAX_OUTPUT=12000;
export function nativeEnv(env=process.env){
 // Only local AI sign-in is used. Never pass DevBridge credentials or operator token.
 return Object.fromEntries(Object.entries(env).filter(([key])=>!key.toUpperCase().startsWith("DEVBRIDGE_")));
}
export function nativeExecutable(path,provider){
 if(!isAbsolute(path))throw Error("Choose an absolute native AI executable path");
 const file=realpathSync(path);
 if(!statSync(file).isFile()||process.platform==="win32"&&!file.toLowerCase().endsWith(".exe"))throw Error("Choose the native executable, not a shell script");
 const expected=provider==="claude"?"claude":"codex";
 if(![expected,expected+".exe"].includes(basename(file).toLowerCase())&&!basename(path).toLowerCase().startsWith(expected+"."))throw Error("Executable name does not match selected AI");
 return file;
}
export function claudeArgs(){
 // Use documented CLI restrictions; no dangerous permission flags, no extra MCP servers or built-in tools.
 return ["-p","--restricted","--strict-mcp-config","--mcp-config",'{"mcpServers":{}}',"--tools","","--disallowedTools","mcp__*","--permission-mode","plan","--permission-prompts","none","--output-format","json"];
}
function clean(text){return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,"")}
function trackChild(child,signal){
 let exited=false,stopTimer,stopResolve;
 const stopped=new Promise(resolve=>{stopResolve=resolve});
 const done=new Promise(resolve=>{
  child.once("error",error=>{exited=true;resolve({error})});
  child.once("close",(code,signal)=>{exited=true;resolve({code,signal})});
 });
 const stop=()=>{
  if(exited)return;
  stopResolve();
  try{child.kill()}catch{}
  stopTimer??=setTimeout(()=>{if(!exited)try{child.kill("SIGKILL")}catch{}},2000);
 };
 if(signal.aborted)stop();else signal.addEventListener("abort",stop,{once:true});
 return {done,stopped,stop,async wait(){
  let timeout;
  try{return await Promise.race([done,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Object.assign(Error("Owned process exit not confirmed"),{uncertain:true})),10000)})])}
  finally{clearTimeout(timeout);clearTimeout(stopTimer);signal.removeEventListener("abort",stop)}
 }};
}
export async function launchNative({provider,executable,cwd,prompt,client,room,member,signal}){
 signal.throwIfAborted();
 const file=nativeExecutable(executable,provider);
 if(!["claude","codex"].includes(provider))throw Error("Unsupported AI client");
 const child=spawn(file,provider==="claude"?claudeArgs():["app-server"],{cwd,env:nativeEnv(),stdio:["pipe","pipe","pipe"],windowsHide:true,shell:false});
 return runNativeChild({provider,child,cwd,prompt,client,room,member,signal});
}
// The runner owns an already-started child; separated to exercise actual stdio in CI.
export async function runNativeChild({provider,child,cwd,prompt,client,room,member,signal}){
 child.stderr.resume();
 const track=trackChild(child,signal);
 let text="",overflow=false;
 const append=part=>{
  if(text.length+part.length>256000){overflow=true;track.stop();return}
  text+=part;
 };
 try{
  if(provider==="claude"){
   child.stdout.setEncoding("utf8");child.stdout.on("data",append);
   child.stdin.on("error",()=>track.stop());child.stdin.end(prompt);
   const outcome=await Promise.race([track.done,track.stopped.then(()=>track.wait())]);
   signal.throwIfAborted();
   if(outcome.error||outcome.code!==0||overflow)throw Error("Claude managed session failed");
   const reply=JSON.parse(text);
   if(reply.is_error||typeof reply.result!=="string")throw Error("Claude did not return a successful result");
   text=reply.result;
  }else{
   const rpc=createCodexRpc(child);
   // The user must review the local Codex configuration for external tools. The adapter enforces
   // the returned read-only sandbox and stops on interactive server requests.
   await runCodexTurn({rpc,client,room,member,cwd,prompt,peerNotices:false,signal,onDelta:append});
   if(overflow)throw Error("Managed output exceeds budget");
  }
  if(!text.trim()||text.length>MAX_OUTPUT)throw Error("Managed output is empty or exceeds the result limit");
  return clean(text);
 }finally{
  track.stop();await track.wait();
 }
}
