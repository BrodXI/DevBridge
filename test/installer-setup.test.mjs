import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {hostConfig,memberConnection,parseConnection,saveConnection,exportFriend,configureProject,verifyConnection,agentEnvironment,tailscaleOrigin,servePlan,LOCAL_URL,selectedMembers,parseFriendBundle,aiFor} from "../src/installer-setup.mjs";
import {makeServer} from "../src/server.mjs";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
test("host/join independently choose either AI or both, with four distinct members",()=>{
 for(const role of ["host","join"]){
  assert.deepEqual(selectedMembers(role,"claude"),[role+"-claude"]);
  assert.deepEqual(selectedMembers(role,"codex"),[role+"-codex"]);
  assert.deepEqual(selectedMembers(role,"both"),[role+"-claude",role+"-codex"]);
 }
 assert.throws(()=>selectedMembers("unknown","both"));
 assert.throws(()=>aiFor("claude"));
});
test("multi-AI setup preserves private state, exports join-only credentials and verifies all identities",async()=>{
 const root=mkdtempSync(join(tmpdir(),"devbridge installer "));
 try{
  const cfg=hostConfig(root,"123");
  assert.deepEqual(hostConfig(root,"123"),cfg);assert.throws(()=>hostConfig(root,"456"));
  assert.equal(cfg.members.length,4);
  assert.equal(new Set(cfg.members.flatMap(m=>[m.agentToken,m.operatorToken])).size,8);
  const host=selectedMembers("host","both").map(id=>memberConnection(cfg,id,LOCAL_URL));
  const joiners=selectedMembers("join","both").map(id=>memberConnection(cfg,id,"https://example.ts.net:8443"));
  const friend=exportFriend(root,joiners),raw=JSON.parse(readFileSync(friend,"utf8"));
  assert.deepEqual(raw,{version:2,connections:joiners});
  for(const c of host){assert.ok(!JSON.stringify(raw).includes(c.agentToken));assert.ok(!JSON.stringify(raw).includes(c.operatorToken))}
  assert.throws(()=>exportFriend(root,host));assert.throws(()=>parseFriendBundle({...raw,connections:[joiners[0],joiners[0]]}));
  assert.throws(()=>parseFriendBundle({...raw,connections:[joiners[0],{...joiners[1],room:"foreign"}]}));
  assert.throws(()=>parseFriendBundle({...raw,connections:[joiners[0],{...joiners[1],agentToken:joiners[0].agentToken}]}));
  const x=joiners[1];
  assert.throws(()=>parseConnection({...x,url:"http://example.com"},{remote:true}));
  assert.throws(()=>parseConnection({...x,url:"https://user:pass@example.com"}));
  assert.throws(()=>parseConnection({...x,url:"https://example.com/path"}));
  assert.throws(()=>parseConnection({...x,hostToken:host[0].agentToken}));
  assert.throws(()=>parseConnection({...x,version:1}));
  const all=[...host,...joiners];
  for(const c of all){
   saveConnection(root,c);
   const project=configureProject(root,c,process.execPath,"wrapper.mjs");
   assert.ok(project.endsWith("pilot-"+c.member));
   const mcp=readFileSync(join(project,aiFor(c.member)==="claude"?".mcp.json":join(".codex","config.toml")),"utf8");
   assert.ok(mcp.includes(c.member+".connection.json"));assert.ok(!mcp.includes(c.agentToken));assert.ok(!mcp.includes(c.operatorToken));
   const env=agentEnvironment(c,{DEVBRIDGE_OPERATOR_TOKEN:"never",DEVBRIDGE_CLAUDE_CHANNEL:"1",DEVBRIDGE_CODEX_RECEIPTS:"1"});
   assert.equal(env.DEVBRIDGE_OPERATOR_TOKEN,undefined);assert.equal(env.DEVBRIDGE_MEMBER,c.member);
   assert.equal(env.DEVBRIDGE_AGENT_TOKEN,c.agentToken);
   assert.equal(env.DEVBRIDGE_CLAUDE_CHANNEL,aiFor(c.member)==="claude"?"1":undefined);
   assert.equal(env.DEVBRIDGE_CODEX_RECEIPTS,aiFor(c.member)==="codex"?"1":undefined);
  }
  assert.throws(()=>saveConnection(root,{...x,url:"https://another.example.com"}));
  const server=makeServer(cfg);server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
   const url="http://127.0.0.1:"+server.address().port;
   const connections=cfg.members.map(m=>memberConnection(cfg,m.id,url));
   for(const c of connections)assert.deepEqual(await verifyConnection(c),c);
   const actual=connections[0];
   await assert.rejects(verifyConnection({...actual,member:"join-claude"}),/identity/);
   await assert.rejects(verifyConnection({...actual,agentToken:actual.operatorToken,operatorToken:actual.agentToken}));
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
 }finally{rmSync(root,{recursive:true,force:true})}
});
test("Tailscale setup refuses public or unrelated service configuration",()=>{
 const origin=tailscaleOrigin({BackendState:"Running",Self:{DNSName:"host.tail.ts.net."}});
 assert.equal(origin,"https://host.tail.ts.net:8443");
 assert.throws(()=>tailscaleOrigin({BackendState:"NeedsLogin"}));
 assert.equal(servePlan({},origin),"create");
 const own={Web:{"host.tail.ts.net:8443":{Handlers:{"/":{Proxy:LOCAL_URL}}}},TCP:{"8443":{HTTPS:true}}};
 assert.equal(servePlan(own,origin),"reuse");
 assert.throws(()=>servePlan({...own,AllowFunnel:{"host.tail.ts.net:8443":true}},origin),/Funnel/);
 assert.throws(()=>servePlan({Web:{"other":{}}},origin),/Existing/);
});

