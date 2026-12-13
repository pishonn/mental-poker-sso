import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { ethers } from "ethers";

const holeSharesPhase = 2;
const betPhase = 3;
const active = 2;
const settled = 3;
const aborted = 4;
const contribution = ethers.utils.parseEther("0.0002");
const recoveryHeading = "게임을 복구하고 있어요";

const panel = `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mental Poker 촬영 제어</title>
<style>
  body{max-width:38rem;margin:4rem auto;padding:0 1.25rem;background:#f7f6f0;color:#232a34;font:16px/1.6 system-ui,sans-serif}
  h1{line-height:1.15} button{font:inherit;padding:.65rem 1rem;border:1px solid #273547;border-radius:.5rem;background:#273547;color:white;cursor:pointer}
  button+button{margin-left:.5rem;background:white;color:#232a34} button:disabled{opacity:.45;cursor:default}
</style>
<main>
  <h1>촬영 제어</h1>
  <p>로컬 테스트 체인에서 세 참가자의 게임 화면을 촬영합니다.</p>
  <p id="status" role="status"></p>
  <button id="advance" disabled>다음 장면</button><button id="table">테이블 화면 앞으로</button>
  <button id="leaving" hidden>이탈자 화면 앞으로</button>
  <button id="retake" hidden>복구 장면 다시 찍기</button>
</main>
<script src="/controls.js"></script>
</html>`;

const controls = `
const status = document.querySelector('#status');
const advance = document.querySelector('#advance');
const table = document.querySelector('#table');
const leaving = document.querySelector('#leaving');
const retake = document.querySelector('#retake');
const request = (path, method) => fetch(path, { method }).then(r => r.json());
let working = false;
function show(state) {
  status.textContent = state.message;
  advance.disabled = working || !state.next;
  advance.textContent = state.next || '촬영 완료';
  table.textContent = state.cardShareDropout ? '남은 플레이어 화면 앞으로' : '테이블 화면 앞으로';
  leaving.hidden = !state.leaving;
  retake.hidden = !state.retake;
  retake.disabled = working;
}
async function run(path) {
  working = true;
  advance.disabled = true;
  retake.disabled = true;
  status.textContent = '장면을 준비하고 있어요…';
  try {
    const state = await request(path, 'POST');
    working = false;
    show(state);
  } finally { working = false; }
}
advance.onclick = () => run('/advance');
retake.onclick = () => run('/retake');
table.onclick = () => request('/table', 'POST');
leaving.onclick = () => request('/leaving', 'POST');
setInterval(async () => show(await request('/status', 'GET')), 800);
request('/status', 'GET').then(show);
`;

export const recordingPort = Number(process.env.MP_RECORDING_PORT ?? 5192);
export const recordingOrigin = `http://127.0.0.1:${recordingPort}`;

