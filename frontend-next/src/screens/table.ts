// Screens D (game preparation), E (poker table) and F (result), driven by
// TableController. Every card, stack, bet and payout shown here comes from the
// re-verified chain state (snapshot.ledger / snapshot.view) or from this
// browser's own decryption of its hole cards. Nothing is invented: before the
// first verified read the felt stays empty.
import { formatEther } from "viem";
import { NONE, PHASE, STATUS, has, type MatchView } from "../chain/matchView";
import { boardPositions, holePositions } from "../crypto/positions";
import type { BetOptions } from "../game/duty";
import type { TableController, TableSnapshot, TableState, TaskState } from "../app/tableController";
import { demoDealTiming, demoEnrollmentTime } from "../app/dealTiming";
import type { GasSettlement } from "../channel/gasSettlement";
import { ABORT_REASON, CANCEL_REASON, eth, parseEthAmount, same, shortAddress, timeoutLabel } from "../app/helpers";
import { formatRoute } from "../app/route";
import { STAGE_LABEL } from "../ui/proofFlow";
import { STAGES } from "../prover/messages";
import { backCard, cardShort, faceCard, slotCard } from "../ui/cards";
import { button, h, replaceScreen, spinner } from "../ui/h";
import { tableMotion } from "./tableMotion";
import { tableEquity } from "./tableEquity";
import { actionLabel, playerActions, seatName, type PlayerAction } from "./tableHistory";
import { handPayout, handResult, resultCards, resultHeading } from "./tableResult";
import { recoveryNote } from "./tableRecovery";

const STREETS = ["프리플롭", "플롭", "턴", "리버", "쇼다운"];
const turnOf = (s: TableState) => s.snapshot && `${s.me}:${s.snapshot.view.handId}:${s.snapshot.view.seq}`;
const SETTLEMENT_PENDING = "지급액을 정산하고 있어요.";

export interface TableScreenOptions {
  /** Wallet controls shown when no wallet is connected (participant route). */
  walletPrompt?: () => HTMLElement | null;
  onLeave?: () => void;
  table?: `0x${string}`;
}

