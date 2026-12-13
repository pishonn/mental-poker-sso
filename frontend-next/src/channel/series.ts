import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, numberToHex,
  isHex, parseAbi, parseAbiParameters, recoverTypedDataAddress, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import type { SendGate } from "../chain/rpc";
import { gateAllows, RpcError } from "../chain/rpc";
import type { TableReader } from "../chain/tableClient";
import { STATUS } from "../chain/matchView";
import { openIndexedDbBackend } from "../secrets/indexedDb";
import { gameSessionSigner, readSessionGasBudget } from "./gameSession";

export const FUNDING_REPLAY_MARGIN = 1800n;

export type Three<T> = readonly [T, T, T];
export type SeriesState = { root: Hex; current: Hex; closed: boolean; balances: Three<bigint> };
export type Continuation = { root: Hex; balances: Three<bigint>; vote: Hex; signatures?: Three<Hex> };

const relayABI = parseAbi([
  "function seriesVersion() view returns (uint8)",
  "function certifiedFundingVersion() view returns (uint8)",
  "function foldHandoffVersion() view returns (uint8)",
  "function fundingTicket(address table,address owner,uint64 number) view returns (uint64 serial,uint128 amount,uint64 exitAt)",
  "function lastFundingTicket(address table,address owner) view returns (uint64)",
  "function matchFundingTickets(address table,bytes32 id) view returns (uint64[3],uint64)",
  "function sessionKey(address table, bytes32 matchId, address player) view returns (address)",
  "function restoreNextShowdown(address table, bytes32 root, uint256[3] balances, bytes[3] continuation, bytes checkpoint, bytes[3] signatures)"
]);
const amountABI = parseAbiParameters("uint256[3]");
const hash = (value: unknown): value is Hex => typeof value === "string" && /^0x[\da-f]{64}$/i.test(value);
const signature = (value: unknown): value is Hex => typeof value === "string" && /^0x[\da-f]{128}(1b|1c)$/i.test(value);
const triple = <T>(values: unknown, valid: (v: unknown) => v is T): values is Three<T> =>
  Array.isArray(values) && values.length === 3 && values.every(valid);
const bigint = (v: unknown): v is bigint => typeof v === "bigint";
const amountDigest = (balances: Three<bigint>) => keccak256(encodeAbiParameters(amountABI, [balances]));
export const nextSeriesId = (root: Hex) => keccak256(encodeAbiParameters(parseAbiParameters("bytes32, uint8"), [root, 2]));
export type FundingTicket = { number: bigint; amount: bigint; exitAt: bigint };
let database: ReturnType<typeof openIndexedDbBackend> | undefined;
const storage = () => database ??= openIndexedDbBackend("mental-poker-series").catch((error) => {
  database = undefined;
  throw error;
});

export class SeriesClient {
  constructor(readonly reader: TableReader, readonly relay: Address, readonly player: Address) {}

