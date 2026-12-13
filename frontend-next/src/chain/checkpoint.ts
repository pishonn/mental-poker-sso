// FS-01: authenticated showdown state before own hole shares leave the browser.
//
// A reveal publishes this seat's shares of its OWN hole cards. Its calldata
// reaches the RPC already at simulation (eth_call / eth_estimateGas), so the
// browser must not rely on the RPC's getMatch claim — nor on its logs alone —
// that the river betting is over. The local demo signer
// (backend/src/showdown-checkpoint.mjs, docs/backend/SECURITY_INTEROP_V1.md)
// reads the pinned Anvil at one canonical block hash and signs an EIP-712
// `Showdown` checkpoint for {matchId, actor, nonce}. This module:
//   * requests it with a fresh 32-byte nonce (no shares, proofs or calldata
//     in the request);
//   * recovers the signer and requires the release's checkpointSigner;
//   * checks nonce, wallet, match, seat, showdown preconditions and the
//     15-second validity window against the local clock;
//   * requires the configured RPC to report the same block hash at the
//     checkpoint's block number (RPC and signer on one canonical chain);
//   * re-checks the validity window after every await (fetch, signature
//     recovery and the block-hash RPC answer), so a slow answer cannot turn
//     an expired checkpoint into an authorisation.
// actions.ts then compares the checkpoint with the verified ledger. Any
// failure throws CheckpointError and the reveal is not proved or sent.
//
// Trust: Anvil and the explicit public Sepolia safe-node signer are trusted
// operators, not consensus proofs. No arbitrary RPC majority is treated as
// cryptographic authentication. Without the pinned mode/signer reveals stay blocked.
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { MANAGED_CHECKPOINT_MODE, SOLO_SETUP, isSepoliaCheckpointMode, type Deployment, type SepoliaCheckpointMode } from "../config/deployment";
import type { Eip1193 } from "./rpc";
import { withDeadline } from "../util/deadline";

export const CHECKPOINT_PATH = "/v1/local/showdown-checkpoint";
export const PUBLIC_CHECKPOINT_PATH = "/v1/sepolia/showdown-checkpoint";
export const PUBLIC_STATUS_PATH = "/v1/sepolia/status";
/** Longest validity the browser accepts (the signer issues 15 s). */
export const MAX_CHECKPOINT_SECONDS = 60;
/** A checkpoint closer than this to expiry is replaced by a fresh one. */
export const CHECKPOINT_MARGIN_SECONDS = 2;

export const SHOWDOWN_TYPES = {
  Showdown: [
    { name: "matchId", type: "bytes32" },
    { name: "actor", type: "address" },
    { name: "nonce", type: "bytes32" },
    { name: "handId", type: "uint32" },
    { name: "seq", type: "uint32" },
    { name: "blockNumber", type: "uint64" },
    { name: "blockHash", type: "bytes32" },
    { name: "blockTimestamp", type: "uint64" },
    { name: "deadline", type: "uint64" },
    { name: "deckRoot", type: "uint256" },
    { name: "pendingMask", type: "uint16" },
    { name: "foldedMask", type: "uint16" },
    { name: "seat", type: "uint8" },
    { name: "expiresAt", type: "uint64" }
  ]
} as const;

export interface ShowdownCheckpoint {
  matchId: Hex;
  actor: Address;
  nonce: Hex;
  handId: number;
  seq: number;
  blockNumber: bigint;
  blockHash: Hex;
  blockTimestamp: bigint;
  deadline: bigint;
  deckRoot: bigint;
  pendingMask: number;
  foldedMask: number;
  seat: number;
  expiresAt: bigint;
}

export type CheckpointFailure = "unsupported" | "unavailable" | "malformed" | "signature" | "mismatch" | "expired" | "chain" | "cancelled" |
  "awaiting-safe" | "awaiting-signatures" | "node-unavailable";

export class CheckpointError extends Error {
  constructor(readonly reason: CheckpointFailure) {
    super("Showdown checkpoint rejected: " + reason);
    this.name = "CheckpointError";
  }
}

export function showdownDomain(chainId: number, table: Address, mode?: SepoliaCheckpointMode) {
  const name = chainId === 421614
    ? (mode === MANAGED_CHECKPOINT_MODE ? "MentalPokerSepoliaManagedShowdown" : "MentalPokerSepoliaShowdown")
    : "MentalPokerLocalShowdown";
  return { name, version: "1", chainId, verifyingContract: getAddress(table) } as const;
}

