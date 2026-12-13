import {createHash} from "node:crypto";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {BridgeError} from "./relay.mjs";
export function makeEventStream(relay,{pollMs=2000,lifetimeMs=25000,maxStreams=64}={}){
 if(![pollMs,lifetimeMs,maxStreams].every(n=>Number.isSafeInteger(n)&&n>0)||lifetimeMs>60000||maxStreams>256)throw Error("Invalid event stream limits");
 const streams=new Set();
 return async function serve(req,res,reply){
  const auth=req.headers.authorization;
  if(!auth?.startsWith("Bearer "))return reply(401,{error:"Unauthorized"});
  const token=auth.slice(7);
  if(!token||token.length>256)return reply(401,{error:"Unauthorized"});
  const key=createHash("sha256").update(token).digest("hex");
  if(streams.has(key))return reply(409,{error:"An event stream is already open for this credential on this relay"});
  if(streams.size>=maxStreams)return reply(503,{error:"Event stream capacity reached"});
  streams.add(key);
  const closed=new AbortController();
  const onClose=()=>closed.abort();
  res.once("close",onClose);
  const signal=AbortSignal.any([closed.signal,AbortSignal.timeout(lifetimeMs)]);
  const frame=async value=>{
   signal.throwIfAborted();
   if(!res.write(JSON.stringify(value)+"\n"))await once(res,"drain",{signal});
  };
  try{
   let cursor;
   while(!signal.aborted){
    // Every batch is freshly authorized; no database transaction is held while streaming.
    const batch=await relay.act(token,"delivery",cursor===undefined?{}:{after:cursor});
    signal.throwIfAborted();
    if(cursor===undefined){
     res.writeHead(200,{"content-type":"application/x-ndjson; charset=utf-8","cache-control":"no-store, no-transform","x-accel-buffering":"no"});
     cursor=batch.acknowledgedThrough;
     await frame({type:"ready",cursor,paused:batch.paused});
    }
    cursor=Math.max(cursor,batch.acknowledgedThrough);
    for(const event of batch.events){
     await frame({type:"event",event});cursor=event.seq;
    }
    await frame({type:"heartbeat",paused:batch.paused});
    await delay(pollMs,undefined,{signal});
   }
  }catch(error){
   if(!signal.aborted&&!res.destroyed){
    const status=error instanceof BridgeError?error.status:500;
    const message=error instanceof BridgeError?error.message:"Internal relay failure";
    if(!res.headersSent)reply(status,{error:message});
    else{
     try{await frame({type:"error",status,error:message})}catch{}
    }
   }
  }finally{
   streams.delete(key);res.removeListener("close",onClose);
   if(!res.destroyed&&!res.writableEnded){
    if(res.writableNeedDrain)res.destroy();else res.end();
   }
  }
 };
}
