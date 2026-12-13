import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { assertReleaseAt, readLocalRelease } from "../src/local-release.mjs";
import { decodeMatchPolicy, localBandUpperBoundsWei } from "../src/match-policy.mjs";
import { SHOWDOWN_TYPES, showdownDomain } from "../src/showdown-checkpoint.mjs";
import { measureAnvilScenario, measureDeploymentGas, measureShuffleCalldata, normalHandBenchmark } from "./anvil-gas.mjs";
import { holdemWinners } from "./holdem-oracle.mjs";
import { createLiveBrowserRoutes } from "./live-browser-routes.mjs";
import { acceptedDutyArgs, checkCryptoFault, checkWithdrawal, rejectedShareBatch } from "./live-crypto-faults.mjs";
import { makeProofTimings, measurePreflopRendererRss } from "./live-benchmark.mjs";
import { checkRankDifferential, playCapacityHand } from "./live-capacity.mjs";
import { openBrowserVaultProbe } from "./live-vault.mjs";
import { admission, app, LocalDemo, oidc, rpc, saveGasEvidence } from "./local-demo.mjs";

// Uses the same locked Chromium dependency as the frontend smoke.
const { chromium, expect } = createRequire(new URL("../../frontend/package.json", import.meta.url))("@playwright/test");
const { Contract, providers, utils } = createRequire(import.meta.url)("ethers");
const browserRoutes = createLiveBrowserRoutes(new Set([new URL(app).origin, rpc, admission, new URL(oidc.issuer).origin]));
const checkpointUrl = admission + "/v1/local/showdown-checkpoint";
const maxBets = ["0.001000000000000001", "0.002", "0.003", "0.002500000000000000"];
const stake = utils.parseEther(maxBets[0]);
const STATUS = { funding: 1, active: 2, settled: 3, aborted: 4, cancelled: 5 };
const PHASE = { keys: 0, shuffle: 1, holeShares: 2, bet: 3, boardShares: 4, showdown: 5, done: 6 };
const hidden = 255;
const timeout = 90_000;
const scenarios = [
  { name: "showdown", reason: 0, completed: "정상 핸드 완료" },
  { name: "invalidProof", reason: 1, completed: "부정 증명 귀책 종료 확인" },
  { name: "timeout", reason: 2, completed: "이탈 귀책 종료 확인" }
];
let stage;
let scenario;
const minedWrite = "트랜잭션이 블록에 포함되었습니다. 결과는 온체인 기록으로 다시 검증합니다.";

function reportFailure() {
  // The report only uses fixed labels; browser errors can contain form values.
  const location = scenario ? `${scenario} · ${stage}` : stage;
  process.stderr.write(`로컬 통합 테스트 실패 (${location})\n`);
}

function startStageTiming(name, step) {
  const started = performance.now();
  const report = (event, elapsedMs) => process.stdout.write("STAGE_TIMING " + JSON.stringify({
    scenario: name, stage: step, event, elapsedMs
  }) + "\n");
  report("started");
  let finished = false;
  return (event = "completed") => {
    if (finished) return;
    finished = true;
    report(event, Math.round(performance.now() - started));
  };
}

async function blockHeight(provider) {
  return Number(await provider.send("eth_blockNumber", []));
}

async function checkpoint({ matchId, actor, status }) {
  const nonce = "0x" + randomBytes(32).toString("hex");
  const response = await fetch(checkpointUrl, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", Origin: new URL(app).origin },
    body: JSON.stringify({ matchId, actor, nonce })
  });
  assert.equal(response.status, status);
  const result = await response.json();
  if (status === 200) assert.equal(result.checkpoint.nonce, nonce);
  else assert.deepEqual(result, { error: "showdown_unavailable" });
  return result;
}

async function assertRpcSubmissions(page, table, functionName, expected, run) {
  const selector = table.interface.getSighash(functionName);
  const writes = [];
  const record = (request) => {
    if (new URL(request.url()).origin !== rpc || request.method() !== "POST") return;
    const packet = request.postDataJSON();
    for (const call of Array.isArray(packet) ? packet : [packet]) {
      if (call?.params?.[0]?.data?.startsWith(selector)) writes.push(call.method);
    }
  };
  page.on("request", record);
  try {
    await run();
    assert.deepEqual(writes, expected, `Unexpected ${functionName} RPC sequence`);
  } finally {
    page.off("request", record);
  }
}

function unavailableCheckpoint() {
  return {
    status: 503, headers: { "Access-Control-Allow-Origin": new URL(app).origin }, json: { error: "unavailable" }
  };
}

async function checkRevealBlockedWithoutCheckpoint(page, table) {
  await browserRoutes.withProbes(page, [[checkpointUrl, unavailableCheckpoint]], async () => {
    await assertRpcSubmissions(page, table, "reveal", [], async () => {
      await Promise.all([
        page.waitForResponse((response) => response.url() === checkpointUrl && response.status() === 503),
        click(page, "duty", "쇼다운 공개")
      ]);
      await expect(page.locator("#action-status")).toHaveAttribute("data-tone", /^(error|warn)$/, { timeout });
    });
  });
}

async function checkRevealBlockedAfterSimulationExpiry(page, table) {
  const rpcUrl = rpc + "/";
  const selector = table.interface.getSighash("reveal");
  let expired = false;
  let accepted = false;
  const refuseRenewal = () => expired ? unavailableCheckpoint() : undefined;
  const expireBeforeReply = async (request, fetchResponse) => {
    if (expired) return;
    const packet = request.postDataJSON();
    if (packet?.method !== "eth_call" || !packet.params?.[0]?.data?.startsWith(selector)) return;

    const response = await fetchResponse();
    const { result } = await response.json();
    accepted = response.ok() && result === table.interface.encodeFunctionResult("reveal", [true]);
    // Expire the 15-second checkpoint in the browser while Anvil's actual result is held.
    await page.clock.setSystemTime(Date.now() + 30_000);
    expired = true;
    return { response };
  };
  try {
    await browserRoutes.withProbes(page, [[checkpointUrl, refuseRenewal], [rpcUrl, expireBeforeReply]], async () => {
      await assertRpcSubmissions(page, table, "reveal", ["eth_call"], async () => {
        await click(page, "duty", "쇼다운 공개");
        await expect.poll(() => expired, { timeout }).toBe(true);
        assert.ok(accepted, "Anvil did not accept the genuine reveal proof in simulation");
        await expect(page.locator("#action-status")).toContainText("쇼다운 상태 서명", { timeout });
      });
    });
  } finally {
    if (expired) await page.clock.setSystemTime(Date.now());
  }
}

async function checkRevealCancelledOnNavigation(match, table) {
  const page = match.pages[0];
  const participantUrl = page.url();
  const rpcUrl = rpc + "/";
  const selector = table.interface.getSighash("reveal");
  const releaseReply = Promise.withResolvers();
  let intercepted = false;
  let simulated = false;

  const holdSimulation = async (request, fetchResponse) => {
    if (intercepted) return;
    const packet = request.postDataJSON();
    if (packet?.method !== "eth_call" || !packet.params?.[0]?.data?.startsWith(selector)) return;
    intercepted = true;
    const response = await fetchResponse();
    const { result } = await response.json();
    simulated = response.ok() && result === table.interface.encodeFunctionResult("reveal", [true]);
    await releaseReply.promise;
    return { response };
  };
  await browserRoutes.withProbes(page, [[rpcUrl, holdSimulation]], async () => {
    // One genuine simulation belongs to the stopped screen. Only the new
    // screen may estimate or send, with a new simulation first.
    await assertRpcSubmissions(page, table, "reveal", ["eth_call", "eth_call", "eth_estimateGas", "eth_sendTransaction"], async () => {
      await click(page, "duty", "쇼다운 공개");
      await expect.poll(() => simulated, { timeout }).toBe(true);
      await page.getByRole("link", { name: "검증 전용 보기", exact: true }).click({ timeout });
      await expect(page.getByRole("link", { name: "참가자 화면", exact: true })).toBeVisible({ timeout });
      const reply = page.waitForResponse((response) => {
        const request = response.request();
        if (request.url() !== rpcUrl || request.method() !== "POST") return false;
        const packet = request.postDataJSON();
        return packet?.method === "eth_call" && packet.params?.[0]?.data?.startsWith(selector);
      }, { timeout });
      releaseReply.resolve();
      assert.equal(await (await reply).finished(), null);
      assert.equal((await match.view()).pendingMask, 5);

      await page.getByRole("link", { name: "참가자 화면", exact: true }).click({ timeout });
      await expect(page).toHaveURL(participantUrl, { timeout });
      await click(page, "duty", "쇼다운 공개");
      await expect.poll(async () => (await match.view()).openedCards[0], { timeout }).toBeLessThan(52);
    });
  }, releaseReply.resolve);
}

async function checkDepositBlockedWithWrongVerifier(page, table, provider) {
  const verifier = (await table.keyVerifier()).toLowerCase();
  const replacement = await provider.getCode(await table.hash2());
  assert.notEqual(replacement, "0x");
  assert.notEqual(replacement, await provider.getCode(verifier));
  const url = rpc + "/";
  let replaced = false;
  const replaceVerifier = (request) => {
    const packet = request.postDataJSON();
    if (packet?.method !== "eth_getCode" || packet.params[0].toLowerCase() !== verifier) return;
    replaced = true;
    return {
      headers: { "Access-Control-Allow-Origin": new URL(app).origin },
      json: { jsonrpc: "2.0", id: packet.id, result: replacement }
    };
  };
  await browserRoutes.withProbes(page, [[url, replaceVerifier]], async () => {
    await assertRpcSubmissions(page, table, "fundMatch", [], async () => {
      await click(page, "duty", "예치");
      await expect(page.locator("#action-status")).toContainText("런타임 코드가 빌드에 고정한 해시와 달라", { timeout });
      assert.ok(replaced, "The browser never checked the verifier runtime");
    });
  });
}

async function click(page, action, label) {
  await page.bringToFront();
  const button = page.locator(`button[data-action="${action}"]`);
  await expect(button).toHaveText(label, { timeout });
  await button.click({ timeout });
}

async function waitForMinedWrite(page) {
  const status = page.locator("#action-status");
  await expect(status).toHaveText(minedWrite, { timeout });
  await expect(status).toHaveAttribute("data-tone", "ok", { timeout });
}

