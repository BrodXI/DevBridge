import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {createEdgeLimiter} from "../src/edge.mjs";
import {makeServer} from "../src/server.mjs";
const request=(ip,header)=>({socket:{remoteAddress:ip},headers:header?{"x-devbridge-client-ip":header}:{}});
test("edge budget ignores spoofed proxy headers by default and bounds IPs",()=>{
 let t=0;const allow=createEdgeLimiter({perIp:2,total:5,maxIps:2,now:()=>t});
 assert.equal(allow(request("127.0.0.1","1.1.1.1")),true);
 assert.equal(allow(request("::ffff:127.0.0.1","2.2.2.2")),true);
 assert.equal(allow(request("127.0.0.1","3.3.3.3")),false);
 assert.equal(allow(request("192.0.2.1")),true);
 assert.equal(allow(request("192.0.2.2")),false);
 assert.equal(allow(request("192.0.2.1")),false);
 t=60000;assert.equal(allow(request("192.0.2.2")),true);
 t=0;assert.equal(allow(request("192.0.2.2")),true);assert.equal(allow(request("192.0.2.2")),false);
});
test("trusted gateway mode requires exactly one valid source IP",()=>{
 const allow=createEdgeLimiter({trustProxy:true,perIp:1});
 assert.equal(allow(request("127.0.0.1")),false);
 assert.equal(allow(request("127.0.0.1","192.0.2.1, 192.0.2.2")),false);
 assert.equal(allow(request("127.0.0.1","192.0.2.1")),true);
 assert.equal(allow(request("127.0.0.1","192.0.2.1")),false);
 assert.equal(allow(request("127.0.0.1","192.0.2.2")),true);
});
test("HTTP readiness distinguishes storage failure and rejects abusive requests before relay",async()=>{
 let healthy=true,actions=0;
 const relay={act(){actions++;return {ok:true}}};
 const server=makeServer(null,{relay,ready:async()=>{if(!healthy)throw Error("secret connection string");return true},edge:{perIp:3}});
 server.listen(0,"127.0.0.1");await once(server,"listening");
 const url="http://127.0.0.1:"+server.address().port;
 try{
  assert.equal((await fetch(url+"/ready")).status,200);
  healthy=false;const unavailable=await fetch(url+"/ready");
  assert.equal(unavailable.status,503);assert.deepEqual(await unavailable.json(),{ok:false});
  assert.equal((await fetch(url+"/health")).status,200);
  const action=()=>fetch(url+"/v1/action",{method:"POST",headers:{authorization:"Bearer invalid","content-type":"application/json"},body:'{"op":"status"}'});
  assert.equal((await action()).status,200);
  const limited=await action();assert.equal(limited.status,429);assert.equal(limited.headers.get("retry-after"),"60");
  assert.equal(actions,1);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
});
