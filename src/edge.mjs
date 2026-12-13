import {isIP} from "node:net";
// A bounded, per-process request budget. Only enable proxy mode behind a trusted
// gateway that overwrites the header and is the sole external path to this server.
export function createEdgeLimiter({perIp=300,total=3000,maxIps=2048,trustProxy=false,now=Date.now}={}){
 if(![perIp,total,maxIps].every(n=>Number.isSafeInteger(n)&&n>0)||typeof trustProxy!=="boolean")throw Error("Invalid edge limit configuration");
 let window=-1,count=0,ips=new Map();
 return req=>{
  const t=Math.floor(now()/60000);
  if(t>window){window=t;count=0;ips=new Map()}
  if(count>=total)return false;
  count++;
  let ip=req.socket.remoteAddress??"unknown";
  if(trustProxy){
   const supplied=req.headers["x-devbridge-client-ip"];
   if(typeof supplied!=="string"||!isIP(supplied))return false;
   ip=supplied;
  }
  if(ip.startsWith("::ffff:")&&isIP(ip.slice(7))===4)ip=ip.slice(7);
  if(!ips.has(ip)&&ips.size>=maxIps)return false;
  const previous=ips.get(ip)??0;
  if(previous>=perIp)return false;
  ips.set(ip,previous+1);return true;
 };
}
