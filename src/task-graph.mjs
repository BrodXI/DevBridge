// Dependencies are immutable edges to earlier tasks created by the same requester.
// Evaluate in insertion order, including transitive failure, without recursion.
export function dependencyStates(tasks){
 const seen=new Map(),result=new Map();
 for(const task of tasks){
  let readiness="ready";
  for(const id of task.dependsOn??[]){
   const prior=seen.get(id);
   if(!prior||prior.task.from!==task.from||["cancelled","declined"].includes(prior.task.state)||prior.task.state==="completed"&&prior.task.verifies&&prior.task.verdict!=="passed"||prior.readiness==="failed"){readiness="failed";break}
   if(prior.task.state!=="completed")readiness="waiting";
  }
  seen.set(task.id,{task,readiness});result.set(task.id,readiness);
 }
 return result;
}
export function notifyDependencyChanges(tasks,before,emit){
 const after=dependencyStates(tasks);
 for(const task of tasks){
  if(task.state!=="pending"||!task.dependsOn?.length||!before.has(task.id)||before.get(task.id)===after.get(task.id))continue;
  const data={id:task.id,readiness:after.get(task.id)};
  emit(task.from,"task_dependency",data);
  emit(task.to,"task_dependency",data);
 }
}
