// Docker publishes the three ports below on host loopback only.
// The managed demo keeps its actual Anvil, Vite and admission ports private.
import http from "node:http";
import {existsSync} from "node:fs";
const gameOrigin = "http://localhost:5173";
const allowedReaders = new Set([gameOrigin, "http://localhost:9192"]);
const readMethods = new Set(("eth_accounts eth_chainId eth_blockNumber eth_call eth_estimateGas eth_feeHistory eth_gasPrice eth_getBalance eth_getBlockByNumber eth_getBlockByHash eth_getCode eth_getLogs eth_getTransactionCount eth_getTransactionByHash eth_getTransactionReceipt eth_syncing eth_maxPriorityFeePerGas net_version web3_clientVersion").split(" "));
const gameMethods = new Set(["eth_sendTransaction", "eth_signTypedData_v4", "personal_sign", "anvil_mine"]);
for (const port of [5173,8545,8787]) {
  const host = port===5173?"localhost":"127.0.0.1";
  http.createServer(async (req,res)=>{
    const fail=(code)=>{res.writeHead(code); res.end()};
    try {
      if(req.headers.host!==host+":"+port || !req.url.startsWith("/"))return fail(400);
      if (port===5173 && req.url.split("?")[0]==="/demo") {
        res.writeHead(302,{Location:"/","Cache-Control":"no-store"}); return res.end();
      }
      if(!existsSync(".runtime/ready")){
        if(port!==5173 || req.url!=="/")return fail(503);
        res.writeHead(503,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store","Retry-After":"4"});
        return res.end('<!doctype html><html lang="ko"><meta charset=utf-8><meta http-equiv="refresh" content="4"><title>Mental Poker</title><body style="background:#f8f7f2;color:#233146;display:grid;place-items:center;min-height:90vh;font:18px system-ui"><p>♠　로비를 불러오는 중입니다.</p></body></html>');
      }
      const origin=req.headers.origin;
      let payload;
      if(port===8545) {
        if (!allowedReaders.has(origin) || req.url!=="/") return fail(403);
        if(req.method==="POST"){
          const chunks=[]; let total=0;
          for await(const chunk of req){total+=chunk.length;if(total>1048576)return fail(413);chunks.push(chunk)}
          payload=Buffer.concat(chunks);
          const messages=[JSON.parse(payload)].flat();
          if(!messages.every(({method})=>readMethods.has(method)||(origin===gameOrigin&&gameMethods.has(method))))return fail(403);
        } else if(req.method!=="OPTIONS")return fail(405);
      } else if (port===8787 && origin!==gameOrigin) return fail(403);
      else if (port===5173 && !["GET","HEAD"].includes(req.method) && origin!==gameOrigin) return fail(403);
      const headers={...req.headers};
      delete headers.cookie; delete headers.authorization;
      const dest=http.request({host,port,method:req.method,path:req.url,headers},reply=>{
        res.writeHead(reply.statusCode,reply.headers); reply.pipe(res);
      });
      dest.on("error",()=>{if(!res.headersSent)fail(502);else res.destroy()});
      if(payload)dest.end(payload);else req.pipe(dest);
    } catch {fail(400)}
  }).listen(port+10000,"0.0.0.0");
}
