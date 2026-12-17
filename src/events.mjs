import {setTimeout as delay} from "node:timers/promises";
import {makeClient,relayEndpoint,RelayHttpError} from "./client.mjs";
class ProtocolError extends Error{}
const MAX_FRAME=1024*1024;
const validCursor=n=>Number.isSafeInteger(n)&&n>=0;
const fatal=error=>error instanceof ProtocolError||(error instanceof RelayHttpError&&error.status<500&&![409,429].includes(error.status));
const waitMs=(error,attempt)=>error instanceof RelayHttpError&&error.status===429?60000:Math.min(10000,250*2**Math.min(attempt,6))*(0.75+Math.random()*0.5);
async function retryDelay(error,attempt,signal){
 if(signal?.aborted)return;
 try{await delay(waitMs(error,attempt),undefined,{signal})}catch(e){if(!signal?.aborted)throw e}
}
export async function* eventFrames({url,token,signal,fetcher=fetch}){
 const endpoint=relayEndpoint(url,"/v1/events");
 if(!token)throw Error("Missing DevBridge credential");
 const timeout=AbortSignal.timeout(35000),combined=signal?AbortSignal.any([signal,timeout]):timeout;
 const response=await fetcher(endpoint,{headers:{authorization:"Bearer "+token,accept:"application/x-ndjson"},redirect:"error",signal:combined});
 if(!response.ok){await response.body?.cancel();throw new RelayHttpError(response.status,"Event stream rejected")}
 if(!response.body||!response.headers.get("content-type")?.startsWith("application/x-ndjson")){
  await response.body?.cancel();throw new ProtocolError("Invalid event stream content type");
 }
 const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
 let buffer="",ready=false,cursor=0;
 try{
  while(true){
   const {value,done}=await reader.read();
   if(done){if(buffer)throw Error("Truncated event stream");break}
   try{buffer+=decoder.decode(value,{stream:true})}catch{throw new ProtocolError("Invalid event stream encoding")}
   let newline;
   while((newline=buffer.indexOf("\n"))!==-1){
    if(newline>MAX_FRAME)throw new ProtocolError("Event frame too large");
    const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
    let frame;try{frame=JSON.parse(line)}catch{throw new ProtocolError("Invalid event frame")}
    if(!frame||typeof frame!=="object")throw new ProtocolError("Invalid event frame");
    if(frame.type==="error"){
     if(!Number.isInteger(frame.status)||frame.status<400||frame.status>599)throw new ProtocolError("Invalid error frame");
     throw new RelayHttpError(frame.status,"Event stream closed");
    }
    if(!ready){
     if(frame.type!=="ready"||!validCursor(frame.cursor)||typeof frame.paused!=="boolean")throw new ProtocolError("Missing stream initialization");
     cursor=frame.cursor;ready=true;yield frame;continue;
    }
    if(frame.type==="heartbeat"){
     if(typeof frame.paused!=="boolean")throw new ProtocolError("Invalid heartbeat");
     yield frame;continue;
    }
    const event=frame.event;
    if(frame.type!=="event"||!event||!validCursor(event.seq)||event.seq<=cursor||typeof event.from!=="string"||typeof event.to!=="string"||typeof event.kind!=="string")throw new ProtocolError("Invalid event ordering or envelope");
    cursor=event.seq;yield frame;
   }
   if(buffer.length>MAX_FRAME)throw new ProtocolError("Event frame too large");
  }
  if(!ready)throw Error("Event stream ended before initialization");
 }finally{
  try{await reader.cancel()}catch{}
  reader.releaseLock();
 }
}
// One logical consumer per agent identity. The callback must be idempotent by room/event sequence.
// Its success means durably processed, not merely placed in a volatile queue.
export async function consumeEvents({url,token,signal,fetcher=fetch,onEvent}){
 if(typeof onEvent!=="function")throw Error("onEvent callback required");
 const action=makeClient({url,token,fetcher});
 let attempt=0;
 while(!signal?.aborted){
  let handlerError;
  try{
   for await(const frame of eventFrames({url,token,signal,fetcher})){
    if(signal?.aborted)return;
    if(frame.type==="ready")attempt=0;
    if(frame.type!=="event")continue;
    try{await onEvent(frame.event)}catch(error){handlerError={error};throw error}
    let ackAttempt=0;
    while(!signal?.aborted){
     try{await action("ack",{through:frame.event.seq},{signal});break}
     catch(error){
      if(signal?.aborted)return;
      if(fatal(error)||error instanceof RelayHttpError&&error.status===409){handlerError={error};throw error}
      await retryDelay(error,ackAttempt++,signal);
     }
    }
   }
  }catch(error){
   if(handlerError)throw handlerError.error;
   if(signal?.aborted)return;
   if(fatal(error))throw error;
   await retryDelay(error,attempt++,signal);continue;
  }
  await retryDelay(undefined,attempt++,signal);
 }
}