export function mountTableScreen(root: HTMLElement, ctl: TableController, chainId: number, screenOptions: TableScreenOptions = {}): () => void {
  const amount = h("input", { id: "bet-amount", class: "bet-input", inputmode: "decimal", autocomplete: "off", "aria-label": "베팅 금액 (ETH)" });
  const slider = h("input", { id: "bet-slider", type: "range", min: "0", max: "1000", step: "1", "aria-labelledby": "bet-label" });
  let sliderRange: { min: bigint; max: bigint } | undefined;
  let lastTurnKey = "";
  let actionMsg: { text: string; tone: string } | undefined;
  let showDetails = false;
  let observedHand = false;
  let observedResult = false;
  let measuredDeal = false;
  const measureDeal = chainId === 421614 && demoDealTiming();
  const choreograph = tableMotion();
  const equity = tableEquity(() => render());
  const content = h("div", { class: "table-content" });
  const announcer = h("p", { class: "sr-only", role: "status", "aria-live": "polite", "aria-atomic": "true" });
  root.replaceChildren(content, announcer);

  // Live feedback while dragging: track fill, the raise button's amount and the
  // matching preset chip are patched in place (no full re-render mid-drag).
  const paint = () => {
    slider.style.setProperty("--fill", `${Number(slider.value) / 10}%`);
    const v = parseEthAmount(amount.value);
    const go = root.querySelector<HTMLElement>("[data-action=raise] .go-amount, [data-action=bet] .go-amount");
    const readout = root.querySelector<HTMLElement>(".raise-readout");
    const amountText = v === undefined ? "—" : `${eth(v)} ETH`;
    if (go) go.textContent = amountText;
    if (readout) readout.textContent = amountText;
    root.querySelectorAll<HTMLElement>(".presets [data-wei]").forEach((chip) => {
      chip.classList.toggle("on", v !== undefined && chip.dataset.wei === v.toString());
    });
  };
  const syncSlider = () => {
    if (!sliderRange) return;
    const v = parseEthAmount(amount.value);
    if (v === undefined) return paint();
    const span = sliderRange.max - sliderRange.min;
    const clamped = v < sliderRange.min ? sliderRange.min : v > sliderRange.max ? sliderRange.max : v;
    slider.value = span === 0n ? "1000" : String(Number(((clamped - sliderRange.min) * 1000n) / span));
    paint();
  };
  slider.addEventListener("input", () => {
    if (!sliderRange) return;
    const span = sliderRange.max - sliderRange.min;
    const t = BigInt(slider.value);
    // Snap to a round step (power of ten, 2–20 steps across the range) so dragging lands on
    // readable amounts; the two ends stay exactly at the legal min and max.
    let v = t === 0n ? sliderRange.min : t === 1000n ? sliderRange.max : sliderRange.min + (span * t) / 1000n;
    if (t > 0n && t < 1000n) {
      let step = 1n;
      while (step * 20n <= span) step *= 10n;
      v = ((v + step / 2n) / step) * step;
      if (v < sliderRange.min) v = sliderRange.min;
      if (v > sliderRange.max) v = sliderRange.max;
    }
    amount.value = formatEther(v);
    paint();
  });
  amount.addEventListener("input", syncSlider);

  const act = async (turn: string | undefined, kind: number, value: bigint = 0n) => {
    if (turn !== turnOf(ctl.state)) return;
    actionMsg = undefined;
    const r = await ctl.act(kind, value);
    if (turn === turnOf(ctl.state) && !r.ok && r.reason) actionMsg = { text: r.reason, tone: "warn" };
    render();
  };

  // Hold poll re-renders while the bet slider's thumb is held (see home.ts).
  let dragging = false;
  let deferred = false;
  slider.addEventListener("pointerdown", () => { dragging = true; });
  const release = () => {
    if (!dragging) return;
    dragging = false;
    if (deferred) { deferred = false; render(); }
  };
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);

  const render = () => {
    const s = ctl.state;
    if (s.recovery) {
      dragging = deferred = false;
      lastTurnKey = "";
      const snap = s.recovery.snapshot;
      const previous = s.snapshot?.view;
      const sameDeck = snap && previous && snap.view.handId === previous.handId &&
        snap.view.deckRoot === previous.deckRoot && snap.view.phase >= PHASE.HoleShares;
      const display = { ...s, snapshot: snap, ownCards: sameDeck ? s.ownCards : new Map<number, number>(), task: undefined };
      const actions = snap ? playerActions(snap) : [];
      const last = actions.at(-1);
      const verifyLink = formatRoute({ kind: "verify", chainId: chainId as 31337, table: screenOptions.table, matchId: s.matchId });
      const tree = h("div", { class: "game" }, h("div", { class: "game-room" },
        gameBar(display, verifyLink, () => {}, false),
        h("div", { class: "stage recovery-stage" },
          felt(display, ctl, chainId, verifyLink, actions, undefined, undefined, recoveryNote(s.recovery, last)))
      ));
      choreograph(tree, `${s.matchId}:${s.me}:replay:${s.recovery.revision ?? "live"}:${snap?.view.handId}`, `${snap?.view.seq}`);
      replaceScreen(content, tree);
      announcer.textContent = "";
      return;
    }
    const focused = document.activeElement === amount;
    const snap = s.snapshot;
    const options = snap && secondsLeft(snap) > 0 ? ctl.betOptions() : undefined;
    const range = options?.bet ?? options?.raise;
    const turn = turnOf(s);
    const turnKey = (options && !snap?.ledger.problems.length ? turn : undefined) ?? "";
    if (dragging && turnKey && turnKey === lastTurnKey) { deferred = true; return; }
    dragging = deferred = false;
    // A new betting turn resets the amount to the minimum legal target.
    if (turnKey !== lastTurnKey) {
      lastTurnKey = turnKey;
      sliderRange = range;
      if (range) {
        amount.value = formatEther(range.min);
        syncSlider();
      }
      actionMsg = undefined;
    }
    const actions = snap ? playerActions(snap) : [];
    const pending = ctl.pendingBet();
    const cue = snap && roundCue(snap, pending, actions.at(-1));
    const summary = snap && (snap.view.status >= STATUS.Settled || snap.view.phase === PHASE.HandDone)
      ? handResult(snap) : undefined;
    const headline = summary && snap ? resultHeading(snap, summary) : undefined;
    if (snap?.view.status === STATUS.Active && (snap.view.phase === PHASE.Bet || snap.view.phase === PHASE.Showdown)) observedHand = true;
    const verifyLink = formatRoute({ kind: "verify", chainId: chainId as 31337, table: screenOptions.table, matchId: s.matchId });
    const tree = h(
        "div",
        { class: `game${s.readOnly ? " readonly" : ""}` },
        h("div", { class: "game-room" },
          gameBar(s, verifyLink, () => {
            showDetails = !showDetails;
            render();
            if (showDetails) root.querySelector<HTMLElement>("#game-details")?.focus();
          }, showDetails),
          cue,
          h("div", { class: "stage" }, felt(s, ctl, chainId, verifyLink, actions, pending, summary)),
          s.readOnly ? null : dock(s, ctl, options, amount, slider, (kind, value) => act(turn, kind, value), actionMsg,
            range, options?.bet !== undefined, walletPromptFor(s, screenOptions), pending),
          equity.render(s),
          showDetails ? detailsPanel(s, verifyLink) : null
        )
      );
    choreograph(tree, `${s.matchId}:${s.me}:${snap?.view.handId}`, `${snap?.view.seq}`);
    replaceScreen(content, tree);
    const seat = snap?.duty.seat;
    if (measureDeal && !measuredDeal && !s.readOnly && seat !== undefined && !document.hidden &&
        snap?.view.status === STATUS.Active && content.querySelectorAll(".seat.me .seat-cards .face").length === 2) {
      measuredDeal = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!content.isConnected || document.hidden || content.querySelectorAll(".seat.me .seat-cards .face").length !== 2) {
          measuredDeal = false;
          return;
        }
        const joinedAt = s.me && screenOptions.table ? demoEnrollmentTime(screenOptions.table, s.me) : undefined;
        void fetch("/v1/demo/first-card-timing", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ matchId: s.matchId, seat, at: Date.now(), joinedAt }), keepalive: true }).catch(() => { measuredDeal = false; });
      }));
    }
    if (!s.readOnly && observedHand && !observedResult && summary?.winners && !document.hidden) {
      observedResult = true;
      requestAnimationFrame(() => void ctl.recordResultSeen(Date.now()));
    }
    const settling = snap?.view.status === STATUS.Active && summary?.winners ? SETTLEMENT_PENDING : undefined;
    const announcement = headline ? [headline.title, headline.line, settling].filter(Boolean).join(". ")
      : [...(cue?.children ?? [])].map((node) => node.textContent).join(". ");
    if (announcement !== announcer.textContent) announcer.textContent = announcement;
    if (focused && amount.isConnected) amount.focus({ preventScroll: true });
    syncSlider();
    tick();
  };

  // Countdown between refreshes (chain time + local elapsed); text only.
  const tick = () => {
    const snap = ctl.state.snapshot;
    if (snap && secondsLeft(snap) <= 0 && content.querySelector(".dock.my-turn")) {
      render();
      return;
    }
    root.querySelectorAll<HTMLElement>("[data-deadline]").forEach((node) => {
      if (!snap) return;
      const left = secondsLeft(snap);
      node.textContent = left > 0 ? clock(left) : "시간 초과";
      node.dataset.tone = left <= 10 ? "warn" : "";
    });
  };
  const timer = setInterval(tick, 1000);
  const unsub = ctl.subscribe(render);
  render();
  return () => {
    clearInterval(timer);
    equity.stop();
    unsub();
    window.removeEventListener("pointerup", release);
    window.removeEventListener("pointercancel", release);
  };
}

