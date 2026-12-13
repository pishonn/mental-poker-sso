// Playing cards (card = rank*4 + suit; rank 0..12 = 2..A; suit ♣♦♥♠). Only
// cards this browser verified (public openings) or decrypted itself (own hole
// cards) are ever drawn face up; everything else is a back or an empty slot.
import { h } from "./h";

const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const SUITS = [
  { s: "♣", name: "클로버", red: false },
  { s: "♦", name: "다이아몬드", red: true },
  { s: "♥", name: "하트", red: true },
  { s: "♠", name: "스페이드", red: false }
];

export function cardName(card: number): string {
  return `${SUITS[card & 3].name} ${RANKS[card >> 2]}`;
}

export function cardShort(card: number): string {
  return RANKS[card >> 2] + SUITS[card & 3].s;
}

export type CardSize = "sm" | "md" | "lg";

export function faceCard(card: number, size: CardSize = "md", opts: { highlight?: boolean; dim?: boolean } = {}): HTMLElement {
  const rank = RANKS[card >> 2];
  const suit = SUITS[card & 3];
  return h(
    "div",
    {
      class: `pcard face ${size}${suit.red ? " red" : ""}${opts.highlight ? " hl" : ""}${opts.dim ? " dim" : ""}`,
      role: "img",
      "aria-label": cardName(card)
    },
    h("span", { class: "idx", "aria-hidden": "true" }, h("b", null, rank), h("i", null, suit.s)),
    h("span", { class: "pip", "aria-hidden": "true" }, suit.s),
    h("span", { class: "idx rot", "aria-hidden": "true" }, h("b", null, rank), h("i", null, suit.s))
  );
}

export function backCard(size: CardSize = "md", label = "비공개 카드"): HTMLElement {
  return h("div", { class: `pcard back ${size}`, role: "img", "aria-label": label });
}

export function slotCard(size: CardSize = "md", label = "아직 공개되지 않은 카드"): HTMLElement {
  return h("div", { class: `pcard slot ${size}`, role: "img", "aria-label": label });
}
