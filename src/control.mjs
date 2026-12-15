import {makeClient} from "./client.mjs";
const [op,json="{}"]=process.argv.slice(2);
if(!["status","inbox","settings","decide","cancel","memory_list","memory_remove","reassign","run_begin","run_end"].includes(op)){console.error("Usage: npm run control -- status|inbox|settings|decide|cancel|memory_list|memory_remove|reassign|run_begin|run_end [JSON]");process.exit(1)}
const client=makeClient({url:process.env.DEVBRIDGE_URL??"http://127.0.0.1:8787",token:process.env.DEVBRIDGE_OPERATOR_TOKEN});
try{console.log(JSON.stringify(await client(op,JSON.parse(json)),null,2))}catch(e){console.error(e.message);process.exitCode=1}