// getMatch / bettingState results re-validated after ABI decoding. RPC data is
// untrusted input: widths, array lengths, masks and seat references are
// checked so that a malformed or hostile response cannot steer the UI into
// building a submission for the wrong phase, seat or position.
import { getAddress, type Address } from "viem";
import { isSupportedSeatCount } from "../crypto/positions";
import { MATCH_VIEW_FIELDS } from "./tableAbi";

export const STATUS = { None: 0, Funding: 1, Active: 2, Settled: 3, Aborted: 4, Cancelled: 5 } as const;
export const PHASE = { KeyReg: 0, Shuffle: 1, HoleShares: 2, Bet: 3, BoardShares: 4, Showdown: 5, HandDone: 6 } as const;
export const NONE = 255;
export const ACTION = { Check: 0, Bet: 1, Call: 2, Raise: 3, Fold: 4 } as const;

export interface MatchView {
  status: number;
  rulesId: number;
  policyId: number;
  seatCount: number;
  epoch: bigint;
  stakeWei: bigint;
  seats: Address[];
  fundedMask: number;
  handId: number;
  phase: number;
  seq: number;
  deadline: bigint;
  pendingMask: number;
  foldedMask: number;
  actorSeat: number;
  deckRoot: bigint;
  jointPk: [bigint, bigint];
  playerPks: [bigint, bigint][];
  pot: bigint;
  stacks: bigint[];
  committed: bigint[];
  openedCards: number[];
  street: number;
  buyInWei: bigint;
  buyInMask: number;
}

export interface BettingState {
  target: bigint;
  minimumRaise: bigint;
  paid: bigint[];
  raiseAllowed: boolean;
}

export class MatchViewError extends Error {
  constructor(readonly field: string) {
    super("Malformed table state: " + field);
    this.name = "MatchViewError";
  }
}

function uint(value: unknown, bits: number, field: string): bigint {
  const n = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
  if (n === undefined || n < 0n || n >= 1n << BigInt(bits)) throw new MatchViewError(field);
  return n;
}
const small = (value: unknown, bits: number, field: string) => Number(uint(value, bits, field));

function list(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new MatchViewError(field);
  return value;
}

function pair(value: unknown, field: string): [bigint, bigint] {
  const v = list(value, field);
  if (v.length !== 2) throw new MatchViewError(field);
  return [uint(v[0], 256, field), uint(v[1], 256, field)];
}

