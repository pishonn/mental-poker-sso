// Per-match ElGamal key lifecycle on the key-registration / resume path.
//
// Round-9 peer finding: two tabs of the same wallet and match could each read
// an empty vault, generate a key and store it; the second store overwrote the
// first, and if the first key's public key had already been registered on
// chain, the recovered key could no longer produce matching share proofs.
// This module is the only intended entry point:
//   * before registration, `SecretVault.obtain` creates the key atomically or
//     returns the one another tab already created, so every tab registers the
//     same public key;
//   * after registration (KeyRegistered / getMatch playerPks), the recovered
//     key's public key must equal the registered one; otherwise writes stay
//     blocked. A missing local key after registration cannot be repaired: the
//     shares for this match can no longer be produced from this browser.
import { fieldElement, type Decimal } from "../crypto/field";
import type { PointDec } from "../crypto/babyjub";
import { randomScalar } from "../crypto/random";
import { VaultError, type SecretScope, type SecretVault } from "./vault";

export type MatchKeyState =
  /** Not registered yet: register `publicKey` (identical in every tab). */
  | { status: "ready"; secret: Decimal; publicKey: PointDec; created: boolean }
  /** Registered and the local key matches the registered public key. */
  | { status: "resumed"; secret: Decimal; publicKey: PointDec }
  /** Registered on chain but this browser has no key for the scope. */
  | { status: "missing" }
  /** The local key does not belong to the registered public key. */
  | { status: "mismatch"; localPublicKey: PointDec }
  /** A record exists but cannot be decrypted in this browser profile. */
  | { status: "unreadable" }
  /** FS-18: deleted after the match's finalized end; no duty remains and no key is recreated. */
  | { status: "erased" };

export interface MatchKeyInput {
  vault: SecretVault;
  scope: SecretScope;
  /** x -> x·Base8, e.g. ProtocolMath.publicKey. */
  publicKey: (secret: Decimal) => PointDec;
  /** The wallet's public key as registered on chain, if any (from contract state). */
  registered?: readonly unknown[];
  generate?: () => Decimal;
}

/** Compares a decimal point with an on-chain value (bigint or decimal) canonically. */
export function samePoint(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2) return false;
  try {
    return fieldElement(a[0]) === fieldElement(b[0]) && fieldElement(a[1]) === fieldElement(b[1]);
  } catch {
    return false;
  }
}

export const MATCH_KEY_MESSAGES: Record<MatchKeyState["status"], string> = {
  ready: "이 매치의 비밀키를 준비했습니다. 같은 지갑의 다른 탭도 같은 키를 사용합니다.",
  resumed: "저장된 비밀키가 등록된 공개키와 일치합니다.",
  missing:
    "이 매치에 등록된 공개키의 비밀키가 이 브라우저에 없습니다. 이 브라우저에서는 조각 증명을 만들 수 없으며, 기한이 지나면 미이행으로 처리될 수 있습니다. 키를 등록한 브라우저 프로필에서 진행하세요.",
  mismatch:
    "저장된 비밀키가 등록된 공개키와 다릅니다. 이 키로 만든 증명은 거부되므로 제출을 막았습니다. 키를 등록한 브라우저 프로필에서 진행하세요.",
  unreadable: "저장된 비밀키를 이 브라우저에서 열 수 없습니다. 기록을 덮어쓰지 않았습니다.",
  erased: "이 매치는 종료가 확정되어 이 브라우저의 경기 키를 지웠습니다. 남은 의무가 없고 새 키도 만들지 않습니다."
};

export async function prepareMatchKey(input: MatchKeyInput): Promise<MatchKeyState> {
  const { vault, scope, publicKey, registered } = input;
  try {
    if (registered === undefined) {
      const { secret, created } = await vault.obtain(scope, input.generate ?? (() => randomScalar()));
      return { status: "ready", secret, publicKey: publicKey(secret), created };
    }
    const secret = await vault.load(scope);
    if (secret === undefined) return (await vault.isErased(scope)) ? { status: "erased" } : { status: "missing" };
    const local = publicKey(secret);
    if (!samePoint(local, registered)) return { status: "mismatch", localPublicKey: local };
    return { status: "resumed", secret, publicKey: local };
  } catch (error) {
    if (error instanceof VaultError && error.reason === "unreadable") return { status: "unreadable" };
    if (error instanceof VaultError && error.reason === "erased") return { status: "erased" };
    throw error;
  }
}
