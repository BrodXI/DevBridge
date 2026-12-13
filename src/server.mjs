import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {createRelay,BridgeError} from "./relay.mjs";
export function makeServer(config,options={}){
 const relay=createRelay(config,options);
 return createServer(async(req,res)=>{
  const reply=(status,value)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(value))};
  try{
   if(req.method==="GET"&&req.url==="/health")return reply(200,{ok:true});
   if(req.method!=="POST"||req.url!=="/v1/action")return reply(404,{error:"Not found"});
   if(!req.headers.authorization?.startsWith("Bearer "))return reply(401,{error:"Unauthorized"});
   if(!req.headers["content-type"]?.startsWith("application/json"))return reply(415,{error:"JSON required"});
   let chunks=[],size=0;
   for await(const chunk of req){size+=chunk.length;if(size>65536){reply(413,{error:"Request too large"});return}chunks.push(chunk)}
   let input;try{input=JSON.parse(Buffer.concat(chunks).toString("utf8"))}catch{return reply(400,{error:"Malformed JSON"})}
   if(!input||typeof input.op!=="string")return reply(400,{error:"Operation required"});
   reply(200,{result:relay.act(req.headers.authorization.slice(7),input.op,input.args,input.requestId)});
  }catch(e){if(e instanceof BridgeError)reply(e.status,{error:e.message});else{console.error("Relay request failed",e?.name);reply(500,{error:"Internal relay failure"})}}
 });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const config=JSON.parse(readFileSync(process.env.DEVBRIDGE_CONFIG??".devbridge/config.json","utf8"));
 const host=process.env.HOST??"127.0.0.1",port=Number(process.env.PORT??8787);
 makeServer(config,{file:process.env.DEVBRIDGE_STATE??".devbridge/state.json"}).listen(port,host,()=>console.log("DevBridge relay listening on "+host+":"+port));
}