async function matchStep(match, provider, seat, label, run) {
  const page = match.pages[seat];
  stage = label;
  try {
    await run(page);
  } catch (error) {
    // Do not print Playwright/ethers errors, page text, or request data.
    const [chain, latest, ui] = await Promise.allSettled([
      match.view().then(({ status, phase, seq, actorSeat, pendingMask, deadline }) => ({
        status, phase, seq, actorSeat, pendingMask, deadline: deadline.toString()
      })),
      provider.getBlock("latest").then(({ timestamp }) => timestamp),
      page.evaluate(() => {
        const action = document.querySelector("#action-status");
        const verify = document.querySelector("#verify-status");
        const tone = (element) => {
          const value = element?.getAttribute("data-tone");
          return ["ok", "warn", "error"].includes(value) ? value : null;
        };
        const message = action?.textContent ?? "";
        const outcomes = [
          ["트랜잭션이 블록에 포함되었습니다.", "mined"],
          ["트랜잭션이 블록에 포함됐지만 되돌려졌습니다.", "mined-reverted"],
          ["이 금액은 현재 베팅 규칙에서 허용되지 않습니다.", "invalid-bet"],
          ["전송 전 시뮬레이션에서 거부되어", "simulation-rejected"]
        ];
        const amount = document.querySelector("#bet-amount");
        return {
          actionTone: tone(action), verifyTone: tone(verify),
          actionOutcome: outcomes.find(([prefix]) => message.startsWith(prefix))?.[1] ?? null,
          betRowHidden: amount?.parentElement?.hidden ?? null,
          betAmountDisabled: amount?.disabled ?? null
        };
      })
    ]);
    const value = (result) => result.status === "fulfilled" ? result.value : null;
    process.stderr.write("LIVE_MATCH_STEP " + JSON.stringify({
      scenario, stage, seat, chain: value(chain), chainTimestamp: value(latest), ui: value(ui)
    }) + "\n");
    throw error;
  }
}

async function checkBetControlsHidden(page) {
  await page.bringToFront();
  await expect(page.locator("#bet-amount")).toBeHidden({ timeout });
  await expect(page.locator('button[data-action="fold"]')).toBeHidden({ timeout });
}

async function betAction(match, provider, seat, action, label, { phase, actorSeat, amount }) {
  await matchStep(match, provider, seat, `베팅/${action}/${seat + 1}/화면 갱신`, async (page) => {
    const before = await match.view();
    assert.equal(before.phase, PHASE.bet);
    assert.equal(before.actorSeat, seat);
    await page.bringToFront();
    await expect(page.getByText(`베팅 · 순번 ${before.seq}`, { exact: true })).toBeVisible({ timeout });
    await expect(page.getByText("베팅 차례입니다.", { exact: true })).toBeVisible({ timeout });
    await expect(page.locator("#verify-status")).toHaveAttribute("data-tone", "ok", { timeout });
    const button = page.locator(`button[data-action="${action}"]`);
    await expect(button).toHaveText(label, { timeout });
    await expect(button).toBeEnabled({ timeout });
    if (amount !== undefined) {
      stage = `베팅/${action}/${seat + 1}/금액 입력`;
      await page.locator("#bet-amount").fill(amount, { timeout });
    }
    stage = `베팅/${action}/${seat + 1}/제출과 체인 전이`;
    await button.click({ timeout });
    await expect.poll(async () => {
      const next = await match.view();
      return [next.seq, next.phase, next.actorSeat];
    }, { timeout }).toEqual([before.seq + 1, phase, actorSeat]);
    await waitForMinedWrite(page);
  });
}

async function selectDevWallet(page, wallet) {
  await page.getByLabel("Anvil 테스트 계정").selectOption(wallet);
  await click(page, "use-dev-account", "Anvil 테스트 계정 사용");
  await expect(page.locator("#wallet-status")).toContainText(wallet);
}

async function openWallet(browser, wallet, proofTimings) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    await browserRoutes.install(context);
    const page = await context.newPage();
    if (proofTimings) await page.exposeBinding("recordLocalProofTiming", (_source, sample) => proofTimings.record(wallet, sample));
    await page.addInitScript((recordProofTimings) => {
      const post = Worker.prototype.postMessage;
      const seen = new WeakSet();
      const proofTimings = [];
      window.localProofTimingSamples = proofTimings;
      Worker.prototype.postMessage = function (...args) {
        if (!seen.has(this)) {
          seen.add(this);
          this.addEventListener("message", ({ data }) => {
            if (data?.type !== "result") return;
            const { circuit, timings } = data.result ?? {};
            if (!["keyOwnership", "shuffle", "decryptShare"].includes(circuit)) return;
            const sample = { circuit };
            for (const field of ["artifacts", "witness", "prove", "verify"]) {
              if (Number.isFinite(timings?.[field])) sample[field] = Math.round(timings[field]);
            }
            proofTimings.push(sample);
            if (recordProofTimings && /^0x[\da-f]{512}$/i.test(data.result.calldata)) {
              const bytes = Uint8Array.from(data.result.calldata.slice(2).match(/../g), (hex) => parseInt(hex, 16));
              void crypto.subtle.digest("SHA-256", bytes).then((hash) => {
                const digest = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
                return window.recordLocalProofTiming({ digest, circuit, prove: sample.prove });
              }).catch(() => {});
            }
          });
        }
        return Reflect.apply(post, this, args);
      };
    }, Boolean(proofTimings));
    page.setDefaultTimeout(timeout);
    await page.goto(app);
    await selectDevWallet(page, wallet);
    return { context, page };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

async function loginKeycloak(page, user, candidate) {
  stage = `KEYCLOAK_POPUP/${candidate}`;
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    click(page, "login", "Keycloak으로 로그인")
  ]);
  stage = `KEYCLOAK_FORM/${candidate}`;
  await popup.locator("#username").fill(user.username);
  await popup.locator("#password").fill(user.credentials[0].value);
  const submit = popup.locator("#kc-login");
  const formError = popup.locator('[id^="input-error"]:visible, .alert-error:visible, .pf-m-danger:visible, .pf-m-error:visible').first();
  const loginStatus = page.locator("#login-status");
  const queueStatus = page.locator("#queue-status");
  const loginButton = page.locator('button[data-action="login"]');
  const issuer = new URL(oidc.issuer);
  const authenticatePath = issuer.pathname + "/login-actions/authenticate";
  const authorizePath = issuer.pathname + "/protocol/openid-connect/auth";
  let returnedToLogin = false;
  let formHttpError = false;
  const onNavigation = (frame) => {
    if (frame !== popup.mainFrame()) return;
    const url = new URL(frame.url());
    returnedToLogin = url.origin === issuer.origin && [authenticatePath, authorizePath].includes(url.pathname);
  };
  const onResponse = (response) => {
    if (response.status() < 400 || !response.request().isNavigationRequest()) return;
    const url = new URL(response.url());
    if (url.origin === issuer.origin && url.pathname === authenticatePath) formHttpError = true;
  };

  let rejection;
  popup.on("framenavigated", onNavigation);
  popup.on("response", onResponse);
  try {
    await submit.click();
    stage = `KEYCLOAK_LOGIN_RESULT/${candidate}`;
    await expect.poll(async () => {
      if ((await loginStatus.textContent())?.startsWith("로그인됨")) return true;
      if (formHttpError) rejection = "KEYCLOAK_FORM_HTTP_ERROR";
      else if (!popup.isClosed()) {
        // Wait for a new login document before treating a visible submit button as a rejection.
        const returnedForm = returnedToLogin && await submit.isVisible().catch(() => false);
        if (returnedForm || await formError.isVisible().catch(() => false)) rejection = "KEYCLOAK_FORM_REJECTED";
      } else if (await loginButton.isEnabled() && (
        await loginStatus.getAttribute("data-tone") === "error" ||
        await queueStatus.getAttribute("data-tone") === "error"
      )) {
        rejection = "KEYCLOAK_CALLBACK_REJECTED";
      }
      return rejection !== undefined;
    }, { timeout }).toBe(true);
  } finally {
    popup.off("framenavigated", onNavigation);
    popup.off("response", onResponse);
  }
  if (rejection) {
    stage = `${rejection}/${candidate}`;
    throw new Error("Synthetic Keycloak login failed");
  }
  stage = `KEYCLOAK_POPUP_CLOSE/${candidate}`;
  await expect.poll(() => popup.isClosed()).toBe(true);
}

