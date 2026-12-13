import {randomUUID,createHash,timingSafeEqual} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from "node:fs";
import {dirname} from "node:path";
import {schemas,configSchema,id} from "./protocol.mjs";
export class BridgeError extends Error{constructor(status,message){super(message);this.status=status}}
const fail=(status,message)=>{throw new BridgeError(status,message)};
const hash=s=>createHash("sha256").update(s).digest();
const same=(a,b)=>timingSafeEqual(hash(a),hash(b));
const overlaps=(a,b)=>a.slice(0,Math.min(a.length,b.length)).every((p,i)=>p===b[i]);
const RECEIPT_TTL=24*60*60*1000, MAX_RECEIPTS=2048, PRESENCE_TTL=45000;
const EVENT_RETENTION=24*60*60*1000;
export const memberDefaults=()=>({coordination:true,delegation:"disabled",paused:false,busy:true,plan:null,lastSeenAt:null,liveDelivery:true,acknowledgedThrough:0});
const online=(member,t)=>Number.isFinite(member.lastSeenAt)&&t>=member.lastSeenAt&&t-member.lastSeenAt<PRESENCE_TTL;
// The database adapter authenticates under its room transaction before calling actAs.
export function createRoomEngine({room,placeId,ids:memberIds},{file,now=Date.now,initialState,onCommit}={}){
 if(file&&initialState!==undefined)throw Error("Choose file or supplied state, not both");
 const config={room,placeId},ids=[...memberIds].sort();
 if(ids.length<2||ids.length>32||new Set(ids).size!==ids.length||!ids.every(i=>id.safeParse(i).success))throw Error("Invalid room membership");
 let state={version:1,room:config.room,placeId:config.placeId,ids,seq:0,members:Object.fromEntries(ids.map(i=>[i,memberDefaults()])),events:[],leases:[],tasks:[],receipts:[]};
 if(initialState!==undefined||(file&&existsSync(file))){
  const saved=initialState!==undefined?structuredClone(initialState):JSON.parse(readFileSync(file,"utf8"));
  if(!saved||saved.version!==1||saved.room!==config.room||saved.placeId!==config.placeId||JSON.stringify(saved.ids)!==JSON.stringify(ids))throw Error("State belongs to another project or membership");
  if(!saved.members||Object.keys(saved.members).sort().join(",")!==ids.join(",")||!ids.every(i=>saved.members[i]&&typeof saved.members[i]==="object")||!Number.isSafeInteger(saved.seq)||saved.seq<0||!["events","leases","tasks"].every(k=>Array.isArray(saved[k]))||(saved.receipts!==undefined&&!Array.isArray(saved.receipts)))throw Error("Invalid persisted room state");
  state=saved;
  state.receipts??=[];
  for(const member of Object.values(state.members)){
   member.lastSeenAt??=null;member.liveDelivery??=true;member.acknowledgedThrough??=0;
   if(!Number.isSafeInteger(member.acknowledgedThrough)||member.acknowledgedThrough<0||member.acknowledgedThrough>state.seq||typeof member.liveDelivery!=="boolean")throw Error("Invalid persisted delivery state");
  }
 }
 function persist(s){
  if(!file)return;
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file+".tmp",JSON.stringify(s),{mode:0o600});
  renameSync(file+".tmp",file);
 }
 function actAs(actor,op,rawArgs={},requestId){
  const who=actor.id;
  if(!Object.hasOwn(state.members,who)||state.members[who].revoked||typeof actor.operator!=="boolean")fail(401,"Unauthorized");
  if(!Object.hasOwn(schemas,op))fail(404,"Unknown operation");
  const parsed=schemas[op].safeParse(rawArgs);
  if(!parsed.success)fail(400,"Invalid arguments: "+parsed.error.issues.map(i=>i.message).join("; "));
  const a=parsed.data,s=structuredClone(state),t=now(),self=s.members[who];
  s.leases=s.leases.filter(l=>l.expiresAt>t);
  if(["settings","decide"].includes(op)&&!actor.operator)fail(403,"Human operator credential required");
  if(actor.operator&&!["settings","decide","status","inbox"].includes(op))fail(403,"Use agent credential");
  if(requestId!==undefined&&(typeof requestId!=="string"||!/^[a-zA-Z0-9_-]{1,64}$/.test(requestId)))fail(400,"Invalid request ID");
  const mutation=!["status","inbox","heartbeat","delivery","ack"].includes(op);
  const tracked=mutation&&requestId!==undefined;
  const fingerprint=tracked?hash(JSON.stringify([op,a])).toString("hex"):null;
  s.receipts=s.receipts.filter(r=>r.at+RECEIPT_TTL>t);
  if(tracked){
   const prior=s.receipts.find(r=>r.who===who&&r.operator===actor.operator&&r.id===requestId);
   if(prior){if(prior.fingerprint!==fingerprint)fail(409,"Request ID reused with different arguments");return structuredClone(prior.result)}
   if(s.receipts.length>=MAX_RECEIPTS)fail(503,"Retry receipt capacity reached");
  }
  // Keep unacknowledged events regardless of age. Revoked identities cannot reconnect.
  if(!["status","inbox","delivery"].includes(op))s.events=s.events.filter(e=>e.at+EVENT_RETENTION>t||(!s.members[e.to]?.revoked&&e.seq>(s.members[e.to]?.acknowledgedThrough??0)));
  const peer=id=>{if(id===who||!Object.hasOwn(s.members,id))fail(404,"Unknown peer");return s.members[id]};
  const emit=(to,kind,data)=>{
   if(s.events.length>=100000)fail(507,"Event limit reached");
   const event={seq:++s.seq,from:who,to,kind,at:t,data};s.events.push(event);return event;
  };
  const taskBy=id=>{const task=s.tasks.find(x=>x.id===id);if(!task||![task.from,task.to].includes(who))fail(404,"Unknown task");return task};
  const enabled=m=>m.coordination&&!m.paused;
  let result;
  switch(op){
   case "status":return {room:s.room,placeId:s.placeId,self:who,members:Object.fromEntries(ids.map(i=>[i,{...s.members[i],online:online(s.members[i],t)}])),leases:s.leases,tasks:s.tasks.filter(x=>x.from===who||x.to===who)};
   case "heartbeat":if(!online(self,t))self.busy=true;self.lastSeenAt=t;result={online:true,lastSeenAt:t};break;
   case "inbox":return {events:s.events.filter(e=>e.seq>a.after&&e.to===who).slice(0,100)};
   case "delivery":{
    const paused=!enabled(self)||!self.liveDelivery;
    const after=Math.max(a.after??0,self.acknowledgedThrough);
    return {acknowledgedThrough:self.acknowledgedThrough,paused,events:paused?[]:s.events.filter(e=>e.seq>after&&e.to===who).slice(0,16)};
   }
   case "ack":{
    if(a.through<=self.acknowledgedThrough)return {acknowledgedThrough:self.acknowledgedThrough};
    if(!s.events.some(e=>e.seq===a.through&&e.to===who))fail(409,"Acknowledgment must name a recipient event");
    self.acknowledgedThrough=a.through;
    s.events=s.events.filter(e=>e.at+EVENT_RETENTION>t||(!s.members[e.to]?.revoked&&e.seq>(s.members[e.to]?.acknowledgedThrough??0)));
    result={acknowledgedThrough:self.acknowledgedThrough};break;
   }
   case "settings":
    Object.assign(self,a);
    if(!enabled(self)||self.delegation==="disabled")for(const task of s.tasks.filter(x=>x.to===who&&["pending","accepted"].includes(x.state))){
     task.state="declined";emit(task.from,"task_decision",{id:task.id,state:task.state,reason:"Recipient settings"});
    }
    result=self;break;
   case "busy":self.busy=a.busy;self.lastSeenAt=t;result=self;break;
   case "send":
    if(!enabled(self)||!enabled(peer(a.to)))fail(409,"Coordination disabled or paused");
    result=emit(a.to,"message",{text:a.text});break;
   case "announce":
    if(!enabled(self))fail(409,"Coordination disabled or paused");
    self.plan={summary:a.summary,paths:a.paths,at:t};
    result=ids.filter(i=>i!==who&&enabled(s.members[i])).map(i=>emit(i,"plan",self.plan));break;
   case "reserve":{
    if(self.paused)fail(409,"Agent paused");
    const conflict=s.leases.find(l=>l.owner!==who&&l.paths.some(p=>a.paths.some(q=>overlaps(p,q))));
    if(conflict)fail(409,"Reservation overlaps lease "+conflict.id+" held by "+conflict.owner);
    if(s.leases.filter(l=>l.owner===who).length>=128)fail(409,"Too many active leases");
    const lease={id:randomUUID(),owner:who,paths:a.paths,expiresAt:t+a.ttl*1000};s.leases.push(lease);result=lease;break;
   }
   case "renew":case "release":{
    const lease=s.leases.find(l=>l.id===a.lease&&l.owner===who);
    if(!lease)fail(404,"No active owned lease");
    if(op==="renew"){if(self.paused)fail(409,"Agent paused");lease.expiresAt=t+a.ttl*1000;result=lease}
    else{s.leases=s.leases.filter(l=>l!==lease);result={released:true}}break;
   }
   case "request":{
    const target=peer(a.to);
    if(!enabled(self)||!enabled(target)||target.delegation==="disabled")fail(403,"Recipient does not allow delegation");
    if(s.tasks.length>=10000)fail(507,"Task limit reached");
    const task={id:randomUUID(),from:who,to:a.to,text:a.text,state:target.delegation==="auto"||(target.delegation==="idle"&&online(target,t)&&!target.busy)?"accepted":"pending",at:t};
    s.tasks.push(task);emit(a.to,"task_request",task);result=task;break;
   }
   case "decide":{
    const task=taskBy(a.task);
    if(task.to!==who||task.state!=="pending")fail(409,"Only recipient may decide a pending request");
    if(a.accept&&(!enabled(self)||self.delegation==="disabled"))fail(403,"Delegation disabled");
    task.state=a.accept?"accepted":"declined";emit(task.from,"task_decision",{id:task.id,state:task.state});result=task;break;
   }
   case "complete":{
    const task=taskBy(a.task);
    if(task.to!==who||task.state!=="accepted")fail(409,"Only assigned agent may complete an accepted task");
    task.state="completed";task.result=a.result;emit(task.from,"task_completed",{id:task.id,result:a.result});result=task;break;
   }
  }
  // Serialized check and commit within one process; persist before acknowledging.
  if(tracked)s.receipts.push({who,operator:actor.operator,id:requestId,fingerprint,at:t,result:structuredClone(result)});
  persist(s);onCommit?.(structuredClone(s));state=s;return structuredClone(result);
 }
 return {actAs,snapshot:()=>structuredClone(state)};
}
export function createRelay(raw,options={}){
 const config=configSchema.parse(raw);
 const engine=createRoomEngine({room:config.room,placeId:config.placeId,ids:config.members.map(m=>m.id)},options);
 function act(token,op,args,requestId){
  if(typeof token==="string"&&token.length<=256)for(const m of config.members){
   if(same(token,m.agentToken))return engine.actAs({id:m.id,operator:false},op,args,requestId);
   if(same(token,m.operatorToken))return engine.actAs({id:m.id,operator:true},op,args,requestId);
  }
  fail(401,"Unauthorized");
 }
 return {act,snapshot:engine.snapshot};
}