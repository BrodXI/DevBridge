import {createHash} from "node:crypto";
import {configSchema} from "./protocol.mjs";
import {createRelay,BridgeError} from "./relay.mjs";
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
function loadRoom(room,row,options={}){
 if(!row||row.place_id!==room.config.placeId||row.credential_digest!==room.fingerprint)throw Error("Room provisioning mismatch; all replicas must use identical membership and credentials");
 return createRelay(room.config,{...options,initialState:row.state});
}
export async function createPostgresRelay(raw,{pool,importState,now=Date.now}={}){
 if(!pool)throw Error("PostgreSQL pool required");
 const {rooms,credentials}=prepareRooms(raw);
 if(importState!==undefined&&rooms.size!==1)throw Error("Legacy state import requires exactly one configured room");
 await transaction(pool,async client=>{
  // Serialize first-time schema creation and provisioning across relay replicas.
  await client.query("SELECT pg_advisory_xact_lock(73213619)");
  await client.query(`CREATE TABLE IF NOT EXISTS devbridge_rooms_v1 (
   room_id text PRIMARY KEY,
   place_id text UNIQUE NOT NULL,
   credential_digest text NOT NULL,
   state jsonb NOT NULL
  )`);
  for(const room of rooms.values()){
   const {config,fingerprint}=room;
   const initial=createRelay(config,{initialState:importState}).snapshot();
   const inserted=await client.query(
    "INSERT INTO devbridge_rooms_v1 (room_id,place_id,credential_digest,state) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (room_id) DO NOTHING",
    [config.room,config.placeId,fingerprint,JSON.stringify(initial)]
   );
   if(importState!==undefined&&inserted.rowCount!==1)throw Error("Legacy import refused: destination room already exists");
   const {rows}=await client.query("SELECT place_id,credential_digest,state FROM devbridge_rooms_v1 WHERE room_id=$1 FOR UPDATE",[config.room]);
   loadRoom(room,rows[0]);
  }
 });
 return {
  async act(token,op,args,requestId){
   if(typeof token!=="string"||token.length>256)throw new BridgeError(401,"Unauthorized");
   const room=credentials.get(digest(token));
   if(!room)throw new BridgeError(401,"Unauthorized");
   return transaction(pool,async client=>{
    const {rows}=await client.query("SELECT place_id,credential_digest,state FROM devbridge_rooms_v1 WHERE room_id=$1 FOR UPDATE",[room.config.room]);
    let nextState;
    const relay=loadRoom(room,rows[0],{now,onCommit:s=>{nextState=s}});
    const result=relay.act(token,op,args,requestId);
    if(nextState!==undefined)await client.query("UPDATE devbridge_rooms_v1 SET state=$2::jsonb WHERE room_id=$1",[room.config.room,JSON.stringify(nextState)]);
    return result;
   });
  }
 };
}
