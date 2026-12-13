import {spawn} from "node:child_process";
import {createInterface} from "node:readline/promises";
import {isAbsolute,resolve} from "node:path";
import {realpathSync,statSync} from "node:fs";
import {createCodexRpc} from "./codex-rpc.mjs";
import {runCodexTurn} from "./codex-adapter.mjs";
import {makeClient} from "./client.mjs";
const [confirm,dir,...flags]=process.argv.slice(2);
if(confirm!=="--confirm-disposable"||!dir||flags.some(f=>f!=="--peer-notices")||flags.length>1||!process.stdin.isTTY){
 console.error("Usage (interactive terminal): npm run codex-pilot -- --confirm-disposable PATH [--peer-notices]");process.exit(1);
}
const room=process.env.DEVBRIDGE_ROOM,member=process.env.DEVBRIDGE_MEMBER;
const stop=new AbortController();
const interrupt=()=>stop.abort();
process.once("SIGINT",interrupt);process.once("SIGTERM",interrupt);
let rpc;
try{
 const cwd=realpathSync(resolve(dir));
 if(!statSync(cwd).isDirectory())throw Error("Expected disposable project directory");
 const executable=process.env.DEVBRIDGE_CODEX_EXECUTABLE;
 if(!executable||!isAbsolute(executable)||!statSync(executable).isFile())throw Error("Set DEVBRIDGE_CODEX_EXECUTABLE to the installed native Codex executable");
 if(process.platform==="win32"&&!executable.toLowerCase().endsWith(".exe"))throw Error("Use the native Codex .exe, not a shell shim");
 const url=process.env.DEVBRIDGE_URL,token=process.env.DEVBRIDGE_AGENT_TOKEN;
 if(!url||!room||!member||!token)throw Error("Explicit relay URL, room, member and agent token required");
 const client=makeClient({url,token});
 const terminal=createInterface({input:process.stdin,output:process.stdout});
 let prompt;try{prompt=await terminal.question("Human task for disposable read-only Codex session: ",{signal:stop.signal})}finally{terminal.close()}
 if(!prompt.trim())throw Error("Human task required");
 const env={...process.env};
 // Never forward operator credentials. Codex uses its own ordinary local sign-in.
 delete env.DEVBRIDGE_OPERATOR_TOKEN;
 delete env.DEVBRIDGE_CLAUDE_CHANNEL;
 env.DEVBRIDGE_CODEX_RECEIPTS="1";
 const child=spawn(executable,["app-server"],{cwd,env,stdio:["pipe","pipe","pipe"],windowsHide:true});
 // Do not print raw server stderr or protocol frames, which may contain private data.
 child.stderr.resume();
 rpc=createCodexRpc(child);
 await runCodexTurn({rpc,client,room,member,cwd,prompt,peerNotices:flags.includes("--peer-notices"),signal:stop.signal,onDelta:text=>process.stdout.write(text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,"")),onNotice:seq=>console.error("\nDevBridge notice sent for event "+seq+"; awaiting explicit receipt.")});
 console.log("\nManaged Codex turn completed.");
}catch(error){console.error("Codex pilot stopped: "+(error.name==="AbortError"?"interrupted":error.message));process.exitCode=1}
finally{rpc?.close();process.removeListener("SIGINT",interrupt);process.removeListener("SIGTERM",interrupt)}
