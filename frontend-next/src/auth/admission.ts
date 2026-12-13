// Admission issuer client (docs/backend/ARCHITECTURE.md "Keycloak 및 입장 API").
//
// Flow: challenge (Bearer) -> check the returned typed data field by field ->
// wallet signs typed data REBUILT from the checked values (never the server's
// object) -> bind -> check the Admission and recover its EIP-712 signer, which
// must equal the table's `issuer()` -> joinQueue. A mismatch anywhere stops
// before the wallet is asked to sign or before gas is spent.
//
// Privacy: the request carries the wallet, chain, epoch and maxWei only. The
// OIDC subject never appears in the browser's requests; the opaque
// `accountTag` returned by the issuer is linkable within one deployment and
// will be public in QueueJoined (shown to the user before joining).
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import type { FetchLike } from "./oidc";

export interface ChallengeRequest {
  wallet: Address;
  chainId: number;
  epoch: bigint;
  maxWei: bigint;
}

export interface Admission {
  wallet: Address;
  accountTag: Hex;
  epoch: bigint;
  maxWei: bigint;
  nonce: Hex;
  expiresAt: bigint;
}

export interface BindingTypedData {
  domain: { name: "MentalPokerWalletBinding"; version: "1"; chainId: number; verifyingContract: Address };
  types: {
    EIP712Domain: { name: string; type: string }[];
    WalletBinding: { name: string; type: string }[];
  };
  primaryType: "WalletBinding";
  message: { wallet: Address; epoch: string; maxWei: string; nonce: Hex; issuedAt: string; expiresAt: string };
}

export type AdmissionErrorReason =
  | "network"
  | "unauthorized"
  | "rejected"
  | "rate-limited"
  /**
   * repair_stability (backend FS-17): 503 `temporarily_unavailable`, the
   * challenge store is down or contended; retryable. A full store (capacity
   * per account / global) is 429 `too_many_challenges` -> "rate-limited".
   */
  | "unavailable"
  /**
   * repair_stability round 3 (FS-08): the screen that started the request was
   * left (AdmissionDeps.signal aborted). Nothing further is requested, signed
   * or returned; not an issuer verdict.
   */
  | "cancelled"
  | "unsupported-chain"
  | "malformed-response"
  | "typed-data-mismatch"
  | "challenge-expired"
  | "admission-mismatch"
  | "issuer-mismatch";

export class AdmissionError extends Error {
  constructor(readonly reason: AdmissionErrorReason) {
    super(reason);
    this.name = "AdmissionError";
  }
}

export const ADMISSION_MESSAGES: Record<AdmissionErrorReason, string> = {
  network: "입장 발급 서버에 연결하지 못했습니다.",
  unauthorized: "Keycloak 로그인이 만료되었거나 거부되었습니다. 다시 로그인하세요.",
  rejected: "입장 발급 서버가 요청을 거부했습니다.",
  "rate-limited": "입장 요청이 너무 많습니다. 잠시 후 다시 시도하세요.",
  unavailable: "입장 발급 서버가 지금은 서명 요청을 보관할 수 없습니다. 거부가 아니며, 잠시 후 다시 시도하세요.",
  cancelled: "화면을 떠나 입장 요청을 중단했습니다. 서명하거나 전송하지 않았습니다.",
  "unsupported-chain": "입장 발급 서버가 이 체인을 지원하지 않습니다.",
  "malformed-response": "입장 발급 서버의 응답 형식이 올바르지 않습니다. 서명하지 않았습니다.",
  "typed-data-mismatch": "서명 요청의 도메인 또는 내용이 요청과 다릅니다. 서명하지 않았습니다.",
  "challenge-expired": "서명 요청의 유효 시간이 지났습니다. 다시 시도하세요.",
  "admission-mismatch": "발급된 입장권이 요청과 다릅니다. 전송하지 않았습니다.",
  "issuer-mismatch": "입장권 서명자가 테이블에 등록된 발급자가 아닙니다. 전송하지 않았습니다."
};

const EIP712_DOMAIN = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" }
];
const WALLET_BINDING = [
  { name: "wallet", type: "address" },
  { name: "epoch", type: "uint64" },
  { name: "maxWei", type: "uint256" },
  { name: "nonce", type: "bytes32" },
  { name: "issuedAt", type: "uint64" },
  { name: "expiresAt", type: "uint64" }
];
export const ADMISSION_TYPES = {
  Admission: [
    { name: "wallet", type: "address" },
    { name: "accountTag", type: "bytes32" },
    { name: "epoch", type: "uint64" },
    { name: "maxWei", type: "uint256" },
    { name: "nonce", type: "bytes32" },
    { name: "expiresAt", type: "uint64" }
  ]
} as const;

