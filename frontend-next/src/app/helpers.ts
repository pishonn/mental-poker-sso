// Pure helpers carried over unchanged in behaviour from the audited
// frontend/src/app/lobby.ts and table.ts (which mixed them with DOM code).
// Keeping the exact semantics matters: the live harness and the FS-xx
// regression tests of the previous screens were written against them.
import { formatEther, parseEther } from "viem";
import { ADMISSION_MESSAGES, AdmissionError } from "../auth/admission";
import { OIDC_MESSAGES, OidcError } from "../auth/oidc";
import { WALLET_MESSAGES, WalletError } from "../chain/wallet";
import { checkMaxWei, describeBands, type MatchPolicy } from "../game/matchPolicy";
import type { Ledger } from "../game/ledger";
import type { DutyView } from "../game/duty";

const U128 = 1n << 128n;

/** "0.001" ETH -> wei; within 1..2^128-1 (contract bound), at most 18 decimals. */
export function parseMaxWei(text: string): bigint | undefined {
  const t = text.trim();
  if (!/^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/.test(t)) return undefined;
  let wei: bigint;
  try {
    wei = parseEther(t);
  } catch {
    return undefined;
  }
  return wei > 0n && wei < U128 ? wei : undefined;
}

/** Same grammar for a bet target (0 allowed). */
export function parseEthAmount(text: string): bigint | undefined {
  const t = text.trim();
  if (!/^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/.test(t)) return undefined;
  const [whole, frac = ""] = t.split(".");
  return BigInt(whole) * 10n ** 18n + BigInt(frac.padEnd(18, "0"));
}

/**
 * Time for admission checks: the later of the latest block timestamp and the
 * local clock (an Anvil head can lag; taking the later value only makes
 * "expired" fire earlier).
 */
export function admissionClock(chainSeconds: bigint, localMs: number): bigint {
  const local = BigInt(Math.floor(localMs / 1000));
  return chainSeconds > local ? chainSeconds : local;
}

/**
 * The epoch to finalize: the newest joined queue that is not finalized yet.
 * finalizeMatch needs height > seedBlock(epoch).
 */
export function finalizeTarget(
  joined: readonly bigint[],
  finalized: (epoch: bigint) => boolean,
  current: { epoch: bigint; seedBlock: bigint },
  epochBlocks: bigint,
  head: bigint
): { epoch: bigint; seedBlock: bigint; ready: boolean } | undefined {
  for (let i = joined.length - 1; i >= 0; i--) {
    const epoch = joined[i];
    if (epoch > current.epoch || finalized(epoch)) continue;
    const seedBlock = current.seedBlock - (current.epoch - epoch) * epochBlocks;
    return { epoch, seedBlock, ready: head > seedBlock };
  }
  return undefined;
}

