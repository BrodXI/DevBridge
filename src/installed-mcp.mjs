import {readPrivate,agentEnvironment} from "./installer-setup.mjs";
try{
 const env=agentEnvironment(readPrivate(process.argv[2]),process.env);
 delete process.env.DEVBRIDGE_OPERATOR_TOKEN;
 delete process.env.DEVBRIDGE_CLAUDE_CHANNEL;
 delete process.env.DEVBRIDGE_CODEX_RECEIPTS;
 Object.assign(process.env,env);
 await import("./mcp.mjs");
}catch{console.error("DevBridge: unable to load the private pilot connection or MCP server.");process.exitCode=1}
