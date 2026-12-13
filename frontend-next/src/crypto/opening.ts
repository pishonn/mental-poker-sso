// Card openings recomputed in the browser. The contract opens a public card
// with PokerBabyJub.openCard (S minus one share per seat, matched against
// (card+1)*Base8). The client does not trust the CardOpened log for that: it
// takes the shares whose ProofAccepted entries already passed ProverCore.audit
// against trusted state, checks that exactly one share per seat is present,
// opens the card itself and compares. Only then is a card shown as public.
//
// Own hole cards are opened locally from the other seats' shares and the
// browser's own share x*R, which is never published before showdown.
import { decodePoint, isIdentity } from "./babyjub";
import type { Ciphertext, PointDec, ProtocolMath } from "./protocol";
import { checkSeat, checkSeatCount, classifyPosition, holePositions } from "./positions";
import { DECK_SIZE } from "./spec";

/** A share whose decryptShare proof has been audited for (seat, index). */
export interface AuditedShare {
  seat: number;
  share: PointDec;
}

export type OpeningRejection =
  | "duplicate-seat"
  | "unknown-seat"
  | "invalid-share"
  | "unused-position"
  | "premature-claim"
  | "no-card"
  | "card-mismatch"
  | "invalid-claim";

export type OpeningAudit =
  | { status: "pending"; missingSeats: number[] }
  | { status: "opened"; card: number }
  | { status: "rejected"; reason: OpeningRejection };

export interface OpeningInput {
  seatCount: number;
  index: number;
  ciphertext: Ciphertext;
  shares: readonly AuditedShare[];
  /** Card number from a CardOpened log, if the contract has reported one. */
  claimedCard?: unknown;
}

function seatSet(
  seatCount: number,
  shares: readonly AuditedShare[]
): Set<number> | "duplicate-seat" | "unknown-seat" | "invalid-share" {
  if (!Array.isArray(shares)) return "unknown-seat";
  const seen = new Set<number>();
  for (const { seat, share } of shares) {
    if (typeof seat !== "number" || !Number.isInteger(seat) || seat < 0 || seat >= seatCount) return "unknown-seat";
    if (seen.has(seat)) return "duplicate-seat";
    // x*R with 0 < x < order and R != O is never the identity. The contract's
    // PokerBabyJub.openCard rejects an identity share as InvalidPoint as well.
    let identity: boolean;
    try {
      identity = isIdentity(decodePoint(share));
    } catch {
      return "invalid-share";
    }
    if (identity) return "invalid-share";
    seen.add(seat);
  }
  return seen;
}

function validClaim(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < DECK_SIZE;
}

/**
 * Public opening of a board card or a shown hole card: every seat's share,
 * including folded seats for the board and the owner's reveal for a hole card.
 */
export function auditOpening(math: ProtocolMath, input: OpeningInput): OpeningAudit {
  const n = checkSeatCount(input.seatCount);
  if (classifyPosition(n, input.index).kind === "unused") return { status: "rejected", reason: "unused-position" };
  if (input.claimedCard !== undefined && !validClaim(input.claimedCard)) return { status: "rejected", reason: "invalid-claim" };

  const seats = seatSet(n, input.shares);
  if (typeof seats === "string") return { status: "rejected", reason: seats };
  const missingSeats = Array.from({ length: n }, (_, s) => s).filter((s) => !seats.has(s));
  if (missingSeats.length > 0) {
    // A CardOpened log before every seat's audited share exists cannot have
    // been computed from verified shares.
    if (input.claimedCard !== undefined) return { status: "rejected", reason: "premature-claim" };
    return { status: "pending", missingSeats };
  }

  let card: number;
  try {
    card = math.openCard(input.ciphertext, input.shares.map((s) => s.share));
  } catch {
    return { status: "rejected", reason: "no-card" };
  }
  if (input.claimedCard !== undefined && input.claimedCard !== card) return { status: "rejected", reason: "card-mismatch" };
  return { status: "opened", card };
}

export interface OwnHoleInput {
  seatCount: number;
  seat: number;
  index: number;
  ciphertext: Ciphertext;
  /** Audited shares from the other seats only. */
  otherShares: readonly AuditedShare[];
  secret: unknown;
}

export type OwnHoleAudit =
  | { status: "pending"; missingSeats: number[] }
  | { status: "opened"; card: number }
  | {
      status: "rejected";
      reason: "not-own-position" | "own-share-supplied" | "duplicate-seat" | "unknown-seat" | "invalid-share" | "no-card";
    };

/** Local decryption of the player's own hole card; nothing here is published. */
export function decryptOwnHole(math: ProtocolMath, input: OwnHoleInput): OwnHoleAudit {
  const n = checkSeatCount(input.seatCount);
  const own = checkSeat(n, input.seat);
  if (!holePositions(n, own).includes(input.index)) return { status: "rejected", reason: "not-own-position" };
  const seats = seatSet(n, input.otherShares);
  if (typeof seats === "string") return { status: "rejected", reason: seats };
  if (seats.has(own)) return { status: "rejected", reason: "own-share-supplied" };
  const missingSeats = Array.from({ length: n }, (_, s) => s).filter((s) => s !== own && !seats.has(s));
  if (missingSeats.length > 0) return { status: "pending", missingSeats };
  try {
    return {
      status: "opened",
      card: math.decryptOwnCard(input.ciphertext, input.otherShares.map((s) => s.share), input.secret)
    };
  } catch {
    return { status: "rejected", reason: "no-card" };
  }
}

/**
 * Positions whose opened cards repeat a card number. A verified shuffle is a
 * permutation, so any repeat means the setup or a verifier is broken and the
 * table must be shown as failed verification.
 */
export function duplicateCards(opened: ReadonlyMap<number, number>): number[] {
  const firstAt = new Map<number, number>();
  const duplicates: number[] = [];
  for (const [index, card] of [...opened].sort((a, b) => a[0] - b[0])) {
    if (firstAt.has(card)) duplicates.push(index);
    else firstAt.set(card, index);
  }
  return duplicates;
}

const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"] as const;
const SUITS = [
  { symbol: "♣", name: "클로버" },
  { symbol: "♦", name: "다이아몬드" },
  { symbol: "♥", name: "하트" },
  { symbol: "♠", name: "스페이드" }
] as const;

/** FE-1 card numbering: card = rank*4 + suit, rank 0..12 = 2..A, suit ♣♦♥♠. */
export function describeCard(card: unknown): { label: string; spoken: string } {
  if (!validClaim(card)) throw new RangeError("Card number out of range");
  const rank = RANKS[card >> 2];
  const suit = SUITS[card & 3];
  return { label: rank + suit.symbol, spoken: `${suit.name} ${rank}` };
}
