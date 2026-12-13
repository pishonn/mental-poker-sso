import { decodeFunctionResult, encodeFunctionData, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { CheckpointError, type ShowdownAuthority, type ShowdownCheckpoint } from "../chain/checkpoint";
import { NONE, PHASE, STATUS, parseMatchView } from "../chain/matchView";
import { verifyRelease } from "../chain/release";
import { TableReader } from "../chain/tableClient";
import { TABLE_ABI } from "../chain/tableAbi";
import type { Eip1193, SendGate } from "../chain/rpc";
import { BROWSER_RPC_MODE, type Deployment } from "../config/deployment";

type Block = { number: bigint; hash: Hex; timestamp: bigint };
const hash = /^0x[0-9a-f]{64}$/i;
const readQuantity = (value: unknown): bigint => {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i.test(value)) throw new CheckpointError("malformed");
  return BigInt(value);
};
const allowed = (mask: number, seat: number) => seat >= 0 && (mask & (1 << seat)) !== 0;

export function createPlayerNodeShowdown(deployment: Deployment, rpc: Eip1193, matchId: Hex, actor: Address,
  now: () => number = Date.now): ShowdownAuthority {
  const reader = new TableReader(deployment, rpc);
  const sepolia = deployment.chainId === 421614;
  const managed = deployment.release?.checkpointMode === BROWSER_RPC_MODE;
  const account = getAddress(actor);
  const seconds = () => BigInt(Math.floor(now() / 1000));
  const table = getAddress(deployment.table);
  let validUntil = 0n;
  function send(method: string, params: readonly unknown[], gate: SendGate) {
    if (gate.signal?.aborted) throw new CheckpointError("cancelled");
    return rpc.request({ method, params }, gate);
  }
  async function block(tag: string, gate: SendGate): Promise<Block> {
    const raw = await send("eth_getBlockByNumber", [tag, false], gate) as Record<string, unknown> | null;
    if (!raw || typeof raw.hash !== "string" || !hash.test(raw.hash)) throw new CheckpointError("chain");
    return { number: readQuantity(raw.number), timestamp: readQuantity(raw.timestamp), hash: raw.hash.toLowerCase() as Hex };
  }
  async function pinned(expected: Block, gate: SendGate): Promise<void> {
    const actual = await block(toHex(expected.number), gate);
    if (actual.number !== expected.number || actual.hash !== expected.hash || actual.timestamp !== expected.timestamp)
      throw new CheckpointError("chain");
  }
  async function heads(gate: SendGate): Promise<{ latest: Block; safe: Block }> {
    const [chain, syncing, version, latest, safe] = await Promise.all([
      send("eth_chainId", [], gate),
      managed ? undefined : send("eth_syncing", [], gate),
      managed ? undefined : send("web3_clientVersion", [], gate),
      block("latest", gate), sepolia ? block("safe", gate) : undefined
    ]);
    if (readQuantity(chain) !== BigInt(deployment.chainId) ||
      (!managed && (syncing !== false || typeof version !== "string" ||
        !(sepolia ? /arbitrum|nitro/i : /anvil/i).test(version)))) throw new CheckpointError("chain");
    const t = seconds(), stable = safe ?? latest;
    if (stable.number < deployment.deploymentBlock || stable.number > latest.number || stable.timestamp > latest.timestamp ||
      (stable.number === latest.number) !== (stable.hash === latest.hash) ||
      (sepolia && (latest.timestamp > t + 30n || latest.timestamp < t - 120n || stable.timestamp < t - 1800n))) {
      throw new CheckpointError("chain");
    }
    return { latest, safe: stable };
  }
  async function call(functionName: string, args: readonly unknown[], at: Block, gate: SendGate): Promise<unknown> {
    const data = encodeFunctionData({ abi: TABLE_ABI, functionName, args });
    const result = await send("eth_call", [{ to: table, data }, { blockHash: at.hash, requireCanonical: true }], gate);
    if (typeof result !== "string" || !/^0x([0-9a-f]{2})*$/i.test(result)) throw new CheckpointError("malformed");
    return decodeFunctionResult({ abi: TABLE_ABI, functionName, data: result as Hex });
  }
  async function snapshot(at: Block, gate: SendGate) {
    const tag = { blockHash: at.hash, requireCanonical: true };
    const [result, forfeitures, code] = await Promise.all([
      call("getMatch", [matchId], at, gate),
      call("showdownForfeitures", [matchId], at, gate),
      send("eth_getCode", [table, tag], gate)
    ]);
    if (typeof code !== "string" || !/^0x([0-9a-f]{2})+$/i.test(code) ||
      keccak256(code as Hex) !== deployment.release?.tableRuntimeKeccak256) throw new CheckpointError("chain");
    const view = parseMatchView(result);
    const seat = view.seats.indexOf(account);
    const board = view.openedCards.slice(2 * view.seatCount, 2 * view.seatCount + 5);
    if (view.status !== STATUS.Active || view.phase !== PHASE.Showdown) return undefined;
    if (typeof forfeitures !== "number" || !allowed(view.pendingMask, seat) ||
      allowed(view.foldedMask | forfeitures, seat) || view.street !== 3 || view.actorSeat !== NONE ||
      at.timestamp >= view.deadline || board.length !== 5 || new Set(board).size !== 5 || board.some((c) => c >= 52)) {
      throw new CheckpointError("mismatch");
    }
    return { view, board, seat, pending: view.pendingMask & ~forfeitures };
  }
  function failed(error: unknown, signal?: AbortSignal): never {
    if (signal?.aborted) throw new CheckpointError("cancelled");
    throw error instanceof CheckpointError ? error : new CheckpointError("node-unavailable");
  }
  return {
    async ready(signal) {
      const gate = { signal };
      try {
        const { latest, safe } = await heads(gate);
        const window = await call("actionSeconds", [], safe, gate);
        if (typeof window !== "bigint" || window <= latest.timestamp - safe.timestamp + 120n) throw new CheckpointError("chain");
        await verifyRelease(reader, gate);
        await Promise.all([pinned(safe, gate), ...(safe.hash === latest.hash ? [] : [pinned(latest, gate)])]);
      } catch (error) { failed(error, signal); }
    },
    async obtain(options): Promise<ShowdownCheckpoint> {
      const signal = options?.signal, gate = { signal };
      validUntil = 0n;
      try {
        const { latest, safe } = await heads(gate);
        const [a, b] = await (safe.hash === latest.hash
          ? snapshot(latest, gate).then((state) => [state, state] as const)
          : Promise.all([snapshot(safe, gate), snapshot(latest, gate)]));
        if (!b) throw new CheckpointError("mismatch");
        if (!a) throw new CheckpointError("awaiting-safe");
        const v = b.view;
        if (a.view.handId !== v.handId || a.view.seq !== v.seq || a.view.deadline !== v.deadline ||
          a.view.deckRoot !== v.deckRoot || a.view.foldedMask !== v.foldedMask || a.seat !== b.seat ||
          a.view.seats.length !== v.seats.length || a.view.seats.some((seat, i) => seat !== v.seats[i]) ||
          (b.pending & ~a.pending) !== 0 || a.board.some((card, i) => card !== b.board[i])) {
          throw new CheckpointError("mismatch");
        }
        await Promise.all([pinned(safe, gate), ...(safe.hash === latest.hash ? [] : [pinned(latest, gate)])]);
        const t = seconds();
        if (signal?.aborted) throw new CheckpointError("cancelled");
        if (v.deadline - (latest.timestamp > t ? latest.timestamp : t) <= 15n) throw new CheckpointError("expired");
        validUntil = t + 10n;
        return { matchId, actor: account, nonce: safe.hash, handId: v.handId, seq: v.seq, blockNumber: latest.number,
          blockHash: latest.hash, blockTimestamp: latest.timestamp, deadline: v.deadline, deckRoot: v.deckRoot,
          pendingMask: b.pending, foldedMask: v.foldedMask, seat: b.seat, expiresAt: validUntil };
      } catch (error) { return failed(error, signal); }
    },
    valid: () => seconds() < validUntil
  };
}
