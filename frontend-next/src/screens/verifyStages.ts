import { formatEther } from "viem";
import type { TableEvent } from "../chain/events";
import type { TableSnapshot } from "../app/tableController";
import { PHASE, STATUS } from "../chain/matchView";
import { boardPositions } from "../crypto/positions";
import { cardName, cardShort, faceCard } from "../ui/cards";
import { button, h } from "../ui/h";
import { actionLabel, playerActions } from "./tableHistory";
import { handResult } from "./tableResult";
import { evidenceComparison, evidenceDetails, evidenceTransactions, payoutComparison, roundName, type EvidenceRecord } from "./verificationEvidence";

type StageState = "proof" | "matched" | "recorded" | "missing" | "review" | "mismatch";

const LABEL: Record<StageState, string> = {
  proof: "증명 통과",
  matched: "계산 일치",
  recorded: "기록 확인",
  missing: "기록 없음",
  review: "추가 확인",
  mismatch: "불일치"
};

const STAGE_HELP = {
  shuffle: {
    question: "섞는 동안 카드가 바뀌지 않았나요?",
    check: "각 사람이 받은 덱과 넘겨준 덱을 비교했어요. 카드를 추가하거나 빼지 않고 같은 카드 52장을 한 장씩 다시 암호화했는지 증명으로 확인했습니다."
  },
  cards: {
    question: "공개된 카드가 원래 카드와 같은가요?",
    check: "브라우저가 참가자들이 낸 조각의 증명을 검사하고, 조각을 합쳐 카드를 다시 열었어요. 그 카드가 거래에 기록된 카드와 같은지 비교했어요."
  },
  bets: {
    question: "베팅 순서와 모인 판돈이 맞나요?",
    check: "브라우저가 차례를 받은 사람과 실제로 베팅한 사람이 같은지 확인했어요. 베팅 금액도 차례대로 더해 테이블에 기록된 판돈과 대조했어요."
  },
  settlement: {
    question: "승자와 지급액이 맞나요?",
    check: "브라우저가 공개 카드와 폴드 기록을 바탕으로 이번 핸드의 팟 배분을 다시 계산하고, 실제로 각 플레이어에게 적립된 금액과 비교했어요."
  }
};

function proofCardExample(
  event: Extract<TableEvent, { name: "CardOpened" }>,
  reconstructed: number,
  records: HTMLElement | null
): HTMLElement {
  const transaction = [...(records?.querySelectorAll<HTMLDetailsElement>(".evidence-tx") ?? [])]
    .find((item) => item.dataset.disclosure === `evidence-cards-${event.tx}`);
  const value = (label: string, card: number) =>
    h("dl", { class: "proof-value" }, h("dt", null, label),
      h("dd", null, faceCard(card, "sm"), h("span", { class: "proof-card-name", "aria-hidden": "true" }, cardName(card))));
  return h("section", { class: "proof-example", "aria-labelledby": "proof-example-title" },
    h("h2", { id: "proof-example-title" }, "공개 카드 한 장으로 보는 검증"),
    h("p", null, "공용 카드 한 장을 열려면 참가자들의 열쇠 조각이 모두 필요해요. 브라우저는 각 조각이 해당 참가자와 카드에 맞는지 먼저 검사하고, 조각을 합쳐 카드를 다시 열었어요."),
    h("div", { class: "proof-values" },
      value("거래에 기록된 공용 카드", event.card),
      h("span", { class: "proof-equals", "aria-hidden": "true" }, "="),
      value("브라우저가 다시 연 카드", reconstructed)),
    h("div", { class: "proof-caption" },
      h("p", null, h("strong", { class: "proof-match" }, "두 값 일치"), "거래에 기록된 카드가 검증된 조각으로 다시 열린 카드와 같아요."),
      transaction ? button("이 카드의 거래 기록 보기", { variant: "quiet", action: "show-example-transaction", onClick: () => {
        const group = transaction.closest<HTMLDetailsElement>("details.audit-evidence");
        if (group) group.open = true;
        transaction.open = true;
        transaction.querySelector<HTMLElement>("summary")?.focus();
      } }) : null));
}

function step(id: keyof typeof STAGE_HELP, state: StageState, evidence: string, scope: string, details?: (HTMLElement | null)[]): HTMLElement {
  const { question, check } = STAGE_HELP[id];
  const label = h("span", { class: "audit-tag" }, LABEL[state]);
  const note = state === "proof" || state === "matched"
    ? h("p", { class: "audit-simple" }, h("strong", null, "어떻게 확인했나요? "), check)
    : h("p", { class: "audit-scope" }, scope);
  const content = details
    ? evidenceDetails(id,
      h("summary", null,
        h("span", null,
          h("span", { class: "audit-row-title" }, question),
          h("span", { class: "audit-row-counts" }, evidence)),
        label),
      note,
      details)
    : h("div", { class: "audit-step-description" },
      h("header", null, h("h3", null, question), label),
      h("p", { class: "audit-evidence-summary" }, evidence),
      note);
  return h("li", { class: details ? "audit-step has-accordion" : "audit-step", "data-state": state },
    h("div", { class: "audit-step-content" }, content));
}

