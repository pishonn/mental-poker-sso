// What this wallet owes the table right now, derived from the validated
// MatchView and the latest block timestamp (never the local clock). The
// contract's `_duty` is the authority; this mirrors it so the UI offers only
// submissions that can be accepted, and so share positions are cross-checked
// with positions.ts before any proof is requested.
import { positionsToPost, type BoardStreet, type ShareDuty } from "../crypto/positions";
import { NONE, PHASE, STATUS, has, seatOf, type BettingState, type MatchView } from "../chain/matchView";

export type Duty =
  | { kind: "unknown-match" }
  | { kind: "spectator" }
  | { kind: "fund"; amount: bigint }
  | { kind: "register" }
  | { kind: "shuffle" }
  | { kind: "shares"; share: ShareDuty; positions: number[] }
  | { kind: "bet" }
  | { kind: "reveal"; positions: number[] }
  | { kind: "wait"; waitingFor: number[] }
  | { kind: "expired" }
  | { kind: "settle" }
  | { kind: "finished"; status: number };

export interface DutyView {
  duty: Duty;
  seat?: number;
  /** Anyone may call claimTimeout: the deadline passed in an open phase. */
  timeoutClaimable: boolean;
  folded: boolean;
  /** Folded, but board shares are still owed: leaving now is an abandonment. */
  mustStay: boolean;
  /**
   * Seats the contract would blame on claimTimeout (pendingMask outside Bet).
   * Empty in Bet: a betting timeout is an automatic fold of the actor
   * (v1.2 confirmed policy), not an attributed abort — see timeoutAutoFold.
   */
  timeoutViolators: number[];
  /** Bet phase past its deadline: claimTimeout folds this seat; no forfeiture, its wagers stay in the pot. */
  timeoutAutoFold?: number;
  /** v1.2: this wallet's showdown reveal was recorded as a forfeiture; it owes nothing more. */
  forfeited: boolean;
}

const seatsIn = (mask: number, n: number) => Array.from({ length: n }, (_, s) => s).filter((s) => has(mask, s));

/**
 * `showdownForfeits`: seats whose showdown reveal the verified log records as
 * forfeited (ledger.showdownForfeits). PokerTable._duty requires
 * `pendingMask & ~showdownFaults`, so such a seat owes nothing more, while
 * claimTimeout still blames the whole pendingMask (forfeited seats included).
 */