function walletPromptFor(s: TableState, opts: TableScreenOptions): HTMLElement | null {
  if (s.readOnly || s.me) return null;
  return opts.walletPrompt?.() ?? null;
}

export function secondsLeft(snap: TableSnapshot): number {
  const elapsed = Math.floor((Date.now() - snap.readAt) / 1000);
  return Number(snap.view.deadline - snap.chainNow) - elapsed;
}

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// ---- header bar ---------------------------------------------------------------

function streetIndex(view: MatchView): number {
  if (view.status !== STATUS.Active) return view.status === STATUS.Settled ? 4 : -1;
  if (view.phase === PHASE.Showdown || view.phase === PHASE.HandDone) return 4;
  if (view.phase <= PHASE.HoleShares) return -1;
  return view.street === NONE ? 0 : view.street;
}

function gameBar(s: TableState, verifyLink: string, toggle: () => void, open: boolean): HTMLElement {
  const snap = s.snapshot;
  const idx = snap ? streetIndex(snap.view) : -1;
  const verify = s.verify;
  const details = button(open ? "상세 닫기" : "게임 정보", { variant: "quiet", action: "details", onClick: toggle, disabled: !!s.recovery });
  details.setAttribute("aria-expanded", String(open));
  details.setAttribute("aria-controls", "game-details");
  return h("header", { class: "game-bar" },
    h("a", { class: "back", href: "#/" }, "로비"),
    h("h1", null, snap?.view.seatCount ? `${snap.view.seatCount}인 텍사스 홀덤` : "텍사스 홀덤"),
    details,
    idx >= 0 && snap?.view.status === STATUS.Active && snap.view.phase !== PHASE.HandDone
      ? h("ol", { class: "streets", "aria-label": "진행 단계" },
          STREETS.map((name, i) => h("li", { class: i < idx ? "past" : i === idx ? "now" : "", "aria-current": i === idx ? "step" : undefined }, name))
        )
      : null,
    !s.recovery && (verify.status === "failed" || verify.status === "retrieval") ? h("a", {
      class: "verify-warning",
      href: verifyLink,
      title: verify.text
    }, verify.status === "failed" ? "공개 기록 검증 문제" : "공개 기록을 다시 확인하는 중") : null
  );
}

// ---- the felt -------------------------------------------------------------------

type BetProgress = ReturnType<TableController["pendingBet"]>;

function roundCue(snap: TableSnapshot, pending: BetProgress, last: PlayerAction | undefined): HTMLElement | null {
  const { view, duty, ledger } = snap;
  if (view.status !== STATUS.Active || view.phase < PHASE.Bet || view.phase === PHASE.HandDone || ledger.problems.length) return null;
  const expired = secondsLeft(snap) <= 0;
  const ownTurn = view.phase === PHASE.Bet && view.actorSeat === duty.seat && !pending && !expired;
  let title: string;
  let detail: string | undefined;
  if (view.phase === PHASE.Bet && view.actorSeat !== NONE) {
    const mine = view.actorSeat === duty.seat;
    title = pending ? `${pending.label} 확인 중` : expired ? "베팅 시간 종료" : mine ? "내 차례" : `${seatName(view.actorSeat, duty.seat)} 차례`;
    detail = pending?.stage === "recorded" ? "기록 완료 · 다음 차례 불러오는 중"
      : last ? `${seatName(last.seat, duty.seat)} · ${actionLabel(last)}`
      : view.street === 0 ? "홀카드 배분 완료" : "공용 카드 공개 완료";
  } else if (view.phase === PHASE.BoardShares) {
    title = `${STREETS[view.street]} 공개 중`;
    detail = last && `${seatName(last.seat, duty.seat)} · ${actionLabel(last)}`;
  } else if (view.phase === PHASE.Showdown) {
    const contenders = view.seats.filter((_, seat) => !has(view.foldedMask, seat)).length;
    const revealed = view.seats.filter((_, seat) => !has(view.foldedMask | view.pendingMask, seat)).length;
    title = "쇼다운";
    detail = `홀카드 공개 ${revealed}/${contenders}명`;
  } else return null;
  return h("div", { class: "round-cue", "data-kind": ownTurn ? "mine" : view.phase === PHASE.Showdown ? "showdown" : "progress",
    "data-motion": `${view.seq}:${title}:${detail ?? ""}` },
    h("strong", null, title), detail ? h("span", null, detail) : null);
}

/** Seats rotated so `me` sits at the bottom; positions are classes p{n}-{slot}. */
function slotOf(seat: number, mySeat: number | undefined, n: number): number {
  const base = mySeat ?? 0;
  return (seat - base + n) % n;
}

