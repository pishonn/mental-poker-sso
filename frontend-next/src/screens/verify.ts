// Screen G: public verification and developer detail. Reachable without a
// wallet or a login (the existing FS-12 policy: only this secret-free view is
// mounted on a shared origin). Everything shown is re-derived in this browser
// from the public logs by the same read-only TableController.
import { formatEther, type Hex } from "viem";
import { NONE, PHASE_TEXT, STATUS, STATUS_TEXT } from "../chain/matchView";
import type { TableEvent } from "../chain/events";
import { boardPositions, holePositions } from "../crypto/positions";
import { ReleaseError, verifyRelease } from "../chain/release";
import type { TableController } from "../app/tableController";
import type { AppServices } from "../app/services";
import { formatRoute } from "../app/route";
import { eth, shortAddress } from "../app/helpers";
import { faceCard, slotCard } from "../ui/cards";
import { button, h, replaceScreen, spinner } from "../ui/h";
import { verifyStages } from "./verifyStages";

const EVENT_TEXT: Record<TableEvent["name"], string> = {
  MatchFormed: "테이블 구성",
  MatchFunded: "예치",
  MatchCancelled: "취소",
  KeyRegistered: "게임 키 등록",
  DeckAccepted: "셔플 승인",
  DeckPublished: "덱 게시",
  ProofAccepted: "증명 승인",
  SharesPosted: "복호화 조각 게시",
  ActionTaken: "베팅",
  CardOpened: "카드 공개",
  PhaseAdvanced: "단계 전환",
  ProtocolAborted: "귀책 종료",
  ShowdownForfeited: "쇼다운 공개 실패",
  ShowdownLocked: "베팅 종료 공동 서명 확정",
  SettlementCredited: "정산 적립"
};
const ACTION_TEXT = ["체크", "벳", "콜", "레이즈", "폴드"];
const CIRCUIT_TEXT: Record<number, string> = { 1: "키 소유", 2: "셔플", 3: "복호화 조각" };

interface Extra {
  link?: "copied" | "manual";
  setup?: { label: string; digest: string } | { error: string };
  identity?: "checking" | "ok" | string;
  gas?: "loading" | { total: bigint; txs: number; byKind: Map<string, { gas: bigint; n: number }> } | { error: string };
}

export function mountVerifyScreen(root: HTMLElement, ctl: TableController, services: AppServices, chainId: number, currentTable = true): () => void {
  const extra: Extra = {};
  const life = new AbortController();
  let checkingContext = false;
  const link = new URL(location.href);
  link.hash = formatRoute({ kind: "verify", chainId: services.deployment.chainId, table: services.deployment.table, matchId: ctl.state.matchId });
  const render = () => {
    if (!life.signal.aborted) replaceScreen(root, verifyPage(ctl, services, chainId, extra, loadGas, currentTable, link.href, copyLink, retry));
  };
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link.href);
      extra.link = "copied";
    } catch {
      extra.link = "manual";
    }
    render();
    if (extra.link === "manual") root.querySelector<HTMLInputElement>("#verify-link")?.select();
  }

  async function checkContext() {
    if (checkingContext || life.signal.aborted) return;
    checkingContext = true;
    if (services.deployment.release) extra.identity = "checking";
    render();
    const manifest = services.prover.manifest?.({ signal: life.signal }).then(
      (value) => { extra.setup = { label: value.setup, digest: value.manifestSha256 }; },
      () => { extra.setup = { error: "회로 매니페스트를 확인하지 못했습니다." }; }
    );
    if (!manifest) extra.setup = { error: "회로 매니페스트를 읽을 수 없습니다." };
    const deployment = services.deployment.release
      ? verifyRelease(services.reader, { signal: life.signal }).then(
        () => { extra.identity = "ok"; },
        (error: unknown) => {
          const reason = error instanceof ReleaseError ? error.reason : undefined;
          extra.identity = reason === "code" || reason === "getter" || reason === "block"
            ? "배포 기록과 체인에서 읽은 계약 정보가 다릅니다."
            : "RPC에서 배포 신원을 읽지 못했습니다.";
        }
      )
      : undefined;
    await Promise.all([manifest, deployment]);
    checkingContext = false;
    render();
  }

  function retry() {
    void ctl.refresh();
    if (!extra.setup || "error" in extra.setup || services.deployment.release && extra.identity !== "ok") {
      void checkContext();
    }
  }

  void checkContext();
  async function loadGas() {
    const snap = ctl.state.snapshot;
    if (!snap) return;
    extra.gas = "loading";
    render();
    try {
      const byTx = new Map<string, string>();
      for (const e of snap.events) if (!byTx.has(e.tx)) byTx.set(e.tx, kindOf(e));
      const byKind = new Map<string, { gas: bigint; n: number }>();
      let total = 0n;
      for (const [tx, kind] of byTx) {
        const r = (await services.rpc.request({ method: "eth_getTransactionReceipt", params: [tx] }, { signal: life.signal })) as { gasUsed?: string } | null;
        if (!r?.gasUsed) throw new Error("receipt");
        const g = BigInt(r.gasUsed);
        total += g;
        const k = byKind.get(kind) ?? { gas: 0n, n: 0 };
        byKind.set(kind, { gas: k.gas + g, n: k.n + 1 });
      }
      extra.gas = { total, txs: byTx.size, byKind };
    } catch {
      extra.gas = { error: "거래 영수증을 모두 읽지 못했습니다." };
    }
    render();
  }

  const unsub = ctl.subscribe(render);
  render();
  return () => {
    life.abort();
    unsub();
  };
}

