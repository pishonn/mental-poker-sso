// Reads and writes against the configured PokerTable through EIP-1193.
//
// Write pipeline (docs/frontend/ARCHITECTURE.md "제출 실패 분류"):
//   1. guard: wallet chain == deployment chain (chain/guard.ts)
//   2. stage "simulation": eth_call + eth_estimateGas from the sender. A revert
//      here is classified from raw bytes (reverts.ts) — nothing was sent.
//      Before it: the wallet session must still be current (WriteDeps.current)
//      and, for injected wallets, eth_accounts[0] must already be `from` —
//      otherwise "stale-wallet" and the calldata never reaches any RPC.
//      Then request.authorize("simulation") (release identity, showdown
//      checkpoint): a refusal is "blocked" and no calldata leaves the page.
//      A proof write whose eth_call result is not exactly ABI `true` is
//      "verifier-false" (sending would record this seat's forfeiture).
//      Every FURTHER RPC that carries the calldata is authorised on its own
//      (round-2 peer finding, FS-01): request.authorize("estimate") right
//      before eth_estimateGas, and request.authorize("reread") right before
//      the diagnostic eth_call of a lost revert. An answer that arrives after
//      the showdown checkpoint expired therefore cannot carry the shares on.
//      Round 9 (FS-08): after each of these hooks (simulation, estimate,
//      reread) an injected wallet's active account is read again before the
//      calldata reaches the RPC; requests without a hook are unchanged.
//      Round 10 (FS-08): the same requests carry SendGate.confirm, so the RPC
//      queue reads the extension's active account again once the request holds
//      its slot, right before the wire (a wait for a slot is no longer a gap).
//   3. gas limit: proofs -> submissionGasLimit(estimate, proofs, reserve)
//   3b. pre-send re-check: request.authorize("send") once more (expired
//      checkpoint renewed), THEN session current, wallet chain, (injected)
//      active account == from; otherwise "wrong-chain" / "stale-wallet",
//      nothing sent (round-8 order).
//   4. stage "broadcast": eth_sendTransaction with chainId pinned to the
//      deployment. ANY error here is "unconfirmed"
//      (the wallet may already have broadcast); it is resolved only through
//      checkUnconfirmedSubmission (receipt -> pending nonce -> table duty).
//   5. receipt: success / reverted (mined-reverted: nothing recorded).
//      Round 10 (FS-08): receipt polling and the unconfirmed probes follow the
//      screen (WriteDeps.signal). After it was left, a late hash or wallet
//      error starts no receipt, nonce or duty read; the write stays
//      "unconfirmed" with check "unknown" (never a resend).
import { decodeFunctionResult, encodeFunctionData, getAddress, pad, type Address, type Hex } from "viem";
import type { Deployment } from "../config/deployment";
import { MatchPolicyError, decodeMatchPolicy, type MatchPolicy } from "../game/matchPolicy";
import { checkChain, type SupportedChainId } from "./guard";
import { EventError, decodeMatchFormed, decodeQueueJoined, decodeTableLog, sortEvents, type RawLog, type TableEvent } from "./events";
import { parseBettingState, parseMatchView, type BettingState, type MatchView } from "./matchView";
import {
  checkUnconfirmedSubmission,
  classifySubmissionFailure,
  errorSelector,
  extractRevertData,
  submissionGasLimit,
  unresolvedCheck,
  type RevertCall,
  type SubmissionCheck,
  type SubmissionFailure
} from "./reverts";
import { RpcError, RpcWithdrawn, isCancelledBeforeSend, type Eip1193, type SendGate } from "./rpc";
import { TABLE_ABI, TABLE_ERROR_TEXT, eventTopic } from "./tableAbi";

const toHex = (n: bigint) => "0x" + n.toString(16);
const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

export interface BlockHead {
  number: bigint;
  timestamp: bigint;
  hash?: Hex;
}

/**
 * The node could not give one consistent canonical block (no hash, the hash
 * at the pinned height changed between reads). A retrieval problem: the
 * caller reads again; it is never reported as evidence against a player.
 */
export class SnapshotError extends Error {
  constructor(readonly reason: "missing-block" | "reorg") {
    super(reason);
    this.name = "SnapshotError";
  }
}

/** How often #logs may halve its window after a range/result-limit refusal. */
export const LOG_SPLITS = 16;
/** JSON-RPC codes providers use for "range too large / too many results". */
const LOG_LIMIT_CODES = new Set([-32005, -32602, -32000, -32001, -32003, -32011, -32614]);
function isLogLimitError(error: unknown): boolean {
  return error instanceof RpcError && LOG_LIMIT_CODES.has(error.code);
}

/**
 * FS-16: incremental log cache of ONE match (raw logs up to `tip`, whose
 * canonical hash was `tipHash` when cached). Owned by one screen. reset()
 * forces the next snapshot to read the whole range again (used when the logs
 * disagree with the contract state, which a provider that omitted a log also
 * produces).
 */
export class LogCache {
  readonly matchId: string;
  tip?: bigint;
  tipHash?: Hex;
  raw: RawLog[] = [];

  constructor(matchId: Hex) {
    this.matchId = matchId.toLowerCase();
  }