function felt(s: TableState, ctl: TableController, chainId: number, verifyLink: string, actions: PlayerAction[], pending: BetProgress,
  summary?: ReturnType<typeof handResult>, recovering?: HTMLElement): HTMLElement {
  const snap = s.snapshot;
  if (recovering && (!snap || snap.view.status === STATUS.None)) {
    return h("div", { class: "felt recovery-empty" },
      h("div", { class: "felt-surface" }, h("div", { class: "rail", "aria-hidden": "true" }),
        h("div", { class: "recovery-center" }, recovering)));
  }
  if (!snap) {
    return h(
      "div",
      { class: "felt empty" },
      h("div", { class: "felt-center" }, spinner(), h("p", null, s.verify.status === "pending" ? "테이블을 불러오고 있습니다." : s.verify.text))
    );
  }
  const { view, ledger, duty, betting } = snap;
  if (view.status === STATUS.None) {
    return h("div", { class: "felt empty" }, h("div", { class: "felt-center" }, h("p", null, "이 게임을 찾을 수 없습니다.")));
  }
  const n = view.seatCount;
  const mySeat = duty.seat;
  const bottomSeat = mySeat ?? 0;
  const prep = view.status === STATUS.Funding || (view.status === STATUS.Active && view.phase <= PHASE.HoleShares);
  if (summary) {
    return h("div", { class: "result-stage" }, resultPanel(s, ctl, snap, chainId, verifyLink, summary));
  }
  const showdownForfeits = view.status === STATUS.Active && view.phase === PHASE.Showdown ? ledger.showdownForfeits : 0;
  const dealt = view.status === STATUS.Active &&
    (view.phase > PHASE.HoleShares || (view.phase === PHASE.HoleShares && ledger.shuffles === n));
  const shownActions = new Map<number, PlayerAction>();
  const shownStreet = view.phase === PHASE.BoardShares ? view.street - 1 : view.street;
  for (const action of actions) if (action.street === shownStreet) shownActions.set(action.seat, action);

  const board = [...boardPositions(n, 1), ...boardPositions(n, 2), ...boardPositions(n, 3)];
  const boardCards = board.map((i) => {
    const c = ledger.openings.get(i);
    return at(c === undefined ? slotCard("md") : faceCard(c, "md"), i);
  });
  const streetBets = betting?.paid;

  const seats = view.seats.map((address, seat) => {
    const slot = slotOf(seat, mySeat, n);
    const me = seat === mySeat;
    const folded = has(view.foldedMask, seat);
    const allIn = !folded && view.stacks[seat] === 0n && view.status === STATUS.Active && view.phase >= PHASE.Bet && view.committed[seat] > 0n;
    const turn = view.status === STATUS.Active && view.phase === PHASE.Bet && view.actorSeat === seat && !(me && pending) && secondsLeft(snap) > 0;
    const action = shownActions.get(seat);
    const [a, b] = holePositions(n, seat);
    const opened = [a, b].map((i) => ledger.openings.get(i) ?? (me ? s.ownCards.get(i) : undefined));
    const cards = opened.map((c, k) => {
      const pos = k === 0 ? a : b;
      return c !== undefined
        ? at(faceCard(c, me ? "lg" : "sm", { dim: folded }), pos)
        : dealt && (me || !folded)
          ? at(backCard(me ? "lg" : "sm", me ? "내 카드를 여는 중" : "상대의 비공개 카드"), pos)
          : null;
    });
    const tags: string[] = [];
    if (folded && action?.kind !== 4) tags.push("폴드");
    if (allIn && !action) tags.push("올인");
    if (has(showdownForfeits, seat)) tags.push("공개 검증 실패");
    const publicHoles = view.phase === PHASE.Showdown && ledger.openings.has(a) && ledger.openings.has(b);
    if (prep) {
      const ready = view.status === STATUS.Funding ? has(view.fundedMask, seat)
        : view.phase === PHASE.Shuffle ? seat < ledger.shuffles : !has(view.pendingMask, seat);
      tags.push(ready ? "완료" : "대기");
    }
    const name = seatName(seat, mySeat);
    const bet = streetBets ? streetBets[seat] : 0n;
    return h(
      "div",
      {
        class: `seat p${n}-${slot}${me ? " me" : ""}${turn ? " turn" : ""}${folded ? " folded" : ""}`,
        "data-seat": String(seat),
        "aria-label": `${name}, 스택 ${formatEther(view.stacks[seat])} ETH${folded ? ", 폴드" : ""}${turn ? ", 차례" : ""}`
      },
      h("div", { class: "seat-cards" }, cards),
      h(
        "div",
        { class: "plate" },
        h("strong", { class: "who", title: address }, name),
        prep ? null : h("span", { class: "stack", title: `${formatEther(view.stacks[seat])} ETH` }, eth(view.stacks[seat])),
        turn ? h("span", { class: "seat-turn" }, "차례") : null,
        seat === 0 ? h("span", { class: "dealer", title: "딜러 버튼", "aria-label": "딜러" }, "D") : null
      ),
      tags.length || action || publicHoles ? h("div", { class: "tags" },
        tags.map((t) => h("span", { class: "tag" }, t)),
        publicHoles ? h("span", { class: "tag action-pill", "data-kind": "reveal", "data-motion": `reveal:${seat}` }, "공개 완료")
          : action ? h("span", { class: "tag action-pill", "data-kind": String(action.kind), "data-motion": `${action.tx}:${action.logIndex}` },
          allIn ? `올인 · ${actionLabel(action)}` : actionLabel(action)) : null) : null,
      bet > 0n && bet !== action?.amount ? h("div", { class: `bet b${n}-${slot}`, title: `이번 라운드 누적 ${formatEther(bet)} ETH` },
        h("span", { class: "coin", "aria-hidden": "true" }), eth(bet)) : null
    );
  });

  const centre = prep
    ? prepPanel(s, snap)
    : h(
          "div",
          { class: "felt-center" },
          h("p", { class: "pot" }, h("span", null, "팟"), h("strong", null, eth(view.pot)), h("span", null, "ETH")),
          h("div", { class: "board", "aria-label": "공용 카드" }, boardCards)
        );

  return h(
    "div",
    { class: `felt n${n}${prep ? " prep" : ""}${dealt ? " dealt" : ""}${view.phase === PHASE.Showdown ? " showdown" : ""}` },
    h("div", { class: "felt-surface" },
      h("div", { class: "rail", "aria-hidden": "true" }),
      recovering ? h("div", { class: "recovery-center" }, recovering, centre) : centre,
      seats.filter((_, seat) => seat !== bottomSeat)),
    seats[bottomSeat]
  );
}