const hex = (value: bigint) => `0x${value.toString(16)}`;
const amount = (value: bigint) => `${formatEther(value)} ETH`;

function seatName(snapshot: TableSnapshot, address: string): string {
  const seat = snapshot.view.seats.findIndex((wallet) => wallet.toLowerCase() === address.toLowerCase());
  return seat >= 0 ? `플레이어 ${seat + 1}` : address;
}

function checkBets(snap: TableSnapshot) {
  const { events, view } = snap;
  const actions = playerActions(snap);
  const actionRows = events.filter((event) => event.name === "ActionTaken" && event.handId === view.handId);
  const turns = new Map(events.flatMap((event) => event.name === "PhaseAdvanced" && event.handId === view.handId &&
    event.phase === PHASE.Bet ? [[event.seq, event] as const] : []));
  const acted = new Set<number>();
  const folds = new Set<number>();
  let pot = 0n;
  let amountsAgree = actions.length === actionRows.length;
  const records: EvidenceRecord[] = actions.flatMap((action) => {
    const turn = turns.get(action.seq);
    if (folds.has(action.seat) || acted.has(action.seq) || turn?.actorSeat !== action.seat ||
        action.kind > 4 || ((action.kind === 0 || action.kind === 4) && action.amount !== 0n)) amountsAgree = false;
    acted.add(action.seq);
    if (action.kind === 4) folds.add(action.seat);
    const before = pot;
    pot += action.amount;
    if (action.potAfter !== pot) amountsAgree = false;
    return [
      { event: action, label: `${roundName(action.street)} · 플레이어 ${action.seat + 1} · ${actionLabel(action)}`,
        detail: [["팟 계산", `${formatEther(before)} + ${formatEther(action.amount)} = ${amount(pot)}`],
          ["기록된 팟", amount(action.potAfter)]] },
      ...(turn ? [{ event: turn, label: `차례 기록 · 순번 ${turn.seq}`,
        detail: [["지정된 차례", `플레이어 ${turn.actorSeat + 1}`]] } satisfies EvidenceRecord] : [])
    ];
  });
  return { actionRows, amountsAgree, pot, records };
}

