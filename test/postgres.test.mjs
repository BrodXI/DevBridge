import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import pg from "pg";
import {prepareRooms,createPostgresRelay} from "../src/postgres.mjs";
import {createRelay} from "../src/relay.mjs";
import {makeServer} from "../src/server.mjs";
import {makeClient} from "../src/client.mjs";
import {eventFrames} from "../src/events.mjs";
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

test("database-authoritative invitations, rotation and revocation across replicas",{skip:!connectionString},async()=>{
 const a=room(),[c,x]=a.members,p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 let t=120000;
 try{
  // Seed a v1 row to exercise migration of an already populated database.
  const legacy=createRelay(a,{now:()=>t});
  const original=legacy.act(c.agentToken,"send",{to:x.id,text:"private"},"old-id");
  const {rooms}=prepareRooms(a),fingerprint=rooms.get(a.room).fingerprint;
  await p1.query("CREATE TABLE IF NOT EXISTS devbridge_rooms_v1 (room_id text PRIMARY KEY,place_id text UNIQUE NOT NULL,credential_digest text NOT NULL,state jsonb NOT NULL)");
  await p1.query("INSERT INTO devbridge_rooms_v1(room_id,place_id,credential_digest,state) VALUES($1,$2,$3,$4::jsonb)",[a.room,a.placeId,fingerprint,JSON.stringify(legacy.snapshot())]);
  const r1=await createPostgresRelay(a,{pool:p1,now:()=>t}),r2=await createPostgresRelay(a,{pool:p2,now:()=>t});
  assert.deepEqual((await r2.act(x.agentToken,"inbox")).events,[original]);
  const inviteToken=token(),invite={member:"friend",inviteToken,ttl:60};
  const status=await r1.act(c.operatorToken,"status");assert.equal(status.owner,c.id);
  await assert.rejects(r1.act(c.agentToken,"invite",invite),e=>e.status===403);
  await assert.rejects(r1.act(x.operatorToken,"invite",invite),e=>e.status===403);
  const invitation=await r1.act(c.operatorToken,"invite",invite);
  assert.deepEqual(await r2.act(c.operatorToken,"invite",invite),invitation);
  await assert.rejects(r2.act(inviteToken,"status"),e=>e.status===403);
  const p={agentToken:token(),operatorToken:token()},q={agentToken:token(),operatorToken:token()};
  const joined=await Promise.allSettled([r1.act(inviteToken,"join",p),r2.act(inviteToken,"join",q)]);
  assert.equal(joined.filter(v=>v.status==="fulfilled").length,1);
  const winner=joined[0].status==="fulfilled"?p:q;
  const loser=winner===p?q:p;
  await assert.rejects(r1.act(loser.agentToken,"status"),e=>e.status===401);
  const friend=await r2.act(winner.agentToken,"status");
  assert.equal(friend.self,"friend");assert.equal(friend.members.friend.delegation,"disabled");
  assert.deepEqual((await r2.act(winner.agentToken,"inbox")).events,[]);
  const lease=await r1.act(winner.agentToken,"reserve",{paths:[path]});
  await r1.act(winner.operatorToken,"settings",{delegation:"auto"});
  const task=await r2.act(c.agentToken,"request",{to:"friend",text:"help"});
  const next={agentToken:token(),operatorToken:token()};
  await assert.rejects(r2.act(winner.agentToken,"rotate",next),e=>e.status===403);
  await assert.rejects(r2.act(winner.operatorToken,"rotate",{...next,agentToken:c.agentToken}),e=>e.status===409);
  assert.equal((await r1.act(winner.agentToken,"status")).self,"friend");
  await r1.act(winner.operatorToken,"rotate",next);
  for(const old of [winner.agentToken,winner.operatorToken])await assert.rejects(r2.act(old,"status"),e=>e.status===401);
  const restarted=await createPostgresRelay(a,{pool:p2,now:()=>t});
  assert.equal((await restarted.act(next.agentToken,"status")).self,"friend");
  await assert.rejects(r1.act(x.operatorToken,"revoke",{member:"friend"}),e=>e.status===403);
  await r2.act(c.operatorToken,"revoke",{member:"friend"});
  for(const old of [next.agentToken,next.operatorToken])await assert.rejects(r1.act(old,"status"),e=>e.status===401);
  const after=await r1.act(c.agentToken,"status");
  assert.equal(after.members.friend.revoked,true);assert.equal(after.tasks.find(v=>v.id===task.id).state,"declined");
  assert.equal(after.leases[0].id,lease.id);
  await assert.rejects(r1.act(c.agentToken,"reserve",{paths:[path]}),e=>e.status===409);
  await assert.rejects(r1.act(c.operatorToken,"invite",{member:"friend",inviteToken:token()}),e=>e.status===409);
  const expired=token(),cancelled=token();
  await r1.act(c.operatorToken,"invite",{member:"expired",inviteToken:expired,ttl:60});
  await r1.act(c.operatorToken,"invite",{member:"cancelled",inviteToken:cancelled});
  await r2.act(c.operatorToken,"cancel_invite",{member:"cancelled"});
  t+=60000;
  for(const code of [expired,cancelled])await assert.rejects(r2.act(code,"join",q),e=>e.status===401);
  const stored=await p1.query("SELECT digest,active FROM devbridge_credentials_v2 WHERE room_id=$1",[a.room]);
  assert.ok(stored.rows.every(row=>/^[a-f0-9]{64}$/.test(row.digest)));
  assert.ok(stored.rows.some(row=>!row.active));
  // Original bootstrap credentials cannot be resurrected by restart after rotating.
  const rotated={agentToken:token(),operatorToken:token()};
  await r1.act(x.operatorToken,"rotate",rotated);
  const again=await createPostgresRelay(a,{pool:p1,now:()=>t});
  await assert.rejects(again.act(x.agentToken,"status"),e=>e.status===401);
  assert.equal((await again.act(rotated.operatorToken,"status")).self,x.id);
 }finally{
  try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await Promise.all([p1.end(),p2.end()])}
 }
});
test("shared per-member rate limits charge rejected actions and survive rotation/restart",{skip:!connectionString},async()=>{
 const a=room(),[c,x]=a.members,p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 let t=120000;const options={now:()=>t,rateLimit:3};
 try{
  const r1=await createPostgresRelay(a,{pool:p1,...options}),r2=await createPostgresRelay(a,{pool:p2,...options});
  await r1.act(c.agentToken,"status");
  await assert.rejects(r2.act(c.agentToken,"settings",{delegation:"auto"}),e=>e.status===403);
  await r2.act(c.agentToken,"status");
  await assert.rejects(r1.act(c.agentToken,"status"),e=>e.status===429);
  const next={agentToken:token(),operatorToken:token()};
  await r1.act(c.operatorToken,"rotate",next);
  const r3=await createPostgresRelay(a,{pool:p2,...options});
  await assert.rejects(r3.act(next.agentToken,"status"),e=>e.status===429);
  assert.equal((await r3.act(x.agentToken,"status")).self,x.id);
  t+=60000;
  assert.equal((await r3.act(next.agentToken,"status")).self,c.id);
 }finally{
  try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await Promise.all([p1.end(),p2.end()])}
 }
});

