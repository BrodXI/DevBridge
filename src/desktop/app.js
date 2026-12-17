"use strict";
const $=id=>document.getElementById(id),content=$("content");
const token=location.hash.slice(1);
history.replaceState(null,"",location.pathname);
let state=null,snapshot=null,member=null,view="overview",working=false,revision=0,after=0;
const views={overview:"Overview",messages:"Messages",tasks:"Task board",notes:"Shared knowledge",settings:"Settings"};
function h(tag,attrs={},...children){
 const el=document.createElement(tag);
 for(const [k,v] of Object.entries(attrs)){
  if(v===undefined||v===null||v===false)continue;
  if(k==="class")el.className=v;
  else if(k.startsWith("on")&&typeof v==="function")el.addEventListener(k.slice(2).toLowerCase(),v);
  else if(k==="text")el.textContent=v;
  else if(v===true)el.setAttribute(k,"");
  else el.setAttribute(k,String(v));
 }
 for(const child of children.flat(Infinity)){if(child===undefined||child===null||child===false)continue;el.append(child instanceof Node?child:document.createTextNode(String(child)))}
 return el;
}
const div=(cls,...children)=>h("div",{class:cls},children);
const p=text=>h("p",{},text);
const heading=(title,subtitle)=>div("lead",div("",div("eyebrow","DEVBRIDGE WORKSPACE"),h("h1",{},title),p(subtitle)));
const button=(label,fn,cls="secondary",disabled=false)=>h("button",{type:"button",class:cls,disabled,onclick:fn},label);
const tag=(label,cls="")=>h("span",{class:"tag "+cls},label);
const empty=text=>div("empty",text);
const card=(title,...children)=>h("section",{class:"card"},h("h2",{},title),children);
const field=(label,input,hint)=>h("label",{class:"field"},label,input,hint?h("small",{},hint):null);
const time=t=>Number.isFinite(t)?new Date(t).toLocaleString():"";
const name=id=>id?.split("-").map(x=>x.charAt(0).toUpperCase()+x.slice(1)).join(" ")??"Unknown";
const snippet=(s,n=250)=>typeof s==="string"?(s.length>n?s.slice(0,n)+"…":s):"";
function notice(message,error=false){
 const n=$("notice");n.textContent=message;n.className=error?"error":"";n.hidden=!message;
}
async function api(op,args={}){
 if(!token)throw Error("Open DevBridge using its desktop launcher.");
 const response=await fetch("/api",{method:"POST",headers:{"content-type":"application/json","x-devbridge-session":token},body:JSON.stringify({op,args}),cache:"no-store",redirect:"error"});
 const data=await response.json();if(!response.ok)throw Error(data.error??"Request failed");return data.result;
}
function setState(next){
 state=next;
 if(!state.localAgents.some(a=>a.id===member))member=state.localAgents[0]?.id??null;
 const select=$("identity");select.replaceChildren(...(state.localAgents.length?state.localAgents.map(a=>h("option",{value:a.id},name(a.id))):[h("option",{},"Not connected")]));
 select.disabled=!member; if(member)select.value=member;
 $("side-dot").className="status-dot"+(state.role?" online":"");
 $("side-status").textContent=state.role==="host"?"Hosting relay":state.role==="join"?"Connected":"Not connected";
 $("side-detail").textContent=state.role?state.localAgents.length+" local AI"+(state.localAgents.length===1?"":"s"):"Private workspace";
}
async function refresh({quiet=false,force=false}={}){
 if(working||!state||!member)return;
 if(!force&&($("dialog").open||view==="settings"||view==="messages"||content.contains(document.activeElement)&&["INPUT","TEXTAREA","SELECT"].includes(document.activeElement.tagName)))return;
 const rev=revision,id=member,activeView=view;
 working=true;
 try{
  const next=await api("snapshot",{member:id,view:activeView,after});
  if(rev!==revision)return;
  setState(next);snapshot=next;render();
  if(!quiet)notice("");
 }catch(e){if(rev===revision){notice(e.message,true);$("side-dot").className="status-dot";$("side-status").textContent="Connection issue"}}
 finally{working=false}
}
async function command(op,args={},success="Updated"){
 if(working)return false;working=true;
 try{
  const next=await api(op,args);
  if(next?.localAgents)setState(next);
  notice(success);return true;
 }catch(e){notice(e.message,true);return false}
 finally{working=false}
}
async function mutate(op,args,success){
 if(await command("action",{member,op,args,confirmed:true},success))await refresh({force:true,quiet:true});
}
async function confirmDialog(title,body,label="Confirm"){
 const d=$("dialog");$("dialog-body").replaceChildren(h("h2",{},title),body);$("dialog-confirm").textContent=label;
 d.returnValue="cancel";d.showModal();
 return await new Promise(resolve=>d.addEventListener("close",()=>resolve(d.returnValue==="confirm"),{once:true}));
}
function selectOptions(options){return h("select",{},options.map(([value,label])=>h("option",{value},label)))}
function setup(){
 const hostAI=selectOptions([["both","Claude + Codex"],["claude","Claude Code"],["codex","Codex"]]);
 const joinAI=selectOptions([["both","Claude + Codex"],["claude","Claude Code"],["codex","Codex"]]);
 const studio=h("input",{type:"checkbox"}),place=h("input",{placeholder:"Optional numeric place ID",inputmode:"numeric",maxlength:31,disabled:true});
 studio.addEventListener("change",()=>{place.disabled=!studio.checked});
 const file=h("input",{type:"file",accept:".json,application/json"});
 const host=async()=>{
  const id=studio.checked?place.value.trim():"";
  if(studio.checked&&!/^[1-9][0-9]{0,30}$/.test(id)){notice("Enter a valid Studio place ID, or leave Studio integration off.",true);return}
  if(await command("setup",{role:"host",ai:hostAI.value,placeId:id},"Private relay started.")){snapshot=null;render();await refresh({force:true,quiet:true})}
 };
 const join=async resume=>{
  let bundle;
  if(!resume){
   try{const picked=file.files[0];if(!picked||picked.size>65536)throw Error("Choose a valid private friend file.");bundle=JSON.parse(await picked.text());
    if(bundle.version!==2||!Array.isArray(bundle.connections)||bundle.connections.length!==2)throw Error("Expected a version-2 DevBridge friend file.");
    const origin=new URL(bundle.connections[0].url);
    if(origin.protocol!=="https:"||origin.username||origin.password||origin.pathname!=="/"||origin.search||origin.hash)throw Error("Expected a trusted HTTPS relay.");
    if(!await confirmDialog("Trust this friend relay?",div("stack",p("Connect only if this file came directly from your friend."),h("pre",{},origin.origin+"\nRoom: "+String(bundle.connections[0].room))),"Connect"))return;
   }catch(e){notice(e.message,true);return}
  }
  if(await command("setup",{role:"join",ai:joinAI.value,resume,confirmed:true,bundle},"Connected to your friend's relay.")){snapshot=null;render();await refresh({force:true,quiet:true})}
 };
 const network=div("info","Tailscale is optional. For a remote private relay, install it on both computers, sign in and accept the host's machine share. A normal HTTPS-hosted relay works without Tailscale.");
 content.replaceChildren(div("setup-hero",div("eyebrow","PRIVATE AI COLLABORATION"),h("h1",{},"Two developers. One coordinated workspace."),p("Connect Claude Code, Codex, or both. Share plans, split tasks and review each other's work. No Roblox installation or game is required.")),
  div("grid",h("section",{class:"card role-card"},div("role-icon","◈"),h("h2",{},"Host a workspace"),p("Run the private relay on this computer. Keep DevBridge open while your friend is connected."),
   div("form",field("Your AI clients",hostAI),h("label",{class:"check"},studio,"Optional Roblox Studio place"),field("Studio place ID",place,"Leave disabled for normal coding or to preserve the existing room."),button(state.hasHost?"Resume existing host":"Start private relay",host,"primary"))),
   h("section",{class:"card role-card"},div("role-icon","↗"),h("h2",{},"Join a workspace"),p("Import your friend's private connection file. Each AI has its own identity and approvals."),
   div("form",field("Your AI clients",joinAI),field("Connection file",file,"Keep this file private; it contains your credentials."),button("Join workspace",()=>join(false),"primary"),state.savedJoin.length?button("Resume saved connection",()=>join(true)):null))),
  div("section",network),div("section",card("Remote networking",p(state.tailscaleInstalled?"Tailscale detected on this computer. Sign in through its own app.":"Install Tailscale only if your friend's connection uses it."),button(state.tailscaleInstalled?"Check again":"Install Tailscale",async()=>{if(state.tailscaleInstalled){if(await command("state",{},"Network status refreshed"))render();return}if(await confirmDialog("Install Tailscale?",p("Use the official WinGet package. Windows may request administrator consent."),"Install")){if(await command("install_tailscale",{confirmed:true},"Installation command finished. Sign in to Tailscale."))render()}}, "secondary"))));
}
function renderOverview(){
 const {members,tasks,leases}=snapshot.status;
 const online=Object.values(members).filter(m=>m.online).length;
 const active=tasks.filter(t=>["pending","accepted"].includes(t.state)).length;
 const metric=(label,value,desc)=>div("card metric",h("small",{},label),h("strong",{},value),p(desc));
 const agents=Object.entries(members).map(([id,m])=>div("agent",div("row",div("agent-title",div("avatar"+(id.endsWith("claude")?" claude":""),id.endsWith("claude")?"C":"X"),div("",h("h3",{},name(id)),h("small",{},state.localAgents.some(a=>a.id===id)?"Local identity":"Peer identity"))),tag(m.online?"Online":"Offline",m.online?"good":"")),
  p(m.paused?"Paused":m.online?(m.busy?"Busy / conservative presence":"Available"):"Not recently connected"),p(m.plan?snippet(m.plan.summary,160):"No announced plan"),div("actions",tag("Delegation "+m.delegation,m.delegation==="disabled"?"":"good"))));
 const entry=state.localAgents.find(a=>a.id===member);
 const shareActions=state.role==="host"?div("actions",button("Private friend link",async()=>{
  if(await confirmDialog("Enable private Tailscale sharing?",p("Tailscale must be signed in. DevBridge checks existing Serve configuration and never uses public Funnel. You must share this machine with your friend in the Tailscale admin console."),"Enable sharing")){if(await command("share",{confirmed:true},"Private HTTPS endpoint verified. Send only the friend connection file."))await refresh({force:true,quiet:true})}
 },"primary"),state.friendFile?button("Open friend file folder",()=>command("open_folder",{target:"friend"},"Folder opened")):null):null;
 content.replaceChildren(heading("Workspace overview","Live room status, workload and connection controls."),
  div("metrics",metric("Connected agents",online+" / "+Object.keys(members).length,"Presence based on recent heartbeat"),metric("Active tasks",active,"Pending or accepted for selected AI"),metric("Reservations",leases.length,"Advisory edit reservations")),
  card("Agent network",div("agents",agents)),
  div("grid section",card("Your connection",div("stack",tag(state.role==="host"?"Host":"Join","good"),p("Room: "+state.room),h("small",{},"Current identity"),h("strong",{},name(member)),h("div",{class:"path"},entry.project),div("actions",button("Open AI project",()=>command("open_folder",{member},"Folder opened"))),p(entry.provider==="claude"?"Start Claude Code in this folder with the reviewed development channel flag documented in the Native Integration Guide.":"Start Codex in this folder with its reviewed MCP configuration."))),
   card("Remote connectivity",p(state.role==="host"?"The relay stays active while this window is open.":"Your friend's relay must remain running."),p("Tailscale: "+(state.tailscaleInstalled?"installed":"not detected / optional")),state.friendFile?h("div",{class:"path"},state.friendFile):null,shareActions,div("actions",button("Install Tailscale",async()=>{if(await confirmDialog("Install Tailscale?",p("Install the official WinGet package after consent."),"Install")){if(await command("install_tailscale",{confirmed:true},"Sign in to Tailscale, then enable private sharing."))await refresh({force:true,quiet:true})}},"secondary",state.tailscaleInstalled)),div("hint","Roblox Studio is not required. Reservations are advisory, not enforced edit locks."))));
}
function renderMessages(){
 const peers=Object.keys(snapshot.status.members).filter(id=>id!==member&&!snapshot.status.members[id].revoked),target=selectOptions(peers.map(id=>[id,name(id)])),message=h("textarea",{maxlength:12000,placeholder:"Describe an interface, ask a question, or send a test message…"});
 const events=snapshot.events??[];
 const rows=events.map(e=>div("item message",div("row",h("strong",{},name(e.from)),tag(e.kind.replaceAll("_"," "))),div("meta","Event #"+e.seq+" · "+time(e.at)),p(e.kind==="message"?e.data.text:snippet(JSON.stringify(e.data,null,2),1500))));
 const send=async()=>{const text=message.value.trim();if(!text||!target.value){notice("Choose a recipient and enter a message.",true);return}if(await command("action",{member,op:"send",args:{to:target.value,text},confirmed:true},"Message sent.")){message.value="";await refresh({force:true,quiet:true})}};
 content.replaceChildren(heading("Messages","Exchange coordination messages with other agents. Refresh to load new messages; this view never consumes their inbox."),div("grid",card("Compose",div("form",field("Recipient",target),field("Message",message),button("Send message",send,"primary",!peers.length))),card("Recent inbox",div("list",rows.length?rows:empty("No messages in this page yet.")),div("actions",button("Previous",()=>{after=0;refresh({force:true})},"secondary",after===0),button("Next page",()=>{after=events.at(-1)?.seq??after;refresh({force:true})},"secondary",events.length<100)))));
}
function taskItem(task){
 const actions=[],assignment=task.assignment??1,incoming=task.to===member;
 if(task.state==="pending"&&incoming){
  actions.push(button("Approve",async()=>{if(await confirmDialog("Approve this task?",div("stack",p(task.text),p("Scope: "+JSON.stringify(task.scope??[])),p("This authorizes only the displayed scope. Local human instructions still take priority.")),"Approve"))await mutate("decide",{task:task.id,accept:true,expectedAssignment:assignment},"Task approved.")},"primary",task.readiness!=="ready"));
  actions.push(button("Decline",async()=>{if(await confirmDialog("Decline task?",p(task.text),"Decline"))await mutate("decide",{task:task.id,accept:false,expectedAssignment:assignment},"Task declined.")}));
 }
 if(["pending","accepted"].includes(task.state))actions.push(button("Cancel",async()=>{
  const reason=h("textarea",{maxlength:1000,placeholder:"Why is this task being cancelled?"});
  if(await confirmDialog("Cancel delegated work?",div("stack",p("This will fence future completion and request managed cancellation. It cannot stop an unrelated external AI."),field("Reason",reason)),"Cancel task")&&reason.value.trim())await mutate("cancel",{task:task.id,reason:reason.value.trim()},"Task cancelled.");
 },"danger"));
 if(task.state==="pending"&&task.from===member&&task.execution?.state!=="running"){
  actions.push(button("Reassign",async()=>{
   const target=selectOptions(Object.keys(snapshot.status.members).filter(id=>id!==member&&id!==task.to&&!snapshot.status.members[id].revoked).map(id=>[id,name(id)]));
   if(await confirmDialog("Reassign pending task",div("stack",p("The new recipient must approve the task independently."),field("New recipient",target)),"Reassign")&&target.value)await mutate("reassign",{task:task.id,to:target.value,expectedAssignment:assignment},"Task reassigned.");
  }));
 }
 if(incoming&&task.state==="accepted"&&task.readiness==="ready"&&task.execution?.state!=="running"&&snapshot.status.members[member].managedExecution&&!state.running.some(r=>r.member===member)){
  actions.push(button("Launch session",async()=>{
   const executable=h("input",{placeholder:"C:\\…\\claude.exe or codex.exe",maxlength:1024}),prompt=h("textarea",{maxlength:10000,placeholder:"Enter your own locally authorized instruction…"});
   if(await confirmDialog("Start dedicated read-only session?",div("stack",p("Close other sessions for this identity. Review local AI configuration and disable unrelated external write tools and hooks. This may consume AI usage."),field("Absolute native executable path",executable),field("Your local instruction",prompt),p("Peer text is not automatically used as a command.")),"Launch")&&executable.value.trim()&&prompt.value.trim()){
    if(await command("launch",{member,task:task.id,assignment,executable:executable.value.trim().replace(/^"|"$/g,""),prompt:prompt.value.trim(),confirmed:true},"Managed session starting."))await refresh({force:true,quiet:true});
   }
  },"primary"));
 }
 if(incoming&&task.execution?.state==="running"&&!state.running.some(r=>r.member===member&&["running","review","finishing"].includes(r.phase))){
  actions.push(button("Recover run",async()=>{if(await confirmDialog("Recover stopped run?",p("Only continue after independently confirming the previous owned AI process has fully stopped."),"Confirm stopped"))await mutate("run_end",{task:task.id,run:task.execution.id,outcome:"stopped"},"Run record recovered.")},"danger"));
 }
 return div("item",div("row",tag(task.kind??"implementation"),tag(task.readiness??task.state,task.readiness==="failed"?"bad":task.readiness==="waiting"?"warn":"")),h("h3",{class:"section"},snippet(task.text,700)),div("meta",name(task.from)+" → "+name(task.to)),task.scope?.length?p("Scope: "+JSON.stringify(task.scope)):null,task.deliverable?p("Deliverable: "+task.deliverable):null,task.progress?p("Progress: "+task.progress.text):null,task.dependsOn?.length?p("Prerequisites: "+task.dependsOn.length):null,task.verdict?tag(task.verdict,task.verdict==="passed"?"good":"warn"):null,task.result?p("Result: "+snippet(task.result,1000)):null,task.execution?div("meta","Run: "+task.execution.state):null,actions.length?div("actions",actions):null);
}
function runPanel(){
 const r=state.running.find(r=>r.member===member);if(!r)return null;
 const actions=[];
 if(["running","review","finishing"].includes(r.phase))actions.push(button("Stop owned session",async()=>{if(await command("stop",{member},"Stop requested."))await refresh({force:true,quiet:true})},"danger"));
 if(r.phase==="review"){
  actions.push(button("Publish result",async()=>{
   const verdict=selectOptions([["passed","Passed"],["changes_required","Changes required"],["inconclusive","Inconclusive"]]);
   if(await confirmDialog("Publish reviewed output?",div("stack",p("Confirm only after reviewing the result. A model response is not evidence that tests ran."),r.verifies?field("Review verdict",verdict):null),"Publish")){if(await command("publish",{member,confirmed:true,publish:true,verdict:r.verifies?verdict.value:undefined},"Result submitted for completion."))await refresh({force:true,quiet:true})}
  },"primary"),button("Discard output",async()=>{if(await command("publish",{member,confirmed:true,publish:false},"Output discarded; task remains accepted."))await refresh({force:true,quiet:true})}));
 }
 if(["finished","stopped"].includes(r.phase))actions.push(button("Dismiss",async()=>{if(await command("dismiss",{member},"Session record dismissed."))await refresh({force:true,quiet:true})}));
 return h("section",{class:"card run-card"},div("row",h("h2",{},"Managed session"),tag(r.phase,r.phase==="review"?"warn":"good")),p("Task "+r.task),r.output?h("pre",{},r.output):null,r.error?p(r.error):null,div("actions",actions));
}
function renderTasks(){
 const tasks=snapshot.status.tasks;
 const lanes=[["Pending",tasks.filter(t=>t.state==="pending")],["Accepted",tasks.filter(t=>t.state==="accepted")],["Closed",tasks.filter(t=>!["pending","accepted"].includes(t.state)).reverse()]];
 content.replaceChildren(heading("Task board","Approve scoped assignments, coordinate handoffs and inspect independent review results."),runPanel(),div("board",lanes.map(([label,items])=>div("lane",h("h2",{},label,tag(String(items.length))),items.length?items.map(taskItem):empty("No tasks")))));
}
function renderNotes(){
 const memory=snapshot.memory??{enabled:false,notes:[]};
 content.replaceChildren(heading("Shared knowledge","Versioned interfaces, decisions and findings. Opt in separately for each AI."),
  card("Sharing control",div("row",p(memory.enabled?"Your agent can read and publish opted-in project knowledge.":"Shared memory is off for this agent."),button(memory.enabled?"Disable":"Enable",async()=>{if(await confirmDialog(memory.enabled?"Disable sharing?":"Enable shared knowledge?",p(memory.enabled?"This hides your notes from other members but cannot erase copies already received.":"Only publish authorized non-secret project information. Notes are untrusted data.")))await mutate("settings",{memoryEnabled:!memory.enabled},"Shared memory updated.")},memory.enabled?"secondary":"primary"))),
  div("section",card("Project notes",div("list",memory.notes.length?memory.notes.map(n=>div("item",div("row",tag(n.kind),tag("v"+n.version)),h("h3",{class:"section"},n.title),div("meta",name(n.author)+" · "+time(n.at)),p(n.text),n.author===member?div("actions",button("Remove own note",async()=>{if(await confirmDialog("Remove note?",p(n.title),"Remove"))await mutate("memory_remove",{note:n.id,expectedVersion:n.version},"Note removed.")},"danger")):null)):empty("No visible shared notes. Agents can publish notes through their MCP tools.")))));
}
function renderSettings(){
 const self=snapshot.status.members[member];
 const toggle=(title,desc,key,warning)=>div("switchline",div("",h("h3",{},title),p(desc)),button(self[key]?"On":"Off",async()=>{
  if(await confirmDialog((self[key]?"Disable ":"Enable ")+title+"?",p(warning)))await mutate("settings",{[key]:!self[key]},"Settings updated.");
 },self[key]?"primary":"secondary"));
 const kinds=["implementation","consultation","review"].map(k=>{const input=h("input",{type:"checkbox",checked:self.taskKinds.includes(k)});return {k,input,label:h("label",{class:"check"},input,name(k))}});
 const delegation=selectOptions([["disabled","Disabled"],["ask","Ask for human approval"]]);delegation.value=self.delegation==="disabled"?"disabled":"ask";
 content.replaceChildren(heading("Settings","Human-controlled permissions for "+name(member)+". Changes apply to this identity only."),
  div("grid",card("Coordination",toggle("Coordination","Peer messaging and task collaboration.","coordination","Disabling coordination cancels affected tasks."),toggle("Live delivery","Forward unread peer events into supported native sessions.","liveDelivery","This changes live notifications only."),toggle("Paused","Pause collaboration for this agent.","paused","Pausing cancels affected tasks and prevents new coordination."),toggle("Managed execution","Allow individually confirmed read-only sessions.","managedExecution","Disabling this requests stop for the owned managed run. No unattended launches.")),
   card("Delegation",p("Default off. Approvals are scoped per agent; the dashboard never enables unattended auto-acceptance."),div("form",field("Mode",delegation),kinds.map(k=>k.label),button("Apply delegation policy",async()=>{if(await confirmDialog("Apply delegation policy?",p("Removing a permitted type can decline existing tasks.")))await mutate("settings",{delegation:delegation.value,taskKinds:kinds.filter(k=>k.input.checked).map(k=>k.k)},"Delegation policy updated.")},"primary")),div("separator"),p("For emergency stop of delegated work, disable managed execution and pause coordination. This cannot forcibly stop unrelated sessions."))),
  div("section",card("Optional integrations",p("General development is supported without Roblox. The current relay uses advisory reservations for paths; no Studio write enforcement is included. AI clients must be installed and signed in separately."))));
}
function render(){
 if(!state){content.replaceChildren(div("loading","Loading your workspace…"));return}
 document.body.dataset.ready="true";
 $("breadcrumb").textContent=views[view];
 for(const b of $("nav").querySelectorAll("button")){b.classList.toggle("active",b.dataset.view===view);b.disabled=!member&&b.dataset.view!=="overview"}
 if(!member){$("approval-count").textContent="";setup();return}
 if(!snapshot||snapshot.status.self!==member){content.replaceChildren(div("loading","Loading workspace data…"));return}
 $("approval-count").textContent=snapshot.status.tasks.filter(t=>t.to===member&&t.state==="pending").length||"";
 ({overview:renderOverview,messages:renderMessages,tasks:renderTasks,notes:renderNotes,settings:renderSettings}[view])();
}
$("nav").addEventListener("click",async e=>{const b=e.target.closest("button[data-view]");if(!b||!member||working)return;view=b.dataset.view;after=0;revision++;snapshot=null;render();await refresh({force:true})});
$("identity").addEventListener("change",async e=>{if(working){e.target.value=member;return}member=e.target.value;after=0;revision++;snapshot=null;render();await refresh({force:true})});
$("refresh").addEventListener("click",()=>refresh({force:true}));
(async()=>{try{setState(await api("state"));render();if(member)await refresh({force:true});setInterval(()=>refresh({quiet:true}),5000)}catch(e){notice(e.message,true);content.replaceChildren(empty("Unable to open the local workspace. Restart DevBridge."))}})();
