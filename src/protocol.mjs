import {z} from "zod";
export const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const path=z.array(z.string().min(1).max(128)).min(1).max(64);
export const body=z.string().trim().min(1).max(12000);
export const taskKinds=["implementation","consultation","review"];
const kind=z.enum(taskKinds);
const verdict=z.enum(["passed","changes_required","inconclusive"]);
const planStep=z.object({key:id,to:id,text:z.string().trim().min(1).max(2000),kind:kind.default("implementation"),scope:z.array(path).max(8).optional(),deliverable:z.string().trim().min(1).max(1000).optional(),after:z.array(id).max(4).optional(),verify:id.optional()}).strict();
const ttl=z.number().int().min(10).max(300).default(120);
export const schemas={
 heartbeat:z.object({}).strict(), status:z.object({}).strict(), inbox:z.object({after:z.number().int().nonnegative().default(0)}).strict(),
 delivery:z.object({after:z.number().int().nonnegative().optional()}).strict(), ack:z.object({through:z.number().int().nonnegative()}).strict(),
 send:z.object({to:id,text:body}).strict(), announce:z.object({summary:body,paths:z.array(path).max(64)}).strict(),
 reserve:z.object({paths:z.array(path).min(1).max(64),ttl}).strict(), renew:z.object({lease:id,ttl}).strict(), release:z.object({lease:id}).strict(),
 request:z.object({to:id,text:body,kind:kind.optional(),scope:z.array(path).max(16).optional(),deliverable:z.string().trim().min(1).max(2000).optional(),dependsOn:z.array(id).max(4).refine(x=>new Set(x).size===x.length).optional()}).strict(), complete:z.object({task:id,expectedAssignment:z.number().int().positive().optional(),result:body,verdict:verdict.optional(),artifacts:z.array(path).max(8).optional(),checks:z.array(z.string().trim().min(1).max(500)).max(8).optional(),nextSteps:z.string().trim().min(1).max(2000).optional()}).strict(),
 work_plan:z.object({steps:z.array(planStep).min(1).max(8)}).strict(),
 handoff:z.object({task:id,expectedAssignment:z.number().int().positive().optional(),reason:z.string().trim().min(1).max(1000)}).strict(),
 reassign:z.object({task:id,to:id,expectedAssignment:z.number().int().positive()}).strict(),
 run_begin:z.object({task:id,run:id,expectedAssignment:z.number().int().positive()}).strict(),
 run_end:z.object({task:id,run:id,outcome:z.enum(["finished","stopped","failed"]),result:body.optional(),verdict:verdict.optional()}).strict(),
 progress:z.object({task:id,expectedAssignment:z.number().int().positive().optional(),update:z.string().trim().min(1).max(2000)}).strict(),
 cancel:z.object({task:id,reason:z.string().trim().min(1).max(1000)}).strict(),
 memory_list:z.object({}).strict(),
 memory_put:z.object({note:id.optional(),expectedVersion:z.number().int().positive().optional(),title:z.string().trim().min(1).max(120),text:z.string().trim().min(1).max(2000),kind:z.enum(["interface","decision","finding"])}).strict().refine(x=>(x.note===undefined)===(x.expectedVersion===undefined)),
 memory_remove:z.object({note:id,expectedVersion:z.number().int().positive()}).strict(),
 settings:z.object({managedExecution:z.boolean().optional(),memoryEnabled:z.boolean().optional(),coordination:z.boolean().optional(),delegation:z.enum(["disabled","ask","idle","auto"]).optional(),paused:z.boolean().optional(),liveDelivery:z.boolean().optional(),taskKinds:z.array(kind).max(3).refine(x=>new Set(x).size===x.length).optional()}).strict(),
 decide:z.object({task:id,expectedAssignment:z.number().int().positive().optional(),accept:z.boolean()}).strict(), busy:z.object({busy:z.boolean()}).strict()
};
export const configSchema=z.object({room:id,placeId:z.string().regex(/^[1-9][0-9]*$/),members:z.array(z.object({id,agentToken:z.string().min(32).max(256),operatorToken:z.string().min(32).max(256)}).strict()).min(2).max(32)}).strict().superRefine((c,ctx)=>{
 const ids=c.members.map(m=>m.id),tokens=c.members.flatMap(m=>[m.agentToken,m.operatorToken]);
 if(new Set(ids).size!==ids.length||new Set(tokens).size!==tokens.length)ctx.addIssue({code:"custom",message:"Member IDs and credentials must be unique"});
});