  advance(tip: bigint, hash: Hex, raw: RawLog[]): void {
    this.tip = tip;
    this.tipHash = hash;
    this.raw = raw;
  }

  reset(): void {
    this.tip = undefined;
    this.tipHash = undefined;
    this.raw = [];
  }
}

function quantity(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new Error("Malformed RPC " + field);
  return BigInt(value);
}

export class TableReader {
  constructor(
    readonly deployment: Deployment,
    readonly rpc: Eip1193
  ) {}

  get table(): Address {
    return getAddress(this.deployment.table);
  }

  /**
   * `block` pins the read to one block number (same-snapshot reads with matchEvents).
   * `gate` (FS-08, round 5): forwarded to the RPC queue, so a read of a left
   * screen still waiting for a slot is withdrawn before the wire.
   */
  async call(functionName: string, args: readonly unknown[] = [], block?: bigint, gate?: SendGate): Promise<unknown> {
    const data = encodeFunctionData({ abi: TABLE_ABI, functionName, args });
    const tag = block === undefined ? "latest" : toHex(block);
    const req = { method: "eth_call", params: [{ to: this.table, data }, tag] };
    const result = await this.#request(req, gate);
    if (typeof result !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(result)) throw new Error("Malformed eth_call result");
    return decodeFunctionResult({ abi: TABLE_ABI, functionName, data: result as Hex });
  }

