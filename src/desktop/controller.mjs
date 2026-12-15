import {existsSync,mkdirSync} from "node:fs";
import {join,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {execFile,spawn} from "node:child_process";
import {promisify} from "node:util";
import {makeServer} from "../server.mjs";
import {makeClient} from "../client.mjs";
import {runManagedTask} from "../managed-execution.mjs";
import {launchNative,nativeExecutable} from "../managed-native.mjs";
import {hostConfig,memberConnection,verifyConnection,readPrivate,saveConnection,exportFriend,configureProject,LOCAL_URL,PILOT_PORT,SERVE_PORT,tailscaleOrigin,servePlan,parseFriendBundle,parseConnection,selectedMembers,aiFor} from "../installer-setup.mjs";
const exec=promisify(execFile);
const wrapper=fileURLToPath(new URL("../installed-mcp.mjs",import.meta.url));
const GENERAL_PLACE="123456789"; // Legacy numeric room partition, not a real Studio connection.
const validViews=new Set(["overview","messages","tasks","notes","settings"]);
const operatorOps=new Set(["settings","decide","cancel","reassign","memory_remove","run_end"]);
const agentOps=new Set(["send"]);
const failure=(message,status=400)=>Object.assign(Error(message),{status});
function assert(condition,message){if(!condition)throw failure(message)}
function closeServer(server){if(!server)return Promise.resolve();server.closeAllConnections();return new Promise(resolve=>server.close(()=>resolve()))}
function tsPath(){
 return [process.env.ProgramFiles,process.env["ProgramFiles(x86)"],process.env.ProgramW6432].filter(Boolean).map(root=>join(root,"Tailscale","tailscale.exe")).find(existsSync);
}
async function tsJson(exe,args){
 try{return JSON.parse((await exec(exe,args,{encoding:"utf8",timeout:15000,windowsHide:true,maxBuffer:2**20})).stdout.trim()||"{}")}
 catch{throw failure("Unable to inspect Tailscale. Sign in using the Tailscale app and retry.")}
}
export function createController({data,nodePath=process.execPath,port=PILOT_PORT,verify=verifyConnection,client=makeClient,platform=process.platform}){
 mkdirSync(data,{recursive:true,mode:0o700});
 const entries=new Map(),runs=new Map();
 let relay,role=null,config,friendFile=null,closing=false;
 const localUrl="http://127.0.0.1:"+port;
 const local=(member)=>{const entry=entries.get(member);if(!entry)throw failure("Select a configured local AI",404);return entry};
 const call=(entry,operator)=>client({url:entry.c.url,token:operator?entry.c.operatorToken:entry.c.agentToken});
 async function prepare(connections,selected){
  const checked=[];
  for(const id of selected){
   const c=connections.find(x=>x.member===id);assert(c,"Missing selected identity");
   checked.push(await verify(c));
  }
  const next=new Map();
  for(const c of checked){
   saveConnection(data,c);
   next.set(c.member,{c,project:configureProject(data,c,nodePath,wrapper)});
  }
  for(const [id,entry] of next)entries.set(id,entry);
 }
 function state(){
  return {role,room:entries.values().next().value?.c.room??null,placeId:entries.values().next().value?.c.placeId??null,localAgents:[...entries].map(([id,e])=>({id,provider:aiFor(id),project:e.project,url:e.c.url})),hasHost:existsSync(join(data,"host.json")),savedJoin:["join-claude","join-codex"].filter(id=>existsSync(join(data,id+".connection.json"))),friendFile,tailscaleInstalled:Boolean(tsPath()),running:[...runs].map(([member,v])=>({member,task:v.task,phase:v.phase,verifies:v.verifies,output:v.phase==="review"?v.output:undefined,error:v.error}))};
 }
 async function setup(a){
  assert(!closing&&!role,"Already connected. Restart the dashboard to change connection.");
  const selected=selectedMembers(a.role,a.ai);
  if(a.role==="host"){
   // Old pilot room ID and history are preserved; general setup never needs a Roblox ID.
   const old=existsSync(join(data,"host.json"))?readPrivate(join(data,"host.json")):null;
   const placeId=a.placeId||old?.placeId||GENERAL_PLACE;
   assert(typeof placeId==="string"&&/^[1-9][0-9]{0,30}$/.test(placeId),"Invalid optional Studio place ID");
   config=hostConfig(data,placeId);
   const server=makeServer(config,{file:join(data,"host-state.json")});
   try{
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",resolve)});
    await prepare(selected.map(id=>memberConnection(config,id,localUrl)),selected);
    relay=server;role="host";
   }catch(e){await closeServer(server);entries.clear();throw e}
  }else{
   let connections;
   if(a.resume===true){
    connections=selected.map(id=>parseConnection(readPrivate(join(data,id+".connection.json")),{remote:true}));
    assert(connections.every(c=>c.room===connections[0].room&&c.placeId===connections[0].placeId&&c.url===connections[0].url),"Saved connections do not match");
   }else{
    assert(a.confirmed===true,"Confirm the friend relay before importing");
    connections=parseFriendBundle(a.bundle).connections;
   }
   await prepare(connections,selected);role="join";
  }
  return state();
 }
 async function snapshot(a){
  const entry=local(a.member),view=a.view;
  assert(validViews.has(view),"Invalid view");
  const operator=call(entry,true),status=await operator("status");
  assert(status.room===entry.c.room&&status.placeId===entry.c.placeId&&status.self===entry.c.member,"Relay identity changed");
  // Return only bounded UI data, never connection credentials.
  const tasks=status.tasks??[];
  const result={...state(),status:{room:status.room,self:status.self,members:status.members,leases:(status.leases??[]).slice(0,100),tasks:[...tasks.filter(t=>["pending","accepted"].includes(t.state)||t.execution?.state==="running"),...tasks.filter(t=>!["pending","accepted"].includes(t.state)&&t.execution?.state!=="running").slice(-40)],taskCount:tasks.length}};
  if(view==="messages"){
   const after=Number.isSafeInteger(a.after)&&a.after>=0?a.after:0;
   result.events=(await operator("inbox",{after})).events;
  }
  if(view==="notes")result.memory=await operator("memory_list");
  return result;
 }
 async function action(a){
  const entry=local(a.member),op=a.op,args=a.args??{};
  assert(operatorOps.has(op)||agentOps.has(op),"Unsupported dashboard operation");
  assert(a.confirmed===true,"Explicit action confirmation required");
  if(op==="run_end")assert(args.outcome==="stopped"&&args.result===undefined&&args.verdict===undefined&&!runs.has(a.member),"Only recover a confirmed stopped run");
  if(op==="settings"){
   const allowed=new Set(["coordination","paused","liveDelivery","delegation","taskKinds","memoryEnabled","managedExecution"]);
   assert(Object.keys(args).every(k=>allowed.has(k)),"Unsupported setting");
   assert(args.delegation===undefined||["ask","disabled"].includes(args.delegation),"Desktop uses explicit human approval mode");
  }
  return await call(entry,operatorOps.has(op))(op,args);
 }
 async function share(a){
  assert(platform==="win32","Tailscale setup is available on Windows");
  assert(role==="host"&&relay&&a.confirmed===true,"Start Host and confirm private sharing first");
  const exe=tsPath();assert(exe,"Install Tailscale first");
  const origin=tailscaleOrigin(await tsJson(exe,["status","--json"]));
  if(servePlan(await tsJson(exe,["serve","status","--json"]),origin)==="create"){
   const psPath="'"+exe.replace(/'/g,"''")+"'";
   await exec("powershell.exe",["-NoProfile","-Command","$p=Start-Process -FilePath "+psPath+" -ArgumentList @('serve','--bg','--https="+SERVE_PORT+"','"+LOCAL_URL+"') -Verb RunAs -Wait -PassThru; exit $p.ExitCode"],{timeout:120000,windowsHide:true});
   assert(servePlan(await tsJson(exe,["serve","status","--json"]),origin)==="reuse","Serve mapping not verified");
  }
  await verify(memberConnection(config,entries.keys().next().value,origin),{remote:true});
  friendFile=exportFriend(data,selectedMembers("join","both").map(id=>memberConnection(config,id,origin)));
  return state();
 }
 async function installTailscale(a){
  assert(platform==="win32"&&a.confirmed===true,"Confirm installation on Windows");
  if(!tsPath())await exec("winget.exe",["install","--id","Tailscale.Tailscale","--exact","--source","winget","--accept-source-agreements","--accept-package-agreements"],{timeout:180000,windowsHide:true,maxBuffer:2**20});
  return state();
 }
 async function launch(a){
  const entry=local(a.member),operator=call(entry,true),agent=call(entry,false);
  assert(a.confirmed===true&&!runs.has(a.member),"Confirm a new managed session; one local run per AI");
  assert(typeof a.prompt==="string"&&a.prompt.trim()&&a.prompt.length<=10000,"Enter your own local instruction");
  const status=await operator("status"),task=status.tasks.find(t=>t.id===a.task);
  assert(status.room===entry.c.room&&status.self===a.member&&task?.to===a.member&&task.state==="accepted"&&task.readiness==="ready"&&task.assignment===a.assignment&&status.members[a.member].managedExecution,"Task or managed authorization changed");
  const provider=aiFor(a.member),executable=nativeExecutable(a.executable,provider);
  const aborter=new AbortController(),record={task:task.id,phase:"running",aborter};
  runs.set(a.member,record);
  record.done=runManagedTask({operator,room:entry.c.room,member:a.member,task:task.id,assignment:task.assignment,prompt:"Read-only local task. Do not modify files or use external tools. Return a concise proposal or review.\n"+a.prompt,signal:aborter.signal,
   launch:({prompt,signal})=>launchNative({provider,executable,cwd:entry.project,prompt,client:agent,room:entry.c.room,member:a.member,signal}),
   review:(text,{signal})=>new Promise((resolve,reject)=>{
    if(signal.aborted)return reject(signal.reason);
    record.phase="review";record.output=text;record.verifies=Boolean(task.verifies);
    const stop=()=>{record.respond=null;reject(signal.reason)};
    signal.addEventListener("abort",stop,{once:true});
    record.respond=proposal=>{signal.removeEventListener("abort",stop);record.respond=null;record.phase="finishing";delete record.output;resolve(proposal)};
   })
  }).then(()=>{record.phase="finished"},()=>{record.phase="stopped";record.error="Session stopped or failed. Check the task run record before retrying."});
  return state();
 }
 async function command(op,a={}){
  if(closing)throw failure("Dashboard is closing",503);
  switch(op){
   case "state":return state();
   case "setup":return setup(a);
   case "snapshot":return snapshot(a);
   case "action":return action(a);
   case "install_tailscale":return installTailscale(a);
   case "share":return share(a);
   case "open_folder":{
    assert(platform==="win32","Folder shortcut is available on Windows");
    const folder=a.target==="friend"&&friendFile?dirname(friendFile):local(a.member).project;
    const child=spawn("explorer.exe",[folder],{windowsHide:true,stdio:"ignore",shell:false});child.on("error",()=>{});child.unref();return {ok:true};
   }
   case "launch":return launch(a);
   case "stop":{
    const record=runs.get(a.member);assert(record&&["running","review","finishing"].includes(record.phase),"No local managed run");
    record.aborter.abort();return state();
   }
   case "publish":{
    const record=runs.get(a.member);assert(record?.phase==="review"&&record.respond&&a.confirmed===true,"No matching result awaiting local review");
    if(a.publish===true&&record.verifies)assert(["passed","changes_required","inconclusive"].includes(a.verdict),"Select a verdict");
    record.respond(a.publish===true?{result:record.output,...(record.verifies?{verdict:a.verdict}:{})}:null);return state();
   }
   case "dismiss":{
    const record=runs.get(a.member);assert(record&&["finished","stopped"].includes(record.phase),"Run has not ended");runs.delete(a.member);return state();
   }
   default:throw failure("Unknown dashboard operation",404);
  }
 }
 async function close(){
  closing=true;for(const v of runs.values())v.aborter.abort();
  await Promise.allSettled([...runs.values()].map(v=>v.done));
  await closeServer(relay);
 }
 return {command,close};
}
