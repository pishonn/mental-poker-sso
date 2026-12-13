// Matching policy of the configured table, read from the contract
// (docs/backend/REPAIR_GAME_V1_2.md, "게임 복구 인터페이스 v1.2"):
//   matchPolicy(epoch) -> (uint8 policyId, bytes abi.encode(uint16 rulesId,
//     uint8 seatCount, uint16 maxEntries, uint256[] upperBoundsWei))
//   minimumMaxWei() -> uint256
// policyId 1: one pool, maxWei in [1, 2^128-1].
// policyId 2: bands [min, u0], (u0, u1], ... (u_{k-1}, u_k]; maxWei in [min, u_k].
// The same rule is enforced by PokerMatchmaking.joinQueue and by the issuer
// (backend/src/match-policy.mjs decodeMatchPolicy + admission.mjs); the lobby
// applies it BEFORE any admission request, wallet signature or transaction.
// The decoded values are untrusted RPC data and are validated exactly like
// the contract constructor and the issuer do; anything else is refused.
import { decodeAbiParameters, formatEther, type Hex } from "viem";
import { isSupportedSeatCount } from "../crypto/positions";

export const MAX_STAKE_WEI = (1n << 128n) - 1n;
const ENTRY_LIMIT = 64;

export interface MatchPolicy {
  policyId: 1 | 2;
  rulesId: number;
  seatCount: number;
  maxEntries: number;
  /** Inclusive lower bound of every acceptable maxWei. */
  minimumWei: bigint;
  /** Inclusive upper bound of every acceptable maxWei. */
  maximumWei: bigint;
  /** Band upper bounds (policy 2), strictly increasing; empty for policy 1. */
  upperBoundsWei: bigint[];
}

export class MatchPolicyError extends Error {
  constructor(readonly detail: string) {
    super("Malformed match policy: " + detail);
    this.name = "MatchPolicyError";
  }
}

export function decodeMatchPolicy(policyId: unknown, encoded: unknown, minimum: unknown): MatchPolicy {
  if (policyId !== 1 && policyId !== 2) throw new MatchPolicyError("policyId");
  if (typeof encoded !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(encoded)) throw new MatchPolicyError("bytes");
  if (typeof minimum !== "bigint") throw new MatchPolicyError("minimum");
  let decoded: readonly [number, number, number, readonly bigint[]];
  try {
    decoded = decodeAbiParameters(
      [{ type: "uint16" }, { type: "uint8" }, { type: "uint16" }, { type: "uint256[]" }],
      encoded as Hex
    ) as unknown as readonly [number, number, number, readonly bigint[]];
  } catch {
    throw new MatchPolicyError("decode");
  }
  const [rulesId, seatCount, maxEntries, bounds] = decoded;
  if (rulesId !== 1) throw new MatchPolicyError("rulesId");
  // Owner-approved scope: exactly 3 or 4 seats (PokerMatchmaking constructor,
  // backend isSupportedSeatCount). maxEntries is the competing-candidate queue
  // and stays independent of the seat count (up to ENTRY_LIMIT).
  if (!isSupportedSeatCount(seatCount)) throw new MatchPolicyError("seatCount");
  if (!(maxEntries >= seatCount && maxEntries <= ENTRY_LIMIT)) throw new MatchPolicyError("maxEntries");
  if (policyId === 1 ? bounds.length !== 0 : bounds.length === 0 || bounds.length > ENTRY_LIMIT) {
    throw new MatchPolicyError("bands");
  }
  if (!(minimum > 0n && minimum <= MAX_STAKE_WEI)) throw new MatchPolicyError("minimum");
  // policy 1 accepts any positive maxWei (minimumMaxWei() == 1).
  if (policyId === 1 && minimum !== 1n) throw new MatchPolicyError("minimum");
  let previous = minimum - 1n;
  for (const bound of bounds) {
    if (typeof bound !== "bigint" || bound <= previous || bound > MAX_STAKE_WEI) throw new MatchPolicyError("bands");
    previous = bound;
  }
  return {
    policyId,
    rulesId,
    seatCount,
    maxEntries,
    minimumWei: minimum,
    maximumWei: bounds.length === 0 ? MAX_STAKE_WEI : previous,
    upperBoundsWei: [...bounds]
  };
}

export type MaxWeiCheck = { ok: true; band: number } | { ok: false; reason: "below" | "above" };

/** Same acceptance and band choice as PokerMatchmaking.joinQueue / _draw. */
export function checkMaxWei(policy: MatchPolicy, wei: bigint): MaxWeiCheck {
  if (wei < policy.minimumWei) return { ok: false, reason: "below" };
  if (wei > policy.maximumWei) return { ok: false, reason: "above" };
  let band = 0;
  while (band < policy.upperBoundsWei.length && wei > policy.upperBoundsWei[band]) band++;
  return { ok: true, band };
}

/** Human-readable bands, e.g. "0.001~0.003 ETH" / "0.003 초과~0.009 ETH". */
export function describeBands(policy: MatchPolicy): string[] {
  if (policy.upperBoundsWei.length === 0) return [`${formatEther(policy.minimumWei)} ETH 이상 하나의 대기열`];
  return policy.upperBoundsWei.map((upper, i) =>
    i === 0
      ? `${formatEther(policy.minimumWei)}~${formatEther(upper)} ETH`
      : `${formatEther(policy.upperBoundsWei[i - 1])} 초과~${formatEther(upper)} ETH`
  );
}

export function maxWeiRefusal(policy: MatchPolicy, reason: "below" | "above"): string {
  return reason === "below"
    ? `최대 베팅액이 이 테이블의 하한 ${formatEther(policy.minimumWei)} ETH보다 작습니다. 입장권을 요청하지 않았습니다.`
    : `최대 베팅액이 이 테이블의 상한 ${formatEther(policy.maximumWei)} ETH보다 큽니다. 입장권을 요청하지 않았습니다.`;
}