  /**
   * FS-08 (round-5 peer review): every read of this reader that carries a
   * gate is refused HERE, before any provider sees it, once the gate's signal
   * aborted or its ready() is false (RpcWithdrawn: nothing was sent). The
   * provider's queue checks the gate again when the slot is granted. Without a
   * gate the provider is called with one argument, as before.
   */
  #request(req: { method: string; params?: readonly unknown[] }, gate?: SendGate): Promise<unknown> {
    if (!gate) return this.rpc.request(req);
    let ready: boolean;
    try {
      ready = gate.signal?.aborted !== true && (gate.ready ? gate.ready() === true : true);
    } catch {
      ready = false;
    }
    if (!ready) return Promise.reject(new RpcWithdrawn());
    return this.rpc.request(req, gate);
  }

  async chainId(): Promise<number> {
    return Number(quantity(await this.rpc.request({ method: "eth_chainId" }), "chainId"));
  }

  /**
   * Latest block number, timestamp and (when the node reports it) hash;
   * deadlines are judged with this time, not the local clock.
   */
  async head(gate?: SendGate): Promise<BlockHead> {
    return this.#block("latest", gate);
  }

  async safeHead(gate?: SendGate): Promise<BlockHead> {
    return this.deployment.chainId === 31337 ? this.head(gate) : this.#block("safe", gate);
  }

  async #block(tag: string, gate?: SendGate): Promise<BlockHead> {
    const req = { method: "eth_getBlockByNumber", params: [tag, false] };
    const block = (await this.#request(req, gate)) as
      | { number?: unknown; timestamp?: unknown; hash?: unknown }
      | null;
    if (!block) throw new SnapshotError("missing-block");
    const head: BlockHead = { number: quantity(block.number, "block.number"), timestamp: quantity(block.timestamp, "block.timestamp") };
    if (block.hash !== undefined && block.hash !== null) {
      if (typeof block.hash !== "string" || !BLOCK_HASH.test(block.hash)) throw new Error("Malformed RPC block.hash");
      head.hash = block.hash.toLowerCase() as Hex;
    }
    return head;
  }

  /** Canonical hash of block `number` as the node reports it now. */
  async blockHash(number: bigint, gate?: SendGate): Promise<Hex> {
    return (await this.blockAt(number, gate)).hash;
  }

  async blockAt(number: bigint, gate?: SendGate): Promise<BlockHead & { hash: Hex }> {
    const b = await this.#block(toHex(number), gate);
    if (b.number !== number || !b.hash) throw new SnapshotError("missing-block");
    return { ...b, hash: b.hash };
  }

  /**
   * FS-18: the node's `finalized` block, or undefined when the node does not
   * report one (unsupported tag, error, null). Never guessed from `latest`.
   */
  async finalizedBlock(gate?: SendGate): Promise<{ number: bigint; hash: Hex } | undefined> {
    try {
      const b = await this.#block("finalized", gate);
      return b.hash ? { number: b.number, hash: b.hash } : undefined;
    } catch {
      return undefined;
    }
  }

  async getMatch(matchId: Hex, block?: bigint, gate?: SendGate): Promise<MatchView> {
    return parseMatchView(await this.call("getMatch", [matchId], block, gate));
  }

  /** `block` pins the read to the snapshot block (FS-10: one canonical block per screen state). */
  async bettingState(matchId: Hex, seatCount: number, block?: bigint, gate?: SendGate): Promise<BettingState> {
    return parseBettingState(await this.call("bettingState", [matchId], block, gate), seatCount);
  }

  /** `gate` (FS-08, round-6 peer review): as call(); used by the lobby so a left screen starts no read. */
  async currentEpoch(gate?: SendGate): Promise<{ epoch: bigint; closeHeight: bigint; seedBlock: bigint }> {
    const r = (await this.call("currentEpoch", [], undefined, gate)) as readonly unknown[];
    if (!Array.isArray(r) || r.length !== 3 || !r.every((v) => typeof v === "bigint")) throw new Error("Malformed currentEpoch");
    return { epoch: r[0] as bigint, closeHeight: r[1] as bigint, seedBlock: r[2] as bigint };
  }

  async issuer(gate?: SendGate): Promise<Address> {
    const r = await this.call("issuer", [], undefined, gate);
    if (typeof r !== "string") throw new Error("Malformed issuer");
    return getAddress(r);
  }

  async bigintView(
    functionName: "credits" | "failureGasReserve" | "actionSeconds" | "epochBlocks",
    args: readonly unknown[] = [],
    block?: bigint,
    gate?: SendGate
  ): Promise<bigint> {
    const r = await this.call(functionName, args, block, gate);
    if (typeof r !== "bigint") throw new Error("Malformed " + functionName);
    return r;
  }

  /**
   * Matching policy v1.2 (bands, lower and upper bound) from ONE block, so the
   * policy id, its bands and minimumMaxWei cannot come from different states.
   * Validated like the contract constructor and the issuer (game/matchPolicy.ts).
   */
  async matchPolicy(epoch: bigint, gate?: SendGate): Promise<MatchPolicy> {
    const { number } = await this.head(gate);
    const [policy, minimum] = await Promise.all([
      this.call("matchPolicy", [epoch], number, gate),
      this.call("minimumMaxWei", [], number, gate)
    ]);
    if (!Array.isArray(policy) || policy.length !== 2) throw new MatchPolicyError("tuple");
    return decodeMatchPolicy(policy[0], policy[1], minimum);
  }

  /** First epoch in which `wallet` may join again after a funding default (0: never restricted). */
  async fundingRetryEpoch(wallet: Address, gate?: SendGate): Promise<bigint> {
    const r = await this.call("fundingRetryEpoch", [getAddress(wallet)], undefined, gate);
    if (typeof r !== "bigint" || r < 0n || r >= 1n << 64n) throw new Error("Malformed fundingRetryEpoch");
    return r;
  }

  async boolView(functionName: "epochFinalized" | "reservedWallets", args: readonly unknown[], gate?: SendGate): Promise<boolean> {
    const r = await this.call(functionName, args, undefined, gate);
    if (typeof r !== "boolean") throw new Error("Malformed " + functionName);
    return r;
  }

  /**
   * FS-16: eth_getLogs over [fromBlock, toBlock]. One request for the whole
   * range first; when the node refuses it with a range/result-limit error the
   * window is halved (down to one block, at most LOG_SPLITS times per call) and
   * the range is walked in order. Transport failures (deadline, unreachable)
   * are rethrown at once: the refresh retries, nothing is multiplied.
   * `gate` (FS-08, round-5 peer review): every window is requested through it,
   * so once the screen is left no further window starts (RpcWithdrawn).
   */
  async #logs(
    topics: readonly (Hex | readonly Hex[] | null)[],
    toBlock?: bigint,
    fromBlock: bigint = this.deployment.deploymentBlock,
    gate?: SendGate,
    address: Address = this.table
  ): Promise<RawLog[]> {
    const one = async (from: bigint, to: bigint | undefined): Promise<RawLog[]> => {
      const logs = await this.#request(
        {
          method: "eth_getLogs",
          params: [{ address, fromBlock: toHex(from), toBlock: to === undefined ? "latest" : toHex(to), topics }]
        },
        gate
      );
      if (!Array.isArray(logs)) throw new Error("Malformed eth_getLogs");
      return logs as RawLog[];
    };
    if (toBlock === undefined) return one(fromBlock, undefined);
    if (toBlock < fromBlock) return [];
    const out: RawLog[] = [];
    let span = toBlock - fromBlock + 1n;
    let splits = 0;
    let cursor = fromBlock;
    while (cursor <= toBlock) {
      const end = cursor + span - 1n > toBlock ? toBlock : cursor + span - 1n;
      try {
        out.push(...(await one(cursor, end)));
        cursor = end + 1n;
      } catch (error) {
        if (!isLogLimitError(error) || span === 1n || splits >= LOG_SPLITS) throw error;
        span = (span + 1n) / 2n;
        splits++;
      }
    }
    return out;
  }

  /** Bounded event reads for a deployment's auxiliary contracts. */
  contractLogs(address: Address, topics: readonly (Hex | readonly Hex[] | null)[], fromBlock: bigint, toBlock: bigint, gate: SendGate): Promise<RawLog[]> {
    return this.#logs(topics, toBlock, fromBlock, gate, address);
  }

  /** Every event of one match up to `toBlock` (default latest), decoded, validated and ordered. */
  async matchEvents(matchId: Hex, toBlock?: bigint, gate?: SendGate): Promise<TableEvent[]> {
    return this.#decodeMatch(matchId, await this.#logs([null, matchId], toBlock, undefined, gate), toBlock);
  }

  #decodeMatch(matchId: Hex, raw: readonly RawLog[], toBlock: bigint | undefined, head?: BlockHead): TableEvent[] {
    const events: TableEvent[] = [];
    for (const log of raw) {
      const e = decodeTableLog(log, this.table, matchId);
      if (e) {
        if (toBlock !== undefined && e.block > toBlock) throw new EventError("log after the pinned block");
        // FS-10: a log of the snapshot block itself must carry that block's hash.
        const hash = log.blockHash;
        if (head?.hash && e.block === head.number && typeof hash === "string" && hash.toLowerCase() !== head.hash) {
          throw new SnapshotError("reorg");
        }
        events.push(e);
      }
    }
    return sortEvents(events);
  }

  /**
   * getMatch and every match log at ONE canonical block, so the ledger
   * compares state and logs of the same snapshot (no false "state-phase" from
   * a block landing in between, and no mixing of a newer state with older
   * logs). FS-10: the block is identified by its hash. After every read the
   * node must still report the same hash at that height; a same-height
   * replacement (reorg) between the reads throws SnapshotError("reorg") and the
   * caller reads again.
   *
   * With a LogCache (FS-16) only blocks after the cached tip are fetched; the
   * cache is dropped when its tip's hash is no longer canonical, and it is
   * advanced only after the snapshot passed the hash check.
   *
   * `gate` (FS-08, round-5 peer review): the refresh's signal. Every read of
   * the snapshot (head, getMatch, each log window, the hash checks) goes
   * through it; once it aborts no further read starts and the snapshot
   * rejects with RpcWithdrawn. The cache is not advanced then.
   */
  async snapshot(
    matchId: Hex,
    cache?: LogCache,
    gate?: SendGate,
    atBlock?: bigint
  ): Promise<{ head: BlockHead & { hash: Hex }; view: MatchView; events: TableEvent[] }> {
    const head = atBlock === undefined ? await this.head(gate) : await this.blockAt(atBlock, gate);
    if (!head.hash) throw new SnapshotError("missing-block");
    const pinned = head as BlockHead & { hash: Hex };
    const topics: (Hex | null)[] = [null, matchId];
    const logs = async (): Promise<{ raw: RawLog[]; commit: () => void }> => {
      if (!cache || cache.matchId !== matchId.toLowerCase()) {
        const raw = await this.#logs(topics, head.number, undefined, gate);
        return { raw, commit: () => undefined };
      }
      let base = cache.tip === undefined ? undefined : { tip: cache.tip, hash: cache.tipHash!, raw: cache.raw };
      if (base && (base.tip > head.number || (await this.blockHash(base.tip, gate)) !== base.hash)) base = undefined;
      const from = base ? base.tip + 1n : this.deployment.deploymentBlock;
      const fresh = await this.#logs(topics, head.number, from, gate);
      const raw = base ? [...base.raw, ...fresh] : fresh;
      return { raw, commit: () => cache.advance(head.number, pinned.hash, raw) };
    };
    const [view, fetched] = await Promise.all([this.getMatch(matchId, head.number, gate), logs()]);
    const events = this.#decodeMatch(matchId, fetched.raw, head.number, head);
    if ((await this.blockHash(head.number, gate)) !== head.hash) throw new SnapshotError("reorg");
    if (gate?.signal?.aborted) throw new RpcWithdrawn();
    fetched.commit();
    return { head: pinned, view, events };
  }

  /**
   * Epochs whose queue `wallet` joined (QueueJoined, wallet is topic 2), oldest first.
   * repair_stability round 3 (FS-16/18): with `toBlock` (the lobby passes the
   * head it read) the range is bounded and a range/result-limit refusal is
   * split like the match logs; without it one unbounded request (legacy).
   */
  async queueEpochs(wallet: Address, toBlock?: bigint, gate?: SendGate): Promise<bigint[]> {
    const raw = await this.#logs(
      [eventTopic("QueueJoined"), null, pad(getAddress(wallet).toLowerCase() as Hex, { size: 32 })],
      toBlock,
      undefined,
      gate
    );
    const out: { epoch: bigint; block: bigint; logIndex: number }[] = [];
    for (const log of raw) {
      const e = decodeQueueJoined(log, this.table);
      if (e && e.wallet === getAddress(wallet) && (toBlock === undefined || e.block <= toBlock)) out.push(e);
    }
    return sortEvents(out).map((e) => e.epoch);
  }

  /**
   * Matches formed in `epoch` that seat `wallet`. `toBlock`: as queueEpochs
   * (bounded, split on a range/result-limit refusal; a log after it is ignored).
   */
  async matchesFor(wallet: Address, epoch?: bigint, toBlock?: bigint, gate?: SendGate): Promise<{ matchId: Hex; epoch: bigint }[]> {
    const raw = await this.#logs([eventTopic("MatchFormed")], toBlock, undefined, gate);
    const found: { matchId: Hex; epoch: bigint; block: bigint; logIndex: number }[] = [];
    for (const log of raw) {
      const e = decodeMatchFormed(log, this.table);
      if (!e || (epoch !== undefined && e.epoch !== epoch)) continue;
      if (toBlock !== undefined && e.block > toBlock) continue;
      if (e.seats.some((s) => s === getAddress(wallet))) found.push({ matchId: e.matchId, epoch: e.epoch, block: e.block, logIndex: e.logIndex });
    }
    return sortEvents(found).map(({ matchId, epoch: ep }) => ({ matchId, epoch: ep }));
  }
}