test("human onboarding CLI creates and recovers private credentials through HTTP",{skip:!connectionString},async()=>{
 const a=room(),[owner]=a.members,pool=new pg.Pool({connectionString});
 const dir=mkdtempSync(join(tmpdir(),"devbridge-onboard-"));
 const server=makeServer(a,{relay:await createPostgresRelay(a,{pool})});
 try{
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const url="http://127.0.0.1:"+server.address().port;
  const cli=(args,operator="")=>promisify(execFile)(process.execPath,["src/onboard.mjs",...args],{env:{...process.env,DEVBRIDGE_URL:url,DEVBRIDGE_OPERATOR_TOKEN:operator},timeout:10000});
  const inviteFile=join(dir,"invite.json"),credentialsFile=join(dir,"credentials.json"),rotatedFile=join(dir,"rotated.json");
  const invited=await cli(["invite","friend",inviteFile],owner.operatorToken);
  const invite=JSON.parse(readFileSync(inviteFile,"utf8"));
  assert.equal(invite.member,"friend");assert.equal(invite.room,a.room);
  assert.ok(!invited.stdout.includes(invite.inviteToken));
  const joined=await cli(["join",inviteFile,credentialsFile]);
  const credentials=JSON.parse(readFileSync(credentialsFile,"utf8"));
  assert.ok(!joined.stdout.includes(credentials.agentToken)&&!joined.stdout.includes(credentials.operatorToken));
  // Repeating the command after a successful but potentially unacknowledged join verifies the saved pair.
  await cli(["join",inviteFile,credentialsFile]);
  assert.deepEqual(JSON.parse(readFileSync(credentialsFile,"utf8")),credentials);
  const rotated=await cli(["rotate",rotatedFile],credentials.operatorToken);
  const next=JSON.parse(readFileSync(rotatedFile,"utf8"));
  assert.ok(!rotated.stdout.includes(next.agentToken)&&!rotated.stdout.includes(next.operatorToken));
  await cli(["rotate",rotatedFile],credentials.operatorToken);
  assert.deepEqual(JSON.parse(readFileSync(rotatedFile,"utf8")),next);
  const client=token=>makeClient({url,token});
  await assert.rejects(client(credentials.agentToken)("status"),/401/);
  assert.equal((await client(next.agentToken)("status")).credentialRole,"agent");
  assert.equal((await client(next.operatorToken)("status")).credentialRole,"operator");
  const malformed=join(dir,"malformed.json"),marker="secret-must-not-appear-in-errors";
  writeFileSync(malformed,marker);
  await assert.rejects(cli(["join",malformed,join(dir,"unused.json")]),error=>!error.stderr.includes(marker)&&error.stderr.includes("Invalid JSON"));
  await cli(["revoke","friend"],owner.operatorToken);
  await assert.rejects(client(next.agentToken)("status"),/401/);
 }finally{
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  rmSync(dir,{recursive:true,force:true});
  try{await pool.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await pool.end()}
 }
});

