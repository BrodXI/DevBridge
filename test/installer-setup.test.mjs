import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {hostConfig,memberConnection,parseConnection,saveConnection,exportFriend,configureProject,verifyConnection,agentEnvironment,tailscaleOrigin,servePlan,LOCAL_URL} from "../src/installer-setup.mjs";
import {makeServer} from "../src/server.mjs";
test("host and friend setup preserves private state and does not overwrite config",async()=>{
 const root=mkdtempSync(join(tmpdir(),"devbridge installer "));
 try{
  const cfg=hostConfig(root,"123");
  assert.deepEqual(hostConfig(root,"123"),cfg);assert.throws(()=>hostConfig(root,"456"));
  const c=memberConnection(cfg,"claude",LOCAL_URL),x=memberConnection(cfg,"codex","https://example.ts.net:8443");
  const friend=exportFriend(root,x),raw=JSON.parse(readFileSync(friend,"utf8"));
  assert.deepEqual(raw,x);assert.ok(!JSON.stringify(raw).includes(c.agentToken));assert.ok(!JSON.stringify(raw).includes(c.operatorToken));
  assert.throws(()=>exportFriend(root,c));assert.throws(()=>parseConnection({...x,url:"http://example.com"},{remote:true}));
  assert.throws(()=>parseConnection({...x,url:"https://user:pass@example.com"}));
  assert.throws(()=>parseConnection({...x,url:"https://example.com/path"}));
  assert.throws(()=>parseConnection({...x,hostToken:c.agentToken}));
  saveConnection(root,c);saveConnection(root,x);assert.throws(()=>saveConnection(root,{...x,url:"https://another.example.com"}));
  const project=configureProject(root,c,process.execPath,"wrapper.mjs");
  const mcp=JSON.parse(readFileSync(join(project,".mcp.json"),"utf8"));
  assert.equal(mcp.mcpServers.devbridge.command,process.execPath);
  assert.ok(!JSON.stringify(mcp).includes(c.agentToken));
  const codex=configureProject(root,x,process.execPath,"wrapper.mjs");
  assert.match(readFileSync(join(codex,".codex","config.toml"),"utf8"),/\[mcp_servers.devbridge\]/);
  const env=agentEnvironment(x,{DEVBRIDGE_OPERATOR_TOKEN:"never",DEVBRIDGE_CLAUDE_CHANNEL:"1"});
  assert.equal(env.DEVBRIDGE_OPERATOR_TOKEN,undefined);assert.equal(env.DEVBRIDGE_CLAUDE_CHANNEL,undefined);
  assert.equal(env.DEVBRIDGE_AGENT_TOKEN,x.agentToken);assert.equal(env.DEVBRIDGE_CODEX_RECEIPTS,"1");
  const server=makeServer(cfg);server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
   const url="http://127.0.0.1:"+server.address().port;
   const actual=memberConnection(cfg,"codex",url);
   assert.deepEqual(await verifyConnection(actual),actual);
   await assert.rejects(verifyConnection({...actual,member:"claude"}),/identity/);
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