export interface WriteRequest {
  /** Text for the UI ("키 등록" …). */
  label: string;
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
  /** Number of Groth16 proofs verified by the call (0 for plain calls). */
  proofs: number;
  /**
   * For an unconfirmed send: is the duty at the expected seq still open?
   * repair_stability round 11 (round-10 peer review, FS-08): `gate` carries
   * the screen's signal; every read the probe starts must pass it to the RPC so
   * a read still queued for a slot when the screen is left is withdrawn
   * (nothing sent). Optional, so probes written before keep compiling; such a
   * probe is only guarded before it starts.
   */
  duty: (gate?: SendGate) => Promise<"open" | "recorded" | "moved">;
  /**
   * Pre-send authorisation (FS-01/FS-02), asked right before EVERY request
   * that carries the calldata: "simulation" (eth_call, after the session
   * checks), "estimate" (eth_estimateGas), "reread" (diagnostic eth_call of a
   * lost revert, only on that path) and "send" (wallet request). Resolves with
   * undefined to proceed or with a user-facing reason to block; a throw blocks
   * too. Nothing further is sent when blocked.
   */
  authorize?: (stage: AuthorizeStage) => Promise<string | undefined>;
  /**
   * FS-08/FS-11 (round-2 review): synchronous validity of what `authorize`
   * established (e.g. the showdown checkpoint is still unexpired). Evaluated by
   * the RPC queue when the request actually gets its slot, right before fetch
   * (rpc.ts SendGate), for every request that carries the calldata. False:
   * nothing is sent ("blocked").
   */
  valid?: () => boolean;
  /** Observe the transaction hash before the screen starts polling for a receipt. */
  onBroadcast?: (hash: Hex) => void;
}

