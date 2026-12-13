import {createInterface} from "node:readline";
const threadId="fixture-thread",turnId="fixture-turn";
let initialized=false,active=false;
const send=frame=>process.stdout.write(JSON.stringify(frame)+"\n");
const result=(id,value)=>send({id,result:value});
const event=(method,params)=>send({method,params});
for await(const line of createInterface({input:process.stdin})){
 const {method,id,params}=JSON.parse(line);
 if(method==="initialize"){result(id,{userAgent:"devbridge-test-fixture"});continue}
 if(method==="initialized"){initialized=true;continue}
 if(!initialized)throw Error("Missing initialization");
 if(method==="thread/start"){
  if(params.sandbox!=="read-only"||params.approvalPolicy!=="on-request")throw Error("Unexpected policy");
  result(id,{thread:{id:threadId},sandbox:{type:"readOnly"},approvalPolicy:"on-request"});continue;
 }
 if(method==="turn/start"){
  if(active||params.threadId!==threadId)throw Error("Unexpected turn");
  active=true;const turn={id:turnId,status:"inProgress"};
  event("turn/started",{threadId,turn});result(id,{turn});continue;
 }
 if(method==="turn/steer"){
  if(!active||params.threadId!==threadId||params.expectedTurnId!==turnId||!/^Local DevBridge notice: unread peer coordination event #[0-9]+\./.test(params.input[0]?.text))throw Error("Unexpected steering");
  result(id,{turnId});continue;
 }
 if(method==="fixture/complete"&&active){
  active=false;event("turn/completed",{threadId,turn:{id:turnId,status:"completed"}});continue;
 }
 throw Error("Unexpected fixture message");
}
