import { bestHand, HAND_CATEGORY_NAMES } from "../game/handLabel";

export type HandStrength = {
  name: string;
  upgrades: { name: string; cards: number[] }[];
};

/** Classifies each unseen next community card by the best category it immediately makes. */
export function handStrength(hole: readonly number[], board: readonly number[]): HandStrength | undefined {
  if (hole.length !== 2 || ![0, 3, 4, 5].includes(board.length)) return undefined;
  const cards = [...hole, ...board];
  const known = new Set(cards);
  if (known.size !== cards.length || cards.some((card) => !Number.isInteger(card) || card < 0 || card >= 52)) return undefined;

  if (board.length === 0) {
    const pair = (hole[0] >> 2) === (hole[1] >> 2);
    return { name: pair ? "포켓 페어" : "하이 카드", upgrades: [] };
  }
  const current = bestHand(cards)!;
  if (board.length === 5) return { name: current.name, upgrades: [] };

  const groups = HAND_CATEGORY_NAMES.map((): number[] => []);
  for (let card = 51; card >= 0; card--) {
    if (known.has(card)) continue;
    const next = bestHand([...cards, card])!;
    if (next.category > current.category) groups[next.category].push(card);
  }
  return {
    name: current.name,
    upgrades: groups.map((cards, index) => ({ name: HAND_CATEGORY_NAMES[index], cards }))
      .filter(({ cards }) => cards.length > 0).reverse()
  };
}
