import { formatEther, type Address } from "viem";
import { describeBands, type MatchPolicy } from "../game/matchPolicy";
import type { LobbyController, LobbyState } from "../app/lobbyController";
import { estimateFundingWait, type FundingProgress } from "../app/fundingTiming";
import { eth, maxWeiHint, parseEthAmount, parseMaxWei, shortAddress } from "../app/helpers";
import { formatRoute } from "../app/route";
import { button, h, replaceScreen, spinner } from "../ui/h";
import { inPhase, pageMotion } from "../ui/motion";
import "./home.css";

export type HomeView = "start" | "lobby" | "waiting";

export function homeView(s: LobbyState): HomeView {
  if (s.wallet.status !== "connected") return "start";
  if (s.target) return "waiting";
  return "lobby";
}

export function mountHome(root: HTMLElement, ctl: LobbyController): () => void {
  const maxInput = h("input", {
    id: "max-bet",
    class: "amount-input",
    inputmode: "decimal",
    autocomplete: "off",
    spellcheck: "false",
    "aria-describedby": "max-bet-hint"
  });
  maxInput.value = "0.001";
  const devSelect = h("select", { id: "dev-account", "aria-label": "테스트 계정" });
  const ticketCount = h("select", { "aria-label": "준비할 핸드 수" },
    [1, 3, 5].map(count => h("option", { value: String(count) }, `${count}핸드`)));
  const maxSlider = h("input", { id: "max-bet-slider", type: "range", min: "0", max: "1000", step: "1", "aria-label": "최대 베팅액 조절" });

  // A poll re-render would detach the slider mid-drag and end the gesture, so
  // updates that arrive while the thumb is held are applied on release.
  let dragging = false;
  let deferred = false;
  let fundingClock: ReturnType<typeof setInterval> | undefined;
  const stopFundingClock = () => {
    if (fundingClock !== undefined) clearInterval(fundingClock);
    fundingClock = undefined;
  };
  const paintFundingClock = () => {
    const clock = root.querySelector<HTMLElement>("[data-funding-time]");
    const progress = ctl.state.fundingProgress;
    if (clock && progress && progress.phase !== "confirmed") clock.textContent = fundingTime(progress);
  };
  maxSlider.addEventListener("pointerdown", () => { dragging = true; });
  const release = () => {
    if (!dragging) return;
    dragging = false;
    if (deferred) { deferred = false; render(); }
  };
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);

  const paintSlider = () => {
    const policy = ctl.state.policy;
    const wei = parseEthAmount(maxInput.value);
    if (policy && wei !== undefined) maxSlider.value = String(sliderPos(policy, wei));
    maxSlider.style.setProperty("--fill", `${Number(maxSlider.value) / 10}%`);
    root.querySelectorAll<HTMLButtonElement>(".entry-presets [data-amount]").forEach((preset) => {
      preset.setAttribute("aria-pressed", String(wei !== undefined && preset.dataset.amount === wei.toString()));
    });
  };
  maxSlider.addEventListener("input", () => {
    const policy = ctl.state.policy;
    if (!policy) return;
    maxInput.value = formatEther(sliderAmount(policy, Number(maxSlider.value)));
    maxInput.dispatchEvent(new Event("input"));
  });

  const render = () => {
    if (dragging) { deferred = true; return; }
    const s = ctl.state;
    const view = homeView(s);
    root.dataset.view = view;
    const focused = document.activeElement === maxInput;
    const selectFocused = document.activeElement === devSelect;
    const caret = [maxInput.selectionStart, maxInput.selectionEnd] as const;
    const next = view === "start" ? startScreen(s, ctl, devSelect)
      : view === "lobby" ? lobbyScreen(s, ctl, maxInput, maxSlider, ticketCount) : waitingScreen(s, ctl);
    const heading = next.querySelector<HTMLElement>(".entry-heading");
    if (heading) pageMotion.enter(heading, `entry:${view}:${heading.querySelector("h1")?.id}`, "m-fade");
    replaceScreen(root, next);
    paintSlider();
    if (root.querySelector("[data-funding-time]")) fundingClock ??= setInterval(paintFundingClock, 1000);
    else stopFundingClock();
    if (focused && maxInput.isConnected) {
      maxInput.focus({ preventScroll: true });
      if (caret[0] !== null && caret[1] !== null) maxInput.setSelectionRange(caret[0], caret[1]);
    }
    if (selectFocused && devSelect.isConnected) devSelect.focus({ preventScroll: true });
  };
  maxInput.addEventListener("input", () => {
    const hint = root.querySelector<HTMLElement>("#max-bet-hint");
    const v = maxWeiHint(maxInput.value, ctl.state.policy);
    if (hint) {
      hint.textContent = v.text;
      hint.dataset.tone = v.tone;
    }
    const check = ctl.canJoin(maxInput.value);
    const go = root.querySelector<HTMLButtonElement>("[data-action=join]");
    if (go) go.disabled = !check.ok || ctl.state.join.busy;
    const refusal = root.querySelector<HTMLElement>("#join-refusal");
    if (refusal) {
      refusal.hidden = check.ok || v.tone === "warn";
      refusal.textContent = check.ok ? "" : check.reason;
    }
    const charge = root.querySelector<HTMLButtonElement>("[data-action=deposit-collateral]");
    if (charge) charge.disabled = ctl.state.join.busy || parseMaxWei(maxInput.value) === undefined ||
      (ctl.state.certifiedFunding === true && (ctl.state.fundingTicket?.amount ?? 0n) > 0n);
    const est = root.querySelector("#deposit-estimate");
    if (est) est.textContent = depositEstimate(maxInput.value);
    paintSlider();
  });
  const unsub = ctl.subscribe(render);
  render();
  return () => {
    unsub();
    stopFundingClock();
    window.removeEventListener("pointerup", release);
    window.removeEventListener("pointercancel", release);
  };
}