/** Only the private Anvil instance started by LocalDemo can be manipulated. */
export async function recordingScenes(game, options) {
  const { browser, signal, expect, action, fillBetAmount, ownCards, cardLabels,
    readRecovery, rehearsal, verifyUrl } = options;
  const { provider, table, matchId, seated, view, missingSharePlayer } = game;
  assert.equal(await provider.send("eth_chainId", []), "0x7a69");
  if (missingSharePlayer) {
    await recordCardShareDropout(game, options);
    return;
  }
  const preflop = await view();
  assert.equal(preflop.phase, betPhase);
  assert.equal(preflop.street, 0);
  // Use a player who will still be seated after the initially first actor moves.
  let observer = seated[(preflop.actorSeat + 1) % seated.length].page;
  const labels = await cardLabels(observer);
  assert.equal(labels.length, 2);
  let snapshot = game.replayFrom;
  assert.ok(snapshot, "The recording starts before the match opening");
  await fillBetAmount(seated[preflop.actorSeat].page, ethers.utils.formatEther(contribution));
  await act("bet");
  await act("call");
  await act("call");
  await checkStreet(1);
  const turn = await street(2);
  const actionsBefore = await bettingEvidence();
  const boardBefore = turn.openedCards.slice(6, 10);
  assert.ok(boardBefore.every(card => card < 52));
  assert.ok(turn.pot.eq(contribution.mul(seated.length)));
  await expect(observer.locator(".board .face")).toHaveCount(4);
  const { state, anchor } = await readRecovery();
  assert.equal(state, "idle");

  let take = 0;
  let lastRecoveredHash = anchor.hash;
  let river;
  let leaving;
  const replayAndBettingDropout = [
    {
      button: "체인 되돌리기",
      message: "턴까지 진행했습니다. 공용 카드 4장과 팟 0.0006 ETH를 찍고 매치 개설 전으로 되돌리세요.",
      async run() {
        await provider.send("evm_setAutomine", [false]);
        assert.equal(await provider.send("evm_revert", [snapshot]), true);
        await provider.send("evm_setAutomine", [false]);
        // Re-arm the same start point before the next block is mined. Anvil
        // consumes snapshots on revert, so each take gets a fresh handle.
        snapshot = await provider.send("evm_snapshot", []);
        await provider.send("evm_increaseTime", [++take]);
        assert.equal((await view()).status, 0);
        assert.deepEqual(await bettingEvidence(), []);
        await expect.poll(async () => (await readRecovery()).state, { timeout: 30_000 }).toBe("recovering");
        await Promise.all(seated.map(({ page }) =>
          expect(page.getByRole("heading", { name: recoveryHeading })).toBeVisible()));
        await expect(observer.locator(".recovery-stage .felt")).toBeVisible();
        await expect(observer.locator(".recovery-stage .board .face")).toHaveCount(0);
        await expect(observer.locator(".recovery-ring")).toBeVisible();
        await expect(observer.locator(".recovery-step")).toHaveText("매치 개설 기록 복구");
        if (rehearsal && process.env.MP_RECOVERY_SCREENSHOT) {
          await observer.screenshot({ path: process.env.MP_RECOVERY_SCREENSHOT });
        }
      }
    },
    {
      button: "복구 거래 반영",
      message: "복구 대기 화면입니다. 녹화를 시작한 뒤 ‘복구 거래 반영’을 한 번 눌러 천천히 재생하세요.",
      async run() {
        if (rehearsal) {
          await observer.evaluate(() => {
            window.replayedActions = new Set();
            new MutationObserver(() => {
              const action = document.querySelector(".recovery-action")?.textContent;
              if (action) window.replayedActions.add(action);
            }).observe(document.body, { childList: true, subtree: true });
          });
        }
        await provider.send("evm_setAutomine", [true]);
        await provider.send("evm_mine", []);
        await expect.poll(async () => (await readRecovery()).state, { timeout: 90_000 }).toBe("idle");
        const restored = await street(2);
        assert.deepEqual(restored.openedCards.slice(6, 10), boardBefore);
        assert.ok(restored.deckRoot.eq(turn.deckRoot) && restored.pot.eq(turn.pot));
        assert.deepEqual(await bettingEvidence(), actionsBefore);
        const restoredAnchor = (await readRecovery()).anchor.hash;
        assert.notEqual(restoredAnchor, lastRecoveredHash);
        lastRecoveredHash = restoredAnchor;
        await expect(observer.getByRole("heading", { name: recoveryHeading })).toHaveCount(0, { timeout: 90_000 });
        await expect(observer.locator(".board .face")).toHaveCount(4);
        await expect(ownCards(observer)).toHaveCount(2);
        assert.deepEqual(await cardLabels(observer), labels);
        if (rehearsal) {
          const rendered = await observer.evaluate(() => [...window.replayedActions]);
          assert.equal(rendered.filter(line => line.includes("베팅")).length, 1);
          assert.equal(rendered.filter(line => line.includes("콜")).length, 2);
          assert.equal(rendered.filter(line => line.includes("체크")).length, 3);
        }
      }
    },
    {
      button: "리버로 이동",
      message: "같은 개인 카드, 베팅과 턴 카드가 돌아왔습니다. 복구 장면을 다시 찍거나 이탈 시연으로 넘어갈 수 있어요.",
      async run() {
        await checkStreet(2);
        river = await street(3);
        leaving = seated[river.actorSeat];
        observer = seated[(river.actorSeat + 1) % seated.length].page;
      }
    },
    {
      button: "차례인 플레이어 창 닫기",
      message: "리버입니다. 현재 차례인 플레이어가 창을 닫고 응답하지 않는 상황을 찍으세요.",
      async run() {
        assert.equal((await view()).seq, river.seq);
        await leaving.context.close();
      }
    },
    {
      button: "테스트 체인 시각 넘기기",
      message: "차례인 플레이어가 이탈했습니다. 남은 플레이어 화면을 찍고 제출 기한을 넘기세요.",
      async run() {
        await provider.send("evm_setNextBlockTimestamp", [river.deadline.toNumber() + 3]);
        await provider.send("evm_mine", []);
        await expect.poll(async () => (await view()).foldedMask, { timeout: 30_000 }).toBe(1 << river.actorSeat);
        const folded = await view();
        assert.equal(folded.status, active);
        assert.notEqual(folded.actorSeat, river.actorSeat);
        assert.ok(folded.pot.eq(river.pot));
        await expect(observer.locator(".seat.folded")).toHaveCount(1);
      }
    },
    {
      button: "쇼다운과 결과 보기",
      message: "기한이 지나 이탈자가 자동 폴드됐습니다. 기존 팟은 그대로이고 다음 참가자에게 차례가 넘어갔습니다.",
      async run() {
        await checkStreet(3, 2);
        await expect.poll(async () => (await view()).status, { timeout: 90_000 }).toBe(settled);
        await expect(observer.locator("#result-title")).toBeVisible();
      }
    }
  ];

  async function bettingEvidence() {
    const head = await provider.send("eth_blockNumber", []);
    const logs = await table.queryFilter(table.filters.ActionTaken(matchId), game.deploymentBlock, head);
    return logs.map(log => ({ player: log.args.player, kind: log.args.kind, amount: log.args.amount.toString() }));
  }

  async function act(button) {
    const current = await view();
    assert.equal(current.phase, betPhase);
    await action(seated[current.actorSeat].page, button).click();
    await expect.poll(async () => (await view()).seq).toBeGreaterThan(current.seq);
  }

  async function street(index) {
    await expect.poll(async () => {
      const round = await view();
      return [round.status, round.phase, round.street];
    }, { timeout: 60_000 }).toEqual([active, betPhase, index]);
    return view();
  }

  async function checkStreet(index, count = seated.length) {
    await street(index);
    for (let i = 0; i < count; i++) await act("check");
  }

  if (rehearsal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const step of replayAndBettingDropout.slice(0, 2)) {
        await step.run();
        console.log(`RECORDING REHEARSAL: take ${attempt + 1} · ${step.button} PASS`);
      }
    }
    for (const step of replayAndBettingDropout.slice(2)) {
      await step.run();
      console.log(`RECORDING REHEARSAL: ${step.button} PASS`);
    }
    await observer.goto(verifyUrl(matchId));
    await expect(observer.getByRole("status").filter({ hasText: "공개 증명을 검증했습니다" })).toBeVisible({ timeout: 90_000 });
    return;
  }

  await serveRecording(browser, signal, replayAndBettingDropout, {
    observer: () => observer, retakeAt: 2, replayAt: 1,
    complete: "쇼다운과 결과가 표시됐습니다. 테이블에서 공개 검증을 열 수 있어요."
  });
}