async function connect(browser, wallet, user, maxBet, candidate, proofTimings) {
  stage = `BROWSER_WALLET/${candidate}`;
  const { context, page } = await openWallet(browser, wallet, proofTimings);
  try {
    await loginKeycloak(page, user, candidate);
    stage = `BROWSER_SESSION/${candidate}`;
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    await page.locator("#max-wei").fill(maxBet);
    return { context, page, wallet, maxBet };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

async function formMatch(table, provider, users, deploymentBlock) {
  const mineThroughSeed = async (seed) => {
    const count = seed.toNumber() + 1 - await blockHeight(provider);
    if (count > 0) await provider.send("anvil_mine", [utils.hexValue(count)]);
  };
  let epoch = await table.currentEpoch();
  if ((await blockHeight(provider)) + users.length >= epoch.closeHeight.toNumber()) {
    await mineThroughSeed(epoch.seedBlock);
    epoch = await table.currentEpoch();
    for (const { page } of users) await click(page, "refresh-lobby", "상태 새로고침");
  }
  for (const { page, wallet } of users) {
    await click(page, "join-queue", "입장권 받고 대기열 참가");
    await expect.poll(() => table.reservedWallets(wallet), { timeout }).toBe(true);
  }
  const admissions = await table.queryFilter(table.filters.QueueJoined(epoch.epoch), deploymentBlock);
  assert.equal(admissions.length, users.length);
  const tags = new Set(admissions.map(({ args }) => args.accountTag));
  assert.equal(tags.size, users.length);
  for (const { wallet, maxBet } of users) {
    const entry = admissions.find(({ args }) => args.wallet === wallet);
    assert.equal(entry?.args.maxWei.toString(), utils.parseEther(maxBet).toString());
  }

  await mineThroughSeed(epoch.seedBlock);
  const lead = users[0].page;
  await click(lead, "refresh-lobby", "상태 새로고침");
  await click(lead, "finalize", /^epoch \d+ 매칭 확정\(finalizeMatch\)$/);
  await expect.poll(() => table.epochFinalized(epoch.epoch), { timeout }).toBe(true);
  const matches = await table.queryFilter(table.filters.MatchFormed(null, epoch.epoch), deploymentBlock);
  assert.equal(matches.length, 1);
  return { formed: matches[0].args, admissions };
}

async function fundSeat(match, seat) {
  await click(match.pages[seat], "duty", "예치");
  await expect.poll(async () => (await match.view()).fundedMask & (1 << seat), { timeout }).toBe(1 << seat);
}

async function openMatch(formed, users, table, deploymentBlock) {
  const { matchId, seats, stakeWei } = formed;
  const pages = seats.map((wallet) => users.find((user) => user.wallet === wallet).page);
  const view = () => table.getMatch(matchId);
  assert.equal((await view()).status, STATUS.funding);
  for (const page of pages) await page.evaluate((id) => { location.hash = "#/match/31337/" + id; }, matchId);
  return { matchId, seats, pages, view, deploymentBlock, stakeWei };
}

async function formAndFund(table, provider, users, deploymentBlock, checkVerifier) {
  const { formed } = await formMatch(table, provider, users, deploymentBlock);
  const match = await openMatch(formed, users, table, deploymentBlock);
  const { matchId, seats, pages, view, stakeWei } = match;
  assert.ok(stakeWei.eq(stake));
  for (const [seat, page] of pages.entries()) {
    if (checkVerifier && seat === 0) {
      stage = "불일치 verifier 런타임 차단";
      await checkDepositBlockedWithWrongVerifier(page, table, provider);
      assert.equal((await view()).fundedMask, 0);
      stage = "실제 배포 신원으로 단일 예치";
    }
    await fundSeat(match, seat);
  }
  assert.equal((await view()).status, STATUS.active);
  assert.equal(seats.length, users.length);
  assert.ok((await provider.getBalance(table.address)).eq(stake.mul(seats.length)));
  const deposits = await table.queryFilter(table.filters.MatchFunded(matchId), deploymentBlock);
  assert.deepEqual(deposits.map(({ args }) => args.wallet), [...seats]);
  assert.ok(deposits.every(({ args }) => args.amount.eq(stake)));
  return match;
}

async function withIssuerBoundaryCheck(page, run) {
  const url = admission + "/v1/wallet/challenge";
  const rejected = [];
  const probe = async (request, fetchResponse) => {
    if (rejected.length > 0) return;
    const packet = request.postDataJSON();
    for (const maxWei of ["999999999999999", "27000000000000001"]) {
      const response = await fetchResponse({ postData: { ...packet, maxWei } });
      rejected.push([response.status(), (await response.json()).error]);
    }
  };
  return browserRoutes.withProbes(page, [[url, probe]], async () => {
    const result = await run();
    assert.deepEqual(rejected, [[400, "invalid_request"], [400, "invalid_request"]]);
    return result;
  });
}

async function claimAtDeadline(match, provider, page) {
  const { deadline } = await match.view();
  await provider.send("evm_setNextBlockTimestamp", [deadline.toNumber()]);
  await provider.send("evm_mine", []);
  await click(page, "claim-timeout", /^(시간 초과 청구|자동 폴드)/);
}

async function competingCandidates(browser, table, provider, users, accounts, deploymentBlock) {
  const parties = [];
  try {
    const amounts = ["0.001", "0.002", "0.003", "0.001000000000000001", "0.003000000000000001"];
    for (const [index, user] of users.entries()) {
      parties.push(await connect(browser, accounts[index + 1], user, amounts[index], index + 1));
    }

    stage = "입장 발급 한계와 경쟁 후보의 매칭 및 예약";
    const { formed, admissions } = await withIssuerBoundaryCheck(parties[0].page,
      () => formMatch(table, provider, parties, deploymentBlock));
    assert.equal(formed.policyId, 2);
    const entries = admissions.map(({ args }) => [args.wallet, args.accountTag, args.maxWei]);
    const abi = utils.defaultAbiCoder;
    const snapshot = utils.keccak256(abi.encode(["uint64", "tuple(address,bytes32,uint256)[]"], [formed.epoch, entries]));
    const seedBlock = await provider.getBlock(formed.seedBlock.toNumber());
    const seed = utils.keccak256(abi.encode(["bytes32", "uint64", "bytes32"], [seedBlock.hash, formed.epoch, snapshot]));
    assert.equal(formed.snapshotRoot, snapshot);
    assert.equal(formed.seedBlockHash, seedBlock.hash);
    assert.equal(formed.seed, seed);
    for (let i = 0; i < entries.length; i++) {
      const random = BigInt(utils.keccak256(abi.encode(["bytes32", "uint256"], [seed, i])));
      const other = i + Number(random % BigInt(entries.length - i));
      [entries[i], entries[other]] = [entries[other], entries[i]];
    }
    const expected = entries.filter((entry) => entry[2].lte(localBandUpperBoundsWei[0])).slice(0, 3);
    assert.deepEqual(formed.seats, expected.map(([wallet]) => wallet));
    assert.equal(formed.stakeWei.toBigInt(), expected.map((entry) => entry[2].toBigInt()).reduce((a, b) => a < b ? a : b));
    for (const [wallet, accountTag] of entries) {
      assert.equal(await table.reservedWallets(wallet), formed.seats.includes(wallet));
      assert.equal(await table.reservedAccounts(accountTag), formed.seats.includes(wallet));
    }
    process.stdout.write("FS-04/05: 다섯 Keycloak 후보의 경계·범위·추첨·예약 확인\n");

    stage = "두 좌석 예치 후 미예치 귀책 재입장 제한과 환불";
    const match = await openMatch(formed, parties, table, deploymentBlock);
    await fundSeat(match, 0);
    await fundSeat(match, 1);
    assert.ok((await provider.getBalance(table.address)).eq(match.stakeWei.mul(2)));
    await claimAtDeadline(match, provider, match.pages[0]);
    await expect.poll(async () => (await match.view()).status, { timeout }).toBe(STATUS.cancelled);
    const current = await table.currentEpoch();
    assert.ok((await table.fundingRetryEpoch(match.seats[2])).eq(current.epoch.add(3)));
    assert.ok((await table.fundingRetryEpoch(match.seats[0])).isZero());
    for (const [wallet, accountTag] of entries) {
      assert.equal(await table.reservedWallets(wallet), false);
      assert.equal(await table.reservedAccounts(accountTag), false);
    }
    const refunds = await Promise.all(match.seats.map((wallet) => table.credits(wallet)));
    assert.deepEqual(refunds.map(String), [String(match.stakeWei), String(match.stakeWei), "0"]);
    assert.equal(await withdrawCredits(match, table, provider), 2);
    process.stdout.write("FS-07: 실제 미예치 취소·재입장 제한·환불 확인\n");
  } finally {
    for (const { context } of parties) await context.close();
  }
}

async function register(match, seat) {
  await click(match.pages[seat], "duty", "키 등록");
  await expect.poll(async () => (await match.view()).playerPks[seat][0].isZero(), { timeout }).toBe(false);
}

async function withdrawCredits(match, table, provider) {
  let withdrawals = 0;
  for (const [seat, wallet] of match.seats.entries()) {
    const amount = await table.credits(wallet);
    if (amount.isZero()) continue;
    await checkWithdrawal(table, wallet, amount, async () => {
      await click(match.pages[seat], "withdraw", /^인출 .* ETH$/);
      await expect.poll(async () => (await table.credits(wallet)).isZero(), { timeout }).toBe(true);
    });
    withdrawals++;
  }
  assert.ok((await provider.getBalance(table.address)).isZero());
  return withdrawals;
}

const cardLabel = /(?:[2-9]|10|[JQKA])[♣♦♥♠]/u.source;
const privatePair = new RegExp(`^내 패: (${cardLabel}) (${cardLabel}) ·`, "u");

function labelForCard(card) {
  const ranks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
  return ranks[Math.floor(card / 4)] + "♣♦♥♠"[card % 4];
}

async function checkPrivateHoles(match, table) {
  const { matchId, seats, pages, view, deploymentBlock } = match;
  assert.ok((await view()).openedCards.every((card) => card === hidden));
  assert.equal((await table.queryFilter(table.filters.CardOpened(matchId, 1), deploymentBlock)).length, 0);

  const shareEvents = await table.queryFilter(table.filters.SharesPosted(matchId, 1), deploymentBlock);
  assert.equal(shareEvents.length, seats.length);
  const hands = [];
  for (const [seat, page] of pages.entries()) {
    const batches = shareEvents.filter(({ args }) => args.from === seats[seat]);
    assert.equal(batches.length, 1);
    const expected = Array.from({ length: seats.length * 2 }, (_, index) => index)
      .filter((index) => Math.floor(index / 2) !== seat);
    assert.deepEqual([...batches[0].args.indices].sort((a, b) => a - b), expected);

    await page.bringToFront();
    const line = page.getByText(/^내 패: /);
    await expect(line).toHaveText(privatePair, { timeout });
    await expect(line).not.toContainText("쇼다운 공개:");
    const [, first, second] = privatePair.exec(await line.innerText());
    hands.push([first, second]);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  }
  assert.equal(new Set(hands.flat()).size, seats.length * 2);
  return hands;
}

async function checkActiveHandReload(match, seat, expectedHand) {
  const page = match.pages[seat];
  await page.reload();
  await selectDevWallet(page, match.seats[seat]);
  const line = page.getByText(/^내 패: /);
  await expect(line).toHaveText(privatePair, { timeout });
  const [, first, second] = privatePair.exec(await line.innerText());
  assert.deepEqual([first, second], expectedHand);
  assert.equal((await match.view()).status, STATUS.active);
}

async function checkActiveSecondTab(match, expectedHand) {
  const wallet = match.seats[1];
  const original = match.pages[1];
  const context = original.context();
  const page = await context.newPage();
  const route = "**/assets/worker-*.js";
  let failedWorkers = 0;
  const failWorker = async (request) => {
    failedWorkers++;
    await request.abort("failed");
  };
  const before = await match.view();
  const fold = page.locator('button[data-action="fold"]');
  const verified = /검증 완료 · 증명 18개 확인 · 셔플 3회 · 공개 카드 0장/;
  try {
    await context.route(route, failWorker);
    try {
      await page.goto(`${app}#/match/31337/${match.matchId}`);
      await selectDevWallet(page, wallet);
      await expect(page.getByText(/증명기가 응답하지 않아 공개 기록/)).toBeVisible({ timeout });
      await expect(fold).toBeDisabled();
      assert.ok(failedWorkers > 0);
    } finally {
      await context.unroute(route, failWorker);
    }
    await expect(page.locator("#verify-status")).toHaveText(verified, { timeout });
    await expect(fold).toBeEnabled();
    await expect(page.getByText(/^내 패: /)).toHaveText(new RegExp(`^내 패: ${expectedHand.join(" ")} ·`, "u"), { timeout });

    let failedReads = 0;
    const failReads = (request) => {
      const packet = request.postDataJSON();
      if (packet?.method !== "eth_getBlockByNumber" || packet.params?.[0] !== "latest") return;
      failedReads++;
      return {
        headers: { "Access-Control-Allow-Origin": new URL(app).origin },
        json: { jsonrpc: "2.0", id: packet.id, error: { code: -32000, message: "DEV test transport failure" } }
      };
    };
    await browserRoutes.withProbes(page, [[new URL(rpc).href, failReads]], async () => {
      await expect(page.locator("#verify-status")).toContainText("공개 기록을 읽지 못했습니다", { timeout });
      await expect(fold).toBeDisabled();
      assert.ok(failedReads > 0);
    });
    await expect(page.locator("#verify-status")).toHaveText(verified, { timeout });
    await expect(fold).toBeEnabled();
    assert.equal((await match.view()).seq, before.seq);
    assert.ok((await match.view()).pot.eq(before.pot));
    await expect(original.locator('button[data-action="fold"]')).toBeEnabled({ timeout });

    stage = "활성 경기의 검증 전용 두 번째 탭에 베팅 컨트롤 숨김";
    await page.getByRole("link", { name: "검증 전용 보기", exact: true }).click({ timeout });
    await expect(page.getByRole("link", { name: "참가자 화면", exact: true })).toBeVisible({ timeout });
    await expect(page.locator("#verify-status")).toHaveText(verified, { timeout });
    await checkBetControlsHidden(page);
  } finally {
    await page.close();
  }
}

async function checkMissingKeyOnBoard(match, table, browser) {
  const wallet = match.seats[1];
  const before = await match.view();
  assert.equal(before.phase, PHASE.boardShares);
  const { page, context } = await openWallet(browser, wallet);
  try {
    await page.evaluate((id) => { location.hash = "#/match/31337/" + id; }, match.matchId);
    await expect(page.locator("#key-status")).toContainText("비밀키가 이 브라우저에 없습니다", { timeout });
    await assertRpcSubmissions(page, table, "postShares", [], async () => {
      await click(page, "duty", "보드 조각 게시");
      await expect(page.locator("#action-status")).toHaveText("이 매치의 비밀키를 사용할 수 없어 증명을 만들지 않았습니다.", { timeout });
    });
    const probe = await openBrowserVaultProbe(page, { chainId: 31337, contract: table.address, matchId: match.matchId, wallet });
    try {
      assert.equal(await probe.evaluate((vault) => vault.state()), "missing");
    } finally {
      await probe.dispose();
    }
    assert.equal((await match.view()).pendingMask, before.pendingMask);
  } finally {
    await context.close();
  }
}

async function checkFinalizedVaultCleanup(match, table, provider) {
  const page = match.pages[1];
  const wallet = match.seats[1];
  // Leave the participant view before finality. The second tab uses the same
  // Chromium profile and origin, with no app route running its own cleanup.
  await page.goto(app);
  await expect(page.locator("#max-wei")).toBeVisible({ timeout });
  const secondTab = await page.context().newPage();
  try {
    await secondTab.goto(app + "deployment.json");
    const probe = await openBrowserVaultProbe(secondTab, {
      chainId: 31337, contract: table.address, matchId: match.matchId, wallet
    });
    try {
      const recordState = () => probe.evaluate((vault) => vault.state());
      assert.equal(await recordState(), "sealed");
      const settlements = await table.queryFilter(table.filters.SettlementCredited(match.matchId), match.deploymentBlock);
      assert.ok(settlements.length > 0);
      const settlementHeight = settlements[0].blockNumber;
      const [initialFinality] = await Promise.all([
        page.waitForResponse((response) => {
          const request = response.request();
          if (new URL(request.url()).origin !== rpc || request.method() !== "POST") return false;
          const call = request.postDataJSON();
          return call?.method === "eth_getBlockByNumber" && call.params?.[0] === "finalized";
        }, { timeout }),
        selectDevWallet(page, wallet)
      ]);
      assert.ok(initialFinality.ok());
      const { result: before } = await initialFinality.json();
      assert.match(before?.number ?? "", /^0x[0-9a-f]+$/i);
      assert.ok(BigInt(before.number) < BigInt(settlementHeight));
      assert.equal(await recordState(), "sealed");

      // Advance the real node's finality. No browser RPC response is replaced.
      await provider.send("anvil_mine", ["0x40"]);
      const finalized = await provider.getBlock("finalized");
      assert.ok(finalized.number >= settlementHeight);
      assert.equal((await table.getMatch(match.matchId, { blockTag: finalized.number })).status, STATUS.settled);

      // The already-open lobby must retry without navigation or a manual refresh.
      await expect.poll(recordState, { timeout }).toBe("erased");
      assert.deepEqual(await probe.evaluate((vault) => vault.tryObtain()), { generated: false, reason: "erased" });
      assert.equal(await recordState(), "erased");
    } finally {
      await probe.dispose();
    }
  } finally {
    await secondTab.close();
  }
}

async function reachBetting(match, afterDuty) {
  stage = "정상 핸드 키 등록과 셔플";
  const { view, pages } = match;
  for (const seat of pages.keys()) await register(match, seat);
  for (const [seat, page] of pages.entries()) {
    await click(page, "duty", "셔플 제출");
    await expect.poll(async () => (await view()).seq, { timeout }).toBe(3 + seat);
    if (seat === 0) await afterDuty?.("shuffle", seat);
  }
  assert.equal((await view()).phase, PHASE.holeShares);
  stage = "정상 핸드 홀카드와 베팅";
  for (const [seat, page] of pages.entries()) {
    await click(page, "duty", "홀카드 조각 게시");
    await expect.poll(async () => {
      const v = await view();
      return v.phase === PHASE.bet || (v.pendingMask & (1 << seat)) === 0;
    }, { timeout }).toBe(true);
    if (seat === 1) await afterDuty?.("holeShares", seat);
  }
}

async function completeBoard(match, afterDuty, { order = [0, 2, 1], showdownMask = 5 } = {}) {
  const { view, pages } = match;
  const boardStart = 2 * pages.length;
  for (const street of [1, 2, 3]) {
    for (const seat of order) {
      await click(pages[seat], "duty", "보드 조각 게시");
      await expect.poll(async () => {
        const v = await view();
        return v.phase !== PHASE.boardShares || v.street > street || (v.pendingMask & (1 << seat)) === 0;
      }, { timeout }).toBe(true);
      if (street === 1 && seat === 2) {
        assert.equal((await view()).openedCards[boardStart], hidden);
        await afterDuty?.("boardShares", seat);
      }
    }
  }
  const showdown = await view();
  assert.equal(showdown.phase, PHASE.showdown);
  assert.equal(showdown.pendingMask, showdownMask);
  assert.deepEqual(showdown.openedCards.slice(0, boardStart), Array(boardStart).fill(hidden));
  const board = showdown.openedCards.slice(boardStart, boardStart + 5);
  assert.ok(board.every((card) => card < 52));
  return showdown;
}

async function playHand(match, table, provider, browser, spectatorWallet, release, reachPreflop) {
  const { view, pages, seats } = match;
  await reachPreflop(match);
  stage = "Chromium Worker 실제 증명 소요 시간 수집";
  const timings = (await Promise.all(pages.map((page) => page.evaluate(() => window.localProofTimingSamples)))).flat();
  for (const [circuit, count] of [["keyOwnership", 3], ["shuffle", 3], ["decryptShare", 12]]) {
    const samples = timings.filter((sample) => sample.circuit === circuit);
    assert.equal(samples.length, count);
    assert.ok(samples.every(({ prove }) => Number.isFinite(prove) && prove >= 0));
  }
  process.stdout.write("CHROMIUM_PROOF_TIMINGS " + JSON.stringify(timings) + "\n");
  stage = "세 브라우저의 홀카드 격리와 공개 로그";
  const hands = await checkPrivateHoles(match, table);
  stage = "진행 중 새로고침과 기존 경기 키 복구";
  await checkActiveHandReload(match, 1, hands[1]);
  stage = "활성 두 탭에서 Worker·RPC 장애와 복구";
  await checkActiveSecondTab(match, hands[1]);
  process.stdout.write("FS-26: 활성 경기 두 탭·재접속·Worker/RPC 장애 중 쓰기 차단 및 복구 확인\n");
  stage = "베팅 중 정규 노드의 쇼다운 서명 거부";
  await checkpoint({ matchId: match.matchId, actor: seats[0], status: 409 });
  for (const seat of [0, 2]) {
    await matchStep(match, provider, seat, "베팅 대기 좌석의 컨트롤 숨김", checkBetControlsHidden);
  }
  await betAction(match, provider, 1, "fold", "폴드", { phase: PHASE.bet, actorSeat: 2 });
  await betAction(match, provider, 2, "bet", "벳", { phase: PHASE.bet, actorSeat: 0, amount: maxBets[0] });
  await betAction(match, provider, 0, "call", /^콜 /, { phase: PHASE.boardShares, actorSeat: 255 });
  stage = "정상 베팅 후 팟과 폴드 좌석의 보드 의무";
  assert.ok((await view()).pot.eq(stake.mul(2)));
  await pages[1].bringToFront();
  await expect(pages[1].getByText(/^폴드함 · 아직 떠나면 안 됩니다/)).toBeVisible({ timeout });
  stage = "경기 키가 없는 별도 프로필의 보드 조각 차단";
  await checkMissingKeyOnBoard(match, table, browser);
  process.stdout.write("FS-26: 경기 키가 없는 별도 프로필의 재생성 및 보드 조각 전송 차단 확인\n");

  stage = "정상 핸드 보드 조각과 쇼다운";
  const showdown = await completeBoard(match);
  stage = "실제 쇼다운 상태 서명과 폴드한 좌석의 서명 거부";
  const { checkpoint: permit, signature } = await checkpoint({ matchId: match.matchId, actor: seats[0], status: 200 });
  assert.equal(utils.verifyTypedData(showdownDomain(release), SHOWDOWN_TYPES, permit, signature), release.checkpointSigner);
  assert.equal(permit.seq, showdown.seq);
  assert.equal(permit.deckRoot, showdown.deckRoot.toString());
  assert.equal(permit.pendingMask, 5);
  await checkpoint({ matchId: match.matchId, actor: seats[1], status: 409 });
  stage = "쇼다운 서명 확인 불가 시 브라우저의 조각 전송 차단";
  await checkRevealBlockedWithoutCheckpoint(pages[0], table);
  assert.equal((await view()).pendingMask, 5);
  stage = "쇼다운 예행 응답 시 서명 만료 후 추가 전송 차단";
  await checkRevealBlockedAfterSimulationExpiry(pages[0], table);
  assert.equal((await view()).pendingMask, 5);
  process.stdout.write("FS-01: 쇼다운 서명 부재와 예행 중 만료의 전송 차단 확인\n");
  stage = "쇼다운 예행 중 화면 이동과 복귀 후 공개";
  await checkRevealCancelledOnNavigation(match, table);
  process.stdout.write("FS-08: 화면 이동 후 쇼다운 후속 전송 차단 및 복귀 후 공개 확인\n");
  stage = "두 번째 좌석의 쇼다운 공개";
  await click(pages[2], "duty", "쇼다운 공개");
  await expect.poll(async () => (await view()).openedCards[4], { timeout }).toBeLessThan(52);
  const finished = await view();
  assert.equal(finished.phase, PHASE.done);
  assert.deepEqual(finished.openedCards.slice(2, 4), [hidden, hidden]);
  for (const seat of [0, 2]) {
    assert.deepEqual(finished.openedCards.slice(seat * 2, seat * 2 + 2).map(labelForCard), hands[seat]);
  }
  const openings = await table.queryFilter(table.filters.CardOpened(match.matchId, 1), match.deploymentBlock);
  assert.deepEqual(openings.map(({ args }) => args.index).sort((a, b) => a - b), [0, 1, 4, 5, 6, 7, 8, 9, 10]);
  for (const page of pages) {
    await page.bringToFront();
    await expect(page.locator("#verify-status")).toHaveText(/검증 완료 · 증명 37개 확인 · 셔플 3회 · 공개 카드 9장/, { timeout });
  }
  stage = "공개 검증 화면의 폴드 홀카드 비공개 확인";
  assert.ok(!seats.includes(spectatorWallet));
  const { context, page: spectator } = await openWallet(browser, spectatorWallet);
  try {
    await spectator.evaluate((id) => { location.hash = "#/verify/31337/" + id; }, match.matchId);
    await expect(spectator.locator("#verify-status")).toHaveText(/검증 완료 · 증명 37개 확인 · 셔플 3회 · 공개 카드 9장/, { timeout });
    await expect(spectator.getByText(/^내 패: /)).toHaveCount(0);
    await expect(spectator.locator('button[data-action="duty"]')).toBeHidden();
    await checkBetControlsHidden(spectator);
    const shown = spectator.getByText(/^쇼다운 공개: /);
    await expect(shown).toHaveText(`쇼다운 공개: 1번 ${hands[0].join(" ")}, 3번 ${hands[2].join(" ")}`);

    stage = "비참가자 지갑의 공개 정산";
    await spectator.evaluate((id) => { location.hash = "#/match/31337/" + id; }, match.matchId);
    await click(spectator, "duty", "정산");
    await expect.poll(async () => (await view()).status, { timeout }).toBe(STATUS.settled);
    const credits = await table.queryFilter(table.filters.SettlementCredited(match.matchId), match.deploymentBlock);
    const hashes = new Set(credits.map(({ transactionHash }) => transactionHash));
    assert.equal(hashes.size, 1);
    const [hash] = hashes;
    const tx = await provider.getTransaction(hash);
    assert.equal(tx.from, spectatorWallet);
    assert.equal(tx.chainId, 31337);
    assert.ok((await table.credits(spectatorWallet)).isZero());
  } finally {
    await context.close();
  }
  const payouts = await Promise.all(seats.map((wallet) => table.credits(wallet)));
  const winners = holdemWinners(finished.openedCards.slice(6, 11), [0, 2].map((seat) => ({
    seat, holes: finished.openedCards.slice(2 * seat, 2 * seat + 2)
  })));
  const expected = [stake.sub(stake), stake, stake.sub(stake)];
  for (const seat of winners) expected[seat] = stake.mul(2).div(winners.length);
  assert.deepEqual(payouts.map(String), expected.map(String));
  assert.ok((await provider.getBalance(table.address)).eq(stake.mul(3)));
  stage = "정상 핸드 인출";
  const withdrawals = await withdrawCredits(match, table, provider);
  process.stdout.write("FS-25: 독립 5장 족보 오라클·정확한 팟 지급·실제 인출 잔액 확인\n");
  return withdrawals;
}

async function playFourSeatHand(match, table, provider, browser, spectatorWallet, reachPreflop) {
  const { view, pages, seats, matchId, stakeWei } = match;
  assert.equal(seats.length, 4);
  assert.equal(await table.maxEntries(), 16);
  await reachPreflop(match);
  stage = "4석 홀카드 격리";
  const hands = await checkPrivateHoles(match, table);
  await betAction(match, provider, 1, "bet", "벳", { phase: PHASE.bet, actorSeat: 2, amount: maxBets[0] });
  await betAction(match, provider, 2, "call", /^콜 /, { phase: PHASE.bet, actorSeat: 3 });
  await betAction(match, provider, 3, "call", /^콜 /, { phase: PHASE.bet, actorSeat: 0 });
  await betAction(match, provider, 0, "call", /^콜 /, { phase: PHASE.boardShares, actorSeat: 255 });
  const allIn = await view();
  assert.deepEqual(allIn.committed.map(String), Array(4).fill(String(stakeWei)));
  assert.ok(allIn.pot.eq(stakeWei.mul(4)));
  assert.equal(allIn.foldedMask, 0);
  assert.equal(allIn.pendingMask, 15);
  stage = "4석 플롭·턴·리버 조각";
  await completeBoard(match, undefined, { order: [0, 2, 1, 3], showdownMask: 15 });
  for (const [seat, page] of pages.entries()) {
    stage = "4석 브라우저 쇼다운/" + seat;
    await click(page, "duty", "쇼다운 공개");
    await expect.poll(async () => (await view()).openedCards[2 * seat], { timeout }).toBeLessThan(52);
    await waitForMinedWrite(page);
  }
  const finished = await view();
  assert.equal(finished.phase, PHASE.done);
  assert.ok(finished.pot.eq(allIn.pot));
  for (const seat of seats.keys()) {
    assert.deepEqual(finished.openedCards.slice(2 * seat, 2 * seat + 2).map(labelForCard), hands[seat]);
  }
  assert.ok(finished.openedCards.slice(13).every((card) => card === hidden));
  const openings = await table.queryFilter(table.filters.CardOpened(matchId, 1), match.deploymentBlock);
  assert.deepEqual(openings.map(({ args }) => args.index).sort((a, b) => a - b),
    Array.from({ length: 13 }, (_, index) => index));
  assert.equal(new Set(openings.map(({ args }) => args.card)).size, 13);

  stage = "4석 관전자의 공개 검증과 정산";
  const { context, page: spectator } = await openWallet(browser, spectatorWallet);
  try {
    await spectator.evaluate((id) => { location.hash = "#/verify/31337/" + id; }, matchId);
    await expect(spectator.locator("#verify-status")).toHaveText(/검증 완료 · 증명 60개 확인 · 셔플 4회 · 공개 카드 13장/, { timeout });
    await expect(spectator.getByText(/^내 패: /)).toHaveCount(0);
    await expect(spectator.locator('button[data-action="duty"]')).toBeHidden();
    await checkBetControlsHidden(spectator);
    await spectator.evaluate((id) => { location.hash = "#/match/31337/" + id; }, matchId);
    await click(spectator, "duty", "정산");
    await expect.poll(async () => (await view()).status, { timeout }).toBe(STATUS.settled);
    await waitForMinedWrite(spectator);
  } finally {
    await context.close();
  }
  const winners = holdemWinners(finished.openedCards.slice(8, 13), seats.map((_, seat) => ({
    seat, holes: finished.openedCards.slice(2 * seat, 2 * seat + 2)
  })));
  const each = finished.pot.div(winners.length);
  const remainder = finished.pot.mod(winners.length).toNumber();
  const payouts = await Promise.all(seats.map((wallet) => table.credits(wallet)));
  for (const [seat, payout] of payouts.entries()) {
    const rank = winners.indexOf(seat);
    assert.ok(payout.eq(rank < 0 ? 0 : each.add(rank < remainder ? 1 : 0)));
    assert.equal(await table.reservedWallets(seats[seat]), false);
  }
  assert.ok((await table.credits(spectatorWallet)).isZero());
  assert.ok((await table.unallocated()).isZero());
  assert.ok((await view()).pot.isZero());
  stage = "4석 정상 핸드 인출";
  const withdrawals = await withdrawCredits(match, table, provider);
  assert.equal(withdrawals, winners.length);
  return withdrawals;
}

async function probeCryptoFaults(match, table, submitter, duty, input) {
  const { provider } = table;
  const { matchId, deploymentBlock } = match;
  stage = `암호 의무 귀책/${duty}/선행 거래 확인`;
  await waitForMinedWrite(match.pages[submitter]);
  const before = await match.view();
  // The same match has handId 0 during key registration and handId 1 thereafter.
  const proofs = await table.queryFilter(table.filters.ProofAccepted(matchId), deploymentBlock);
  for (const reason of [1, 2]) {
    stage = `암호 의무 귀책/${duty}/${reason}`;
    await checkCryptoFault(table, match, { ...input, phase: PHASE[duty], reason });
  }

  stage = `암호 의무 귀책/${duty}/정규 체인 시각 복구`;
  const head = await provider.getBlock("latest");
  const timestamp = Math.max(head.timestamp + 1, Math.floor(Date.now() / 1_000));
  assert.ok(before.deadline.gt(timestamp));
  await provider.send("evm_setNextBlockTimestamp", [timestamp]);
  await provider.send("evm_mine", []);
  const canonical = await provider.getBlock("latest");
  assert.equal(canonical.timestamp, timestamp);
  assert.equal(canonical.parentHash, head.hash);
  const shuffles = proofs.filter(({ args }) => args.circuitId === 2).length;
  const opened = before.openedCards.filter((card) => card !== hidden).length;
  const verified = `검증 완료 · 증명 ${proofs.length}개 확인 · 셔플 ${shuffles}회 · 공개 카드 ${opened}장`;
  for (const seat of match.pages.keys()) {
    await matchStep(match, provider, seat, `암호 의무 귀책/${duty}/정규 체인 재검증/${seat + 1}`, async (page) => {
      const reread = page.waitForResponse(async (response) => {
        const request = response.request();
        if (new URL(request.url()).origin !== rpc || request.method() !== "POST" || !response.ok()) return false;
        const call = request.postDataJSON();
        if (call?.method !== "eth_getBlockByNumber" || call.params?.[0] !== "latest") return false;
        const packet = await response.json().catch(() => undefined);
        return packet?.result?.hash === canonical.hash;
      }, { timeout });
      await Promise.all([reread, page.bringToFront()]);
      await expect(page.getByText(new RegExp(` · 순번 ${before.seq}$`))).toBeVisible({ timeout });
      await expect(page.locator("#verify-status")).toHaveText(verified, { timeout });
    });
  }
  process.stdout.write(`FS-25: ${duty === "showdown" ? "쇼다운" : duty} 실제 verifier false·기한 경계·${duty === "showdown" ? "팟" : "귀책"} 지급·인출 확인\n`);
}

async function probePreShowdownFaults(match, table, duty, submitter) {
  const { matchId, seats, view, stakeWei } = match;
  const { handId, seq } = await view();
  const shuffle = duty === "shuffle";
  const actor = duty === "holeShares" ? 2 : 1;
  const functionName = shuffle ? "submitShuffle" : "postShares";
  const source = await acceptedDutyArgs(table, match, functionName,
    shuffle ? table.filters.ProofAccepted(matchId, handId, seq - 1) : table.filters.SharesPosted(matchId, handId),
    { wallet: seats[0], seq: shuffle ? seq - 1 : seq, actorField: shuffle ? "actor" : "from" });
  const invalidArgs = shuffle
    ? [matchId, seq, source[2], source[3]]
    : [matchId, seq, rejectedShareBatch(source[2], duty === "holeShares" ? [0, 1, 2, 3] : [6, 7, 8])];
  const half = stakeWei.div(2);
  const payouts = [stakeWei.add(stakeWei.sub(half)), stakeWei.add(half), stakeWei.add(half)];
  payouts[actor] = 0;
  await probeCryptoFaults(match, table, submitter, duty, { seat: actor, functionName, invalidArgs, payouts });
}

async function lateTimeoutHand(match, table, provider) {
  const { view, pages, seats, matchId, deploymentBlock } = match;
  const afterDuty = (duty, submitter) => probePreShowdownFaults(match, table, duty, submitter);
  await reachBetting(match, afterDuty);
  const priorBet = "0.0004";
  const amount = utils.parseEther(priorBet);
  await betAction(match, provider, 1, "bet", "벳", { phase: PHASE.bet, actorSeat: 2, amount: priorBet });
  await betAction(match, provider, 2, "raise", "레이즈", { phase: PHASE.bet, actorSeat: 0, amount: maxBets[0] });
  await betAction(match, provider, 0, "call", /^콜 /, { phase: PHASE.bet, actorSeat: 1 });
  await matchStep(match, provider, 0, "실제 베팅 기한의 자동 폴드 청구", async (page) => {
    await claimAtDeadline(match, provider, page);
    await expect.poll(async () => (await view()).phase, { timeout }).toBe(PHASE.boardShares);
    await waitForMinedWrite(page);
  });
  stage = "자동 폴드 후 기존 팟과 보드 의무 보존";
  const folded = await view();
  const pot = stake.mul(2).add(amount);
  assert.ok(folded.pot.eq(pot) && folded.committed[1].eq(amount) && folded.stacks[1].eq(stake.sub(amount)));
  assert.equal(folded.foldedMask, 2);
  assert.equal(folded.pendingMask, 7);
  assert.equal((await table.queryFilter(table.filters.ProtocolAborted(matchId), deploymentBlock)).length, 0);
  const actions = await table.queryFilter(table.filters.ActionTaken(matchId, 1), deploymentBlock);
  const { player, kind, amount: added, potAfter } = actions.at(-1).args;
  assert.equal(player, seats[1]);
  assert.equal(kind, 4);
  assert.ok(added.isZero() && potAfter.eq(pot));
  process.stdout.write("FS-24: 실제 베팅 자동 폴드·기존 판돈·보드 의무 확인\n");

  stage = "실제 보드 완성과 한 좌석만 쇼다운 공개";
  await completeBoard(match, afterDuty);
  await click(pages[0], "duty", "쇼다운 공개");
  await expect.poll(async () => (await view()).pendingMask, { timeout }).toBe(4);
  stage = "정상 공개 후 쇼다운 부정 증명 및 기한 경계";
  const { seq, handId } = await view();
  const source = await acceptedDutyArgs(table, match, "reveal", table.filters.SharesPosted(matchId, handId),
    { wallet: seats[0], seq, actorField: "from" });
  const invalidArgs = [matchId, seq, rejectedShareBatch(source[2], [4, 5])];
  await probeCryptoFaults(match, table, 0, "showdown", { seat: 2, functionName: "reveal",
    invalidArgs, payouts: [pot, stake.sub(amount), 0] });
  await matchStep(match, provider, 0, "쇼다운 미공개 기한 초과 청구", async (page) => {
    await claimAtDeadline(match, provider, page);
    await expect.poll(async () => (await view()).status, { timeout }).toBe(STATUS.aborted);
    await waitForMinedWrite(page);
  });
  stage = "쇼다운 미공개 후 귀책 로그와 지급·인출";
  const faults = await table.queryFilter(table.filters.ProtocolAborted(matchId), deploymentBlock);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].args.reason, 2);
  assert.deepEqual(faults[0].args.violators, [seats[2]]);
  const payouts = await Promise.all(seats.map((wallet) => table.credits(wallet)));
  assert.deepEqual(payouts.map(String), [String(pot), String(stake.sub(amount)), "0"]);
  assert.deepEqual((await view()).openedCards.slice(2, 6), Array(4).fill(hidden));
  assert.equal(await withdrawCredits(match, table, provider), 2);
  process.stdout.write("FS-03/06: 실제 쇼다운 미공개 귀책·팟 지급·인출 확인\n");
}

