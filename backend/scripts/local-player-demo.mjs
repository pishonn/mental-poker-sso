import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { app, LocalDemo, rpc } from "../test/local-demo.mjs";

const { Contract, providers } = createRequire(import.meta.url)("ethers");
const stopAfterMatch = process.argv[2] === "--stop-admission-after-match";
const sessionGame = process.argv[2] === "--session-game";
if (process.argv.length !== (stopAfterMatch || sessionGame ? 3 : 2)) {
  process.stderr.write("사용 방법: npm --prefix backend run demo:local -- [--session-game | --stop-admission-after-match]\n");
  process.exit(1);
}

const controller = new AbortController();
const { signal } = controller;
const stop = () => controller.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

const demo = new LocalDemo(signal, { walletOnly: true });
let stage = "START";
try {
  await demo.start("managed", (value) => { stage = value; }, 3, true, !sessionGame, sessionGame);
  process.stdout.write(`로컬 Anvil 시연 준비 완료 ${app}\n`);
  if (stopAfterMatch) {
    stage = "WAIT_FOR_FIRST_MATCH";
    const response = await fetch(app + "deployment.json", { signal });
    if (!response.ok) throw new Error("Deployment configuration unavailable");
    const config = await response.json();
    const { abi } = JSON.parse(await readFile(new URL("../../contracts/out/PokerTable.sol/PokerTable.json", import.meta.url), "utf8"));
    const table = new Contract(config.tableAddress, abi, new providers.StaticJsonRpcProvider(rpc, 31337));
    while (!signal.aborted) {
      const [event] = await table.queryFilter(table.filters.MatchFormed(), config.deploymentBlock);
      if (event) {
        await demo.stopAdmission();
        process.stdout.write("매치가 생성되어 입장 API를 종료했습니다. 브라우저에서 게임을 계속 진행하세요.\n");
        break;
      }
      await delay(1000, undefined, { signal });
    }
  }
  if (!signal.aborted) await once(signal, "abort");
} catch {
  if (!signal.aborted) {
    process.stderr.write(`로컬 시연을 시작하거나 유지할 수 없습니다 (${stage}).\n`);
    process.exitCode = 1;
  }
} finally {
  await demo.close();
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
