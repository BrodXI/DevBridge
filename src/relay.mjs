import {randomUUID,createHash,timingSafeEqual} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from "node:fs";
import {dirname} from "node:path";
import {schemas,configSchema} from "./protocol.mjs";
export class BridgeError extends Error{constructor(status,message){super(message);this.status=status}}
const fail=(status,message)=>{throw new BridgeError(status,message)};
const hash=s=>createHash("sha256").update(s).digest();
const same=(a,b)=>timingSafeEqual(hash(a),hash(b));
const overlaps=(a,b)=>a.slice(0,Math.min(a.length,b.length)).every((p,i)=>p===b[i]);
const defaults=()=>({coordination:true,delegation:"disabled",paused:false,busy:true,plan:null});
export function createRelay(raw,{file,now=Date.now}={}){
 const config=configSchema.parse(raw),ids=config.members.map(m=>m.id).sort();
 let state={version:1,room:config.room,placeId:config.placeId,ids,seq:0,members:Object.fromEntries(ids.map(i=>[i,defaults()])),events:[],leases:[],tasks:[]};
 if(file&&existsSync(file)){
  const saved=JSON.parse(readFileSync(file,"utf8"));
  if(saved.version!==1||saved.room!==config.room||saved.placeId!==config.placeId||JSON.stringify(saved.ids)!==JSON.stringify(ids))throw Error("State belongs to another project or membership");
  state=saved;
 }
 function persist(s){
  if(!file)return;
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file+".tmp",JSON.stringify(s),{mode:0o600});
  renameSync(file+".tmp",file);
 }
 function authenticate(token){
  if(typeof token==="string"&&token.length<=256)for(const m of config.members){
   if(same(token,m.agentToken))return {id:m.id,operator:false};
   if(same(token,m.operatorToken))return {id:m.id,operator:true};
  }
  fail(401,"Unauthorized");
 }
 function act(token,op,rawArgs={}){
  const actor=authenticate(token),who=actor.id;
  if(!Object.hasOwn(schemas,op))fail(404,"Unknown operation");
  const parsed=schemas[op].safeParse(rawArgs);
  if(!parsed.success)fail(400,"Invalid arguments: "+parsed.error.issues.map(i=>i.message).join("; "));
  const a=parsed.data,s=structuredClone(state),t=now(),self=s.members[who];
  s.leases=s.leases.filter(l=>l.expiresAt>t);
  if(["settings","decide"].includes(op)&&!actor.operator)fail(403,"Human operator credential required");
  if(actor.operator&&!["settings","decide","status","inbox"].includes(op))fail(403,"Use agent credential");
  const peer=id=>{if(id===who||!Object.hasOwn(s.members,id))fail(404,"Unknown peer");return s.members[id]};
  const emit=(to,kind,data)=>{
   if(s.events.length>=100000)fail(507,"Event limit reached");
   const event={seq:++s.seq,from:who,to,kind,at:t,data};s.events.push(event);return event;
  };
  const taskBy=id=>{const task=s.tasks.find(x=>x.id===id);if(!task||![task.from,task.to].includes(who))fail(404,"Unknown task");return task};
  const enabled=m=>m.coordination&&!m.paused;
  let result;
  switch(op){
   case "status":return {room:s.room,placeId:s.placeId,self:who,members:s.members,leases:s.leases,tasks:s.tasks.filter(x=>x.from===who||x.to===who)};
   case "inbox":return {events:s.events.filter(e=>e.seq>a.after&&e.to===who).slice(0,100)};
   case "settings":
    Object.assign(self,a);
    if(!enabled(self)||self.delegation==="disabled")for(const task of s.tasks.filter(x=>x.to===who&&["pending","accepted"].includes(x.state))){
     task.state="declined";emit(task.from,"task_decision",{id:task.id,state:task.state,reason:"Recipient settings"});
    }
    result=self;break;
   case "busy":self.busy=a.busy;result=self;break;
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
    const task={id:randomUUID(),from:who,to:a.to,text:a.text,state:target.delegation==="auto"||(target.delegation==="idle"&&!target.busy)?"accepted":"pending",at:t};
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
  persist(s);state=s;return structuredClone(result);
 }
 return {act};
}