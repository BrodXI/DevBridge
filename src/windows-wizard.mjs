import {createInterface} from "node:readline/promises";
import {existsSync,mkdirSync} from "node:fs";
import {join,dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {makeServer} from "./server.mjs";
import {makeClient} from "./client.mjs";
import {hostConfig,memberConnection,verifyConnection,readPrivate,saveConnection,exportFriend,configureProject,LOCAL_URL,PILOT_PORT,SERVE_PORT,tailscaleOrigin,servePlan,parseConnection} from "./installer-setup.mjs";
const here=dirname(fileURLToPath(import.meta.url));
if(process.argv[2]==="--self-test"){
 console.log("DevBridge bundled runtime and dependencies OK: "+process.version);
 process.exit(0);
}
if(process.platform!=="win32"||!process.env.LOCALAPPDATA||!process.stdin.isTTY)throw Error("Open DevBridge from the Windows Start menu in an interactive terminal");
const data=join(process.env.LOCALAPPDATA,"DevBridgeData");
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
async function menu(c,project){
 const agent=makeClient({url:c.url,token:c.agentToken}),operator=makeClient({url:c.url,token:c.operatorToken});
 const peer=c.member==="claude"?"codex":"claude";
 console.log("\nConnected as "+c.member+" in "+c.room);
 console.log("Pilot project: "+project);
 console.log("The AI client must be installed and signed in separately. Restart it in this isolated project and approve only the reviewed DevBridge MCP configuration.");
 if(c.member==="claude")console.log('In that directory run: claude --dangerously-load-development-channels server:devbridge (reviewed development channel only).');
 else console.log('For managed active-turn testing, see the installed Native integration guide; ordinary Codex MCP is available from this project.');
 console.log("Do not enable other write-capable MCPs or use your real game. Delegation is disabled by default.");
 while(true){
  const choice=await ask("\n1. Check connection  2. Send test message  3. Read inbox  4. Delegation ask/off  5. Show project folder  0. Exit\nChoose: ");
  if(choice==="0")return;
  try{
   if(choice==="1"){const s=await agent("status");console.log("Room "+s.room+" | place "+s.placeId+" | peer "+(s.members[peer]?.online?"recently connected":"not recently connected"))}
   if(choice==="2"){const message=await ask("Test message (not an AI instruction): ");if(message)console.log("Sent event #"+(await agent("send",{to:peer,text:message})).seq)}
   if(choice==="3"){const {events}=await agent("inbox");for(const e of events)console.log("#"+e.seq+" "+e.kind+" from "+e.from+": "+JSON.stringify(e.data));if(!events.length)console.log("Inbox empty. This view does not acknowledge events.")}
   if(choice==="4"){const choice=await ask("Type ask for human approval, or disabled: ");if(["ask","disabled"].includes(choice))await operator("settings",{delegation:choice});console.log("No automatic delegation enabled.")}
   if(choice==="5")await run("explorer.exe",[project]).catch(()=>{console.log(project)});
  }catch(e){console.log("Operation failed: "+(e.status??e.name))}
 }
}
try{
 console.log("\n======================================\n  DevBridge | Private Pilot Setup\n======================================\n");
 console.log("1. Host (Claude) - keep this window open\n2. Join (Codex) - import your friend's connection file\n0. Exit");
 const mode=await ask("Choose: ");
 if(mode==="1"){
  const placeId=await ask("Disposable Roblox place ID (use 123456789 for communication-only test): ");
  const cfg=hostConfig(data,placeId);
  server=makeServer(cfg,{file:join(data,"host-state.json")});
  server.listen(PILOT_PORT,"127.0.0.1");await once(server,"listening");
  const local=await verifyConnection(memberConnection(cfg,"claude",LOCAL_URL));
  const file=saveConnection(data,local);
  const project=configureProject(data,local,process.execPath,wrapper);
  console.log("Local relay ready. No public ports were opened.");
  if(await yes("Connect a friend remotely using optional Tailscale?")){
   try{
    const origin=await privateEndpoint();
    // Verify the actual HTTPS endpoint with our own credential before exporting the friend's.
    await verifyConnection(memberConnection(cfg,"claude",origin),{remote:true});
    const friend=exportFriend(data,memberConnection(cfg,"codex",origin));
    console.log("Privately send ONLY this file to your friend:\n"+friend);
    console.log("It contains their secret credentials. Do not post it publicly or send host.json.");
   }catch(e){console.log("Remote setup not completed: "+e.message+"\nLocal relay is ready. Sign in/enable HTTPS/share access and reopen this wizard to retry.")}
  }
  await menu(local,project);
 }else if(mode==="2"){
  const file=(await ask("Path to the private .devbridge.json file (drag into terminal): ")).replace(/^"(.*)"$/,"$1");
  const incoming=parseConnection(readPrivate(resolve(file)),{remote:true});
  if(incoming.member!=="codex")throw Error("Expected friend/Codex connection file");
  if(!await yes("Trust the host at "+incoming.url+" for room "+incoming.room+"?"))throw Error("Join cancelled");
  if(new URL(incoming.url).hostname.endsWith(".ts.net")){
   const exe=await ensureTailscale();tailscaleOrigin(tsJson(exe,["status","--json"]));
   console.log("Make sure the host has shared its machine with your Tailscale account and you accepted access.");
  }
  const connection=await verifyConnection(incoming,{remote:true});
  saveConnection(data,connection);
  const project=configureProject(data,connection,process.execPath,wrapper);
  await menu(connection,project);
 }
}catch(e){
 console.log("\nSetup stopped: "+(e.code==="EADDRINUSE"?"DevBridge's local port is in use. Close the other host wizard first.":e.name==="ZodError"?"Invalid private connection or place ID.":e.message));
 process.exitCode=1;
 await ask("Press Enter to close. ").catch(()=>{});
}finally{
 term.close();
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}
}
