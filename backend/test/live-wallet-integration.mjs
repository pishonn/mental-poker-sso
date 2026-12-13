import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { holdemWinners } from "./holdem-oracle.mjs";
import { createLiveBrowserRoutes } from "./live-browser-routes.mjs";
import { checkWithdrawal } from "./live-crypto-faults.mjs";
import { admission, app, LocalDemo, rpc } from "./local-demo.mjs";
import { recordingScenes } from "./recording-scenes.mjs";

const { chromium, expect } = createRequire(new URL("../../frontend-next/package.json", import.meta.url))("@playwright/test");
const { Contract, providers, utils } = createRequire(import.meta.url)("ethers");
const browserRoutes = createLiveBrowserRoutes(new Set([new URL(app).origin, rpc, admission]));
const timeout = process.env.COURSE_DOCKER ? 600_000 : 150_000;
const recording = process.argv.includes("--recording");
const rehearsal = process.argv.includes("--recording-rehearsal");
const cardShareDropout = process.argv.includes("--recording-card-share-dropout");
const playerUrl = recording ? app + "?recording=1" : app;
const seriesGame = process.argv.includes("--series-game");
const prefundedGame = process.argv.includes("--prefunded-game");
const fastDeal = process.argv.includes("--fast-deal");
const foldHandoff = process.argv.includes("--fold-handoff");
assert.ok(!foldHandoff || fastDeal, "Pass --fast-deal with --fold-handoff");
const certifiedGame = fastDeal || process.argv.includes("--certified-game");
assert.ok(!recording || (certifiedGame && !foldHandoff), "Pass --recording with --certified-game or --fast-deal");
assert.ok(!rehearsal || recording, "Pass --recording-rehearsal with --recording");
assert.ok(!cardShareDropout || recording, "Pass --recording-card-share-dropout with --recording");
const replayReorg = process.argv.includes("--replay-reorg");
assert.ok(!replayReorg || certifiedGame && !foldHandoff, "Pass --replay-reorg with --certified-game");
const singleHandGame = certifiedGame || prefundedGame || process.argv.includes("--single-hand-game");
const stakeText = seriesGame ? "0.002" : "0.001000000000000001";
const stake = utils.parseEther(stakeText);
const gasBudget = utils.parseEther("0.001");
const status = { funding: 1, active: 2, settled: 3, cancelled: 5 };
const phase = { bet: 3, done: 6 };
const hidden = 255;
const sessionGame = seriesGame || singleHandGame || process.argv.includes("--session-game");
const backendMatchmaking = sessionGame || process.argv.includes("--backend-matchmaking");
const playerNodeShowdown = process.argv.includes("--player-node-showdown");
assert.ok(!playerNodeShowdown || backendMatchmaking, "Pass --backend-matchmaking with --player-node-showdown");
let stage;

const action = (page, name) => page.locator(`button[data-action="${name}"]`);

async function fillBetAmount(page, value) {
  const sizing = page.locator(".raise-foldout");
  await expect(sizing).toBeVisible({ timeout });
  if ((await sizing.getAttribute("open")) === null) await sizing.locator("summary").click();
  await page.getByLabel("베팅 금액 (ETH)", { exact: true }).fill(value);
}

