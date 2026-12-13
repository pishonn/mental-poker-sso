import assert from "node:assert/strict";
import { test } from "node:test";
import { bestHoldemRank, holdemWinners } from "./holdem-oracle.mjs";

test("independent five-card oracle covers all categories and tie-break boundaries", () => {
  const cases = [
    [[48, 44, 40, 36, 32, 1, 7], [8, 14]],
    [[48, 49, 50, 51, 44, 45, 3], [7, 14, 13]],
    [[48, 49, 50, 44, 45, 46, 3], [6, 14, 13]],
    [[48, 44, 24, 8, 4, 5, 41], [5, 14, 13, 8, 4, 3]],
    [[48, 1, 6, 11, 12, 21, 39], [4, 5]],
    [[48, 1, 6, 11, 12, 17, 39], [4, 6]],
    [[48, 49, 50, 44, 40, 11, 1], [3, 14, 13, 12]],
    [[48, 49, 44, 45, 40, 41, 3], [2, 14, 13, 12]],
    [[48, 49, 44, 40, 32, 23, 1], [1, 14, 13, 12, 10]],
    [[48, 45, 42, 32, 25, 19, 0], [0, 14, 13, 12, 10, 8]]
  ];
  for (const [cards, expected] of cases) {
    assert.deepEqual(bestHoldemRank(cards), expected);
    assert.deepEqual(bestHoldemRank([...cards].reverse()), expected);
  }
  assert.deepEqual(holdemWinners([48, 44, 40, 36, 32], [
    { seat: 0, holes: [1, 7] }, { seat: 2, holes: [23, 19] }
  ]), [0, 2]);
  assert.throws(() => bestHoldemRank([0, 0, 4, 5, 6, 7, 8]));
  assert.throws(() => bestHoldemRank([0, 4, 5, 6, 7, 8, 255]));
});
