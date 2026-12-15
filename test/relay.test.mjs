import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {createRelay} from "../src/relay.mjs";
import {makeServer} from "../src/server.mjs";
import {makeClient} from "../src/client.mjs";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
const config={room:"test",placeId:"123",members:[{id:"claude",agentToken:"a".repeat(32),operatorToken:"b".repeat(32)},{id:"codex",agentToken:"c".repeat(32),operatorToken:"d".repeat(32)},{id:"third",agentToken:"e".repeat(32),operatorToken:"f".repeat(32)}]};
const [c,x,z]=config.members;
const path=["ServerScriptService","Combat"];
const throwsStatus=(fn,status)=>assert.throws(fn,e=>e.status===status);
test("identity, private inbox and replay",()=>{
 const {act}=createRelay(config);
 throwsStatus(()=>act("wrong","status"),401);
 throwsStatus(()=>act(c.agentToken,"send",{to:x.id,text:"test",from:x.id}),400);
 const e=act(c.agentToken,"send",{to:x.id,text:"Combat uses inventory"});
 assert.equal(e.from,c.id);
 assert.equal(act(x.agentToken,"inbox").events[0].data.text,"Combat uses inventory");
 assert.deepEqual(act(z.agentToken,"inbox").events,[]);
 assert.deepEqual(act(x.agentToken,"inbox",{after:e.seq}).events,[]);
 const back=act(x.agentToken,"send",{to:c.id,text:"Agreed"});
 assert.equal(act(c.agentToken,"inbox").events[0].seq,back.seq);
});
test("atomic multi-path reservations, ancestry, ownership and expiry",()=>{
 let t=1000;const {act}=createRelay(config,{now:()=>t});
 const l=act(c.agentToken,"reserve",{paths:[path],ttl:10});
 throwsStatus(()=>act(x.agentToken,"reserve",{paths:[["Workspace"],[...path,"Damage"]]}),409);
 assert.equal(act(x.agentToken,"status").leases.length,1);
 throwsStatus(()=>act(x.agentToken,"reserve",{paths:[["ServerScriptService"]]}),409);
 throwsStatus(()=>act(x.agentToken,"release",{lease:l.id}),404);
 act(x.agentToken,"reserve",{paths:[["ServerScriptService","CombatV2"]]});
 act(c.agentToken,"renew",{lease:l.id,ttl:20});
 t+=10001;
 throwsStatus(()=>act(x.agentToken,"reserve",{paths:[path]}),409);
 t+=10000;
 assert.equal(act(x.agentToken,"reserve",{paths:[path]}).owner,x.id);
 throwsStatus(()=>act(c.agentToken,"renew",{lease:l.id}),404);
});
test("delegation disabled by default; human approvals cannot be forged",()=>{
 const {act}=createRelay(config);
 const request=()=>act(c.agentToken,"request",{to:x.id,text:"Implement inventory"});
 throwsStatus(request,403);
 throwsStatus(()=>act(x.agentToken,"settings",{delegation:"auto"}),403);
 act(x.operatorToken,"settings",{delegation:"ask"});
 const task=request();assert.equal(task.state,"pending");
 throwsStatus(()=>act(x.agentToken,"decide",{task:task.id,accept:true}),403);
 throwsStatus(()=>act(c.operatorToken,"decide",{task:task.id,accept:true}),409);
 throwsStatus(()=>act(x.agentToken,"complete",{task:task.id,result:"done"}),409);
 act(x.operatorToken,"decide",{task:task.id,accept:true});
 act(x.agentToken,"complete",{task:task.id,result:"done"});
 assert.equal(act(c.agentToken,"inbox").events.at(-1).kind,"task_completed");
 const next=request();
 act(x.operatorToken,"settings",{delegation:"disabled"});
 assert.equal(act(x.agentToken,"status").tasks.find(t=>t.id===next.id).state,"declined");
 throwsStatus(request,403);
});
test("idle mode, pause and coordination independent of reservations",()=>{
 const {act}=createRelay(config);
 act(x.operatorToken,"settings",{delegation:"idle"});
 const req=()=>act(c.agentToken,"request",{to:x.id,text:"Help"});
 assert.equal(req().state,"pending");
 act(x.agentToken,"busy",{busy:false});
 assert.equal(req().state,"accepted");
 act(x.operatorToken,"settings",{paused:true});
 throwsStatus(req,403);
 throwsStatus(()=>act(x.agentToken,"reserve",{paths:[path]}),409);
 act(x.operatorToken,"settings",{paused:false,coordination:false});
 throwsStatus(()=>act(c.agentToken,"send",{to:x.id,text:"test"}),409);
 assert.equal(act(x.agentToken,"reserve",{paths:[path]}).owner,x.id);
});
test("durable restart preserves messages, locks and permissions; foreign place fails",()=>{
 const dir=mkdtempSync(join(tmpdir(),"devbridge-"));
 try{
  const file=join(dir,"state.json");
  const a=createRelay(config,{file}).act;
  a(c.agentToken,"announce",{summary:"Combat",paths:[path]});
  a(c.agentToken,"reserve",{paths:[path]});
  a(x.operatorToken,"settings",{delegation:"ask"});
  const b=createRelay(config,{file}).act;
  assert.equal(b(x.agentToken,"inbox").events[0].kind,"plan");
  assert.equal(b(x.agentToken,"status").members.codex.delegation,"ask");
  throwsStatus(()=>b(x.agentToken,"reserve",{paths:[path]}),409);
  assert.throws(()=>createRelay({...config,placeId:"321"},{file}),/another project/);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test("HTTP concurrent reservations allow only one winner; stdio MCP exchanges real messages",async()=>{
 const server=makeServer(config);
 server.listen(0,"127.0.0.1");await once(server,"listening");
 const url="http://127.0.0.1:"+server.address().port;
 const ca=makeClient({url,token:c.agentToken}),xb=makeClient({url,token:x.agentToken});
 const clients=[];
 try{
  const result=await Promise.allSettled([ca("reserve",{paths:[path]}),xb("reserve",{paths:[path]})]);
  assert.equal(result.filter(r=>r.status==="fulfilled").length,1);
  assert.match(result.find(r=>r.status==="rejected").reason.message,/409/);
  for(const member of [c,x]){
   const client=new Client({name:"test-"+member.id,version:"1.0.0"});
   clients.push(client);
   await client.connect(new StdioClientTransport({command:process.execPath,args:["src/mcp.mjs"],env:{...process.env,DEVBRIDGE_URL:url,DEVBRIDGE_AGENT_TOKEN:member.agentToken}}));
   const tools=await client.listTools();
   assert.equal(tools.tools.length,15);
   assert.ok(!tools.tools.some(t=>t.name.includes("settings")||t.name.includes("decide")));
  }
  const msg=await clients[0].callTool({name:"devbridge_send",arguments:{to:x.id,text:"Hello from Claude"}});
  assert.ok(!msg.isError,JSON.stringify(msg));
  const inbox=await clients[1].callTool({name:"devbridge_inbox",arguments:{}});
  assert.equal(JSON.parse(inbox.content[0].text).events[0].data.text,"Hello from Claude");
  await assert.rejects(makeClient({url,token:"invalid"})("status"),/401/);
  assert.throws(()=>makeClient({url:"http://example.com",token:"abc"}),/HTTPS/);
 }finally{
  await Promise.allSettled(clients.map(c=>c.close()));await new Promise(resolve=>server.close(resolve));
 }
});