/** Tags a card element with its deck position so choreography can key on it. */
function at(card: HTMLElement, pos: number): HTMLElement {
  card.dataset.pos = String(pos);
  return card;
}

// ---- D. preparation ---------------------------------------------------------------

function prepPanel(s: TableState, snap: TableSnapshot): HTMLElement {
  const { view, ledger } = snap;
  const total = view.seatCount;
  const funding = view.status === STATUS.Funding;
  const steps = ["예치", "게임 키 등록", ledger.keyedShuffle ? "셔플 증명" : "카드 셔플", "카드 배분"];
  const current = funding ? 0 : view.phase === PHASE.KeyReg ? 1 : view.phase === PHASE.Shuffle ? 2 : 3;
  const done = current === 2 ? ledger.shuffles : view.seats.filter((_, seat) =>
    funding ? has(view.fundedMask, seat) : !has(view.pendingMask, seat)
  ).length;
  return h("div", { class: "felt-center prep-panel", role: "status", "aria-live": "polite" },
    current === 2 ? h("div", { class: "deck-fan", "aria-hidden": "true" },
      h("span", { class: "deck-card" }, "♠"), h("span", { class: "deck-card" }, "♥"), h("span", { class: "deck-card" }, "♣")) : null,
    h("h2", null, snap.waitingForSafeFunding ? "세션 담보 확인 중" : steps[current]),
    snap.waitingForSafeFunding ? h("p", null, "셔플이 끝났습니다. 담보가 확인되면 개인 카드를 배분합니다.")
      : h("p", null, `${done}/${total}명 완료`, funding ? ` · 1인당 ${formatEther(view.stakeWei)} ETH` : ""),
    s.task && s.task.phase !== "done" ? taskLine(s.task, s) : null
  );
}

function taskLine(task: TaskState, s: TableState): HTMLElement {
  const proving = task.phase === "proving";
  const stage = proving ? STAGES.find((st) => s.flow.stages[st] === "active") : undefined;
  const text =
    task.phase === "proving"
      ? `${task.label}: 증명을 만드는 중${stage ? ` (${STAGE_LABEL[stage]})` : ""}`
      : task.phase === "preparing"
        ? `${task.label}: 준비하는 중`
        : task.phase === "wallet"
          ? `지갑에서 '${task.label}' 거래를 승인해 주세요`
          : task.phase === "confirming"
            ? `${task.label}: 블록에 기록하는 중`
            : task.phase === "done"
              ? task.text ?? `${task.label} 완료`
              : `${task.label}: ${task.text ?? "실패했습니다"}`;
  return h(
    "p",
    { class: `task task-${task.phase}`, "data-tone": task.phase === "failed" ? task.tone ?? "error" : task.phase === "wallet" ? "warn" : "" },
    task.phase === "done" || task.phase === "failed" ? null : spinner(),
    text
  );
}

// ---- F. result -------------------------------------------------------------------

function gasSettlementPanel(settlement: GasSettlement | undefined, sharedBudget: boolean): HTMLElement | null {
  if (!settlement || settlement.status === "none") return null;
  const status = settlement.status === "pending" ? "온체인에서 가스비 환급을 기다리고 있어요."
    : settlement.status === "unavailable" ? "온체인 가스비 기록을 다시 확인하고 있어요." : "온체인 가스비 기록을 확인하고 있어요.";
  return h("section", { class: "gas-settlement", "aria-labelledby": "gas-settlement-title" },
    h("h3", { id: "gas-settlement-title" }, sharedBudget ? "세션 가스비 정산" : "가스비 정산"),
    settlement.status === "settled"
      ? h("dl", { class: "gas-settlement-values" },
        h("div", null, h("dt", null, "내 가스비 부담액"), h("dd", { "data-gas-cost": "" }, `${formatEther(settlement.costWei)} ETH`)),
        h("div", null, h("dt", null, "돌려받은 가스비"), h("dd", { "data-gas-refund": "" }, `${formatEther(settlement.refundWei)} ETH`)))
      : h("p", { role: "status" }, status));
}

