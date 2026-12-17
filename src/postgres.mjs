import {createHash} from "node:crypto";
import {z} from "zod";
import {configSchema,id} from "./protocol.mjs";
import {createRelay,createRoomEngine,memberDefaults,BridgeError} from "./relay.mjs";
import {dependencyStates,notifyDependencyChanges} from "./task-graph.mjs";
const digest=value=>createHash("sha256").update(value).digest("hex");
export function prepareRooms(raw){
 const list=Array.isArray(raw?.rooms)?raw.rooms:[raw];
 if(raw?.rooms!==undefined&&(!Array.isArray(raw.rooms)||Object.keys(raw).length!==1))throw Error("Expected a rooms array");
 if(!list.length||list.length>64)throw Error("Configure 1–64 rooms");
 const rooms=new Map(),places=new Set(),credentials=new Map();
 for(const item of list){
  const config=configSchema.parse(item);
  if(rooms.has(config.room)||places.has(config.placeId))throw Error("Room and place IDs must be unique");
  places.add(config.placeId);
  const members=[...config.members].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const fingerprint=digest(JSON.stringify(members.map(m=>[m.id,digest(m.agentToken),digest(m.operatorToken)])));
  const room={config,fingerprint};
  rooms.set(config.room,room);
  for(const m of members)for(const token of [m.agentToken,m.operatorToken]){
   const key=digest(token);
   if(credentials.has(key))throw Error("Credentials must be unique across rooms");
   credentials.set(key,room);
  }
 }
 return {rooms,credentials};
}
async function transaction(pool,fn){
 const client=await pool.connect();
 let discard;
 try{
  await client.query("BEGIN");
  const result=await fn(client);
  await client.query("COMMIT");
  return result;
 }catch(error){
  try{await client.query("ROLLBACK")}catch(rollbackError){discard=rollbackError}
  throw error;
 }finally{client.release(discard)}
}
const fail=(status,message)=>{throw new BridgeError(status,message)};
const secret=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const pair={agentToken:secret,operatorToken:secret};
const management={
 invite:z.object({member:id,inviteToken:secret,ttl:z.number().int().min(60).max(86400).default(3600)}).strict(),
 join:z.object(pair).strict(),
 rotate:z.object(pair).strict(),
 revoke:z.object({member:id}).strict(),
 cancel_invite:z.object({member:id}).strict()
};
const ownerFor=config=>config.members.map(m=>m.id).sort()[0];
function loadRoom(room,row,options={}){
 if(!row||row.place_id!==room.config.placeId||row.credential_digest!=="v2:"+room.fingerprint||row.owner_id!==ownerFor(room.config))throw Error("Room provisioning mismatch; replicas must use identical bootstrap configuration");
 if(!row.state?.ids?.includes(row.owner_id)||!room.config.members.every(m=>row.state.ids.includes(m.id)))throw Error("Invalid persisted membership");
 return createRoomEngine({room:room.config.room,placeId:room.config.placeId,ids:row.state.ids},{...options,initialState:row.state});
}
const rowQuery="SELECT place_id,credential_digest,owner_id,state FROM devbridge_rooms_v1 WHERE room_id=$1 FOR UPDATE";
async function insertCredential(client,room,member,kind,hash,expires=null){
 await client.query("INSERT INTO devbridge_credentials_v2 (digest,room_id,member_id,kind,expires_at) VALUES ($1,$2,$3,$4,$5)",[hash,room,member,kind,expires]);
}
async function installPair(client,room,member,args){
 if(args.agentToken===args.operatorToken)fail(400,"Agent and operator credentials must differ");
 await insertCredential(client,room,member,"agent",digest(args.agentToken));
 await insertCredential(client,room,member,"operator",digest(args.operatorToken));
}
const credentialQuery="SELECT room_id,member_id,kind,active,expires_at FROM devbridge_credentials_v2 WHERE digest=$1";
const activeMember=(state,member)=>Object.hasOwn(state.members,member)&&!state.members[member].revoked;
async function manage(client,actor,op,raw,state,roomId,owner,t,hash){
 const parsed=management[op].safeParse(raw??{});
 if(!parsed.success)fail(400,"Invalid management arguments");
 const a=parsed.data,who=actor.member_id;
 if(op==="join"){
  if(actor.kind!=="invite")fail(403,"Invitation required");
  if(Number(actor.expires_at)<=t)fail(401,"Unauthorized");
  if(state.ids.length>=32||state.ids.includes(who))fail(409,"Membership capacity or identity conflict");
  await installPair(client,roomId,who,a);
  await client.query("UPDATE devbridge_credentials_v2 SET active=false WHERE digest=$1",[hash]);
  state.ids.push(who);state.ids.sort();
  Object.defineProperty(state.members,who,{value:memberDefaults(),writable:true,enumerable:true,configurable:true});
  return {room:roomId,member:who,joined:true};
 }
 if(actor.kind!=="operator"||!activeMember(state,who))fail(403,"Human operator credential required");
 if(op==="rotate"){
  // Keep reservations until expiry and do not silently accept idle work from the replaced process.
  await client.query("UPDATE devbridge_credentials_v2 SET active=false WHERE room_id=$1 AND member_id=$2 AND kind IN ('agent','operator') AND active",[roomId,who]);
  await installPair(client,roomId,who,a);
  Object.assign(state.members[who],{busy:true,lastSeenAt:null});
  return {room:roomId,member:who,rotated:true};
 }
 if(who!==owner)fail(403,"Room owner credential required");
 if(op==="invite"){
  if(state.ids.includes(a.member)||state.ids.length>=32)fail(409,"Membership capacity or identity conflict");
  const code=digest(a.inviteToken);
  const prior=(await client.query(credentialQuery,[code])).rows[0];
  if(prior){
   if(prior.room_id===roomId&&prior.member_id===a.member&&prior.kind==="invite"&&prior.active&&Number(prior.expires_at)>t)
    return {room:roomId,member:a.member,expiresAt:Number(prior.expires_at)};
   fail(409,"Credential unavailable");
  }
  await client.query("UPDATE devbridge_credentials_v2 SET active=false WHERE room_id=$1 AND kind='invite' AND active AND expires_at<=$2",[roomId,t]);
  const pending=(await client.query("SELECT count(*)::int AS count FROM devbridge_credentials_v2 WHERE room_id=$1 AND kind='invite' AND active",[roomId])).rows[0].count;
  if(pending+state.ids.length>=32)fail(409,"Invitation capacity reached");
  const expiresAt=t+a.ttl*1000;
  await insertCredential(client,roomId,a.member,"invite",code,expiresAt);
  return {room:roomId,member:a.member,expiresAt};
 }
 if(op==="cancel_invite"){
  await client.query("UPDATE devbridge_credentials_v2 SET active=false WHERE room_id=$1 AND member_id=$2 AND kind='invite' AND active",[roomId,a.member]);
  return {member:a.member,cancelled:true};
 }
 if(a.member===owner)fail(409,"Room owner cannot be revoked");
 if(!Object.hasOwn(state.members,a.member))fail(404,"Unknown member");
 await client.query("UPDATE devbridge_credentials_v2 SET active=false WHERE room_id=$1 AND member_id=$2 AND active",[roomId,a.member]);
 Object.assign(state.members[a.member],{revoked:true,paused:true,coordination:false,delegation:"disabled",plan:null,busy:true,lastSeenAt:null});
 const beforeGraph=dependencyStates(state.tasks);
 // Tombstone the identity: a later invite must use a new ID and cannot inherit its private inbox.
 for(const task of state.tasks){
  if((task.from===a.member||task.to===a.member)&&["pending","accepted"].includes(task.state)){
   task.state="declined";
   const to=task.from===a.member?task.to:task.from;
   if(state.events.length<100000)state.events.push({seq:++state.seq,from:who,to,kind:"task_decision",at:t,data:{id:task.id,state:"declined",reason:"Membership revoked"}});
  }
 }
 notifyDependencyChanges(state.tasks,beforeGraph,(to,kind,data)=>{if(!state.members[to]?.revoked&&state.events.length<100000)state.events.push({seq:++state.seq,from:who,to,kind,at:t,data})});
 return {member:a.member,revoked:true};
}
async function consumeRate(client,actor,t,limit){
 const window=Math.floor(t/60000)*60000;
 const r=await client.query(`INSERT INTO devbridge_rates_v2 (room_id,member_id,kind,window_start,count)
  VALUES ($1,$2,$3,$4,1)
  ON CONFLICT (room_id,member_id,kind) DO UPDATE SET
   window_start=GREATEST(devbridge_rates_v2.window_start,EXCLUDED.window_start),
   count=CASE WHEN devbridge_rates_v2.window_start<EXCLUDED.window_start THEN 1 ELSE devbridge_rates_v2.count+1 END
  WHERE devbridge_rates_v2.window_start<EXCLUDED.window_start OR devbridge_rates_v2.count<$5
  RETURNING count`,[actor.room_id,actor.member_id,actor.kind,window,limit]);
 if(!r.rowCount)fail(429,"Rate limit reached; retry next minute");
}
export async function createPostgresRelay(raw,{pool,importState,now,rateLimit=120}={}){
 if(!pool)throw Error("PostgreSQL pool required");
 if(!Number.isSafeInteger(rateLimit)||rateLimit<1||rateLimit>10000)throw Error("Invalid rate limit");
 const {rooms}=prepareRooms(raw);
 if(importState!==undefined&&rooms.size!==1)throw Error("Legacy state import requires exactly one configured room");
 await transaction(pool,async client=>{
  // Serialize schema creation and v1 -> v2 migration across replicas.
  await client.query("SELECT pg_advisory_xact_lock(73213619)");
  await client.query(`CREATE TABLE IF NOT EXISTS devbridge_rooms_v1 (
   room_id text PRIMARY KEY, place_id text UNIQUE NOT NULL, credential_digest text NOT NULL, state jsonb NOT NULL
  )`);
  await client.query("ALTER TABLE devbridge_rooms_v1 ADD COLUMN IF NOT EXISTS owner_id text");
  await client.query(`CREATE TABLE IF NOT EXISTS devbridge_credentials_v2 (
   digest text PRIMARY KEY, room_id text NOT NULL REFERENCES devbridge_rooms_v1(room_id) ON DELETE CASCADE,
   member_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('agent','operator','invite')),
   active boolean NOT NULL DEFAULT true, expires_at bigint,
   CHECK ((kind='invite')=(expires_at IS NOT NULL))
  )`);
  await client.query("CREATE UNIQUE INDEX IF NOT EXISTS devbridge_active_credential_v2 ON devbridge_credentials_v2 (room_id,member_id,kind) WHERE active");
  await client.query(`CREATE TABLE IF NOT EXISTS devbridge_rates_v2 (
   room_id text NOT NULL REFERENCES devbridge_rooms_v1(room_id) ON DELETE CASCADE,
   member_id text NOT NULL, kind text NOT NULL, window_start bigint NOT NULL, count integer NOT NULL,
   PRIMARY KEY (room_id,member_id,kind)
  )`);
  // Deterministic lock ordering prevents startup deadlocks with overlapping configuration.
  for(const room of [...rooms.values()].sort((a,b)=>a.config.room<b.config.room?-1:1)){
   const {config,fingerprint}=room;
   const initial=createRelay(config,{initialState:importState}).snapshot();
   const inserted=await client.query(
    "INSERT INTO devbridge_rooms_v1 (room_id,place_id,credential_digest,state) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (room_id) DO NOTHING",
    [config.room,config.placeId,fingerprint,JSON.stringify(initial)]
   );
   if(importState!==undefined&&inserted.rowCount!==1)throw Error("Legacy import refused: destination room already exists");
   const {rows}=await client.query(rowQuery,[config.room]);
   const row=rows[0];
   if(row?.credential_digest===fingerprint&&row.place_id===config.placeId){
    // Check the original snapshot before seeding digests. The v2 marker makes v1 readers fail closed.
    createRelay(config,{initialState:row.state});
    for(const m of config.members){
     await insertCredential(client,config.room,m.id,"agent",digest(m.agentToken));
     await insertCredential(client,config.room,m.id,"operator",digest(m.operatorToken));
    }
    row.credential_digest="v2:"+fingerprint;row.owner_id=ownerFor(config);
    await client.query("UPDATE devbridge_rooms_v1 SET credential_digest=$2,owner_id=$3 WHERE room_id=$1",[config.room,row.credential_digest,row.owner_id]);
   }
   loadRoom(room,row);
  }
 });
 return {
  async act(token,op,args,requestId){
   if(typeof token!=="string"||token.length>256)fail(401,"Unauthorized");
   const hash=digest(token);
   const outcome=await transaction(pool,async client=>{
    const candidate=(await client.query(credentialQuery,[hash])).rows[0];
    const room=candidate?.active&&rooms.get(candidate.room_id);
    if(!room)fail(401,"Unauthorized");
    const row=(await client.query(rowQuery,[candidate.room_id])).rows[0];
    // Revocation/rotation can occur while waiting for the room lock; never trust the first lookup.
    const actor=(await client.query(credentialQuery,[hash])).rows[0];
    if(!actor?.active||actor.room_id!==candidate.room_id)fail(401,"Unauthorized");
    const t=now?now():Number((await client.query("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now")).rows[0].now);
    if(actor.kind==="invite"&&Number(actor.expires_at)<=t)fail(401,"Unauthorized");
    let nextState;
    const relay=loadRoom(room,row,{now:()=>t,onCommit:s=>{nextState=s}});
    await consumeRate(client,actor,t,rateLimit);
    // Commit the authenticated rate charge even if an operation is rejected; roll back its writes.
    await client.query("SAVEPOINT devbridge_action");
    try{
     let result;
     if(Object.hasOwn(management,op)){
      nextState=relay.snapshot();
      result=await manage(client,actor,op,args,nextState,actor.room_id,row.owner_id,t,hash);
     }else{
      if(actor.kind==="invite")fail(403,"Invitation may only join");
      result=relay.actAs({id:actor.member_id,operator:actor.kind==="operator"},op,args,requestId);
      if(op==="status")result={...result,owner:row.owner_id,credentialRole:actor.kind};
     }
     if(nextState!==undefined)await client.query("UPDATE devbridge_rooms_v1 SET state=$2::jsonb WHERE room_id=$1",[actor.room_id,JSON.stringify(nextState)]);
     return {result};
    }catch(error){
     if(!(error instanceof BridgeError)&&error.code!=="23505")throw error;
     await client.query("ROLLBACK TO SAVEPOINT devbridge_action");
     return {error:error instanceof BridgeError?error:new BridgeError(409,"Credential or invitation unavailable")};
    }
   });
   if(outcome.error)throw outcome.error;
   return outcome.result;
  }
 };
}
