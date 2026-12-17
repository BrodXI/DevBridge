import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:net";
import {request} from "node:http";
import {startDashboard} from "../src/desktop/server.mjs";
import {createController} from "../src/desktop/controller.mjs";
import {makeClient} from "../src/client.mjs";
async function availablePort(){
 const s=createServer();await new Promise((resolve,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",resolve)});
 const port=s.address().port;await new Promise(resolve=>s.close(resolve));return port;
}
test("desktop controller starts a general workspace, keeps credentials private and supports human controls", {timeout:20000},async()=>{
 const data=mkdtempSync(join(tmpdir(),"devbridge-desktop-")),port=await availablePort();
 const controller=createController({data,port});
 const dash=await startDashboard({controller});
 const headers={"content-type":"application/json",origin:dash.origin,"x-devbridge-session":dash.token};
 async function api(op,args={},expected=200){
  const res=await fetch(dash.origin+"/api",{method:"POST",headers,body:JSON.stringify({op,args})});
  const body=await res.json();assert.equal(res.status,expected,JSON.stringify(body));return body.result??body;
 }
 try{
  const initial=await api("state");assert.equal(initial.role,null);assert.deepEqual(initial.localAgents,[]);
  const hosted=await api("setup",{role:"host",ai:"both",placeId:""});
  assert.equal(hosted.role,"host");assert.equal(hosted.localAgents.length,2);assert.equal(hosted.placeId,"123456789");
  const local=JSON.parse(readFileSync(join(data,"host.json"),"utf8"));
  const serialized=JSON.stringify(hosted);
  for(const m of local.members)for(const secret of [m.agentToken,m.operatorToken])assert.equal(serialized.includes(secret),false);
  const member="host-claude",peer="join-codex";
  const agent=makeClient({url:"http://127.0.0.1:"+port,token:local.members.find(m=>m.id===peer).agentToken});
  await api("action",{member,op:"settings",args:{delegation:"ask",taskKinds:["consultation"]},confirmed:true});
  const task=await agent("request",{to:member,text:"Review protocol design",kind:"consultation"});
  let view=await api("snapshot",{member,view:"tasks"});
  assert.equal(view.status.tasks.find(t=>t.id===task.id).state,"pending");
  await api("action",{member,op:"decide",args:{task:task.id,accept:true,expectedAssignment:task.assignment??1},confirmed:true});
  view=await api("snapshot",{member,view:"tasks"});assert.equal(view.status.tasks.find(t=>t.id===task.id).state,"accepted");
  await agent("send",{to:member,text:"<img src=x onerror=alert(1)>"});
  view=await api("snapshot",{member,view:"messages"});assert.ok(view.events.some(e=>e.data.text==="<img src=x onerror=alert(1)>"));
  await api("action",{member,op:"send",args:{to:peer,text:"Hello from dashboard"},confirmed:true});
  assert.ok((await agent("inbox")).events.some(e=>e.data.text==="Hello from dashboard"));
  await api("action",{member,op:"settings",args:{memoryEnabled:true},confirmed:true});
  view=await api("snapshot",{member,view:"notes"});assert.equal(view.memory.enabled,true);
  await api("action",{member,op:"settings",args:{delegation:"auto"},confirmed:true},400);
  await api("action",{member:peer,op:"settings",args:{paused:true},confirmed:true},404);
  await api("action",{member,op:"settings",args:{paused:true}},400);
  await api("action",{member,op:"run_end",args:{task:task.id,run:"test",outcome:"finished",result:"no"},confirmed:true},400);
  await api("setup",{role:"host",ai:"both"},400);
 }finally{await dash.close();rmSync(data,{recursive:true,force:true})}
});
test("dashboard uses explicit same-origin session authorization and fixed static routes",async()=>{
 const controller={async command(op){assert.equal(op,"state");return {ok:true}},async close(){}};
 const dash=await startDashboard({controller});
 try{
  const headers={"content-type":"application/json",origin:dash.origin,"x-devbridge-session":dash.token};
  for(const patch of [{origin:"https://evil.example"},{"x-devbridge-session":"wrong"},{origin:"null"}]){
   const res=await fetch(dash.origin+"/api",{method:"POST",headers:{...headers,...patch},body:'{"op":"state"}'});
   assert.equal(res.status,403);assert.equal(res.headers.get("access-control-allow-origin"),null);
  }
  // Node fetch normalizes Host. Test the real received header via the low-level HTTP client.
  const spoofed=await new Promise((resolve,reject)=>{
   const req=request(dash.origin+"/api",{method:"POST",headers:{...headers,host:"evil.example"}},res=>{res.resume();resolve(res.statusCode)});
   req.on("error",reject);req.end('{"op":"state"}');
  });
  assert.equal(spoofed,403);
  const unauthorized=await fetch(dash.origin+"/api",{method:"POST",headers:{"content-type":"application/json"},body:'{"op":"state"}'});
  assert.equal(unauthorized.status,403);
  const good=await fetch(dash.origin+"/api",{method:"POST",headers,body:'{"op":"state"}'});assert.equal(good.status,200);
  const html=await fetch(dash.origin);assert.match(await html.text(),/DevBridge/);
  assert.match(html.headers.get("content-security-policy"),/frame-ancestors 'none'/);
  assert.equal(html.headers.get("cache-control"),"no-store");
  const js=await fetch(dash.origin+"/app.js");const code=await js.text();assert.match(code,/createTextNode/);assert.doesNotMatch(code,/\.innerHTML\s*=/);assert.equal(code.includes(dash.token),false);
  assert.equal((await fetch(dash.origin+"/host.json")).status,404);
  assert.equal((await fetch(dash.origin+"/v1/action")).status,404);
 }finally{await dash.close()}
});
test("general setup preserves the preexisting Studio partition and credentials", {timeout:15000},async()=>{
 const data=mkdtempSync(join(tmpdir(),"devbridge-resume-")),port=await availablePort();
 let dash;
 try{
  const first=createController({data,port});dash=await startDashboard({controller:first});
  await first.command("setup",{role:"host",ai:"claude",placeId:"987654321"});
  const old=readFileSync(join(data,"host.json"),"utf8");
  await dash.close();dash=null;
  const next=createController({data,port});dash=await startDashboard({controller:next});
  const resumed=await next.command("setup",{role:"host",ai:"both",placeId:""});
  assert.equal(resumed.placeId,"987654321");
  assert.equal(readFileSync(join(data,"host.json"),"utf8"),old);
 }finally{if(dash)await dash.close();rmSync(data,{recursive:true,force:true})}
});
