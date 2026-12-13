import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createRelay} from "../src/relay.mjs";
import {makeServer} from "../src/server.mjs";
import {makeClient} from "../src/client.mjs";
import {eventFrames,consumeEvents} from "../src/events.mjs";
const config={room:"test",placeId:"123",members:[{id:"claude",agentToken:"a".repeat(32),operatorToken:"b".repeat(32)},{id:"codex",agentToken:"c".repeat(32),operatorToken:"d".repeat(32)}]};
const [c,x]=config.members;
const denied=status=>error=>error.status===status;
test("recipient acknowledgments are durable, monotonic and retain unread events",()=>{
 const dir=mkdtempSync(join(tmpdir(),"devbridge-events-"));
 let t=100;
 try{
  const file=join(dir,"state.json");
  const a=createRelay(config,{file,now:()=>t}).act;
  const first=a(c.agentToken,"send",{to:x.id,text:"first"});
  const other=a(x.agentToken,"send",{to:c.id,text:"other"});
  const last=a(c.agentToken,"send",{to:x.id,text:"last"});
  assert.deepEqual(a(x.agentToken,"delivery").events,[first,last]);
  assert.throws(()=>a(x.operatorToken,"ack",{through:first.seq}),denied(403));
  assert.throws(()=>a(x.agentToken,"ack",{through:other.seq}),denied(409));
  assert.throws(()=>a(x.agentToken,"ack",{through:last.seq+1}),denied(409));
  assert.deepEqual(a(x.agentToken,"ack",{through:first.seq}),{acknowledgedThrough:first.seq});
  const b=createRelay(config,{file,now:()=>t}).act;
  assert.deepEqual(b(x.agentToken,"delivery",{after:0}).events,[last]);
  assert.deepEqual(b(x.agentToken,"ack",{through:0}),{acknowledgedThrough:first.seq});
  b(x.operatorToken,"settings",{liveDelivery:false});
  assert.deepEqual(b(x.agentToken,"delivery").events,[]);
  assert.equal(b(x.agentToken,"delivery").paused,true);
  assert.deepEqual(b(x.agentToken,"inbox").events,[first,last]);
  b(x.operatorToken,"settings",{liveDelivery:true});
  t+=24*60*60*1000;
  b(c.agentToken,"heartbeat");
  assert.deepEqual(b(x.agentToken,"inbox").events,[last]);
  assert.deepEqual(b(c.agentToken,"inbox").events,[other]);
  assert.equal(b(x.agentToken,"ack",{through:first.seq}).acknowledgedThrough,first.seq);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
async function withServer(fn){
 const server=makeServer(config,{stream:{pollMs:15,lifetimeMs:250,maxStreams:4}});
 server.listen(0,"127.0.0.1");await once(server,"listening");
 try{await fn("http://127.0.0.1:"+server.address().port)}
 finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
}
test("HTTP stream is private, bounded, supports pause/resume and reconnect replay",{timeout:10000},async()=>{
 await withServer(async url=>{
  const a=makeClient({url,token:c.agentToken}),b=makeClient({url,token:x.agentToken}),op=makeClient({url,token:x.operatorToken});
  const open=token=>eventFrames({url,token,signal:AbortSignal.timeout(3000)});
  await assert.rejects(open("invalid").next(),denied(401));
  await assert.rejects(open(x.operatorToken).next(),denied(403));
  const first=await a("send",{to:x.id,text:"one"});
  await b("send",{to:c.id,text:"private"});
  const stream=open(x.agentToken);
  try{
   assert.equal((await stream.next()).value.type,"ready");
   await assert.rejects(open(x.agentToken).next(),denied(409));
   assert.deepEqual((await stream.next()).value.event,first);
  }finally{await stream.return()}
  await op("settings",{liveDelivery:false});
  const paused=open(x.agentToken);
  try{
   assert.equal((await paused.next()).value.paused,true);
   assert.equal((await paused.next()).value.type,"heartbeat");
   await op("settings",{liveDelivery:true});
   let event;
   for await(const frame of paused){if(frame.type==="event"){event=frame.event;break}}
   assert.deepEqual(event,first);
  }finally{await paused.return()}
  await b("ack",{through:first.seq});
  const next=await a("send",{to:x.id,text:"two"});
  const resumed=open(x.agentToken);
  try{
   assert.equal((await resumed.next()).value.cursor,first.seq);
   assert.deepEqual((await resumed.next()).value.event,next);
  }finally{await resumed.return()}
 });
});
test("consumer retries lost acknowledgment without invoking handler twice and reopens stream",{timeout:10000},async()=>{
 await withServer(async url=>{
  const sender=makeClient({url,token:c.agentToken}),recipient=makeClient({url,token:x.agentToken});
  const first=await sender("send",{to:x.id,text:"first"});
  const controller=new AbortController(),seen=[];
  let opens=0,drop=true;
  const fetcher=async(input,init)=>{
   if(new URL(input).pathname==="/v1/events")opens++;
   const response=await fetch(input,init);
   if(drop&&init?.body&&JSON.parse(init.body).op==="ack"){
    drop=false;await response.text();throw Error("lost acknowledgment response");
   }
   return response;
  };
  let resolveFirst;
  const firstSeen=new Promise(resolve=>{resolveFirst=resolve});
  const run=consumeEvents({url,token:x.agentToken,signal:controller.signal,fetcher,onEvent:async event=>{seen.push(event);if(seen.length===1)resolveFirst()}});
  try{
   await firstSeen;
   // Let the first bounded connection expire, then send another event.
   await new Promise(resolve=>setTimeout(resolve,500));
   const second=await sender("send",{to:x.id,text:"second"});
   const deadline=Date.now()+4000;
   while(Date.now()<deadline&&(await recipient("delivery")).acknowledgedThrough!==second.seq)await new Promise(resolve=>setTimeout(resolve,25));
   assert.equal((await recipient("delivery")).acknowledgedThrough,second.seq);
   assert.deepEqual(seen,[first,second]);assert.ok(opens>=2);assert.equal(drop,false);
  }finally{controller.abort();await run}
 });
});
test("failed consumer callback leaves event unacknowledged",{timeout:5000},async()=>{
 await withServer(async url=>{
  const a=makeClient({url,token:c.agentToken}),b=makeClient({url,token:x.agentToken});
  const event=await a("send",{to:x.id,text:"retry me"});
  await assert.rejects(consumeEvents({url,token:x.agentToken,signal:AbortSignal.timeout(3000),onEvent:async()=>{throw Error("handler failed")}}),/handler failed/);
  assert.equal((await b("delivery")).acknowledgedThrough,0);
  assert.deepEqual((await b("delivery")).events,[event]);
 });
});
