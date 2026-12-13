import { formatEther } from "viem";
import { PHASE, STATUS, has } from "../chain/matchView";
import { boardPositions, holePositions } from "../crypto/positions";
import { bestHand, compareHands, type HandLabel } from "../game/handLabel";
import type { TableSnapshot } from "../app/tableController";
import { playerActions, seatName } from "./tableHistory";
import { eth } from "../app/helpers";
import { faceCard, slotCard } from "../ui/cards";
import { h } from "../ui/h";

const ZERO = "0x0000000000000000000000000000000000000000";

interface SeatResult {
  seat: number;
  cards?: number[];
  hand?: HandLabel;
  folded: boolean;
  payout: bigint;
  net: bigint;
}

function bestSeats(rows: readonly SeatResult[]): number[] {
  let best: HandLabel | undefined;
  let seats: number[] = [];
  for (const { hand, seat } of rows) {
    if (!hand) return [];
    const comparison = best ? compareHands(hand, best) : 1;
    if (comparison > 0) { best = hand; seats = [seat]; }
    else if (comparison === 0) seats.push(seat);
  }
  return seats;
}

function potWinners(snap: TableSnapshot, rows: readonly SeatResult[]) {
  const { view, ledger } = snap;
  if (ledger.problems.length || (view.status !== STATUS.Settled && view.status !== STATUS.Active) || view.phase !== PHASE.HandDone) return;
  const live = rows.filter((row) => !row.folded);
  if (!live.length || live.length > 1 && live.some((row) => !row.hand)) return;
  const committed = rows.map(() => 0n);
  let pot = 0n;
  let folded = 0;
  for (const action of playerActions(snap)) {
    committed[action.seat] += action.amount;
    pot += action.amount;
    if (action.kind === 4) folded |= 1 << action.seat;
    if (pot !== action.potAfter || committed[action.seat] > view.stakeWei) return;
  }
  if (folded !== view.foldedMask || (view.status === STATUS.Active && view.pot !== pot)) return;
  const expected = committed.map((amount) => view.stakeWei - amount);
  const main: number[] = [];
  const side = new Set<number>();
  const add = (seats: readonly number[], amount: bigint) => {
    const count = BigInt(seats.length);
    seats.forEach((seat, i) => { expected[seat] += amount / count + (BigInt(i) < amount % count ? 1n : 0n); });
  };
  if (live.length === 1) {
    main.push(live[0].seat);
    add(main, pot);
  } else {
    let previous = 0n;
    while (previous < view.stakeWei) {
      const contributors = rows.filter(({ seat }) => committed[seat] > previous);
      if (!contributors.length) break;
      const level = contributors.reduce((min, { seat }) => committed[seat] < min ? committed[seat] : min, view.stakeWei);
      const winners = contributors.length > 1 ? bestSeats(contributors.filter((row) => !row.folded)) : [];
      add(winners.length ? winners : contributors.map(({ seat }) => seat), (level - previous) * BigInt(contributors.length));
      if (winners.length && previous === 0n) main.push(...winners);
      else winners.forEach((seat) => side.add(seat));
      previous = level;
    }
    if (pot === 0n) main.push(...bestSeats(live));
  }
  const payoutsMatch = rows.every(({ seat, payout }) => payout === expected[seat]);
  return { main, side, pot, byFold: live.length === 1, expected, payoutsMatch };
}

export function handResult(snap: TableSnapshot) {
  const { view, ledger } = snap;
  const n = view.seatCount;
  const board = ([1, 2, 3] as const).flatMap((street) => boardPositions(n, street)).map((index) => ledger.openings.get(index));
  const boardComplete = board.every((card) => card !== undefined);
  const paid = new Map<string, bigint>();
  for (const credit of ledger.credits) {
    const to = credit.to.toLowerCase();
    paid.set(to, (paid.get(to) ?? 0n) + credit.amount);
  }
  const rows = view.seats.map((address, seat): SeatResult => {
    const cards = holePositions(n, seat).map((index) => ledger.openings.get(index));
    const shown = cards.every((card) => card !== undefined) ? cards : undefined;
    const hand = shown && boardComplete ? bestHand([...board, ...shown]) : undefined;
    const payout = paid.get(address.toLowerCase()) ?? 0n;
    return { seat, cards: shown, hand, folded: has(view.foldedMask, seat), payout, net: payout - (has(view.fundedMask, seat) ? view.stakeWei : 0n) };
  });
  const computed = potWinners(snap, rows);
  const winners = computed && (view.status !== STATUS.Settled || computed.payoutsMatch) ? computed : undefined;
  return { board, rows, computed, winners, unallocated: paid.get(ZERO) ?? 0n };
}