function resultPanel(s: TableState, ctl: TableController, snap: TableSnapshot, chainId: number, verifyLink: string, outcome: ReturnType<typeof handResult>): HTMLElement {
  const { view, ledger } = snap;
  const { rows, winners, unallocated } = outcome;
  const mySeat = snap.duty.seat;
  const pending = Boolean(snap.closeAvailableAt);
  const settled = view.status >= STATUS.Settled && ledger.problems.length === 0;
  const headline = resultHeading(snap, outcome);

  const reason =
    ledger.aborted !== undefined
      ? `사유: ${ABORT_REASON[ledger.aborted.reason] ?? ledger.aborted.reason}. 위반 참가자: ${ledger.aborted.violators
          .map((v) => {
            const i = view.seats.findIndex((x) => same(x, v));
            return i === mySeat ? "나" : i >= 0 ? `플레이어 ${i + 1}` : shortAddress(v);
          })
          .join(", ")}`
      : ledger.cancelled !== undefined
        ? `사유: ${CANCEL_REASON[ledger.cancelled] ?? ledger.cancelled}. 예치금은 모두 돌려받을 수 있습니다.`
        : undefined;

  const credits = snap.credits;
  return h(
    "div",
    { class: "result", role: "region", "aria-labelledby": "result-title" },
    h("div", { class: "result-hero", "data-tone": headline.tone, "data-motion": `${headline.tone}:${headline.title}` },
      h("div", { class: "result-badge", "aria-hidden": "true" },
        headline.tone === "pending" ? spinner() : headline.tone === "win" ? "✦" : "♠"),
      h("h2", { id: "result-title" }, headline.title),
      headline.line ? h("p", { class: "result-lede" }, headline.line) : null),
    view.status === STATUS.Active && winners ? h("p", { class: "muted result-settlement-status" }, SETTLEMENT_PENDING) : null,
    reason ? h("p", { class: "muted" }, reason) : null,
    settled && mySeat !== undefined ? handPayout(rows[mySeat], pending) : null,
    resultCards(snap, outcome),
    settled && mySeat !== undefined ? gasSettlementPanel(s.gasSettlement,
      !!(snap.series && (snap.series.root !== s.matchId || snap.series.current !== s.matchId || snap.nextHand))) : null,
    snap.closeAvailableAt ? h("p", { class: "msg", "data-tone": "warn" }, snap.series
      ? "정산금은 확인이 끝나면 로비에서 받을 수 있습니다."
      : "서명된 쇼다운 증거를 제출할 수 있는 시간입니다. 이 게임의 지급액은 분쟁 기한 뒤 확정할 수 있습니다.") : null,
    !s.readOnly && mySeat !== undefined && snap.nextHand?.ready && snap.series && (chainId === 31337 || chainId === 421614)
      ? h("a", { class: "btn btn-primary", href: formatRoute({ kind: "match", chainId, matchId: snap.series.current }) }, "다음 핸드로 이동")
      : !s.readOnly && mySeat !== undefined && snap.nextHand?.requested
        ? h("p", { class: "muted" }, "세 플레이어의 다음 핸드 동의를 확인하는 중입니다.")
        : !s.readOnly && mySeat !== undefined && snap.nextHand?.eligible && snap.chainNow < (snap.closeAvailableAt ?? 0n)
          ? button("다음 핸드 참가", { action: "next-hand", onClick: () => void ctl.requestNext() })
          : null,
    !s.readOnly && !snap.series && s.me && s.snapshot?.closeAvailableAt && s.snapshot.chainNow >= s.snapshot.closeAvailableAt
      ? button("정산 확정", { action: "finalize-close", disabled: s.busy, onClick: () => void ctl.finalizeClose() }) : null,
    !s.readOnly && s.snapshot?.canRecoverShowdown
      ? button("공동 서명으로 쇼다운 복구", { action: "recover-showdown", disabled: s.busy, onClick: () => void ctl.recoverShowdown() }) : null,
    s.readOnly || snap.series
      ? null
      : credits > 0n
        ? h(
            "div",
            { class: "withdraw" },
            h("p", null, h("span", null, "지갑 전체 인출 가능액"), h("strong", null, `${formatEther(credits)} ETH`)),
            button(s.task?.kind === "withdraw" && s.busy ? "인출하는 중" : "내 지갑으로 인출", {
              variant: "primary",
              action: "withdraw",
              disabled: s.busy,
              onClick: () => void ctl.withdraw()
            })
          )
        : view.status >= STATUS.Settled && mySeat !== undefined && !s.snapshot?.closeAvailableAt
          ? h("p", { class: "msg", "data-tone": "ok" }, "지금 인출할 금액이 없습니다.")
          : null,
    (s.task?.kind === "withdraw" || s.task?.label === "다음 핸드") && s.task.phase !== "done" ? taskLine(s.task, s) : null,
    h("details", { class: "disclosure result-details", "data-disclosure": "payouts" },
      h("summary", null, "정산 내역"),
      s.resultElapsedMs !== undefined ? h("p", { class: "muted", "data-result-latency-ms": s.resultElapsedMs },
        `마지막 베팅 블록부터 결과 표시까지 약 ${(s.resultElapsedMs / 1000).toFixed(1)}초`) : null,
      h(
        "table",
        { class: `payouts${rows.some((r) => r.cards) ? "" : " no-cards"}` },
        h("thead", null, h("tr", null, h("th", null, "참가자"), h("th", { class: "c-cards" }, "카드"), h("th", { class: "c-cards" }, "족보"), h("th", { class: "num" }, "받는 금액"), h("th", { class: "num" }, "손익"))),
        h(
          "tbody",
          null,
          rows.map((r) =>
            h(
              "tr",
              { class: `${winners?.main.includes(r.seat) || winners?.side.has(r.seat) ? "win" : ""}${r.seat === mySeat ? " me" : ""}` },
              h("td", null, seatName(r.seat, mySeat)),
              h("td", { class: "cards-cell c-cards" }, r.cards ? r.cards.map(cardShort).join(" ") : r.folded ? "폴드" : "비공개"),
              h("td", { class: "c-cards" }, r.hand?.name ?? "—"),
              h("td", { class: "num" }, settled ? `${eth(r.payout)} ETH` : "—"),
              h("td", { class: `num ${r.net > 0n ? "pos" : r.net < 0n ? "neg" : ""}` }, settled ? `${r.net > 0n ? "+" : ""}${eth(r.net)}` : "—")
            )
          )
        )
      ),
      h("p", { class: "muted small" }, winners ? `팟 ${eth(winners.pot)} ETH · 참가자별 예치금 ${formatEther(view.stakeWei)} ETH`
        : `참가자별 예치금 ${formatEther(view.stakeWei)} ETH`),
      unallocated > 0n ? h("p", { class: "muted small" }, `받을 사람이 없는 ${eth(unallocated)} ETH는 출금할 수 없는 계정에 보존됩니다.`) : null,
      s.keyNote ? h("p", { class: "muted small" }, s.keyNote) : null,
    ),
    h(
      "div",
      { class: "row" },
      view.status === STATUS.Settled && chainId === 31337 && s.me && mySeat !== undefined ? h("a", { class: "btn btn-secondary",
        href: "http://127.0.0.1:9191/save?match=" + s.matchId + "&table=" + verifyLink.split("/").at(-2) + "&wallet=" + s.me }, "내 경기 저장") : null,
      h("a", { class: "btn btn-secondary", href: verifyLink }, "공개 검증 보기"),
      h("a", { class: "btn btn-quiet", href: "#/" }, "로비로")
    )
  );
}