/** The table function a transaction called, from the first event it emitted. */
function kindOf(e: TableEvent): string {
  switch (e.name) {
    case "MatchFormed":
      return "매칭 확정";
    case "MatchFunded":
      return "예치";
    case "KeyRegistered":
      return "키 등록";
    case "DeckAccepted":
    case "DeckPublished":
      return "셔플";
    case "SharesPosted":
    case "CardOpened":
    case "ShowdownForfeited":
      return "복호화 조각";
    case "ActionTaken":
      return "베팅";
    case "SettlementCredited":
      return "정산";
    default:
      return EVENT_TEXT[e.name];
  }
}

function describeEvent(e: TableEvent, seats: readonly string[]): string {
  const who = (a: string) => {
    const i = seats.findIndex((s) => s.toLowerCase() === a.toLowerCase());
    return i >= 0 ? `플레이어 ${i + 1}` : shortAddress(a);
  };
  switch (e.name) {
    case "MatchFormed":
      return `${e.seats.length}명, 예치금 ${formatEther(e.stakeWei)} ETH`;
    case "MatchFunded":
      return `${who(e.wallet)} ${formatEther(e.amount)} ETH`;
    case "KeyRegistered":
      return who(e.player);
    case "DeckAccepted":
      return `플레이어 ${e.shufflerSeat + 1}의 셔플`;
    case "ProofAccepted":
      return `${CIRCUIT_TEXT[e.circuitId] ?? e.circuitId} 증명 · ${who(e.actor)}`;
    case "SharesPosted":
      return `${who(e.from)} · 위치 ${e.indices.join(", ")}`;
    case "ActionTaken":
      return `${who(e.player)} ${ACTION_TEXT[e.kind] ?? e.kind}${e.amount > 0n ? ` ${eth(e.amount)}` : ""} · 팟 ${eth(e.potAfter)}`;
    case "CardOpened":
      return `위치 ${e.index}`;
    case "PhaseAdvanced":
      return `${PHASE_TEXT[e.phase] ?? e.phase}${e.street !== NONE ? ` · 스트리트 ${e.street}` : ""}`;
    case "ProtocolAborted":
      return `위반 ${e.violators.map(who).join(", ")}`;
    case "ShowdownForfeited":
      return who(e.player);
    case "SettlementCredited":
      return `${e.to === "0x0000000000000000000000000000000000000000" ? "보존 계정" : who(e.to)} ${formatEther(e.amount)} ETH`;
    case "MatchCancelled":
      return `사유 ${e.reason}`;
    default:
      return "";
  }
}