async function openSeat(browser, index) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    ...(recording && !rehearsal && { viewport: null })
  });
  try {
    await browserRoutes.install(context);
    if (fastDeal) await context.route(url => /\/circuits\/shuffle[^/]*\.zkey$/.test(url.pathname), route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    if (process.env.COURSE_DOCKER) {
      page.on("response", r => {
        const path = new URL(r.url()).pathname;
        if (r.status() >= 400 && path.startsWith("/v1/game/")) console.warn("Local relay", path, r.status());
      });
    }
    await page.goto(playerUrl);
    await expect(action(page, "use-dev-account")).toBeEnabled({ timeout });
    const account = page.getByLabel("테스트 계정", { exact: true });
    await account.selectOption({ index });
    const wallet = utils.getAddress(await account.inputValue());
    await action(page, "use-dev-account").click();
    const walletRequests = [];
    page.on("request", request => {
      if (request.url() !== new URL(rpc).href || request.method() !== "POST") return;
      const payload = request.postDataJSON();
      const method = payload?.method;
      if (["eth_sendTransaction", "eth_signTypedData_v4"].includes(method)) walletRequests.push(method);
    });
    if (!sessionGame) await expect(action(page, "join")).toBeEnabled({ timeout });
    return { context, page, wallet, walletRequests };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function queueAndDraw(game, browser, seats, run, missing = false) {
  const { provider, table, deploymentBlock, seatCount } = game;
  let { epoch, closeHeight, seedBlock } = await table.currentEpoch();
  const height = Number(await provider.send("eth_blockNumber", []));
  if (height + seatCount + 1 >= closeHeight.toNumber()) {
    await provider.send("anvil_mine", [utils.hexValue(seedBlock.toNumber() + 1 - height)]);
    ({ epoch } = await table.currentEpoch());
  }

  for (let index = 0; index < seatCount; index++) {
    stage = `wallet admission ${index + 1}/${seatCount}`;
    const seat = await openSeat(browser, index + 1);
    seats.push(seat);
    await seat.page.getByLabel("최대 베팅액", { exact: true }).fill(index === 0 ? stakeText : "0.002");
    await expect(action(seat.page, "join")).toBeEnabled({ timeout });
    const [challenge, bind] = await Promise.all([
      seat.page.waitForResponse(r => r.url() === admission + "/v1/wallet/challenge" && r.request().method() === "POST"),
      seat.page.waitForResponse(r => r.url() === admission + "/v1/wallet/bind" && r.request().method() === "POST"),
      action(seat.page, "join").click()
    ]);
    assert.equal(challenge.status(), 200);
    assert.equal(bind.status(), 200);
    await expect.poll(() => table.reservedWallets(seat.wallet), { timeout }).toBe(true);
  }
  const admissions = await table.queryFilter(table.filters.QueueJoined(epoch), deploymentBlock);
  assert.equal(admissions.length, seatCount);
  assert.equal(new Set(admissions.map(({ args }) => args.accountTag)).size, seatCount);
  const offline = missing ? seats.at(-1) : undefined;
  if (offline) await offline.context.close();

  stage = "automatic draw and navigation";
  await action(seats[0].page, "dev-advance").click();
  await expect.poll(() => table.epochFinalized(epoch), { timeout }).toBe(true);
  const formed = await table.queryFilter(table.filters.MatchFormed(null, epoch), deploymentBlock);
  assert.equal(formed.length, 1);
  const { matchId, seats: drawn, stakeWei } = formed[0].args;
  assert.ok(stakeWei.eq(stake));
  assert.deepEqual(new Set(drawn), new Set(seats.map(({ wallet }) => wallet)));
  const seated = drawn.map(wallet => seats.find(seat => seat.wallet === wallet));
  for (const seat of seated) {
    if (seat !== offline) await expect(seat.page).toHaveURL(app + "#/match/31337/" + matchId, { timeout });
  }
  await run({ ...game, matchId, seated, offline, view: () => table.getMatch(matchId) });
}

async function withSeats(game, browser, run, missing) {
  const seats = [];
  try {
    if (backendMatchmaking) await backendQueueAndMatch(game, browser, seats, run);
    else await queueAndDraw(game, browser, seats, run, missing);
  } finally {
    await Promise.all(seats.map(({ context }) => context.close()));
  }
}

async function backendQueueAndMatch(game, browser, seats, run) {
  const { provider, table, deploymentBlock, seatCount } = game;
  stage = "backend queue: first player waits through multiple epochs";
  const first = await openSeat(browser, 1);
  seats.push(first);
  await first.page.getByLabel("최대 베팅액", { exact: true }).fill(stakeText);
  if (sessionGame) {
    await expect(action(first.page, "join")).toBeDisabled();
    await fundSession(first, stake);
  }
  const before = await provider.getTransactionCount(first.wallet);
  await enterQueue(first);
  await provider.send("anvil_mine", ["0x60"]);
  await expect(first.page.getByRole("heading", { name: "테이블을 찾고 있어요" })).toBeVisible();
  await expect(first.page.locator(".entry-queue-status")).not.toContainText(/\d+명/);
  assert.equal(await provider.getTransactionCount(first.wallet), before);
  await first.page.getByRole("button", { name: "대기 취소" }).click();
  await expect(action(first.page, "join")).toBeEnabled();
  await enterQueue(first);

  stage = "backend queue: wait until there are more candidates than seats";
  for (let index = 1; index <= seatCount; index++) {
    stage = `backend queue: prepare and enroll candidate ${index + 1}`;
    const seat = await openSeat(browser, index + 1);
    seats.push(seat);
    await seat.page.getByLabel("최대 베팅액", { exact: true }).fill(stakeText);
    if (sessionGame) await fundSession(seat, stake);
    await enterQueue(seat);
    if (seats.length === seatCount) {
      for (const { page } of seats) await expect(page.getByRole("heading", { name: "테이블을 찾고 있어요" })).toBeVisible();
    }
  }
  stage = "backend queue: three distinct wallets see the same offer";
  const offered = () => Promise.all(seats.map(({ page }) => page.getByRole("heading", { name: "매칭 제안" }).isVisible()));
  await expect.poll(async () => (await offered()).filter(Boolean).length, { timeout }).toBe(seatCount);
  const chosen = await offered();
  const selected = seats.filter((_, index) => chosen[index]);
  const missingSharePlayer = cardShareDropout ? selected[1] : undefined;
  if (missingSharePlayer) {
    const postShares = table.interface.getSighash("postShares");
    // Reject before the request can reach the relay, including during browser teardown.
    await missingSharePlayer.page.route(admission + "/v1/game/play", async (route) => {
      const request = route.request();
      if (request.method() !== "POST" || !request.postDataJSON()?.action?.startsWith(postShares)) return route.fallback();
      await route.abort();
    });
  }
  for (const { page, wallet } of selected) {
    await expect(page.getByRole("heading", { name: "매칭 제안" })).toBeVisible();
    assert.equal(await table.reservedWallets(wallet), prefundedGame);
    assert.equal(await provider.getTransactionCount(wallet), sessionGame ? 1 : 0);
  }
  const waiting = seats.find((_, index) => !chosen[index]);
  await expect(waiting.page.getByRole("heading", { name: "테이블을 찾고 있어요" })).toBeVisible();
  await waiting.page.getByRole("button", { name: "대기 취소" }).click();
  if (certifiedGame) {
    assert.ok((await game.relay.fundingTicket(table.address, waiting.wallet, 0))[1].eq(stake.add(gasBudget)));
    assert.ok((await table.credits(waiting.wallet)).isZero());
  } else if (sessionGame) {
    assert.ok((await table.credits(waiting.wallet)).eq(stake.add(gasBudget)));
    const withdrawUnused = action(waiting.page, "withdraw-collateral");
    await expect(withdrawUnused).toBeEnabled({ timeout });
    await withdrawUnused.click();
    await expect.poll(async () => (await table.credits(waiting.wallet)).isZero(), { timeout }).toBe(true);
  }
  stage = "backend queue: all wallets independently approve";
  if (singleHandGame && !foldHandoff) {
    for (const { page } of selected) await page.route(admission + "/v1/matchmaking/complete", route => route.abort());
  }
  const beforeApproval = selected.map(({ walletRequests }) => walletRequests.length);
  const replayFrom = replayReorg || recording ? await provider.send("evm_snapshot", []) : undefined;
  const finalApproval = (prefundedGame || certifiedGame) ? selected.at(-1).page.waitForResponse(response =>
    response.url() === admission + "/v1/matchmaking/approve-session" && response.ok()).then(() => performance.now()) : undefined;
  for (const { page } of selected) await page.getByRole("button", { name: "매칭 승인" }).click();
  let submitter;
  if (!sessionGame) {
    const pages = selected.map(({ page }) => page.getByRole("button", { name: "매치 생성" }));
    await expect.poll(async () => (await Promise.all(pages.map((button) => button.isVisible()))).filter(Boolean).length).toBe(1);
    assert.equal((await table.queryFilter(table.filters.MatchFormed(), deploymentBlock)).length, 0);
    const index = (await Promise.all(pages.map((button) => button.isVisible()))).indexOf(true);
    submitter = selected[index].wallet;
    await pages[index].click();
  } else submitter = await provider.getSigner(8).getAddress();
  stage = "backend queue: one on-chain match and navigation for all wallets";
  await expect.poll(async () => (await table.queryFilter(table.filters.MatchFormed(), deploymentBlock)).length, { timeout }).toBe(1);
  const [formed] = await table.queryFilter(table.filters.MatchFormed(), deploymentBlock);
  assert.equal((await formed.getTransaction()).from, submitter);
  assert.equal((await table.queryFilter(table.filters.QueueJoined(), deploymentBlock)).length, 0);
  const { matchId, seats: drawn, stakeWei } = formed.args;
  if (fastDeal) {
    const registrations = await table.queryFilter(table.filters.KeyRegistered(matchId), formed.blockNumber, formed.blockNumber);
    assert.equal(registrations.length, 3);
    assert.ok(registrations.every(event => event.transactionHash === formed.transactionHash));
  }
  assert.ok(stakeWei.eq(stake));
  assert.deepEqual(new Set(drawn), new Set(selected.map(({ wallet }) => wallet)));
  const seated = drawn.map(wallet => selected.find(seat => seat.wallet === wallet));
  if (playerNodeShowdown) await game.stopAdmission();
  for (const { page } of seated) await expect(page).toHaveURL(playerUrl + "#/match/31337/" + matchId, { timeout });
  if (process.env.COURSE_DOCKER) {
    // Drive only the ordinary Retry control for a stalled automatic duty.
    // Never replay raw calls or modify chain state outside the UI.
    for (const [index, {page}] of seated.entries()) {
      const retry = action(page, "retry");
      let busy = false, retries = 0;
      const timer = setInterval(async () => {
        if (busy || page.isClosed() || retries >= 5) return;
        busy = true;
        try {
          if (await retry.isVisible() && await retry.isEnabled()) {
            await retry.click({timeout: 2000});
            console.warn("자동 진행 다시 시도", index+1, ++retries);
          }
        } catch (err) {
          if (!page.isClosed()) console.warn("Retry UI changed", err.name);
        } finally { busy = false; }
      }, 5000);
      page.once("close", () => clearInterval(timer));
    }
  }
  if (finalApproval && !missingSharePlayer) {
    const accepted = await finalApproval;
    const lastEnrollment = Math.max(...selected.map(seat => seat.enrolledAt));
    stage = "first private cards";
    const setupTimes = await Promise.all(seated.map(async ({ page }) => {
      await expect(ownCards(page)).toHaveCount(2, { timeout });
      const now = performance.now();
      if (certifiedGame) console.log(`LOCAL CERTIFIED FUNDING: last enrollment click to first private cards ${((now - lastEnrollment) / 1_000).toFixed(2)} seconds`);
      return ((now - accepted) / 1_000).toFixed(2);
    })).catch(async error => {
      const view = await table.getMatch(matchId);
      const screens = await Promise.all(seated.map(({ page }) =>
        page.locator(".prep-panel, .dock-status, [role=alert]").allTextContents()));
      console.error("Deal stalled", { phase: view.phase, seq: view.seq, pendingMask: view.pendingMask,
        ...(fastDeal ? { nativeProofs: await game.nativeProofCount() } : {}), screens });
      throw error;
    });
    console.log(`LOCAL PREFUNDING: last approval response to first private cards ${setupTimes.join(" / ")} seconds`);
    if (fastDeal) {
      await expect.poll(game.nativeProofCount, { timeout }).toBe(3);
      console.log("LOCAL FAST DEAL: three keys in the opening transaction and three verified native shuffles PASS");
    }
  }
  console.log("LOCAL BACKEND MATCHMAKING: draw 3 of 4, hidden waiting count, independent approvals and one match creation PASS");
  await run({ ...game, matchId, seated, view: () => table.getMatch(matchId), beforeApproval, orderedSeats: selected, replayFrom,
    missingSharePlayer });

  async function fundSession(seat, value) {
    if (foldHandoff) await seat.page.getByLabel("준비할 핸드 수").selectOption("3");
    await action(seat.page, "deposit-collateral").click();
    const deposit = async () => certifiedGame
      ? (await game.relay.fundingTicket(table.address, seat.wallet, 0))[1] : await table.credits(seat.wallet);
    try {
      await expect.poll(async () => (await deposit()).toString(), { timeout: 20_000 }).toBe(value.add(gasBudget).toString());
    } catch (error) {
      const input = await seat.page.getByLabel("최대 베팅액", { exact: true }).inputValue();
      throw new Error(`Funding ${await deposit()} expected ${value.add(gasBudget)} from input ${input}: ${await seat.page.locator("#join-refusal, .msg, [role=alert]").allTextContents()}`, { cause: error });
    }
    await expect(action(seat.page, "join")).toBeEnabled();
  }

  async function enterQueue(seat) {
    const enrolled = seat.page.waitForResponse(response => response.url() === admission + "/v1/matchmaking/enroll" &&
      response.request().method() === "POST", { timeout: 15_000 });
    seat.enrolledAt = performance.now();
    await action(seat.page, "join").click();
    const response = await enrolled;
    assert.equal(response.ok(), true, `Enrollment HTTP ${response.status()}: ${JSON.stringify(await response.json())}`);
    await expect(seat.page.getByRole("heading", { name: /테이블을 찾고 있어요|매칭 제안/ })).toBeVisible();
  }
}

async function foldedPlayerQueuesWhilePostingShares({ table, matchId, seated, view }) {
  async function expectExitWarning(page) {
    const confirm = page.waitForEvent("dialog", { timeout: 10_000 }).then(async (warning) => {
      try { assert.equal(warning.type(), "beforeunload"); }
      finally { await warning.dismiss(); }
    });
    await Promise.all([confirm, page.evaluate(() => {
      setTimeout(() => location.reload(), 0);
    })]);
  }

  stage = "active table: cancelling the browser reload confirmation keeps the game open";
  const before = await view();
  assert.equal(before.phase, phase.bet);
  const folded = seated[before.actorSeat];
  await expectExitWarning(folded.page);

  stage = "fold handoff: fold the first actor and enter a new queue from the lobby";
  await action(folded.page, "fold").click();
  await expect.poll(async () => (await view()).foldedMask, { timeout }).toBe(1 << before.actorSeat);
  await folded.page.locator(".game-bar .back").click({ timeout: 15_000 });
  await expect(folded.page.getByText("기존 판에 필요한 카드 공개는 계속 진행해요.", { exact: false })).toBeVisible({ timeout: 15_000 });
  await folded.page.getByLabel("최대 베팅액", { exact: true }).fill(stakeText);
  await expect(action(folded.page, "join")).toBeEnabled({ timeout: 15_000 });
  const response = folded.page.waitForResponse(r => r.url() === admission + "/v1/matchmaking/enroll" && r.request().method() === "POST");
  await action(folded.page, "join").click();
  const enrolled = await response;
  assert.equal(enrolled.ok(), true, `Next enrollment failed (${enrolled.status()}): ${JSON.stringify(await enrolled.json())}`);
  await expect(folded.page.getByRole("heading", { name: "테이블을 찾고 있어요" })).toBeVisible();
  assert.equal(await table.bettingMatch(folded.wallet), matchId);

  stage = "fold handoff: old table opens the flop without leaving the new queue";
  for (let turn = 0; turn < 2; ++turn) {
    const current = await view();
    assert.equal(current.phase, phase.bet);
    await action(seated[current.actorSeat].page, "check").click();
    await expect.poll(async () => (await view()).seq, { timeout }).toBeGreaterThan(current.seq);
  }
  await expect.poll(async () => (await view()).openedCards[6], { timeout }).toBeLessThan(52);
  await expect(folded.page.getByRole("heading", { name: "테이블을 찾고 있어요" })).toBeVisible();
  console.log("LOCAL FOLD HANDOFF: folded browser joined a new queue with its second ticket and opened the old flop PASS");

  stage = "background table: reloading the lobby warns until the old game ends";
  await expectExitWarning(folded.page);
  const flop = await view();
  assert.equal(flop.phase, phase.bet);
  await action(seated[flop.actorSeat].page, "fold").click();
  await expect.poll(async () => (await view()).status, { timeout }).toBe(status.settled);
  await expect.poll(() => folded.page.evaluate(() =>
    window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), { timeout }).toBe(true);
  console.log("LOCAL EXIT WARNING: native confirmation on the table and while playing in the background; no prompt after settlement PASS");
}

function cardLabel(card) {
  return ["클로버", "다이아몬드", "하트", "스페이드"][card % 4]
    + " " + "2 3 4 5 6 7 8 9 10 J Q K A".split(" ")[Math.floor(card / 4)];
}

const ownCards = page => page.locator(".seat.me .seat-cards .face");
const cardLabels = page => ownCards(page).evaluateAll(cards => cards.map(card => card.getAttribute("aria-label")));

async function withdraw(table, seat, amount) {
  if (amount.isZero()) return;
  await checkWithdrawal(table, seat.wallet, amount, async () => {
    await action(seat.page, singleHandGame ? "withdraw-collateral" : "withdraw").click();
    await expect.poll(async () => (await table.credits(seat.wallet)).isZero(), { timeout }).toBe(true);
  });
}

async function normalHand(game, browser) {
  const { table, provider, seatCount, matchId, seated, view, deploymentBlock } = game;
  const all = (1 << seatCount) - 1;
  stage = "automatic funding, key registration, shuffle and hole-share proofs";
  await expect.poll(async () => (await view()).phase, { timeout }).toBe(phase.bet);
  const preflop = await view();
  const replayFromPreflop = game.replayFrom ? await provider.send("evm_snapshot", []) : undefined;
  assert.equal(preflop.status, status.active);
  assert.equal(preflop.fundedMask, all);
  const remainderBalances = await Promise.all(seated.map(({ wallet }) => table.credits(wallet)));
  assert.ok((await provider.getBalance(table.address)).eq(remainderBalances.reduce((total, amount) => total.add(amount), stake.mul(seatCount))));
  assert.ok(preflop.openedCards.every(card => card === hidden));
  const privateCards = [];
  for (const { page } of seated) {
    await expect(ownCards(page)).toHaveCount(2, { timeout });
    await expect(page.locator(".seat:not(.me) .seat-cards .face")).toHaveCount(0);
    privateCards.push(await cardLabels(page));
  }

  stage = "reload and reopen the seated wallet's private cards";
  const returning = seated[0];
  await returning.page.reload();
  const reconnect = returning.page.getByLabel("테스트 계정", { exact: true });
  await expect(reconnect.locator("option").first()).toBeAttached({ timeout });
  const options = await reconnect.locator("option").evaluateAll(items => items.map(item => item.value));
  const returningAccount = options.find(value => utils.getAddress(value) === returning.wallet);
  assert.ok(returningAccount);
  await reconnect.selectOption(returningAccount);
  await returning.page.getByRole("button", { name: "테스트 계정 사용", exact: true }).click();
  await expect(ownCards(returning.page)).toHaveCount(2, { timeout });
  assert.ok((await cardLabels(returning.page)).every((card, index) => card === privateCards[0][index]));

  stage = "private browser equity at each seat";
  for (const { page } of seated) {
    const equity = page.locator(".table-equity");
    await expect(equity.locator(".equity-heading")).toContainText(`프리플롭 · 상대 ${seatCount - 1}명 · 근사치`, { timeout });
    await expect(equity.locator(".equity-values dd")).toHaveCount(3, { timeout });
    await equity.getByText("계산 근거와 족보 확률", { exact: true }).click();
    const count = value => Number(value.replace(/[^0-9]/g, ""));
    const trialCount = count(await equity.locator("#equity-evidence-title").textContent());
    const outcomeCounts = (await equity.locator(".equity-counts dd").allTextContents()).map(count);
    assert.ok(trialCount > 0);
    assert.equal(outcomeCounts.length, 3);
    assert.equal(outcomeCounts.reduce((sum, value) => sum + value, 0), trialCount);
    await equity.getByText("계산 근거와 족보 확률", { exact: true }).click();
  }

  async function betAllIn() {
    stage = "browser all-in and calls";
    let checkedHandoff = false;
    for (let turn = 0; turn < seatCount; turn++) {
      const current = await view();
      assert.equal(current.phase, phase.bet);
      const { page } = seated[current.actorSeat];
      if (turn === 0) await fillBetAmount(page, stakeText);
      const choose = action(page, turn === 0 ? "bet" : "call");
      if (sessionGame && !checkedHandoff && page !== returning.page) {
        let recorded = false;
        let releaseSnapshot;
        const held = new Promise(resolve => { releaseSnapshot = resolve; });
        await browserRoutes.withProbes(page, [[new URL(rpc).href, async (request, upstream) => {
          const { method, params } = request.postDataJSON();
          if (recorded && method === "eth_getBlockByNumber" && params?.[0] === "latest") await held;
          if (method !== "eth_getTransactionReceipt") return;
          const response = await upstream();
          const json = await response.json();
          if (json.result?.status === "0x1") recorded = true;
          return { response, json };
        }]], async () => {
          await choose.click();
          await expect(page.locator(".bet-progress")).toContainText("다음 차례 불러오는 중");
          await expect(page.locator(".dock .actions")).toHaveCount(0);
        }, releaseSnapshot);
        checkedHandoff = true;
      } else await choose.click();
      await expect.poll(async () => (await view()).seq, { timeout }).toBeGreaterThan(current.seq);
    }
    if (sessionGame) assert.ok(checkedHandoff);
    if (checkedHandoff) console.log("LOCAL BETTING: controls stay closed while the next turn snapshot is withheld PASS");
    assert.ok((await view()).committed.every(amount => amount.eq(stake)));
  }
  if (playerNodeShowdown) {
    const getMatch = table.interface.getSighash("getMatch");
    const reveal = table.interface.getSighash("reveal");
    let refusedReads = 0, outboundReveals = 0;
    await browserRoutes.withProbes(returning.page, [[new URL(rpc).href, (request) => {
      const { id, method, params } = request.postDataJSON();
      const data = params?.[0]?.data;
      if (data?.startsWith(reveal)) outboundReveals++;
      if (method !== "eth_call" || !data?.startsWith(getMatch) || params[1]?.requireCanonical !== true) return;
      refusedReads++;
      return { headers: { "access-control-allow-origin": new URL(app).origin }, json: {
        jsonrpc: "2.0", id, error: { code: -32000, message: "local verifier unavailable (test)" }
      } };
    }]], async () => {
      await betAllIn();
      stage = "unavailable player validator never sends card reveals";
      await expect(returning.page.getByText("내 검증 노드에서 쇼다운 상태를 확인할 수 없어", { exact: false }).first()).toBeVisible({ timeout });
      assert.ok(refusedReads > 0);
      assert.equal(outboundReveals, 0);
    });
    console.log("LOCAL PLAYER NODE SHOWDOWN: blocked reveal calldata while verification was unavailable");
  } else if (sessionGame) {
    const reveal = table.interface.getSighash("reveal");
    const browserCertify = admission + "/v1/game/showdown-certify";
    const blockBrowserCertify = route => route.request().method() === "POST" ? route.abort() : route.fallback();
    await Promise.all(seated.map(({ context }) => context.route(browserCertify, blockBrowserCertify)));
    let forged = false;
    let verifiedResponse = false;
    await browserRoutes.withProbes(returning.page, [
      [admission + "/v1/game/showdown-vote", async (_request, getResponse) => {
        const response = await getResponse();
        const vote = await response.json();
        if (!vote.signatures) return { response, json: vote };
        if (forged) {
          verifiedResponse = true;
        } else {
          forged = true;
          vote.signatures[0] = vote.signatures[1];
        }
        return { response, json: vote };
      }],
      [admission + "/v1/game/play", request => {
        if (request.postDataJSON().action?.startsWith(reveal)) {
          assert.ok(verifiedResponse, "Reveal must follow receipt of valid signatures from all three registered keys");
        }
      }]
    ], async () => {
      await betAllIn();
      stage = "reject forged relay signature and retry before revealing";
      await expect.poll(() => forged && verifiedResponse, { timeout }).toBe(true);
      await expect.poll(async () => (await view()).status, { timeout }).toBe(status.settled);
    });
    await Promise.all(seated.map(({ context }) => context.unroute(browserCertify, blockBrowserCertify)));
    console.log("LOCAL SHOWDOWN: ignored a forged signature from the relay, then accepted the real certificate PASS");
  } else {
    await betAllIn();
  }

  stage = "automatic board proofs, showdown and settlement";
  await expect.poll(async () => (await view()).status, { timeout }).toBe(status.settled);
  const finished = await view();
  assert.equal(finished.phase, phase.done);
  assert.ok(finished.pot.isZero());
  const boardStart = seatCount * 2;
  const publicCards = finished.openedCards.slice(0, boardStart + 5);
  assert.equal(new Set(publicCards).size, publicCards.length);
  assert.ok(publicCards.every(card => card < 52));
  assert.ok(finished.openedCards.slice(boardStart + 5).every(card => card === hidden));
  const contenders = seated.map((_, seat) => ({ seat, holes: publicCards.slice(seat * 2, seat * 2 + 2) }));
  assert.ok(contenders.every(({ seat, holes }) => holes.every((card, index) => cardLabel(card) === privateCards[seat][index])));
  const winners = holdemWinners(publicCards.slice(boardStart), contenders);
  if (game.replayFrom) {
    const recovery = async () => {
      const response = await fetch(admission + "/v1/game/recovery", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ matchId })
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const evidence = async () => (await table.queryFilter(table.filters.ProofAccepted(matchId), deploymentBlock)).map(event => event.data);
    const before = await evidence();
    const formed = async () => (await table.queryFilter(table.filters.MatchFormed(matchId), deploymentBlock))[0];
    for (const [snapshot, keepsOpening] of [[replayFromPreflop, true], [game.replayFrom, false]]) {
      stage = keepsOpening ? "replay only the missing betting and later transactions" : "replay from match creation after a reorg";
      const previousOpening = (await formed()).blockHash;
      const head = await recovery();
      assert.equal(head.state, "idle");
      assert.equal(await provider.send("evm_revert", [snapshot]), true);
      await provider.send("evm_increaseTime", [1]);
      await provider.send("evm_mine", []);
      await Promise.all(seated.map(async ({ page }) => {
        await expect(page.getByRole("heading", { name: "게임을 복구하고 있어요" })).toBeVisible({ timeout });
        await expect(page.locator(".dock .actions")).toHaveCount(0);
      }));
      await expect.poll(async () => (await recovery()).state, { timeout }).toBe("idle");
      const restored = await view();
      assert.equal(restored.status, status.settled);
      assert.equal(restored.seq, finished.seq);
      assert.ok(restored.deckRoot.eq(finished.deckRoot));
      assert.deepEqual(restored.openedCards, finished.openedCards);
      assert.deepEqual(await evidence(), before);
      assert.notEqual((await recovery()).anchor.hash, head.anchor.hash);
      assert.equal((await formed()).blockHash === previousOpening, keepsOpening);
      console.log(`LOCAL REORG: ${stage}, with all three players waiting PASS`);
    }
  }
  stage = "winner and loss headings agree with independent card ranking";
  for (const [seat, { page }] of seated.entries()) {
    const headline = winners.includes(seat) ? winners.length > 1 ? "공동 승리!" : "승리했어요!" : "이번 핸드는 패배";
    await expect(page.locator("#result-title")).toHaveText(headline, { timeout });
  }
  const total = stake.mul(seatCount);
  const share = total.div(winners.length);
  const remainder = total.mod(winners.length).toNumber();
  const proofCount = seatCount * (2 * seatCount + 7);
  const proofs = await table.queryFilter(table.filters.ProofAccepted(matchId), deploymentBlock);
  assert.equal(proofs.length, proofCount);
  let refund = utils.parseEther("0");
  if (sessionGame) {
    const lockedTable = new Contract(table.address,
      ["event ShowdownLocked(bytes32 indexed matchId,bytes32 checkpoint,bool recovered,uint64 deadline)"], provider);
    const locks = await lockedTable.queryFilter(lockedTable.filters.ShowdownLocked(matchId), deploymentBlock);
    assert.equal(locks.length, 1, "The server must register exactly one signed checkpoint with browser registration blocked");
    assert.equal(locks[0].args.recovered, false);
    const phases = await table.queryFilter(table.filters.PhaseAdvanced(matchId), deploymentBlock);
    const showdown = phases.find(event => event.args.phase === 5);
    const handDone = phases.find(event => event.args.phase === phase.done);
    const firstReveal = (await table.queryFilter(table.filters.SharesPosted(matchId), showdown.blockNumber))
      .find(event => event.args.indices.every(index => index < boardStart));
    assert.ok(firstReveal && (locks[0].blockNumber < firstReveal.blockNumber ||
      (locks[0].blockNumber === firstReveal.blockNumber && locks[0].logIndex < firstReveal.logIndex)));
    const bets = await table.queryFilter(table.filters.ActionTaken(matchId), deploymentBlock);
    const [bet, start, end] = await Promise.all([bets.at(-1).getBlock(), showdown.getBlock(), handDone.getBlock()]);
    console.log(`LOCAL SHOWDOWN: certificate preceded shares, last bet to settlement ${end.timestamp - bet.timestamp}s, showdown to settlement ${end.timestamp - start.timestamp}s PASS`);
    for (const [i, { walletRequests }] of game.orderedSeats.entries()) {
      assert.deepEqual(walletRequests.slice(game.beforeApproval[i]), ["eth_signTypedData_v4"]);
    }
    console.log("LOCAL SESSION GAME: one match consent per wallet, zero wallet calls during the hand PASS");
    const relay = game.relay;
    const reservations = await relay.queryFilter(relay.filters.GasBudgetReserved(table.address, matchId), deploymentBlock);
    assert.equal(reservations.length, 1);
    assert.ok(reservations[0].args.perPlayer.eq(gasBudget));
    const charges = await relay.queryFilter(relay.filters.GasReimbursed(table.address, matchId), deploymentBlock);
    const returned = await relay.queryFilter(relay.filters.GasBudgetReturned(table.address, matchId), deploymentBlock);
    assert.ok(charges.length > 0);
    assert.equal(returned.length, 1);
    refund = returned[0].args.amount;
    assert.ok(refund.gt(0));
    assert.ok(charges.reduce((cost, event) => cost.add(event.args.amount), refund).eq(gasBudget.mul(3)));
    assert.ok((await relay.gasBudgetRemaining(table.address, matchId)).isZero());
    console.log("LOCAL SESSION GAS BUDGET: reserved, paid, returned and conserved PASS");
  }

  stage = "wallet-free public verification";
  const spectator = await browser.newContext({ serviceWorkers: "block" });
  try {
    await browserRoutes.install(spectator);
    const page = await spectator.newPage();
    await page.goto(app + "#/verify/31337/" + matchId);
    const verdict = page.getByRole("status").filter({ hasText: "공개 증명을 검증했습니다" });
    await expect(verdict).toContainText(`증명 ${proofCount}개, 셔플 ${seatCount}회, 공개 카드 ${publicCards.length}장`, { timeout });
    await expect(page.locator(".audit-step .audit-row-title")).toHaveText(["섞는 동안 카드가 바뀌지 않았나요?", "공개된 카드가 원래 카드와 같은가요?", "베팅 순서와 모인 판돈이 맞나요?", "승자와 지급액이 맞나요?"]);
    await expect(page.locator(".audit-step").last()).toContainText("지급액 일치");
    for (const [index, summary] of ["입력 덱 해시", "카드 위치", "기록된 팟", "이번 핸드의 정산 내역"].entries()) {
      const step = page.locator(".audit-step").nth(index);
      await step.locator("details.audit-evidence > summary").click();
      if (index === 0) await step.locator(".evidence-tx summary").filter({ hasText: "셔플" }).first().click();
      else if (index < 3) await step.locator(".evidence-tx summary").first().click();
      await expect(step.getByText(summary, { exact: false }).first()).toBeVisible();
    }
    const shuffle = page.locator(".audit-step").first();
    await expect(shuffle).toContainText(`등록 키로 만든 순서 ${seatCount}건 확인`);
    await expect(shuffle.getByRole("heading", { name: "카드 순서는 어떻게 확인했나요?" })).toBeVisible();
    await expect(shuffle.getByText("증명과 대조한 등록 공개키", { exact: true }).first()).toBeVisible();
    await expect(shuffle.locator(".evidence-block").first()).toContainText(fastDeal ? "증명 3개 재검증" : "증명 1개 재검증");
    await expect(shuffle.locator(".evidence-hash").first()).toHaveValue(/^0x[0-9a-f]{64}$/i);
    await page.goto(app + "#/verify/31337/" + table.address.toLowerCase() + "/" + matchId);
    await expect(verdict).toContainText(`증명 ${proofCount}개`, { timeout });
  } finally {
    await spectator.close();
  }

  stage = "independent ranking and browser withdrawals";
  if (singleHandGame) {
    for (const { page } of seated) await page.unroute(admission + "/v1/matchmaking/complete");
  }
  let rejoined = false;
  for (const [index, seat] of seated.entries()) {
    const rank = winners.indexOf(index);
    const credit = await table.credits(seat.wallet);
    const unspent = refund.div(seatCount).add(index < refund.mod(seatCount).toNumber() ? 1 : 0);
    if (sessionGame) {
      await expect(seat.page.locator("[data-gas-cost]")).toHaveText(`${utils.formatEther(gasBudget.sub(unspent))} ETH`, { timeout });
      await expect(seat.page.locator("[data-gas-refund]")).toHaveText(`${utils.formatEther(unspent)} ETH`, { timeout });
    }
    assert.ok(credit.eq(remainderBalances[index].add(unspent).add(rank < 0 ? 0 : share.add(rank < remainder ? 1 : 0))));
    assert.equal(await table.reservedWallets(seat.wallet), false);
    if (singleHandGame) {
      await expect(action(seat.page, "next-hand")).toHaveCount(0);
      await seat.page.getByRole("link", { name: "로비로" }).click();
      if (index === 0) {
        stage = "reopen a completed result from wallet history";
        await seat.page.getByRole("link", { name: "내 게임 기록" }).click();
        const link = seat.page.getByRole("link", { name: "결과 및 검증" }).first();
        await expect(link).toHaveAttribute("href", "#/verify/31337/" + table.address.toLowerCase() + "/" + matchId, { timeout });
        await link.click();
        await expect(seat.page.locator(".audit-step").last()).toContainText("지급액 일치", { timeout });
        await seat.page.getByRole("link", { name: "내 게임 기록" }).click();
        await seat.page.getByRole("link", { name: "‹ 로비" }).click();
      }
      if (!certifiedGame && !rejoined && credit.gte(utils.parseEther("0.001").add(gasBudget))) {
        await expect(action(seat.page, "join")).toBeEnabled({ timeout });
        await action(seat.page, "join").click();
        await expect(action(seat.page, "cancel-queue")).toBeVisible();
        await action(seat.page, "cancel-queue").click();
        await expect(action(seat.page, "join")).toBeEnabled({ timeout });
        rejoined = true;
      }
    }
    await withdraw(table, seat, credit);
  }
  if (singleHandGame && !certifiedGame) assert.ok(rejoined, "A player should be able to rejoin the queue with the previous result credited");
  assert.ok((await provider.getBalance(table.address)).isZero());
  console.log(`LOCAL WALLET E2E ${seatCount} seats: full hand, ${proofCount} proofs, reload, public verification and withdrawals PASS`);
}

async function fundingTimeout({ table, provider, deploymentBlock, seatCount, matchId, seated, offline, view }) {
  assert.ok(offline);
  const excluded = seated.indexOf(offline);
  stage = "one disconnected seat and automatic funding for the remaining seats";
  const paidMask = ((1 << seatCount) - 1) & ~(1 << excluded);
  await expect.poll(async () => (await view()).fundedMask, { timeout }).toBe(paidMask);
  const funding = await view();
  assert.equal(funding.status, status.funding);
  const live = seated.filter(seat => seat !== offline);
  const claim = action(live[0].page, "claim-timeout");
  await expect(claim).toHaveCount(0);

  stage = "browser timeout claim and refund";
  await provider.send("evm_setNextBlockTimestamp", [funding.deadline.toNumber()]);
  await provider.send("evm_mine", []);
  await claim.click();
  await expect.poll(async () => (await view()).status, { timeout }).toBe(status.cancelled);
  const events = await table.queryFilter(table.filters.MatchCancelled(matchId), deploymentBlock);
  assert.equal(events.length, 1);
  assert.equal(events[0].args.reason, 1);
  assert.ok((await table.credits(offline.wallet)).isZero());
  assert.ok((await table.fundingRetryEpoch(offline.wallet)).gt((await table.currentEpoch()).epoch));
  for (const seat of live) {
    assert.ok((await table.credits(seat.wallet)).eq(stake));
    assert.equal(await table.reservedWallets(seat.wallet), false);
    await expect(seat.page.getByRole("heading", { name: "게임이 취소되었습니다" })).toBeVisible({ timeout });
    await withdraw(table, seat, stake);
  }
  assert.equal(await table.reservedWallets(offline.wallet), false);
  assert.ok((await provider.getBalance(table.address)).isZero());
  console.log(`LOCAL WALLET E2E ${seatCount} seats: missed funding deadline, cancellation, penalty and refunds PASS`);
}

async function seriesHands(game) {
  const { table, provider, seated, relay, matchId: root, deploymentBlock } = game;
  async function play(matchId) {
    let lastBetStarted;
    for (let street = 0; street < 4; street++) {
      for (let turn = 0; turn < 3; turn++) {
        let view;
        stage = `series hand ${matchId.slice(0, 8)} street ${street}, move ${turn + 1}`;
        await expect.poll(async () => {
          view = await table.getMatch(matchId);
          return [view.status, view.phase, view.street];
        }, { timeout }).toEqual([status.active, phase.bet, street]);
        const { page } = seated[view.actorSeat];
        const name = street < 3 ? "check" : turn === 0 ? "bet" : "call";
        if (name === "bet") await fillBetAmount(page, "0.0002");
        if (street === 3 && turn === 2) lastBetStarted = performance.now();
        await action(page, name).click();
        await expect.poll(async () => (await table.getMatch(matchId)).seq, { timeout }).toBeGreaterThan(view.seq);
      }
    }
    const observed = await Promise.all(seated.map(async ({ page }) => {
      await expect(page.locator("#result-title")).toHaveText(/승리했어요!|공동 승리!|이번 핸드는 패배/, { timeout });
      return { time: performance.now(), title: await page.locator("#result-title").textContent() };
    }));
    const finalAction = (await table.queryFilter(table.filters.ActionTaken(matchId), deploymentBlock)).at(-1);
    assert.ok(finalAction);
    assert.ok(lastBetStarted !== undefined);
    const latency = Math.max(...observed.map(({ time }) => time - lastBetStarted));
    await expect.poll(async () => (await table.getMatch(matchId)).status, { timeout }).toBe(status.settled);
    const finish = await table.getMatch(matchId);
    const winners = holdemWinners(finish.openedCards.slice(6, 11),
      seated.map((_, seat) => ({ seat, holes: finish.openedCards.slice(2 * seat, 2 * seat + 2) })));
    for (const [seat, { title }] of observed.entries()) {
      assert.equal(title, winners.includes(seat) ? winners.length > 1 ? "공동 승리!" : "승리했어요!" : "이번 핸드는 패배");
    }
    const locks = await table.queryFilter(table.filters.ShowdownLocked(matchId), deploymentBlock);
    assert.equal(locks.length, 1);
    const firstReveal = (await table.queryFilter(table.filters.SharesPosted(matchId), locks[0].blockNumber))
      .find(event => event.args.indices.every(index => index < 6));
    assert.ok(firstReveal && (locks[0].blockNumber < firstReveal.blockNumber ||
      (locks[0].blockNumber === firstReveal.blockNumber && locks[0].logIndex < firstReveal.logIndex)));
    console.log(`LOCAL SERIES ${matchId === root ? "first" : "second"} hand: last bet click to all three result screens ${(latency / 1000).toFixed(1)}s`);
  }
  await play(root);
  const tableFunds = await provider.getBalance(table.address);
  const counts = await Promise.all(seated.map(({ wallet }) => provider.getTransactionCount(wallet)));
  const beforeContinuation = await provider.send("evm_snapshot", []);
  await Promise.all(seated.map(({ page }) => action(page, "next-hand").click()));
  const next = utils.keccak256(utils.defaultAbiCoder.encode(["bytes32", "uint8"], [root, 2]));
  await expect.poll(async () => (await table.seriesState(root)).current, { timeout }).toBe(next);
  await Promise.all(seated.map(({ page }) => page.getByRole("link", { name: "다음 핸드로 이동" }).click()));
  assert.equal(await table.seriesRoot(next), root);
  assert.ok((await provider.getBalance(table.address)).eq(tableFunds));
  await play(next);
  assert.deepEqual(await Promise.all(seated.map(({ wallet }) => provider.getTransactionCount(wallet))), counts);
  assert.ok((await table.seriesState(root)).closed, "A certified last hand should credit its result immediately");
  const payouts = await Promise.all(seated.map(({ wallet }) => table.credits(wallet)));
  assert.ok(payouts.reduce((total, amount) => total.add(amount)).gte(tableFunds), "Stake or unused gas budget was not credited");
  assert.equal((await relay.queryFilter(relay.filters.GasBudgetReserved(table.address, root), deploymentBlock)).length, 1);
  assert.equal((await relay.queryFilter(relay.filters.GasBudgetReserved(table.address, next), deploymentBlock)).length, 0);
  console.log("LOCAL SERIES: two real proof transcripts, one escrow and budget, no second wallet approval PASS");
  stage = "series recovery after the chain loses the second hand";
  const finalizations = [];
  const record = async (response) => {
    if (response.url() === admission + "/v1/game/finalize") {
      finalizations.push({ status: response.status(), body: await response.json().catch(() => ({})) });
    }
  };
  for (const { page } of seated) page.on("response", record);
  try {
    assert.equal(await provider.send("evm_revert", [beforeContinuation]), true);
    await expect.poll(async () => {
      const locks = await table.queryFilter(table.filters.ShowdownLocked(next), deploymentBlock);
      return locks.some(lock => lock.args.recovered);
    }, { timeout }).toBe(true);
    await expect.poll(async () => (await table.getMatch(next)).status, { timeout }).toBe(status.settled);
    assert.ok((await table.seriesState(root)).closed, "Recovered game did not finish the session");
    const recoveredPayouts = await Promise.all(seated.map(({ wallet }) => table.credits(wallet)));
    assert.ok(recoveredPayouts.reduce((total, amount) => total.add(amount)).gte(tableFunds));
  } catch (error) {
    console.error("LOCAL SERIES RECOVERY:", JSON.stringify(finalizations),
      await Promise.all(seated.map(({ page }) => page.locator(".round-cue, .dock-status").allTextContents())));
    throw error;
  } finally {
    for (const { page } of seated) page.off("response", record);
  }
  console.log("LOCAL SERIES: three browsers reconstructed an erased second hand and settled it on the replacement chain PASS");
  stage = "series withdrawal in the lobby";
  for (const { page, wallet } of seated) {
    await expect(action(page, "withdraw")).toHaveCount(0);
    await page.getByRole("link", { name: "로비로" }).click();
    if (!(await table.credits(wallet)).isZero()) await expect(action(page, "withdraw-collateral")).toBeEnabled({ timeout });
  }
  console.log("LOCAL SERIES: credited payouts are available in the lobby PASS");
}

async function run(browser, signal, seatCount) {
  const demo = new LocalDemo(signal, { walletOnly: true });
  try {
    await demo.start("managed", value => { stage = value; }, seatCount, backendMatchmaking, playerNodeShowdown, sessionGame, seriesGame,
      singleHandGame, prefundedGame, certifiedGame, fastDeal);
    const config = await fetch(app + "deployment.json", { signal }).then(response => response.json());
    assert.equal(config.chainId, 31337);
    assert.equal(config.devAccounts, true);
    assert.equal(config.oidc, undefined);
    const provider = new providers.StaticJsonRpcProvider(rpc, 31337);
    const contract = certifiedGame ? "PokerTableCertified" : prefundedGame ? "PokerTablePrefunded" : singleHandGame ? "PokerTableSingle" : seriesGame ? "PokerTableSeries" : "PokerTable";
    const { abi } = JSON.parse(await readFile(new URL(`../../contracts/out/${contract}.sol/${contract}.json`, import.meta.url), "utf8"));
    const table = new Contract(config.tableAddress, abi, provider);
    assert.equal(await table.seatCount(), seatCount);
    if (singleHandGame) assert.equal(await table.matchHandLimit(), 1);
    if (playerNodeShowdown) assert.equal(config.showdownRpcUrl, rpc);
    let relay;
    if (sessionGame) {
      const { abi: tableAbi } = JSON.parse(await readFile(new URL("../../contracts/out/PokerTableSession.sol/PokerTableSession.json", import.meta.url), "utf8"));
      const relayType = fastDeal ? "PokerFastCertifiedRelay" : certifiedGame ? "PokerCertifiedRelay" : "PokerSessionRelay";
      const { abi: relayAbi } = JSON.parse(await readFile(new URL(`../../contracts/out/${relayType}.sol/${relayType}.json`, import.meta.url), "utf8"));
      const relayAddress = await new Contract(table.address, tableAbi, provider).sessionRelay();
      relay = new Contract(relayAddress, relayAbi, provider);
    }
    const game = { provider, table, relay, seatCount, deploymentBlock: config.deploymentBlock,
      stopAdmission: () => demo.stopAdmission(), nativeProofCount: () => demo.nativeProofCount() };
    await withSeats(game, browser, async match => {
      if (recording) {
        stage = "recording scenes";
        await recordingScenes(match, {
          browser, signal, expect, action, fillBetAmount, ownCards, cardLabels, rehearsal,
          verifyUrl: (id) => app + "#/verify/31337/" + id,
          async submitRecordingTransaction(endpoint, body) {
            const response = await fetch(`${admission}/v1/game/${endpoint}`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)])
            });
            const result = await response.json();
            assert.ok(response.ok, `${endpoint}: ${result.error ?? response.status}`);
            await provider.waitForTransaction(result.transactionHash, 1, 20_000);
          },
          async readRecovery() {
            const response = await fetch(admission + "/v1/game/recovery", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ matchId: match.matchId }), signal
            });
            assert.equal(response.status, 200);
            return response.json();
          }
        });
      } else if (foldHandoff) await foldedPlayerQueuesWhilePostingShares(match);
      else if (seriesGame) await seriesHands(match);
      else if (process.env.MP_COURSEWORK === "1") {
        const { completeCourseHand } = await import("../../coursework/demo-hand.mjs");
        await completeCourseHand(match, table, signal);
      } else await normalHand(match, browser);
    });
    if (!backendMatchmaking) await withSeats(game, browser, fundingTimeout, true);
  } finally {
    await demo.close();
  }
}

const controller = new AbortController();
const interrupt = () => controller.abort();
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
let browser;
try {
  stage = "Chromium startup";
  browser = await chromium.launch({
    headless: !recording || rehearsal, handleSIGINT: false, handleSIGTERM: false,
    ...(recording && { args: ["--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling"] })
  });
  controller.signal.addEventListener("abort", () => void browser.close().catch(() => {}), { once: true });
  for (const seatCount of backendMatchmaking ? [3] : [3, 4]) {
    await run(browser, controller.signal, seatCount);
  }
  console.log("LOCAL WALLET E2E: PASS");
  if (playerNodeShowdown) console.log("LOCAL PLAYER NODE SHOWDOWN: completed and withdrew with admission API stopped immediately after match creation");
} catch (error) {
  console.error(`LOCAL WALLET E2E: FAIL (${stage}, ${error?.name ?? "Error"})`);
  if (backendMatchmaking) console.error(error?.message);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  await browser?.close();
}