function fundingTime(progress: Exclude<FundingProgress, { phase: "confirmed" }>): string {
  const elapsed = Math.max(0, Date.now() - progress.startedAt);
  const seconds = Math.floor(elapsed / 1000);
  const minutes = Math.floor(seconds / 60);
  const age = minutes ? `${minutes}분 ${seconds % 60}초` : `${seconds}초`;
  const prefix = progress.phase === "waiting" && !progress.fromBlock ? "로비 확인 경과" : "경과";
  const range = progress.phase === "waiting" ? estimateFundingWait(progress.samples, elapsed) : undefined;
  if (!range) return `${prefix} ${age}`;
  const [low, high] = range;
  const estimate = low === 0 ? `약 ${high}분 이내` : low === high ? `약 ${high}분 남음` : `약 ${low}~${high}분 남음`;
  return `${prefix} ${age} · 최근 세폴리아 관측 기준 ${estimate}`;
}

function fundingConfirmation(progress: FundingProgress | undefined): HTMLElement | null {
  if (!progress) return null;
  const text = progress.phase === "depositing" ? "예치 처리 중"
    : progress.phase === "waiting" ? "안전 블록 확인 중" : "담보 확인 완료";
  return h("div", { class: "entry-funding-progress", "data-funding-phase": progress.phase },
    h("span", { role: "status" }, text),
    progress.phase === "confirmed" ? null : h("span", { "data-funding-time": true }, fundingTime(progress)));
}

// The max-bet slider is logarithmic: bands grow geometrically (e.g. ×3), so a
// log scale gives every band the same width. Dragging snaps to two significant
// digits; the two ends are exactly the policy minimum and maximum.
function sliderPos(policy: MatchPolicy, wei: bigint): number {
  const lo = Number(policy.minimumWei);
  const hi = Number(policy.maximumWei);
  if (!(hi > lo)) return 1000;
  const w = Math.min(Math.max(Number(wei), lo), hi);
  return Math.round((Math.log(w / lo) / Math.log(hi / lo)) * 1000);
}

function sliderAmount(policy: MatchPolicy, pos: number): bigint {
  if (pos <= 0) return policy.minimumWei;
  if (pos >= 1000) return policy.maximumWei;
  const lo = Number(policy.minimumWei);
  const hi = Number(policy.maximumWei);
  const raw = lo * Math.pow(hi / lo, pos / 1000);
  const step = 10 ** Math.max(0, Math.floor(Math.log10(raw)) - 1);
  const v = BigInt(Math.round(raw / step)) * BigInt(step);
  return v < policy.minimumWei ? policy.minimumWei : v > policy.maximumWei ? policy.maximumWei : v;
}