export function deriveDuty(view: MatchView, wallet: string | undefined, chainNow: bigint, showdownForfeits = 0): DutyView {
  const seat = seatOf(view, wallet);
  const n = view.seatCount;
  const forfeits = view.status === STATUS.Active && view.phase === PHASE.Showdown ? showdownForfeits : 0;
  const forfeited = seat !== undefined && has(forfeits, seat);
  const base = { seat, folded: false, mustStay: false, timeoutClaimable: false, timeoutViolators: [] as number[], forfeited };
  if (view.status === STATUS.None) return { ...base, duty: { kind: "unknown-match" } };
  if (view.status >= STATUS.Settled) return { ...base, duty: { kind: "finished", status: view.status } };

  const open = view.status === STATUS.Funding || (view.status === STATUS.Active && view.phase !== PHASE.HandDone);
  const expired = open && chainNow >= view.deadline;
  const betTimeout = view.status === STATUS.Active && view.phase === PHASE.Bet && view.actorSeat !== NONE;
  // Funding timeouts cancel with refunds (no attributed abort), so nobody is listed there.
  const violators = view.status === STATUS.Active && !betTimeout ? seatsIn(view.pendingMask, n) : [];
  const folded = seat !== undefined && has(view.foldedMask, seat);
  // A folded key holder still owes every board street that can still be dealt
  // (normal fold is not abandonment). Board streets follow Bet streets 0..2;
  // after the river (street 3) only live seats reveal at showdown.
  const mustStay =
    folded &&
    view.status === STATUS.Active &&
    (view.phase === PHASE.HoleShares ||
      (view.phase === PHASE.BoardShares && (has(view.pendingMask, seat!) || view.street < 3)) ||
      (view.phase === PHASE.Bet && view.street !== NONE && view.street < 3));
  const common = {
    ...base,
    folded,
    mustStay,
    timeoutClaimable: expired,
    timeoutViolators: expired ? violators : [],
    ...(expired && betTimeout ? { timeoutAutoFold: view.actorSeat } : {})
  };

  if (view.status === STATUS.Active && view.phase === PHASE.HandDone) return { ...common, duty: { kind: "settle" } };
  if (seat === undefined) return { ...common, duty: { kind: "spectator" } };

  const owed = view.pendingMask & ~forfeits;
  const pending = has(owed, seat);
  const mineAlone = view.actorSeat === seat;
  const waiting = (): Duty => ({
    kind: "wait",
    waitingFor: view.actorSeat !== NONE ? [view.actorSeat] : seatsIn(owed, n)
  });

  if (view.status === STATUS.Funding) {
    if (!pending) return { ...common, duty: waiting() };
    return { ...common, duty: expired ? { kind: "expired" } : { kind: "fund", amount: view.stakeWei } };
  }

  // Active, open phase. `_duty`: pending bit set and (no single actor or actor == seat).
  const owes = pending && (view.actorSeat === NONE || mineAlone);
  if (!owes) return { ...common, duty: waiting() };
  if (expired) return { ...common, duty: { kind: "expired" } };

  switch (view.phase) {
    case PHASE.KeyReg:
      return { ...common, duty: { kind: "register" } };
    case PHASE.Shuffle:
      return { ...common, duty: { kind: "shuffle" } };
    case PHASE.HoleShares: {
      const share: ShareDuty = { phase: "hole" };
      return { ...common, duty: { kind: "shares", share, positions: positionsToPost(n, seat, share) } };
    }
    case PHASE.Bet:
      return { ...common, duty: { kind: "bet" } };
    case PHASE.BoardShares: {
      if (view.street !== 1 && view.street !== 2 && view.street !== 3) return { ...common, duty: waiting() };
      const share: ShareDuty = { phase: "board", street: view.street as BoardStreet };
      return { ...common, duty: { kind: "shares", share, positions: positionsToPost(n, seat, share) } };
    }
    case PHASE.Showdown: {
      // Only live (non-folded) seats are pending at showdown.
      const share: ShareDuty = { phase: "showdown", eligible: !folded };
      const positions = positionsToPost(n, seat, share);
      return { ...common, duty: positions.length ? { kind: "reveal", positions } : waiting() };
    }
    default:
      return { ...common, duty: waiting() };
  }
}

/** Legal betting moves for the acting seat, mirroring PokerBetting.play. */
export interface BetOptions {
  check: boolean;
  /** Chips the call adds (capped at the stack: an all-in call). */
  call?: bigint;
  fold: true;
  /** Opening bet (target 0) or raise: the new street target range, inclusive. */
  bet?: { min: bigint; max: bigint };
  raise?: { min: bigint; max: bigint };
  due: bigint;
  stack: bigint;
  paid: bigint;
  target: bigint;
}

export function betOptions(view: MatchView, betting: BettingState, seat: number): BetOptions {
  const paid = betting.paid[seat];
  const stack = view.stacks[seat];
  const target = betting.target;
  const due = target > paid ? target - paid : 0n;
  const out: BetOptions = { check: due === 0n, fold: true, due, stack, paid, target };
  if (due > 0n) {
    const call = due < stack ? due : stack;
    if (call > 0n) out.call = call;
  }
  if (betting.raiseAllowed && stack > 0n) {
    const max = paid + stack;
    const full = target + (betting.minimumRaise > 0n ? betting.minimumRaise : 1n);
    if (max > target) {
      // A short all-in below the minimum raise is still legal (contribution == stack).
      const range = { min: full <= max ? full : max, max };
      if (target === 0n) out.bet = range;
      else out.raise = range;
    }
  }
  return out;
}

/** Client-side precheck of (kind, amount) with the same rules; the contract decides. */
export function checkBet(options: BetOptions, kind: number, amount: bigint): boolean {
  switch (kind) {
    case 0:
      return options.check && amount === 0n;
    case 2:
      return options.call !== undefined && amount === 0n;
    case 4:
      return amount === 0n;
    case 1:
    case 3: {
      const range = kind === 1 ? options.bet : options.raise;
      if (!range) return false;
      return amount >= range.min && amount <= range.max;
    }
    default:
      return false;
  }
}
