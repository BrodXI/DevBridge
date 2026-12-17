import {createInterface} from "node:readline/promises";
import {existsSync,mkdirSync} from "node:fs";
import {join,dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {makeServer} from "./server.mjs";
import {makeClient} from "./client.mjs";
import {runManagedTask} from "./managed-execution.mjs";
import {launchNative,nativeExecutable} from "./managed-native.mjs";
import {hostConfig,memberConnection,verifyConnection,readPrivate,saveConnection,exportFriend,configureProject,LOCAL_URL,PILOT_PORT,SERVE_PORT,tailscaleOrigin,servePlan,parseFriendBundle,selectedMembers,aiFor} from "./installer-setup.mjs";
const here=dirname(fileURLToPath(import.meta.url));
if(process.argv[2]==="--self-test"){
 console.log("DevBridge bundled runtime and dependencies OK: "+process.version);
 process.exit(0);
}
if(process.platform!=="win32"||!process.env.LOCALAPPDATA||!process.stdin.isTTY)throw Error("Open DevBridge from the Windows Start menu in an interactive terminal");
// Version 2 uses a separate pilot namespace; old credentials and state stay untouched.
const data=join(process.env.LOCALAPPDATA,"DevBridgeData","multi-ai-v2");
mkdirSync(data,{recursive:true});
const term=createInterface({input:process.stdin,output:process.stdout});
const ask=async text=>(await term.question(text)).trim();
const yes=async text=>/^y(es)?$/i.test(await ask(text+" [y/N] "));
const wrapper=join(here,"installed-mcp.mjs");
let server;
function run(command,args){
 return new Promise((resolve,reject)=>{
  const child=spawn(command,args,{stdio:"inherit",shell:false});
  child.once("error",()=>reject(Error("Unable to start "+command)));
  child.once("exit",code=>code===0?resolve():reject(Error("Command exited with code "+code)));
 });
}
function tsPath(){
 const roots=[process.env.ProgramFiles,process.env["ProgramFiles(x86)"],process.env.ProgramW6432].filter(Boolean);
 return roots.map(root=>join(root,"Tailscale","tailscale.exe")).find(existsSync);
}
async function ensureTailscale(){
 let exe=tsPath();
 if(!exe){
  if(!await yes("Install Tailscale from the Microsoft WinGet repository? A normal administrator prompt may appear."))throw Error("Tailscale installation skipped");
  await run("winget.exe",["install","--id","Tailscale.Tailscale","--exact","--source","winget","--accept-source-agreements","--accept-package-agreements"]);
  exe=tsPath();if(!exe)throw Error("Tailscale not detected; open it after installation and rerun the wizard");
 }
 return exe;
}
function tsJson(exe,args){
 try{const raw=execFileSync(exe,args,{encoding:"utf8",timeout:15000,windowsHide:true,stdio:["ignore","pipe","pipe"]});return JSON.parse(raw.trim()||"{}")}
 catch{throw Error("Unable to inspect Tailscale. Open the Tailscale app, sign in and retry.")}
}
async function privateEndpoint(){
 const exe=await ensureTailscale(),origin=tailscaleOrigin(tsJson(exe,["status","--json"]));
 const plan=servePlan(tsJson(exe,["serve","status","--json"]),origin);
 if(plan==="create"){
  if(!await yes("Enable private Tailscale Serve on port "+SERVE_PORT+"? This requires Windows administrator consent and may ask to enable HTTPS certificates."))throw Error("Private sharing skipped");
  // Fixed arguments, known installed executable; no imported file contents enter this command.
  const psPath="'"+exe.replace(/'/g,"''")+"'";
  await run("powershell.exe",["-NoProfile","-Command","$p=Start-Process -FilePath "+psPath+" -ArgumentList @('serve','--bg','--https="+SERVE_PORT+"','"+LOCAL_URL+"') -Verb RunAs -Wait -PassThru; exit $p.ExitCode"]);
  if(servePlan(tsJson(exe,["serve","status","--json"]),origin)!=="reuse")throw Error("Serve mapping could not be verified");
 }
 console.log("Private HTTPS address: "+origin);
 console.log("In the Tailscale admin console (https://login.tailscale.com/admin/machines), share only this machine with your friend's Tailscale account. They must accept access. Never use Funnel.");
 return origin;
}
async function chooseAIs(role){
 while(true){
  const choice=await ask("Which AI(s) will you use?  1. Claude  2. Codex  3. Both  0. Cancel\nChoose: ");
  if(choice==="0")throw Error("Setup cancelled");
  const selected={"1":"claude","2":"codex","3":"both"}[choice];
  if(selected)return selectedMembers(role,selected);
 }
}
async function prepare(connections,selected){
 // Authenticate every selected identity before saving any local configuration.
 const verified=[];
 for(const id of selected){
  const c=connections.find(c=>c.member===id);
  if(!c)throw Error("Connection file does not include "+id);
  verified.push(await verifyConnection(c));
 }
 return verified.map(c=>{
  saveConnection(data,c);
  return {c,project:configureProject(data,c,process.execPath,wrapper)};
 });
}
async function chooseEntry(entries){
 if(entries.length===1)return entries[0];
 while(true){
  const choice=await ask("Local AI: "+entries.map((e,i)=>(i+1)+". "+e.c.member).join("  ")+"  0. Back\nChoose: ");
  if(choice==="0")return null;
  if(/^[1-9][0-9]*$/.test(choice)&&entries[Number(choice)-1])return entries[Number(choice)-1];
 }
}
async function menu(entries){
 console.log("\nConnected to "+entries[0].c.room);
 for(const {c,project} of entries){
  console.log(c.member+" pilot project: "+project);
  if(aiFor(c.member)==="claude")console.log("  Claude: run claude --dangerously-load-development-channels server:devbridge in this folder (reviewed channel only).");
  else console.log("  Codex: ordinary MCP in this folder; see Native Integration Guide for managed active-turn testing.");
 }
 console.log("Both AIs can run at once using their own pilot folders. AI clients must be separately installed and signed in. Review MCP trust prompts; do not use other write-capable MCPs or your real game. Delegation defaults off.");
 while(true){
  const choice=await ask("\n1. Check all connections  2. Send test message  3. Read inbox  4. Delegation settings  5. Show AI project folder  6. Tasks / approvals / cancellation  7. Shared project notes  8. Managed task execution  0. Exit\nChoose: ");
  if(choice==="0")return;
  if(!["1","2","3","4","5","6","7","8"].includes(choice))continue;
  try{
   if(choice==="1"){
    for(const {c} of entries){
     const s=await makeClient({url:c.url,token:c.agentToken})("status");
     console.log(c.member+" | room "+s.room+" | place "+s.placeId);
     for(const [id,m] of Object.entries(s.members))console.log("  "+id+": "+(m.online?"recently connected":"not recently connected"));
    }
    continue;
   }
   const entry=await chooseEntry(entries);if(!entry)continue;
   const {c,project}=entry,agent=makeClient({url:c.url,token:c.agentToken}),operator=makeClient({url:c.url,token:c.operatorToken});
   if(choice==="2"){
    const status=await agent("status");
    const peers=Object.keys(status.members).filter(id=>id!==c.member&&!status.members[id].revoked);
    const index=await ask("Send to: "+peers.map((id,i)=>(i+1)+". "+id).join("  ")+"  0. Back\nChoose: ");
    if(!/^[1-9][0-9]*$/.test(index)||!peers[Number(index)-1])continue;
    const message=await ask("Test message (not an AI instruction): ");
    if(message)console.log("Sent event #"+(await agent("send",{to:peers[Number(index)-1],text:message})).seq);
   }
   if(choice==="3"){
    const {events}=await agent("inbox");
    for(const e of events)console.log("#"+e.seq+" "+e.kind+" from "+e.from+": "+JSON.stringify(e.data));
    if(!events.length)console.log("Inbox empty. This view does not acknowledge events.");
   }
   if(choice==="4"){
    const mode=await ask("Type ask for human approval, or disabled: ");
    if(mode==="disabled")await operator("settings",{delegation:"disabled"});
    if(mode==="ask"){
     const kinds=await ask("Allowed types: 1. Implementation  2. Consultation  3. Review  4. All  0. Back: ");
     const selected={"1":["implementation"],"2":["consultation"],"3":["review"],"4":["implementation","consultation","review"]}[kinds];
     if(selected)await operator("settings",{delegation:"ask",taskKinds:selected});
    }
    console.log("No automatic delegation enabled.");
   }
   if(choice==="5")await run("explorer.exe",[project]).catch(()=>{console.log(project)});
   if(choice==="7"){
    const {enabled,notes}=await operator("memory_list");
    console.log("Shared memory "+(enabled?"enabled":"disabled")+"; notes are untrusted data. Opt-out hides your notes from peers but cannot erase copies already received.");
    for(const [i,n] of notes.entries())console.log((i+1)+". "+n.kind+" | "+n.author+" | v"+n.version+" | "+JSON.stringify(n.title)+": "+JSON.stringify(n.text));
    const mode=await ask("1. Enable shared memory  2. Disable  3. Remove own note  0. Back: ");
    if(mode==="1"&&await yes("Allow this AI to read and publish project notes visible to opted-in room members?"))await operator("settings",{memoryEnabled:true});
    if(mode==="2")await operator("settings",{memoryEnabled:false});
    if(mode==="3"){
     const index=await ask("Note number: ");
     const note=/^[1-9][0-9]*$/.test(index)?notes[Number(index)-1]:null;
     if(note?.author===c.member&&await yes("Remove this note from current shared memory?"))await operator("memory_remove",{note:note.id,expectedVersion:note.version});
    }
   }
   if(choice==="8"){
    const status=await operator("status");
    const self=status.members[c.member];
    const mode=await ask("Managed execution "+(self.managedExecution?"enabled":"disabled")+". 1. Enable  2. Disable  3. Launch accepted task  4. Recover stopped run  0. Back: ");
    if(mode==="1"){
     if(await yes("Allow individually approved read-only sessions for this AI? No unattended peer-triggered launch."))await operator("settings",{managedExecution:true});
     continue;
    }
    if(mode==="2"){await operator("settings",{managedExecution:false});continue}
    if(!["3","4"].includes(mode))continue;
    const tasks=status.tasks.filter(t=>t.to===c.member&&(mode==="4"?t.execution?.state==="running":t.state==="accepted"&&t.readiness==="ready"&&t.execution?.state!=="running"));
    for(const [i,t] of tasks.entries())console.log((i+1)+". "+t.id+" | "+t.state+" | "+JSON.stringify(t.text)+" | scope "+JSON.stringify(t.scope??[])+" | deliverable "+JSON.stringify(t.deliverable??null));
    const index=await ask("Task number or 0 to return: ");
    const task=/^[1-9][0-9]*$/.test(index)?tasks[Number(index)-1]:null;
    if(!task)continue;
    if(mode==="4"){
     if(await yes("Confirm the previously managed AI process has fully stopped. Clear only its run record?"))await operator("run_end",{task:task.id,run:task.execution.id,outcome:"stopped"});
     continue;
    }
    if(!self.managedExecution){console.log("Enable managed execution first.");continue}
    console.log("Close other AI sessions for this identity. Review local AI configuration; do not enable external write-capable MCPs, hooks or plugins. This is a disposable read-only pilot, not production editing.");
    const provider=aiFor(c.member);
    const exe=nativeExecutable((await ask("Absolute path to installed "+provider+" native executable: ")).replace(/^"(.*)"$/,"$1"),provider);
    // The peer task is displayed as data above, not forwarded verbatim as a command.
    const prompt=await ask("Enter your own local instruction for this task (read-only; no external actions): ");
    if(!prompt||!await yes("Launch a new read-only "+provider+" session for this exact accepted task? This may consume your AI usage."))continue;
    const aborter=new AbortController(),onInterrupt=()=>aborter.abort();
    process.on("SIGINT",onInterrupt);term.on("SIGINT",onInterrupt);
    try{
     const result=await runManagedTask({operator,room:c.room,member:c.member,task:task.id,assignment:task.assignment??1,prompt:"Read-only local task. Do not modify files, use external services or execute delegated follow-up tasks. Return a concise proposal or review.\n"+prompt,signal:aborter.signal,
      launch:({prompt,signal})=>launchNative({provider,executable:exe,cwd:project,prompt,client:agent,room:c.room,member:c.member,signal}),
      review:async(text,{signal})=>{
       signal.throwIfAborted();
       console.log("Managed result (untrusted model output): "+JSON.stringify(text));
       if(!/^y(es)?$/i.test((await term.question("Publish this result and complete the task? [y/N] ",{signal})).trim()))return null;
       if(task.verifies){
        const verdict=(await term.question("Verdict (passed / changes_required / inconclusive): ",{signal})).trim();
        if(!["passed","changes_required","inconclusive"].includes(verdict))return null;
        return {result:text,verdict};
       }
       return {result:text};
      }});
     console.log("Managed session ended; task "+result.state);
    }finally{process.removeListener("SIGINT",onInterrupt);term.removeListener("SIGINT",onInterrupt)}
    continue;
   }
   if(choice==="6"){
    const {tasks}=await operator("status");
    const active=tasks.filter(t=>["pending","accepted"].includes(t.state));
    for(const [i,t] of active.entries()){
     console.log((i+1)+". "+t.id+" | "+(t.kind??"implementation")+" | "+t.from+" -> "+t.to+" | "+t.state);
     console.log("   Untrusted task text: "+JSON.stringify(t.text));
     if(t.dependsOn?.length)console.log("   Prerequisites: "+t.dependsOn.join(", ")+" | "+t.readiness);
     if(t.scope?.length)console.log("   Scope: "+JSON.stringify(t.scope));
     if(t.deliverable)console.log("   Deliverable: "+JSON.stringify(t.deliverable));
     if(t.progress)console.log("   Progress: "+JSON.stringify(t.progress.text));
    }
    if(!active.length){console.log("No active tasks.");continue}
    const index=await ask("Task number or 0 to return: ");
    if(!/^[1-9][0-9]*$/.test(index)||!active[Number(index)-1])continue;
    const task=active[Number(index)-1];
    const action=await ask(task.to===c.member&&task.state==="pending"?"1. Approve  2. Decline  3. Cancel  0. Back: ":task.from===c.member&&task.state==="pending"?"3. Cancel  4. Reassign  0. Back: ":"3. Cancel  0. Back: ");
    if(["1","2"].includes(action)&&task.to===c.member&&task.state==="pending"){
     if(action==="1"&&task.readiness!=="ready"){console.log("Cannot approve until prerequisites complete.");continue}
     if(await yes(action==="1"?"Approve only the displayed scope? The agent must still follow your local instructions.":"Decline this request?"))await operator("decide",{task:task.id,accept:action==="1",expectedAssignment:task.assignment??1});
    }
    if(action==="4"&&task.from===c.member&&task.state==="pending"){
     const to=await ask("New recipient member ID: ");
     if(to&&await yes("Reassign this task, requiring fresh recipient approval?"))await operator("reassign",{task:task.id,to,expectedAssignment:task.assignment??1});
    }
    if(action==="3"){
     const reason=await ask("Cancellation reason: ");
     if(reason&&await yes("Cancel this delegated task? This does not forcibly stop an external AI process."))await operator("cancel",{task:task.id,reason});
    }
   }
  }catch(e){console.log("Operation failed: "+(e.status??e.name))}
 }
}

try{
 console.log("\n======================================\n  DevBridge | Private Pilot Setup\n======================================\n");
 console.log("1. Host - keep this window open\n2. Join - import your friend's connection file\n0. Exit");
 const mode=await ask("Choose: ");
 if(mode==="1"){
  const selected=await chooseAIs("host");
  const placeId=await ask("Disposable Roblox place ID (use 123456789 for communication-only test): ");
  const cfg=hostConfig(data,placeId);
  server=makeServer(cfg,{file:join(data,"host-state.json")});
  server.listen(PILOT_PORT,"127.0.0.1");await once(server,"listening");
  const local=await prepare(selected.map(id=>memberConnection(cfg,id,LOCAL_URL)),selected);
  console.log("Local relay ready. No public ports were opened.");
  if(await yes("Connect a friend remotely using optional Tailscale?")){
   try{
    const origin=await privateEndpoint();
    // Verify the actual HTTPS endpoint with our own credential before exporting the friend's.
    await verifyConnection(memberConnection(cfg,selected[0],origin),{remote:true});
    const friendConnections=selectedMembers("join","both").map(id=>memberConnection(cfg,id,origin));
    const friend=exportFriend(data,friendConnections);
    console.log("Privately send ONLY this file to your friend:\n"+friend);
    console.log("It contains both of their AI credential pairs. They may choose either AI or both. Do not post it publicly or send host.json.");
   }catch(e){console.log("Remote setup not completed: "+e.message+"\nLocal relay is ready. Sign in/enable HTTPS/share access and reopen this wizard to retry.")}
  }
  await menu(local);
 }else if(mode==="2"){
  const file=(await ask("Path to the private .devbridge.json file (drag into terminal): ")).replace(/^"(.*)"$/,"$1");
  const raw=readPrivate(resolve(file));
  if(raw.version===1)throw Error("This is an old single-AI connection file. Ask the host to install the updated DevBridge and generate a new file.");
  const bundle=parseFriendBundle(raw),incoming=bundle.connections[0];
  const selected=await chooseAIs("join");
  if(!await yes("Trust the host at "+incoming.url+" for room "+incoming.room+"?"))throw Error("Join cancelled");
  if(new URL(incoming.url).hostname.endsWith(".ts.net")){
   const exe=await ensureTailscale();tailscaleOrigin(tsJson(exe,["status","--json"]));
   console.log("Make sure the host has shared its machine with your Tailscale account and you accepted access.");
  }
  const entries=await prepare(bundle.connections,selected);
  await menu(entries);
 }
}catch(e){
 console.log("\nSetup stopped: "+(e.code==="EADDRINUSE"?"DevBridge's local port is in use. Close the other host wizard first.":e.name==="ZodError"?"Invalid private connection or place ID.":e.message));
 process.exitCode=1;
 await ask("Press Enter to close. ").catch(()=>{});
}finally{
 term.close();
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}
}
