import test from "node:test";
import assert from "node:assert/strict";
import {once,EventEmitter} from "node:events";
import {spawn} from "node:child_process";
import {randomUUID,randomBytes} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {z} from "zod";
import pg from "pg";
import {makeServer} from "../src/server.mjs";
import {createPostgresRelay} from "../src/postgres.mjs";
import {makeClient} from "../src/client.mjs";
import {runCodexTurn} from "../src/codex-adapter.mjs";
import {createCodexRpc} from "../src/codex-rpc.mjs";
const notification=z.object({method:z.literal("notifications/claude/channel"),params:z.object({content:z.string(),meta:z.record(z.string(),z.string())})});
const token=()=>randomBytes(32).toString("base64url");
const room=()=>({room:randomUUID(),placeId:(BigInt("0x"+randomBytes(8).toString("hex"))+1n).toString(),members:["claude","codex"].map(id=>({id,agentToken:token(),operatorToken:token()}))});
async function until(fn,ms=8000){
 const deadline=Date.now()+ms;
 do{const value=await fn();if(value)return value;await delay(25)}while(Date.now()<deadline);
 throw Error("Timed out waiting for interoperability milestone");
}
async function scenario(database){
 const config=room(),[claude,codex]=config.members,servers=[],clients=[],turns=[],notices=[],frames=[];
 const stop=new AbortController(),pools=database?[new pg.Pool({connectionString:database}),new pg.Pool({connectionString:database})]:[];
 async function start(pool){
  const relay=pool?await createPostgresRelay(config,{pool}):undefined;
  const server=makeServer(config,{relay});
  servers.push(server);server.listen(0,"127.0.0.1");await once(server,"listening");
  return "http://127.0.0.1:"+server.address().port;
 }
 try{
  const urlA=await start(pools[0]),urlB=database?await start(pools[1]):urlA;
  const a=makeClient({url:urlA,token:claude.agentToken}),b=makeClient({url:urlB,token:codex.agentToken}),operator=makeClient({url:urlB,token:codex.operatorToken});
  async function connect(member,url,channel){
   const mcp=new Client({name:"interoperability-fixture",version:"1"});clients.push(mcp);
   if(channel)mcp.setNotificationHandler(notification,n=>{frames.push(n)});
   await mcp.connect(new StdioClientTransport({command:process.execPath,args:["src/mcp.mjs"],env:{...process.env,DEVBRIDGE_URL:url,DEVBRIDGE_AGENT_TOKEN:member.agentToken,DEVBRIDGE_ROOM:config.room,DEVBRIDGE_MEMBER:member.id,DEVBRIDGE_CLAUDE_CHANNEL:channel?"1":"0",DEVBRIDGE_CODEX_RECEIPTS:channel?"0":"1"}}));
   return mcp;
  }
  let left=await connect(claude,urlA,true);
  const right=await connect(codex,urlB,false);
  async function call(mcp,name,args={}){
   const response=await mcp.callTool({name:"devbridge_"+name,arguments:args});
   assert.ok(!response.isError,JSON.stringify(response));
   return JSON.parse(response.content[0].text);
  }
  async function denied(mcp,name,args={}){
   const response=await mcp.callTool({name:"devbridge_"+name,arguments:args});
   assert.equal(response.isError,true);
  }
  function launch(){
   const child=spawn(process.execPath,["fixtures/codex-app-server.mjs"],{stdio:["pipe","pipe","pipe"]});
   child.stderr.resume();
   const rpc=createCodexRpc(child);
   const run=runCodexTurn({rpc,client:b,room:config.room,member:codex.id,cwd:"disposable",prompt:"Review interface",peerNotices:true,signal:stop.signal,pollMs:100,onNotice:seq=>notices.push(seq)});
   // Own all failures immediately, even before the orchestration awaits completion.
   const outcome=run.then(value=>({value}),error=>({error}));
   turns.push({rpc,outcome});return {rpc,outcome};
  }
  const session=launch();
  await denied(left,"busy",{busy:false});await denied(right,"busy",{busy:false});
  await denied(left,"request",{to:"codex",text:"Unauthorized help"});
  await operator("settings",{delegation:"ask"});
  await operator("settings",{liveDelivery:false});
  const first=await call(left,"send",{to:"codex",text:"Inventory interface v2"});
  await delay(250);assert.equal(notices.length,0);
  await operator("settings",{liveDelivery:true});
  await until(()=>notices.includes(first.seq));
  assert.equal((await b("delivery")).acknowledgedThrough,0);
  await denied(right,"codex_ack",{sequence:first.seq});
  assert.deepEqual((await call(right,"codex_next")).event,first);
  await call(right,"codex_ack",{sequence:first.seq});
  const reply=await call(right,"send",{to:"claude",text:"Combat will use interface v2"});
  const channel=await until(()=>frames.find(f=>f.params.meta.sequence===String(reply.seq)));
  assert.match(channel.params.content,/Combat will use interface v2/);
  assert.equal((await a("delivery")).acknowledgedThrough,0);
  // Disconnect before receipt, reconnect and observe the exact same message.
  await left.close();left=await connect(claude,urlA,true);
  await until(()=>frames.filter(f=>f.params.meta.sequence===String(reply.seq)).length===2);
  await call(left,"channel_ack",{sequence:reply.seq});
  assert.equal((await a("delivery")).acknowledgedThrough,reply.seq);
  const path=[["ServerScriptService","Inventory"]];
  const results=await Promise.allSettled([call(left,"reserve",{paths:path}),call(right,"reserve",{paths:path})]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  const winner=results.findIndex(r=>r.status==="fulfilled");
  await call(winner===0?left:right,"release",{lease:results[winner].value.id});
  const task=await call(left,"request",{to:"codex",text:"Review inventory contract"});
  assert.equal(task.state,"pending");
  await denied(right,"complete",{task:task.id,result:"not authorized"});
  await operator("decide",{task:task.id,accept:true});
  await until(()=>notices.length>=2);
  const item=(await call(right,"codex_next")).event;
  assert.equal(item.kind,"task_request");assert.equal(item.data.id,task.id);
  await call(right,"codex_ack",{sequence:item.seq});
  const status=await call(right,"status");
  assert.equal(status.tasks.find(t=>t.id===task.id).state,"accepted");
  await call(right,"complete",{task:task.id,result:"Fixture review complete"});
  // Human turns end explicitly; no peer event can launch another turn.
  session.rpc.notify("fixture/complete");
  const done=await session.outcome;if(done.error)throw done.error;
  assert.equal(done.value.status,"completed");
  assert.equal((await b("status")).members.codex.busy,true);
  assert.equal(notices.filter(s=>s===first.seq).length,1);
  assert.equal(notices.filter(s=>s===item.seq).length,1);
 }finally{
  stop.abort();for(const turn of turns)turn.rpc.close();
  await Promise.allSettled(turns.map(t=>t.outcome));
  await Promise.allSettled(clients.map(c=>c.close()));
  await Promise.all(servers.map(s=>{s.closeAllConnections();return new Promise(r=>s.close(r))}));
  if(pools.length)try{await pools[0].query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[config.room])}finally{await Promise.all(pools.map(p=>p.end()))}
 }
}
test("Claude channel and managed Codex interoperate over real stdio and HTTP",{timeout:40000},()=>scenario());
test("combined adapters interoperate across PostgreSQL relay replicas",{timeout:40000,skip:!process.env.DEVBRIDGE_TEST_DATABASE_URL},()=>scenario(process.env.DEVBRIDGE_TEST_DATABASE_URL));
test("turn completion interrupts relay rate-limit backoff",{timeout:3000},async()=>{
 const events=new EventEmitter();let closed=false;
 const rpc={events,get closed(){return closed},close(){closed=true},notify(){},async request(method){
  if(method==="initialize")return {};
  if(method==="thread/start")return {thread:{id:"thread"},sandbox:{type:"readOnly"},approvalPolicy:"on-request"};
  if(method==="turn/start")return {turn:{id:"turn",status:"inProgress"}};
  throw Error("Unexpected RPC");
 }};
 const client=async op=>{
  if(op==="status")return {room:"test",self:"codex"};
  if(op==="delivery"){
   setTimeout(()=>events.emit("notification",{method:"turn/completed",params:{threadId:"thread",turn:{id:"turn",status:"completed"}}}),25);
   throw Object.assign(Error("Rate limited"),{status:429});
  }
  return {};
 };
 const result=await runCodexTurn({rpc,client,room:"test",member:"codex",cwd:"disposable",prompt:"Review",peerNotices:true,pollMs:10});
 assert.equal(result.status,"completed");
});