/** Accepts viem's named-object decoding of the MatchView tuple (or a positional array). */
export function parseMatchView(raw: unknown): MatchView {
  let r: Record<string, unknown>;
  if (Array.isArray(raw)) {
    if (raw.length !== MATCH_VIEW_FIELDS.length) throw new MatchViewError("tuple");
    r = Object.fromEntries(MATCH_VIEW_FIELDS.map(([, name], i) => [name, raw[i]]));
  } else if (typeof raw === "object" && raw !== null) {
    r = raw as Record<string, unknown>;
  } else {
    throw new MatchViewError("tuple");
  }

  const status = small(r.status, 8, "status");
  if (status > STATUS.Cancelled) throw new MatchViewError("status");
  const seatCount = small(r.seatCount, 8, "seatCount");
  const seats = list(r.seats, "seats").map((s) => {
    if (typeof s !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(s)) throw new MatchViewError("seats");
    return getAddress(s);
  });
  const view: MatchView = {
    status,
    rulesId: small(r.rulesId, 16, "rulesId"),
    policyId: small(r.policyId, 8, "policyId"),
    seatCount,
    epoch: uint(r.epoch, 64, "epoch"),
    stakeWei: uint(r.stakeWei, 256, "stakeWei"),
    seats,
    fundedMask: small(r.fundedMask, 16, "fundedMask"),
    handId: small(r.handId, 32, "handId"),
    phase: small(r.phase, 8, "phase"),
    seq: small(r.seq, 32, "seq"),
    deadline: uint(r.deadline, 64, "deadline"),
    pendingMask: small(r.pendingMask, 16, "pendingMask"),
    foldedMask: small(r.foldedMask, 16, "foldedMask"),
    actorSeat: small(r.actorSeat, 8, "actorSeat"),
    deckRoot: uint(r.deckRoot, 256, "deckRoot"),
    jointPk: pair(r.jointPk, "jointPk"),
    playerPks: list(r.playerPks, "playerPks").map((pk) => pair(pk, "playerPks")),
    pot: uint(r.pot, 256, "pot"),
    stacks: list(r.stacks, "stacks").map((v) => uint(v, 256, "stacks")),
    committed: list(r.committed, "committed").map((v) => uint(v, 256, "committed")),
    openedCards: list(r.openedCards, "openedCards").map((v) => small(v, 8, "openedCards")),
    street: small(r.street, 8, "street"),
    buyInWei: uint(r.buyInWei, 256, "buyInWei"),
    buyInMask: small(r.buyInMask, 16, "buyInMask")
  };
  if (status === STATUS.None) return view;

  const n = seatCount;
  const all = (1 << n) - 1;
  if (!isSupportedSeatCount(n)) throw new MatchViewError("seatCount");
  if (seats.length !== n || new Set(seats).size !== n) throw new MatchViewError("seats");
  if (view.playerPks.length !== n) throw new MatchViewError("playerPks");
  if (view.stacks.length !== n || view.committed.length !== n) throw new MatchViewError("stacks");
  if (view.openedCards.length !== 52 || view.openedCards.some((c) => c !== NONE && c > 51)) throw new MatchViewError("openedCards");
  for (const [field, mask] of [
    ["fundedMask", view.fundedMask],
    ["pendingMask", view.pendingMask],
    ["foldedMask", view.foldedMask]
  ] as const) {
    if ((mask & ~all) !== 0) throw new MatchViewError(field);
  }
  if (view.actorSeat !== NONE && view.actorSeat >= n) throw new MatchViewError("actorSeat");
  if (view.phase > PHASE.HandDone) throw new MatchViewError("phase");
  if (view.street !== NONE && view.street > 3) throw new MatchViewError("street");
  return view;
}

export function parseBettingState(raw: unknown, seatCount: number): BettingState {
  const r = list(raw, "bettingState");
  if (r.length !== 4 || typeof r[3] !== "boolean") throw new MatchViewError("bettingState");
  const paid = list(r[2], "paid").map((v) => uint(v, 256, "paid"));
  if (paid.length !== seatCount) throw new MatchViewError("paid");
  return { target: uint(r[0], 256, "target"), minimumRaise: uint(r[1], 256, "minimumRaise"), paid, raiseAllowed: r[3] };
}

export const bit = (seat: number) => 1 << seat;
export const has = (mask: number, seat: number) => (mask & bit(seat)) !== 0;

/** Seat index of `wallet`, or undefined if it is not seated. */
export function seatOf(view: MatchView, wallet: string | undefined): number | undefined {
  if (!wallet) return undefined;
  const target = wallet.toLowerCase();
  const i = view.seats.findIndex((s) => s.toLowerCase() === target);
  return i < 0 ? undefined : i;
}

export const STATUS_TEXT: Record<number, string> = {
  0: "없음",
  1: "예치 대기",
  2: "진행 중",
  3: "정산 완료",
  4: "귀책 종료",
  5: "취소(귀책 없음)"
};

export const PHASE_TEXT: Record<number, string> = {
  0: "키 등록",
  1: "순차 셔플",
  2: "홀카드 조각",
  3: "베팅",
  4: "보드 조각",
  5: "쇼다운 공개",
  6: "핸드 종료"
};

export const STREET_TEXT: Record<number, string> = { 0: "프리플롭", 1: "플롭", 2: "턴", 3: "리버" };