// ---- dock (actions and progress) ----------------------------------------------------

function dock(
  s: TableState,
  ctl: TableController,
  options: BetOptions | undefined,
  amount: HTMLInputElement,
  slider: HTMLInputElement,
  act: (kind: number, value?: bigint) => Promise<void>,
  actionMsg: { text: string; tone: string } | undefined,
  range: { min: bigint; max: bigint } | undefined,
  isBet: boolean,
  walletPrompt: HTMLElement | null,
  pending: BetProgress
): HTMLElement {
  const snap = s.snapshot;
  if (walletPrompt) return h("footer", { class: "dock" }, walletPrompt);
  if (!snap) return h("footer", { class: "dock empty", "aria-hidden": "true" });
  const { view, duty } = snap;
  const blocked = snap.ledger.problems.length > 0;
  const status: (HTMLElement | null)[] = [];

  if (duty.seat === undefined && view.status !== STATUS.None) {
    status.push(h("p", { class: "dock-status" }, "이 지갑은 이 게임의 참가자가 아닙니다. 관전 화면입니다."));
  }
  if (s.autopilot.lock === "other-tab") status.push(h("p", { class: "dock-status", "data-tone": "warn" }, "다른 탭에서 이 게임을 자동 진행하고 있습니다. 이 탭에서는 베팅만 할 수 있습니다."));
  if (s.autopilot.stoppedReason) status.push(h("p", { class: "dock-status", "data-tone": "error" }, `자동 진행을 멈췄습니다. ${s.autopilot.stoppedReason}`));
  if (blocked) status.push(h("p", { class: "dock-status", "data-tone": "error" }, "공개 기록 검증에 문제가 있어 제출을 멈췄습니다. 상단의 검증 상태를 확인하세요."));
  if (view.status === STATUS.Funding || (view.status === STATUS.Active && view.phase <= PHASE.HoleShares)) {
    status.push(h("p", { class: "dock-status" }, "게임이 끝날 때까지 이 탭을 열어 두세요."));
  }
  if (duty.mustStay) status.push(h("p", { class: "dock-status" }, "폴드했습니다. 남은 공용 카드 공개를 위해 게임이 끝날 때까지 이 창을 열어 두세요."));
  if (snap.canRecoverShowdown && !s.recoveryTracked) status.push(
    button("공동 서명으로 쇼다운 복구", { action: "recover-showdown", disabled: s.busy, onClick: () => void ctl.recoverShowdown() })
  );
  if (s.stalled) {
    status.push(
      h(
        "div",
        { class: "dock-status row", "data-tone": "warn" },
        h("span", null, "자동 진행이 멈췄습니다."),
        button("다시 시도", { variant: "primary", action: "retry", disabled: s.busy, onClick: () => void ctl.retry() }),
        s.stalled === "reveal" && !s.recoveryTracked ? button("지갑으로 직접 공개", { action: "reveal-direct", disabled: s.busy,
          onClick: () => void ctl.revealDirect() }) : null
      )
    );
  }
  if (s.task && s.task.kind !== "withdraw" && s.task.phase !== "done" &&
      !(view.status === STATUS.Funding || (view.status === STATUS.Active && view.phase <= PHASE.HoleShares))) {
    status.push(taskLine(s.task, s));
  }

  const myTurn = duty.duty.kind === "bet" && options !== undefined && !blocked;
  let controls: HTMLElement | null = null;
  if (myTurn && options) {
    const presets: [string, bigint][] = [];
    if (range) {
      const pot = view.pot;
      const clamp = (v: bigint) => (v < range.min ? range.min : v > range.max ? range.max : v);
      presets.push(["최소", range.min], ["½ 팟", clamp(options.target + pot / 2n)], ["팟", clamp(options.target + pot)], ["올인", range.max]);
    }
    const raiseKind = isBet ? 1 : 3;
    controls = h(
      "div",
      { class: "actions", role: "group", "aria-label": "베팅" },
      h("div", { class: "turn-line" }, h("span", null, "남은 시간"), h("span", { "data-deadline": "1" }, "")),
      h(
        "div",
        { class: `action-row${range ? " three" : ""}` },
        button("폴드", { variant: "danger", action: "fold", disabled: s.busy, onClick: () => void act(4) }),
        options.check
          ? button("체크", { action: "check", disabled: s.busy, onClick: () => void act(0) })
          : button(`콜 ${eth(options.call ?? 0n)} ETH`, { action: "call", disabled: s.busy || options.call === undefined, onClick: () => void act(2) }),
        range
          ? (() => {
              const go = button("", {
                variant: "primary",
                action: isBet ? "bet" : "raise",
                disabled: s.busy,
                onClick: () => {
                  const v = parseEthAmount(amount.value);
                  if (v === undefined) return;
                  void act(raiseKind, v);
                }
              });
              go.classList.add("go");
              go.append(h("span", null, isBet ? "벳" : "레이즈"), h("span", { class: "go-amount" }, ""));
              return go;
            })()
          : null
      ),
      range ? h("details", { class: "raise-foldout disclosure", "data-disclosure": "bet-sizing" },
        h("summary", null, "베팅 금액 조절", h("span", { class: "raise-readout" }, "")),
        h(
          "div",
          { class: "raise" },
          h("div", { class: "raise-head" },
            h("label", { class: "field-mini", for: "bet-amount", id: "bet-label" }, isBet ? "벳 금액" : "레이즈 총액"),
            h("div", { class: "amount sm" }, amount, h("span", { class: "unit" }, "ETH"))
          ),
          h("div", { class: "bet-slider" },
            slider,
            h("div", { class: "slider-ends", "aria-hidden": "true" }, h("span", null, `최소 ${eth(range.min)}`), h("span", null, `최대 ${eth(range.max)}`))
          ),
          h("div", { class: "presets", role: "group", "aria-label": "빠른 금액" }, presets.map(([label, v]) => {
            const chip = button(label, {
              variant: "quiet", action: `amount-${label}`, onClick: () => { amount.value = formatEther(v); amount.dispatchEvent(new Event("input")); }
            });
            chip.dataset.wei = v.toString();
            return chip;
          }))
        )) : null,
      actionMsg ? h("p", { class: "msg small", "data-tone": actionMsg.tone }, actionMsg.text) : null
    );
  } else if (pending) {
    controls = h("div", { class: "turn-line bet-progress" },
      pending.stage === "sending" ? spinner() : null,
      h("span", null, pending.stage === "sending" ? "선택을 보내는 중" : pending.stage === "recorded" ? "다음 차례 불러오는 중" : "베팅 기록을 확인하고 있어요"),
      pending.stage === "sending" ? null : button("상태 확인", { variant: "quiet", action: "check-bet", onClick: () => void ctl.checkBetSubmission() }));
  } else if (view.status === STATUS.Active && view.phase === PHASE.Bet && view.actorSeat !== NONE) {
    controls = h("div", { class: "turn-line other" }, h("span", null, "남은 시간"), h("span", { "data-deadline": "1", "aria-label": "남은 시간" }, ""));
  }

  const claim =
    duty.timeoutClaimable && !s.busy && duty.seat !== undefined
      ? h(
          "div",
          { class: "dock-status row" },
          h("span", { class: "muted" }, "기한이 지났습니다. 자동으로 처리하며, 직접 처리할 수도 있습니다."),
          button(timeoutLabel(duty), { action: "claim-timeout", onClick: () => void ctl.claimTimeout() })
        )
      : null;

  const keyNote = s.keyNote && !(view.status >= STATUS.Settled) ? h("p", { class: "muted small" }, s.keyNote) : null;
  if (!controls && status.length === 0 && !claim && !keyNote) return h("footer", { class: "dock empty", "aria-hidden": "true" });
  return h("footer", { class: `dock${myTurn ? " my-turn" : ""}${pending ? " handoff" : ""}` }, controls, status, claim, keyNote);
}

