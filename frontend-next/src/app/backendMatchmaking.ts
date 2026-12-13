import { bytesToHex, encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { checkMaxWei, type MatchPolicy } from "../game/matchPolicy";
import { openIndexedDbBackend } from "../secrets/indexedDb";
import type { OpeningRegistration } from "./openingKey";

export type QueueStatus = { state: "idle"; cancelledProposalId?: never } |
  { state: "waiting"; maxWei: bigint; cancelledProposalId?: Hex } | Proposal;
export type Proposal = {
  state: "offered" | "approved" | "ready";
  maxWei: bigint;
  proposalId: Hex;
  expiresAt: number;
  approveBy?: number;
  approved: number;
  wallets: Address[];
  maxWeis: bigint[];
  approvals?: Hex[];
  issuerSignature?: Hex;
  transactionHash?: Hex;
  gasCap: bigint;
  hands?: 2;
  salt?: Hex;
  ticketNumbers?: [bigint, bigint, bigint];
  batchKeys?: boolean;
  cancelledProposalId?: Hex;
};

const bytes32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
const signature = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-f]{130}$/i.test(v);
const amount = (v: unknown): bigint => {
  if (typeof v !== "string" || !/^[1-9][0-9]{0,38}$/.test(v)) throw new Error("잘못된 매칭 금액입니다.");
  return BigInt(v);
};
const messages: Record<string, string> = {
  already_waiting: "이 지갑은 이미 대기열에 있습니다. 참가를 신청한 브라우저에서 상태를 확인해 주세요.",
  wallet_unavailable: "이 지갑에 진행 중인 게임이 있거나 예치 불이행에 따른 재참가 제한이 있습니다.",
  proposal_changed: "매칭 제안이 바뀌었습니다. 새 제안을 확인해 주세요.",
  match_already_approved: "모든 지갑이 매칭을 승인했습니다. 매치 생성 결과를 기다려 주세요.",
  insufficient_collateral: "계약에 예치한 담보가 부족합니다. 담보를 충전해 주세요.",
  collateral_unconfirmed: "담보와 가스비 예산이 안전 블록에 반영되면 대기 신청을 할 수 있어요.",
  ticket_already_assigned: "이 담보는 이미 한 매치에 배정됐습니다. 해당 매치의 상태를 확인해 주세요.",
  opening_key_invalid: "이 매치의 게임 키 증명이 확인되지 않았습니다. 매칭 화면에서 다시 확인해 주세요.",
  session_action_refused: "매치를 열 수 없습니다. 세 지갑의 담보와 매칭 기한을 확인해 주세요.",
  session_relay_unavailable: "시연 중계 서비스에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  validation_node_unavailable: "매칭 서버에서 체인 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요."
};

export class MatchmakingError extends Error {}

type QueueTracking = {
  nonce: Hex; maxWei: string; submittedAt?: number;
  consent?: { proposalId: Hex; sessionKey: Address; approval: Hex; gasCap?: string; hands?: 2; opening?: OpeningRegistration };
};
let queueStorage: ReturnType<typeof openIndexedDbBackend> | undefined;
function storage() {
  return queueStorage ??= openIndexedDbBackend("mental-poker-matchmaking").catch((error) => {
    queueStorage = undefined;
    throw error;
  });
}

export class MatchmakingClient {
  readonly #key: string;
  constructor(readonly url: string, readonly chainId: number, readonly table: Address, readonly wallet: Address,
    readonly policy: MatchPolicy, readonly signal: AbortSignal, readonly prefundingGas?: bigint, readonly certifiedFunding = false) {
    this.#key = `mp-queue:${chainId}:${table.toLowerCase()}:${wallet.toLowerCase()}`;
  }

  async #tracking(): Promise<QueueTracking | undefined> {
    const saved = await (await storage()).get(this.#key) as QueueTracking | undefined;
    return bytes32(saved?.nonce) ? saved : undefined;
  }

  async #update(nonce: Hex, next?: QueueTracking): Promise<void> {
    await (await storage()).update([this.#key], ([value]) => ({
      result: undefined,
      writes: (value as QueueTracking | undefined)?.nonce === nonce ? [[this.#key, next]] : []
    }));
  }

