import type { TableRecovery } from "../app/tableController";
import { PHASE, STATUS } from "../chain/matchView";
import { h } from "../ui/h";
import { actionLabel, seatName, type PlayerAction } from "./tableHistory";

const streets = ["프리플롭", "플롭", "턴", "리버"];

function stepLabel(recovery: TableRecovery, lastAction?: PlayerAction): string {
  const view = recovery.snapshot?.view;
  const stage = recovery.stage ?? (view?.status === STATUS.None ? "opening" :
    view?.phase === PHASE.KeyReg ? "keys" : view?.phase === PHASE.Shuffle ? "shuffle" :
      view?.phase === PHASE.HoleShares || view?.phase === PHASE.BoardShares ? "cards" :
        view?.phase === PHASE.Bet ? "betting" : view?.phase === PHASE.Showdown ? "showdown" : "transaction");
  switch (stage) {
    case "opening": return "매치 개설 기록 복구";
    case "keys": return "게임 키 등록 복구";
    case "shuffle": return "셔플 증명 복구";
    case "cards": return view && view.street > 0 && streets[view.street]
      ? `${streets[view.street]} 카드 공개 복구` : "카드 배분 기록 복구";
    case "betting": {
      const street = streets[lastAction?.street ?? view?.street ?? 0];
      return street ? `${street} 베팅 기록 복구` : "베팅 기록 복구";
    }
    case "showdown": return "쇼다운 공개 기록 복구";
    case "timeout": return "시간 초과 처리 복구";
    case "settlement": return "승패와 정산 기록 복구";
    default: return "게임 거래를 다시 반영하는 중";
  }
}

export function recoveryNote(recovery: TableRecovery, lastAction?: PlayerAction): HTMLElement {
  const blocked = recovery.state === "blocked";
  const checking = recovery.state === "checking";
  const total = recovery.total ?? 0;
  const completed = recovery.completed ?? 0;
  const hasCount = total > 0 && !checking;
  const title = blocked ? "게임 복구를 멈췄어요" : checking ? "게임 기록을 확인하고 있어요" : "게임을 복구하고 있어요";
  const detail = blocked
    ? recovery.reason === "history_changed" ? "새 체인의 기록이 이전 게임과 달라요." : "이전 거래를 현재 체인에서 처리할 수 없어요."
    : checking ? "새 체인의 최신 기록을 확인하고 있어요." : undefined;
  const ring = h("span", {
    class: `recovery-ring${hasCount ? " measured" : ""}${blocked ? " stopped" : ""}`, "aria-hidden": "true"
  }, h("span", null, blocked ? "!" : hasCount ? `${completed}/${total}` : null));
  if (hasCount) ring.style.setProperty("--replay-fill", `${Math.min(100, completed * 100 / total)}%`);
  const view = recovery.snapshot;
  const latestAction = view && lastAction && lastAction.block === view.head.number && (completed > 0 || !hasCount)
    ? `${seatName(lastAction.seat, view.duty.seat)} · ${actionLabel(lastAction)}` : undefined;
  return h("section", { class: "game-recovery", role: "status", "aria-live": "polite", "aria-atomic": "true" },
    ring,
    h("div", { class: "recovery-copy" },
      h("h2", null, title),
      h("p", { class: "recovery-step" }, detail ?? stepLabel(recovery, latestAction ? lastAction : undefined)),
      !blocked && !checking && latestAction ? h("p", { class: "recovery-action" }, latestAction) : null,
      hasCount ? h("span", { class: "sr-only" }, `${total}건 중 ${completed}건 반영`) : null
    )
  );
}