function verifyPage(ctl: TableController, services: AppServices, chainId: number, extra: Extra, loadGas: () => void,
  currentTable: boolean, link: string, copyLink: () => void, retry: () => void): HTMLElement {
  const s = ctl.state;
  const snap = s.snapshot;
  const d = services.deployment;
  const v = s.verify;
  const setupMatches = d.release === undefined || (extra.setup && !("error" in extra.setup) && extra.setup.digest === d.release.manifestSha256);
  const proofsTrusted = v.status === "ok" && Boolean(setupMatches) && (d.release === undefined || extra.identity === "ok");
  const checking = v.status === "pending" || extra.identity === "checking" || (d.release && extra.setup === undefined);
  const missing = snap?.view.status === STATUS.None;
  const hasProofs = (snap?.ledger.auditedProofs ?? 0) > 0;

  const verdict = h(
    "section",
    { class: `verdict v-${checking ? "pending" : missing ? "retrieval" : proofsTrusted ? "ok" : v.status === "ok" ? "failed" : v.status}`, role: "status", "aria-live": "polite" },
    checking ? spinner() : h("span", { class: "dot", "aria-hidden": "true" }),
    h(
      "div",
      null,
      h(
        "h2",
        null,
        checking ? "공개 기록을 검증하고 있습니다"
          : missing ? "이 테이블에서 게임을 찾을 수 없습니다"
            : proofsTrusted ? hasProofs ? "공개 증명을 검증했습니다" : "공개 기록을 확인했습니다"
              : v.status === "retrieval" ? "공개 기록을 아직 읽지 못했습니다"
                : v.problems.length ? "검증에 실패한 기록이 있습니다"
                  : "배포 정보까지 확인하지 못했습니다"
      ),
      h(
        "p",
        null,
        snap && !missing ? proofsTrusted
          ? hasProofs
            ? `이 브라우저가 증명 ${snap.ledger.auditedProofs}개, 셔플 ${snap.ledger.shuffles}회, 공개 카드 ${snap.ledger.openings.size}장을 직접 다시 검증했습니다.`
            : "이 게임에서 검증할 카드 관련 증명은 아직 기록되지 않았습니다."
          : `현재까지 확인한 기록은 증명 ${snap.ledger.auditedProofs}개, 셔플 ${snap.ledger.shuffles}회, 공개 카드 ${snap.ledger.openings.size}장입니다.`
          : missing ? "검증 링크의 테이블 주소와 게임 ID를 확인해 주세요." : v.text
      ),
      v.problems.length ? h("ul", { class: "problems" }, v.problems.map((p) => h("li", null, p.text))) : null
    ),
    button("다시 검증", { action: "reverify", onClick: retry })
  );

  const facts: [string, string | HTMLElement][] = [
    ["게임 ID", s.matchId],
    ["테이블 계약", d.table],
    ["체인", String(d.chainId)]
  ];
  if (snap) {
    const view = snap.view;
    facts.push(
      ["상태", `${STATUS_TEXT[view.status] ?? view.status}${view.status === 2 ? ` · ${PHASE_TEXT[view.phase]}` : ""}`],
      ["좌석", `${view.seatCount}석`],
      ["공통 예치금", `${formatEther(view.stakeWei)} ETH`],
      ["팟", `${formatEther(view.pot)} ETH`],
      ["덱 루트", "0x" + view.deckRoot.toString(16)],
      ["공동 공개키", view.jointPk[0] === 0n ? "아직 없음" : `(${view.jointPk[0].toString(16).slice(0, 12)}…, ${view.jointPk[1].toString(16).slice(0, 12)}…)`],
      ["검증 기준 블록", `${snap.head.number}`]
    );
  }
  const setup = extra.setup;
  facts.push([
    "Trusted setup",
    setup === undefined ? "확인 중" : "error" in setup ? setup.error : `${setup.label}${setup.label === "DEV ONLY" ? " (제출용 아님)" : ""}`
  ]);
  if (setup && !("error" in setup)) facts.push(["회로 매니페스트 SHA-256", setup.digest]);
  facts.push([
    "배포 신원",
    d.release === undefined
      ? "이 빌드에는 배포 신원 기록이 없습니다(로컬 개발)."
      : extra.identity === "checking"
        ? "확인 중"
        : extra.identity === "ok"
          ? "배포 기록과 체인의 실제 코드가 일치합니다."
          : extra.identity ?? ""
  ]);

  let cards: HTMLElement | null = null;
  if (snap && !missing && snap.view.seatCount > 0) {
    const n = snap.view.seatCount;
    const board = [...boardPositions(n, 1), ...boardPositions(n, 2), ...boardPositions(n, 3)];
    cards = h(
      "section",
      { class: "v-cards", "aria-labelledby": "v-cards-title" },
      h("h2", { id: "v-cards-title" }, "공개된 카드"),
      h("div", { class: "row" }, h("span", { class: "muted" }, "공용 카드"), h("div", { class: "board small" }, board.map((i) => (snap.ledger.openings.has(i) ? faceCard(snap.ledger.openings.get(i)!, "sm") : slotCard("sm"))))),
      snap.view.seats.map((_, seat) => {
        const holes = holePositions(n, seat);
        const open = holes.every((i) => snap.ledger.openings.has(i));
        return h(
          "div",
          { class: "row" },
          h("span", { class: "muted" }, `플레이어 ${seat + 1}`),
          open ? h("div", { class: "board small" }, holes.map((i) => faceCard(snap.ledger.openings.get(i)!, "sm"))) : h("span", { class: "muted small" }, "공개되지 않음")
        );
      }),
      h("p", { class: "muted small" }, "폴드했거나 쇼다운에 가지 않은 참가자의 카드는 공개 기록에 남지 않습니다.")
    );
  }

  const gas = extra.gas;
  const gasSection = h(
    "section",
    { class: "v-gas", "aria-labelledby": "v-gas-title" },
    h("h2", { id: "v-gas-title" }, "가스 사용량"),
    gas === undefined
      ? button("거래 영수증으로 계산", { action: "load-gas", disabled: !snap, onClick: loadGas })
      : gas === "loading"
        ? h("p", null, spinner(), " 영수증을 읽는 중입니다.")
        : "error" in gas
          ? h("p", { class: "msg", "data-tone": "warn" }, gas.error)
          : h(
              "table",
              { class: "plain" },
              h("thead", null, h("tr", null, h("th", null, "작업"), h("th", { class: "num" }, "거래"), h("th", { class: "num" }, "gas"))),
              h(
                "tbody",
                null,
                [...gas.byKind].map(([k, x]) => h("tr", null, h("td", null, k), h("td", { class: "num" }, String(x.n)), h("td", { class: "num" }, x.gas.toLocaleString("ko-KR")))),
                h("tr", { class: "total" }, h("td", null, "합계"), h("td", { class: "num" }, String(gas.txs)), h("td", { class: "num" }, gas.total.toLocaleString("ko-KR")))
              )
            ),
    h("p", { class: "muted small" }, "이 게임의 이벤트를 남긴 거래만 셉니다. 대기열 참가와 인출은 포함하지 않습니다.")
  );

  const events = snap?.events ?? [];
  const timeline = h(
    "section",
    { class: "v-log", "aria-labelledby": "v-log-title" },
    h("h2", { id: "v-log-title" }, `공개 이벤트 ${events.length}건`),
    h(
      "table",
      { class: "plain log" },
      h("thead", null, h("tr", null, h("th", { class: "num" }, "블록"), h("th", null, "기록"), h("th", null, "내용"), h("th", null, "거래"))),
      h(
        "tbody",
        null,
        events.map((e) =>
          h(
            "tr",
            { class: e.name === "PhaseAdvanced" ? "phase" : "" },
            h("td", { class: "num" }, e.block.toString()),
            h("td", null, EVENT_TEXT[e.name]),
            h("td", null, describeEvent(e, snap!.view.seats)),
            h("td", { class: "mono", title: e.tx }, (e.tx as Hex).slice(0, 10) + "…")
          )
        )
      )
    )
  );

  const context = h("dl", { class: "verify-context" },
    h("div", null, h("dt", null, "네트워크"), h("dd", null, chainId === 421614 ? "Arbitrum Sepolia" : "로컬 테스트")),
    h("div", null, h("dt", null, "테이블 계약"), h("dd", { class: "mono", title: d.table }, shortAddress(d.table))),
    h("div", null, h("dt", null, "조회 블록"),
      h("dd", null, snap && !missing ? snap.head.number.toLocaleString("ko-KR") : "확인 중")));

  return h(
    "div",
    { class: "verify-page" },
    h("header", { class: "verify-head" },
      services.isolation?.isolated !== false ? h("nav", { class: "verify-nav", "aria-label": "게임 탐색" },
        h("a", { id: "verify-history-link", class: "back", href: "#/history" }, "‹ 내 게임 기록"),
        currentTable ? h("a", { id: "verify-game-link", class: "back", href: formatRoute({ kind: "match", chainId: chainId as 31337, matchId: s.matchId }) }, "게임 화면") : null) : null,
      h("div", { class: "verify-intro" },
        h("div", null, h("h1", null, "공개 검증"),
          h("p", { class: "lede" }, "이 브라우저가 무엇을 확인했고, 어떤 거래가 그 근거인지 살펴보세요.")),
        h("div", { class: "verify-share" },
          button(extra.link === "copied" ? "링크 복사됨" : "검증 링크 복사", { action: "copy-verify", onClick: copyLink }),
          extra.link === "copied" ? h("span", { class: "sr-only", role: "status" }, "검증 링크를 복사했습니다.") : null)),
      extra.link === "manual" ? h("input", { id: "verify-link", class: "verify-link-input", readonly: true, "aria-label": "검증 링크", value: link }) : null),
    verdict,
    context,
    snap && !missing && snap.view.seatCount > 0 ? verifyStages(snap, proofsTrusted, extra.identity === "ok") : null,
    cards,
    h("details", { class: "disclosure audit-technical", "data-disclosure": "audit-technical" },
      h("summary", null, "검증 환경과 전체 거래 기록"),
      h("section", { class: "v-facts" }, h("h2", null, "게임과 배포"), h("dl", { class: "kv" }, facts.flatMap(([k, val]) => [h("dt", null, k), h("dd", { class: "mono" }, val)])),
        h("p", { class: "muted small" }, "브라우저는 설정된 RPC에서 받은 블록과 거래 로그로 공개 입력을 재구성하고, 이 배포에 고정된 검증 키로 증명을 확인합니다. RPC가 반환한 체인 기록을 기준으로 합니다."),
        h("p", { class: "muted small" }, "각 단계의 거래 해시를 복사해 블록 탐색기에서 같은 거래와 로그 번호를 찾을 수 있습니다.")),
      gasSection,
      events.length ? timeline : null)
  );
}
