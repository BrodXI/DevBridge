import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
export function currentRun(status,{room,member,task,assignment,run}){
 if(status.room!==room||status.self!==member||(status.credentialRole&&status.credentialRole!=="operator"))return false;
 const self=status.members?.[member];
 const item=status.tasks?.find(t=>t.id===task);
 return Boolean(self?.managedExecution&&self.coordination&&!self.paused&&!self.revoked&&self.delegation!=="disabled"&&item?.state==="accepted"&&item.to===member&&(item.assignment??1)===assignment&&self.taskKinds.includes(item.kind??"implementation")&&item.readiness==="ready"&&item.execution?.id===run&&item.execution.state==="running");
}
export async function runManagedTask({operator,room,member,task,assignment,prompt,launch,review,signal,pollMs=2000,timeoutMs=300000,run=randomUUID()}){
 if(!/^[a-zA-Z0-9_-]{1,64}$/.test(task)||!Number.isSafeInteger(assignment)||assignment<1||typeof prompt!=="string"||!prompt.trim()||prompt.length>12000||typeof launch!=="function"||typeof review!=="function"||!Number.isSafeInteger(pollMs)||pollMs<10||!Number.isSafeInteger(timeoutMs)||timeoutMs<100)throw Error("Invalid managed task configuration");
 const args={room,member,task,assignment,run};
 const stop=new AbortController(),watchStop=new AbortController();
 const abort=()=>stop.abort();
 const requestSignal=()=>AbortSignal.any([stop.signal,AbortSignal.timeout(5000)]);
 if(signal?.aborted)abort();else signal?.addEventListener("abort",abort,{once:true});
 let claimed=false,childSettled=false,monitor,reason="stopped",output;
 const verify=async()=>currentRun(await operator("status",{},{signal:requestSignal()}),args);
 const timer=setTimeout(abort,timeoutMs);timer.unref?.();
 try{
  stop.signal.throwIfAborted();
  const status=await operator("status",{},{signal:requestSignal()});
  if(status.room!==room||status.self!==member||status.credentialRole&&status.credentialRole!=="operator")throw Error("Managed operator identity mismatch");
  await operator("run_begin",{task,run,expectedAssignment:assignment},{signal:requestSignal()});claimed=true;
  if(!await verify())throw Error("Run authorization changed before launch");
  stop.signal.throwIfAborted();
  monitor=(async()=>{
   try{
    while(!watchStop.signal.aborted){
     await delay(pollMs,undefined,{signal:watchStop.signal});
     if(!await verify()){abort();return}
    }
   }catch{if(!watchStop.signal.aborted)abort()}
  })();
  // launch must resolve/reject ONLY after the owned child has exited. If it cannot establish that,
  // it throws an error marked uncertain; leave the durable claim for manual recovery.
  try{output=await launch({prompt,signal:stop.signal});childSettled=true}
  catch(error){childSettled=!error?.uncertain;reason=stop.signal.aborted?"stopped":"failed";throw error}
  if(stop.signal.aborted||!await verify())throw Error("Run no longer authorized");
  watchStop.abort();await monitor;stop.signal.throwIfAborted();
  // No automatic publication based on a zero process exit code. The human reviews actual output.
  const proposal=await review(output,{signal:stop.signal});
  stop.signal.throwIfAborted();
  if(!await verify())throw Error("Run authorization changed before publication");
  const end={task,run,outcome:"finished"};
  if(proposal){end.result=proposal.result;if(proposal.verdict!==undefined)end.verdict=proposal.verdict}
  const finished=await operator("run_end",end,{signal:requestSignal()});claimed=false;return finished;
 }finally{
  watchStop.abort();if(monitor)await monitor;
  clearTimeout(timer);signal?.removeEventListener("abort",abort);
  // Do not clear a claim on uncertain process exit or blindly retry an ambiguous terminal operation.
  if(claimed&&(childSettled||!monitor)){
   try{await operator("run_end",{task,run,outcome:reason},{signal:AbortSignal.timeout(5000)})}catch{}
  }
 }
}