/** A request withdrawn by the RPC queue right before the wire (SendGate); nothing was sent. */
export const SEND_WITHDRAWN =
  "전송 직전 확인(쇼다운 상태 서명의 유효 시간 등)이 RPC 대기 중에 만료되어 보내지 않았습니다. 아무것도 전송하지 않았습니다.";

export type AuthorizeStage = "simulation" | "estimate" | "reread" | "send";

/**
 * Writes whose verifier result is the return value: a successful eth_call
 * must decode to exactly ABI `true`. `false` would record an attributed abort
 * (forfeiture) on-chain, an empty result means no such return value.
 */
export const PROOF_WRITES: ReadonlySet<string> = new Set(["registerKey", "submitShuffle", "postShares", "reveal"]);
const ABI_TRUE = /^0x0{63}1$/;

export type WriteOutcome =
  | { status: "mined"; hash: Hex }
  | { status: "mined-reverted"; hash: Hex }
  | { status: "rejected"; failure: SubmissionFailure; tableError?: string }
  | { status: "unconfirmed"; failure: SubmissionFailure; hash?: Hex; check: SubmissionCheck }
  | { status: "wrong-chain" }
  /** The wallet session that prepared the write was replaced; nothing was sent. */
  | { status: "stale-wallet" }
  /** Simulation of a proof write did not return `true` (verifier false / no result); nothing was sent. */
  | { status: "verifier-false" }
  /** The request's authorize hook refused (release identity, showdown checkpoint); nothing was sent. */
  | { status: "blocked"; reason: string };

async function authorized(request: WriteRequest, stage: AuthorizeStage): Promise<string | undefined> {
  if (!request.authorize) return undefined;
  try {
    return await request.authorize(stage);
  } catch {
    return "전송 전 확인에 실패해 보내지 않았습니다.";
  }
}

/** Exact 4-byte custom error of the table state machine, if any. */
export function tableErrorText(data: Hex | undefined): string | undefined {
  if (!data || data.length !== 10) return undefined;
  for (const [signature, text] of Object.entries(TABLE_ERROR_TEXT)) {
    if (errorSelector(signature) === data.toLowerCase()) return text;
  }
  return undefined;
}

export interface WriteDeps {
  reader: TableReader;
  /** The wallet's EIP-1193 provider (injected wallet or Anvil dev account RPC). */
  wallet: Eip1193;
  from: Address;
  /** A match-scoped sender that submits a previously simulated action with its own gas. */
  relaySend?: (data: Hex, gate: SendGate) => Promise<Hex>;
  /**
   * False once the wallet session that prepared this write is gone (account
   * switch in the app or the extension, lock, disconnect). Checked before the
   * calldata (proofs included) reaches any RPC and again right before the send.
   */
  current?: () => boolean;
  /**
   * Injected wallets: right before the send, the wallet's own `eth_accounts`
   * must report `from` as its active (first) account. Closes the window in
   * which an `accountsChanged` event has not arrived yet. Not for Anvil dev
   * accounts (the node lists every unlocked account).
   */
  confirmActiveAccount?: boolean;
  /**
   * FS-08: aborted when the screen that prepared the write is left. A request
   * still waiting for an RPC slot is withdrawn at once (rpc.ts SendGate).
   */
  signal?: AbortSignal;
  /** Receipt polling. */
  sleep?: (ms: number) => Promise<void>;
  receiptAttempts?: number;
}

/**
 * FS-08 (round-6 peer review): the wallet checks carry the screen gate. A
 * request withdrawn by this app's own queue (Anvil dev accounts share the read
 * RPC's queue) or refused before the call is "withdrawn" — never "wrong-chain"
 * or a wallet verdict, and nothing reached the wallet.
 */