  #key(id: Hex) {
    return `${this.reader.deployment.chainId}:${this.reader.table}:${this.player}:${id}`.toLowerCase();
  }

  async saved(id: Hex): Promise<Continuation | undefined> {
    return (await (await storage()).get(this.#key(id))) as Continuation | undefined;
  }

  async supported(gate: SendGate): Promise<boolean> {
    let value: unknown;
    try {
      value = await this.reader.rpc.request({ method: "eth_call",
        params: [{ to: this.relay, data: encodeFunctionData({ abi: relayABI, functionName: "seriesVersion" }) }, "latest"] }, gate);
    } catch (error) {
      if (error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message))) return false;
      throw error;
    }
    return hash(value) && decodeFunctionResult({ abi: relayABI, functionName: "seriesVersion", data: value }) === 1;
  }

  async certifiedFunding(gate: SendGate): Promise<boolean> {
    return this.#supportsFundingVersion("certifiedFundingVersion", gate);
  }

  async foldHandoff(gate: SendGate): Promise<boolean> {
    return this.#supportsFundingVersion("foldHandoffVersion", gate);
  }

  async #supportsFundingVersion(functionName: "certifiedFundingVersion" | "foldHandoffVersion", gate: SendGate): Promise<boolean> {
    try {
      const result = await this.reader.rpc.request({ method: "eth_call", params: [{ to: this.relay,
        data: encodeFunctionData({ abi: relayABI, functionName }) }, "latest"] }, gate);
      return hash(result) && decodeFunctionResult({ abi: relayABI, functionName, data: result }) === 1;
    } catch (error) {
      if (error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message))) return false;
      throw error;
    }
  }

  async fundingTicket(wallet: Address, number: bigint, block: bigint | undefined, gate: SendGate): Promise<FundingTicket> {
    const functionName = "fundingTicket";
    const result = await this.reader.rpc.request({ method: "eth_call", params: [{ to: this.relay,
      data: encodeFunctionData({ abi: relayABI, functionName, args: [this.reader.table, wallet, number] }) },
    block === undefined ? "latest" : numberToHex(block)] }, gate);
    if (!isHex(result)) throw new Error("Funding ticket is unreadable");
    const [serial, amount, exitAt] = decodeFunctionResult({ abi: relayABI, functionName, data: result });
    return { number: serial, amount, exitAt };
  }

  async lastFundingTicket(gate: SendGate, block?: bigint): Promise<bigint> {
    const functionName = "lastFundingTicket";
    const result = await this.reader.rpc.request({ method: "eth_call", params: [{ to: this.relay,
      data: encodeFunctionData({ abi: relayABI, functionName, args: [this.reader.table, this.player] }) },
    block === undefined ? "latest" : numberToHex(block)] }, gate);
    if (!hash(result)) throw new Error("Funding ticket is unreadable");
    return decodeFunctionResult({ abi: relayABI, functionName, data: result });
  }

  async handLimit(gate: SendGate): Promise<1 | 2 | undefined> {
    if (await this.supported(gate)) return 2;
    try {
      const value = await this.reader.call("matchHandLimit", [], undefined, gate);
      if (value === 1) return 1;
    } catch (error) {
      if (!(error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message)))) throw error;
    }
    return undefined;
  }

  async state(id: Hex, gate: SendGate, at: bigint): Promise<SeriesState | undefined> {
    const canonical = await this.reader.call("seriesRoot", [id], at, gate);
    const root = hash(canonical) && canonical !== zeroHash ? canonical : (await this.saved(id))?.root;
    if (!root) return undefined;
    const result = await this.reader.call("seriesState", [root], at, gate);
    if (!Array.isArray(result) || !hash(result[0]) || typeof result[1] !== "boolean" || !triple(result[2], bigint)) return undefined;
    return { root, current: result[0], closed: result[1], balances: result[2] };
  }

  async fundingIsSafe(root: Hex, seats: readonly Address[], minimum: bigint, gate: SendGate): Promise<boolean> {
    const reader = this.reader;
    const b = await reader.rpc.request({ method: "eth_getBlockByNumber", params: [reader.deployment.chainId === 31337 ? "latest" : "safe", false] }, gate) as
      { number?: Hex; hash?: Hex } | null;
    if (!b?.number || !hash(b.hash) || !/^0x[\da-f]+$/i.test(b.number)) return false;
    const block = BigInt(b.number);
    const [funded, anchor] = await Promise.all([
      reader.getMatch(root, block, gate), reader.call("seriesRoot", [root], block, gate)
    ]);
    if (anchor === root && funded.status >= STATUS.Active && funded.fundedMask === 7 && funded.stakeWei >= minimum &&
        funded.seats.length === 3 && seats.length === 3 && funded.seats.every((seat, i) => seat === seats[i])) {
      return (await reader.blockHash(block, gate)) === b.hash.toLowerCase();
    }
    if (await this.certifiedFunding(gate)) return this.#certifiedMatchIsSafe(root, seats, minimum, block, b.hash, gate);
    const prepared = await this.preparedFunding(root, gate, block);
    if (!prepared) return false;
    const match = await reader.getMatch(root, undefined, gate);
    // With this contract the latest opening can only consume the exact safe roster for this ID.
    return match.status === STATUS.Active && match.fundedMask === 7 && match.stakeWei === minimum && seats.length === 3 &&
      match.seats.length === 3 && seats.every((seat, i) => seat === match.seats[i]) &&
      (await reader.blockHash(block, gate)) === b.hash.toLowerCase();
  }

  async #certifiedMatchIsSafe(root: Hex, seats: readonly Address[], stake: bigint, block: bigint, blockHash: Hex, gate: SendGate) {
    const reader = this.reader;
    const latest = await reader.head(gate);
    if (!latest.hash || latest.number < block || seats.length !== 3) return false;
    const functionName = "matchFundingTickets";
    const encoded = await reader.rpc.request({ method: "eth_call", params: [{ to: this.relay,
      data: encodeFunctionData({ abi: relayABI, functionName, args: [reader.table, root] }) }, numberToHex(latest.number)] }, gate);
    if (!isHex(encoded)) return false;
    const [numbers, expiresAt] = decodeFunctionResult({ abi: relayABI, functionName, data: encoded });
    if (expiresAt - latest.timestamp < FUNDING_REPLAY_MARGIN || numbers.some(number => number === 0n)) return false;
    const [match, gasCap, tickets] = await Promise.all([reader.getMatch(root, latest.number, gate),
      readSessionGasBudget(reader.rpc, this.relay, gate),
      Promise.all(seats.map((seat, index) => this.fundingTicket(seat, numbers[index], block, gate)))]);
    return match.status === STATUS.Active && match.fundedMask === 7 && match.stakeWei === stake &&
      match.seats.length === 3 && seats.every((seat, index) => seat === match.seats[index]) &&
      tickets.every((ticket, index) => ticket.number === numbers[index] && ticket.amount >= stake + gasCap &&
        (ticket.exitAt === 0n || ticket.exitAt >= expiresAt)) &&
      (await reader.blockHash(block, gate)) === blockHash && (await reader.blockHash(latest.number, gate)) === latest.hash;
  }

  async preparedFunding(root: Hex, gate: SendGate, block: bigint): Promise<Hex | undefined> {
    const result = await this.reader.call("preparedFunding", [root], block, gate).catch((error: unknown) => {
      if (error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message))) return undefined;
      throw error;
    });
    if (!Array.isArray(result)) return undefined;
    const [roster, expiresAt] = result;
    if (!hash(roster) || roster === zeroHash || typeof expiresAt !== "bigint") return undefined;
    const latest = await this.reader.head(gate);
    return expiresAt - latest.timestamp >= FUNDING_REPLAY_MARGIN ? roster : undefined;
  }

  #typed(root: Hex, balances: Three<bigint>) {
    const { table, deployment } = this.reader;
    return {
      domain: { name: "MentalPokerSession", version: "1", chainId: deployment.chainId, verifyingContract: this.relay },
      primaryType: "ContinueSeries" as const,
      types: { ContinueSeries: [
        { name: "table", type: "address" }, { name: "root", type: "bytes32" }, { name: "balances", type: "bytes32" }
      ] },
      message: { table, root, balances: amountDigest(balances) }
    };
  }

  async request(endpoint: "next-vote" | "next-open" | "next-restore", body: object, gate: SendGate) {
    if (!gateAllows(gate)) throw new Error("게임 화면을 벗어났습니다.");
    const timeout = AbortSignal.timeout(24_000);
    const response = await fetch(`${this.reader.deployment.admissionUrl}/v1/game/${endpoint}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", redirect: "error",
      body: JSON.stringify(body), signal: gate.signal ? AbortSignal.any([gate.signal, timeout]) : timeout
    });
    if (!response.ok) throw new Error("다음 핸드 중계 요청을 처리하지 못했습니다.");
    return response.json();
  }

  async choose(root: Hex, balances: Three<bigint>, gate: SendGate): Promise<void> {
    if (!gateAllows(gate)) return;
    const { deployment, table } = this.reader;
    const key = await gameSessionSigner(deployment.chainId, table, root, this.player);
    const vote = await key.signTypedData(this.#typed(root, balances));
    const id = this.#key(root);
    if (!gateAllows(gate)) return;
    const persisted = await (await storage()).update([id], ([existing]) => existing
      ? { result: existing as Continuation, writes: [] }
      : { result: { root, balances, vote }, writes: [[id, { root, balances, vote }]] });
    if (amountDigest(persisted.balances) !== amountDigest(balances)) throw new Error("이미 다른 정산 상태로 다음 핸드에 동의했습니다.");
  }

  async #verify(certificate: Continuation, signatures: Three<Hex>, gate: SendGate) {
    const head = await this.reader.head(gate);
    const statement = this.#typed(certificate.root, certificate.balances);
    const { seats } = await this.reader.getMatch(certificate.root, head.number, gate);
    if (seats.length !== 3 || !head.hash) throw new Error("세션 참가자를 확인하지 못했습니다.");
    await Promise.all(seats.map(async (seat, i) => {
      const data = encodeFunctionData({ abi: relayABI, functionName: "sessionKey", args: [this.reader.table, certificate.root, getAddress(seat)] });
      const value = await this.reader.rpc.request({ method: "eth_call",
        params: [{ to: this.relay, data }, numberToHex(head.number)] }, gate);
      if (!hash(value)) throw new Error("세션 키를 확인하지 못했습니다.");
      const key = decodeFunctionResult({ abi: relayABI, functionName: "sessionKey", data: value });
      if (key === zeroAddress || key !== await recoverTypedDataAddress({ ...statement, signature: signatures[i] })) {
        throw new Error("다음 핸드 서명이 일치하지 않습니다.");
      }
    }));
    if (await this.reader.blockHash(head.number, gate) !== head.hash) throw new Error("세션 블록이 바뀌었습니다.");
  }

  async coordinate(root: Hex, current: Hex, gate: SendGate): Promise<void> {
    const local = await this.saved(root);
    if (!local) return;
    const balances = local.balances.map(String);
    let signatures = local.signatures;
    if (!signatures) {
      const reply = await this.request("next-vote", { root, player: this.player, balances, signature: local.vote }, gate);
      const candidate: unknown = reply.signatures;
      if (!triple(candidate, signature)) return;
      signatures = candidate;
      await this.#verify(local, signatures, gate);
      const next = { ...local, signatures };
      const db = await storage();
      const original = this.#key(root), child = this.#key(nextSeriesId(root));
      await db.update([original, child], () => ({ result: undefined, writes: [[original, next], [child, next]] }));
    }
    if (current === root) await this.request("next-open", { root, balances, signatures }, gate);
  }

  async restore(id: Hex, checkpoint: Hex, signatures: Three<Hex>, gate: SendGate): Promise<void> {
    const local = await this.saved(id);
    if (!local?.signatures) throw new Error("다음 핸드의 공동 서명이 없습니다.");
    await this.request("next-restore", { root: local.root, balances: local.balances.map(String),
      continuation: local.signatures, checkpoint, signatures }, gate);
  }

  async recoveryCall(id: Hex, checkpoint: Hex, signatures: Three<Hex>) {
    const local = await this.saved(id);
    if (!local?.signatures) return undefined;
    return encodeFunctionData({ abi: relayABI, functionName: "restoreNextShowdown",
      args: [this.reader.table, local.root, local.balances, local.signatures, checkpoint, signatures] });
  }
}
