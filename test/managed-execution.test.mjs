import test from "node:test";
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {createRelay} from "../src/relay.mjs";
import {runManagedTask} from "../src/managed-execution.mjs";
import {nativeEnv,claudeArgs,runNativeChild} from "../src/managed-native.mjs";
import {spawn} from "node:child_process";
import {once} from "node:events";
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

test("actual Claude-style child returns JSON from human input without shell interpolation",{timeout:5000},async()=>{
 const child=spawn(process.execPath,["-e",'let text="";process.stdin.setEncoding("utf8");process.stdin.on("data",p=>text+=p);process.stdin.on("end",()=>process.stdout.write(JSON.stringify({is_error:false,result:text})))'],{stdio:["pipe","pipe","pipe"]});
 const result=await runNativeChild({provider:"claude",child,prompt:"Human task: $(not-a-command)",signal:new AbortController().signal});
 assert.equal(result,"Human task: $(not-a-command)");
 assert.equal(child.exitCode,0);
});
test("actual managed child is terminated on cancellation before claim is released",{timeout:10000},async()=>{
 const {options,act,a,b,task}=setup();
 let child;
 await assert.rejects(runManagedTask({...options,timeoutMs:5000,launch:async({prompt,signal})=>{
  child=spawn(process.execPath,["-e","process.stdin.resume();setInterval(()=>{},1000)"],{stdio:["pipe","pipe","pipe"]});
  // Register process ownership before triggering cancellation.
  const work=runNativeChild({provider:"claude",child,prompt,signal});
  act(a.operatorToken,"cancel",{task:task.id,reason:"Stop child"});
  return work;
 },review:()=>{throw Error("Must not publish")}}));
 assert.ok(child.exitCode!==null||child.signalCode!==null);
 assert.equal(act(b.agentToken,"status").tasks[0].execution.state,"stopped");
});
test("actual Codex-style App Server subprocess completes a read-only turn",{timeout:8000},async()=>{
 const {act,b,options}=setup();
 const program='const readline=require("node:readline");for (const r of []){};const emit=m=>process.stdout.write(JSON.stringify(m)+"\\n");readline.createInterface({input:process.stdin}).on("line",line=>{const {id,method}=JSON.parse(line);if(method==="initialize")emit({id,result:{}});else if(method==="thread/start")emit({id,result:{thread:{id:"th"},sandbox:{type:"readOnly"},approvalPolicy:"on-request"}});else if(method==="turn/start"){emit({id,result:{turn:{id:"tu",status:"inProgress"}}});setTimeout(()=>{emit({method:"item/agentMessage/delta",params:{threadId:"th",turnId:"tu",delta:"Verified proposal"}});emit({method:"turn/completed",params:{threadId:"th",turn:{id:"tu",status:"completed"}}})},30)}})';
 const child=spawn(process.execPath,["-e",program],{stdio:["pipe","pipe","pipe"]});
 const result=await runNativeChild({provider:"codex",child,cwd:process.cwd(),prompt:options.prompt,room:cfg.room,member:b.id,client:async(op,args)=>act(b.agentToken,op,args),signal:new AbortController().signal});
 assert.equal(result,"Verified proposal");
 assert.ok(child.exitCode!==null||child.signalCode!==null);
});
