import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {makeClient} from "./client.mjs";
import {eventFrames} from "./events.mjs";
const [confirm,file]=process.argv.slice(2);
if(confirm!=="--confirm-disposable"||!file){
 console.error("Usage: npm run smoke -- --confirm-disposable PRIVATE_TEST_CONFIG");
 process.exit(1);
}
try{
 const cfg=JSON.parse(readFileSync(file,"utf8"));
 const url=process.env.DEVBRIDGE_URL;
 if(!url||!cfg.room||!cfg.placeId||cfg.members?.length!==2)throw Error("Use a dedicated two-member test-room configuration and explicit DEVBRIDGE_URL");
 const [a,b]=cfg.members;
 const client=m=>makeClient({url,token:m.agentToken});
 const [ca,cb]=[client(a),client(b)];
 for(const [m,c] of [[a,ca],[b,cb]]){
  const status=await c("status");
  assert.equal(status.room,cfg.room);assert.equal(status.placeId,cfg.placeId);assert.equal(status.self,m.id);
  assert.equal(status.leases.length,0);assert.equal(status.tasks.length,0);
  assert.equal((await c("delivery")).events.length,0,"Disposable room must have no unacknowledged events");
 }
 const id=randomUUID(),paths=[["DevBridgeSmoke",id]];
 async function receive(member,c,event){
  const frames=eventFrames({url,token:member.agentToken,signal:AbortSignal.timeout(12000)});
  try{
   for await(const frame of frames)if(frame.type==="event"){
    // Never acknowledge an unrelated event, even in a disposable room.
    assert.equal(frame.event.seq,event.seq);
    assert.equal(frame.event.to,member.id);
    assert.equal(frame.event.data.text,event.data.text);
    await c("ack",{through:event.seq});
    assert.equal((await c("delivery")).acknowledgedThrough,event.seq);
    return;
   }
   throw Error("Smoke event not delivered");
  }finally{await frames.return()}
 }
 {
  const results=await Promise.allSettled([ca("reserve",{paths}),cb("reserve",{paths})]);
  const won=results.filter(r=>r.status==="fulfilled");
  // Record every granted lease for cleanup even if a faulty relay grants both.
  const cleanup=results.flatMap((r,i)=>r.status==="fulfilled"?[[i===0?ca:cb,r.value.id]]:[]);
  try{
   assert.equal(won.length,1);
   assert.equal(results.find(r=>r.status==="rejected").reason.status,409);
   const first=await ca("send",{to:b.id,text:"smoke:"+id+":out"});
   await receive(b,cb,first);
   const second=await cb("send",{to:a.id,text:"smoke:"+id+":back"});
   await receive(a,ca,second);
   await assert.rejects(makeClient({url,token:randomUUID()})("status"),error=>error.status===401);
  }finally{for(const [c,lease] of cleanup)await c("release",{lease})}
 }
 console.log("Smoke passed: room identity, conflicting reservations, two-way streams, durable acknowledgments and invalid credential rejection.");
}catch(error){
 // Assertion details may contain private project data. Print a safe summary.
 console.error("Smoke failed ("+(error.status??error.code??error.name)+"). Check the disposable room and relay health.");
 process.exitCode=1;
}