async function recordCardShareDropout(game, { browser, signal, rehearsal, expect, submitRecordingTransaction }) {
  const { provider, table, matchId, seated, view, deploymentBlock, missingSharePlayer: leaving } = game;
  const seat = seated.indexOf(leaving);
  assert.ok(seat >= 0);
  const staying = seated[(seat + 1) % seated.length];
  const cooperated = seated.filter(player => player !== leaving).map(player => player.wallet);
  const missing = 1 << seat;
  const cardDeal = page => page.locator(".prep-panel").filter({ hasText: "카드 배분" });
  await expect.poll(async () => {
    const current = await view();
    return [current.status, current.phase, current.pendingMask];
  }, { timeout: 150_000 }).toEqual([active, holeSharesPhase, missing]);
  const pending = await view();
  assert.equal(pending.fundedMask, (1 << seated.length) - 1);
  const shares = await table.queryFilter(table.filters.SharesPosted(matchId), deploymentBlock);
  assert.deepEqual(new Set(shares.map(event => event.args[2])), new Set(cooperated));
  await Promise.all([leaving.page, staying.page].map(page => expect(cardDeal(page)).toContainText("2/3명 완료")));
  if (!rehearsal) await verifyWindowResize(staying.page, expect);

  async function advanceClock(seconds) {
    const latest = await provider.getBlock("latest");
    if (latest.timestamp < seconds) await provider.send("evm_setNextBlockTimestamp", [seconds]);
    await provider.send("evm_mine", []);
  }

  const badge = wallet => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
  let payouts;
  const steps = [
    {
      button: "미제출 참가자 창 닫기",
      message: `베팅 전 카드 배분 2/3명 완료. 이탈자 ${badge(leaving.wallet)}와 남은 플레이어 ${badge(staying.wallet)}의 화면을 촬영하세요.`,
      async run() {
        assert.equal((await view()).pendingMask, missing);
        await leaving.context.close();
        await expect(cardDeal(staying.page)).toContainText("2/3명 완료");
        assert.equal((await view()).pendingMask, missing);
      }
    },
    {
      button: "카드 배분 제출 기한 넘기기",
      message: "미제출 참가자의 창이 닫혔습니다. 남은 화면에는 카드 배분 2/3명 완료가 표시됩니다.",
      async run() {
        assert.equal((await view()).pendingMask, missing);
        await advanceClock(pending.deadline.toNumber() + 3);
        await submitRecordingTransaction("finalize", { matchId, seq: pending.seq, timeout: true });
        assert.equal((await view()).status, aborted);
        const [fault] = await table.queryFilter(table.filters.ProtocolAborted(matchId), deploymentBlock);
        assert.equal(fault.args.reason, 2);
        assert.deepEqual(fault.args.violators, [leaving.wallet]);
        assert.deepEqual(await table.queryFilter(table.filters.ActionTaken(matchId), deploymentBlock), []);
        payouts = (await table.queryFilter(table.filters.SettlementCredited(matchId), deploymentBlock))
          .filter(event => event.args.kind === 2);
        assert.deepEqual(new Set(payouts.map(event => event.args.to)), new Set(cooperated));
        assert.equal(payouts.length, cooperated.length);
        const total = pending.stakeWei.mul(seated.length);
        const each = total.div(cooperated.length);
        assert.ok(payouts.reduce((sum, event) => sum.add(event.args.amount), ethers.constants.Zero).eq(total));
        assert.ok(payouts.every(({ args: { amount } }) => amount.eq(each) || amount.eq(each.add(1))));
        await expect(staying.page.locator("#result-title")).toHaveText("게임이 중단됐어요");
        await expect(staying.page.getByText(`위반 참가자: 플레이어 ${seat + 1}`, { exact: false })).toBeVisible();
      }
    },
    {
      button: "정산금 확정하기",
      message: "카드 배분 미제출로 게임이 중단됐습니다. 위반 참가자를 촬영한 뒤 정산금을 확정하세요.",
      async run() {
        const [, availableAt] = await table.showdownState(matchId);
        const before = await Promise.all(payouts.map(({ args }) => table.credits(args.to)));
        await advanceClock(availableAt.toNumber() + 3);
        await submitRecordingTransaction("finalize-close", { matchId });
        assert.ok((await table.showdownState(matchId))[1].isZero());
        for (const [index, { args }] of payouts.entries()) {
          assert.ok((await table.credits(args.to)).sub(before[index]).gte(args.amount));
        }
        const summary = staying.page.locator(".result-details summary");
        if ((await summary.locator("..").getAttribute("open")) === null) await summary.click();
        await expect(staying.page.locator(".result-details table")).toBeVisible();
      }
    }
  ];
  if (rehearsal) {
    for (const step of steps) {
      await step.run();
      console.log(`RECORDING REHEARSAL: ${step.button} PASS`);
    }
    return;
  }
  await serveRecording(browser, signal, steps, {
    observer: () => staying.page, leaving: leaving.page,
    complete: "정산금이 인출 가능액에 반영됐습니다. 남은 플레이어 화면에서 정산 내역을 촬영하세요."
  });
}

