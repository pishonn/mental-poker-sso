// Deck position rules for the provisional rulesId=1 layout (docs/backend/
// ARCHITECTURE.md, "로컬 데모 결정"): seat s holds positions 2s and 2s+1, and the
// board uses 2n..2n+4 with no burn cards (flop = first three, then turn and
// river). Owner-approved scope (docs/frontend/SCOPE_3_4_SEATS.md): a table has
// exactly 3 or 4 seats, the same set PokerShareBatch.positions and
// PokerMatchmaking's constructor accept. Any other count is refused here so a
// hostile RPC response cannot make the browser publish shares for a layout
// the contract would never accept.
//
// These rules decide which shares the browser may publish. The one invariant
// that protects hidden cards (MANDATORY.md:2) is that a player never publishes
// a share for its own hole positions except at showdown when eligible.
import { DECK_SIZE } from "./spec";

/** The only supported table sizes, in increasing order. */
export const SUPPORTED_SEAT_COUNTS: readonly number[] = Object.freeze([3, 4]);
// Derived from the set above so a later scope change has one source of truth.
export const MIN_SEATS = SUPPORTED_SEAT_COUNTS[0];
export const MAX_SEATS = SUPPORTED_SEAT_COUNTS[SUPPORTED_SEAT_COUNTS.length - 1];
export const BOARD_SIZE = 5;

/** Strict membership: only a JS number equal to an entry of the set (no bigint, string or NaN). */
export const isSupportedSeatCount = (seatCount: unknown): seatCount is number =>
  typeof seatCount === "number" && SUPPORTED_SEAT_COUNTS.includes(seatCount);

/** Backend `street` values: 0 preflop, 1 flop, 2 turn, 3 river. */
export type BoardStreet = 1 | 2 | 3;

export type Position =
  | { kind: "hole"; seat: number; slot: 0 | 1 }
  | { kind: "board"; street: BoardStreet; offset: number }
  | { kind: "unused" };

/** The share obligation a seat is asked to fulfil in the current phase. */
export type ShareDuty =
  | { phase: "hole" }
  | { phase: "board"; street: BoardStreet }
  | { phase: "showdown"; eligible: boolean };

export function checkSeatCount(seatCount: unknown): number {
  if (!isSupportedSeatCount(seatCount)) throw new RangeError("Seat count must be 3 or 4");
  return seatCount;
}

export function checkSeat(seatCount: number, seat: unknown): number {
  const n = checkSeatCount(seatCount);
  if (typeof seat !== "number" || !Number.isInteger(seat) || seat < 0 || seat >= n) {
    throw new RangeError("Seat is outside the table");
  }
  return seat;
}

function checkStreet(street: unknown): BoardStreet {
  if (street !== 1 && street !== 2 && street !== 3) throw new RangeError("Board street must be 1 (flop), 2 (turn) or 3 (river)");
  return street;
}

export function holePositions(seatCount: number, seat: number): [number, number] {
  const s = checkSeat(seatCount, seat);
  return [2 * s, 2 * s + 1];
}

export function boardPositions(seatCount: number, street: BoardStreet): number[] {
  const first = 2 * checkSeatCount(seatCount);
  switch (checkStreet(street)) {
    case 1:
      return [first, first + 1, first + 2];
    case 2:
      return [first + 3];
    case 3:
      return [first + 4];
  }
}

export function classifyPosition(seatCount: number, index: unknown): Position {
  const n = checkSeatCount(seatCount);
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= DECK_SIZE) {
    throw new RangeError("Deck position out of range");
  }
  if (index < 2 * n) return { kind: "hole", seat: index >> 1, slot: (index & 1) as 0 | 1 };
  const offset = index - 2 * n;
  if (offset < BOARD_SIZE) return { kind: "board", street: offset < 3 ? 1 : offset === 3 ? 2 : 3, offset };
  return { kind: "unused" };
}

/**
 * Positions for which `seat` must publish a decryption share under `duty`.
 * Hole phase: every other seat's hole cards (2(n-1) proofs; 4 when n=3).
 * Board phase: the street's positions, also owed by seats that have folded.
 * Showdown: the seat's own hole cards, only when it is eligible to show.
 */
export function positionsToPost(seatCount: number, seat: number, duty: ShareDuty): number[] {
  const n = checkSeatCount(seatCount);
  const own = checkSeat(n, seat);
  switch (duty.phase) {
    case "hole": {
      const out: number[] = [];
      for (let other = 0; other < n; other++) if (other !== own) out.push(2 * other, 2 * other + 1);
      return out;
    }
    case "board":
      return boardPositions(n, duty.street);
    case "showdown":
      return duty.eligible ? holePositions(n, own) : [];
    default:
      throw new RangeError("Unknown share duty");
  }
}

/**
 * Final guard before a share proof is requested from the Worker. It throws
 * unless `index` is one of the positions `seat` owes under `duty`, so a UI or
 * reducer bug cannot publish the player's own hole share early.
 */
export function assertMayPublish(seatCount: number, seat: number, duty: ShareDuty, index: number): void {
  if (!positionsToPost(seatCount, seat, duty).includes(index)) {
    throw new RangeError("This seat may not publish a share for that position now");
  }
}
