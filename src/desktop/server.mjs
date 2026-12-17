import {createServer} from "node:http";
import {randomBytes,timingSafeEqual} from "node:crypto";
import {readFileSync} from "node:fs";
import {fileURLToPath,pathToFileURL} from "node:url";
import {join} from "node:path";
import {createController} from "./controller.mjs";
const assets=new Map([["/","index.html"],["/app.js","app.js"],["/style.css","style.css"]].map(([url,file])=>[url,{body:readFileSync(new URL(file,import.meta.url)),type:file.endsWith(".js")?"text/javascript":file.endsWith(".css")?"text/css":"text/html"}]));
const equal=(a,b)=>typeof a==="string"&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export async function startDashboard({controller,data,token=randomBytes(32).toString("base64url")}={}){
 controller??=createController({data});
 let origin,busy=false,closing=false;
 const server=createServer({headersTimeout:5000,requestTimeout:10000,maxHeaderSize:8192},async(req,res)=>{
  res.setHeader("cache-control","no-store");res.setHeader("x-content-type-options","nosniff");res.setHeader("referrer-policy","no-referrer");
  res.setHeader("content-security-policy","default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  const reply=(code,obj)=>{res.writeHead(code,{"content-type":"application/json; charset=utf-8"});res.end(JSON.stringify(obj))};
  if(req.headers.host!==new URL(origin).host||req.socket.remoteAddress!=="127.0.0.1")return reply(403,{error:"Local dashboard only"});
  if(req.method==="GET"&&assets.has(req.url)){
   const asset=assets.get(req.url);res.writeHead(200,{"content-type":asset.type+"; charset=utf-8"});return res.end(asset.body);
  }
  if(req.method!=="POST"||req.url!=="/api")return reply(404,{error:"Not found"});
  if(req.headers.origin!==origin||!equal(req.headers["x-devbridge-session"],token)||req.headers["content-type"]!=="application/json")return reply(403,{error:"Unauthorized dashboard request"});
  if(closing)return reply(503,{error:"Dashboard closing"});
  if(busy)return reply(409,{error:"Another dashboard request is in progress"});
  busy=true;
  try{
   let size=0;const chunks=[];
   for await(const chunk of req){size+=chunk.length;if(size>131072)return reply(413,{error:"Request too large"});chunks.push(chunk)}
   const input=JSON.parse(Buffer.concat(chunks).toString("utf8"));
   if(!input||typeof input.op!=="string"||input.args!==undefined&&(!input.args||typeof input.args!=="object"||Array.isArray(input.args)))return reply(400,{error:"Invalid dashboard request"});
   return reply(200,{result:await controller.command(input.op,input.args)});
  }catch(e){
   // Do not serialize provider exceptions, Zod input or credentials.
   const status=Number.isInteger(e.status)&&e.status>=400&&e.status<600?e.status:400;
   const message=e.status?String(e.message).slice(0,500):e.code==="EADDRINUSE"?"Relay port already in use. Close the old wizard or another host.":e.name==="ZodError"?"Invalid connection file or request.":"Operation failed. Check connection, existing pilot files, and local AI/Tailscale setup.";
   return reply(status,{error:message});
  }finally{busy=false}
 });
 server.maxConnections=16;
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
 origin="http://127.0.0.1:"+server.address().port;
 return {origin,token,url:origin+"/#"+token,async close(){if(closing)return;closing=true;await controller.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 if(process.platform!=="win32"||!process.env.LOCALAPPDATA)throw Error("Windows dashboard launcher required");
 const data=join(process.env.LOCALAPPDATA,"DevBridgeData","multi-ai-v2");
 const dashboard=await startDashboard({data});
 // The native host owns stdin. Closing it shuts down the local relay and managed runs.
 console.log(dashboard.url);
 let stopping=false;
 const shutdown=async()=>{if(stopping)return;stopping=true;await dashboard.close();process.exit(0)};
 process.stdin.resume();process.stdin.on("end",()=>void shutdown());process.once("SIGINT",()=>void shutdown());process.once("SIGTERM",()=>void shutdown());
}