function maxBetSlider(policy: MatchPolicy, slider: HTMLInputElement): HTMLElement {
  const ticks = policy.upperBoundsWei.filter((ub) => ub > policy.minimumWei && ub < policy.maximumWei).map((ub) => {
    const tick = h("span", { class: "tick" }, h("i", null, formatEther(ub)));
    tick.style.setProperty("--at", `${sliderPos(policy, ub) / 10}%`);
    return tick;
  });
  return h("div", { class: "max-slider entry-slider" },
    h("div", { class: "bet-slider" },
      h("div", { class: "track-wrap" }, slider, ticks.length ? h("div", { class: "ticks", "aria-hidden": "true" }, ticks) : null),
      h("div", { class: "slider-ends", "aria-hidden": "true" },
        h("span", null, `${formatEther(policy.minimumWei)} ETH`),
        h("span", null, `${formatEther(policy.maximumWei)} ETH`))
    )
  );
}

function amountPresets(policy: MatchPolicy, input: HTMLInputElement): HTMLElement | null {
  if (policy.maximumWei <= policy.minimumWei) return null;
  const values = [policy.minimumWei, ...policy.upperBoundsWei.slice(1), policy.maximumWei];
  const available = [...new Set(values)];
  return h("div", { class: "entry-presets", role: "group", "aria-label": "빠른 금액 선택" },
    available.map((wei, i) => {
      const value = formatEther(wei);
      const option = button(value, {
        variant: "quiet", action: `band-${i}`,
        onClick: () => { input.value = value; input.dispatchEvent(new Event("input")); }
      });
      option.dataset.amount = wei.toString();
      option.setAttribute("aria-label", `최대 베팅액 ${value} ETH`);
      option.setAttribute("aria-pressed", "false");
      return option;
    }));
}

function depositEstimate(text: string): string {
  const wei = parseMaxWei(text);
  return wei === undefined ? "—" : `최대 ${formatEther(wei)} ETH`;
}

function entryHeading(context: string, title: string, id: string, status?: HTMLElement): HTMLElement {
  return h("header", { class: "entry-heading" },
    h("h1", { id }, title),
    h("p", { class: "entry-context" }, context),
    status);
}

function historyLink(): HTMLElement {
  return h("nav", { class: "entry-history", "aria-label": "게임 기록" },
    h("a", { id: "lobby-history", class: "btn btn-quiet", href: formatRoute({ kind: "history" }) }, "내 게임 기록"),
    import.meta.env.VITE_LOCAL_POKER === "1" ? h("a", { class: "btn btn-quiet", href: "http://127.0.0.1:9191/" }, "내 경기 보관함") : null);
}

function startScreen(s: LobbyState, ctl: LobbyController, devSelect: HTMLSelectElement): HTMLElement {
  if (devSelect.options.length !== s.dev.accounts.length) {
    devSelect.replaceChildren(...s.dev.accounts.map((a, i) => h("option", { value: a }, `테스트 계정 ${i + 1} · ${shortAddress(a)}`)));
  }
  return h("section", { class: "match-entry entry-start", "aria-labelledby": "start-title" },
    entryHeading(`${s.policy?.seatCount ?? 3}인 텍사스 홀덤`, "테이블 입장", "start-title",
      h("p", { id: "wallet-status", role: "status" }, s.wallet.status === "pending"
        ? "변경된 지갑을 확인하고 있습니다."
        : s.dev.enabled ? "테스트 계정을 선택하세요." : `${s.chain.name} 지갑을 연결하세요.`)),
    h("div", { class: "entry-connect" },
      s.wallet.error ? h("p", { class: "msg", "data-tone": "error", role: "alert" }, s.wallet.error) : null,
      s.dev.enabled ? h("div", { class: "entry-fields" },
        h("label", { class: "field-label", for: "dev-account" }, "테스트 계정"),
        devSelect,
        button("이 계정 사용", { variant: "primary", action: "use-dev-account", disabled: s.dev.accounts.length === 0,
          onClick: () => ctl.useDevAccount(devSelect.value as Address) }),
        s.dev.error ? h("p", { class: "msg small", "data-tone": "warn" }, s.dev.error) : null
      ) : null,
      !s.dev.enabled || s.injectedAvailable ? button(s.wallet.status === "busy" ? "지갑을 확인하세요" : "브라우저 지갑 연결", {
        variant: s.dev.enabled ? "quiet" : "primary",
        action: "connect-wallet",
        disabled: !s.injectedAvailable || s.wallet.status === "busy",
        onClick: () => void ctl.connectInjected()
      }) : null,
      !s.dev.enabled && !s.injectedAvailable ? h("p", { class: "muted small" }, "MetaMask 같은 브라우저 지갑이 필요합니다.") : null
    )
  );
}

