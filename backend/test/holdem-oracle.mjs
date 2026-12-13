import assert from "node:assert/strict";

function fiveCardRank(cards) {
  const counts = new Map();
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

function compare(left, right) {
  for (const [i, rank] of left.entries()) {
    if (rank !== right[i]) return rank - right[i];
  }
  return 0;
}

export function bestHoldemRank(cards) {
  assert.equal(cards.length, 7);
  assert.equal(new Set(cards).size, 7);
  assert.ok(cards.every((card) => Number.isInteger(card) && card >= 0 && card < 52));
  let best = [-1];
  // Omitting two cards enumerates all 21 exact five-card hands.
  for (let first = 0; first < 6; first++) {
    for (let second = first + 1; second < 7; second++) {
      const rank = fiveCardRank(cards.filter((_, index) => index !== first && index !== second));
      if (compare(rank, best) > 0) best = rank;
    }
  }
  return best;
}

export function holdemWinners(board, contenders) {
  let best = [-1];
  let winners = [];
  for (const { seat, holes } of contenders) {
    const rank = bestHoldemRank([...board, ...holes]);
    const order = compare(rank, best);
    if (order > 0) {
      best = rank;
      winners = [seat];
    } else if (order === 0) {
      winners.push(seat);
    }
  }
  return winners;
}
