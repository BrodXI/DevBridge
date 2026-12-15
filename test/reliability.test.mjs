import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {createRelay} from "../src/relay.mjs";
import {makeServer} from "../src/server.mjs";
import {makeClient} from "../src/client.mjs";
const config={room:"test",placeId:"123",members:[{id:"claude",agentToken:"a".repeat(32),operatorToken:"b".repeat(32)},{id:"codex",agentToken:"c".repeat(32),operatorToken:"d".repeat(32)}]};
const [c,x]=config.members;
const throwsStatus=(fn,status)=>assert.throws(fn,e=>e.status===status);
test("successful receipts survive restart, are immutable and scoped to member and role",()=>{
 const dir=mkdtempSync(join(tmpdir(),"devbridge-receipts-"));
 try{
  const file=join(dir,"state.json");let t=100;
  const a=createRelay(config,{file,now:()=>t}).act;
  a(x.operatorToken,"settings",{delegation:"ask"},"settings");
  const first=a(c.agentToken,"request",{to:x.id,text:"Review"},"same-id");
  a(x.operatorToken,"decide",{task:first.id,accept:true},"same-id");
  const b=createRelay(config,{file,now:()=>t}).act;
  assert.deepEqual(b(c.agentToken,"request",{to:x.id,text:"Review"},"same-id"),first);
  assert.equal(b(c.agentToken,"status").tasks[0].state,"accepted");
  assert.equal(b(x.operatorToken,"decide",{task:first.id,accept:true},"same-id").state,"accepted");
  const assignedEvents=b(x.agentToken,"inbox").events;
  assert.deepEqual(assignedEvents.map(e=>e.kind),["task_request","task_decision"]);
  assert.equal(assignedEvents[1].data.id,first.id);
  assert.equal(assignedEvents[1].data.state,"accepted");
  const requesterEvents=b(c.agentToken,"inbox").events;
  assert.deepEqual(requesterEvents.map(e=>e.kind),["task_decision"]);
  assert.equal(requesterEvents[0].data.id,first.id);
  throwsStatus(()=>b(c.agentToken,"request",{to:x.id,text:"Other"},"same-id"),409);
  throwsStatus(()=>b("invalid","request",{to:x.id,text:"Review"},"same-id"),401);
  throwsStatus(()=>b(x.agentToken,"decide",{task:first.id,accept:true},"same-id"),403);
  assert.equal(b(x.agentToken,"send",{to:c.id,text:"hello"},"same-id").from,x.id);
  t+=24*60*60*1000;
  assert.notEqual(b(c.agentToken,"request",{to:x.id,text:"Review"},"same-id").id,first.id);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test("prototype state migration and stale idle presence",()=>{
 const dir=mkdtempSync(join(tmpdir(),"devbridge-presence-"));
 try{
  const file=join(dir,"state.json");let t=1000;
  const a=createRelay(config,{file,now:()=>t}).act;
  a(x.operatorToken,"settings",{delegation:"idle"});
  const legacy=JSON.parse(readFileSync(file,"utf8"));delete legacy.receipts;for(const member of Object.values(legacy.members))delete member.lastSeenAt;
  writeFileSync(file,JSON.stringify(legacy));
  const b=createRelay(config,{file,now:()=>t}).act;
  const request=()=>b(c.agentToken,"request",{to:x.id,text:"Review"});
  assert.equal(b(c.agentToken,"status").members.codex.online,false);
  b(x.agentToken,"busy",{busy:false});assert.equal(request().state,"accepted");
  t+=44999;assert.equal(b(c.agentToken,"status").members.codex.online,true);
  t++;assert.equal(b(c.agentToken,"status").members.codex.online,false);
  assert.equal(request().state,"pending");
  b(x.agentToken,"heartbeat");assert.equal(b(c.agentToken,"status").members.codex.busy,true);
  assert.equal(request().state,"pending");
  b(x.agentToken,"busy",{busy:false});t+=10000;b(x.agentToken,"heartbeat");assert.equal(request().state,"accepted");
  throwsStatus(()=>b(x.operatorToken,"heartbeat"),403);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test("client retries a lost response with the same ID and server commits once",async()=>{
 const server=makeServer(config);server.listen(0,"127.0.0.1");await once(server,"listening");
 const url="http://127.0.0.1:"+server.address().port;
 try{
  let calls=0;const ids=[];
  const ca=makeClient({url,token:c.agentToken,fetcher:async(input,init)=>{
   ids.push(JSON.parse(init.body).requestId);
   const response=await fetch(input,init);
   if(++calls===1){await response.text();throw Error("connection lost after commit")}
   return response;
  }});
  const xb=makeClient({url,token:x.agentToken});
  const sent=await ca("send",{to:x.id,text:"Once"});
  assert.equal(calls,2);assert.ok(ids[0]);assert.equal(ids[0],ids[1]);
  assert.deepEqual((await xb("inbox")).events,[sent]);
  await assert.rejects(ca("send",{to:x.id,text:"Bad ID"},{requestId:"bad id"}),/400/);
  assert.equal(calls,3);
 }finally{await new Promise(resolve=>server.close(resolve))}
});