function lobbyScreen(s: LobbyState, ctl: LobbyController, maxInput: HTMLInputElement, maxSlider: HTMLInputElement,
  ticketCount: HTMLSelectElement): HTMLElement {
  const seats = s.policy?.seatCount ?? 3;
  const matching = s.matchmaking?.state !== undefined && s.matchmaking.state !== "idle";
  const active = s.activeMatch ? h("div", { class: "banner", role: "status" },
    h("p", null, "진행 중인 게임이 있습니다."),
    h("a", { class: "btn btn-secondary", href: formatRoute({ kind: "match", chainId: s.chain.id as 31337, matchId: s.activeMatch }) }, "테이블로 돌아가기")
  ) : s.foldedMatch ? h("div", { class: "banner", role: "status" },
    h("p", null, "기존 판에 필요한 카드 공개는 계속 진행해요. 이 브라우저 탭을 열어 두세요."),
    h("a", { class: "btn btn-secondary", href: formatRoute({ kind: "match", chainId: s.chain.id as 31337, matchId: s.foldedMatch }) }, "기존 테이블 보기")
  ) : null;
  const unselected = s.unselected !== undefined ? h("div", { class: "banner soft", role: "status" },
    h("p", null, "이번 회차에는 배정되지 않았습니다. 다시 참가할 수 있습니다."),
    button("닫기", { variant: "quiet", onClick: () => ctl.dismissUnselected() })
  ) : null;
  const errors = [
    s.readError ? h("p", { class: "msg", "data-tone": "error", role: "alert" }, s.readError) : null,
    s.matchmakingError ? h("p", { class: "msg", "data-tone": "warn", role: "status" }, s.matchmakingError) : null,
    s.notice ? h("p", { class: "msg", "data-tone": s.notice.tone, role: "status" }, s.notice.text) : null
  ];
  return h("div", { class: `match-entry ${matching ? "entry-matching" : "entry-lobby"}` },
    matching ? matchmakingPanel(s, ctl) : entryHeading(`${seats}인 텍사스 홀덤`, "테이블 찾기", "lobby-title"),
    active,
    unselected,
    matching ? null : joinPanel(s, ctl, maxInput, maxSlider, ticketCount),
    errors,
    historyLink()
  );
}