/** Challenges live 120 s on the issuer (backend/src/admission.mjs). */
export const CHALLENGE_LIFETIME = 120n;
export const MAX_ADMISSION_LIFETIME = 600n;
const U64 = 1n << 64n;
const U128 = 1n << 128n;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

function decimal(value: unknown, limit: bigint): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new AdmissionError("malformed-response");
  const n = BigInt(value);
  if (n >= limit) throw new AdmissionError("malformed-response");
  return n;
}

function bytes32(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/.test(value)) {
    throw new AdmissionError("malformed-response");
  }
  return value.toLowerCase() as Hex;
}

function address(value: unknown): Address {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new AdmissionError("malformed-response");
  return getAddress(value);
}

function sameFields(actual: unknown, expected: readonly { name: string; type: string }[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every(
      (f, i) => isRecord(f) && exactKeys(f, ["name", "type"]) && f.name === expected[i].name && f.type === expected[i].type
    )
  );
}

/** Uint fields go over HTTP as canonical decimal strings. */
export function challengeBody(request: ChallengeRequest): Record<string, string> {
  if (request.maxWei <= 0n || request.maxWei >= U128 || request.epoch <= 0n || request.epoch >= U64) {
    throw new RangeError("maxWei or epoch out of range");
  }
  return {
    wallet: getAddress(request.wallet),
    chainId: String(request.chainId),
    epoch: request.epoch.toString(),
    maxWei: request.maxWei.toString()
  };
}

/**
 * Validates the issuer's challenge against what was requested and returns the
 * typed data to sign, rebuilt from the validated values only.
 */
export function checkChallenge(
  body: unknown,
  request: ChallengeRequest,
  table: Address,
  nowSeconds: bigint
): { challengeId: Hex; typedData: BindingTypedData } {
  if (!isRecord(body) || !exactKeys(body, ["challengeId", "typedData", "expiresAt"])) throw new AdmissionError("malformed-response");
  const challengeId = bytes32(body.challengeId);
  const td = body.typedData;
  if (!isRecord(td) || !exactKeys(td, ["domain", "types", "primaryType", "message"])) throw new AdmissionError("malformed-response");
  const { domain, types, message } = td;
  if (!isRecord(domain) || !isRecord(types) || !isRecord(message)) throw new AdmissionError("malformed-response");

  const mismatch = () => new AdmissionError("typed-data-mismatch");
  if (
    !exactKeys(domain, ["name", "version", "chainId", "verifyingContract"]) ||
    domain.name !== "MentalPokerWalletBinding" ||
    domain.version !== "1" ||
    String(domain.chainId) !== String(request.chainId) ||
    typeof domain.verifyingContract !== "string" ||
    domain.verifyingContract.toLowerCase() !== table.toLowerCase()
  ) {
    throw mismatch();
  }
  if (
    !exactKeys(types, ["EIP712Domain", "WalletBinding"]) ||
    !sameFields(types.EIP712Domain, EIP712_DOMAIN) ||
    !sameFields(types.WalletBinding, WALLET_BINDING) ||
    td.primaryType !== "WalletBinding"
  ) {
    throw mismatch();
  }
  if (!exactKeys(message, ["wallet", "epoch", "maxWei", "nonce", "issuedAt", "expiresAt"])) throw mismatch();
  const wallet = address(message.wallet);
  const issuedAt = decimal(message.issuedAt, U64);
  const expiresAt = decimal(message.expiresAt, U64);
  if (
    wallet !== getAddress(request.wallet) ||
    decimal(message.epoch, U64) !== request.epoch ||
    decimal(message.maxWei, U128) !== request.maxWei ||
    bytes32(message.nonce) !== challengeId ||
    decimal(body.expiresAt, U64) !== expiresAt
  ) {
    throw mismatch();
  }
  if (expiresAt <= issuedAt || expiresAt - issuedAt > CHALLENGE_LIFETIME) throw mismatch();
  if (nowSeconds >= expiresAt) throw new AdmissionError("challenge-expired");

  return {
    challengeId,
    typedData: {
      domain: { name: "MentalPokerWalletBinding", version: "1", chainId: request.chainId, verifyingContract: getAddress(table) },
      types: { EIP712Domain: EIP712_DOMAIN, WalletBinding: WALLET_BINDING },
      primaryType: "WalletBinding",
      message: {
        wallet,
        epoch: request.epoch.toString(),
        maxWei: request.maxWei.toString(),
        nonce: challengeId,
        issuedAt: issuedAt.toString(),
        expiresAt: expiresAt.toString()
      }
    }
  };
}

