// Own the chain and game servers for the lifetime of the container.
// The optional starter hand is a separate browser job, never the game server.
import { LocalDemo } from "../backend/test/local-demo.mjs";
import { writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { spawn } from "node:child_process";
const stop = new AbortController();
const stack = new LocalDemo(stop.signal, {walletOnly:true});
for (const signal of ["SIGTERM","SIGINT"]) process.once(signal,()=>stop.abort());
let stage;
try {
  if (!["0","1"].includes(process.env.SAMPLE_GAME)) throw Error("SAMPLE_GAME must be 0 or 1");
  // Three seats, backend matchmaking, session relay, single hand, certified fast deal.
  await stack.start("managed", value=>stage=value, 3, true, false, true, false, true, false, true, true);
  const end = Promise.race([once(stop.signal,"abort"),stack.serviceExit.then(()=>{
    if (!stop.signal.aborted) throw Error("Local game process exited");
  })]);
  let sample = null;
  if (process.env.SAMPLE_GAME==="1") {
    stage="SAMPLE";
    console.log("예시 경기 생성 중");
    const proc=spawn(process.execPath,["../docker/hand.mjs"],{stdio:"inherit",timeout:900000,signal:stop.signal});
    const status=await Promise.race([once(proc,"exit"),end]);
    if (stop.signal.aborted) process.exit(0);
    if (status[0]!==0) throw Error("Sample hand failed. To start a fresh game without a sample, set SAMPLE_GAME=0");
    const {readFile}=await import("node:fs/promises");
    sample=JSON.parse(await readFile(".runtime/game.json","utf8")).match;
  }
  await writeFile(join(stack.dist,"sample.json"),JSON.stringify({match:sample}));
  await writeFile(".runtime/ready","ok");
  await end;
} catch (e) {
  if (!stop.signal.aborted) { console.error(stage,e.message); process.exitCode=1; }
} finally {
  stop.abort();
  await stack.close();
}
