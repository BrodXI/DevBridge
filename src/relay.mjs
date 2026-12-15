import {randomUUID,createHash,timingSafeEqual} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from "node:fs";
import {dirname} from "node:path";
import {schemas,configSchema,id,taskKinds} from "./protocol.mjs";
import {dependencyStates,notifyDependencyChanges} from "./task-graph.mjs";
export class BridgeError extends Error{constructor(status,message){super(message);this.status=status}}
const fail=(status,message)=>{throw new BridgeError(status,message)};
const hash=s=>createHash("sha256").update(s).digest();
const same=(a,b)=>timingSafeEqual(hash(a),hash(b));
const overlaps=(a,b)=>a.slice(0,Math.min(a.length,b.length)).every((p,i)=>p===b[i]);
const RECEIPT_TTL=24*60*60*1000, MAX_RECEIPTS=2048, PRESENCE_TTL=45000;
const EVENT_RETENTION=24*60*60*1000;
const MAX_ACCEPTED=2,MAX_PENDING=16,MAX_OUTGOING=8,MAX_PROGRESS=20,MAX_NOTES=64,MAX_OWN_NOTES=16;
export const memberDefaults=()=>({coordination:true,delegation:"disabled",paused:false,busy:true,plan:null,lastSeenAt:null,liveDelivery:true,acknowledgedThrough:0,taskKinds:[...taskKinds],memoryEnabled:false,managedExecution:false});
const online=(member,t)=>Number.isFinite(member.lastSeenAt)&&t>=member.lastSeenAt&&t-member.lastSeenAt<PRESENCE_TTL;
// The database adapter authenticates under its room transaction before calling actAs.
export function createRoomEngine({room,placeId,ids:memberIds},{file,now=Date.now,initialState,onCommit}={}){
 if(file&&initialState!==undefined)throw Error("Choose file or supplied state, not both");
 const config={room,placeId},ids=[...memberIds].sort();
 if(ids.length<2||ids.length>32||new Set(ids).size!==ids.length||!ids.every(i=>id.safeParse(i).success))throw Error("Invalid room membership");
 let state={version:1,room:config.room,placeId:config.placeId,ids,seq:0,members:Object.fromEntries(ids.map(i=>[i,memberDefaults()])),events:[],leases:[],tasks:[],receipts:[],notes:[]};
 if(initialState!==undefined||(file&&existsSync(file))){
  const saved=initialState!==undefined?structuredClone(initialState):JSON.parse(readFileSync(file,"utf8"));
  if(!saved||saved.version!==1||saved.room!==config.room||saved.placeId!==config.placeId||JSON.stringify(saved.ids)!==JSON.stringify(ids))throw Error("State belongs to another project or membership");
  if(!saved.members||Object.keys(saved.members).sort().join(",")!==ids.join(",")||!ids.every(i=>saved.members[i]&&typeof saved.members[i]==="object")||!Number.isSafeInteger(saved.seq)||saved.seq<0||!["events","leases","tasks"].every(k=>Array.isArray(saved[k]))||(saved.receipts!==undefined&&!Array.isArray(saved.receipts)))throw Error("Invalid persisted room state");
  state=saved;
  state.receipts??=[];
  state.notes??=[];
  if(!Array.isArray(state.notes)||state.notes.length>MAX_NOTES||new Set(state.notes.map(n=>n.id)).size!==state.notes.length||state.notes.some(n=>!n||!id.safeParse(n.id).success||!ids.includes(n.author)||!Number.isSafeInteger(n.version)||n.version<1||!["interface","decision","finding"].includes(n.kind)||typeof n.title!=="string"||n.title.length>120||typeof n.text!=="string"||n.text.length>2000))throw Error("Invalid persisted notes");
  for(const member of Object.values(state.members)){
   member.managedExecution??=false;
   if(typeof member.managedExecution!=="boolean")throw Error("Invalid managed execution policy");
   member.memoryEnabled??=false;
   if(typeof member.memoryEnabled!=="boolean")throw Error("Invalid memory policy");
   member.taskKinds??=[...taskKinds];
   if(!Array.isArray(member.taskKinds)||new Set(member.taskKinds).size!==member.taskKinds.length||member.taskKinds.some(k=>!taskKinds.includes(k)))throw Error("Invalid task kind policy");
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
  if(["settings","decide","reassign","run_begin","run_end"].includes(op)&&!actor.operator)fail(403,"Human operator credential required");
  if(actor.operator&&!["settings","decide","cancel","status","inbox","memory_list","memory_remove","reassign","run_begin","run_end"].includes(op))fail(403,"Use agent credential");
  if(requestId!==undefined&&(typeof requestId!=="string"||!/^[a-zA-Z0-9_-]{1,64}$/.test(requestId)))fail(400,"Invalid request ID");
  const mutation=!["status","inbox","heartbeat","delivery","ack","memory_list"].includes(op);
  // Check opt-in before replay, so revoked memory access cannot retrieve an old write receipt.
  if((op==="memory_put"||op==="memory_list"&&!actor.operator||op==="memory_remove"&&!actor.operator)&&(!self.memoryEnabled||!self.coordination||self.paused))fail(403,"Shared memory disabled or paused");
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
  const enabled=m=>m.coordination&&!m.paused&&!m.revoked;
  const graphChanges=["settings","decide","cancel","complete","handoff","reassign","run_end"].includes(op);
  const beforeGraph=graphChanges||op==="request"||op==="work_plan"||op==="status"?dependencyStates(s.tasks):null;
  const activeTask=task=>["pending","accepted"].includes(task.state);
  const typeOf=task=>task.kind??"implementation";
  const allows=(m,kind)=>enabled(m)&&m.delegation!=="disabled"&&m.taskKinds.includes(kind);
  const acceptedCount=member=>s.tasks.filter(task=>task.to===member&&task.state==="accepted").length;
  const closeTask=(task,next,reason)=>{
   task.state=next;task.closedAt=t;task.reason=reason;
   const to=task.to===who?task.from:task.to;
   const data={id:task.id,state:next,reason};
   emit(to,"task_decision",data);
   if(actor.operator)emit(who,"task_decision",data);
  };
  const running=task=>task.execution?.state==="running";
  const assignment=task=>task.assignment??1;
  const ensureAssignment=(task,expected)=>{if((expected??1)!==assignment(task))fail(409,"Assignment changed; refresh task status")};
  const ensureAssigned=task=>{
   if(task.to!==who||task.state!=="accepted")fail(409,"Only assigned agent may act on an accepted task");
   if(!allows(self,typeOf(task))||!enabled(s.members[task.from]))fail(403,"Task no longer authorized");
  };
  function createTask(args,extra={},graph=dependencyStates(s.tasks)){
   const target=peer(args.to),kind=args.kind??"implementation";
   if(!enabled(self)||!allows(target,kind))fail(403,"Recipient does not allow this task type");
   if(s.tasks.length>=10000)fail(507,"Task limit reached");
   if(s.tasks.filter(task=>task.from===who&&activeTask(task)).length>=MAX_OUTGOING)fail(409,"Too many outstanding requests");
   if(s.tasks.filter(task=>task.to===args.to&&task.state==="pending").length>=MAX_PENDING)fail(409,"Recipient queue is full");
   const dependsOn=args.dependsOn??[];
   for(const dependency of dependsOn){
    const prior=s.tasks.find(task=>task.id===dependency&&task.from===who);
    if(!prior)fail(404,"Unknown requester-owned prerequisite");
    if(["cancelled","declined"].includes(prior.state)||graph.get(prior.id)==="failed"||prior.state==="completed"&&prior.verifies&&prior.verdict!=="passed")fail(409,"Prerequisite failed");
   }
   const ready=dependsOn.every(id=>s.tasks.find(task=>task.id===id)?.state==="completed");
   const auto=ready&&acceptedCount(args.to)<MAX_ACCEPTED&&(target.delegation==="auto"||(target.delegation==="idle"&&online(target,t)&&!target.busy));
   const task={id:randomUUID(),from:who,to:args.to,text:args.text,kind,scope:args.scope??[],deliverable:args.deliverable??null,...(dependsOn.length?{dependsOn}:{}),state:auto?"accepted":"pending",at:t,...(auto?{acceptedAt:t}:{}),...extra};
   s.tasks.push(task);emit(args.to,"task_request",task);return task;
  }
  function completeTask(task,args){
   if(task.verifies&&args.verdict===undefined)fail(400,"Linked review requires a verdict");
   if(!task.verifies&&args.verdict!==undefined)fail(400,"Verdict requires a linked review");
   task.state="completed";task.closedAt=t;task.result=args.result;
   if(task.verifies)task.verdict=args.verdict;
   const handoff={...(args.artifacts===undefined?{}:{artifacts:args.artifacts}),...(args.checks===undefined?{}:{checks:args.checks}),...(args.nextSteps===undefined?{}:{nextSteps:args.nextSteps})};
   if(Object.keys(handoff).length)task.handoff=handoff;
   emit(task.from,"task_completed",{id:task.id,result:args.result,...(task.handoff?{handoff:task.handoff}:{}),...(task.verifies?{verifies:task.verifies,verdict:task.verdict}:{})});
   return task;
  }
  let result;
  switch(op){
   case "status":return {room:s.room,placeId:s.placeId,self:who,members:Object.fromEntries(ids.map(i=>[i,{...s.members[i],online:online(s.members[i],t)}])),leases:s.leases,tasks:s.tasks.filter(x=>x.from===who||x.to===who).map(x=>({...x,assignment:assignment(x),readiness:beforeGraph.get(x.id)}))};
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
    for(const task of s.tasks.filter(x=>x.to===who&&activeTask(x)&&!allows(self,typeOf(x))))closeTask(task,"declined","Recipient settings");
    if(!enabled(self))for(const task of s.tasks.filter(x=>x.from===who&&activeTask(x)))closeTask(task,"cancelled","Requester paused or disabled coordination");
    result=self;break;
   case "memory_list":{
    // Human operators may always inspect their own notes to remove them after opting out.
    const sharing=enabled(self)&&self.memoryEnabled;
    return {enabled:sharing,notes:s.notes.filter(note=>actor.operator&&note.author===who||sharing&&enabled(s.members[note.author])&&s.members[note.author].memoryEnabled)};
   }
   case "memory_put":{
    if(a.note===undefined){
     if(s.notes.length>=MAX_NOTES||s.notes.filter(n=>n.author===who).length>=MAX_OWN_NOTES)fail(409,"Shared note capacity reached");
     const note={id:randomUUID(),author:who,version:1,title:a.title,text:a.text,kind:a.kind,at:t};
     s.notes.push(note);result=note;
    }else{
     const note=s.notes.find(n=>n.id===a.note&&n.author===who);
     if(!note)fail(404,"Unknown owned note");
     if(note.version!==a.expectedVersion)fail(409,"Note version changed; read it again");
     Object.assign(note,{title:a.title,text:a.text,kind:a.kind,at:t,version:note.version+1});result=note;
    }
    break;
   }
   case "memory_remove":{
    const note=s.notes.find(n=>n.id===a.note&&n.author===who);
    if(!note)fail(404,"Unknown owned note");
    if(note.version!==a.expectedVersion)fail(409,"Note version changed; read it again");
    s.notes=s.notes.filter(n=>n!==note);result={removed:true,id:note.id};break;
   }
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
   case "request":result=createTask(a,{},beforeGraph);break;
   case "work_plan":{
    // All changes live on the same cloned room state. Any invalid step rolls back the entire plan.
    const group=randomUUID(),steps=new Map(),ancestors=new Map();
    for(const step of a.steps){
     if(steps.has(step.key))fail(400,"Duplicate step key");
     const keys=[...new Set([...(step.after??[]),...(step.verify?[step.verify]:[])])];
     if(keys.length>4||keys.some(key=>!steps.has(key)))fail(400,"Plan edges must reference earlier steps");
     const deps=new Set(keys);
     for(const key of keys)for(const ancestor of ancestors.get(key))deps.add(ancestor);
     if(step.kind==="implementation"&&!step.scope?.length)fail(400,"Implementation plan steps require explicit paths");
     // Parallel implementations must not overlap; sequential dependencies can share paths.
     for(const [key,prior] of steps){
      if(step.kind==="implementation"&&prior.kind==="implementation"&&!deps.has(key)&&prior.scope.some(p=>(step.scope??[]).some(q=>overlaps(p,q))))fail(409,"Parallel implementation scopes overlap");
     }
     let verifies;
     if(step.verify){
      const prior=steps.get(step.verify);
      if(step.kind!=="review"||prior.kind!=="implementation"||prior.to===step.to)fail(400,"Linked review requires a different implementation agent");
      verifies=prior.id;
     }
     const task=createTask({...step,dependsOn:keys.map(key=>steps.get(key).id)},{group,step:step.key,...(verifies?{verifies}:{})});
     steps.set(step.key,task);ancestors.set(step.key,deps);
    }
    result={group,tasks:[...steps.values()]};break;
   }
   case "handoff":{
    const task=taskBy(a.task);ensureAssigned(task);ensureAssignment(task,a.expectedAssignment);
    if(running(task))fail(409,"Stop managed execution before handing off");
    if((task.handoffs??0)>=4)fail(409,"Handoff limit reached");
    if(s.tasks.filter(x=>x.to===who&&x.state==="pending").length>=MAX_PENDING)fail(409,"Recipient queue is full");
    task.handoffs=(task.handoffs??0)+1;task.state="pending";task.assignment=assignment(task)+1;delete task.acceptedAt;
    emit(task.from,"task_decision",{id:task.id,state:"pending",reason:a.reason,handoff:true});result=task;break;
   }
   case "reassign":{
    const task=taskBy(a.task);
    if(task.from!==who||task.state!=="pending"||running(task)||assignment(task)!==a.expectedAssignment)fail(409,"Only requester operator may reassign a current pending task");
    const target=peer(a.to);
    if(a.to===task.to||!allows(target,typeOf(task)))fail(403,"New recipient unavailable or disallows task type");
    if((task.reassignments??0)>=4)fail(409,"Reassignment limit reached");
    if(s.tasks.filter(x=>x.to===a.to&&x.state==="pending").length>=MAX_PENDING)fail(409,"Recipient queue is full");
    if(task.verifies&&s.tasks.find(x=>x.id===task.verifies)?.to===a.to||s.tasks.some(x=>x.verifies===task.id&&x.to===a.to))fail(409,"Review must remain independent");
    const old=task.to;
    task.to=a.to;task.assignment=assignment(task)+1;task.reassignments=(task.reassignments??0)+1;
    if(task.execution?.id&&!task.runHistory?.includes(task.execution.id))task.runHistory=[...(task.runHistory??[]),task.execution.id];
    delete task.progress;delete task.progressCount;delete task.execution;delete task.runCount;delete task.acceptedAt;
    emit(old,"task_decision",{id:task.id,state:"reassigned"});
    emit(a.to,"task_request",task);emit(who,"task_decision",{id:task.id,state:"pending",reassigned:true});result=task;break;
   }
   case "run_begin":{
    const task=taskBy(a.task);ensureAssigned(task);
    if(!self.managedExecution||assignment(task)!==a.expectedAssignment)fail(403,"Managed execution disabled or assignment changed");
    if(s.tasks.some(x=>x.to===who&&running(x)))fail(409,"A managed run already exists; confirm its stop before retrying");
    if((task.runCount??0)>=4)fail(409,"Managed run limit reached");
    if(s.tasks.some(x=>x.execution?.id===a.run||x.runHistory?.includes(a.run)))fail(409,"Run ID already used");
    task.runHistory=[...(task.runHistory??[]),a.run];
    task.runCount=(task.runCount??0)+1;task.execution={id:a.run,state:"running",at:t};
    self.busy=true;self.lastSeenAt=t;
    emit(task.from,"task_progress",{id:task.id,update:"Recipient human started a managed read-only session",at:t});
    result={task:task.id,run:a.run,assignment:assignment(task)};break;
   }
   case "run_end":{
    const task=taskBy(a.task);
    if(task.to!==who||!running(task)||task.execution.id!==a.run)fail(409,"No matching managed run");
    if(a.result!==undefined){
     if(a.outcome!=="finished"||!self.managedExecution)fail(403,"Only an authorized finished run can publish a result");
     ensureAssigned(task);completeTask(task,a);
    }else if(a.verdict!==undefined)fail(400,"Verdict requires a result");
    task.execution={...task.execution,state:a.outcome,endedAt:t};
    emit(task.from,"task_progress",{id:task.id,update:"Managed session "+a.outcome,at:t});result=task;break;
   }
   case "decide":{
    const task=taskBy(a.task);
    if(task.to!==who||task.state!=="pending")fail(409,"Only recipient may decide a pending request");
    ensureAssignment(task,a.expectedAssignment);
    if(a.accept&&(!allows(self,typeOf(task))||!enabled(s.members[task.from])))fail(403,"Delegation disabled");
    if(a.accept&&beforeGraph.get(task.id)!=="ready")fail(409,"Prerequisites are not complete");
    if(a.accept&&acceptedCount(who)>=MAX_ACCEPTED)fail(409,"Recipient is at the delegated task limit");
    if(a.accept){task.state="accepted";task.acceptedAt=t;const data={id:task.id,state:task.state};emit(task.from,"task_decision",data);emit(who,"task_decision",data)}
    else closeTask(task,"declined","Recipient declined");
    result=task;break;
   }
   case "progress":{
    const task=taskBy(a.task);
    if(task.to!==who||task.state!=="accepted")fail(409,"Only assigned agent may update an accepted task");
    if(!allows(self,typeOf(task))||!enabled(s.members[task.from]))fail(403,"Task no longer authorized");
    ensureAssignment(task,a.expectedAssignment);
    if(running(task))fail(409,"Managed execution owns this task");
    if((task.progressCount??0)>=MAX_PROGRESS)fail(409,"Task progress update limit reached");
    task.progressCount=(task.progressCount??0)+1;task.progress={text:a.update,at:t};
    emit(task.from,"task_progress",{id:task.id,update:a.update,at:t});result=task;break;
   }
   case "cancel":{
    const task=taskBy(a.task);
    if(!activeTask(task))fail(409,"Task is no longer active");
    closeTask(task,"cancelled",a.reason);result=task;break;
   }
   case "complete":{
    const task=taskBy(a.task);ensureAssigned(task);ensureAssignment(task,a.expectedAssignment);
    if(running(task))fail(409,"Managed execution owns this task");
    result=completeTask(task,a);break;
   }
  }
  if(graphChanges)notifyDependencyChanges(s.tasks,beforeGraph,emit);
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