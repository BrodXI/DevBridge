import {randomUUID} from "node:crypto";
export function makeClient({url,token,fetcher=fetch}){
 const endpoint=new URL("/v1/action",url);
 if(endpoint.protocol!=="https:"&&!(endpoint.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(endpoint.hostname)))throw Error("HTTPS required for remote relay connections");
 if(!token)throw Error("Missing DevBridge credential");
 return async(op,args={},options={})=>{
  const requestId=options.requestId??(["status","inbox","heartbeat"].includes(op)?undefined:randomUUID());
  const body=JSON.stringify({op,args,requestId});
  for(let attempt=0;attempt<2;attempt++){
   let res,data;
   try{
    res=await fetcher(endpoint,{method:"POST",redirect:"error",headers:{"content-type":"application/json",authorization:"Bearer "+token},body,signal:AbortSignal.timeout(15000)});
    data=await res.json();
   }catch(e){if(attempt===0&&(!res||res.ok))continue;throw e}
   if(!res.ok)throw Error("Relay "+res.status+": "+data.error);
   return data.result;
  }
 };
}