const BYTES32 = /^0x[0-9a-f]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const FIELDS = SHOWDOWN_TYPES.Showdown.map((f) => f.name);

function uint(value: unknown, bits: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || (bits < 53 && value >= 2 ** bits)) {
    throw new CheckpointError("malformed");
  }
  return value;
}

/** Strict shape of the signer's JSON (docs/backend/SECURITY_INTEROP_V1.md). */
export function parseCheckpoint(value: unknown): { checkpoint: ShowdownCheckpoint; signature: Hex } {
  if (!isRecord(value) || Object.keys(value).length !== 2) throw new CheckpointError("malformed");
  const { checkpoint: c, signature } = value;
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new CheckpointError("malformed");
  if (!isRecord(c) || Object.keys(c).length !== FIELDS.length || !FIELDS.every((f) => Object.hasOwn(c, f))) {
    throw new CheckpointError("malformed");
  }
  if (typeof c.matchId !== "string" || !BYTES32.test(c.matchId)) throw new CheckpointError("malformed");
  if (typeof c.nonce !== "string" || !BYTES32.test(c.nonce)) throw new CheckpointError("malformed");
  if (typeof c.blockHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(c.blockHash)) throw new CheckpointError("malformed");
  if (typeof c.actor !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(c.actor)) throw new CheckpointError("malformed");
  if (typeof c.deckRoot !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(c.deckRoot) || BigInt(c.deckRoot) >= 1n << 256n) {
    throw new CheckpointError("malformed");
  }
  return {
    signature: signature as Hex,
    checkpoint: {
      matchId: c.matchId as Hex,
      actor: getAddress((c.actor as string).toLowerCase()),
      nonce: c.nonce as Hex,
      handId: uint(c.handId, 32),
      seq: uint(c.seq, 32),
      blockNumber: BigInt(uint(c.blockNumber, 64)),
      blockHash: (c.blockHash as string).toLowerCase() as Hex,
      blockTimestamp: BigInt(uint(c.blockTimestamp, 64)),
      deadline: BigInt(uint(c.deadline, 64)),
      deckRoot: BigInt(c.deckRoot as string),
      pendingMask: uint(c.pendingMask, 16),
      foldedMask: uint(c.foldedMask, 16),
      seat: uint(c.seat, 8),
      expiresAt: BigInt(uint(c.expiresAt, 64))
    }
  };
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface AuthorityOptions {
  deployment: Deployment;
  /** The configured read RPC (block-hash cross-check). */
  rpc: Eip1193;
  matchId: Hex;
  actor: Address;
  /** Expected EIP-712 signer (deployment.release.checkpointSigner). */
  signer: Address;
  fetch: FetchLike;
  /** Wall clock in ms (expiry of the signer's 15 s window). */
  now?: () => number;
  nonce?: () => Hex;
}

/**
 * repair_stability round 4 (FS-08): the lifetime of the screen that asked.
 * Checked before the signer request, after its answer, after signature
 * recovery and after the block-hash read; it aborts the signer fetch in
 * flight and withdraws the block-hash read while it waits for an RPC slot
 * (rpc.ts SendGate). Once aborted: CheckpointError("cancelled"), no further
 * request leaves the page.
 */
export interface ObtainOptions {
  signal?: AbortSignal;
}

export interface ShowdownAuthority {
  /** A verified, unexpired checkpoint (cached while valid); throws CheckpointError. */
  obtain(options?: ObtainOptions): Promise<ShowdownCheckpoint>;
  /**
   * FS-08 (round-2 review): synchronously, whether the checkpoint last
   * returned by obtain() is still unexpired (same margin as obtain). Asked by
   * the RPC queue right before a reveal's calldata goes on the wire; an
   * authority without it is treated as expired (actions.ts showdownValid).
   */
  valid?(): boolean;
  /** Sepolia only: check the configured validation RPC and signing service before funding. */
  ready?(signal?: AbortSignal): Promise<void>;
}

function randomNonce(): Hex {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return ("0x" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")) as Hex;
}

const has = (mask: number, seat: number) => (mask & (1 << seat)) !== 0;

export function createShowdownAuthority(options: AuthorityOptions): ShowdownAuthority {
  const { deployment, rpc, signer } = options;
  const now = options.now ?? (() => Date.now());
  const nonce = options.nonce ?? randomNonce;
  const matchId = options.matchId.toLowerCase() as Hex;
  const actor = getAddress(options.actor);
  let cached: ShowdownCheckpoint | undefined;
  const seconds = () => BigInt(Math.floor(now() / 1000));
  const configuredMode = deployment.release?.checkpointMode;
  const mode = isSepoliaCheckpointMode(configuredMode) ? configuredMode : undefined;
  const publicMode = deployment.chainId === 421614 && mode !== undefined &&
    (mode !== MANAGED_CHECKPOINT_MODE || deployment.setup === SOLO_SETUP) &&
    deployment.release?.checkpointSigner?.toLowerCase() === signer.toLowerCase() && deployment.matchOrigin !== undefined;
  const path = publicMode ? PUBLIC_CHECKPOINT_PATH : CHECKPOINT_PATH;

  async function fetchFresh(signal: AbortSignal | undefined): Promise<ShowdownCheckpoint> {
    // FS-08 (round 4): nothing further leaves the page once the screen is gone.
    const stillWanted = () => {
      if (signal?.aborted) throw new CheckpointError("cancelled");
    };
    if (deployment.chainId !== 31337 && !publicMode) throw new CheckpointError("unsupported");
    stillWanted();
    const requestNonce = nonce().toLowerCase() as Hex;
    if (!BYTES32.test(requestNonce)) throw new CheckpointError("malformed");
    let body: unknown;
    try {
      const response = await options.fetch(deployment.admissionUrl + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ matchId, actor, nonce: requestNonce }),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        ...(signal ? { signal } : {})
      });
      stillWanted();
      if (response.status !== 200) throw new CheckpointError("unavailable");
      body = await response.json();
    } catch (error) {
      stillWanted();
      throw error instanceof CheckpointError ? error : new CheckpointError("unavailable");
    }
    stillWanted();
    const { checkpoint: cp, signature } = parseCheckpoint(body);
    let recovered: Address;
    try {
      recovered = await recoverTypedDataAddress({
        domain: showdownDomain(deployment.chainId, getAddress(deployment.table), mode),
        types: SHOWDOWN_TYPES,
        primaryType: "Showdown",
        message: cp,
        signature
      });
    } catch {
      throw new CheckpointError("signature");
    }
    if (getAddress(recovered) !== getAddress(signer)) throw new CheckpointError("signature");
    if (cp.nonce !== requestNonce || cp.matchId !== matchId || cp.actor !== actor) throw new CheckpointError("mismatch");
    if (cp.blockNumber < deployment.deploymentBlock || cp.blockTimestamp >= cp.deadline) throw new CheckpointError("mismatch");
    if (!has(cp.pendingMask, cp.seat) || has(cp.foldedMask, cp.seat)) throw new CheckpointError("mismatch");
    checkExpiry(cp);
    stillWanted();
    // The configured RPC must sit on the signer's canonical chain.
    let block: { hash?: unknown } | null;
    try {
      const args = { method: "eth_getBlockByNumber", params: ["0x" + cp.blockNumber.toString(16), false] };
      // The gate withdraws the read while it is still queued for an RPC slot.
      block = (await (signal ? rpc.request(args, { signal }) : rpc.request(args))) as {
        hash?: unknown;
      } | null;
    } catch {
      stillWanted();
      throw new CheckpointError("chain");
    }
    stillWanted();
    if (!block || typeof block.hash !== "string" || block.hash.toLowerCase() !== cp.blockHash) throw new CheckpointError("chain");
    // Round-1 peer finding: the RPC answer may take longer than the remaining
    // validity. Re-check against the clock AFTER the await, so a checkpoint
    // that expired while the block hash was fetched is never returned.
    checkExpiry(cp);
    return cp;
  }

  function checkExpiry(cp: ShowdownCheckpoint): void {
    const t = seconds();
    if (publicMode && (cp.expiresAt > t + 15n || cp.expiresAt + 15n >= cp.deadline || cp.blockTimestamp > t + 30n || cp.blockTimestamp < t - 120n)) {
      throw new CheckpointError("expired");
    }
    if (cp.expiresAt <= t + BigInt(CHECKPOINT_MARGIN_SECONDS) || cp.expiresAt > t + BigInt(MAX_CHECKPOINT_SECONDS)) {
      throw new CheckpointError("expired");
    }
  }

  return {
    ...(publicMode ? { async ready(signal?: AbortSignal) {
      if (signal?.aborted) throw new CheckpointError("cancelled");
      try {
        const work = async () => {
          const response = await options.fetch(deployment.admissionUrl + PUBLIC_STATUS_PATH, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "error",
            credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", ...(signal ? { signal } : {})
          });
          if (response.status !== 200) throw new CheckpointError("unavailable");
          const status: unknown = await response.json();
          if (!isRecord(status) || Object.keys(status).length !== 7 || status.chainId !== 421614 ||
              status.table !== deployment.table.toLowerCase() || status.checkpointSigner !== signer.toLowerCase() ||
              status.checkpointMode !== mode || status.manifestSha256 !== deployment.release?.manifestSha256) throw new CheckpointError("mismatch");
          const safe = BigInt(uint(status.safeTimestamp, 64)), latest = BigInt(uint(status.latestTimestamp, 64)), t = seconds();
          if (safe > latest || safe < t - 1800n || latest < t - 120n || latest > t + 30n) throw new CheckpointError("unavailable");
        };
        await withDeadline(work(), 10_000, signal);
        if (signal?.aborted) throw new CheckpointError("cancelled");
      } catch (error) {
        if (signal?.aborted) throw new CheckpointError("cancelled");
        throw error instanceof CheckpointError ? error : new CheckpointError("unavailable");
      }
    } } : {}),
    async obtain(opts) {
      const signal = opts?.signal;
      if (signal?.aborted) throw new CheckpointError("cancelled");
      if (cached) {
        try {
          checkExpiry(cached);
          return cached;
        } catch {
          cached = undefined;
        }
      }
      cached = await fetchFresh(signal);
      return cached;
    },
    valid() {
      if (!cached) return false;
      try {
        checkExpiry(cached);
        return true;
      } catch {
        return false;
      }
    }
  };
}