export function errorText(error: unknown): string {
  if (error instanceof OidcError) return OIDC_MESSAGES[error.reason];
  if (error instanceof AdmissionError) {
    // Keycloak removed: an "unauthorized" answer now concerns the wallet claim.
    if (error.reason === "unauthorized") return "입장 발급 서버가 이 지갑 주소를 확인하지 못했습니다. 지갑을 다시 연결해 주세요.";
    return ADMISSION_MESSAGES[error.reason];
  }
  if (error instanceof WalletError) return WALLET_MESSAGES[error.reason];
  return "요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

export type Tone = "ok" | "warn" | "error" | "info";

/** Inline hint for the max-bet field against the contract policy. */
export function maxWeiHint(text: string, policy: MatchPolicy | undefined): { text: string; tone: Tone; band?: number } {
  if (!policy) return { text: "", tone: "info" };
  const wei = parseMaxWei(text);
  if (wei === undefined) return { text: "0보다 큰 금액을 입력하세요.", tone: "warn" };
  const verdict = checkMaxWei(policy, wei);
  if (!verdict.ok) {
    return verdict.reason === "below"
      ? { text: `최소 ${formatEther(policy.minimumWei)} ETH 이상이어야 합니다.`, tone: "warn" }
      : { text: `최대 ${formatEther(policy.maximumWei)} ETH까지 가능합니다.`, tone: "warn" };
  }
  return policy.upperBoundsWei.length === 0
    ? { text: "모든 참가자와 매칭됩니다.", tone: "info", band: 0 }
    : { text: `${describeBands(policy)[verdict.band]} 구간의 참가자와 매칭됩니다.`, tone: "info", band: verdict.band };
}

/** FS-16: ledger problems an RPC that omitted or reordered logs also produces. */
export const RETRIEVAL_SUSPECT: ReadonlySet<string> = new Set([
  "state-phase",
  "state-key",
  "state-deck",
  "state-card",
  "state-joint",
  "phase-order",
  "phase-repeat",
  "deck-record",
  "key-proof",
  "share-proofs",
  "opening-pending"
]);

export const RETRIEVAL_TEXT = "공개 기록을 잠시 읽지 못했습니다. 자동으로 다시 읽는 동안 제출을 멈춥니다.";
export const AUDIT_UNAVAILABLE_TEXT =
  "증명 검증기가 응답하지 않아 재시작합니다. 그동안 검증이 필요한 제출은 멈추고, 시간 초과 청구와 인출만 허용합니다.";

/** FS-11: the state kept when the Worker could not audit the logs. */
export function unverifiedLedger(seatCount: number, kind: string): Ledger {
  return {
    problems: [{ code: "audit-unavailable", text: `${AUDIT_UNAVAILABLE_TEXT} (${kind})` }],
    auditedProofs: 0,
    keys: Array.from({ length: seatCount }, () => undefined),
    deck: [],
    shuffles: 0,
    shares: new Map(),
    openings: new Map(),
    folded: new Set(),
    showdownForfeits: 0,
    credits: []
  };
}

export const VAULT_UNAVAILABLE_NOTE =
  "이 브라우저의 게임 키 저장소를 열지 못해 내 카드를 아직 보여 드리지 못했습니다. 베팅은 그대로 할 수 있고, 저장소가 돌아오면 자동으로 다시 시도합니다.";
export const KEY_KEPT_NOTE =
  "게임은 끝났지만 블록이 확정될 때까지 이 브라우저의 게임 키를 보관합니다. 확정되면 자동으로 지웁니다.";

export const ABORT_REASON: Record<number, string> = { 1: "검증에 실패한 증명 제출", 2: "기한 안에 의무를 이행하지 않음" };
export const CANCEL_REASON: Record<number, string> = { 1: "예치 미완료", 2: "공동키 항등점(귀책 없음)", 3: "베팅 전 전원 미제출" };
export const CREDIT_KIND: Record<number, string> = { 0: "정상 정산", 1: "취소 환불", 2: "귀책 배분", 3: "수혜자 없음(출금 불가)" };

/** Text of the public claimTimeout action. */
export function timeoutLabel(duty: DutyView): string {
  if (duty.timeoutAutoFold !== undefined) return `${duty.timeoutAutoFold + 1}번 좌석 자동 폴드 처리`;
  return duty.timeoutViolators.length ? `시간 초과 처리 · ${duty.timeoutViolators.map((s) => s + 1).join(", ")}번 좌석` : "시간 초과 처리";
}

/** Compact ETH formatting for chips and stacks (no trailing zeros, at most 6 decimals). */
export function eth(wei: bigint, digits = 6): string {
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const whole = v / 10n ** 18n;
  const frac = (v % 10n ** 18n).toString().padStart(18, "0").slice(0, digits).replace(/0+$/, "");
  const exactTail = (v % 10n ** 18n).toString().padStart(18, "0").slice(digits).replace(/0+$/, "");
  const s = frac ? `${whole}.${frac}` : whole.toString();
  return (neg ? "-" : "") + (exactTail ? s + "…" : s);
}

export function shortAddress(address: string): string {
  return address.length === 42 ? address.slice(0, 6) + "…" + address.slice(-4) : address;
}

export const same = (a: string | undefined, b: string | undefined) =>
  a === undefined || b === undefined ? a === b : a.toLowerCase() === b.toLowerCase();