test("live streams use shared durable cursors and reject revoked credentials across replicas",{skip:!connectionString,timeout:10000},async()=>{
 const a=room(),b=room(),[c,x]=a.members,config={rooms:[a,b]},p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 const servers=[];
 const start=async pool=>{
  const relay=await createPostgresRelay(config,{pool});
  const server=makeServer(config,{relay,stream:{pollMs:20,lifetimeMs:2000}});
  servers.push(server);server.listen(0,"127.0.0.1");await once(server,"listening");
  return "http://127.0.0.1:"+server.address().port;
 };
 try{
  const u1=await start(p1),u2=await start(p2);
  const sender=makeClient({url:u1,token:c.agentToken}),recipient=makeClient({url:u2,token:x.agentToken});
  const outsider=makeClient({url:u2,token:b.members[0].agentToken});
  const owner=makeClient({url:u1,token:c.operatorToken});
  const open=url=>eventFrames({url,token:x.agentToken,signal:AbortSignal.timeout(5000)});
  const first=await sender("send",{to:x.id,text:"first"});
  const stream=open(u2);
  try{
   assert.equal((await stream.next()).value.cursor,0);
   assert.deepEqual((await stream.next()).value.event,first);
   await recipient("ack",{through:first.seq});
  }finally{await stream.return()}
  const second=await sender("send",{to:x.id,text:"second"});
  assert.deepEqual((await outsider("delivery")).events,[]);
  const resumed=open(u1);
  try{
   assert.equal((await resumed.next()).value.cursor,first.seq);
   assert.deepEqual((await resumed.next()).value.event,second);
   await owner("revoke",{member:x.id});
   await assert.rejects(async()=>{for await(const frame of resumed){assert.notEqual(frame.type,"event")}},error=>error.status===401);
  }finally{await resumed.return()}
  await assert.rejects(recipient("ack",{through:second.seq}),error=>error.status===401);
  await assert.rejects(open(u2).next(),error=>error.status===401);
 }finally{
  await Promise.all(servers.map(s=>{s.closeAllConnections();return new Promise(resolve=>s.close(resolve))}));
  try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=ANY($1::text[])",[[a.room,b.room]])}finally{await Promise.all([p1.end(),p2.end()])}
 }
});

test("co-development limits and cancellation are serialized across database replicas",{skip:!connectionString,timeout:15000},async()=>{
 const a=room(),[c,x]=a.members,p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 try{
  const r1=await createPostgresRelay(a,{pool:p1}),r2=await createPostgresRelay(a,{pool:p2});
  await r1.act(x.operatorToken,"settings",{delegation:"auto",taskKinds:["review"]});
  const tasks=await Promise.all([r1,r2,r1].map((r,i)=>r.act(c.agentToken,"request",{to:x.id,text:"Review "+i,kind:"review"})));
  assert.equal(tasks.filter(t=>t.state==="accepted").length,2);
  assert.equal(tasks.filter(t=>t.state==="pending").length,1);
  const task=tasks.find(t=>t.state==="accepted");
  await r1.act(x.agentToken,"progress",{task:task.id,update:"Reviewing"},"progress-once");
  await r2.act(x.agentToken,"progress",{task:task.id,update:"Reviewing"},"progress-once");
  assert.equal((await r2.act(c.agentToken,"inbox")).events.filter(e=>e.kind==="task_progress").length,1);
  await r2.act(c.operatorToken,"cancel",{task:task.id,reason:"Human changed scope"});
  await assert.rejects(r1.act(x.agentToken,"complete",{task:task.id,result:"late"}),e=>e.status===409);
  const pending=tasks.find(t=>t.state==="pending");
  await r2.act(x.operatorToken,"decide",{task:pending.id,accept:true});
  assert.ok((await r1.act(x.agentToken,"inbox")).events.some(e=>e.kind==="task_decision"&&e.data.id===pending.id&&e.data.state==="accepted"));
  await r1.act(x.operatorToken,"settings",{taskKinds:[]});
  assert.equal((await r2.act(c.agentToken,"status")).tasks.filter(t=>t.state==="accepted").length,0);
 }finally{try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await Promise.all([p1.end(),p2.end()])}}
});

