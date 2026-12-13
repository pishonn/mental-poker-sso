import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { showdownLibrary } from "../src/local-release.mjs";

const [releaseId, ...extra] = process.argv.slice(2);
assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(releaseId ?? "") && extra.length === 0,
  "Usage: node backend/scripts/build-showdown-wallet-deploy.mjs RELEASE_ID");
const release = fileURLToPath(new URL(`../../release-work/${releaseId}/`, import.meta.url));
const [planBytes, html, originalScript] = await Promise.all([
  readFile(join(release, "unsigned-plan.json")),
  readFile(new URL("./showdown-wallet-deploy.html", import.meta.url), "utf8"),
  readFile(new URL("./showdown-wallet-deploy.js", import.meta.url))
]);
const plan = JSON.parse(planBytes);
const display = plan.foldHandoff ? { title: "폴드 후 새 매칭 배포", port: "8809", id: "fold-handoff" }
  : plan.batchKeys ? { title: "한 핸드 키 일괄 등록 배포", port: "8808", id: "fast-deal" }
  : plan.certifiedFunding ? { title: "한 핸드 담보 배정 배포", port: "8807", id: "ordered-funding" }
  : plan.prefundedMatch ? { title: "한 핸드 사전 담보 배포", port: "8805", id: "prefunded-match" }
  : plan.keyedShuffle ? { title: "등록 키 셔플 배포", port: "8804", id: "keyed-shuffle-v2" }
  : plan.singleHand ? { title: "매칭당 한 핸드 배포", port: "8803", id: "single-hand" }
  : plan.seriesLobby ? { title: "2핸드 세션 · 로비 인출 배포", port: "8802", id: "series-lobby" }
    : plan.seriesHands === 2 ? { title: "2핸드 세션 배포", port: "8801", id: "series" } : undefined;
const script = display ? Buffer.from(originalScript.toString("utf8")
  .replace("showdown-lock-deployment-tx-hashes.json", display.id + "-deployment-tx-hashes.json")) : originalScript;
assert.equal(plan.chainId, 421614);
assert.equal(plan.matchmaking, "session");
assert.match(plan.config.deployer, /^0x[a-f\d]{40}$/i);
assert.ok(Number.isSafeInteger(plan.config.nonce) && plan.config.nonce >= 0);
const roles = [...(plan.certifiedFunding ? [] : [showdownLibrary]), "sessionRelay", "table"];
if (plan.keyedShuffle && !plan.prefundedMatch && !plan.certifiedFunding)
  roles.unshift("shuffleVerifier", "library:src/PokerShuffleChain.sol:PokerShuffleChain");
assert.deepEqual(plan.stages.map((stage) => stage.role), roles);
for (const [i, stage] of plan.stages.entries()) {
  const tx = stage.transaction;
  assert.match(stage.expectedAddress, /^0x[a-f\d]{40}$/i);
  assert.equal(tx.from, plan.config.deployer);
  assert.equal(tx.chainId, plan.chainId);
  assert.equal(tx.nonce, plan.config.nonce + i);
  assert.equal(tx.value, "0");
  assert.match(tx.data, /^0x(?:[a-f\d]{2})+$/i);
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const destination = join(release, "wallet-deploy");
await mkdir(destination, { mode: 0o700 });
await Promise.all([
  writeFile(join(destination, "index.html"), (display
    ? html.replaceAll("쇼다운 공동 서명 배포", display.title).replaceAll("127.0.0.1:8798", "127.0.0.1:" + display.port)
    : html).replace("__PLAN_DESCRIPTION__", plan.foldHandoff
      ? "폴드한 뒤에도 기존 판의 복호화를 계속하면서 확정된 별도 담보로 새 매칭에 참가할 수 있도록 중계 계약과 포커 테이블을 배포합니다. MetaMask에서 거래를 두 번 확인하세요."
      : plan.batchKeys ? "확정 담보와 세 플레이어의 게임 키를 한 거래로 연결하는 중계 계약과 포커 테이블을 배포합니다."
      : plan.certifiedFunding
      ? "안전 블록에서 확인된 한 핸드 담보를 매칭 서버가 배정할 수 있도록 중계 계약과 포커 테이블을 배포합니다."
      : plan.prefundedMatch
      ? "한 핸드 사전 담보에 필요한 쇼다운 라이브러리, 중계 계약, 3인 포커 테이블을 배포합니다. 각 거래는 MetaMask에서 확인합니다."
      : plan.keyedShuffle
      ? "새 셔플 검증기와 셔플 라이브러리를 배포한 뒤 쇼다운 라이브러리, 중계 계약, 3인 포커 테이블을 배포합니다. 각 거래는 MetaMask에서 확인합니다."
      : "Arbitrum Sepolia에서 쇼다운 검증 라이브러리, 중계 계약, 3인 포커 테이블을 순서대로 배포합니다.")
    .replace("__PLAN_SHA256__", digest(planBytes))
    .replace("__PLAN_BASE64__", planBytes.toString("base64"))
    .replace("__SCRIPT_VERSION__", digest(script).slice(0, 12)), { flag: "wx", mode: 0o600 }),
  writeFile(join(destination, "deploy.js"), script, { flag: "wx", mode: 0o600 }),
  writeFile(join(destination, "unsigned-plan.json"), planBytes, { flag: "wx", mode: 0o600 })
]);
console.log(destination);
