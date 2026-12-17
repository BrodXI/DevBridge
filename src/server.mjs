import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {createRelay,BridgeError} from "./relay.mjs";
import {makeEventStream} from "./stream-server.mjs";
import {createEdgeLimiter} from "./edge.mjs";
export function makeServer(config,options={}){
 const relay=options.relay??createRelay(config,options);
 const serveEvents=makeEventStream(relay,options.stream);
 const allow=createEdgeLimiter(options.edge);
 const server=createServer({headersTimeout:10000,requestTimeout:15000,keepAliveTimeout:5000,connectionsCheckingInterval:1000,maxHeaderSize:8192},async(req,res)=>{
  const reply=(status,value)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(value))};
  try{
   if(req.method==="GET"&&req.url==="/health")return reply(200,{ok:true});
   if(!allow(req)){res.setHeader("retry-after","60");return reply(429,{error:"Request limit reached"})}
   if(req.method==="GET"&&req.url==="/ready"){
    let ready=false;try{ready=options.ready?await options.ready():true}catch{}
    return reply(ready?200:503,{ok:ready});
   }
   if(req.method==="GET"&&req.url==="/v1/events")return await serveEvents(req,res,reply);
   if(req.method!=="POST"||req.url!=="/v1/action")return reply(404,{error:"Not found"});
   if(!req.headers.authorization?.startsWith("Bearer "))return reply(401,{error:"Unauthorized"});
   if(!req.headers["content-type"]?.startsWith("application/json"))return reply(415,{error:"JSON required"});
   if(Number(req.headers["content-length"])>65536)return reply(413,{error:"Request too large"});
   let chunks=[],size=0;
   for await(const chunk of req){size+=chunk.length;if(size>65536){reply(413,{error:"Request too large"});return}chunks.push(chunk)}
   let input;try{input=JSON.parse(Buffer.concat(chunks).toString("utf8"))}catch{return reply(400,{error:"Malformed JSON"})}
   if(!input||typeof input.op!=="string")return reply(400,{error:"Operation required"});
   reply(200,{result:await relay.act(req.headers.authorization.slice(7),input.op,input.args,input.requestId)});
  }catch(e){if(e instanceof BridgeError)reply(e.status,{error:e.message});else{console.error("Relay request failed",e?.name);reply(500,{error:"Internal relay failure"})}}
 });
 server.maxConnections=256;
 return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 let config;
 try{config=JSON.parse(readFileSync(process.env.DEVBRIDGE_CONFIG??".devbridge/config.json","utf8"))}
 catch{throw Error("Unable to read relay configuration")}
 const databaseUrl=process.env.DATABASE_URL_FILE?readFileSync(process.env.DATABASE_URL_FILE,"utf8").trim():process.env.DATABASE_URL;
 if(process.env.DATABASE_URL_FILE&&(!databaseUrl||process.env.DATABASE_URL))throw Error("Supply exactly one database connection source");
 const host=process.env.HOST??"127.0.0.1",port=Number(process.env.PORT??8787);
 let pool,options;
 if(databaseUrl){
  const {default:pg}=await import("pg");
  const {createPostgresRelay}=await import("./postgres.mjs");
  pool=new pg.Pool({connectionString:databaseUrl,connectionTimeoutMillis:5000,statement_timeout:10000,idle_in_transaction_session_timeout:15000});
  pool.on("error",()=>console.error("Idle PostgreSQL connection failed"));
  try{
   const importState=process.env.DEVBRIDGE_IMPORT_STATE?JSON.parse(readFileSync(process.env.DEVBRIDGE_IMPORT_STATE,"utf8")):undefined;
   options={relay:await createPostgresRelay(config,{pool,importState}),ready:async()=>Boolean((await pool.query({text:"SELECT 1 FROM devbridge_rooms_v1 LIMIT 1",query_timeout:5000})).rowCount)};
  }catch(error){await pool.end();console.error("PostgreSQL relay initialization failed:",error.code??error.name);process.exitCode=1;throw new Error("Unable to initialize PostgreSQL relay")}
 }else{
  if(process.env.DEVBRIDGE_IMPORT_STATE)throw Error("Legacy import requires DATABASE_URL");
  options={file:process.env.DEVBRIDGE_STATE??".devbridge/state.json"};
 }
 const server=makeServer(config,{...options,edge:{trustProxy:process.env.DEVBRIDGE_TRUST_PROXY==="1"}});
 server.on("close",()=>{if(pool)void pool.end().catch(()=>console.error("PostgreSQL shutdown failed"))});
 let stopping=false;
 for(const signal of ["SIGINT","SIGTERM"])process.once(signal,()=>{
  if(stopping)return;stopping=true;
  const timer=setTimeout(()=>server.closeAllConnections(),35000);timer.unref();
  server.close(()=>clearTimeout(timer));
 });
 server.listen(port,host,()=>console.log("DevBridge relay listening on "+host+":"+port));
}