async function verifyWindowResize(page, expect) {
  const session = await page.context().newCDPSession(page);
  const { windowId, bounds: { width, height } } = await session.send("Browser.getWindowForTarget");
  const resize = (width, height) => session.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
  const viewport = () => page.evaluate(() => window.innerWidth);
  const feltWidth = async () => (await page.locator(".felt-surface").boundingBox())?.width ?? 0;
  try {
    await resize(1030, 780);
    await expect.poll(viewport).toBeGreaterThan(900);
    const wide = await feltWidth();
    await resize(650, 780);
    await expect.poll(viewport).toBeLessThan(700);
    await expect.poll(feltWidth).toBeLessThan(wide);
    console.log(`RECORDING VIEWPORT: ${wide} → ${await feltWidth()}px at smaller native window PASS`);
  } finally {
    await resize(width, height);
    await session.detach();
  }
}

async function serveRecording(browser, signal, steps, { observer, leaving, complete, replayAt, retakeAt }) {
  let index = 0;
  let busy = false;
  let failed = false;
  const current = () => {
    const view = leaving ? { cardShareDropout: true, leaving: !leaving.isClosed() } : {};
    if (failed) return { message: "촬영 장면을 준비하지 못했습니다. 시연을 다시 시작해 주세요." };
    if (busy) return { ...view, message: index === replayAt ? "복구 장면을 천천히 재생하고 있어요." : "장면을 준비하고 있어요…" };
    if (!steps[index]) return { ...view, message: complete };
    return { ...view, message: steps[index].message, next: steps[index].button, ...(index === retakeAt && { retake: true }) };
  };
  const server = createServer(async (req, res) => {
    const reply = (type, body, code = 200) => {
      res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(body);
    };
    const json = () => reply("application/json; charset=utf-8", JSON.stringify(current()));
    if (req.headers.host !== new URL(recordingOrigin).host) return reply("text/plain", "", 421);
    if (req.method === "GET" && req.url === "/") return reply("text/html; charset=utf-8", panel);
    if (req.method === "GET" && req.url === "/controls.js") return reply("text/javascript; charset=utf-8", controls);
    if (req.method === "GET" && req.url === "/status") return json();
    if (req.method !== "POST" || req.headers.origin !== recordingOrigin) return reply("text/plain", "", 403);
    if (req.url === "/table") {
      await observer().bringToFront().catch(() => {});
      return json();
    }
    if (req.url === "/leaving" && leaving) {
      if (!leaving.isClosed()) await leaving.bringToFront().catch(() => {});
      return json();
    }
    if (req.url !== "/advance" && req.url !== "/retake") return reply("text/plain", "", 404);
    if (busy || failed || !steps[index]) return json();
    if (req.url === "/retake") {
      if (index !== retakeAt) return json();
      index = 0;
    }
    busy = true;
    try {
      await steps[index].run();
      console.log(`촬영 준비 완료: ${steps[index].button}`);
      index++;
    } catch (error) {
      console.error(`촬영 장면 확인 실패: ${steps[index].button}`, error.message);
      failed = true;
    } finally { busy = false; }
    json();
  });
  server.listen(recordingPort, "127.0.0.1");
  await once(server, "listening");
  try {
    const control = await browser.newPage({ viewport: { width: 620, height: 520 } });
    await control.goto(recordingOrigin);
    console.log(`촬영 제어 준비 완료: ${recordingOrigin}/`);
    if (!signal.aborted) await once(signal, "abort");
  } finally { server.close(); }
}