// ---- developer details -------------------------------------------------------------------

function detailsPanel(s: TableState, verifyLink: string): HTMLElement {
  const snap = s.snapshot;
  const rows: [string, string][] = [["게임 ID", s.matchId]];
  if (snap) {
    const v = snap.view;
    rows.push(
      ["상태", `status ${v.status} · phase ${v.phase} · seq ${v.seq} · street ${v.street === NONE ? "-" : v.street}`],
      ["회차(epoch)", v.epoch.toString()],
      ["기한(체인 시각)", v.deadline.toString()],
      ["대기 마스크", v.pendingMask.toString(2).padStart(v.seatCount, "0")],
      ["공통 예치금 C", `${formatEther(v.stakeWei)} ETH`],
      ["덱 루트", "0x" + v.deckRoot.toString(16)],
      ["읽은 블록", `${snap.head.number} (${snap.head.hash.slice(0, 18)}…)`],
      ["검증한 증명", String(snap.ledger.auditedProofs)],
      ["셔플", `${snap.ledger.shuffles}회`],
      ["자동 진행", `${s.autopilot.lock}${s.autopilot.stoppedReason ? " (중지)" : ""}`]
    );
  }
  return h(
    "aside",
    { class: "details", id: "game-details", tabindex: "-1", "aria-label": "게임 정보" },
    h("h2", null, "게임 정보"),
    h("dl", { class: "kv" }, rows.flatMap(([k, v]) => [h("dt", null, k), h("dd", { class: "mono" }, v)])),
    s.verify.problems.length ? h("ul", { class: "problems" }, s.verify.problems.map((p) => h("li", null, p.text))) : null,
    h("a", { href: verifyLink }, "전체 공개 기록 검증 열기")
  );
}
