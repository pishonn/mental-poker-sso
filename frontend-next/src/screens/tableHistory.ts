import { PHASE, seatOf } from "../chain/matchView";
import type { TableEvent } from "../chain/events";
import type { TableSnapshot } from "../app/tableController";
import { eth } from "../app/helpers";

export type PlayerAction = Extract<TableEvent, { name: "ActionTaken" }> & { seat: number; street: number };

export function playerActions({ view, ledger, events }: TableSnapshot): PlayerAction[] {
  if (ledger.problems.length) return [];
  const rounds = new Map<number, number>();
  const actions: PlayerAction[] = [];
  for (const event of events) {
    if (event.name === "PhaseAdvanced" && event.handId === view.handId && event.phase === PHASE.Bet) {
      rounds.set(event.seq, event.street);
    }
    if (event.name !== "ActionTaken" || event.handId !== view.handId || event.seq >= view.seq) continue;
    const seat = seatOf(view, event.player);
    const street = rounds.get(event.seq);
    if (seat !== undefined && street !== undefined) actions.push({ ...event, seat, street });
  }
  return actions;
}

export function actionLabel({ kind, amount }: PlayerAction): string {
  const label = ["체크", "베팅", "콜", "레이즈", "폴드"][kind] ?? "베팅 행동";
  return amount > 0n ? `${label} ${eth(amount)} ETH` : label;
}

export function seatName(seat: number, mine: number | undefined): string {
  return seat === mine ? "나" : `플레이어 ${seat + 1}`;
}