function joinPanel(s: LobbyState, ctl: LobbyController, maxInput: HTMLInputElement, maxSlider: HTMLInputElement,
  ticketCount: HTMLSelectElement): HTMLElement {
  const check = ctl.canJoin(maxInput.value);
  const hint = maxWeiHint(maxInput.value, s.policy);
  const bands = s.policy ? describeBands(s.policy) : [];
  const queueNow = s.queue && s.epoch && s.queue.epoch === s.epoch.epoch ? s.queue.entries.length : undefined;
  const join = h("button", { type: "submit", class: "btn btn-primary btn-lg", "data-action": "join" },
    s.join.busy ? h("span", { class: "inline-status" }, spinner(), s.join.step === "signature" ? "지갑 서명을 확인하세요" : "참가 처리 중")
      : s.backendMatchmaking ? "대기 신청" : "이 금액으로 참가"
  );
  join.disabled = !check.ok || s.join.busy;
  const maxWei = parseMaxWei(maxInput.value);
  return h("form", { class: "lobby-main entry-form", novalidate: true,
    onsubmit: (e: Event) => { e.preventDefault(); void ctl.join(maxInput.value); } },
    h("label", { class: "entry-label", for: "max-bet" }, "최대 베팅액"),
    h("div", { class: "entry-amount" }, maxInput, h("span", { class: "entry-denomination" }, "ETH")),
    h("p", { class: "entry-hint", id: "max-bet-hint", "data-tone": hint.tone, "aria-live": "polite" }, hint.text),
    s.policy ? amountPresets(s.policy, maxInput) : null,
    h("p", { class: "entry-refusal", id: "join-refusal", role: "status", hidden: check.ok || hint.tone === "warn" },
      check.ok ? "" : check.reason),
    s.sessionRelay ? h("div", { class: "entry-funds" },
      s.certifiedFunding ? h("div", { class: "entry-funds-row" },
        h("span", null, s.fundingTicket?.exitAt ? "인출 요청한 담보" : "한 핸드 담보"),
        h("strong", null, s.fundingTicket === undefined ? "확인 중" : `${eth(s.fundingTicket.amount)} ETH`)) : null,
      s.certifiedFunding ? fundingConfirmation(s.fundingProgress) : null,
      h("div", { class: "entry-funds-row" },
        h("span", null, s.certifiedFunding ? "정산 및 여유 잔액" : (s.gasBudgetWei ?? 0n) > 0n ? "사용 가능 예치금" : "사용 가능 담보"),
        h("strong", null, s.collateralWei === undefined ? "확인 중" : `${eth(s.collateralWei)} ETH`)),
      h("div", { class: "entry-funds-actions" },
        s.certifiedFunding && !s.fundingTicket?.amount ? ticketCount : null,
        button(s.certifiedFunding ? "한 핸드 담보 준비" : s.gasBudgetWei ? "베팅액과 가스비 충전" : "입력 금액으로 충전",
          { variant: "quiet", action: "deposit-collateral",
            disabled: s.join.busy || maxWei === undefined || (s.certifiedFunding === true && (s.fundingTicket?.amount ?? 0n) > 0n),
            onClick: () => {
              const wei = parseMaxWei(maxInput.value);
              if (wei === undefined) return;
              const amount = wei + (s.gasBudgetWei ?? 0n);
              if (s.certifiedFunding) void ctl.manageFundingTicket(amount, BigInt(ticketCount.value));
              else void ctl.manageCollateral(amount);
            } }),
        s.certifiedFunding && s.fundingTicket && s.fundingTicket.amount > 0n ? button(s.fundingTicket.exitAt ? "담보 받기" : "담보 인출 요청", {
          variant: "quiet", action: "withdraw-funding-ticket",
          disabled: s.join.busy || s.fundingTicket.exitAt * 1000n > BigInt(Date.now()),
          onClick: () => void ctl.manageFundingTicket() }) : null,
        (s.collateralWei ?? 0n) > 0n ? button(s.collateralConfirmed ? "인출" : "잔액 확인 중", {
          variant: "quiet", action: "withdraw-collateral", disabled: s.join.busy || !s.collateralConfirmed,
          onClick: () => void ctl.manageCollateral() }) : null)
    ) : h("p", { class: "entry-funds-row entry-funds" }, h("span", null, "매칭 확정 후 예치"),
      h("strong", { id: "deposit-estimate" }, depositEstimate(maxInput.value))),
    join,
    s.certifiedFunding ? h("p", { class: "muted small inline-note" }, s.fundingTicket?.exitAt
      ? `${new Date(Number(s.fundingTicket.exitAt) * 1000).toLocaleString("ko-KR")}부터 미사용 담보를 받을 수 있어요.`
      : "게임 한 번에 사용할 담보예요. 사용하지 않은 담보는 인출 요청 2시간 뒤에 돌려받을 수 있어요.") : null,
    s.prefundedMatch ? h("p", { class: "muted small inline-note" },
      "대기를 신청하면 한 핸드의 담보와 가스비가 예약될 수 있어요. 매치가 열리지 않으면 최대 2시간 뒤 예약을 해제할 수 있어요.") : null,
    queueNow !== undefined && !s.backendMatchmaking ? h("p", { class: "muted small inline-note" }, `이번 회차 대기 ${queueNow}명`) : null,
    s.pendingSettlement ? h("div", { class: "entry-funds" },
      h("div", { class: "entry-funds-row" },
        h("span", { role: "status" }, s.pendingSettlement.ready ? "정산 가능" : "정산 확인 중"),
        s.pendingSettlement.balance > 0n ? h("strong", null, `${formatEther(s.pendingSettlement.balance)} ETH`) : null),
      button("정산금 받기", { action: "withdraw-settlement",
        disabled: s.join.busy || !s.pendingSettlement.ready || !s.collateralConfirmed,
        onClick: () => { if (s.pendingSettlement) void ctl.withdrawSettlement(s.pendingSettlement.matchId); } })
    ) : null,
    h("details", { class: "disclosure", "data-disclosure": "join-terms" },
      h("summary", null, "금액 조절 및 매칭 조건"),
      s.policy && s.policy.maximumWei > s.policy.minimumWei ? maxBetSlider(s.policy, maxSlider) : null,
      s.gasBudgetWei ? h("p", null, `게임당 1인 가스비 상한 ${formatEther(s.gasBudgetWei)} ETH`) : null,
      s.wallet.balanceWei !== undefined ? h("p", null, `지갑 잔액 ${eth(s.wallet.balanceWei)} ETH`) : null,
      h("p", null, "예치액은 매칭된 참가자들의 최대 베팅액 중 가장 작은 금액입니다. 정산 뒤 지갑으로 인출할 수 있습니다."),
      h("p", null, "베팅 기한이 지나면 자동 폴드됩니다. 증명 제출 등 게임 의무를 이행하지 않으면 예치금을 잃을 수 있습니다."),
      s.chain.id === 421614 ? h("p", null, s.showdownSource === "player-node"
        ? "쇼다운 상태는 내 검증 노드에서 확인합니다."
        : s.showdownSource === "browser-rpc"
          ? "쇼다운에서는 공개 RPC가 반환한 체인 상태를 신뢰합니다."
          : "쇼다운은 시연 서버의 상태 확인 서명을 사용합니다.") : null,
      bands.length > 1 ? h("ul", { class: "band-list" }, bands.map((band) => h("li", null, band))) : null
    )
  );
}

