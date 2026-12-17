import {EventEmitter} from "node:events";
import {StringDecoder} from "node:string_decoder";
// App Server uses newline-delimited JSON-RPC without the jsonrpc member.
// No automatic retry of side-effecting requests or approval response.
export function createCodexRpc(child,{timeoutMs=30000,maxFrame=4*1024*1024}={}){
 const events=new EventEmitter(),pending=new Map(),decoder=new StringDecoder("utf8");
 let next=1,buffer="",closed=false;
 function close(reason="App Server connection closed"){
  if(closed)return;closed=true;
  for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error(reason))}
  pending.clear();events.emit("closed",reason);
 }
 function fail(reason){close(reason);child.kill()}
 function write(frame){
  if(closed||child.stdin.destroyed)throw Error("App Server connection closed");
  const line=JSON.stringify(frame)+"\n";
  if(Buffer.byteLength(line)>maxFrame)throw Error("App Server request too large");
  child.stdin.write(line,error=>{if(error)fail("App Server write failed")});
 }
 function handle(line){
  let msg;try{msg=JSON.parse(line)}catch{fail("Invalid App Server frame");return}
  if(!msg||typeof msg!=="object"||Array.isArray(msg)){fail("Invalid App Server envelope");return}
  if(typeof msg.method==="string"){
   if(Object.hasOwn(msg,"id")){
    // No permission, input, dynamic tool, auth or other server request is auto-approved.
    // Terminate instead of guessing the response schema or allowing a new side effect.
    fail("App Server requested local interaction; pilot stopped without granting it");return;
   }
   events.emit("notification",msg);return;
  }
  const p=pending.get(msg.id);
  if(!p)return;
  pending.delete(msg.id);clearTimeout(p.timer);
  if(Object.hasOwn(msg,"error"))p.reject(Error("App Server rejected "+p.method));
  else if(Object.hasOwn(msg,"result"))p.resolve(msg.result);
  else {p.reject(Error("Malformed App Server response"));fail("Malformed App Server response")}
 }
 child.stdout.on("data",chunk=>{
  if(closed)return;
  buffer+=decoder.write(chunk);
  let i;
  while(!closed&&(i=buffer.indexOf("\n"))>=0){
   if(i>maxFrame){fail("App Server frame too large");return}
   const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(line.trim())handle(line);
  }
  if(buffer.length>maxFrame)fail("App Server frame too large");
 });
 child.once("error",()=>close("App Server process failed"));
 child.once("exit",()=>close());child.stdout.once("end",()=>close());child.stdin.on("error",()=>fail("App Server stdin failed"));
 function request(method,params){
  if(closed)return Promise.reject(Error("App Server connection closed"));
  if(pending.size>=16)return Promise.reject(Error("Too many App Server requests"));
  return new Promise((resolve,reject)=>{
   const id=next++,timer=setTimeout(()=>fail("App Server request timed out"),timeoutMs);
   pending.set(id,{resolve,reject,timer,method});
   try{write({id,method,params})}catch(error){pending.delete(id);clearTimeout(timer);reject(error);fail("App Server write failed")}
  });
 }
 return {request,notify:(method,params)=>write({method,...(params===undefined?{}:{params})}),events,close:()=>{close();child.kill()},get closed(){return closed}};
}
