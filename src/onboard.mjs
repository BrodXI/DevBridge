import {randomBytes} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
import {makeClient} from "./client.mjs";
const [op,a,b]=process.argv.slice(2);
const url=process.env.DEVBRIDGE_URL??"http://127.0.0.1:8787";
const token=()=>randomBytes(32).toString("base64url");
const pair=()=>({agentToken:token(),operatorToken:token()});
const client=credential=>makeClient({url,token:credential});
const read=path=>{
 const contents=readFileSync(path,"utf8");
 try{return JSON.parse(contents)}catch{throw Error("Invalid JSON in secret file")}
};
function saved(path,expected,generate){
 let value;
 try{value=read(path)}catch(error){
  if(error.code!=="ENOENT")throw error;
  value={...expected,...generate()};
  writeFileSync(path,JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
 }
 for(const [key,v] of Object.entries(expected))if(value[key]!==v)throw Error("Secret file belongs to a different operation or member");
 return value;
}
const credentials=v=>({agentToken:v.agentToken,operatorToken:v.operatorToken});
async function verify(v){
 const status=await client(v.operatorToken)("status");
 const agent=await client(v.agentToken)("status");
 if(status.room!==v.room||agent.room!==v.room||status.self!==v.member||agent.self!==v.member||status.credentialRole!=="operator"||agent.credentialRole!=="agent")throw Error("Credential identity mismatch");
}
const operator=()=>client(process.env.DEVBRIDGE_OPERATOR_TOKEN);
try{
 if(op==="invite"&&a&&b){
  const c=operator(),status=await c("status");
  if(status.credentialRole!=="operator"||status.owner!==status.self)throw Error("Room owner operator credential required");
  const v=saved(b,{room:status.room,member:a,operation:"invite"},()=>({inviteToken:token()}));
  const result=await c("invite",{member:a,inviteToken:v.inviteToken});
  console.log("Invitation saved locally; expires "+new Date(result.expiresAt).toISOString()+". Share the file privately.");
 }else if(op==="join"&&a&&b){
  const invite=read(a);
  if(invite.operation!=="invite")throw Error("Expected an invitation file");
  const v=saved(b,{room:invite.room,member:invite.member,operation:"join"},pair);
  try{await client(invite.inviteToken)("join",credentials(v))}catch(error){
   // A response may be lost after the invite was consumed. Verify the exact saved pair.
   try{await verify(v)}catch{throw error}
  }
  await verify(v);console.log("Joined room; agent and operator credentials saved locally.");
 }else if(op==="rotate"&&a&&!b){
  const c=operator();let status;
  try{status=await c("status")}catch(error){
   // Recover a completed rotation with the prewritten pair.
   const v=read(a);if(v.operation!=="rotate")throw error;await verify(v);
   console.log("Saved rotated credentials verified.");process.exit(0);
  }
  if(status.credentialRole!=="operator")throw Error("Human operator credential required");
  const v=saved(a,{room:status.room,member:status.self,operation:"rotate"},pair);
  try{await c("rotate",credentials(v))}catch(error){try{await verify(v)}catch{throw error}}
  await verify(v);console.log("Rotated credentials saved locally; update both clients.");
 }else if((op==="revoke"||op==="cancel_invite")&&a&&!b){
  await operator()(op,{member:a});console.log("Membership or invitation updated.");
 }else throw Error("Usage: npm run onboard -- invite MEMBER INVITE_FILE | join INVITE_FILE CREDENTIAL_FILE | rotate CREDENTIAL_FILE | revoke MEMBER | cancel_invite MEMBER");
}catch(error){console.error(error.message);process.exitCode=1}
