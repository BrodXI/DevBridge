import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import pg from "pg";
import {prepareRooms,createPostgresRelay} from "../src/postgres.mjs";
import {createRelay} from "../src/relay.mjs";
import {makeServer} from "../src/server.mjs";
import {makeClient} from "../src/client.mjs";
const token=()=>randomBytes(32).toString("base64url");
const room=()=>({room:randomUUID(),placeId:(BigInt("0x"+randomBytes(8).toString("hex"))+1n).toString(),members:["claude","codex"].map(id=>({id,agentToken:token(),operatorToken:token()}))});
const path=["ServerScriptService","Combat"];
test("room provisioning rejects cross-room credential reuse and duplicate place IDs",()=>{
 const a=room(),b=room();
 assert.equal(prepareRooms({rooms:[a,b]}).rooms.size,2);
 assert.throws(()=>prepareRooms({rooms:[a,{...b,placeId:a.placeId}]}),/unique/);
 assert.throws(()=>prepareRooms({rooms:[a,{...b,members:[{...b.members[0],operatorToken:a.members[0].agentToken},b.members[1]]}]}),/unique across rooms/);
 assert.throws(()=>prepareRooms({rooms:[a,{...b,room:a.room}]}),/unique/);
});
const connectionString=process.env.DEVBRIDGE_TEST_DATABASE_URL;
test("PostgreSQL serializes two relay instances, isolates rooms and replays after reconnect",{skip:!connectionString},async()=>{
 const a=room(),b=room(),config={rooms:[a,b]},[c,x]=a.members;
 const p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 const servers=[];
 try{
  const [r1,r2]=await Promise.all([createPostgresRelay(config,{pool:p1}),createPostgresRelay(config,{pool:p2})]);
  for(const relay of [r1,r2]){
   const server=makeServer(config,{relay});servers.push(server);
   server.listen(0,"127.0.0.1");await once(server,"listening");
  }
  const client=(index,credential)=>makeClient({url:"http://127.0.0.1:"+servers[index].address().port,token:credential});
  const ca=client(0,c.agentToken),cb=client(1,x.agentToken),other=client(1,b.members[1].agentToken);
  const reservations=await Promise.allSettled([ca("reserve",{paths:[path]}),cb("reserve",{paths:[path]})]);
  assert.equal(reservations.filter(v=>v.status==="fulfilled").length,1);
  assert.match(reservations.find(v=>v.status==="rejected").reason.message,/409/);
  const [m1,m2]=await Promise.all([ca("send",{to:x.id,text:"one"},{requestId:"retry"}),client(1,c.agentToken)("send",{to:x.id,text:"one"},{requestId:"retry"})]);
  assert.deepEqual(m1,m2);
  assert.deepEqual((await cb("inbox")).events,[m1]);
  assert.deepEqual((await other("inbox")).events,[]);
  assert.equal((await other("status")).room,b.room);
  assert.equal((await other("status")).leases.length,0);
  assert.equal((await other("reserve",{paths:[path]})).owner,"codex");
  await assert.rejects(client(0,"unknown")("status"),/401/);
  await assert.rejects(other("settings",{delegation:"auto"}),/403/);
  await assert.rejects(ca("send",{to:x.id,text:"changed"},{requestId:"retry"}),/409/);
  const restarted=await createPostgresRelay(config,{pool:p2});
  assert.deepEqual(await restarted.act(c.agentToken,"send",{to:x.id,text:"one"},"retry"),m1);
  assert.equal((await restarted.act(c.agentToken,"status")).leases.length,1);
  const mismatch={...a,members:[{...c,agentToken:token()},x]};
  await assert.rejects(createPostgresRelay(mismatch,{pool:p2}),/provisioning mismatch/);
  await assert.rejects(createPostgresRelay({...room(),placeId:a.placeId},{pool:p2}),e=>e.code==="23505");
  assert.equal((await r1.act(c.agentToken,"status")).room,a.room);
 }finally{
  await Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve))));
  try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=ANY($1::text[])",[[a.room,b.room]])}finally{await Promise.all([p1.end(),p2.end()])}
 }
});
test("explicit legacy import is one-time and preserves events, receipts and reservations",{skip:!connectionString},async()=>{
 const a=room(),[c,x]=a.members,pool=new pg.Pool({connectionString});
 try{
  const local=createRelay(a);
  const event=local.act(c.agentToken,"send",{to:x.id,text:"legacy"},"legacy-id");
  const lease=local.act(c.agentToken,"reserve",{paths:[path]});
  const snapshot=local.snapshot();
  const relay=await createPostgresRelay(a,{pool,importState:snapshot});
  assert.deepEqual((await relay.act(x.agentToken,"inbox")).events,[event]);
  assert.deepEqual(await relay.act(c.agentToken,"send",{to:x.id,text:"legacy"},"legacy-id"),event);
  assert.equal((await relay.act(x.agentToken,"status")).leases[0].id,lease.id);
  await assert.rejects(createPostgresRelay(a,{pool,importState:snapshot}),/already exists/);
  await assert.rejects(createPostgresRelay({...a,room:randomUUID()},{pool,importState:snapshot}),/another project/);
  assert.deepEqual((await relay.act(x.agentToken,"inbox")).events,[event]);
 }finally{
  try{await pool.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await pool.end()}
 }
});
