import {randomUUID} from "node:crypto";
export class RelayHttpError extends Error{
 constructor(status,message){super("Relay "+status+": "+message);this.status=status}
}
export function relayEndpoint(url,path){
 const endpoint=new URL(path,url);
 if(endpoint.protocol!=="https:"&&!(endpoint.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(endpoint.hostname)))throw Error("HTTPS required for remote relay connections");
 if(endpoint.username||endpoint.password)throw Error("Relay URL must not include credentials");
 return endpoint;
}
export function makeClient({url,token,fetcher=fetch}){
 const endpoint=relayEndpoint(url,"/v1/action");
 if(!token)throw Error("Missing DevBridge credential");
 return async(op,args={},options={})=>{
  const requestId=options.requestId??(["status","inbox","heartbeat","delivery","ack","memory_list"].includes(op)?undefined:randomUUID());
  const body=JSON.stringify({op,args,requestId});
  for(let attempt=0;attempt<2;attempt++){
   let res,data;
   try{
    res=await fetcher(endpoint,{method:"POST",redirect:"error",headers:{"content-type":"application/json",authorization:"Bearer "+token},body,signal:options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000)});
    data=await res.json();
   }catch(e){if(attempt===0&&!options.signal?.aborted&&(!res||res.ok))continue;throw e}
   if(!res.ok)throw new RelayHttpError(res.status,data.error);
   return data.result;
  }
 };
}