async function walletOnChain(wallet: Eip1193, expected: SupportedChainId, gate: SendGate): Promise<boolean | "withdrawn"> {
  if (!gateOpen(gate)) return "withdrawn";
  let walletChain: unknown;
  try {
    walletChain = await wallet.request({ method: "eth_chainId" }, gate);
  } catch (error) {
    if (isCancelledBeforeSend(error)) return "withdrawn";
    walletChain = undefined;
  }
  return checkChain(walletChain, expected).ok;
}

async function activeAccountIs(wallet: Eip1193, from: Address, gate: SendGate): Promise<boolean | "withdrawn"> {
  if (!gateOpen(gate)) return "withdrawn";
  let accounts: unknown;
  try {
    accounts = await wallet.request({ method: "eth_accounts" }, gate);
  } catch (error) {
    if (isCancelledBeforeSend(error)) return "withdrawn";
    return false;
  }
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(accounts[0])) return false;
  return getAddress(accounts[0]) === getAddress(from);
}

function gateOpen(gate: SendGate): boolean {
  try {
    return gate.signal?.aborted !== true && (gate.ready ? gate.ready() === true : true);
  } catch {
    return false;
  }
}

export async function writeTable(deps: WriteDeps, request: WriteRequest): Promise<WriteOutcome> {
  const { reader, wallet, from } = deps;
  const session = deps.current ?? (() => true);
  // FS-08 (round-5 peer review): a left screen (deps.signal aborted) counts as
  // a stale session at every check below, even when `current` alone would not
  // say so; no further RPC or wallet request starts after it.
  const current = () => session() && deps.signal?.aborted !== true;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const chainId = reader.deployment.chainId;
  // FS-08 (round-6 peer review): the wallet's own checks are gated as well.
  // The first chain check keeps its original order (wrong chain is reported
  // before a stale session) and is gated by the screen signal only.
  const screenOnly: SendGate = { signal: deps.signal };
  const walletGate: SendGate = { signal: deps.signal, ready: current };
  // FS-08 (round-8 peer review): an authorize hook (release identity, showdown
  // checkpoint renewal) may wait arbitrarily long. An injected extension may
  // switch to another account meanwhile while its accountsChanged event is
  // late, so after a hook ran the extension's active account is read again
  // before the calldata reaches the RPC (simulation, estimate, diagnostic
  // re-read). Requests without a hook keep their previous request sequence.
  const accountAfterHook = async (): Promise<boolean> => {
    if (!request.authorize || !deps.confirmActiveAccount) return current();
    if (!current()) return false;
    if ((await activeAccountIs(wallet, from, walletGate)) !== true) return false;
    return current();
  };
  const first = await walletOnChain(wallet, chainId, screenOnly);
  if (first === "withdrawn") return { status: "stale-wallet" };
  if (!first) return { status: "wrong-chain" };
  // Before the calldata (proofs, seat, revealed shares) is handed to ANY RPC:
  // the session must be current and (injected) the extension's own active
  // account must already be `from`. Round-4 peer finding: an extension that
  // already reports B while its accountsChanged event is late let A's reveal
  // shares and proofs reach eth_call / eth_estimateGas.
  if (!current()) return { status: "stale-wallet" };
  if (deps.confirmActiveAccount && (await activeAccountIs(wallet, from, walletGate)) !== true) return { status: "stale-wallet" };
  if (!current()) return { status: "stale-wallet" };
  // Release identity / showdown checkpoint, before the calldata exists anywhere outside the page.
  const refused = await authorized(request, "simulation");
  // A session that went stale while authorising (wallet switch, screen left)
  // reports that, whatever the authorisation said; nothing is sent either way.
  if (!current()) return { status: "stale-wallet" };
  if (refused !== undefined) return { status: "blocked", reason: refused };
  if (!(await accountAfterHook())) return { status: "stale-wallet" };

  const data = encodeFunctionData({ abi: TABLE_ABI, functionName: request.functionName, args: request.args });
  const tx: Record<string, string> = { from, to: reader.table, data };
  if (request.value !== undefined) tx.value = toHex(request.value);

  // FS-08/FS-11 (round-2 review): every request carrying the calldata is
  // re-checked by the RPC queue when it gets its slot (it may have waited
  // behind the concurrency cap after the checks below ran).
  // FS-08 (round-9 peer review): the account read above may be followed by a
  // wait for an RPC slot. For the same requests that re-read the account after
  // their hook (authorize + injected), the queue reads the extension's active
  // account once more while holding the slot, right before the wire; a switch
  // meanwhile (event late) withdraws the request and the write is stale.
  const moved = { account: false };
  const gate: SendGate = {
    signal: deps.signal,
    ready: () => current() && (request.valid ? request.valid() : true),
    ...(request.authorize && deps.confirmActiveAccount
      ? {
          confirm: async () => {
            const same = await activeAccountIs(wallet, from, walletGate);
            if (same === false) moved.account = true;
            return same === true;
          }
        }
      : {})
  };
  // FS-08 (round 10): the screen that prepared this write was left.
  const left = (): boolean => deps.signal?.aborted === true;
  const withdrawn = (): WriteOutcome =>
    moved.account || !current() || deps.signal?.aborted ? { status: "stale-wallet" } : { status: "blocked", reason: SEND_WITHDRAWN };

  // Stage "simulation": our own eth_call / eth_estimateGas, before any send.
  let gas = 0n;
  // Set when a diagnostic re-read was refused (nothing further was sent).
  const diagnosis: { refused?: WriteOutcome } = {};
  try {
    const simulated = await reader.rpc.request({ method: "eth_call", params: [tx, "latest"] }, gate);
    // FS-02: a proof write that "succeeds" with false would record this
    // seat's forfeiture. Exactly ABI true is required; anything else stops here.
    if (PROOF_WRITES.has(request.functionName) && !(typeof simulated === "string" && ABI_TRUE.test(simulated))) {
      return { status: "verifier-false" };
    }
    // The relay estimates its own signed call and pays for it. Estimating the
    // direct wallet transaction can refuse a seat whose funds are in escrow.
    if (!deps.relaySend) {
      // FS-01: renew authorisation before sending proof calldata again.
      if (!current()) return { status: "stale-wallet" };
      const beforeEstimate = await authorized(request, "estimate");
      if (beforeEstimate !== undefined) return { status: "blocked", reason: beforeEstimate };
      if (!current()) return { status: "stale-wallet" };
      if (!(await accountAfterHook())) return { status: "stale-wallet" };
      const estimate = quantity(await reader.rpc.request({ method: "eth_estimateGas", params: [tx] }, gate), "estimateGas");
      if (!current()) return { status: "stale-wallet" };
      gas = request.proofs > 0
        ? submissionGasLimit(estimate, request.proofs,
          await reader.bigintView("failureGasReserve", [], undefined, { signal: deps.signal, ready: current }))
        : (estimate * 125n + 99n) / 100n;
    }
  } catch (error) {
    // Withdrawn by the queue: nothing of this request reached the RPC.
    if (isCancelledBeforeSend(error)) return withdrawn();
    const call: RevertCall = { to: reader.table, data, account: from };
    // The diagnostic re-read sends the same calldata again: same session and
    // authorisation rules as the estimate (FS-01, round-2 peer finding).
    const reread = async (r: RevertCall) => {
      if (!current()) diagnosis.refused = { status: "stale-wallet" };
      else {
        const refusal = await authorized(request, "reread");
        if (refusal !== undefined) diagnosis.refused = { status: "blocked", reason: refusal };
        else if (!(await accountAfterHook())) diagnosis.refused = { status: "stale-wallet" };
      }
      if (diagnosis.refused) throw new Error("diagnostic re-read not authorised");
      try {
        return await reader.rpc.request({ method: "eth_call", params: [{ from: r.account, to: r.to, data: r.data }, "latest"] }, gate);
      } catch (e) {
        if (isCancelledBeforeSend(e)) diagnosis.refused = withdrawn();
        throw e;
      }
    };
    const failure = await classifySubmissionFailure(error, { stage: "simulation", reread: { call: reread, request: call } });
    if (diagnosis.refused) return diagnosis.refused;
    return { status: "rejected", failure, tableError: tableErrorText(extractRevertData(error)) };
  }

  // Simulation and gas estimation take time: the session, the wallet's chain
  // and (injected) its active account are re-checked right before the send,
  // and the request is pinned to the deployment chain (EIP-1193 `chainId`;
  // a wallet on another chain must refuse it rather than re-target it).
  if (!current()) return { status: "stale-wallet" };
  if (chainId === 421614 && !deps.relaySend) {
    try {
      const [suggested, history] = await Promise.all([
        reader.rpc.request({ method: "eth_gasPrice" }, walletGate),
        reader.rpc.request({ method: "eth_feeHistory", params: ["0x1", "latest", []] }, walletGate)
      ]);
      const price = quantity(suggested, "gasPrice");
      const baseFees = (history as { baseFeePerGas?: unknown } | null)?.baseFeePerGas;
      const nextBaseFee = quantity(Array.isArray(baseFees) ? baseFees.at(-1) : undefined, "baseFeePerGas");
      const reference = price > nextBaseFee ? price : nextBaseFee;
      if (reference <= 0n) throw new Error("Missing Sepolia fee quote");
      // Allow the base fee to move while the wallet waits for approval.
      tx.maxFeePerGas = toHex(2n * reference);
      tx.maxPriorityFeePerGas = "0x0";
    } catch {
      if (!current()) return { status: "stale-wallet" };
      return { status: "blocked", reason: "Arbitrum Sepolia 수수료를 조회하지 못했습니다. 잠시 후 다시 시도하세요." };
    }
  }
  if (!current()) return { status: "stale-wallet" };
  // Re-authorised before the final wallet checks (e.g. an expired checkpoint is
  // renewed with a new nonce). FS-08 (round-7 peer review): this used to run
  // AFTER the chain/account re-check, so a slow renewal reopened the window in
  // which the extension switched accounts (its event still late) and the send
  // still went to the wallet. Now the wallet's chain and active account are read
  // after the renewal, and nothing awaits between them and the send.
  const late = await authorized(request, "send");
  if (!current()) return { status: "stale-wallet" };
  if (late !== undefined) return { status: "blocked", reason: late };
  const beforeSend = await walletOnChain(wallet, chainId, walletGate);
  if (beforeSend === "withdrawn") return { status: "stale-wallet" };
  if (!beforeSend) return { status: "wrong-chain" };
  // FS-08 (round-6 peer review): the chain answer may arrive after the screen
  // was left; then the account read does not start.
  if (!current()) return { status: "stale-wallet" };
  if (deps.confirmActiveAccount && (await activeAccountIs(wallet, from, walletGate)) !== true) return { status: "stale-wallet" };
  if (!current()) return { status: "stale-wallet" };

  // Stage "broadcast": the wallet send. `gate` (session, screen and the
  // request's validity, e.g. the showdown checkpoint) is evaluated once more
  // synchronously immediately before the wallet is called (walletOnly), and by
  // this app's queue when the Anvil dev account's send gets its slot.
  let hash: Hex | undefined;
  try {
    const sent = deps.relaySend ? await deps.relaySend(data, gate) : await wallet.request(
      { method: "eth_sendTransaction", params: [{ ...tx, gas: toHex(gas), chainId: toHex(BigInt(chainId)) }] },
      gate
    );
    if (typeof sent !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(sent)) throw new Error("Wallet returned no transaction hash");
    hash = sent as Hex;
  } catch (error) {
    // Only this app's own queue raises it, strictly before fetch: not broadcast.
    if (isCancelledBeforeSend(error)) return withdrawn();
    const failure = await classifySubmissionFailure(error, { stage: "broadcast" });
    // FS-08 (round-9 peer review): a wallet error answered after the screen was
    // left starts no nonce or duty read; the possibly broadcast write stays
    // unconfirmed ("unknown": never a resend) for the next screen to resolve.
    if (left()) return { status: "unconfirmed", failure, check: unresolvedCheck() };
    return { status: "unconfirmed", failure, check: await resolveUnconfirmed(deps, request, undefined) };
  }

  try { request.onBroadcast?.(hash); } catch { /* UI tracking does not change the transaction outcome. */ }

  // FS-08 (round-9 peer review): receipt polling follows the screen. A hash
  // answered after the screen was left starts no receipt read; leaving while
  // polling stops it (a queued receipt read is withdrawn). The transaction may
  // be mined: it stays "unconfirmed" with its hash and an "unknown" check.
  const leftAfterSend = async (): Promise<WriteOutcome> => ({
    status: "unconfirmed",
    failure: await classifySubmissionFailure(new Error("screen left after the send"), { stage: "broadcast" }),
    hash,
    check: unresolvedCheck()
  });
  const screen: SendGate = { signal: deps.signal };
  for (let attempt = 0; attempt < (deps.receiptAttempts ?? 120); attempt++) {
    if (left()) return leftAfterSend();
    let receipt: { status?: unknown } | null | undefined;
    try {
      receipt = (await reader.rpc.request({ method: "eth_getTransactionReceipt", params: [hash] }, screen)) as typeof receipt;
    } catch {
      receipt = undefined;
    }
    if (receipt && receipt.status === "0x1") return { status: "mined", hash };
    if (receipt && receipt.status === "0x0") return { status: "mined-reverted", hash };
    if (left()) return leftAfterSend();
    await sleep(1000);
  }
  if (left()) return leftAfterSend();
  const failure = await classifySubmissionFailure(new Error("receipt timeout"), { stage: "broadcast" });
  return { status: "unconfirmed", failure, hash, check: await resolveUnconfirmed(deps, request, hash) };
}