async function checkKeyWriteBlockedOnVerifierFalse(page, table, invalidArgs) {
  const rpcUrl = rpc + "/";
  const selector = table.interface.getSighash("registerKey");
  const invalidData = table.interface.encodeFunctionData("registerKey", invalidArgs);
  let returnedFalse = false;
  const simulateWrongSeatProof = async (request, fetchResponse) => {
    const packet = request.postDataJSON();
    const tx = packet?.params?.[0];
    if (packet?.method !== "eth_call" || !tx?.data?.startsWith(selector)) return;

    // Supply the wrong proof and enough gas for verification. Anvil executes the
    // deployed verifier with the browser's caller and supplies the wire response.
    const response = await fetchResponse({
      postData: { ...packet, params: [{ ...tx, data: invalidData, gas: utils.hexValue(3_000_000) }, packet.params[1]] }
    });
    const { result } = await response.json();
    returnedFalse = response.ok() && result === table.interface.encodeFunctionResult("registerKey", [false]);
    return { response };
  };
  await browserRoutes.withProbes(page, [[rpcUrl, simulateWrongSeatProof]], async () => {
    await assertRpcSubmissions(page, table, "registerKey", ["eth_call"], async () => {
      await click(page, "duty", "키 등록");
      await expect(page.locator("#action-status")).toContainText("계약의 증명 검증 결과가 true가 아니어서", { timeout });
      assert.ok(returnedFalse, "Anvil did not return ABI false from the deployed key verifier path");
    });
  });
}

