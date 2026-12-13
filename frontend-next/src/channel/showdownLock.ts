import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, numberToHex,
  parseAbi, parseAbiParameters, parseSignature, recoverTypedDataAddress, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { gameSessionSigner } from "./gameSession";
import { CheckpointError, type ShowdownAuthority } from "../chain/checkpoint";
import type { TableEvent } from "../chain/events";
import { has, NONE, PHASE, STATUS, type MatchView } from "../chain/matchView";
import { gateAllows, type SendGate } from "../chain/rpc";
import { verifyRelease } from "../chain/release";
import type { TableReader } from "../chain/tableClient";
import { addPoints, decodePoint, negate } from "../crypto/babyjub";
import type { Ledger } from "../game/ledger";
import { openIndexedDbBackend } from "../secrets/indexedDb";
import type { SeriesClient } from "./series";

type Three<T> = readonly [T, T, T];
type Certificate = {
  checkpoint: Hex; vote: Hex; signatures?: Three<Hex>; view: MatchView; events: TableEvent[];
};
type Audited = { view: MatchView; ledger: Ledger; events: readonly TableEvent[] };

const checkpointABI = parseAbiParameters("uint32 handId, uint32 seq, uint16 folded, uint256 deckRoot, uint256[3] committed, uint8[5] board, uint256[2][3] keys, uint256[2][6] encryptedRemainders");
const certifierABI = parseAbi([
  "function certifyShowdown(address table, bytes32 matchId, bytes checkpoint, bytes[3] signatures)",
  "function sessionKey(address table, bytes32 matchId, address player) view returns (address)"
]);
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
export const LOCK_SHOWDOWN_TYPES = { LockShowdown: [
  { name: "table", type: "address" }, { name: "matchId", type: "bytes32" }, { name: "checkpoint", type: "bytes32" }
] } as const;
const signature = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-f]{130}$/i.test(v);
const hash = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
let database: ReturnType<typeof openIndexedDbBackend> | undefined;
function storage() {
  return database ??= openIndexedDbBackend("mental-poker-showdown-certificates").catch((error) => {
    database = undefined;
    throw error;
  });
}

function checkpointOf({ view: v, ledger, events }: Audited): Hex {
  if (ledger.problems.length || v.status !== STATUS.Active || v.phase !== PHASE.Showdown ||
      v.seatCount !== 3 || v.street !== 3 || ledger.latest?.phase !== PHASE.Showdown ||
      ledger.latest.seq !== v.seq || ledger.latest.handId !== v.handId ||
      v.pendingMask !== (7 & ~v.foldedMask) || ledger.showdownForfeits !== 0) throw new CheckpointError("mismatch");
  const [a, b, c] = v.committed;
  const totals = [0n, 0n, 0n];
  let pot = 0n;
  for (const event of events) {
    if (event.name !== "ActionTaken" || event.handId !== v.handId) continue;
    const seat = v.seats.indexOf(event.player);
    if (seat < 0 || event.seq >= v.seq) throw new CheckpointError("mismatch");
    totals[seat] += event.amount;
    pot += event.amount;
    if (pot !== event.potAfter) throw new CheckpointError("mismatch");
  }
  if (pot !== v.pot || [a, b, c].some((amount, i) => totals[i] !== amount || amount + v.stacks[i] !== v.stakeWei)) {
    throw new CheckpointError("mismatch");
  }
  const board = [6, 7, 8, 9, 10].map((index) => {
    const card = ledger.openings.get(index);
    if (card === undefined || card !== v.openedCards[index] || card >= 52) throw new CheckpointError("mismatch");
    return card;
  }) as [number, number, number, number, number];
  const remainder = (index: number) => {
    const owner = Math.floor(index / 2);
    if (has(v.foldedMask, owner)) return [0n, 0n] as const;
    const other = ledger.shares.get(index) ?? [];
    if (other.length !== 2 || new Set(other.map((s) => s.seat)).size !== 2 || other.some((s) => s.seat === owner)) {
      throw new CheckpointError("mismatch");
    }
    return other.reduce((point, s) => addPoints(point, negate(decodePoint(s.share))), decodePoint(ledger.deck[index].slice(2)));
  };
  const key = (seat: number) => {
    const logged = ledger.keys[seat], actual = v.playerPks[seat];
    if (!logged || BigInt(logged[0]) !== actual[0] || BigInt(logged[1]) !== actual[1]) throw new CheckpointError("mismatch");
    return actual;
  };
  return encodeAbiParameters(checkpointABI, [v.handId, v.seq, v.foldedMask, v.deckRoot, [a, b, c], board,
    [key(0), key(1), key(2)], [remainder(0), remainder(1), remainder(2), remainder(3), remainder(4), remainder(5)]]);
}