test("four configured MCP clients share a room without sharing identity or inboxes",{timeout:20000},async()=>{
 const root=mkdtempSync(join(tmpdir(),"devbridge four clients "));
 const cfg=hostConfig(root,"123"),server=makeServer(cfg),clients=[];
 server.listen(0,"127.0.0.1");await once(server,"listening");
 const url="http://127.0.0.1:"+server.address().port;
 try{
  for(const m of cfg.members){
   const c=memberConnection(cfg,m.id,url),file=saveConnection(root,c);
   const client=new Client({name:m.id,version:"1"});clients.push(client);
   await client.connect(new StdioClientTransport({command:process.execPath,args:["src/installed-mcp.mjs",file]}));
   const status=await client.callTool({name:"devbridge_status",arguments:{}});
   assert.ok(!status.isError);assert.equal(JSON.parse(status.content[0].text).self,m.id);
   const tools=(await client.listTools()).tools.map(t=>t.name);
   assert.equal(tools.includes("devbridge_channel_ack"),aiFor(m.id)==="claude");
   assert.equal(tools.includes("devbridge_codex_ack"),aiFor(m.id)==="codex");
  }
  const call=async(i,op,args={})=>{const r=await clients[i].callTool({name:"devbridge_"+op,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text)};
  // Send all 12 directed pairs: same-machine and cross-machine, same-provider and cross-provider.
  for(let i=0;i<4;i++)for(let j=0;j<4;j++)if(i!==j)await call(i,"send",{to:cfg.members[j].id,text:"test "+i+" to "+j});
  for(let i=0;i<4;i++){
   const inbox=await call(i,"inbox");
   assert.equal(inbox.events.length,3);assert.ok(inbox.events.every(e=>e.to===cfg.members[i].id&&e.from!==cfg.members[i].id));
  }
  const attempts=await Promise.all(clients.map(c=>c.callTool({name:"devbridge_reserve",arguments:{paths:[["Workspace","Shared"]]}})));
  assert.equal(attempts.filter(r=>!r.isError).length,1);
  const i=attempts.findIndex(r=>!r.isError);
  await call(i,"release",{lease:JSON.parse(attempts[i].content[0].text).id});
 }finally{await Promise.allSettled(clients.map(c=>c.close()));server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true})}
});