export function verifyStages(snap: TableSnapshot, proofsTrusted: boolean, contractChecked: boolean): HTMLElement {
  const { events, ledger, view } = snap;
  const proofsOk = proofsTrusted && !ledger.problems.length;
  const proofs = proofsOk ? ledger.verifiedProofs ?? [] : [];
  const keyCount = ledger.keys.filter(Boolean).length;
  const shuffleProofs = proofs.filter((proof) => proof.circuitId === 2);
  const board = ([1, 2, 3] as const).flatMap((street) => boardPositions(view.seatCount, street));
  const boardOpen = board.filter((index) => ledger.openings.has(index)).length;
  const dealShares = [...ledger.shares.values()].flat().length;
  const shuffles: EvidenceRecord[] = [];
  const openings: EvidenceRecord[] = [];
  const settlements: EvidenceRecord[] = [];
  for (const event of events) {
    switch (event.name) {
      case "KeyRegistered":
        shuffles.push({ event, label: `${seatName(snap, event.player)} 키 등록`, detail: [["공개키", event.pk.map(hex).join(", ")]] });
        break;
      case "DeckAccepted": {
        const key = ledger.keys[event.shufflerSeat];
        const proof = shuffleProofs.find((entry) => entry.tx === event.tx && entry.seq === event.seq);
        shuffles.push({ event, label: `플레이어 ${event.shufflerSeat + 1}의 셔플`,
          detail: [["입력 덱 해시", hex(event.prevRoot)], ["출력 덱 해시", hex(event.nextRoot)],
            ...(ledger.keyedShuffle && key && proof ? [
              ["증명과 대조한 등록 공개키", key.map((value) => hex(BigInt(value))).join(", ")],
              ["공개키와 셔플 정보를 묶은 증명 입력", hex(proof.publicSignals[5])]
            ] as const : [])] });
        break;
      }
      case "SharesPosted":
        openings.push({ event, label: `${seatName(snap, event.from)} · 조각 ${event.indices.length}개`,
          detail: [["카드 위치 (0부터)", event.indices.join(", ")]] });
        break;
      case "CardOpened":
        openings.push({ event, label: `카드 공개 · ${cardShort(event.card)}`,
          detail: [["카드 위치 (0부터)", String(event.index)], ["기록된 카드 번호", String(event.card)]] });
        break;
      case "SettlementCredited":
        settlements.push({ event, label: `${seatName(snap, event.to)} 적립`, detail: [["금액", amount(event.amount)]] });
        break;
      case "MatchCancelled":
        settlements.push({ event, label: "게임 취소", detail: [["사유 코드", String(event.reason)]] });
        break;
      case "ProtocolAborted":
        settlements.push({ event, label: "게임 중단", detail: [["사유 코드", String(event.reason)]] });
        break;
    }
  }

  const deckRecords = shuffleProofs.flatMap((proof) => {
    const event = events.find((entry) => entry.name === "DeckAccepted" && entry.tx === proof.tx && entry.seq === proof.seq);
    return event?.name === "DeckAccepted" ? [event] : [];
  });
  const shuffleVerified = proofsOk && keyCount === view.seatCount && ledger.shuffles === view.seatCount &&
    (!ledger.keyedShuffle || deckRecords.length === view.seatCount);
  const passBetweenShuffles = deckRecords.length >= 2
    ? evidenceComparison("첫 셔플이 남긴 덱 해시", hex(deckRecords[0].nextRoot),
      "두 번째 셔플이 받은 덱 해시", hex(deckRecords[1].prevRoot)) : null;
  const publicCard = events.find((event) => event.name === "CardOpened" && board.includes(event.index));
  const recoveredCard = publicCard?.name === "CardOpened" ? ledger.openings.get(publicCard.index) : undefined;
  const cardCheck = proofsOk && publicCard?.name === "CardOpened" && recoveredCard !== undefined
    ? evidenceComparison("조각을 합쳐 복원한 카드", cardShort(recoveredCard),
      "체인이 공개한 카드", cardShort(publicCard.card)) : null;
  const bets = checkBets(snap);
  const result = handResult(snap);
  const terminal = view.status >= STATUS.Settled;
  const canCompare = view.status === STATUS.Settled && proofsOk && bets.amountsAgree ? result.computed : undefined;
  const knownWinner = canCompare?.payoutsMatch && canCompare.main.length > 0 ? canCompare : undefined;
  const winners = knownWinner?.main.map((seat) => `플레이어 ${seat + 1}`).join(", ");
  const mismatch = canCompare?.payoutsMatch === false;
  const endLabel = view.status === STATUS.Cancelled ? "게임이 취소됐습니다."
    : view.status === STATUS.Aborted ? "게임이 도중에 종료됐습니다."
      : view.status === STATUS.Settled ? "온체인에 정산이 기록됐습니다." : "아직 정산되지 않았습니다.";
  const endScope = mismatch ? "브라우저로 재계산한 금액과 테이블의 정산 기록이 다릅니다."
    : knownWinner?.byFold ? "마지막으로 남은 플레이어에게 팟이 배정됐는지 다시 계산했습니다."
      : knownWinner ? "공개 카드로 족보와 팟 배분을 다시 계산해 참가자별 적립액을 대조했습니다."
        : "종료와 적립 내역은 원본 거래에서 확인할 수 있습니다. 정산을 비교할 수 있는 범위는 공개 카드와 종료 사유에 따라 달라집니다.";

  const shuffleRecords = evidenceTransactions("shuffle", shuffles, proofs.filter((proof) => proof.circuitId === 1 || proof.circuitId === 2));
  const cardRecords = evidenceTransactions("cards", openings, proofs.filter((proof) => proof.circuitId === 3));
  const betRecords = evidenceTransactions("bets", bets.records, []);
  const settlementRecords = evidenceTransactions("settlement", settlements, []);

  const proofExample = proofsOk && publicCard?.name === "CardOpened" && recoveredCard === publicCard.card
    ? proofCardExample(publicCard, recoveredCard, cardRecords) : null;

  return h("section", { class: "audit-report", "aria-labelledby": "audit-title" },
    proofExample,
    h("div", { class: "audit-report-head" },
      h("h2", { id: "audit-title" }, "이 핸드에서 확인한 것"),
      h("p", null, "질문을 열면 브라우저가 무엇을 확인했고 어떤 거래를 읽었는지 볼 수 있어요.")),
    h("ol", { class: "audit-steps" },
      step("shuffle",
        shuffleVerified ? "proof" : shuffles.length ? "review" : "missing",
        shuffleVerified
          ? ledger.keyedShuffle ? `등록 키로 만든 순서 ${ledger.shuffles}건 확인`
            : `카드 보존·재암호화 ${ledger.shuffles}건 확인`
          : `키 소유 ${keyCount}/${view.seatCount}명 · 검증된 셔플 ${ledger.shuffles}/${view.seatCount}회`,
        ledger.keyedShuffle ? "카드 52장이 모두 보존됐는지, 이번 핸드에서 등록 키로 정해진 순서를 따랐는지 확인합니다."
          : "이전 덱의 카드 52장이 모두 보존됐고 재암호화됐는지 확인합니다.",
        shuffleRecords ? [
          h("p", null, "덱 해시는 암호화된 카드 묶음의 지문입니다. 브라우저는 실제 카드 묶음에서 해시를 다시 계산해 거래의 입력과 출력에 대조합니다. 앞 셔플의 출력 덱은 다음 셔플의 입력 덱이 됩니다."),
          ...(passBetweenShuffles ? [passBetweenShuffles] : []),
          ledger.keyedShuffle && shuffleVerified ? h("section", { class: "audit-shuffle-rule", "aria-labelledby": "shuffle-rule-title" },
            h("h4", { id: "shuffle-rule-title" }, "카드 순서는 어떻게 확인했나요?"),
            h("ol", null,
              h("li", null, "체인에서 셔플을 제출한 사람의 등록 공개키를 가져왔어요."),
              h("li", null, "등록 공개키에 대응하는 비밀키와 매치 번호, 핸드 번호, 좌석 등으로 정해진 순서를 계산했는지 증명으로 확인했어요."),
              h("li", null, "그 순서에 맞춰 이전 덱의 52장을 다시 암호화했는지 확인했어요.")),
            h("p", null, "검증에는 공개키와 덱 해시가 쓰여요. 카드 순서와 비밀키는 공개되지 않아요."),
            h("p", null, "검증 범위는 등록 키에서 순서를 만드는 과정까지예요. 미공개 카드 순서를 보호하려면 적어도 한 사람이 키를 안전하게 생성하고 비밀로 유지해야 해요."))
            : !ledger.keyedShuffle ? h("p", null, "이 버전은 카드 보존과 재암호화를 확인합니다. 카드 순서를 뽑은 방식은 확인 범위 밖이에요.") : null,
          shuffleRecords
        ] : undefined),
      step("cards", openings.length ? proofsOk ? "proof" : "review" : "missing",
        openings.length ? proofsOk
          ? `공개 카드 ${ledger.openings.size}장 확인 · 공용 카드 ${boardOpen}장 포함`
          : `복호화 조각 ${dealShares}개 · 공개 카드 ${ledger.openings.size}장 (공용 ${boardOpen}장)` : "배분이나 공개 기록이 아직 없습니다.",
        "해당 카드의 공개에 쓰인 조각을 검증하고, 공개된 카드가 그 조각으로 복원되는지 확인합니다.",
        cardRecords ? [
          h("p", null, "참가자 한 명이 제출하는 조각은 카드를 여는 데 필요한 일부입니다. 브라우저는 제출자의 등록 키와 암호화된 카드 위치를 대조한 다음, 공개 카드에 필요한 조각을 합쳐 기록된 카드와 비교합니다."),
          ...(cardCheck ? [cardCheck] : []),
          h("p", null, "공개 절차가 끝나지 않은 홀카드의 값은 결과에 표시되지 않습니다."),
          cardRecords
        ] : undefined),
      step("bets",
        bets.actionRows.length ? bets.amountsAgree && proofsOk ? contractChecked ? "matched" : "recorded"
          : proofsOk ? "mismatch" : "review" : "missing",
        bets.actionRows.length ? `행동 ${bets.actionRows.length}건${bets.amountsAgree ? ` · 모인 판돈 ${amount(bets.pot)}` : ""}` : "베팅 행동 기록이 없습니다.",
        "각 행동의 좌석을 차례 기록과 비교하고, 베팅을 순서대로 더해 거래에 기록된 팟과 대조합니다.",
        betRecords ? [
          h("p", null, "차례가 정해진 순번의 플레이어와 실제 행동한 플레이어가 같은지 확인합니다. 베팅 한도와 레이즈 조건은 테이블 계약이 적용합니다."),
          betRecords
        ] : undefined),
      step("settlement",
        mismatch ? "mismatch" : knownWinner ? "matched" : terminal ? settlements.length || contractChecked ? "recorded" : "review" : "missing",
        knownWinner ? `${knownWinner.byFold ? "폴드로 승리" : "메인 팟"} · ${winners} · 지급액 일치` : endLabel,
        endScope,
        canCompare || settlementRecords ? [
          ...(canCompare ? [payoutComparison(result.rows, canCompare.expected),
            h("p", null, "이 표는 이 핸드의 정산 기록입니다. 지갑의 인출 가능액은 세션과 지갑의 현재 상태에 따릅니다.")] : []),
          ...(settlementRecords ? [settlementRecords] : [])
        ] : undefined)));
}