async function abortHand(match, table, provider, reason) {
  stage = reason === 1 ? "다른 좌석의 키 증명 재사용" : "한 좌석의 키 등록 기한 초과";
  const { matchId, seats, pages, view, deploymentBlock } = match;
  await register(match, 0);
  const before = await view();
  assert.equal(before.phase, PHASE.keys);
  if (reason === 1) {
    const accepted = await table.queryFilter(table.filters.ProofAccepted(matchId, 0, before.seq), deploymentBlock);
    assert.equal(accepted.length, 1);
    const { actor, publicSignals, proof } = accepted[0].args;
    assert.equal(actor, seats[0]);
    const invalidArgs = [matchId, before.seq, publicSignals.slice(1, 3), proof];
    stage = "실제 verifier false 이후 브라우저 제출 차단";
    await checkKeyWriteBlockedOnVerifierFalse(pages[1], table, invalidArgs);
    const afterBrowser = await view();
    assert.equal(afterBrowser.status, STATUS.active);
    assert.equal(afterBrowser.pendingMask, before.pendingMask);
    assert.equal((await table.queryFilter(table.filters.ProtocolAborted(matchId), deploymentBlock)).length, 0);
    process.stdout.write("FS-02: 실제 verifier false 응답 후 가스 추정과 지갑 제출 차단 확인\n");

    stage = "다른 좌석의 키 증명 재사용";
    // Submit the genuine proof from a different obligated Anvil account. This
    // deliberately bypasses the UI's honest-client guard on the isolated node.
    const caller = table.connect(provider.getSigner(seats[1]));
    assert.equal(
      await caller.callStatic.registerKey(...invalidArgs, { gasLimit: 3_000_000 }),
      false
    );
    const afterSimulation = await view();
    assert.equal(afterSimulation.status, STATUS.active);
    assert.equal(afterSimulation.pendingMask, before.pendingMask);
    const tx = await caller.registerKey(...invalidArgs, { gasLimit: 3_000_000 });
    assert.equal((await provider.waitForTransaction(tx.hash, 1, 30_000)).status, 1);
  } else {
    await register(match, 2);
    await waitForMinedWrite(pages[2]);
    await provider.send("evm_setNextBlockTimestamp", [before.deadline.toNumber() - 1]);
    await provider.send("evm_mine", []);
    await assert.rejects(table.connect(provider.getSigner(seats[0])).callStatic.claimTimeout(matchId));
    assert.equal((await view()).pendingMask, 2);
    await claimAtDeadline(match, provider, pages[0]);
  }
  await expect.poll(async () => (await view()).status, { timeout }).toBe(STATUS.aborted);
  const events = await table.queryFilter(table.filters.ProtocolAborted(matchId), deploymentBlock);
  assert.equal(events.length, 1);
  assert.equal(events[0].args.reason, reason);
  assert.deepEqual(events[0].args.violators, [seats[1]]);
  const share = stake.div(2);
  const credits = await Promise.all(seats.map((wallet) => table.credits(wallet)));
  assert.deepEqual(credits.map(String), [stake.add(share).add(1).toString(), "0", stake.add(share).toString()]);
  await pages[0].bringToFront();
  await expect(pages[0].getByText(/^귀책 종료 · 사유:/)).toContainText(
    reason === 1 ? "객관적으로 검증에 실패한 증명" : "기한을 넘긴 의무(이탈)",
    { timeout }
  );
  stage = "귀책 종료 인출";
  return withdrawCredits(match, table, provider);
}

