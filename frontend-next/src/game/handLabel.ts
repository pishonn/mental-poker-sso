// Display-only hand names for opened cards (card = rank*4 + suit, rank 0..12 =
// 2..A). Mirrors PokerHandRank.score for presentation. Payouts come from
// the on-chain SettlementCredited records.
export const HAND_CATEGORY_NAMES = ["하이 카드", "원 페어", "투 페어", "트리플", "스트레이트", "플러시", "풀 하우스", "포카드", "스트레이트 플러시"] as const;

function fiveCardRank(cards: readonly number[]): number[] {
  const counts = new Map<number, number>();
  for (const card of cards) {
    const rank = Math.floor(card / 4) + 2;
    counts.set(rank, (counts.get(rank) ?? 0) + 1);
  }
  const ranks = [...counts.keys()].sort((a, b) => b - a);
  const groups = [...counts].sort(([a, x], [b, y]) => y - x || b - a);
  const [largest, second] = groups.map(([, count]) => count);
  const byMultiplicity = groups.map(([rank]) => rank);
  const flush = cards.every((card) => card % 4 === cards[0] % 4);
  const wheel = ranks.join(",") === "14,5,4,3,2";
  const straight = ranks.length === 5 && (wheel || ranks[0] - ranks[4] === 4) ? (wheel ? 5 : ranks[0]) : 0;
  if (flush && straight) return [8, straight];
  if (largest === 4) return [7, ...byMultiplicity];
  if (largest === 3 && second === 2) return [6, ...byMultiplicity];
  if (flush) return [5, ...ranks];
  if (straight) return [4, straight];
  if (largest === 3) return [3, ...byMultiplicity];
  if (largest === 2) return [second === 2 ? 2 : 1, ...byMultiplicity];
  return [0, ...ranks];
}

function compare(left: readonly number[], right: readonly number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const d = (left[i] ?? -1) - (right[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

export interface HandLabel {
  category: number;
  name: string;
  rank: readonly number[];
  /** The five cards that make the hand. */
  best: number[];
}

/** Best five of the five to seven distinct cards currently visible to a player. */
export function bestHand(cards: readonly number[]): HandLabel | undefined {
  if (cards.length < 5 || cards.length > 7 || new Set(cards).size !== cards.length ||
      !cards.every((c) => Number.isInteger(c) && c >= 0 && c < 52)) return undefined;
  let best: number[] = [-1];
  let bestCards: number[] = [];
  const consider = (five: number[]) => {
    const rank = fiveCardRank(five);
    if (compare(rank, best) > 0) {
      best = rank;
      bestCards = five;
    }
  };
  if (cards.length === 5) consider([...cards]);
  else {
    for (let first = 0; first < cards.length; first++) {
      if (cards.length === 6) consider(cards.filter((_, index) => index !== first));
      else for (let second = first + 1; second < cards.length; second++) {
        consider(cards.filter((_, index) => index !== first && index !== second));
      }
    }
  }
  return { category: best[0], name: HAND_CATEGORY_NAMES[best[0]], rank: best, best: bestCards };
}

export function compareHands(left: HandLabel, right: HandLabel): number {
  return compare(left.rank, right.rank);
}