export class ShowdownLockClient {
  readonly #id: string;
  constructor(readonly reader: TableReader, readonly relay: Address, readonly match: Hex, readonly player: Address,
    readonly series?: { client: SeriesClient; root: Hex }) {
    this.#id = `${reader.deployment.chainId}:${reader.table}:${match}:${player}`.toLowerCase();
  }

  async lookup(gate: SendGate, block?: bigint): Promise<{ checkpoint: Hex; availableAt: bigint }> {
    const result = await this.reader.call("showdownState", [this.match], block, gate);
    if (!Array.isArray(result) || !hash(result[0]) || typeof result[1] !== "bigint") throw new CheckpointError("malformed");
    return { checkpoint: result[0], availableAt: result[1] };
  }

  async saved(): Promise<Certificate | undefined> {
    return await (await storage()).get(this.#id) as Certificate | undefined;
  }

  async recoveryCall() {
    const saved = await this.saved();
    if (!saved?.signatures) return undefined;
    if (this.series && this.series.root !== this.match) {
      return this.series.client.recoveryCall(this.match, saved.checkpoint, saved.signatures);
    }
    return encodeFunctionData({ abi: certifierABI, functionName: "certifyShowdown",
      args: [this.reader.table, this.match, saved.checkpoint, saved.signatures] });
  }

  async recoveryEvents(current: readonly TableEvent[]) {
    const local = await this.saved();
    if (!local?.signatures) return undefined;
    const lock = current.find((event) => event.name === "ShowdownLocked" && event.recovered &&
      event.checkpoint === keccak256(local.checkpoint));
    if (lock?.name !== "ShowdownLocked") return undefined;
    return [...local.events.map((event) => event.name === "PhaseAdvanced" && event.seq === local.view.seq
      ? { ...event, deadline: lock.deadline } : event),
    ...current.filter((event) => event.block > lock.block || (event.block === lock.block && event.logIndex > lock.logIndex))];
  }

  async #fundingIsSafe(state: MatchView, gate: SendGate) {
    if (this.series) {
      const { root, client } = this.series;
      if (!await client.fundingIsSafe(root, state.seats, state.stakeWei, gate)) throw new CheckpointError("awaiting-safe");
      return;
    }
    if (this.reader.deployment.chainId === 31337) return;
    const b = await this.reader.rpc.request({ method: "eth_getBlockByNumber", params: ["safe", false] }, gate) as
      { number?: Hex; hash?: Hex } | null;
    if (!b?.number || !hash(b.hash) || !/^0x[0-9a-f]+$/i.test(b.number)) throw new CheckpointError("awaiting-safe");
    const n = BigInt(b.number);
    const funded = await this.reader.getMatch(this.match, n, gate);
    if (funded.status !== STATUS.Active || funded.fundedMask !== 7 || funded.stakeWei !== state.stakeWei ||
        funded.seats.length !== 3 || funded.seats.some((seat, i) => seat !== state.seats[i]) ||
        await this.reader.blockHash(n, gate) !== b.hash.toLowerCase()) throw new CheckpointError("awaiting-safe");
  }