function queueHeader(title: string, description: string, id: string, note?: string): HTMLElement {
  return h("header", { class: "entry-heading queue-heading" },
    h("div", { class: "entry-search-mark", "aria-hidden": "true" },
      inPhase(h("span", { class: "entry-search-card" }, "♠"), 4800)),
    h("h1", { id }, title),
    h("p", { class: "entry-queue-status", role: "status" }, description,
      note ? h("span", { class: "entry-queue-hint" }, note) : null));
}

function queueLimit(maxWei: bigint): HTMLElement {
  return h("dl", { class: "entry-queue-limit" },
    h("dt", null, "내 최대 베팅액"), h("dd", null, `${formatEther(maxWei)} ETH`));
}

function matchmakingPanel(s: LobbyState, ctl: LobbyController): HTMLElement | null {
  const status = s.matchmaking;
  if (!status || status.state === "idle") return null;
  const cancel = status.state !== "ready" ? button(status.state === "waiting" ? "대기 취소" : "매칭 취소", {
    variant: "quiet", action: "cancel-queue", disabled: s.join.busy, onClick: () => { void ctl.cancelMatchmaking(); }
  }) : null;
  if (status.state === "waiting") return h("section", { class: "entry-queue", "aria-labelledby": "match-heading" },
    queueHeader("테이블을 찾고 있어요", "같은 베팅 구간에서 매칭 중이에요", "match-heading", "이 탭을 열어 두세요"),
    h("div", { class: "entry-queue-controls" }, queueLimit(status.maxWei), cancel)
  );
  const stake = status.maxWeis.reduce((minimum, amount) => amount < minimum ? amount : minimum);
  const iSubmit = status.wallets[0].toLowerCase() === s.wallet.address?.toLowerCase();
  const submitted = s.submittedProposal === status.proposalId;
  const ready = status.state === "ready";
  if (ready && s.matchRecovery) return h("section", { class: "entry-queue", "aria-labelledby": "match-heading" },
    s.matchRecovery === "blocked"
      ? queueHeader("매치 복구를 멈췄어요", "이전 매치 기록을 현재 체인에서 복구할 수 없어 게임 시작을 멈췄어요.", "match-heading")
      : queueHeader("게임을 복구하고 있어요", "체인에서 빠진 거래를 복구하고 있어요. 완료되면 자동으로 이어집니다.", "match-heading")
  );
  if (ready && (s.sessionRelay || !iSubmit || submitted || (s.join.busy && s.join.step === "transaction"))) {
    return h("section", { class: "entry-queue", "aria-labelledby": "match-heading" },
      s.activeMatch ? entryHeading("매칭 확정", "테이블이 열렸어요", "match-heading")
        : queueHeader("테이블을 불러오는 중", "모두 승인했어요. 테이블이 열리면 자동으로 이동합니다.", "match-heading"));
  }
  const deadline = new Date((status.approveBy ?? status.expiresAt) * 1000);
  const action = status.state === "offered" ? button("매칭 승인", {
    variant: "primary", action: "approve-match", disabled: s.join.busy, onClick: () => { void ctl.approveMatchmaking(status); }
  }) : ready && iSubmit && !submitted && !s.sessionRelay ? button("매치 생성", {
    variant: "primary", action: "create-match", disabled: s.join.busy, onClick: () => { void ctl.createMatch(status); }
  }) : null;
  const message = status.state === "approved" ? "다른 참가자의 승인을 기다리고 있어요" : undefined;
  if (cancel) cancel.setAttribute("aria-describedby", "match-retry-note");
  return h("section", { class: "entry-offer", "aria-labelledby": "match-heading" },
    h("header", { class: "entry-heading" }, h("h1", { id: "match-heading" }, "매칭 제안"),
      message ? h("p", { class: "entry-queue-status", role: "status" }, message) : null),
    h("dl", { class: "entry-offer-terms" },
      h("div", { class: "entry-offer-stake" }, h("dt", null, "1인당 베팅 담보"), h("dd", null, `${formatEther(stake)} ETH`)),
      status.gasCap ? h("div", null, h("dt", null, "가스비 상한"), h("dd", null, `${formatEther(status.gasCap)} ETH`)) : null,
      h("div", null, h("dt", null, ready ? "생성 기한" : "승인 기한"),
        h("dd", null, h("time", { datetime: deadline.toISOString() }, deadline.toLocaleTimeString("ko-KR"))))),
    action || cancel ? h("div", { class: "entry-offer-actions" }, action, cancel) : null,
    ready ? null : h("p", { id: "match-retry-note", class: "entry-offer-note" }, "취소하거나 기한이 지나면 잠시 재신청이 제한돼요"),
    status.hands ? h("p", { class: "entry-offer-note" }, "전원이 동의하면 정산 잔액을 다음 핸드에 사용합니다") : null
  );
}

