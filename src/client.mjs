export function makeClient({url,token,fetcher=fetch}){
 const endpoint=new URL("/v1/action",url);
 if(endpoint.protocol!=="https:"&&!(endpoint.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(endpoint.hostname)))throw Error("HTTPS required for remote relay connections");
 if(!token)throw Error("Missing DevBridge credential");
 return async(op,args={})=>{
  const res=await fetcher(endpoint,{method:"POST",redirect:"error",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify({op,args}),signal:AbortSignal.timeout(15000)});
  const data=await res.json();
  if(!res.ok)throw Error("Relay "+res.status+": "+data.error);
  return data.result;
 };
}