  async #request(action: "showdown-vote" | "showdown-certify", parameters: object, gate: SendGate) {
    if (!gateAllows(gate)) throw new CheckpointError("cancelled");
    const timeout = AbortSignal.timeout(24_000);
    const response = await fetch(`${this.reader.deployment.admissionUrl}/v1/game/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", redirect: "error",
      body: JSON.stringify({ matchId: this.match, ...parameters }),
      signal: gate.signal ? AbortSignal.any([gate.signal, timeout]) : timeout
    });
    if (!response.ok) throw new CheckpointError("unavailable");
    return response.json();
  }

  #statement(checkpoint: Hex) {
    const { deployment, table } = this.reader;
    return {
      domain: { name: "MentalPokerSession", version: "1", chainId: deployment.chainId, verifyingContract: this.relay },
      types: LOCK_SHOWDOWN_TYPES, primaryType: "LockShowdown" as const,
      message: { table, matchId: this.match, checkpoint: keccak256(checkpoint) }
    };
  }

  async #verifySignatures(saved: Certificate, signatures: Three<Hex>, gate: SendGate) {
    const head = await this.reader.head(gate);
    const statement = this.#statement(saved.checkpoint);
    await Promise.all(saved.view.seats.map(async (seat, i) => {
      const sig = signatures[i];
      if (!sig || !/(1b|1c)$/i.test(sig) || BigInt(parseSignature(sig).s) > SECP256K1_HALF_ORDER) {
        throw new CheckpointError("mismatch");
      }
      const data = encodeFunctionData({ abi: certifierABI, functionName: "sessionKey", args: [this.reader.table, this.match, seat] });
      const result = await this.reader.rpc.request({ method: "eth_call",
        params: [{ to: this.relay, data }, numberToHex(head.number)] }, gate);
      if (!hash(result)) throw new CheckpointError("malformed");
      const key = decodeFunctionResult({ abi: certifierABI, functionName: "sessionKey", data: result });
      if (key === zeroAddress || key !== await recoverTypedDataAddress({ ...statement, signature: sig })) {
        throw new CheckpointError("mismatch");
      }
    }));
    if (await this.reader.blockHash(head.number, gate) !== head.hash) throw new CheckpointError("mismatch");
  }

  async sync(snapshot: Audited, gate: SendGate): Promise<void> {
    const active = await this.lookup(gate);
    let saved = await this.saved();
    if (active.checkpoint !== zeroHash && (!saved || saved.signatures)) return;
    const continued = this.series && this.series.root !== this.match ? this.series : undefined;
    if (continued) {
      if (!(await continued.client.saved(this.match))?.signatures) throw new CheckpointError("awaiting-signatures");
      if (snapshot.view.status === STATUS.None) {
        if (saved?.signatures) await continued.client.restore(this.match, saved.checkpoint, saved.signatures, gate);
        else await continued.client.coordinate(continued.root, continued.root, gate);
        return;
      }
    }
    if (!saved) {
      const checkpoint = checkpointOf(snapshot);
      await verifyRelease(this.reader, gate);
      await this.#fundingIsSafe(snapshot.view, gate);
      const { deployment, table } = this.reader;
      const signer = await gameSessionSigner(deployment.chainId, table, this.series?.root ?? this.match, this.player);
      if (!gateAllows(gate)) throw new CheckpointError("cancelled");
      const vote = await signer.signTypedData(this.#statement(checkpoint));
      const next: Certificate = { checkpoint, vote, view: snapshot.view, events: [...snapshot.events] };
      const db = await storage();
      // Persist before sending. A reload or a competing tab can only repeat
      // this vote, even after a reorganization presents a different snapshot.
      saved = await db.update([this.#id], ([previous]) => previous
        ? { result: previous as Certificate, writes: [] } : { result: next, writes: [[this.#id, next]] });
    }
    const { checkpoint, vote } = saved;
    let signatures = saved.signatures;
    if (!signatures) {
      const result = await this.#request("showdown-vote", { player: this.player, checkpoint, signature: vote }, gate);
      if (!Array.isArray(result.signatures) || result.signatures.length !== 3 || !result.signatures.every(signature)) return;
      signatures = result.signatures as Three<Hex>;
      await this.#verifySignatures(saved, signatures, gate);
      await (await storage()).put(this.#id, { ...saved, signatures });
    }
    if (active.checkpoint !== zeroHash) return;
    // A client only uses the faster reveal gate from a persisted certificate.
    // If this transaction is removed it can submit exactly the same evidence.
    await this.#request("showdown-certify", { checkpoint, signatures }, gate);
  }

  authority(fallback: ShowdownAuthority, tryUntil: number): ShowdownAuthority {
    let validUntil = 0n;
    const slow = (options?: Parameters<ShowdownAuthority["obtain"]>[0]) => {
      if (Date.now() < tryUntil) throw new CheckpointError("awaiting-signatures");
      return fallback.obtain(options);
    };
    return {
      ready: (signal) => fallback.ready?.(signal) ?? Promise.resolve(),
      valid: () => BigInt(Math.floor(Date.now() / 1000)) < validUntil || fallback.valid?.() === true,
      obtain: async (options) => {
        validUntil = 0n;
        const gate = { signal: options?.signal };
        if (this.series && this.series.root !== this.match &&
            !(await this.series.client.saved(this.match))?.signatures) throw new CheckpointError("awaiting-signatures");
        const saved = await this.saved();
        if (!saved?.signatures) return slow(options);
        const head = await this.reader.head(gate);
        const state = await this.lookup(gate, head.number);
        if (state.checkpoint !== keccak256(saved.checkpoint)) return slow(options);
        const v = await this.reader.getMatch(this.match, head.number, gate);
        const seat = v.seats.indexOf(getAddress(this.player));
        if (v.status !== STATUS.Active || v.phase !== PHASE.Showdown || v.street !== 3 || v.actorSeat !== NONE ||
            seat < 0 || !has(v.pendingMask, seat) || has(v.foldedMask, seat) || !head.hash ||
            v.seq !== saved.view.seq || v.deckRoot !== saved.view.deckRoot || v.deadline - head.timestamp <= 15n ||
            await this.reader.blockHash(head.number, gate) !== head.hash) throw new CheckpointError("mismatch");
        validUntil = BigInt(Math.floor(Date.now() / 1000)) + 10n;
        return {
          matchId: this.match, actor: this.player, nonce: state.checkpoint, handId: v.handId, seq: v.seq,
          blockNumber: head.number, blockHash: head.hash, blockTimestamp: head.timestamp, deadline: v.deadline,
          deckRoot: v.deckRoot, pendingMask: v.pendingMask, foldedMask: v.foldedMask, seat, expiresAt: validUntil
        };
      }
    };
  }
}
