import type { TableState } from "../app/tableController";
import type { EquityInput, EquityResult } from "../analysis/equity";
import { handStrength, type HandStrength } from "../analysis/handStrength";
import { PHASE, STATUS, has } from "../chain/matchView";
import { boardPositions, holePositions } from "../crypto/positions";
import { HAND_CATEGORY_NAMES } from "../game/handLabel";
import { cardName, cardShort } from "../ui/cards";
import { h, spinner } from "../ui/h";

export function equityInput(state: TableState): EquityInput | undefined {
  const snapshot = state.snapshot;
  if (!snapshot || !state.me || state.readOnly || snapshot.ledger.problems.length) return undefined;
  const { view, duty, ledger } = snapshot;
  if (view.status !== STATUS.Active || (view.phase !== PHASE.Bet && view.phase !== PHASE.BoardShares) ||
      duty.seat === undefined || duty.seat < 0 || duty.seat >= view.seatCount ||
      view.seats[duty.seat]?.toLowerCase() !== state.me.toLowerCase() || has(view.foldedMask, duty.seat)) return undefined;
  const hole = holePositions(view.seatCount, duty.seat).map((position) =>
    state.ownCards.get(position) ?? ledger.openings.get(position));
  if (hole.some((card) => card === undefined)) return undefined;
  const positions = ([1, 2, 3] as const).map((street) => boardPositions(view.seatCount, street));
  const board: number[] = [];
  for (const street of positions) {
    const cards = street.map((position) => ledger.openings.get(position));
    if (cards.some((card) => card === undefined)) break;
    board.push(...cards as number[]);
  }
  const opponents = view.seats.filter((_, seat) => seat !== duty.seat && !has(view.foldedMask, seat)).length;
  if (!opponents) return undefined;
  return { hole: hole as number[], board, opponents };
}

const outcomes = [["단독 승리", "wins"], ["공동 1위", "ties"], ["패배", "losses"]] as const;
const countFormat = new Intl.NumberFormat("ko-KR");

function probability(count: number, trials: number, exact: boolean): string {
  if (count === 0) return exact ? "0%" : "0회 관측";
  if (count === trials) return exact ? "100%" : "전부 관측";
  const percent = 100 * count / trials;
  if (!exact && percent < 1) return "<1%";
  if (!exact && percent > 99) return ">99%";
  return `${percent.toFixed(exact ? 1 : 0)}%`;
}

function cardsUsed(cards: readonly number[]): HTMLElement[] | string {
  return cards.length ? cards.map((card) =>
    h("span", { class: "equity-card", "data-suit": card % 4, role: "img", "aria-label": cardName(card) }, cardShort(card)))
    : "아직 없음";
}

function currentHand(strength: HandStrength, boardCount: number): HTMLElement {
  const next = boardCount === 3 ? "턴" : "리버";
  return h("section", { class: "equity-current", "aria-labelledby": "equity-current-title" },
    h("div", { class: "equity-current-line" },
      h("h3", { id: "equity-current-title" }, boardCount === 0 ? "시작 패" : "현재 족보"),
      h("strong", null, strength.name)),
    boardCount === 0 ? h("p", { class: "muted" }, "플롭이 공개되면 더 높은 족보에 필요한 카드를 볼 수 있어요.")
      : boardCount === 5 ? h("p", { class: "muted" }, "공개 카드가 모두 나왔어요.")
      : strength.upgrades.length > 0 ? h("details", { class: "disclosure", "data-disclosure": "hand-upgrades" },
        h("summary", null, `${next}에서 더 높은 족보를 만드는 카드`),
        h("p", { class: "muted" }, "공개 카드 한 장으로 바로 완성되는 족보예요. 상대 패에 들어 있는 카드는 알 수 없어요."),
        h("dl", { class: "equity-draws" }, strength.upgrades.map(({ name, cards }) =>
          h("div", null, h("dt", null, `${name} · ${cards.length}장`), h("dd", null, cardsUsed(cards))))))
      : h("p", { class: "muted" }, `${next} 카드 한 장으로 완성할 수 있는 더 높은 족보가 없어요.`));
}

function handOdds(result: EquityResult, boardComplete: boolean): HTMLElement {
  const hands = HAND_CATEGORY_NAMES.map((name, category) => ({ name, count: result.handCounts[category] }))
    .filter(({ count }) => count > 0)
    .sort((left, right) => right.count - left.count);
  return h("section", { class: "equity-hand-odds", "aria-labelledby": "equity-hand-title" },
    h("h3", { id: "equity-hand-title" }, boardComplete ? "내 최종 족보" : "내 최종 족보 확률"),
    h("p", null, boardComplete ? "공개 카드가 모두 나와 족보가 확정됐어요."
      : "리버에서 내 카드와 공개 카드 7장 중 가장 강한 5장의 족보예요."),
    h("dl", { class: "equity-hand-rows" }, hands.map(({ name, count }) =>
      h("div", null, h("dt", null, name),
        h("dd", null,
          boardComplete ? null : h("meter", { min: 0, max: result.trials, value: count, "aria-hidden": "true" }),
          h("span", null, probability(count, result.trials, boardComplete || result.exact)))))));
}