async function preflight(seatCount) {
  stage = "DEPLOYMENT_FETCH";
  const response = await fetch(app + "deployment.json", { redirect: "error", signal: AbortSignal.timeout(5_000) });
  stage = "DEPLOYMENT_HTTP";
  assert.ok(response.ok);
  stage = "DEPLOYMENT_JSON";
  const config = await response.json();
  assert.ok(config && typeof config === "object" && !Array.isArray(config));
  const expectedConfig = { schemaVersion: 1, chainId: 31337, rpcUrl: rpc, admissionUrl: admission, oidc, devAccounts: true };
  for (const [field, expected] of Object.entries(expectedConfig)) {
    stage = "DEPLOYMENT_FIELD/" + field;
    assert.deepEqual(config[field], expected);
  }
  stage = "DEPLOYMENT_FIELD/tableAddress";
  assert.ok(utils.isAddress(config.tableAddress));
  stage = "DEPLOYMENT_FIELD/deploymentBlock";
  assert.ok(Number.isSafeInteger(config.deploymentBlock) && config.deploymentBlock > 0);
  stage = "TABLE_RELEASE_CONFIG";
  const release = readLocalRelease(config);

  stage = "ANVIL_RPC";
  const provider = new providers.JsonRpcProvider({ url: rpc, timeout: 10_000 });
  const [network, client, accounts] = await Promise.all([
    provider.getNetwork(), provider.send("web3_clientVersion", []), provider.listAccounts()
  ]);
  stage = "ANVIL_CHAIN_ID";
  assert.equal(network.chainId, 31337);
  stage = "ANVIL_CLIENT";
  assert.match(client, /^anvil\//i);
  stage = "ANVIL_ACCOUNTS";
  assert.ok(accounts.length >= (seatCount === 4 ? 10 : 6));

  stage = "TABLE_ABI";
  const artifact = new URL("../../contracts/out/PokerTable.sol/PokerTable.json", import.meta.url);
  const { abi } = JSON.parse(await readFile(artifact, "utf8"));
  const table = new Contract(config.tableAddress, abi, provider);
  stage = "TABLE_CODE";
  const runtimeBytes = utils.hexDataLength(await provider.getCode(table.address, config.deploymentBlock));
  assert.ok(runtimeBytes > 0 && runtimeBytes <= 24_576);
  stage = "TABLE_SEAT_COUNT";
  assert.equal(await table.seatCount(), seatCount);
  stage = "TABLE_DEPLOYMENT_BLOCK";
  assert.ok((await table.firstHeight()).eq(config.deploymentBlock));
  stage = "TABLE_RELEASE_IDENTITIES";
  await assertReleaseAt(provider, release, await blockHeight(provider));
  const altered = {
    ...release,
    dependencies: {
      ...release.dependencies,
      keyVerifier: { ...release.dependencies.keyVerifier, runtimeKeccak256: release.dependencies.hash2.runtimeKeccak256 }
    }
  };
  await assert.rejects(assertReleaseAt(provider, altered, await blockHeight(provider)), /Deployment code mismatch/);
  stage = "TABLE_MATCH_POLICY";
  const [policyId, encodedPolicy] = await table.matchPolicy(0);
  assert.equal(policyId, 2);
  const policy = decodeMatchPolicy(policyId, encodedPolicy, (await table.minimumMaxWei()).toString());
  assert.deepEqual(policy, { minimumWei: utils.parseEther("0.001").toBigInt(), maximumWei: utils.parseEther("0.027").toBigInt() });
  const [, seats, capacity, upperBounds] = utils.defaultAbiCoder.decode(["uint16", "uint8", "uint16", "uint256[]"], encodedPolicy);
  assert.equal(seats, seatCount);
  assert.ok(capacity > 4);
  assert.deepEqual(upperBounds.map(String), localBandUpperBoundsWei);
  stage = "TABLE_RELEASE_CIRCUIT_MANIFEST";
  const manifest = await fetch(app + "circuits/manifest.json", { redirect: "error", signal: AbortSignal.timeout(5_000) });
  assert.ok(manifest.ok);
  assert.equal(createHash("sha256").update(Buffer.from(await manifest.arrayBuffer())).digest("hex"), release.manifestSha256);
  stage = "TABLE_BALANCE";
  assert.ok((await provider.getBalance(table.address)).isZero());

  stage = "ADMISSION_AUTH_ERRORS";
  const origin = new URL(app).origin;
  const requests = {
    challenge: { wallet: accounts[0], chainId: "31337", epoch: "1", maxWei: stake.toString() },
    bind: { challengeId: "0x" + "00".repeat(32), signature: "0x" + "00".repeat(65) }
  };
  for (const [endpoint, body] of Object.entries(requests)) {
    for (const auth of [{}, { Authorization: "Bearer invalid-local-test-token" }]) {
      const denied = await fetch(`${admission}/v1/wallet/${endpoint}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { Origin: origin, "Content-Type": "application/json", ...auth },
        body: JSON.stringify(body)
      });
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get("access-control-allow-origin"), origin);
      assert.equal(denied.headers.get("cache-control"), "no-store");
      assert.deepEqual(await denied.json(), { error: "unauthorized" });
    }
  }
  process.stdout.write("FS-17/21: 실서비스 입장 API의 누락·잘못된 인증 거부 확인\n");

  stage = "SHOWDOWN_CHECKPOINT_CORS";
  const checkpointPreflight = await fetch(checkpointUrl, {
    method: "OPTIONS", redirect: "error", signal: AbortSignal.timeout(5_000),
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type"
    }
  });
  if (checkpointPreflight.status === 404) stage = "SHOWDOWN_CHECKPOINT_NOT_CONFIGURED";
  assert.equal(checkpointPreflight.status, 204);
  assert.equal(checkpointPreflight.headers.get("access-control-allow-origin"), origin);
  assert.equal(checkpointPreflight.headers.get("access-control-allow-methods"), "POST");
  assert.ok(checkpointPreflight.headers.get("access-control-allow-headers")
    ?.toLowerCase().split(/\s*,\s*/).includes("content-type"));

  stage = "DEMO_REALM_USERS";
  const realm = new URL("../keycloak/mental-poker-demo-realm.json", import.meta.url);
  const { users } = JSON.parse(await readFile(realm, "utf8"));
  assert.equal(users.length, 5);
  return { provider, table, config, network, client, accounts, users, release, runtimeBytes };
}

async function isolatedAnvil(provider, run) {
  const before = await provider.getBlock("latest");
  const snapshot = await provider.send("evm_snapshot", []);
  let passed = true;
  try {
    await run();
  } catch {
    reportFailure();
    passed = false;
  } finally {
    stage = "ANVIL_SNAPSHOT_RESTORE";
    assert.equal(await provider.send("evm_revert", [snapshot]), true);
    assert.equal((await provider.getBlock("latest")).hash, before.hash);
    // The next scenario must be able to use fresh issuer tickets after a deadline jump.
    await provider.send("evm_setNextBlockTimestamp", [Math.max(before.timestamp + 1, Math.floor(Date.now() / 1_000))]);
    await provider.send("evm_mine", []);
  }
  return passed;
}

async function collectNormalBenchmark({ match, table, proofTimings, rss, gas, release, runtimeBytes, spectator, chainId }) {
  stage = "정상 핸드 영수증·브라우저 증명 시간·RSS 집계";
  const proofs = await table.queryFilter(table.filters.ProofAccepted(match.matchId), gas.firstBlock, gas.lastBlock);
  const seatCount = match.seats.length;
  const counts = [seatCount, seatCount, seatCount * (2 * seatCount - 2 + 5) + (seatCount === 3 ? 4 : 8)];
  for (const [index, count] of counts.entries()) {
    assert.equal(proofs.filter(({ args }) => args.circuitId === index + 1).length, count);
  }
  const senders = new Map(gas.transactions.map(({ hash, from }) => [hash, from.toLowerCase()]));
  for (const { args, transactionHash } of proofs) {
    assert.equal(senders.get(transactionHash), args.actor.toLowerCase());
  }
  await expect.poll(() => proofTimings.acceptedMs(proofs), { timeout }).toBeGreaterThan(0);
  const proofMs = proofTimings.acceptedMs(proofs);
  const deployment = await measureDeploymentGas(table.provider, release);
  process.stdout.write("ANVIL_DEPLOYMENT_GAS " + JSON.stringify({
    seats: seatCount, runtimeBytes, tableAddress: release.table,
    deploymentBlock: release.deploymentBlock, deploymentBlockHash: release.deploymentBlockHash,
    manifestSha256: release.manifestSha256, ...deployment
  }) + "\n");
  process.stdout.write("CHROMIUM_BENCHMARK_RESOURCES " + JSON.stringify({ seats: seatCount, proofMs, rss }) + "\n");
  return normalHandBenchmark({ chainId, seats: match.seats, spectator, gas, deployment, runtimeBytes, proofMs, rss });
}

async function run(signal, managed) {
  const { provider, table, config, network, client, accounts, users, release, runtimeBytes } = await preflight(3);
  stage = "CHROMIUM_LAUNCH";
  signal.throwIfAborted();
  const launch = () => chromium.launch({ handleSIGINT: false, handleSIGTERM: false });
  let browser = await launch();
  const closeBrowser = () => { void browser.close().catch(() => {}); };
  signal.addEventListener("abort", closeBrowser, { once: true });
  const rows = [];
  let benchmark;
  let lateTimeoutPassed;
  let competingCandidatesPassed;
  let finishTiming = () => {};
  const track = () => {
    if (!managed) finishTiming = startStageTiming(scenario, stage);
  };
  try {
    scenario = "lateTimeout";
    stage = "자동 폴드와 쇼다운 귀책용 독립 세션";
    track();
    lateTimeoutPassed = await isolatedAnvil(provider, async () => {
      const testProvider = new providers.JsonRpcProvider({ url: rpc, timeout: 10_000 });
      const testTable = table.connect(testProvider);
      const parties = [];
      try {
        for (const [index, user] of users.slice(0, 3).entries()) {
          parties.push(await connect(browser, accounts[index + 1], user, maxBets[index], index + 1));
        }
        stage = "자동 폴드와 쇼다운 귀책용 매칭과 예치";
        const match = await formAndFund(testTable, testProvider, parties, config.deploymentBlock, false);
        await lateTimeoutHand(match, testTable, testProvider);
      } finally {
        for (const { context } of parties) await context.close();
      }
    });
    finishTiming(lateTimeoutPassed ? "completed" : "failed");
    scenario = "competingCandidates";
    stage = "경쟁 후보 매칭용 독립 스냅샷";
    track();
    competingCandidatesPassed = await isolatedAnvil(provider, async () => {
      const testProvider = new providers.JsonRpcProvider({ url: rpc, timeout: 10_000 });
      await competingCandidates(browser, table.connect(testProvider), testProvider, users, accounts, config.deploymentBlock);
    });
    finishTiming(competingCandidatesPassed ? "completed" : "failed");
    if (managed) {
      stage = "정상 핸드 전용 Chromium 재시작";
      await browser.close();
      signal.throwIfAborted();
      browser = await launch();
      signal.throwIfAborted();
    }
    for (const { name, reason, completed } of scenarios) {
      scenario = name;
      stage = "시나리오 시작 블록 확인";
      track();
      signal.throwIfAborted();
      const firstBlock = await blockHeight(provider) + 1;
      const participants = [];
      const proofTimings = managed && reason === 0 ? makeProofTimings() : undefined;
      for (const [index, user] of users.slice(0, 3).entries()) {
        participants.push(await connect(browser, accounts[index + 1], user, maxBets[index], index + 1, proofTimings));
      }
      stage = "입장권 발급, 매칭, 단일 예치";
      const match = await formAndFund(table, provider, participants, config.deploymentBlock, reason === 0);
      let rss;
      const reachPreflop = async (hand) => {
        if (proofTimings) rss = await measurePreflopRendererRss(browser, () => reachBetting(hand));
        else await reachBetting(hand);
      };
      const withdrawals = reason === 0
        ? await playHand(match, table, provider, browser, accounts[0], release, reachPreflop)
        : await abortHand(match, table, provider, reason);
      stage = "Anvil 가스 영수증 및 트랜잭션 수 확인";
      const gas = await measureAnvilScenario(table, firstBlock, await blockHeight(provider), name, withdrawals);
      if (reason === 0) {
        if (proofTimings) {
          benchmark = await collectNormalBenchmark({
            match, table, proofTimings, rss, gas, release, runtimeBytes, spectator: accounts[0], chainId: network.chainId
          });
        }
        const shuffles = await measureShuffleCalldata(provider, gas);
        process.stdout.write("ANVIL_SHUFFLE_GAS " + JSON.stringify({ seatCount: 3, runtimeBytes, shuffles }) + "\n");
        stage = "확정 종료의 로비 키 삭제와 두 번째 탭 재생성 방지";
        await checkFinalizedVaultCleanup(match, table, provider);
        process.stdout.write("FS-18: 활성 핸드 재접속·확정 종료 키 삭제·다중 탭 재생성 거부 확인\n");
      }
      stage = "브라우저 세션 종료";
      for (const { context } of participants) await context.close();
      const row = {
        schemaVersion: 1, network: "anvil", chainId: network.chainId, client,
        tableAddress: table.address, deploymentBlock: config.deploymentBlock,
        deploymentBlockHash: release.deploymentBlockHash, manifestSha256: release.manifestSha256, ...gas
      };
      rows.push(row);
      process.stdout.write("ANVIL_GAS " + JSON.stringify(row) + "\n");
      process.stdout.write(completed + "\n");
      finishTiming();
    }
  } finally {
    finishTiming("failed");
    signal.removeEventListener("abort", closeBrowser);
    await browser.close();
  }
  const capacityPassed = managed || await runExternalCapacity({ provider, table, network, client, runtimeBytes, signal });
  return { rows, benchmark, runtimeBytes, extraScenariosPassed: lateTimeoutPassed && competingCandidatesPassed && capacityPassed };
}

async function runExternalCapacity({ provider, table, network, client, runtimeBytes, signal }) {
  scenario = "capacityShowdown";
  stage = "4석 정상 핸드용 독립 스냅샷";
  const finishScenario = startStageTiming(scenario, stage);
  try {
    const passed = await isolatedAnvil(provider, async () => {
      const testProvider = new providers.JsonRpcProvider({ url: rpc, timeout: 10_000 });
      let finishStep = () => {};
      try {
        const result = await playCapacityHand({ rpcUrl: rpc, provider: testProvider, abi: table.interface, signal,
          expectedRuntimeBytes: runtimeBytes,
          setStage: (step) => {
            finishStep();
            stage = step;
            finishStep = startStageTiming(scenario, step);
          } });
        const { deployment, gas, ...measurements } = result;
        const evidence = {
          schemaVersion: 1, network: "anvil", chainId: network.chainId, client,
          tableAddress: deployment.tableAddress, deploymentBlock: deployment.deploymentBlock,
          manifestSha256: deployment.release.manifestSha256, ...measurements, ...gas
        };
        process.stdout.write("ANVIL_CAPACITY_GAS " + JSON.stringify(evidence) + "\n");
        process.stdout.write("FS-26/27: 4석 실제 CREATE·정상 핸드·독립 족보·인출·가스 확인\n");
        finishStep();
      } catch (error) {
        const timedOut = !signal.aborted && (["TimeoutError", "AbortError"].includes(error?.name) || error?.code === "TIMEOUT");
        finishStep(timedOut ? "timed-out" : "failed");
        throw error;
      }
    });
    finishScenario(passed ? "completed" : "failed");
    return passed;
  } finally {
    finishScenario("failed");
  }
}

async function runManagedFourSeat(signal, expectedRuntimeBytes) {
  const { provider, table, config, network, client, accounts, users, release, runtimeBytes } = await preflight(4);
  assert.equal(runtimeBytes, expectedRuntimeBytes);
  stage = "CHROMIUM_LAUNCH";
  signal.throwIfAborted();
  const browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false });
  const closeBrowser = () => { void browser.close().catch(() => {}); };
  signal.addEventListener("abort", closeBrowser, { once: true });
  try {
    const firstBlock = await blockHeight(provider) + 1;
    const participants = [];
    const proofTimings = makeProofTimings();
    // Fresh Anvil instances can reuse addresses and nonces. Use different test
    // senders so the two benchmark hands have distinct transaction identities.
    const spectator = accounts[5];
    for (const [index, user] of users.slice(0, 4).entries()) {
      participants.push(await connect(browser, accounts[index + 6], user, maxBets[index], index + 1, proofTimings));
    }
    stage = "4석 Keycloak 입장권 발급·매칭·단일 예치";
    const match = await formAndFund(table, provider, participants, config.deploymentBlock, false);
    let rss;
    const withdrawals = await playFourSeatHand(match, table, provider, browser, spectator, async (hand) => {
      rss = await measurePreflopRendererRss(browser, () => reachBetting(hand));
    });
    stage = "4석 Anvil 가스 영수증 및 트랜잭션 수 확인";
    const lastBlock = await blockHeight(provider);
    const gas = await measureAnvilScenario(table, firstBlock, lastBlock, "capacityShowdown", withdrawals, 4);
    assert.equal(gas.transactions.find(({ operation }) => operation === "settle").from, spectator);
    const highestGas = Math.max(...gas.transactions.map(({ gasUsed }) => gasUsed));
    const blockGasLimit = (await provider.getBlock(lastBlock)).gasLimit.toNumber();
    assert.ok(highestGas < blockGasLimit);
    const shuffles = await measureShuffleCalldata(provider, gas);
    const benchmark = await collectNormalBenchmark({
      match, table, proofTimings, rss, gas, release, runtimeBytes, spectator, chainId: network.chainId
    });
    stage = "독립 5장 족보 오라클과 배포된 Solidity 점수 대조";
    const rankCases = await checkRankDifferential(release, provider);
    const row = {
      schemaVersion: 1, network: "anvil", chainId: network.chainId, client,
      tableAddress: table.address, deploymentBlock: config.deploymentBlock, deploymentBlockHash: release.deploymentBlockHash,
      manifestSha256: release.manifestSha256,
      seatCount: 4, runtimeBytes, highestGas, blockGasLimit, shuffles, rankCases, ...gas
    };
    process.stdout.write("ANVIL_CAPACITY_GAS " + JSON.stringify(row) + "\n");
    process.stdout.write("FS-26/27: 4석 Chromium·Keycloak·실제 CREATE·정상 핸드·독립 족보·인출·가스 확인\n");
    return { row, benchmark };
  } finally {
    signal.removeEventListener("abort", closeBrowser);
    await browser.close();
  }
}

const controller = new AbortController();
let services;
const interrupt = () => {
  controller.abort();
  services?.stop();
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
try {
  let result;
  let managed;
  const setStage = (step) => { stage = step; };
  services = new LocalDemo(controller.signal);
  try {
    managed = await services.start(process.env.MP_E2E_SERVICES ?? "auto", setStage);
    result = await run(controller.signal, managed);
    scenario = undefined;
    stage = "MANAGED_CLEANUP";
  } finally {
    await services.close();
  }
  const benchmarks = [];
  if (managed) {
    scenario = "capacityShowdown";
    services = new LocalDemo(controller.signal);
    try {
      await services.start("managed", setStage, 4);
      const fourSeat = await runManagedFourSeat(controller.signal, result.runtimeBytes);
      result.rows.push(fourSeat.row);
      benchmarks.push(result.benchmark, fourSeat.benchmark);
      scenario = undefined;
      stage = "MANAGED_CLEANUP";
    } finally {
      await services.close();
    }
  }
  if (result.extraScenariosPassed) {
    stage = "ANVIL_GAS_EVIDENCE";
    controller.signal.throwIfAborted();
    if (managed) {
      assert.deepEqual(benchmarks.map(({ seats }) => seats), [3, 4]);
      const hashes = benchmarks.flatMap(({ txs }) => txs.map(({ hash }) => hash));
      assert.equal(new Set(hashes).size, hashes.length);
    }
    await saveGasEvidence(result.rows);
    for (const benchmark of benchmarks) process.stdout.write("GAS_BENCHMARK_V1 " + JSON.stringify(benchmark) + "\n");
    process.stdout.write("LIVE INTEGRATION: PASS\n");
  } else {
    process.exitCode = 1;
  }
} catch {
  reportFailure();
  process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