  async #request(action: string, nonce: Hex, fields: object = {}): Promise<QueueStatus> {
    let res: Response;
    try {
      res = await fetch(`${this.url}/v1/matchmaking/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", redirect: "error",
        body: JSON.stringify({ wallet: this.wallet, nonce, ...fields }),
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(12_000)])
      });
    } catch { throw new MatchmakingError("매칭 서버에 연결하지 못했습니다."); }
    const data = await res.json();
    if (!res.ok) {
      if (action === "enroll" && ["collateral_unconfirmed", "insufficient_collateral", "ticket_already_assigned"].includes(data.error)) {
        await this.#update(nonce);
      }
      if (action === "enroll" && data.error === "offer_cooldown") {
        await this.#update(nonce);
        const delay = Number.isSafeInteger(data.retryAfter) && data.retryAfter > 0 && data.retryAfter <= 120
          ? `${data.retryAfter}초 후` : "잠시 후";
        throw new MatchmakingError(`매칭 취소 또는 승인 시간 초과로 ${delay} 다시 신청할 수 있어요.`);
      }
      throw new MatchmakingError(messages[data.error] ?? "매칭 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.");
    }
    const tracking = await this.#tracking();
    if (data.state === "idle") {
      if (action !== "status" || Date.now() - (tracking?.submittedAt ?? 0) > 15_000) await this.#update(nonce);
      return { state: "idle" };
    }
    const maxWei = amount(data.maxWei);
    const limits = checkMaxWei(this.policy, maxWei);
    if (!limits.ok || tracking?.nonce !== nonce || tracking.maxWei !== maxWei.toString())
      throw new MatchmakingError("등록한 최대 베팅액을 다시 확인해 주세요.");
    const prior = bytes32(data.cancelledProposalId) ? { cancelledProposalId: data.cancelledProposalId } : {};
    if (data.state === "waiting") return { state: "waiting", maxWei, ...prior };
    const { state, proposalId, expiresAt, approveBy, approved } = data;
    const count = this.policy.seatCount;
    if (!["offered", "approved", "ready"].includes(state) || !bytes32(proposalId) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000) ||
      expiresAt > Math.floor(Date.now() / 1000) + (this.prefundingGas ? 7200 : 300) ||
      (approveBy !== undefined && (!Number.isSafeInteger(approveBy) || approveBy <= Math.floor(Date.now() / 1000) || approveBy > expiresAt)) ||
      !Array.isArray(data.wallets) || data.wallets.length !== count || !Array.isArray(data.maxWeis) || data.maxWeis.length !== count ||
      !Number.isSafeInteger(approved) || approved < 0 || approved > count || (state === "ready") !== (approved === count))
      throw new MatchmakingError("매칭 제안을 읽지 못했습니다.");
    const wallets: Address[] = data.wallets.map((w: string) => getAddress(w));
    const maxWeis: bigint[] = data.maxWeis.map(amount);
    const seat = wallets.indexOf(getAddress(this.wallet));
    if (new Set(wallets).size !== count || seat < 0 || maxWeis[seat] !== maxWei ||
      maxWeis.some((wei) => { const check = checkMaxWei(this.policy, wei); return !check.ok || check.band !== limits.band; }))
      throw new MatchmakingError("참가 지갑이나 최대 베팅액이 매칭 조건과 일치하지 않습니다.");
    const gasCap = data.gasCap === undefined ? 0n : amount(data.gasCap);
    if (gasCap >= 1n << 128n) throw new MatchmakingError("잘못된 가스비 예산입니다.");
    if (data.hands !== undefined && (data.hands !== 2 || gasCap === 0n)) throw new MatchmakingError("잘못된 세션 조건입니다.");
    const result: Proposal = { state, maxWei, proposalId, expiresAt, approved, wallets, maxWeis, gasCap, ...prior,
      ...(approveBy !== undefined && { approveBy }),
      ...(data.hands === 2 ? { hands: 2 } : {}) };
    if (this.certifiedFunding) {
      const { salt, ticketNumbers } = data;
      if (!bytes32(salt) || !Array.isArray(ticketNumbers) || ticketNumbers.length !== 3 ||
          !ticketNumbers.every(value => typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) < 1n << 64n)) {
        throw new MatchmakingError("매칭 제안의 담보 정보를 읽을 수 없습니다.");
      }
      const numbers = [BigInt(ticketNumbers[0]), BigInt(ticketNumbers[1]), BigInt(ticketNumbers[2])] as const;
      if (keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint64[3]" }], [salt, numbers])) !== proposalId) {
        throw new MatchmakingError("매칭 제안의 담보가 매치 ID와 일치하지 않습니다.");
      }
      result.salt = salt;
      result.ticketNumbers = [...numbers];
    }
    if (data.batchKeys === true && this.certifiedFunding) result.batchKeys = true;
    if (state === "ready") {
      if (!Array.isArray(data.approvals) || data.approvals.length !== count ||
        !data.approvals.every(signature) || !signature(data.issuerSignature)) throw new MatchmakingError("매칭 승인 서명이 누락됐습니다.");
      result.approvals = data.approvals;
      result.issuerSignature = data.issuerSignature;
      if (bytes32(data.transactionHash)) result.transactionHash = data.transactionHash;
    }
    return result;
  }

  #typed(primaryType: string, fields: { name: string; type: string }[], message: object): object {
    return {
      domain: { name: "MentalPokerMatch", version: "1", chainId: this.chainId, verifyingContract: this.table },
      primaryType, message,
      types: {
        EIP712Domain: [
          { name: "name", type: "string" }, { name: "version", type: "string" },
          { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }
        ],
        [primaryType]: fields
      }
    };
  }

  async enroll(maxWei: bigint, sign: (typed: object) => Promise<Hex>, ticket?: bigint): Promise<QueueStatus> {
    const previous = await this.status();
    if (previous.state !== "idle") return previous;
    if (await this.#tracking()) throw new MatchmakingError("이전 대기 신청 결과를 확인 중입니다.");
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = Math.floor(Date.now() / 1000) + (this.prefundingGas ? 7100 : 150);
    if (this.certifiedFunding && (!ticket || ticket <= 0n)) throw new MatchmakingError("확정된 한 핸드 담보를 먼저 준비해 주세요.");
    const fields = { maxWei: maxWei.toString(), expiresAt, ...(ticket && { ticketNumber: ticket.toString() }) };
    const approval = await sign(this.#typed(this.certifiedFunding ? "CertifiedEnrollment" : this.prefundingGas ? "PrefundedEnrollment" : "QueueEnrollment", [
      { name: "wallet", type: "address" }, { name: "maxWei", type: "uint256" },
      { name: "nonce", type: "bytes32" }, { name: "expiresAt", type: "uint64" },
      ...(this.prefundingGas ? [{ name: "gasCap", type: "uint128" }] : []),
      ...(this.certifiedFunding ? [{ name: "ticketNumber", type: "uint64" }] : [])
    ], { ...fields, wallet: this.wallet, nonce, ...(this.prefundingGas && { gasCap: this.prefundingGas.toString() }) }));
    await (await storage()).put(this.#key, { nonce, maxWei: fields.maxWei, submittedAt: Date.now() });
    const result = await this.#request("enroll", nonce, { ...fields, signature: approval });
    if (result.state !== "idle") await this.#update(nonce, { nonce, maxWei: fields.maxWei });
    return result;
  }

  async status(): Promise<QueueStatus> {
    const nonce = (await this.#tracking())?.nonce;
    return nonce ? this.#request("status", nonce) : { state: "idle" };
  }

  async cancel(): Promise<QueueStatus> {
    const nonce = (await this.#tracking())?.nonce;
    return nonce ? this.#request("cancel", nonce) : { state: "idle" };
  }

  async approve(proposal: Proposal, sign: (typed: object) => Promise<Hex>, sessionKey?: Address,
    prepareOpening?: () => Promise<OpeningRegistration>): Promise<QueueStatus> {
    const tracking = await this.#tracking();
    if (!tracking) return { state: "idle" };
    const { nonce, consent } = tracking;
    const { proposalId, expiresAt, wallets, maxWeis, hands } = proposal;
    const gasCap = proposal.gasCap > 0n ? proposal.gasCap.toString() : undefined;
    if (gasCap && !sessionKey) throw new MatchmakingError("가스비 예산에 동의하려면 이 게임의 세션 키가 필요합니다.");
    if (sessionKey && consent?.proposalId === proposalId && consent.sessionKey === sessionKey
      && consent.gasCap === gasCap && consent.hands === hands && signature(consent.approval)
      && (!proposal.batchKeys || consent.opening)) {
      return this.#request("approve-session", nonce, { proposalId, signature: consent.approval, sessionKey, ...consent.opening });
    }
    if (proposal.batchKeys && (!sessionKey || !prepareOpening)) throw new MatchmakingError("게임 키를 먼저 준비해 주세요.");
    const opening = await prepareOpening?.();
    const roster = keccak256(encodeAbiParameters([{ type: "address[]" }, { type: "uint256[]" }], [wallets, maxWeis]));
    const approval = await sign(this.#typed(hands ? "SeriesMatchConsent" : gasCap ? "BudgetMatchConsent" : sessionKey ? "MatchConsent" : "MatchProposal", [
      { name: "proposalId", type: "bytes32" }, { name: "roster", type: "bytes32" }, { name: "expiresAt", type: "uint64" },
      ...(sessionKey ? [{ name: "sessionKey", type: "address" }] : []),
      ...(gasCap ? [{ name: "gasCap", type: "uint128" }] : []),
      ...(hands ? [{ name: "hands", type: "uint8" }] : [])
    ], { proposalId, expiresAt, roster, ...(sessionKey && { sessionKey }), ...(gasCap && { gasCap }), ...(hands && { hands }) }));
    if (sessionKey) await this.#update(nonce, { ...tracking, consent: { proposalId, sessionKey, approval, gasCap, hands, opening } });
    return this.#request(sessionKey ? "approve-session" : "approve", nonce,
      { proposalId, signature: approval, ...(sessionKey && { sessionKey }), ...opening });
  }

  async openSession(proposalId: Hex): Promise<QueueStatus> {
    const nonce = (await this.#tracking())?.nonce;
    return nonce ? this.#request("open-session", nonce, { proposalId }) : { state: "idle" };
  }

  async complete(proposalId: Hex): Promise<QueueStatus> {
    const nonce = (await this.#tracking())?.nonce;
    return nonce ? this.#request("complete", nonce, { proposalId }) : { state: "idle" };
  }
}