export function resultHeading(snap: TableSnapshot, outcome: ReturnType<typeof handResult>) {
  const { view, duty } = snap;
  const { winners, rows } = outcome;
  if (view.status === STATUS.Active && !winners) {
    return { title: "정산하고 있어요", line: "핸드 결과를 체인에 기록하는 중", tone: "pending" };
  }
  if (view.status === STATUS.Aborted) return { title: "게임이 중단됐어요", tone: "neutral" };
  if (view.status === STATUS.Cancelled) return { title: "게임이 취소되었습니다", tone: "neutral" };
  if (!winners) return { title: "이번 핸드의 정산이 끝났습니다", tone: "neutral" };
  const { main, side, byFold, pot } = winners;
  const names = main.map((seat) => seatName(seat, duty.seat)).join(" · ");
  const hand = main.length > 0 && rows[main[0]].hand?.name;
  const line = main.length ? `${byFold ? "폴드로 승리" : pot ? "메인 팟" : "쇼다운 1위"} · ${names}${hand ? ` · ${hand}` : ""}` : undefined;
  if (duty.seat === undefined) return { title: main.length > 1 ? "공동 승리" : "핸드 종료", line, tone: "neutral" };
  if (main.includes(duty.seat)) return { title: main.length > 1 ? "공동 승리!" : "승리했어요!", line, tone: "win" };
  if (side.has(duty.seat)) return { title: "사이드 팟을 이겼어요", line, tone: "win" };
  if (rows[duty.seat].folded) return { title: "폴드로 마쳤어요", line, tone: "neutral" };
  if (!main.length) return { title: "핸드 종료", line, tone: "neutral" };
  return { title: "이번 핸드는 패배", line, tone: "loss" };
}

export function resultCards(snap: TableSnapshot, { rows, winners, board }: ReturnType<typeof handResult>): HTMLElement | null {
  const { duty } = snap;
  const main = winners?.main ?? [];
  const pattern = main.length === 1 ? rows[main[0]].hand?.best : undefined;
  if (!board.some((card) => card !== undefined) && !winners) return null;
  return h("div", { class: "hand-recap" },
    board.some((card) => card !== undefined) ? h("div", { class: "board result-board", "aria-label": "공용 카드" },
      board.map((card, i) => {
        const node = card === undefined ? slotCard("sm") : faceCard(card, "sm", { highlight: pattern?.includes(card) });
        node.dataset.recap = `board-${i}`;
        return node;
      })) : null,
    h("ul", { class: "result-seats", "aria-label": "참가자 결과" }, rows.map((row) => {
      const win = main.includes(row.seat);
      const side = winners?.side.has(row.seat);
      const label = win ? (main.length > 1 ? "공동 승리" : "승리") : side ? "사이드 팟" : row.folded ? "폴드"
        : winners && main.length > 0 ? "패배" : undefined;
      return h("li", { class: `result-seat${win || side ? " winner" : ""}`, "data-result-seat": String(row.seat) },
        h("strong", null, seatName(row.seat, duty.seat)),
        row.cards ? h("div", { class: "result-hole", "aria-label": "공개 카드" }, row.cards.map((card, i) => {
          const node = faceCard(card, "sm", { highlight: win && pattern?.includes(card) });
          node.dataset.recap = `${row.seat}-${i}`;
          return node;
        })) : null,
        label ? h("span", { class: "result-seat-label" }, label) : null,
        row.hand ? h("span", { class: "result-hand-name" }, row.hand.name) : null
      );
    }))
  );
}

export function handPayout(row: SeatResult, pending: boolean): HTMLElement {
  return h("div", { class: "hand-payout" },
    h("div", null, h("span", null, pending ? "이번 핸드 · 지급 예정" : "이번 핸드 · 지급액"),
      h("strong", { title: `${formatEther(row.payout)} ETH` }, `${eth(row.payout)} ETH`)),
    h("div", null, h("span", null, "예치금 대비 손익"),
      h("strong", { class: row.net > 0n ? "pos" : row.net < 0n ? "neg" : "", title: `${formatEther(row.net)} ETH` },
        `${row.net > 0n ? "+" : ""}${eth(row.net)} ETH`))
  );
}