function waitingScreen(s: LobbyState, ctl: LobbyController): HTMLElement {
  const t = s.target!;
  const e = s.epoch;
  const closed = e?.epoch !== t.epoch || e.head + 1n >= e.closeHeight;
  return h("section", { class: "match-entry entry-queue", "aria-labelledby": "waiting-title" },
    queueHeader(closed ? "좌석을 정하고 있어요" : "테이블을 찾고 있어요",
      closed ? !t.ready ? "추첨 블록을 기다리고 있습니다." : "추첨 결과를 확인하고 있습니다."
        : "같은 베팅 구간에서 후보를 모으고 있습니다.", "waiting-title"),
    s.myMaxWei !== undefined ? queueLimit(s.myMaxWei) : null,
    s.finalize.status === "failed" ? h("div", { class: "msg-block", "data-tone": "warn", role: "alert" },
      h("p", null, s.finalize.text ?? "추첨을 확정하지 못했습니다."),
      button("다시 시도", { variant: "primary", action: "finalize", onClick: () => ctl.retryFinalize() })
    ) : null,
    s.dev.enabled && !t.ready ? button("추첨 블록 진행", {
      action: "dev-advance", onClick: () => void ctl.devAdvanceToDraw()
    }) : null,
    s.readError ? h("p", { class: "msg", "data-tone": "error", role: "alert" }, s.readError) : null,
    s.queueFailed ? h("p", { class: "muted small" }, "대기열 상태를 읽지 못했습니다.") : null,
    h("details", { class: "disclosure", "data-disclosure": "legacy-wait" },
      h("summary", null, "이번 대기열 안내"),
      h("p", null, "대기열 등록 수수료가 들며 예치는 매칭 확정 후 진행합니다. 참가 신청은 추첨이 끝날 때까지 유지됩니다.")
    )
  );
}