/** Validates the bind response against the request. */
export function checkBind(body: unknown, request: ChallengeRequest, nowSeconds: bigint): { admission: Admission; issuerSig: Hex } {
  if (!isRecord(body) || !exactKeys(body, ["admission", "issuerSig"])) throw new AdmissionError("malformed-response");
  const a = body.admission;
  if (!isRecord(a) || !exactKeys(a, ["wallet", "accountTag", "epoch", "maxWei", "nonce", "expiresAt"])) {
    throw new AdmissionError("malformed-response");
  }
  const sig = body.issuerSig;
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]{128}(1b|1c)$/i.test(sig)) throw new AdmissionError("malformed-response");
  const admission: Admission = {
    wallet: address(a.wallet),
    accountTag: bytes32(a.accountTag),
    epoch: decimal(a.epoch, U64),
    maxWei: decimal(a.maxWei, U128),
    nonce: bytes32(a.nonce),
    expiresAt: decimal(a.expiresAt, U64)
  };
  if (
    admission.wallet !== getAddress(request.wallet) ||
    admission.epoch !== request.epoch ||
    admission.maxWei !== request.maxWei
  ) {
    throw new AdmissionError("admission-mismatch");
  }
  if (admission.expiresAt <= nowSeconds || admission.expiresAt - nowSeconds > MAX_ADMISSION_LIFETIME) {
    throw new AdmissionError("admission-mismatch");
  }
  return { admission, issuerSig: sig.toLowerCase() as Hex };
}

/** Recovers the Admission's EIP-712 signer (domain MentalPokerAdmission v1, chain, table). */
export async function admissionSigner(admission: Admission, issuerSig: Hex, chainId: number, table: Address): Promise<Address> {
  return recoverTypedDataAddress({
    domain: { name: "MentalPokerAdmission", version: "1", chainId, verifyingContract: getAddress(table) },
    types: ADMISSION_TYPES,
    primaryType: "Admission",
    message: admission,
    signature: issuerSig
  });
}

export interface AdmissionDeps {
  baseUrl: string;
  accessToken: string;
  table: Address;
  /** The table's `issuer()` read from chain. */
  issuer: Address;
  signTypedData: (typedData: BindingTypedData) => Promise<Hex>;
  fetch?: FetchLike;
  /** Seconds; the latest block timestamp is preferred over the local clock. */
  nowSeconds: () => Promise<bigint> | bigint;
  /**
   * repair_stability round 3 (FS-08): the lifetime of the screen that asked.
   * Checked before each HTTP request, after each answer, before the wallet
   * signature and before the result is returned; it also aborts the fetch in
   * flight. Once aborted: AdmissionError("cancelled"), nothing further leaves
   * the page (no signature request, no bind).
   */
  signal?: AbortSignal;
}

function stillWanted(deps: AdmissionDeps): void {
  if (deps.signal?.aborted) throw new AdmissionError("cancelled");
}

async function post(deps: AdmissionDeps, path: string, body: unknown): Promise<unknown> {
  stillWanted(deps);
  const fetchFn: FetchLike = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let response: Response;
  try {
    response = await fetchFn(deps.baseUrl + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + deps.accessToken },
      body: JSON.stringify(body),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      ...(deps.signal ? { signal: deps.signal } : {})
    });
  } catch {
    stillWanted(deps);
    throw new AdmissionError("network");
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    stillWanted(deps);
    throw new AdmissionError("malformed-response");
  }
  stillWanted(deps);
  if (response.ok) return json;
  const code = isRecord(json) ? json.error : undefined;
  if (response.status === 401) throw new AdmissionError("unauthorized");
  if (response.status === 429) throw new AdmissionError("rate-limited");
  if (response.status === 503 && code === "temporarily_unavailable") throw new AdmissionError("unavailable");
  if (code === "unsupported_chain") throw new AdmissionError("unsupported-chain");
  throw new AdmissionError("rejected");
}

export async function obtainAdmission(
  request: ChallengeRequest,
  deps: AdmissionDeps
): Promise<{ admission: Admission; issuerSig: Hex }> {
  const challenge = checkChallenge(
    await post(deps, "/v1/wallet/challenge", challengeBody(request)),
    request,
    deps.table,
    await deps.nowSeconds()
  );
  // FS-08: the wallet is never asked to sign for a screen that was left.
  stillWanted(deps);
  let signature: Hex;
  try {
    signature = await deps.signTypedData(challenge.typedData);
  } catch (error) {
    // Round 4: a signature request withdrawn because the screen was left is "cancelled".
    stillWanted(deps);
    throw error;
  }
  stillWanted(deps);
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new AdmissionError("malformed-response");
  const bound = checkBind(
    await post(deps, "/v1/wallet/bind", { challengeId: challenge.challengeId, signature }),
    request,
    await deps.nowSeconds()
  );
  const signer = await admissionSigner(bound.admission, bound.issuerSig, request.chainId, deps.table);
  if (signer !== getAddress(deps.issuer)) throw new AdmissionError("issuer-mismatch");
  stillWanted(deps);
  return bound;
}