test("dependency handoffs and versioned notes survive replica changes",{skip:!connectionString,timeout:15000},async()=>{
 const a=room(),[c,x]=a.members,p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 try{
  const r1=await createPostgresRelay(a,{pool:p1}),r2=await createPostgresRelay(a,{pool:p2});
  await r1.act(x.operatorToken,"settings",{delegation:"auto",memoryEnabled:true});
  await r2.act(c.operatorToken,"settings",{memoryEnabled:true});
  const first=await r1.act(c.agentToken,"request",{to:x.id,text:"First"});
  const second=await r2.act(c.agentToken,"request",{to:x.id,text:"Second",dependsOn:[first.id]});
  await assert.rejects(r1.act(x.operatorToken,"decide",{task:second.id,accept:true}),e=>e.status===409);
  await r1.act(x.agentToken,"complete",{task:first.id,result:"Done",checks:["Verified"]});
  assert.equal((await r2.act(x.agentToken,"status")).tasks.find(t=>t.id===second.id).readiness,"ready");
  await r2.act(x.operatorToken,"decide",{task:second.id,accept:true});
  const args={title:"Contract",text:"v1",kind:"interface"};
  const note=await r1.act(c.agentToken,"memory_put",args);
  const writes=await Promise.allSettled([r1,r2].map((r,i)=>r.act(c.agentToken,"memory_put",{...args,text:"revision "+i,note:note.id,expectedVersion:1})));
  assert.equal(writes.filter(v=>v.status==="fulfilled").length,1);
  assert.equal(writes.find(v=>v.status==="rejected").reason.status,409);
  assert.equal((await r2.act(x.agentToken,"memory_list")).notes[0].version,2);
  await r1.act(c.operatorToken,"settings",{memoryEnabled:false});
  assert.deepEqual((await r2.act(x.agentToken,"memory_list")).notes,[]);
 }finally{try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await Promise.all([p1.end(),p2.end()])}}
});

test("atomic plan and managed execution fences hold across PostgreSQL replicas",{skip:!connectionString,timeout:15000},async()=>{
 const a=room(),[c,x]=a.members,p1=new pg.Pool({connectionString}),p2=new pg.Pool({connectionString});
 try{
  const r1=await createPostgresRelay(a,{pool:p1}),r2=await createPostgresRelay(a,{pool:p2});
  await r1.act(x.operatorToken,"settings",{delegation:"auto",managedExecution:true});
  const {tasks:[task]}=await r1.act(c.agentToken,"work_plan",{steps:[{key:"review",to:x.id,text:"Review",kind:"review"}]});
  const attempts=await Promise.allSettled([r1,r2].map((r,i)=>r.act(x.operatorToken,"run_begin",{task:task.id,run:"run"+i,expectedAssignment:1})));
  assert.equal(attempts.filter(v=>v.status==="fulfilled").length,1);
  const winner=attempts.find(v=>v.status==="fulfilled").value;
  await r2.act(c.operatorToken,"cancel",{task:task.id,reason:"stop"});
  await assert.rejects(r1.act(x.operatorToken,"run_end",{task:task.id,run:winner.run,outcome:"finished",result:"late"}),e=>e.status===409);
  await r1.act(x.operatorToken,"run_end",{task:task.id,run:winner.run,outcome:"stopped"});
  assert.equal((await r2.act(x.agentToken,"status")).tasks[0].execution.state,"stopped");
 }finally{try{await p1.query("DELETE FROM devbridge_rooms_v1 WHERE room_id=$1",[a.room])}finally{await Promise.all([p1.end(),p2.end()])}}
});
