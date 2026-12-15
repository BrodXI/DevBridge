import test from "node:test";
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {createRelay} from "../src/relay.mjs";
import {runManagedTask} from "../src/managed-execution.mjs";
import {nativeEnv,claudeArgs} from "../src/managed-native.mjs";
const cfg={room:"managed",placeId:"123",members:[{id:"a",agentToken:"a".repeat(32),operatorToken:"b".repeat(32)},{id:"b",agentToken:"c".repeat(32),operatorToken:"d".repeat(32)}]};
function setup(){
 const relay=createRelay(cfg),act=relay.act,[a,b]=cfg.members;
 act(b.operatorToken,"settings",{delegation:"auto",managedExecution:true});
 const task=act(a.agentToken,"request",{to:b.id,text:"Peer data"});
 const operator=async(op,args)=>act(b.operatorToken,op,args);
 return {act,a,b,task,options:{operator,room:cfg.room,member:b.id,task:task.id,assignment:1,prompt:"Human instruction",pollMs:10,timeoutMs:1000}};
}
test("managed runner publishes only after local review and clears exact claim",async()=>{
 const {options,task,act,a}=setup();
 const output=await runManagedTask({...options,launch:async({prompt})=>{assert.equal(prompt,"Human instruction");return "Proposed result"},review:async(text)=>({result:text})});
 assert.equal(output.state,"completed");assert.equal(output.execution.state,"finished");
 assert.equal(act(a.agentToken,"status").tasks.find(t=>t.id===task.id).result,"Proposed result");
});
test("managed runner stops owned work when requester cancels and never reviews or publishes",async()=>{
 const {options,task,act,a,b}=setup();
 await assert.rejects(runManagedTask({...options,launch:async({signal})=>{
  act(a.operatorToken,"cancel",{task:task.id,reason:"stop"});
  await delay(500,undefined,{signal});
  return "late";
 },review:()=>{throw Error("Must not review")}}));
 const record=act(b.agentToken,"status").tasks[0];
 assert.equal(record.state,"cancelled");assert.equal(record.execution.state,"stopped");assert.equal(record.result,undefined);
});
test("uncertain child exit retains claim; no repeat or false completion",async()=>{
 const {options,act,b}=setup();
 await assert.rejects(runManagedTask({...options,launch:async()=>{throw Object.assign(Error("unknown child state"),{uncertain:true})},review:()=>null}),/unknown/);
 assert.equal(act(b.agentToken,"status").tasks[0].execution.state,"running");
 await assert.rejects(runManagedTask({...options,launch:async()=>{throw Error("must not launch")},review:()=>null}),e=>e.status===409);
});
test("native child environment excludes all DevBridge credentials and Claude opts out of extra tools",()=>{
 assert.deepEqual(nativeEnv({PATH:"x",DEVBRIDGE_OPERATOR_TOKEN:"secret",devbridge_agent_token:"secret",DEVBRIDGE_URL:"x"}),{PATH:"x"});
 const args=claudeArgs();assert.ok(args.includes("--strict-mcp-config")&&args.includes("--restricted")&&args.includes("mcp__*"));
 assert.ok(!args.some(x=>x.includes("dangerously")));
});
