import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ethers } from "ethers";
import { makeFinalizationScan, makeFinalizationSender } from "../src/table-finalizer.mjs";

const defaultDeployment = new URL("../../release-work/solo-sepolia-3-backend-queue-managed-rpc/deployment.json", import.meta.url);
const tableArtifact = new URL("../../contracts/out/PokerTable.sol/PokerTable.json", import.meta.url);
const labels = {
  settle: "핸드 정산", "cancel-funding": "예치 기한 만료 · 매치 취소", fold: "베팅 기한 만료 · 자동 폴드", abort: "증명 제출 기한 만료 · 게임 종료"
};

async function openTable(file) {
  const [config, artifact] = await Promise.all([file, tableArtifact].map((path) => readFile(path, "utf8").then(JSON.parse)));
  const { chainId, tableAddress, deploymentBlock, release } = config;
  if ((chainId !== 31337 && chainId !== 421614) || !Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1
    || !ethers.utils.isAddress(tableAddress) || !/^0x[0-9a-f]{64}$/i.test(release?.deploymentBlockHash)
    || !/^0x[0-9a-f]{64}$/i.test(release?.tableRuntimeKeccak256)) {
    throw new Error("검증된 테스트넷 테이블 설정이 필요합니다.");
  }
  const rpc = new URL(process.env.MP_FINALIZER_RPC ?? config.rpcUrl);
  if (rpc.username || rpc.password || rpc.hash || (chainId === 421614 ? rpc.protocol !== "https:"
    : rpc.protocol !== "http:" || rpc.hostname !== "127.0.0.1")) throw new Error("테이블의 테스트넷 RPC 주소를 확인하세요.");
  const provider = new ethers.providers.StaticJsonRpcProvider({ url: rpc.href, timeout: 8000 }, chainId);
  const [actualChain, block, code] = await Promise.all([
    provider.send("eth_chainId", []), provider.getBlock(deploymentBlock), provider.getCode(tableAddress)
  ]);
  if (Number(actualChain) !== chainId || block?.hash.toLowerCase() !== release.deploymentBlockHash.toLowerCase()
    || ethers.utils.keccak256(code) !== release.tableRuntimeKeccak256.toLowerCase()) {
    throw new Error("체인, 배포 블록 또는 계약 코드가 설정과 일치하지 않습니다.");
  }
  const table = new ethers.Contract(tableAddress, artifact.abi, provider);
  const freshHead = (head) => chainId === 31337 || (head.timestamp >= Date.now() / 1000 - 120 && head.timestamp <= Date.now() / 1000 + 30);
  return { table, provider, chainId, deploymentBlock, freshHead };
}

async function main() {
  const args = process.argv.slice(2);
  const files = args.filter((arg) => !arg.startsWith("-"));
  const flags = args.filter((arg) => arg.startsWith("-"));
  if (files.length > 1 || flags.some((flag) => flag !== "--once" && flag !== "--submit")) {
    throw new Error("사용 방법 npm --prefix backend run table:finalizer -- [공개 배포 JSON] [--once] [--submit]");
  }
  const options = await openTable(files[0] ?? defaultDeployment);
  const submit = flags.includes("--submit");
  const once = flags.includes("--once");
  const controller = new AbortController();
  const { signal } = controller;
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  const scan = makeFinalizationScan(options);
  let send;
  if (submit) {
    const key = process.env.MP_FINALIZER_PRIVATE_KEY;
    delete process.env.MP_FINALIZER_PRIVATE_KEY;
    if (typeof key !== "string" || !/^0x[0-9a-f]{64}$/i.test(key) || /^0x0+$/.test(key)) {
      throw new Error("종료 실행 전용 테스트넷 지갑 키를 현재 Terminal에서 설정하세요.");
    }
    const wallet = new ethers.Wallet(key, options.provider);
    console.log(`종료 거래 수수료 지갑 ${wallet.address}`);
    send = makeFinalizationSender({ ...options, wallet, signal, log: console.log });
  }
  console.log(`체인 ${options.chainId} · ${options.table.address} · ${submit ? "자동 제출" : "조회만"}`);
  let previous;
  do {
    try {
      const { due } = await scan();
      const found = JSON.stringify(due);
      if (found !== previous) {
        for (const action of due) console.log(`${labels[action.kind]} · ${action.matchId}${action.kind === "abort" ? ` · 대기 중인 좌석 마스크 ${action.pendingMask}` : ""}`);
        if (!due.length) console.log("현재 처리할 테이블이 없습니다.");
        previous = found;
      }
      if (send) await send(due);
    } catch (error) {
      if (once) throw error;
      console.error(`다음 조회에서 다시 확인합니다. ${error.code ?? error.message}`);
    }
    if (!once && !signal.aborted) await delay(5000, undefined, { signal }).catch((error) => {
      if (error.name !== "AbortError") throw error;
    });
  } while (!once && !signal.aborted);
}

try { await main(); }
catch (error) {
  console.error(`종료 실행기 ${error.code ?? error.message}`);
  process.exitCode = 1;
}
