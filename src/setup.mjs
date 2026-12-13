import {randomBytes} from "node:crypto";
import {mkdirSync,writeFileSync} from "node:fs";
import {configSchema} from "./protocol.mjs";
const [placeId,room="roblox-dev",...names]=process.argv.slice(2);
if(!placeId){console.error("Usage: npm run setup -- PLACE_ID [ROOM] [MEMBER1 MEMBER2 ...]");process.exit(1)}
const token=()=>randomBytes(32).toString("base64url");
const config=configSchema.parse({placeId,room,members:(names.length?names:["claude","codex"]).map(id=>({id,agentToken:token(),operatorToken:token()}))});
mkdirSync(".devbridge",{recursive:true});
writeFileSync(".devbridge/config.json",JSON.stringify(config,null,2),{flag:"wx",mode:0o600});
console.log("Created .devbridge/config.json. Share each member's own credentials securely, never commit them.");