/**
 * FS-01 (round-2 peer finding): a deployment without an authenticated
 * showdown-state source (no checkpoint signer, any chain but Anvil, or a
 * shared origin) can never let this seat reveal its own hole shares. A funded
 * seat that reaches the showdown would then time out and forfeit, so joining
 * the queue and depositing are refused up front; public verification stays.
 */
export const SHOWDOWN_UNSUPPORTED_JOIN =
  "이 배포에는 인증된 쇼다운 상태 확인 수단이 없어 대기열 참가를 막았습니다. 참가해도 쇼다운에서 홀카드 조각을 공개할 수 없어 기한 초과로 담보를 잃을 수 있습니다. 공개 기록 검증은 계속 쓸 수 있습니다.";
export const SHOWDOWN_UNSUPPORTED_DEPOSIT =
  "이 배포에는 인증된 쇼다운 상태 확인 수단이 없어 예치하지 않았습니다. 예치하면 쇼다운에서 홀카드 조각을 공개할 수 없어 기한 초과로 담보를 잃을 수 있습니다.";

export const CHECKPOINT_MESSAGES: Record<CheckpointFailure, string> = {
  "awaiting-safe": "쇼다운이 안전 블록에 반영될 때까지 기다립니다.",
  "awaiting-signatures": "세 좌석의 베팅 종료 서명을 기다립니다.",
  "node-unavailable": "체인에서 쇼다운 상태를 확인할 수 없어 홀카드 조각 공개를 보류했습니다.",
  unsupported: "이 체인에는 인증된 쇼다운 상태 확인 수단이 없어 홀카드 조각을 만들거나 보내지 않았습니다.",
  unavailable: "쇼다운 상태 서명을 받지 못해 홀카드 조각을 만들거나 보내지 않았습니다.",
  malformed: "쇼다운 상태 서명의 형식이 올바르지 않아 홀카드 조각을 보내지 않았습니다.",
  signature: "쇼다운 상태 서명자가 빌드에 고정한 서명자와 달라 홀카드 조각을 보내지 않았습니다.",
  mismatch: "서명된 쇼다운 상태가 이 좌석·매치·검증한 로그와 맞지 않아 홀카드 조각을 보내지 않았습니다.",
  expired: "쇼다운 상태 서명의 유효 시간이 지나 홀카드 조각을 보내지 않았습니다.",
  chain: "RPC가 서명된 정규 블록과 다른 블록을 보고해 홀카드 조각을 보내지 않았습니다.",
  cancelled: "화면을 떠나 쇼다운 상태 확인을 취소했습니다. 홀카드 조각을 만들거나 보내지 않았습니다."
};
