import { bestHand, compareHands, HAND_CATEGORY_NAMES } from "../game/handLabel";

export interface EquityInput {
  hole: readonly number[];
  board: readonly number[];
  opponents: number;
}

export interface EquityResult {
  wins: number;
  ties: number;
  losses: number;
  trials: number;
  exact: boolean;
  /** Count of trials where the player's best five cards made each category. */
  handCounts: number[];
}

export function calculateEquity({ hole, board, opponents }: EquityInput, samples = 3000, random = Math.random): EquityResult {
  const known = new Set([...hole, ...board]);
  if (hole.length !== 2 || ![0, 3, 4, 5].includes(board.length) || known.size !== hole.length + board.length ||
      [...known].some((card) => !Number.isInteger(card) || card < 0 || card >= 52) ||
      !Number.isInteger(opponents) || opponents < 1 || opponents > 3 || !Number.isInteger(samples) || samples < 1) {
    throw new RangeError("Invalid hold'em equity input");
  }

  const remaining = Array.from({ length: 52 }, (_, card) => card).filter((card) => !known.has(card));
  const missing = 5 - board.length;
  const draws = missing + 2 * opponents;
  const result: EquityResult = {
    wins: 0, ties: 0, losses: 0, trials: 0, exact: missing === 0 && opponents === 1,
    handCounts: HAND_CATEGORY_NAMES.map(() => 0)
  };
  const evaluate = (completedBoard: readonly number[], opponentCards: readonly number[]) => {
    const own = bestHand([...completedBoard, ...hole])!;
    let tied = false;
    result.trials++;
    result.handCounts[own.category]++;
    for (let seat = 0; seat < opponents; seat++) {
      const other = bestHand([...completedBoard, opponentCards[2 * seat], opponentCards[2 * seat + 1]])!;
      const comparison = compareHands(own, other);
      if (comparison < 0) {
        result.losses++;
        return;
      }
      tied ||= comparison === 0;
    }
    if (tied) result.ties++;
    else result.wins++;
  };

  if (result.exact) {
    for (let first = 0; first < remaining.length - 1; first++) {
      for (let second = first + 1; second < remaining.length; second++) {
        evaluate(board, [remaining[first], remaining[second]]);
      }
    }
  } else {
    for (let trial = 0; trial < samples; trial++) {
      // Partial Fisher–Yates: every trial deals without replacement, even when
      // multiple opponents and the remainder of the board need cards.
      for (let i = 0; i < draws; i++) {
        const next = i + Math.floor(random() * (remaining.length - i));
        [remaining[i], remaining[next]] = [remaining[next], remaining[i]];
      }
      evaluate([...board, ...remaining.slice(0, missing)], remaining.slice(missing, draws));
    }
  }
  return result;
}