function equityDetails(input: EquityInput, result: EquityResult | undefined): HTMLElement {
  const comparison = result && `${countFormat.format(result.trials)}${result.exact ? "가지 전수 비교" : "회 무작위 비교"}`;
  const evidence = h("section", { class: "equity-evidence", "aria-labelledby": "equity-evidence-title" },
    h("h3", { id: "equity-evidence-title" }, comparison || "계산에 쓴 카드"),
    h("dl", { class: "equity-inputs" },
      h("div", null, h("dt", null, "내 카드"), h("dd", null, cardsUsed(input.hole))),
      h("div", null, h("dt", null, "공개 카드"), h("dd", null, cardsUsed(input.board)))),
    h("p", null, result?.exact
      ? `남은 ${52 - input.hole.length - input.board.length}장으로 만들 수 있는 상대 패를 모두 비교했어요.`
      : "폴드하지 않은 상대의 패와 남은 공개 카드를 덱에서 같은 확률로, 중복 없이 뽑아요."),
    result ? h("dl", { class: "equity-counts" }, outcomes.map(([label, key]) =>
      h("div", null, h("dt", null, label), h("dd", null, `${countFormat.format(result[key])}회`)))) : null,
    result ? h("p", null, "횟수를 전체로 나눈 뒤 반올림했어요. 최고 족보가 같으면 공동 1위예요.") : null);

  return h("details", { class: "disclosure", "data-disclosure": "equity-method" },
    h("summary", null, "계산 근거와 족보 확률"),
    h("div", { class: result ? "equity-detail with-odds" : "equity-detail" },
      evidence, result ? handOdds(result, input.board.length === 5) : null));
}

export function tableEquity(onChange: () => void) {
  let key = "";
  let worker: Worker | undefined;
  let result: EquityResult | undefined;
  let strength: HandStrength | undefined;
  let unavailable = false;
  const stop = () => {
    worker?.terminate();
    worker = undefined;
    result = undefined;
    strength = undefined;
    unavailable = false;
    key = "";
  };
  return {
    stop,
    render(state: TableState): HTMLElement | null {
      const input = equityInput(state);
      if (!input) {
        stop();
        return null;
      }
      const next = JSON.stringify([state.me, state.matchId, state.snapshot?.view.handId.toString(), input]);
      if (key !== next) {
        stop();
        key = next;
        strength = handStrength(input.hole, input.board);
        try {
          const job = new Worker(new URL("../analysis/equityWorker.ts", import.meta.url), { type: "module" });
          worker = job;
          job.onmessage = ({ data }: MessageEvent<EquityResult>) => {
            if (worker !== job) return;
            result = data;
            job.terminate();
            worker = undefined;
            onChange();
          };
          job.onerror = () => {
            if (worker !== job) return;
            unavailable = true;
            job.terminate();
            worker = undefined;
            onChange();
          };
          job.postMessage(input);
        } catch {
          worker?.terminate();
          worker = undefined;
          unavailable = true;
        }
      }
      const size = input.board.length;
      const street = size === 5 ? "리버" : size === 4 ? "턴" : size === 3 ? "플롭" : "프리플롭";
      const calculated = result;
      const method = calculated ? calculated.exact ? " · 전수 계산" : " · 근사치" : "";
      return h("aside", { class: "table-equity", "aria-labelledby": "equity-title" },
        h("div", { class: "equity-heading" },
          h("h2", { id: "equity-title" }, "카드 확률"),
          h("span", null, `${street} · 상대 ${input.opponents}명${method}`)),
        strength ? currentHand(strength, size) : null,
        calculated ? h("dl", { class: "equity-values" }, outcomes.map(([name, key]) => {
          const value = probability(calculated[key], calculated.trials, calculated.exact);
          return h("div", null, h("dt", null, name),
            h("dd", { class: value.endsWith("%") ? undefined : "equity-observation" }, value));
        })) :
          h("p", { class: "muted small", role: "status" },
            unavailable ? "지금은 확률을 계산할 수 없습니다." : [spinner(), "카드 확률 계산 중"]),
        equityDetails(input, calculated));
    }
  };
}