/**
 * receipt -> pending nonce (asked of the wallet's own node) -> table duty.
 * FS-08 (round 10): every probe follows the screen (deps.signal). A probe
 * that would start after the screen was left is not started and the result
 * is "unknown" (no resend); a queued read is withdrawn.
 */
export function resolveUnconfirmed(deps: WriteDeps, request: WriteRequest, hash: Hex | undefined): Promise<SubmissionCheck> {
  const screen: SendGate = { signal: deps.signal };
  const open = () => {
    if (deps.signal?.aborted) throw new Error("screen left");
  };
  return checkUnconfirmedSubmission({
    hash,
    receiptStatus: async (h) => {
      open();
      const r = (await deps.reader.rpc.request({ method: "eth_getTransactionReceipt", params: [h] }, screen)) as { status?: unknown } | null;
      if (!r) return undefined;
      if (r.status === "0x1") return "success";
      if (r.status === "0x0") return "reverted";
      throw new Error("Unexpected receipt status"); // -> "unknown", no resend
    },
    ...(deps.relaySend ? {} : { nonces: async () => {
      open();
      const [latest, pending] = await Promise.all(
        ["latest", "pending"].map(async (tag) =>
          quantity(await deps.wallet.request({ method: "eth_getTransactionCount", params: [deps.from, tag] }, screen), "nonce")
        )
      );
      return { latest, pending };
    } }),
    duty: async () => {
      open();
      // Round 11 (FS-08): the probe's own reads follow the screen as well.
      const answer = await request.duty(screen);
      // An answer that arrived after the screen was left is not used ("unknown").
      open();
      return answer;
    }
  });
}
